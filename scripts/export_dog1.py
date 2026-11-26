"""Export dog1 for the site: its CAD parts as display meshes and drawing lines, and one loop of the simulated trot.

Run with the dog1 repository's environment, from that repository's root:

    cd <dog1 checkout>
    uv run python <site>/scripts/export_dog1.py --out <site>/public/dog1

Writes model.json and model.bin.gz (geometry), motion.json and motion.bin (the trot loop and a standing pose).

dog1 has no assembly module, so this file places each part from the stations in cad/parameters.py and the
builders' own layout functions, and then checks the result against the repository: the envelopes its clash checks
use, the MuJoCo model's pins and sites, and the firmware's forward kinematics.

Left out, because the repository has no solid for them: the motors' real shape (they are its envelope cylinders),
the link pins, the knee spacer, the shaft collar and clips, the rope, the boards and the wiring.

A link is one body of the MuJoCo model (sim/model.py), and its frame is that body's frame. The trot is the
firmware gait on the simulator at the README's 500 mm/s command. The simulator closes each knee with a soft
constraint that opens about half a millimetre, so the two passive hinges of every leg are set again from the
recorded crank angles with sim.model.passive_angles, which closes the five-bar exactly.
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import subprocess
import sys
from pathlib import Path

import cadquery as cq
import mujoco
import numpy as np
from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib

sys.path.insert(0, str(Path.cwd()))
sys.path.insert(0, str(Path(__file__).parent))

from tkmodel import MM, Model, drawing_lines, pose7, tessellate, write_motion  # noqa: E402

from cad import build_battery, build_capstan, build_carrier, build_chassis, build_ebox, build_hip, build_leg  # noqa: E402
from cad import check_motor_clearance  # noqa: E402
from cad import parameters as P  # noqa: E402
from sim import dog1_sim as S  # noqa: E402
from sim import firmware_lib as fw  # noqa: E402
from sim import model as M  # noqa: E402

FPS = int(P.TELEMETRY_RATE_HZ)  # the rate the repository's simulator reports state at; every frame is one of its states
STAND_SETTLE_S = 2.0  # sim.model.check_stand settles for as long
WALK_SETTLE_S = 4.0  # the speed and balance filters (0.25 s, 0.3 s) have long converged
STRIDE_CHOICES = (4, 3, 2, 1)  # the longest loop that closes within SEAM_OK wins
SEAM_OK = 0.5e-3
SEAM_MAX = 1.0e-3
README_SPEED = 0.43  # README "Key numbers": the 15 s average of this same run
SINK_MAX = 5e-3  # the simulator's foot contact is soft: a ball sinks 1 mm into the floor standing, 3 to 4 trotting
LOADED = 1e-3  # a ball this far into the floor carries weight

BODIES = ("abad", "crank_a", "distal_front", "crank_b", "distal_rear")
GROUPS = {"abad": "hip", "crank_a": "leg", "distal_front": "leg", "crank_b": "leg", "distal_rear": "leg"}
XH = P.BODY_LENGTH / 2
ZA = P.ABAD_AXIS_Z
MIRROR_X = np.diag([-1.0, 1.0, 1.0, 1.0])
MIRROR_Y = np.diag([1.0, -1.0, 1.0, 1.0])


def link_name(leg: str, body: str) -> str:
    return f"{leg.lower()}_{body}"


# ----------------------------------------------------------------------------------------------------------
# Placement (millimetres until a matrix is handed to the model)
# ----------------------------------------------------------------------------------------------------------
def shift(x: float, y: float, z: float) -> np.ndarray:
    m = np.eye(4)
    m[:3, 3] = (x, y, z)
    return m


def axis_frame(origin, axis) -> np.ndarray:
    """A frame at `origin` whose +Z is `axis`. Only used for parts that are round about that axis."""
    z = np.asarray(axis, float) / np.linalg.norm(axis)
    seed = np.array([1.0, 0.0, 0.0]) if abs(z[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
    x = seed - (seed @ z) * z
    x /= np.linalg.norm(x)
    m = np.eye(4)
    m[:3, 0], m[:3, 1], m[:3, 2], m[:3, 3] = x, np.cross(z, x), z, origin
    return m


def pitch_plane(clock: float, uw, y: float) -> np.ndarray:
    """A leg part's sketch frame in a left leg, relative to the hip pitch axis.

    cad/build_leg.py and cad/build_capstan.py sketch every leg part with the link along +X and extrude along +Z,
    the pitch axis, outboard on a left leg. `clock` is where the part's +X points in the pitch plane (0 straight
    down, positive forward, as in sim/model.py), `uw` is the part origin in that plane and `y` its inboard face.
    """
    s, c = math.sin(clock), math.cos(clock)
    m = np.eye(4)
    m[:3, 0] = (s, 0.0, -c)
    m[:3, 1] = (-c, 0.0, -s)
    m[:3, 2] = (0.0, 1.0, 0.0)
    m[:3, 3] = (uw[0], y, uw[1])
    return m


def box(shape) -> np.ndarray:
    """The shape's own bounding box. CadQuery's BoundingBox reads the display triangles once a shape has them."""
    b = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape.wrapped, b, False, False)
    x0, y0, z0, x1, y1, z1 = b.Get()
    return np.array([[x0, y0, z0], [x1, y1, z1]])


def corners(shape) -> np.ndarray:
    (x0, y0, z0), (x1, y1, z1) = box(shape)
    return np.array([[x, y, z, 1.0] for x in (x0, x1) for y in (y0, y1) for z in (z0, z1)])


class Assembly:
    """Places shared meshes into links and remembers where, in the body frame at the zero pose, for the checks."""

    def __init__(self, model: Model, origins: dict[str, np.ndarray]) -> None:
        self.model = model
        self.origins = origins
        self.mesh: dict[str, int] = {}
        self.shape: dict[str, object] = {}
        self.unframe: dict[str, np.ndarray] = {}
        self.placed: dict[str, tuple[str, np.ndarray]] = {}

    def shared(self, key: str, shape, frame: np.ndarray | None = None, mesh: int | None = None) -> None:
        """`frame` is the frame the shape was built at; instances are then placed by the frame they go to."""
        self.mesh[key] = self.model.shared(shape) if mesh is None else mesh
        self.shape[key] = shape
        self.unframe[key] = np.eye(4) if frame is None else np.linalg.inv(frame)

    def place(self, name: str, link: str, group: str, key: str, frame: np.ndarray) -> None:
        body_from_mesh = frame @ self.unframe[key]
        matrix = shift(*-self.origins[link]) @ body_from_mesh
        matrix[:3, 3] /= MM
        self.model.place(link, group, self.mesh[key], matrix)
        assert name not in self.placed, name
        self.placed[name] = (key, body_from_mesh)

    def box(self, name: str) -> np.ndarray:
        """Body-frame bounding box of a placed part. Exact, so only for placements square to the axes."""
        key, m = self.placed[name]
        r = m[:3, :3]
        assert np.allclose(np.abs(r).sum(0), 1.0) and np.allclose(np.abs(r).max(0), 1.0), f"{name} is not square to the axes"
        moved = (m @ corners(self.shape[key]).T).T[:, :3]
        return np.array([moved.min(0), moved.max(0)])

    def y_range(self, name: str) -> np.ndarray:
        """Body-frame extent along Y of a leg part: the pitch plane placement only maps the part's Z onto Y."""
        key, m = self.placed[name]
        assert np.allclose(np.abs(m[1, :3]), [0.0, 0.0, 1.0]), name
        y = (m @ corners(self.shape[key]).T).T[:, 1]
        return np.array([y.min(), y.max()])

    def inside(self, name: str, point) -> bool:
        """Is this body-frame point inside the placed part? Asked of the CAD solid itself."""
        key, m = self.placed[name]
        p = np.linalg.inv(m) @ np.array([*point, 1.0])
        return bool(self.shape[key].isInside(cq.Vector(*p[:3]), 1e-4))

    def point(self, name: str, local) -> np.ndarray:
        return (self.placed[name][1] @ np.array([*local, 1.0]))[:3]


