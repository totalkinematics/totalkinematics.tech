"""Export hand1 for the site: every printed part and servo body from its CAD as a display mesh and drawing lines,
and a loop of the fingers closing and opening in a wave, posed by the repository's own forward kinematics.

Run with the hand1 repository's environment, from a checkout of that repository:

    cd <hand1 checkout>
    uv run python <site>/scripts/export_hand1.py --out <site>/public/hand1

Writes model.json, model.bin.gz, motion.json and motion.bin. Reads the repository and changes nothing in it.
"""

from __future__ import annotations

import argparse
import gzip
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path.cwd()))
sys.path.insert(0, str(Path(__file__).parent))

import cadquery as cq  # noqa: E402
import trimesh  # noqa: E402
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform  # noqa: E402
from OCP.gp import gp_Trsf  # noqa: E402

from app.poses import load_presets  # noqa: E402
from cad import build_all  # noqa: E402
from cad import forearm as F  # noqa: E402
from cad import kinematics as K  # noqa: E402
from cad import parameters as P  # noqa: E402
from cad import wrist_bay as WB  # noqa: E402
from tkmodel import MM, Model, pose7, write_motion  # noqa: E402

FPS = 30
LOOP_S = 5.0
# The wave: each finger takes MOVE_S to close, the next starts STAGGER_S after it, and the thumb goes last. They
# open the same way from OPEN_AT_S and finish in the same order. The hand is open and still for the rest of the loop.
ORDER = ("pinky", "ring", "middle", "index", "thumb")
CLOSE_AT_S, OPEN_AT_S, STAGGER_S, MOVE_S = 0.2, 2.6, 0.28, 0.85
# In the fist the thumb lies over the index finger, so the index cannot uncurl under it: with the thumb starting
# after the index, tests/test_clash.py's check finds thumb_distal in index_intermediate. The thumb therefore starts
# to open this much early, with the middle finger, and takes that much longer, so it still arrives last.
THUMB_EARLY_S = 2 * STAGGER_S

STATIC = "body"  # everything that holds still in this loop: roll base, forearm, wrist, palm, knuckle blocks
GROUP = {"body": "body", "thumb": "thumb", **{f: "fingers" for f in P.FINGER_NAMES}}

# Hand frame to the site's: palm (-Y) towards +X, the roll base's underside on the floor, the roll axis on x = y = 0.
WORLD = K.trans(0.0, 0.0, -F.BASE_Z0) @ K.rot("z", 90.0)


def metres(matrix: np.ndarray) -> np.ndarray:
    out = matrix.copy()
    out[:3, 3] /= MM
    return out


def moved(shape, matrix: np.ndarray):
    """A CadQuery shape moved by a rigid 4x4 in millimetres."""
    if np.allclose(matrix, np.eye(4), atol=1e-12):
        return shape
    turn = gp_Trsf()
    turn.SetValues(*(float(v) for v in matrix[:3].flatten()))  # takes a product of rotations as the rotation it is
    return cq.Shape.cast(BRepBuilderAPI_Transform(shape.wrapped, turn, True).Shape())


def box_of(shape) -> np.ndarray:
    b = shape.BoundingBox()
    return np.array([[b.xmin, b.ymin, b.zmin], [b.xmax, b.ymax, b.zmax]])


# --- Motion ------------------------------------------------------------------------
def ease(u: float) -> float:
    """Minimum-jerk step from 0 to 1: no speed and no acceleration at either end."""
    u = min(max(u, 0.0), 1.0)
    return u * u * u * (10.0 - 15.0 * u + 6.0 * u * u)


def closed_share(chain: str, t: float) -> float:
    """How far a finger or the thumb is from open (0) to closed (1) at time t."""
    lag = ORDER.index(chain) * STAGGER_S
    early = THUMB_EARLY_S if chain == "thumb" else 0.0
    return ease((t - CLOSE_AT_S - lag) / MOVE_S) - ease((t - OPEN_AT_S - lag + early) / (MOVE_S + early))


def joint_angles(open_pose: dict[str, float], fist: dict[str, float], t: float) -> dict[str, float]:
    """The 18 joint angles at time t, in degrees: every joint of a chain goes from the app's open preset towards
    its fist preset by that chain's share. The wrist and the roll are in no chain and stay at the open pose."""
    q = dict(open_pose)
    for chain in ORDER:
        share = closed_share(chain, t)
        for name in K.JOINT_NAMES:
            if name.startswith(f"{chain}_"):
                q[name] = open_pose[name] + (fist[name] - open_pose[name]) * share
    return q


