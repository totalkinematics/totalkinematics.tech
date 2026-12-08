"""Export glove1 for the site: the glove's printed parts, servos and pushrods from its CAD, the wearer's hand
from the same hand model the clash tests use, and a loop in which the hand closes to a loose fist and opens.

Run with the glove1 repository's environment, from that repository's root:

    cd <glove1 checkout>
    uv run python <site>/scripts/export_glove1.py --out <site>/public/glove1

Writes model.json, model.bin.gz, motion.json and motion.bin.gz (scripts/tkmodel.py describes them).

The hand leads and the glove follows, as when it is worn: each frame is a hand pose, and cad/assembly.py and
cad/kinematics.py place the arms, cranks and pushrods for it. Every frame is checked with the repository's own
clash, pinch and joint-limit rules before it is written.
"""

from __future__ import annotations

import argparse
import math
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path.cwd()))
sys.path.insert(0, str(Path(__file__).parent))

import cadquery as cq  # noqa: E402

from cad import assembly as A  # noqa: E402
from cad import check  # noqa: E402
from cad import kinematics as K  # noqa: E402
from cad import parameters as P  # noqa: E402
from cad import parts  # noqa: E402
from tkmodel import MM, Model, Written, drawing_lines, pose7, read_commit_sha, tessellate, write_motion  # noqa: E402

SIZE = P.SIZES[0]
HAND = P.HANDS[SIZE]
FPS = 30
FRAMES = 120  # four seconds
# The closed end of the loop, as a share of the way from the home pose to the flexed end of each joint's range.
FLEX = {
    **{f"{f}_{j}": 0.7 for f in P.FINGERS for j in ("mcp", "pip")},
    **{j: 0.5 for j in ("thumb_opp", "thumb_abd", "thumb_mcp", "thumb_ip")},
}
# Each digit starts a little after the one before it, as a share of the loop.
LAG = {"index": 0.0, "middle": 0.02, "ring": 0.04, "thumb": 0.06}
DETAIL = 4  # how much finer than tkmodel's 3 mm a curved edge is stepped (add_mesh)
MIN_LINE_MM = 0.4  # edges shorter than this are not drawn

# A phalanx carries a glove part and is a segment of the wearer's hand. Each link has one group, so the glove's
# link takes the name of the part and the hand's takes a prefix. Both get the same pose.
RIDES = {**{f"{f}_middle": f"{f}_saddle" for f in P.FINGERS}, "thumb_proximal": "thumb_saddle", "thumb_distal": "thumb_ip_link"}
WEARER = "wearer_"
LEFT_OUT = {"forearm"}  # the cuff: a tray on the forearm, and the hand model has no forearm to carry it
CARRIED = {i.link for i in A.instances(SIZE)} - LEFT_OUT  # the links that hold a glove part


def export_name(link: str) -> str:
    return RIDES.get(link, link).lower()


def group(name: str) -> str:
    if name.startswith(WEARER):
        return "wearer"
    if name == "deck":
        return "deck"
    if name.startswith("thumb_"):
        return "thumb"
    if "_crank_" in name or "_rod_" in name:
        return "drive"
    return "arm"


# --- Shapes the repository gives as numbers, not as printed parts -------------------------------------------------
def turned(half: cq.Workplane, sectors: int = 4) -> cq.Shape:
    """A solid of revolution about +Z from its half profile on XZ, made in equal sectors.

    The sectors leave generator edges on the surface. The site draws edges and not silhouettes, so a plain
    cylinder or capsule would show its end circles and nothing between them.
    """
    sector = half.revolve(360 / sectors, (0, 0, 0), (0, 1, 0))
    solid = sector
    for k in range(1, sectors):
        solid = solid.union(sector.rotate((0, 0, 0), (0, 0, 1), 360 / sectors * k), clean=False)
    shape = solid.val()
    assert shape.isValid() and len(solid.solids().vals()) == 1
    return shape