def zero_origins(mj: mujoco.MjModel) -> tuple[dict[str, np.ndarray], mujoco.MjData]:
    """Every body's origin in the body frame at the zero pose, in millimetres. The frames are all parallel there."""
    data = mujoco.MjData(mj)
    data.qpos[:] = mj.qpos0
    data.qpos[0:3] = 0.0
    mujoco.mj_kinematics(mj, data)
    origins = {"torso": np.zeros(3)}
    for leg in M.LEGS:
        for body in BODIES:
            b = data.body(f"{leg}_{body}")
            assert np.allclose(b.xquat, [1.0, 0.0, 0.0, 0.0]), f"{leg}_{body} is turned at the zero pose"
            origins[link_name(leg, body)] = b.xpos * MM
    return origins, data


def ball_mesh(model: Model) -> tuple[object, int]:
    """The squash ball: a sphere of the repository's diameter. A sphere has no edges, so three great circles
    stand in for its outline: one in the pitch plane, one across the link and one along it."""
    r = P.FOOT_BALL_DIAMETER / 2
    sphere = cq.Solid.makeSphere(r)
    rings = cq.Compound.makeCompound(
        [cq.Edge.makeCircle(r, cq.Vector(0, 0, 0), cq.Vector(*n)) for n in ((0, 0, 1), (1, 0, 0), (0, 1, 0))]
    )
    vertices, triangles = tessellate(sphere, 0.4)
    return sphere, model.mesh(vertices, triangles, drawing_lines(rings, 1.5))