def loop_angles() -> list[dict[str, float]]:
    last = len(ORDER) - 1
    assert CLOSE_AT_S >= 0.0 and OPEN_AT_S + last * STAGGER_S + MOVE_S <= LOOP_S, "the wave does not fit the loop"
    assert CLOSE_AT_S + last * STAGGER_S + MOVE_S <= OPEN_AT_S, "the thumb is not closed before the hand opens"
    presets = load_presets()
    frames = round(LOOP_S * FPS)
    return [joint_angles(presets["open"], presets["fist"], i / FPS) for i in range(frames + 1)]


# --- The repository's own checks, on this loop ----------------------------------------
def stl_meshes() -> dict[str, trimesh.Trimesh]:
    return {s: trimesh.load(Path.cwd() / "stl" / s, force="mesh") for s in sorted({i.stl for i in K.INSTANCES})}


def thumb_gap(q: dict[str, float], meshes: dict[str, trimesh.Trimesh]) -> float:
    """Least distance, in mm, from the thumb's phalanges to the fingers and the palm."""
    placed = K.instance_transforms(q)
    thumb, rest = trimesh.collision.CollisionManager(), trimesh.collision.CollisionManager()
    for i in K.INSTANCES:
        chain = i.link.split("_")[0]
        if chain == "thumb" and K.LINK_PARENT[i.link] != "hand":
            thumb.add_object(i.name, meshes[i.stl], placed[i.name])
        elif chain in P.FINGER_NAMES or i.name in ("palm", "palm_cover"):
            rest.add_object(i.name, meshes[i.stl], placed[i.name])
    return float(thumb.min_distance_other(rest))


def clashes(angles: list[dict[str, float]], meshes: dict[str, trimesh.Trimesh]) -> list[tuple[int, str, str]]:
    """Frames where printed parts on different links touch, found as tests/test_clash.py finds them."""
    link = {i.name: i.link for i in K.INSTANCES}
    manager = trimesh.collision.CollisionManager()
    for i in K.INSTANCES:
        manager.add_object(i.name, meshes[i.stl], np.eye(4))
    out = []
    for frame, q in enumerate(angles):
        for name, m in K.instance_transforms(q).items():
            manager.set_transform(name, m)
        _, names = manager.in_collision_internal(return_names=True)
        out += [(frame, *pair) for pair in sorted({tuple(sorted(p)) for p in names if link[p[0]] != link[p[1]]})]
    return out


# --- Geometry ----------------------------------------------------------------------
def export_geometry(out: Path, sha: str, moving: set[str]) -> tuple[list[str], dict[str, str]]:
    """The model, and which of its links each of the repository's kinematic links went into."""
    model = Model("hand1", sha)
    home = K.link_transforms()
    cad = {f"{group}/{name}.stl": wp.val() for group, name, wp, _ in build_all.part_table()}
    assert {i.stl for i in K.INSTANCES} == set(cad), "the CAD's part table and the kinematics' instances differ"
    link_of = {k: k if k in moving else STATIC for k in K.LINK_PARENT}
    foot = box_of(moved(cad["forearm/roll_base.stl"], WORLD @ home["base"]))
    assert np.abs(foot.sum(0)[:2]).max() < 1e-6 and abs(foot[0][2]) < 1e-6, f"the roll base is not centred on the floor: {foot}"

    def frame(k_link: str) -> np.ndarray:
        """Model link from the kinematics' link, in millimetres. A moving link keeps the kinematics' frame; the
        static link is in the world frame, so it needs no pose."""
        return np.eye(4) if k_link in moving else WORLD @ home[k_link]

    def group(k_link: str) -> str:
        return GROUP[STATIC if k_link not in moving else k_link.split("_")[0]]

    repeats: dict[str, int] = {}
    for stl in sorted(cad):
        if sum(1 for i in K.INSTANCES if i.stl == stl) > 1:
            repeats[stl] = model.shared(cad[stl], tolerance=0.2, min_line_mm=0.4)
    triangles = 0
    for i in K.INSTANCES:
        place = frame(i.link) @ i.local
        if i.stl in repeats:
            model.place(link_of[i.link], group(i.link), repeats[i.stl], metres(place))
        else:
            triangles += model.add(link_of[i.link], group(i.link), moved(cad[i.stl], place))
    print(f"printed parts: {len(K.INSTANCES)} placed, {len(repeats)} of them shared meshes, {triangles} own triangles")

    # Servo bodies: the CAD's nominal envelopes. The fifteen MG90S are one box turned onto either face of the spine.
    first = F.slots()[0]
    canonical = F.mg90s_envelope(*first[1:]).val()
    servo = model.shared(canonical, tolerance=0.2, min_line_mm=0.4)
    for _, (_, side, col, z) in zip(K.MG90S_JOINTS, F.slots()):
        turn = K.rot("x", 0.0 if side == first[1] else 180.0)
        seat = turn @ K.trans(-first[2] * P.SERVO_COLUMN_X, 0.0, -first[3])  # the first slot's body, centred on the Z axis
        place = K.trans(col * P.SERVO_COLUMN_X, 0.0, z) @ seat
        gap = np.abs(box_of(moved(canonical, place)) - box_of(F.mg90s_envelope(side, col, z).val())).max()
        assert gap < 1e-6, f"MG90S at side {side}, column {col}, z {z}: the shared box lands {gap:.4f} mm off the CAD's"
        model.place(STATIC, GROUP[STATIC], servo, metres(frame("forearm") @ place))
    for _, flip, z in F.wrist_servos():
        model.add(STATIC, GROUP[STATIC], moved(F.wrist_servo_envelope(flip, z).val(), frame("forearm")))
    model.add(STATIC, GROUP[STATIC], moved(WB.yaw_servo_envelope().val(), frame("forearm")))
    return model.write(out), link_of