def capsule(radius: float, length: float) -> cq.Shape:
    """Sphere centres at the origin and at (0, 0, length): one entry of cad.assembly.hand_capsules."""
    k = radius * math.sqrt(0.5)
    half = cq.Workplane("XZ").moveTo(0, -radius).threePointArc((k, -k), (radius, 0)).lineTo(radius, length)
    return turned(half.threePointArc((k, length + k), (0, length + radius)).close(), sectors=8)


def ball(radius: float) -> cq.Shape:
    k = radius * math.sqrt(0.5)
    half = cq.Workplane("XZ").moveTo(0, -radius).threePointArc((k, -k), (radius, 0))
    return turned(half.threePointArc((k, k), (0, radius)).close())


def rod(radius: float, length: float) -> cq.Shape:
    return turned(cq.Workplane("XZ").moveTo(0, 0).lineTo(radius, 0).lineTo(radius, length).lineTo(0, length).close())


def servo() -> cq.Shape:
    """The servo as cad/check.py has it: the body box and the horn disc, in the servo frame."""
    (x0, x1), (y0, y1), (z0, z1) = A.SERVO_BOX
    return parts.box(x0, x1, y0, y1, z0, z1).union(parts.cyl_z(P.XL330.horn_d / 2, -P.XL330.horn_t, 0.0)).val()


def metres(matrix: np.ndarray) -> np.ndarray:
    out = np.array(matrix, float)
    out[:3, 3] /= MM
    return out


def between(p0: np.ndarray, p1: np.ndarray) -> np.ndarray:
    """Frame of a body known by two points: origin on the first, +Z to the second, +X nearest the deck's +X."""
    z = (p1 - p0) / np.linalg.norm(p1 - p0)
    assert abs(z[0]) < 0.9, "the body runs along the roll reference"
    x = np.array([1.0, 0.0, 0.0]) - z[0] * z
    x /= np.linalg.norm(x)
    return A.frame(x, np.cross(z, x), z, p0)


# --- Geometry ---------------------------------------------------------------------------------------------------------
def instances() -> list[A.Instance]:
    """cad.assembly.instances, checked to put the thumb IP coupler beside the crank it joins.

    parts.thumb_ip gives the coupler's plane, coupler_x, in the thumb's proximal frame, and the part is modelled at
    that x. Until glove1 42d4343 the assembly put the coupler's frame on the horn face, counting it twice, and this
    exporter shifted the plate back; glove1 now puts the frame on the proximal's own x, so the plate is drawn where
    it is. The asserts fail if that changes again.
    """
    g = parts.thumb_ip(SIZE)
    frames = A.link_frames(SIZE)
    in_proximal = np.linalg.inv(frames["thumb_proximal"]) @ frames["thumb_ip_coupler"]
    plate = parts.thumb_ip_coupler(SIZE).val().BoundingBox()
    assert near(in_proximal[0, 3], 0.0) and near(in_proximal[:3, 0], (1, 0, 0)) and near(plate.xmin, g["coupler_x"])
    crank_back = g["face"] - P.CRANK_T  # the crank plate lies behind the horn face
    assert 0 < crank_back - plate.xmax < 1, "the coupler does not run beside the crank"
    return A.instances(SIZE)


def add_mesh(model: Model, shape: cq.Shape, tolerance: float = 0.2) -> int:
    """A mesh of a shape modelled in millimetres, to be placed in a link.

    tkmodel draws a curved edge in 3 mm steps, which suits a robot a metre tall and turns a 7 mm boss into an
    octagon. The glove is a fifth of that height, so its edges are stepped on a copy DETAIL times the size.
    """
    lines = drawing_lines(shape.scale(DETAIL), MIN_LINE_MM * DETAIL) / DETAIL
    return model.mesh(*tessellate(shape, tolerance), lines)