def build_geometry(sha: str) -> tuple[Model, mujoco.MjModel, dict]:
    mj = M.load()
    origins, zero = zero_origins(mj)
    model = Model("dog1", sha)
    asm = Assembly(model, origins)

    # Torso: the core, the brackets, the e-box and its lid, the battery cradle and the pack's envelope.
    z_ebox = P.BODY_HEIGHT / 2
    pack_x, pack_y = P.BATTERY_ENVELOPE_X / 2, P.BATTERY_ENVELOPE_Y / 2
    torso = {
        "chassis_core_front": build_chassis.core_half(front=True).val(),
        "chassis_core_rear": build_chassis.core_half(front=False).val(),
        "cam_mount": build_chassis.cam_mount().val(),
        "tof_mount": build_chassis.tof_mount().val(),
        "ebox": build_ebox.ebox().val().translate(cq.Vector(0, 0, z_ebox)),
        "ebox_lid": build_ebox.lid().val().translate(cq.Vector(0, 0, z_ebox + P.EBOX_HEIGHT)),
        "battery_cradle": build_battery.battery_cradle().val(),
        "battery": build_hip._box(-pack_x, pack_x, -pack_y, pack_y, build_battery.Z_CAV0,
                                  build_battery.Z_CAV0 + P.BATTERY_ENVELOPE_Z).val(),
    }
    for name, shape in torso.items():
        print(f"  {name:28s} {model.add('torso', 'torso', shape):7d} tris", flush=True)

    # Parts that repeat.
    asm.shared("hip_block", build_hip.hip_block_front().val())
    fronts = {side: build_carrier.carrier_front(side) for side in build_carrier.SIDES}
    for side, wp in fronts.items():
        asm.shared(f"carrier_{side}", wp.val())
    asm.shared("pitch_shaft", build_carrier.pitch_shaft(1))
    r_centre = P.CAPSTAN_CENTRE_DIST

    def pitch_motor_frame(end: str, side: int, joint: str) -> np.ndarray:
        """Mount face centre of a pitch motor, +Z along its body, which runs inboard (check_motor_clearance)."""
        psi = math.radians(P.pitch_motor_clock_deg(end, joint))
        x = (XH if end == "front" else -XH) + r_centre * math.sin(psi)
        return axis_frame((x, side * P.PITCH_MOTOR_FACE_Y, ZA - r_centre * math.cos(psi)), (0, -side, 0))

    asm.shared("motor", check_motor_clearance.pitch_motor("front", 1, "A"), pitch_motor_frame("front", 1, "A"))
    drum_frame = axis_frame((0, 0, 0), (0, 0, 1))
    asm.shared("small_drum_a", build_capstan.small_drum().val(), drum_frame)
    asm.shared("small_drum_b", build_capstan.small_drum(P.SMALL_DRUM_B_HUB_EXT).val(), drum_frame)
    asm.shared("crank", build_leg.crank().val())
    asm.shared("distal_front", build_leg.distal_front().val())
    asm.shared("distal_rear", build_leg.distal_rear_left().val())
    asm.shared("foot_cup", build_leg.foot_cup().val())
    for end, corner in (("front", "FL"), ("rear", "BL")):
        for joint in build_capstan.JOINTS:
            asm.shared(f"drum_{end}_{joint}", build_capstan.pitch_drum(corner, joint).val())
    ball, ball_id = ball_mesh(model)
    asm.shared("ball", ball, mesh=ball_id)

    # Each end of the torso: the hip block with both ab/ad motors and their small drums. The rear is the front
    # mirrored fore-aft (D15).
    for end, fore in (("front", np.eye(4)), ("rear", MIRROR_X)):
        asm.place(f"{end} hip block", "torso", "torso", "hip_block", fore)
        for side in build_hip.SIDES:
            v = build_hip.drive_stations(side)
            tag = f"{end} {'left' if side > 0 else 'right'} ab/ad"
            facing = (v["facing"], 0, 0)
            motor = axis_frame((v["motor"][0], v["motor_y"], v["motor_z"]), facing)
            drum = axis_frame((v["motor_end"], v["motor_y"], v["motor_z"]), tuple(-a for a in facing))
            if end == "rear":
                motor = axis_frame(MIRROR_X[:3, :3] @ motor[:3, 3], MIRROR_X[:3, :3] @ motor[:3, 2])
                drum = axis_frame(MIRROR_X[:3, :3] @ drum[:3, 3], MIRROR_X[:3, :3] @ drum[:3, 2])
            asm.place(f"{tag} motor", "torso", "torso", "motor", motor)
            asm.place(f"{tag} small drum", "torso", "torso", "small_drum_a", drum)

    # Legs.
    half = math.radians(P.zero_pose_crank_half_angle_deg())
    drum_clock = math.radians(P.CRANK_DRUM_CLOCK_DEG)
    ea0, eb0, k0, _f0 = M.planar_pose(0.0, 0.0)
    foot_x, foot_y = build_leg.foot_centre_in_link()
    cup_z = P.LINK_THICK + P.FOOT_SPIGOT_LEN
    ball_z = cup_z + P.FOOT_CUP_THICK + P.FOOT_BALL_DIAMETER / 2
    pins: dict[str, dict[str, tuple[str, np.ndarray]]] = {}
    for leg in M.LEGS:
        end, side = M.leg_end(leg), M.leg_side(leg)
        fore = np.eye(4) if end == "front" else MIRROR_X
        sx = 1.0 if end == "front" else -1.0
        carrier = link_name(leg, "abad")
        asm.place(f"{leg} carrier", carrier, "hip", f"carrier_{side}", fore)
        asm.place(f"{leg} pitch shaft", carrier, "hip", "pitch_shaft", fore @ (np.eye(4) if side > 0 else MIRROR_Y))
        for joint in build_carrier.JOINTS:
            st = build_carrier.pitch_stations(joint)
            cx, cz = build_carrier.pitch_xz(r_centre, st["clock"])
            asm.place(f"{leg} pitch motor {joint}", carrier, "hip", "motor", pitch_motor_frame(end, side, joint))
            asm.place(f"{leg} pitch small drum {joint}", carrier, "hip", f"small_drum_{joint.lower()}",
                      axis_frame((sx * cx, side * st["y_sd0"], cz), (0, side, 0)))

        # The five-bar is the same at all four corners; a right leg is a left leg mirrored through the pitch plane.
        hip = shift(sx * XH, 0.0, ZA) @ (np.eye(4) if side > 0 else MIRROR_Y)

        def at(clock: float, uw, y: float) -> np.ndarray:
            return hip @ pitch_plane(clock, uw, y)

        for joint, clock, y_crank, y_drum in (("A", half, P.CRANK_A_Y0, P.PITCH_DRUM_INNER_Y),
                                              ("B", -half, P.CRANK_B_Y0, P.DRUM_B_Y0)):
            link = link_name(leg, f"crank_{joint.lower()}")
            asm.place(f"{leg} crank {joint}", link, "leg", "crank", at(clock, (0, 0), y_crank))
            asm.place(f"{leg} drum {joint}", link, "leg", f"drum_{end}_{joint}", at(clock + drum_clock, (0, 0), y_drum))
        front, rear = link_name(leg, "distal_front"), link_name(leg, "distal_rear")
        rear_frame = at(M._clock(k0 - eb0), eb0, P.DISTAL_REAR_Y0)
        asm.place(f"{leg} distal front", front, "leg", "distal_front", at(M._clock(k0 - ea0), ea0, P.DISTAL_FRONT_Y0))
        asm.place(f"{leg} distal rear", rear, "leg", "distal_rear", rear_frame)
        asm.place(f"{leg} foot cup", rear, "leg", "foot_cup", rear_frame @ shift(foot_x, foot_y, cup_z))
        asm.place(f"{leg} ball", rear, "leg", "ball", rear_frame @ shift(foot_x, foot_y, ball_z))

        def pin(name: str, link: str, local, on_plane: bool = True) -> tuple[str, np.ndarray]:
            """A point of a placed CAD part in its link's frame, in metres. A pin is compared on the link plane."""
            p = asm.point(name, local) - origins[link]
            if on_plane:
                p[1] = 0.0
            return link, p / MM

        pins[leg] = {
            "elbow A on the crank": pin(f"{leg} crank A", link_name(leg, "crank_a"), (P.LEG_UPPER_LINK_C, 0, 0)),
            "elbow A on the link": pin(f"{leg} distal front", front, (0, 0, 0)),
            "elbow B on the crank": pin(f"{leg} crank B", link_name(leg, "crank_b"), (P.LEG_UPPER_LINK_C, 0, 0)),
            "elbow B on the link": pin(f"{leg} distal rear", rear, (0, 0, 0)),
            "knee on the front link": pin(f"{leg} distal front", front, (P.LEG_LOWER_LINK_D, 0, 0)),
            "knee on the rear link": pin(f"{leg} distal rear", rear, (P.LEG_LOWER_LINK_D, 0, 0)),
            "ball": pin(f"{leg} ball", rear, (0, 0, 0), on_plane=False),
        }

    check_placement(asm, fronts, zero, pins, origins)
    for key, mesh in asm.mesh.items():
        print(f"  {key:28s} {model.meshes[mesh]['index'][1] // 3:7d} tris (shared)")
    return model, mj, pins