# --- Reading back what was written -------------------------------------------------
def quat_matrix(q: np.ndarray) -> np.ndarray:
    x, y, z, w = (float(v) for v in q)
    return np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
            [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
            [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
        ]
    )


class Written:
    """The four files as the site will read them."""

    def __init__(self, out: Path) -> None:
        self.manifest = json.loads((out / "model.json").read_text())
        self.geometry = gzip.decompress((out / "model.bin.gz").read_bytes())
        self.header = json.loads((out / "motion.json").read_text())
        offset, count = self.header["motion"]
        motion = np.frombuffer((out / "motion.bin").read_bytes(), np.float32, count, offset)
        self.motion = motion.reshape(self.header["frames"], len(self.header["links"]), 7).astype(np.float64)

    def pose(self, frame: int, link: str) -> np.ndarray:
        p = self.motion[frame, self.header["links"].index(link)]
        m = np.eye(4)
        m[:3, :3] = quat_matrix(p[3:])
        m[:3, 3] = p[:3]
        return m

    def box(self, frame: int, link: str) -> np.ndarray:
        """World bounding box of a link's triangles in a frame, in metres."""
        entry = next(e for e in self.manifest["links"] if e["name"] == link)
        world = self.pose(frame, link)
        parts = [(entry["mesh"], np.eye(4))] if entry["mesh"] is not None else []
        parts += [(i["mesh"], np.array(i["matrix"]).reshape(4, 4).T) for i in entry["instances"]]
        points = []
        for mesh, local in parts:
            offset, count = self.manifest["meshes"][mesh]["position"]
            v = np.frombuffer(self.geometry, np.float32, count, offset).reshape(-1, 3).astype(np.float64)
            m = world @ local
            points.append(v @ m[:3, :3].T + m[:3, 3])
        points = np.concatenate(points)
        return np.array([points.min(0), points.max(0)])


def check_frames(out: Path, angles: list[dict[str, float]], link_of: dict[str, str], meshes: dict[str, trimesh.Trimesh]) -> None:
    """Hold the written files to the repository's kinematics: every pose in every frame, and in spread frames
    each link's written triangles against the repository's STLs of that link, posed by cad/kinematics.py."""
    written = Written(out)
    links = written.header["links"]
    worst = 0.0
    for frame, q in enumerate(angles[:-1]):
        T = K.link_transforms(q, strict=True)
        for link in links:
            want = np.eye(4) if link == STATIC else metres(WORLD @ T[link])
            got = written.pose(frame, link)
            worst = max(worst, float(np.abs(got[:3, 3] - want[:3, 3]).max()), float(np.abs(got[:3, :3] - want[:3, :3]).max()) * 0.1)
    print(f"frame check: {len(angles) - 1} frames x {len(links)} links, worst {worst * 1e6:.2f} um against cad/kinematics.py")
    assert worst < 5e-6, f"a written pose is {worst * 1000:.4f} mm from the kinematics"

    worst_box, spread = 0.0, sorted({round(k * (len(angles) - 1) / 10) for k in range(10)})
    for frame in spread:
        placed = K.instance_transforms(angles[frame], strict=True)
        boxes: dict[str, list[np.ndarray]] = {}
        for i in K.INSTANCES:
            points = trimesh.transform_points(meshes[i.stl].vertices, metres(WORLD @ placed[i.name]) @ np.diag([1 / MM] * 3 + [1.0]))
            boxes.setdefault(link_of[i.link], []).append(points)
        assert set(boxes) == set(links)
        for link in links:
            points = np.concatenate(boxes[link])
            gap = float(np.abs(written.box(frame, link) - np.array([points.min(0), points.max(0)])).max())
            assert gap < 3e-4, f"frame {frame}: {link} lands {gap * 1000:.2f} mm off the repository's STLs"
            worst_box = max(worst_box, gap)
    print(f"mesh check: frames {spread}, every link within {worst_box * 1000:.3f} mm of its STLs' bounding box")

    low = min(float(written.box(f, link)[0][2]) for f in spread for link in links)
    base = written.box(0, STATIC)
    assert abs(float(base[0][2])) < 1e-6 and abs(low) < 1e-6, f"the model does not rest on z = 0: {low}"
    whole = np.array([np.min([written.box(f, link)[0] for f in spread for link in links], axis=0), np.max([written.box(f, link)[1] for f in spread for link in links], axis=0)])
    print(f"bounding box over the loop: min {whole[0].round(4)}, max {whole[1].round(4)} m")