def build_model(sha: str) -> Model:
    model = Model("glove1", sha)
    solids = {name: entry[0].val() for name, entry in parts.all_parts().items()} | {"servo": servo()}
    meshes: dict[str, int] = {}
    for i in instances():
        if i.link not in CARRIED:
            continue
        if i.shape not in meshes:  # a part that repeats goes in once
            meshes[i.shape] = add_mesh(model, solids[i.shape])
        link = export_name(i.link)
        model.place(link, group(link), meshes[i.shape], metres(i.local))

    # Ball links: ØBALL_LINK_D eye sphere plus ØBALL_LINK_BARREL_D (5.0 mm) female M2 stem barrel spanning
    # BALL_LINK_STEM_LEN (12.5 mm) from the ball centre back to the link tip (or pushrod end), meeting the eye sphere
    # seamlessly along its exact circle of intersection so no saddle ball floats in mid-air.
    barrel_d = float(getattr(P, "BALL_LINK_BARREL_D", 5.0))
    stem_len = float(getattr(P, "BALL_LINK_STEM_LEN", 12.5))
    z_meet = math.sqrt((P.BALL_LINK_D / 2.0) ** 2 - (barrel_d / 2.0) ** 2)
    ball_link = add_mesh(model, ball(P.BALL_LINK_D / 2), tolerance=0.1)
    stem_barrel = add_mesh(model, rod(barrel_d / 2.0, stem_len - z_meet), tolerance=0.08)
    thumb_stem_barrel = add_mesh(model, rod(barrel_d / 2.0, stem_len + 0.4 - z_meet), tolerance=0.08)
    for arm in K.ARMS.values():
        link = f"{arm.name}_link2"
        model.place(link, group(link), ball_link, metres(K.trans(0.0, 0.0, arm.b)))
        if arm.name == "thumb":
            # thumb_link2 ends its Axis-3 collar 0.4 mm behind stem base (0.1 mm play + 0.3 mm front washer).
            model.place(link, group(link), thumb_stem_barrel, metres(K.trans(0.0, 0.0, arm.b - stem_len - 0.4)))
        else:
            model.place(link, group(link), stem_barrel, metres(K.trans(0.0, 0.0, arm.b - stem_len)))
    for (finger, row), spec in K.RODS.items():
        link = f"{finger}_rod_{row}".lower()
        shaft_len = spec.length - 2.0 * stem_len
        assert shaft_len > 0.0, f"{link} length {spec.length:.2f} mm shorter than two ball-link stems"
        model.place(
            link,
            group(link),
            add_mesh(model, rod(P.ROD_D / 2, shaft_len), tolerance=0.05),
            metres(K.trans(0.0, 0.0, stem_len)),
        )
        model.place(link, group(link), stem_barrel, metres(K.trans(0.0, 0.0, z_meet)))
        model.place(link, group(link), stem_barrel, metres(K.trans(0.0, 0.0, spec.length - stem_len)))
        for z in (0.0, spec.length):
            model.place(link, group(link), ball_link, metres(K.trans(0.0, 0.0, z)))

    for name, (p0, p1, radius) in A.hand_capsules(SIZE).items():
        model.place(WEARER + name, "wearer", add_mesh(model, capsule(radius, float(np.linalg.norm(p1 - p0)))), np.eye(4))
    (x0, x1), (y0, y1), (z0, z1) = A.palm_box(SIZE)
    model.place(WEARER + "palm", "wearer", add_mesh(model, parts.box(x0, x1, y0, y1, z0, z1).val()), np.eye(4))
    return model


# --- Motion -----------------------------------------------------------------------------------------------------------
def hand_pose(turn: float) -> dict[str, float]:
    """The hand `turn` of the way round the loop: home, eased to the loose fist at the half, and back."""
    q = dict(K.HAND_HOME)
    for joint, share in FLEX.items():
        closed = (1.0 - math.cos(math.tau * (turn - LAG[joint.split("_")[0]]))) / 2.0
        q[joint] += closed * share * (K.HAND_RANGE[joint][1] - q[joint])
    return q


def near(a, b, tolerance: float = 1e-6) -> bool:
    return float(np.max(np.abs(np.asarray(a, float) - np.asarray(b, float)))) < tolerance