def check_placement(asm: Assembly, fronts: dict, zero: mujoco.MjData, pins: dict, origins: dict) -> None:
    """The placed parts against the repository's own solids, envelopes, model and kinematics, at the zero pose."""

    def same_box(name: str, reference, tolerance: float = 1e-3) -> None:
        gap = float(np.abs(asm.box(name) - box(reference)).max())
        assert gap < tolerance, f"{name} lands {gap:.3f} mm off the repository's solid"

    def same_range(name: str, side: int, y0: float, y1: float) -> None:
        want = np.sort([side * y0, side * y1])
        gap = float(np.abs(asm.y_range(name) - want).max())
        assert gap < 1e-3, f"{name} is {gap:.3f} mm off its station along the pitch axis"

    named = build_carrier.parts(fronts)
    same_box("rear hip block", build_hip.hip_block_rear().val())
    for end in ("front", "rear"):
        for side in build_hip.SIDES:
            tag = f"{end} {'left' if side > 0 else 'right'} ab/ad"
            motor = check_motor_clearance.abad_motor_with_magnet(side)
            drum = build_hip.small_drum_envelope(side, 0.0)
            same_box(f"{tag} motor", motor if end == "front" else motor.mirror("YZ"))
            same_box(f"{tag} small drum", drum if end == "front" else drum.mirror("YZ"))

    link_y = {name: (y0, y1) for name, y0, y1, _ in build_carrier.link_bodies()}
    tangent = P.CAPSTAN_TANGENT_DEG
    r_rim = P.LARGE_DRUM_RIM_R - 2.0
    r_bolt = P.CRANK_BOLT_CIRCLE_D / 2
    half = P.zero_pose_crank_half_angle_deg()
    worst_pin = 0.0
    for i, leg in enumerate(M.LEGS):
        end, side = M.leg_end(leg), M.leg_side(leg)
        sx = 1.0 if end == "front" else -1.0

        def at(clock_deg: float, r: float, y: float) -> tuple[float, float, float]:
            t = math.radians(clock_deg)
            return sx * XH + r * math.sin(t), side * y, ZA - r * math.cos(t)

        same_box(f"{leg} carrier", named[f"carrier_{leg.lower()}"].val())
        shaft = build_carrier.pitch_shaft(side)
        same_box(f"{leg} pitch shaft", shaft if end == "front" else shaft.mirror("YZ"))
        envelopes = {name: solid for name, solid, _ in build_hip.pitch_parts(side)}
        for joint in build_carrier.JOINTS:
            same_box(f"{leg} pitch motor {joint}", check_motor_clearance.pitch_motor(end, side, joint))
            drum = envelopes[f"pitch small drum {joint}"]
            same_box(f"{leg} pitch small drum {joint}", drum if end == "front" else drum.mirror("YZ"))

        # Stations along the pitch axis, from the clash check's own table of the stack (build_carrier.link_bodies).
        y_foot = link_y["foot spigot and cup"]
        same_range(f"{leg} crank A", side, *link_y["crank A"])
        same_range(f"{leg} crank B", side, *link_y["crank B"])
        same_range(f"{leg} distal front", side, *link_y["front distal link"])
        same_range(f"{leg} distal rear", side, link_y["rear distal link"][0], y_foot[1] - P.FOOT_CUP_THICK)
        same_range(f"{leg} foot cup", side, y_foot[1] - P.FOOT_CUP_THICK, y_foot[1])
        for joint, band in zip(build_carrier.JOINTS, build_carrier.pitch_drum_bands(side)):
            b = box(band)[:, 1] * side
            same_range(f"{leg} drum {joint}", side, b.min() + 0.5, b.max() - 0.5)

        for joint, crank_clock, y_crank, rng in (("A", half, P.CRANK_A_Y0, P.JOINT_A_RANGE_DEG),
                                                 ("B", -half, P.CRANK_B_Y0, P.JOINT_B_RANGE_DEG)):
            drum, crank = f"{leg} drum {joint}", f"{leg} crank {joint}"
            y_drum = y_crank - P.LARGE_DRUM_RIM_THICK / 2
            # The rim is under both rope tangent points of this corner's motor over the whole joint range, and the
            # open side of the sector faces away from the motor (build_capstan.rope_on_rim, in the body frame).
            motor = P.pitch_motor_clock_deg(end, joint)
            for q in np.linspace(-rng, rng, 25):
                for s in (-1, 1):
                    assert asm.inside(drum, at(motor + s * tangent - q, r_rim, y_drum)), f"{drum}: rope leaves the rim"
            assert not asm.inside(drum, at(motor + 180.0, r_rim, y_drum)), f"{drum}: sector faces away from its motor"
            # The crank's three bolt holes sit over the drum's three insert holes.
            for a in build_capstan.crank_bolt_angles_deg():
                clock = crank_clock + P.CRANK_DRUM_CLOCK_DEG - a
                assert not asm.inside(crank, at(clock, r_bolt, y_crank + P.LINK_THICK / 2)), f"{crank}: no bolt hole"
                assert not asm.inside(drum, at(clock, r_bolt, y_crank - 1.0)), f"{drum}: no insert hole"
                between = clock + 180.0 / P.CRANK_BOLT_COUNT
                assert asm.inside(crank, at(between, r_bolt, y_crank + P.LINK_THICK / 2)), crank
                assert asm.inside(drum, at(between, r_bolt, y_crank - 1.0)), drum

        # Pins and the ball against the MuJoCo model, and the ball against the firmware's forward kinematics.
        def body_point(name: str) -> np.ndarray:
            link, p = pins[leg][name]
            return origins[link] + p * MM

        on_plane = np.array([1.0, 0.0, 1.0])
        targets = {
            "elbow A on the crank": zero.body(f"{leg}_distal_front").xpos * MM,
            "elbow B on the crank": zero.body(f"{leg}_distal_rear").xpos * MM,
            "knee on the front link": zero.site(f"{leg}_knee_f").xpos * MM,
            "knee on the rear link": zero.site(f"{leg}_knee_r").xpos * MM,
        }
        for name, target in targets.items():
            worst_pin = max(worst_pin, float(np.linalg.norm((body_point(name) - target) * on_plane)))
        ball = body_point("ball")
        worst_pin = max(worst_pin, float(np.linalg.norm(ball - zero.site(f"{leg}_foot").xpos * MM)))
        worst_pin = max(worst_pin, float(np.linalg.norm(ball - fw.fk(i, np.zeros(3)))))
        assert abs(abs(ball[1]) - P.FOOT_CENTRE_Y) < 1e-6
    assert worst_pin < 1e-2, f"CAD pins and balls are {worst_pin:.3f} mm off the model at the zero pose"
    print(f"placement: {len(asm.placed)} placed parts agree with the repository's solids and stations; "
          f"pins and balls within {worst_pin * 1000:.2f} um of the MuJoCo model and firmware FK at the zero pose")