# --- Main --------------------------------------------------------------------------
def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()

    angles = loop_angles()
    assert angles[-1] == angles[0], "the loop does not close"
    poses = [K.link_transforms(q, strict=True) for q in angles]
    moving = {k for k in K.LINK_PARENT if any(not np.allclose(T[k], poses[0][k], atol=1e-12) for T in poses)}
    assert not moving & {"base", "forearm", "ring", "hand"}, "the wrist or the roll moves"

    # Which way it faces: closed, every finger's PIP joint has swung out in front of the palm, towards +X.
    closed = max(range(len(angles)), key=lambda i: sum(closed_share(c, i / FPS) for c in ORDER))
    for f in P.FINGER_NAMES:
        pip_open, pip_closed = ((WORLD @ np.append(K.skeleton(angles[i])[f][2], 1.0))[0] for i in (0, closed))
        assert pip_closed > pip_open + P.FINGER_LENGTHS[f][0] / 2, f"{f} does not curl towards +X"

    meshes = stl_meshes()
    hits = clashes(angles[:-1], meshes)
    assert not hits, f"{len(hits)} clashes in the loop, first {hits[:6]}"
    fist_gap = thumb_gap(load_presets()["fist"], meshes)
    least = min(thumb_gap(q, meshes) for q in angles[:-1:3])
    assert least > fist_gap - 0.05, f"the thumb passes {least:.2f} mm from a finger, closer than the fist's own {fist_gap:.2f} mm"
    print(f"clash check: {len(angles) - 1} frames, no printed part touches another link's; the thumb stays {least:.2f} mm clear (fist preset: {fist_gap:.2f} mm)")

    links, link_of = export_geometry(args.out, sha, moving)
    motion = np.zeros((len(angles) - 1, len(links), 7))
    for frame, T in enumerate(poses[:-1]):
        for n, link in enumerate(links):
            pose = np.array(pose7(np.eye(4) if link == STATIC else metres(WORLD @ T[link])))
            before = motion[frame - 1, n, 3:] if frame else pose[3:]
            if pose[3:] @ before < 0.0:  # q and -q are one rotation; keep the sign that runs on from the frame before
                pose[3:] *= -1.0
            motion[frame, n] = pose
    seam = float(np.abs(np.array([pose7(np.eye(4) if link == STATIC else metres(WORLD @ poses[-1][link])) for link in links]) - motion[0]).max())
    assert seam < 1e-12 and float((motion[-1, :, 3:] * motion[0, :, 3:]).sum(1).min()) > 0.0, "the loop has a jump at its seam"

    joints = [{"name": j.name, "code": j.code, "servo": j.servo, "lo": j.lo, "hi": j.hi} for j in P.JOINTS]
    write_motion(
        args.out,
        {"repository": "hand1", "commit": sha, "poses": "app/presets/gestures.json open and fist"},
        "Joint angles eased between the app's open and fist presets, finger by finger, and posed by cad/kinematics.py "
        "with its coupler linkages. No simulator: the hand holds still on its roll base.",
        links,
        motion,
        FPS,
        extra={"joints": joints, "jointLayout": "jointData Float32 [frame][joint] angle in degrees."},
        arrays={"jointData": np.array([[q[j.name] for j in P.JOINTS] for q in angles[:-1]])},
    )
    check_frames(args.out, angles, link_of, meshes)
    for name in ("model.json", "model.bin.gz", "motion.json", "motion.bin"):
        print(f"  {name:13s} {(args.out / name).stat().st_size:8d} bytes")
    groups = {e["name"]: e["group"] for e in json.loads((args.out / "model.json").read_text())["links"]}
    print("links: " + ", ".join(f"{k} ({v})" for k, v in groups.items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