def check_pose(scene: check.Scene, q: dict[str, float]) -> dict[str, float]:
    """Hold a hand pose to the repository's rules. Returns the servo angles, in degrees from home."""
    for joint, (lo, hi) in K.HAND_RANGE.items():
        assert lo <= q[joint] <= hi, f"{joint} = {q[joint]:.1f} is outside ({lo}, {hi})"
    for finger in P.FINGERS:
        lo, hi = K.abd_range(finger, q[f"{finger}_mcp"])
        assert lo <= q[f"{finger}_abd"] <= hi, f"{finger} cannot abduct {q[f'{finger}_abd']:.1f} at this flexion"
    servos = K.servo_angles(HAND, q)
    for joint in P.JOINTS:
        assert joint.lo <= servos[joint.name] <= joint.hi, f"{joint.code} at {servos[joint.name]:.1f} is past its limit"
    back = K.hand_angles(HAND, servos)
    assert near([back[n] for n in K.HAND_NAMES], [q[n] for n in K.HAND_NAMES]), "servo angles do not give the pose back"
    assert scene.feasible(q), "the hand cannot make this pose"
    assert not scene.clashes(q), scene.clashes(q)
    assert not scene.pinch(q), scene.pinch(q)
    return servos


def deck_poses(q: dict[str, float], lengths: dict[str, float]) -> dict[str, np.ndarray]:
    """Pose of every exported link in the deck frame, in millimetres, with the chain checked shut.

    cad.assembly.link_frames gives each link from the hand pose alone. The checks go the other way round the
    chain, through functions link_frames does not use for that link, so a frame that is wrong shows as a gap.
    """
    frames = A.link_frames(SIZE, q)
    out = {export_name(link): frames[link] for link in CARRIED}

    balls = K.hand_balls(HAND, q)
    for arm in K.ARMS.values():
        assert near(K.point(frames[f"{arm.name}_link2"], 0, 0, arm.b), balls[arm.name]), f"{arm.name} arm misses its saddle"
    for finger in P.FINGERS:
        elbow_arm = K.point(frames[f"{finger}_link2"], 0, *K.polar(P.COUPLER_ARM, P.COUPLER_PHASE_DEG))
        assert near(K.point(frames[f"{finger}_coupler"], 0, 0, P.LINK1), elbow_arm), f"{finger} coupler is off link 2"
    g = parts.thumb_ip(SIZE)
    tip_pin = K.point(frames["thumb_distal"], g["face"], *K.polar(P.THUMB_IP_CRANK, g["crank0"]))
    # the coupler's frame sits on the phalanx's own x (glove1 42d4343), so its pins are at the horn face's x in it
    assert near(K.point(frames["thumb_ip_coupler"], g["face"], 0, g["length"]), tip_pin), "thumb IP coupler is off the tip link"

    for name, (p0, p1) in A.rods(SIZE, q).items():
        finger, _, row = name.split("_")
        spec = K.RODS[finger, row]
        _, faces = K.rack_slot(finger, row)
        crank = frames[f"{finger}_crank_{row}"]
        assert near(p0, K.point(crank, faces * (P.CRANK_T + P.BALL_STANDOFF), 0, spec.radius)), f"{name} is off its crank"
        driven, phase = (frames[f"{finger}_link1"], P.ARM_PHASE_B_DEG) if row == "B" else (frames[f"{finger}_idler"], P.ARM_PHASE_C_DEG)
        assert near(p1, K.point(driven, spec.arm_x, *K.polar(spec.arm, phase))), f"{name} is off its driven arm"
        assert near(np.linalg.norm(p1 - p0), spec.length), f"{name} changed length"
        out[name.lower()] = between(p0, p1)

    for name, (p0, p1, _) in A.hand_capsules(SIZE, q).items():
        assert near(np.linalg.norm(p1 - p0), lengths[name]), f"{name} changed length"
        if name in frames:
            assert near(p0, K.point(frames[name])) and near(p1, K.point(frames[name], 0, 0, lengths[name])), name
            out[WEARER + name] = frames[name]
        else:  # the pinky: the hand model poses it inside hand_capsules and gives no frame
            out[WEARER + name] = between(p0, p1)
    out[WEARER + "palm"] = np.eye(4)
    return out