# ----------------------------------------------------------------------------------------------------------
# Motion
# ----------------------------------------------------------------------------------------------------------
def joint_addresses(mj: mujoco.MjModel) -> list[int]:
    return [int(mj.joint(f"{leg}_{j}").qposadr[0]) for leg in M.LEGS for j in M.JOINTS]


def simulate(mj: mujoco.MjModel) -> tuple[np.ndarray, np.ndarray, np.ndarray, float]:
    """sim/dog1_sim.run's own loop, keeping every state: the standing state, the trot's states and gait phases."""
    data = mujoco.MjData(mj)
    M.reset_stand(mj, data)
    ctl = S.Controller(mj, data)
    for _ in range(round(STAND_SETTLE_S / ctl.dt)):
        ctl.step()
    stand = data.qpos.copy()

    M.reset_stand(mj, data)
    ctl = S.Controller(mj, data)
    for _ in range(round(S.SETTLE_S / ctl.dt)):
        ctl.step()
    yaw0 = S.yaw_of(data.qpos[3:7])
    states, phases = [data.qpos.copy()], [ctl.gait.phase]
    for _ in range(S.DEFAULT_STEPS):
        wz = -S.HEADING_GAIN * S.wrap(S.yaw_of(data.qpos[3:7]) - yaw0)
        ctl.step(S.DEFAULT_VX, 0.0, wz, True)
        states.append(data.qpos.copy())
        phases.append(ctl.gait.phase)
    assert ctl.rejected == 0, f"the joint guard rejected {ctl.rejected} targets"
    return stand, np.array(states), np.array(phases), ctl.dt