# --- Placing the model on the site's floor ----------------------------------------------------------------------------
def link_points(out: Path) -> dict[str, np.ndarray]:
    """Every vertex of each link, in the link's frame, read back from the model that was written."""
    written = Written(out)
    points = {}
    for link in written.manifest["links"]:
        clouds = [written.vertices(link["mesh"])] if link["mesh"] is not None else []
        for instance in link["instances"]:
            m = np.array(instance["matrix"]).reshape(4, 4).T
            clouds.append(written.vertices(instance["mesh"]) @ m[:3, :3].T + m[:3, 3])
        points[link["name"]] = np.concatenate(clouds)
    return points


def bounds(points: dict[str, np.ndarray], poses: list[dict[str, np.ndarray]], world: np.ndarray) -> dict[str, np.ndarray]:
    """Per link, [min, max] over the loop of its vertices under `world`."""
    box = {}
    for name, cloud in points.items():
        low, high = np.full(3, np.inf), np.full(3, -np.inf)
        for pose in poses:
            m = world @ pose[name]
            moved = cloud @ m[:3, :3].T + m[:3, 3]
            low, high = np.minimum(low, moved.min(0)), np.maximum(high, moved.max(0))
        box[name] = np.array([low, high])
    return box


def place_on_floor(points: dict[str, np.ndarray], poses: list[dict[str, np.ndarray]]) -> np.ndarray:
    """World from deck, in metres: fingers up, the back of the hand to +X, the wrist end on z = 0, centred."""
    turn = A.frame((0, -1, 0), (1, 0, 0), (0, 0, 1), (0, 0, 0))  # deck +X radial, +Y dorsal, +Z distal
    assert near(np.linalg.det(turn[:3, :3]), 1.0)
    box = bounds(points, poses, turn)
    lowest = min(box, key=lambda name: box[name][0, 2])
    assert lowest == WEARER + "palm", f"{lowest} is the lowest part, not the wrist end of the palm"
    assert near(box[lowest][0, 2], HAND.wrist_z / MM)
    low = np.min([b[0] for b in box.values()], axis=0)
    high = np.max([b[1] for b in box.values()], axis=0)
    world = turn.copy()
    world[:3, 3] = -(low[0] + high[0]) / 2, -(low[1] + high[1]) / 2, -low[2]
    return world


def quat_matrix(q: np.ndarray) -> np.ndarray:
    x, y, z, w = q
    return np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
            [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
            [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
        ]
    )