class Kinematics:
    """World pose of every link for a base pose and the twelve driven joint angles, with the knees closed."""

    def __init__(self, mj: mujoco.MjModel, links: list[str]) -> None:
        self.mj, self.links = mj, links
        self.data = mujoco.MjData(mj)
        self.driven = joint_addresses(mj)
        self.body = {"torso": "torso"} | {link_name(leg, b): f"{leg}_{b}" for leg in M.LEGS for b in BODIES}
        assert set(links) == set(self.body), "the model's links are not the simulator's bodies"

    def poses(self, state: np.ndarray) -> dict[str, np.ndarray]:
        d = self.data
        d.qpos[:] = self.mj.qpos0
        d.qpos[0:7] = state[0:7]
        d.qpos[3:7] /= np.linalg.norm(d.qpos[3:7])
        for leg, q in zip(M.LEGS, state[self.driven].reshape(4, 3)):
            M.set_leg(self.mj, d, leg, q)
        mujoco.mj_kinematics(self.mj, d)
        gap = M.knee_residual(self.mj, d)
        assert gap < 1e-6, f"a knee is open by {gap * 1e6:.3f} um"  # the MJCF carries six significant digits
        self.feet = self.foot_sites()
        out = {}
        for link in self.links:
            b = d.body(self.body[link])
            pose = np.eye(4)
            pose[:3, :3] = b.xmat.reshape(3, 3)
            pose[:3, 3] = b.xpos
            out[link] = pose
        return out

    def foot_sites(self) -> np.ndarray:
        return np.array([self.data.site(f"{leg}_foot").xpos for leg in M.LEGS])

    def raw_gap(self, state: np.ndarray) -> float:
        """How far the feet of the last `poses` call are from the simulator's own in this state (metres). The
        ball is the far end of the passive hinges, so it moves the most when they are set again."""
        closed = self.feet
        self.data.qpos[:] = state
        mujoco.mj_kinematics(self.mj, self.data)
        return float(np.linalg.norm(closed - self.foot_sites(), axis=1).max())


def spin(angle: float) -> np.ndarray:
    c, s = math.cos(angle), math.sin(angle)
    return np.array([[c, -s, 0, 0], [s, c, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1.0]])


def hold(poses: dict[str, np.ndarray], xy: np.ndarray, heading: float) -> dict[str, np.ndarray]:
    """Move the point `xy` to the origin and turn `heading` onto +X."""
    move = spin(-heading) @ shift(-xy[0], -xy[1], 0.0)
    return {link: move @ pose for link, pose in poses.items()}


def quat_matrix(q: np.ndarray) -> np.ndarray:
    x, y, z, w = (float(v) for v in q)
    return np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
            [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
            [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
        ]
    )


def pack(frames: list[dict[str, np.ndarray]], links: list[str]) -> np.ndarray:
    """[frame][link][7] as float32, each link's quaternion kept on one side from frame to frame."""
    out = np.array([[pose7(f[link]) for link in links] for f in frames])
    for i in range(len(frames)):
        ref = out[i - 1, :, 3:] if i else np.tile([0.0, 0.0, 0.0, 1.0], (len(links), 1))
        flip = (out[i, :, 3:] * ref).sum(1) < 0
        out[i, flip, 3:] *= -1
    return out.astype(np.float32)


def unpack(row: np.ndarray) -> np.ndarray:
    pose = np.eye(4)
    pose[:3, :3] = quat_matrix(row[3:])
    pose[:3, 3] = row[:3]
    return pose


def halfway(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """The pose the site draws halfway between two frames: positions blended, quaternions slerped."""
    q = a[3:] + (b[3:] if a[3:] @ b[3:] >= 0 else -b[3:])
    return unpack(np.concatenate([(a[:3] + b[:3]) / 2, q / np.linalg.norm(q)]))


def record(mj: mujoco.MjModel, links: list[str], pins: dict) -> dict:
    stand_state, states, phases, dt = simulate(mj)
    kin = Kinematics(mj, links)
    per_second = round(1.0 / dt)
    stride = round(P.GAIT_PERIOD_S * per_second)
    walk_s = (len(states) - 1) / per_second
    run_speed = float(states[-1, 0] - states[0, 0]) / walk_s
    print(f"run: {walk_s:.0f} s at a {S.DEFAULT_VX:.0f} mm/s command, {run_speed:.3f} m/s average (README {README_SPEED})")
    assert abs(run_speed - README_SPEED) < 0.005, "this is not the run the README quotes"

    def window(start: int, strides: int) -> tuple[np.ndarray, float, float]:
        """Net travel, its direction and the yaw gained over a window of whole strides."""
        a, b = states[start], states[start + strides * stride]
        travel = b[0:2] - a[0:2]
        return travel, math.atan2(travel[1], travel[0]), S.wrap(S.yaw_of(b[3:7]) - S.yaw_of(a[3:7]))

    def seam(start: int, strides: int) -> float:
        """How far the pose one loop later is from the first, once uniform travel and yaw drift are taken out."""
        travel, heading, drift = window(start, strides)
        a = hold(kin.poses(states[start]), states[start, 0:2], heading)
        b = hold(kin.poses(states[start + strides * stride]), states[start, 0:2] + travel, heading + drift)
        return max(
            max(float(np.linalg.norm(a[l][:3, 3] - b[l][:3, 3])), 0.1 * float(np.linalg.norm(a[l][:3, :3] - b[l][:3, :3])))
            for l in links
        )

    # Loops start where the gait phase wraps. Take the longest loop that closes well; else the best of all.
    wraps = [int(i) for i in np.where(np.diff(phases) < 0)[0] + 1 if i >= WALK_SETTLE_S * per_second]
    assert wraps and all(b - a == stride for a, b in zip(wraps, wraps[1:])), "the gait phase does not wrap once a stride"
    best: dict[int, tuple[float, int]] = {}
    for strides in STRIDE_CHOICES:
        best[strides] = min((seam(s, strides), s) for s in wraps if s + strides * stride < len(states))
    print("seam by loop length: " + ", ".join(f"{n} strides {best[n][0] * 1000:.2f} mm (from {best[n][1] / per_second:.1f} s)"
                                               for n in STRIDE_CHOICES))
    good = [n for n in STRIDE_CHOICES if best[n][0] <= SEAM_OK]
    strides = good[0] if good else min(STRIDE_CHOICES, key=lambda n: best[n])
    start = best[strides][1]
    travel, heading, drift = window(start, strides)
    step = per_second // FPS
    count = strides * stride // step
    assert step * FPS == per_second and count * step == strides * stride, "the loop is not a whole number of frames"
    speed = float(np.linalg.norm(travel)) / (strides * P.GAIT_PERIOD_S)

    frames, joints, raw_gap = [], [], 0.0
    for i in range(count + 1):
        state = states[start + i * step]
        share = i / count
        poses = kin.poses(state)
        raw_gap = max(raw_gap, kin.raw_gap(state))
        frames.append(hold(poses, states[start, 0:2] + travel * share, heading + drift * share))
        joints.append(state[kin.driven])
    centre = np.mean([f["torso"][:2, 3] for f in frames[:-1]], axis=0)
    frames = [hold(f, centre, 0.0) for f in frames]
    motion = pack(frames, links)
    closing, loop = motion[-1], motion[:-1]
    seam_m = float(np.abs(closing[:, :3] - loop[0, :, :3]).max())
    yaw = [math.degrees(math.atan2(f["torso"][1, 0], f["torso"][0, 0])) for f in frames[:-1]]
    sway = np.array([f["torso"][:2, 3] for f in frames[:-1]]) * 1000
    print(f"loop: {strides} strides from {start / per_second:.2f} s, {count} frames at {FPS} fps, {speed:.4f} m/s, "
          f"seam {seam_m * 1000:.2f} mm, yaw drift removed {math.degrees(drift):+.3f} deg")
    print(f"body in the loop: x {sway[:, 0].min():+.1f}..{sway[:, 0].max():+.1f} mm, y {sway[:, 1].min():+.1f}.."
          f"{sway[:, 1].max():+.1f} mm, yaw {min(yaw):+.1f}..{max(yaw):+.1f} deg (mean {np.mean(yaw):+.2f}), "
          f"height {min(f['torso'][2, 3] for f in frames) * 1000:.1f}..{max(f['torso'][2, 3] for f in frames) * 1000:.1f} mm")
    print(f"closing the knees moves a ball at most {raw_gap * 1000:.2f} mm from where the simulator has it")
    assert seam_m <= SEAM_MAX, f"the loop seam is {seam_m * 1000:.2f} mm: blend the last frames into the first"
    assert raw_gap < 2e-3

    stand = hold(kin.poses(stand_state), stand_state[0:2], S.yaw_of(stand_state[3:7]))
    stand_rows = pack([stand], links)[0]
    check_motion(loop, links, pins, np.array(joints[:-1]), speed)
    check_motion(stand_rows[None], links, pins, stand_state[kin.driven][None], 0.0)
    return {
        "motion": loop,
        "stand": stand_rows,
        "joints": np.array(joints[:-1], np.float32),
        "speed": speed,
        "strides": strides,
        "seam_mm": seam_m * 1000,
    }


def check_motion(motion: np.ndarray, links: list[str], pins: dict, joints: np.ndarray, speed: float) -> None:
    """The exported poses, as written: pins stay together, balls agree with the firmware, joints stay in range,
    feet rest on the floor and do not slide over it while it moves at `speed`."""
    index = {link: i for i, link in enumerate(links)}
    limit = np.radians([P.ABAD_RANGE_DEG, P.JOINT_A_RANGE_DEG, P.JOINT_B_RANGE_DEG])
    radius = P.FOOT_BALL_DIAMETER / 2 / MM
    worst_pin = worst_ball = worst_between = 0.0
    lowest, highest = math.inf, -math.inf
    slips: list[float] = []
    frames = len(motion)
    for f in range(frames):
        pose = {link: unpack(motion[f, i]) for link, i in index.items()}
        after = {link: unpack(motion[(f + 1) % frames, i]) for link, i in index.items()}
        mid = {link: halfway(motion[f, i].astype(float), motion[(f + 1) % frames, i].astype(float)) for link, i in index.items()}
        low = math.inf
        for i, leg in enumerate(M.LEGS):
            q = joints[f].reshape(4, 3)[i]
            assert np.all(np.abs(q) <= limit) and fw.allowed(i, q), f"frame {f}: {leg} is outside its joint limits"

            def world(name: str, poses: dict = pose) -> np.ndarray:
                link, p = pins[leg][name]
                return (poses[link] @ np.array([*p, 1.0]))[:3]

            for a, b in (("elbow A on the crank", "elbow A on the link"), ("elbow B on the crank", "elbow B on the link"),
                         ("knee on the front link", "knee on the rear link")):
                worst_pin = max(worst_pin, float(np.linalg.norm(world(a) - world(b))))
                worst_between = max(worst_between, float(np.linalg.norm(world(a, mid) - world(b, mid))))
            ball = world("ball")
            expected = (pose["torso"] @ np.array([*fw.fk(i, q) / MM, 1.0]))[:3]
            worst_ball = max(worst_ball, float(np.linalg.norm(ball - expected)))
            low = min(low, ball[2] - radius)
            # A foot pressed into the floor in two frames running: how far the point of the ball that touched
            # the floor has moved over the floor, which goes back at `speed`.
            ball_after = world("ball", after)
            if frames > 1 and ball[2] - radius < -LOADED and ball_after[2] - radius < -LOADED:
                rear = pins[leg]["ball"][0]
                touch = np.array([ball[0], ball[1], ball[2] - radius, 1.0])
                moved = (after[rear] @ np.linalg.inv(pose[rear]) @ touch)[:3] - touch[:3]
                slips.append(float(np.linalg.norm(moved[:2] - np.array([-speed / FPS, 0.0]))))
        lowest, highest = min(lowest, low), max(highest, low)
    what = "loop" if frames > 1 else "stand"
    print(f"{what} check: pins apart {worst_pin * 1e6:.2f} um, balls off firmware FK {worst_ball * 1e6:.1f} um, "
          f"the lowest ball of a frame is {lowest * 1000:+.2f}..{highest * 1000:+.2f} mm from the floor"
          + (f", loaded feet slide {np.mean(slips) * 1000:.1f} mm a frame over the floor on average, "
             f"{max(slips) * 1000:.1f} at most ({len(slips)} samples); halfway between frames, as the site blends "
             f"them, pins open {worst_between * 1000:.2f} mm at most" if slips else ""))
    assert worst_pin < 5e-6, "the bars come apart at their pins"
    assert worst_ball < 1e-4, "the feet are not where the firmware's forward kinematics puts them"
    assert -SINK_MAX < lowest and highest < 0.5e-3, "the feet are not on the floor"
    if frames > 1:
        assert np.mean(slips) < 0.25 * speed / FPS, "the stance feet do not follow the floor"
        assert worst_between < 0.5e-3, f"{FPS} fps is too coarse: blended frames pull the pins apart"


# ----------------------------------------------------------------------------------------------------------
# Output
# ----------------------------------------------------------------------------------------------------------
def check_output(out: Path) -> None:
    """Read the four files back and report the box of every triangle vertex, standing and over the loop."""
    manifest = json.loads((out / "model.json").read_text())
    geometry = gzip.decompress((out / "model.bin.gz").read_bytes())
    header = json.loads((out / "motion.json").read_text())
    raw = (out / "motion.bin").read_bytes()
    motion = np.frombuffer(raw, np.float32, header["motion"][1], header["motion"][0]).reshape(header["frames"], -1, 7)
    stand = np.frombuffer(raw, np.float32, header["stand"][1], header["stand"][0]).reshape(-1, 7)
    assert header["links"] == [link["name"] for link in manifest["links"]]

    def vertices(mesh: int) -> np.ndarray:
        offset, count = manifest["meshes"][mesh]["position"]
        return np.frombuffer(geometry, np.float32, count, offset).reshape(-1, 3).astype(float)

    def extent(rows: np.ndarray) -> np.ndarray:
        low, high = np.full(3, math.inf), np.full(3, -math.inf)
        for link, row in zip(manifest["links"], rows):
            world = unpack(row)
            parts = [(link["mesh"], np.eye(4))] if link["mesh"] is not None else []
            parts += [(i["mesh"], np.array(i["matrix"]).reshape(4, 4).T) for i in link["instances"]]
            for mesh, local in parts:
                m = world @ local
                p = vertices(mesh) @ m[:3, :3].T + m[:3, 3]
                low, high = np.minimum(low, p.min(0)), np.maximum(high, p.max(0))
        return np.array([low, high])

    standing = extent(stand)
    loop = np.array([extent(rows) for rows in motion])
    loop = np.array([loop[:, 0].min(0), loop[:, 1].max(0)])
    size = (out / "model.bin.gz").stat().st_size
    print(f"standing box: min {standing[0].round(4)}, max {standing[1].round(4)} m, "
          f"size {(standing[1] - standing[0]).round(4)} m")
    print(f"loop box:     min {loop[0].round(4)}, max {loop[1].round(4)} m")
    print(f"budget: {manifest['triangles']} triangles of 150000, model.bin.gz {size / 1e6:.3f} MB of 1.5")
    for name in ("model.json", "model.bin.gz", "motion.json", "motion.bin"):
        print(f"  {name:13s} {(out / name).stat().st_size:8d} bytes")
    print("links: " + ", ".join(f"{link['name']} ({link['group']})" for link in manifest["links"]))
    assert manifest["triangles"] <= 150_000 and size <= 1_500_000, "over the budget"
    assert -SINK_MAX < standing[0, 2] < 0.5e-3 and -SINK_MAX < loop[0, 2] < 0.5e-3, "the model does not rest on the floor"
    assert np.abs(standing[0, :2] + standing[1, :2]).max() < 0.06, "the model is not centred"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    source = {"repository": "dog1", "commit": sha}

    model, mj, pins = build_geometry(sha)
    links = model.write(args.out)
    clip = record(mj, links, pins)
    write_motion(
        args.out,
        source,
        "The firmware's trot (2 Hz) at a 500 mm/s command, run by sim/dog1_sim.py's controller on the MuJoCo model "
        "at 1 kHz. Base pose and the twelve driven joint angles are the simulator's; the two passive hinges of each "
        "leg are set from them with sim.model.passive_angles, so every five-bar is closed. Uniform travel and yaw "
        "drift are removed; the body's own surge, sway, yaw, height, pitch and roll within the stride are kept.",
        links,
        clip["motion"],
        FPS,
        clip["speed"],
        extra={
            "gaitPeriod": P.GAIT_PERIOD_S,
            "strides": clip["strides"],
            "command": S.DEFAULT_VX / 1000.0,
            "joints": [
                {"name": f"{leg.lower()}_{j}", "lo": -limit, "hi": limit}
                for leg in M.LEGS
                for j, limit in zip(M.JOINTS, (P.ABAD_RANGE_DEG, P.JOINT_A_RANGE_DEG, P.JOINT_B_RANGE_DEG))
            ],
            "jointLayout": "jointData Float32 [frame][joint] angle in degrees. stand Float32 [link][7], standing on the floor.",
        },
        arrays={"jointData": np.degrees(clip["joints"]), "stand": clip["stand"]},
    )
    check_output(args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