def verify(out: Path, world: np.ndarray, poses: list[dict[str, np.ndarray]], turns: list[dict[str, float]]) -> None:
    """Read the written loop back and hold it to the kinematics: frames, pushrod ends, and the seam."""
    written = Written(out)
    header = written.header
    motion = written.motion().astype(float)
    index = {name: k for k, name in enumerate(header["links"])}
    worst_p = worst_r = worst_rod = 0.0
    for frame, (pose, q) in enumerate(zip(poses, turns)):
        for name, k in index.items():
            want = world @ pose[name]
            worst_p = max(worst_p, float(np.linalg.norm(motion[frame, k, :3] - want[:3, 3])))
            worst_r = max(worst_r, float(np.abs(quat_matrix(motion[frame, k, 3:]) - want[:3, :3]).max()))
        for name, ends in A.rods(SIZE, q).items():
            p = motion[frame, index[name.lower()]]
            along = quat_matrix(p[3:])[:, 2] * np.linalg.norm(ends[1] - ends[0]) / MM
            for got, end in zip((p[:3], p[:3] + along), ends):
                want = world @ np.append(end / MM, 1.0)
                worst_rod = max(worst_rod, float(np.linalg.norm(got - want[:3])))
    assert worst_p < 1e-6 and worst_r < 1e-5 and worst_rod < 1e-5, (worst_p, worst_r, worst_rod)
    steps = np.linalg.norm(np.diff(motion[:, :, :3], axis=0, append=motion[:1, :, :3]), axis=2).max(1)
    turn_dots = np.sum(motion[:, :, 3:] * np.roll(motion[:, :, 3:], -1, axis=0), axis=2)
    assert steps[-1] <= 1.5 * max(steps[0], steps[-2]) and turn_dots.min() > 0.99, "the loop jumps"
    print(
        f"frame check: position {worst_p * 1e6:.2f} um, rotation {worst_r:.1e}, pushrod ends {worst_rod * 1e6:.2f} um; "
        f"seam step {steps[-1] * 1000:.2f} mm between {steps[-2] * 1000:.2f} and {steps[0] * 1000:.2f}, "
        f"largest {steps.max() * 1000:.2f} mm"
    )
    still = [name for name, k in index.items() if np.ptp(motion[:, k], axis=0).max() < 1e-7]
    print(f"links that hold still in this loop: {' '.join(still)}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    sha = read_commit_sha(Path.cwd())

    links = build_model(sha).write(args.out)
    manifest = Written(args.out).manifest
    size = (args.out / "model.bin.gz").stat().st_size
    print(f"budget: {manifest['triangles']} of 150000 triangles, model.bin.gz {size / 1e6:.2f} of 1.5 MB")
    assert manifest["triangles"] <= 150_000 and size <= 1_500_000

    scene = check.Scene(SIZE)
    scene.instances = instances()  # the clash and pinch checks see the coupler where it is drawn
    lengths = {name: float(np.linalg.norm(p1 - p0)) for name, (p0, p1, _) in A.hand_capsules(SIZE).items()}
    turns = [hand_pose(frame / FRAMES) for frame in range(FRAMES)]
    assert near(list(hand_pose(1.0).values()), list(turns[0].values()), 1e-9), "the loop does not close"
    servos = [check_pose(scene, q) for q in turns]
    poses = [{name: metres(m) for name, m in deck_poses(q, lengths).items()} for q in turns]
    assert set(poses[0]) == set(links), set(poses[0]) ^ set(links)

    world = place_on_floor(link_points(args.out), poses)
    motion = np.array([[pose7(world @ pose[name]) for name in links] for pose in poses])
    for frame in range(1, FRAMES):  # a quaternion and its negative are one rotation: keep the sign steady
        flip = np.sum(motion[frame, :, 3:] * motion[frame - 1, :, 3:], axis=1) < 0
        motion[frame, flip, 3:] *= -1
    write_motion(
        args.out,
        {"repository": "glove1", "commit": sha, "size": SIZE},
        "A hand pose per frame, from home to a loose fist and back on a cosine. cad/assembly.py and cad/kinematics.py "
        "place the arms, cranks and pushrods for it. Every frame passes the clash, pinch and joint-limit checks.",
        links,
        motion,
        FPS,
        extra={
            "joints": [{"code": j.code, "name": j.name, "lo": j.lo, "hi": j.hi} for j in P.JOINTS],
            "handJoints": list(K.HAND_NAMES),
            "jointLayout": "servoDeg Float32 [frame][joint], degrees from home. handDeg Float32 [frame][handJoint], degrees.",
        },
        arrays={
            "servoDeg": np.array([[s[j.name] for j in P.JOINTS] for s in servos]),
            "handDeg": np.array([[q[n] for n in K.HAND_NAMES] for q in turns]),
        },
    )
    verify(args.out, world, poses, turns)

    box = bounds(link_points(args.out), poses, world)
    low = np.min([b[0] for b in box.values()], axis=0)
    high = np.max([b[1] for b in box.values()], axis=0)
    print(f"box over the loop: min {low.round(4)}, max {high.round(4)} m")
    for name in sorted({group(link) for link in links}):
        print(f"  {name}: {' '.join(link for link in links if group(link) == name)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
