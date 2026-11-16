"""Export the TK1 for the site: every CAD part as a display mesh and drawing lines, and a walking loop
recorded from the trained policy in MuJoCo through the real control stack.

Run with the robot repository's interpreter, from a checkout of that repository:

    cd <robot checkout>
    <robot>/.venv/bin/python <site>/scripts/export_robot.py --out <site>/public/tk1

Writes tk1.json (manifest) and tk1.bin.gz (geometry), walk.json and walk.bin (motion).
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

import mujoco
import numpy as np

sys.path.insert(0, str(Path.cwd()))

from OCP.BRep import BRep_Tool  # noqa: E402
from OCP.TopoDS import TopoDS  # noqa: E402

from cad import assembly  # noqa: E402
from cad.lib import vendor  # noqa: E402
from lowlevel.control import GAIT_PERIOD, ControlLoop  # noqa: E402
from lowlevel.policy import DEFAULT_POLICY, OnnxPolicy  # noqa: E402
from lowlevel.safety import Mode  # noqa: E402
from sim.world import SimRobot  # noqa: E402
from spec.kinematics import link_transforms  # noqa: E402
from spec.robot import CONTROL_RATE_HZ, JOINTS  # noqa: E402

MM = 1000.0
FPS = 50
WALK_SPEED = 0.25
SETTLE_S = 6.0
LOOP_STRIDES = 3

LINK_GROUP = {
    "base": "torso",
    "neck": "head",
    "head": "head",
}
for side in ("left", "right"):
    for link in ("hip_yaw_link", "hip_roll_link", "thigh", "shin", "ankle", "foot"):
        LINK_GROUP[f"{side}_{link}"] = "leg"
    for link in ("shoulder_pitch_link", "shoulder_roll_link", "upper_arm", "forearm", "hand", "finger"):
        LINK_GROUP[f"{side}_{link}"] = "arm"


class Blob:
    def __init__(self) -> None:
        self.chunks: list[bytes] = []
        self.size = 0

    def add(self, array: np.ndarray) -> list[int]:
        data = np.ascontiguousarray(array).tobytes()
        offset = self.size
        self.chunks.append(data)
        self.size += len(data)
        pad = (-self.size) % 4
        if pad:
            self.chunks.append(b"\0" * pad)
            self.size += pad
        return [offset, int(array.size)]

    def write(self, path: Path) -> None:
        path.write_bytes(b"".join(self.chunks))

    def write_gzip(self, path: Path) -> None:
        """Cloudflare does not compress binary responses, so the large geometry ships gzipped."""
        path.write_bytes(gzip.compress(b"".join(self.chunks), compresslevel=9, mtime=0))


def tessellate(shape, tolerance: float) -> tuple[np.ndarray, np.ndarray]:
    vertices, triangles = shape.tessellate(tolerance, 0.35)
    if not triangles:
        return np.zeros((0, 3), np.float32), np.zeros((0, 3), np.uint32)
    v = np.array([(p.x, p.y, p.z) for p in vertices], np.float64) / MM
    return v.astype(np.float32), np.array(triangles, np.uint32)


def seam_edges(shape) -> set:
    """Edges that close a periodic face onto itself, such as the seam of a cylinder. Drawings omit them."""
    seams = set()
    for face in shape.Faces():
        for edge in face.Edges():
            if BRep_Tool.IsClosed_s(TopoDS.Edge_s(edge.wrapped), face.wrapped):
                seams.add(edge)
    return seams


def drawing_lines(shape, min_length_mm: float) -> np.ndarray:
    seams = seam_edges(shape)
    segments: list[np.ndarray] = []
    for edge in shape.Edges():
        if edge in seams:
            continue
        length = edge.Length()
        if length < min_length_mm:
            continue
        if edge.geomType() == "LINE":
            points = np.array([edge.startPoint().toTuple(), edge.endPoint().toTuple()])
        else:
            count = int(np.clip(length / 3.0, 4, 64))
            points = np.array([edge.positionAt(t).toTuple() for t in np.linspace(0.0, 1.0, count + 1)])
        segments.append(np.stack([points[:-1], points[1:]], axis=1).reshape(-1, 3))
    if not segments:
        return np.zeros((0, 3), np.float32)
    return (np.concatenate(segments) / MM).astype(np.float32)


def export_geometry(out: Path, sha: str) -> list[str]:
    """One mesh per link for the parts we make, and one shared mesh per actuator model, placed by matrix."""
    blob = Blob()
    meshes: list[dict] = []
    by_model: dict[str, int] = {}
    statics: dict[str, dict[str, list]] = defaultdict(lambda: {"v": [], "i": [], "l": []})
    instances: dict[str, list[dict]] = defaultdict(list)
    mirror = np.diag([1.0, -1.0, 1.0, 1.0])

    def add_mesh(vertices: np.ndarray, triangles: np.ndarray, lines: np.ndarray) -> int:
        meshes.append({"position": blob.add(vertices), "index": blob.add(triangles), "lines": blob.add(lines)})
        return len(meshes) - 1

    for item in assembly.placed_items():
        component = item.component
        if component is not None and component.actuator is not None and component.frame is not None:
            model = component.actuator.model
            if model not in by_model:
                canonical = vendor.load(component.actuator.geometry.step)
                vertices, triangles = tessellate(canonical, 0.6)
                by_model[model] = add_mesh(vertices, triangles, drawing_lines(canonical, 2.5))
                print(f"  {model:60s} {len(triangles):7d} tris (shared)", flush=True)
            matrix = component.frame.copy()
            matrix[:3, 3] /= MM
            if item.flipped:
                matrix = mirror @ matrix
            box = item.solid.BoundingBox()
            corners = np.array([[box.xmin, box.ymin, box.zmin], [box.xmax, box.ymax, box.zmax]]) / MM
            canonical_box = vendor.load(component.actuator.geometry.step).BoundingBox()
            ends = np.array(
                [[x, y, z, 1.0] for x in (canonical_box.xmin, canonical_box.xmax)
                 for y in (canonical_box.ymin, canonical_box.ymax) for z in (canonical_box.zmin, canonical_box.zmax)]
            )
            ends[:, :3] /= MM
            moved = (matrix @ ends.T).T[:, :3]
            gap = np.abs(np.array([moved.min(0), moved.max(0)]) - corners).max()
            assert gap < 1e-3, f"{item.label}: shared actuator mesh lands {gap * 1000:.2f} mm off"
            instances[item.link].append({"mesh": by_model[model], "matrix": [round(float(v), 7) for v in matrix.T.flatten()]})
            continue
        vendor_part = component is not None and component.solid is not component.clash_solid
        vertices, triangles = tessellate(item.solid, 0.4 if vendor_part else 0.2)
        entry = statics[item.link]
        entry["i"].append(triangles + sum(len(v) for v in entry["v"]))
        entry["v"].append(vertices)
        entry["l"].append(drawing_lines(item.solid, 1.5 if vendor_part else 0.4))
        print(f"  {item.label:60s} {len(triangles):7d} tris", flush=True)

    links = []
    for name in sorted(set(statics) | set(instances)):
        entry = statics.get(name)
        mesh = None
        if entry:
            mesh = add_mesh(np.concatenate(entry["v"]), np.concatenate(entry["i"]).astype(np.uint32), np.concatenate(entry["l"]))
        links.append({"name": name, "group": LINK_GROUP[name], "mesh": mesh, "instances": instances.get(name, [])})
    blob.write_gzip(out / "tk1.bin.gz")
    triangles = sum(m["index"][1] // 3 for m in meshes)
    segments = sum(m["lines"][1] // 6 for m in meshes)
    manifest = {
        "source": {"repository": "robot", "commit": sha},
        "frame": "Z up, metres. A link's mesh is in its own frame; each instance is placed by a column-major matrix.",
        "layout": "position Float32 xyz, index Uint32 triangles, lines Float32 xyz segment pairs. [byteOffset, count].",
        "triangles": triangles,
        "segments": segments,
        "bytes": blob.size,
        "meshes": meshes,
        "links": links,
    }
    (out / "tk1.json").write_text(json.dumps(manifest, indent=1))
    print(f"geometry: {len(meshes)} meshes, {triangles} triangles, {segments} segments, {blob.size / 1e6:.1f} MB")
    return [link["name"] for link in links]


def quat_wxyz_to_matrix(q: np.ndarray) -> np.ndarray:
    w, x, y, z = q
    return np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
            [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
            [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
        ]
    )


def matrix_to_quat_xyzw(m: np.ndarray) -> np.ndarray:
    trace = m[0, 0] + m[1, 1] + m[2, 2]
    if trace > 0:
        s = 0.5 / math.sqrt(trace + 1.0)
        q = [(m[2, 1] - m[1, 2]) * s, (m[0, 2] - m[2, 0]) * s, (m[1, 0] - m[0, 1]) * s, 0.25 / s]
    elif m[0, 0] > m[1, 1] and m[0, 0] > m[2, 2]:
        s = 2.0 * math.sqrt(1.0 + m[0, 0] - m[1, 1] - m[2, 2])
        q = [0.25 * s, (m[0, 1] + m[1, 0]) / s, (m[0, 2] + m[2, 0]) / s, (m[2, 1] - m[1, 2]) / s]
    elif m[1, 1] > m[2, 2]:
        s = 2.0 * math.sqrt(1.0 + m[1, 1] - m[0, 0] - m[2, 2])
        q = [(m[0, 1] + m[1, 0]) / s, 0.25 * s, (m[1, 2] + m[2, 1]) / s, (m[0, 2] - m[2, 0]) / s]
    else:
        s = 2.0 * math.sqrt(1.0 + m[2, 2] - m[0, 0] - m[1, 1])
        q = [(m[0, 2] + m[2, 0]) / s, (m[1, 2] + m[2, 1]) / s, 0.25 * s, (m[1, 0] - m[0, 1]) / s]
    q = np.array(q)
    return q / np.linalg.norm(q)


def link_world_poses(sim: SimRobot, links: list[str]) -> dict[str, np.ndarray]:
    """World pose of every CAD link: the MuJoCo base pose composed with the spec's forward kinematics."""
    base = np.eye(4)
    base[:3, :3] = quat_wxyz_to_matrix(sim.data.qpos[3:7])
    base[:3, 3] = sim.data.qpos[0:3]
    angles = {name: sim.joint_angle(name) for name in sim.actuators}
    angles |= sim.servo_angles()
    local = link_transforms(angles)
    return {link: base @ local[link] for link in links}


def check_frames(sim: SimRobot, links: list[str]) -> float:
    """Largest gap between the CAD link frames and MuJoCo's bodies of the same name, in metres."""
    mujoco.mj_kinematics(sim.model, sim.data)
    poses = link_world_poses(sim, links)
    worst = 0.0
    for link, pose in poses.items():
        body = sim.data.body(link)
        worst = max(worst, float(np.linalg.norm(pose[:3, 3] - body.xpos)))
        rotation = quat_wxyz_to_matrix(body.xquat)
        worst = max(worst, float(np.linalg.norm(pose[:3, :3] - rotation)) * 0.1)
    return worst


def record(links: list[str]) -> dict:
    sim = SimRobot()
    loop = ControlLoop(sim, OnnxPolicy(DEFAULT_POLICY))
    loop.start()
    refused = loop.stand()
    assert not refused, refused
    loop.run(2.5)
    stand = link_world_poses(sim, links)
    gap = check_frames(sim, links)
    print(f"frame check standing: {gap * 1000:.3f} mm")
    assert gap < 1e-3, f"CAD link frames differ from MuJoCo bodies by {gap * 1000:.2f} mm"

    refused = loop.walk()
    assert not refused, refused
    loop.targets.velocity = (WALK_SPEED, 0.0, 0.0)
    decimation = round(CONTROL_RATE_HZ / FPS)
    settle_ticks = round(SETTLE_S * CONTROL_RATE_HZ)
    loop_frames = round(LOOP_STRIDES * GAIT_PERIOD * FPS)
    frames: list[dict[str, np.ndarray]] = []
    joints: list[list[float]] = []
    tick = 0
    worst_gap = 0.0
    while len(frames) <= loop_frames:
        loop.tick()
        assert loop.robot.supervisor.mode == Mode.RUNNING, loop.robot.supervisor.reason
        tick += 1
        if tick >= settle_ticks and (tick - settle_ticks) % decimation == 0:
            frames.append(link_world_poses(sim, links))
            joints.append(
                [v for j in JOINTS for v in (sim.joint_angle(j.name), loop.robot.states[j.name].torque)]
            )
            if len(frames) % 25 == 1:
                worst_gap = max(worst_gap, check_frames(sim, links))
    print(f"frame check walking: {worst_gap * 1000:.3f} mm")
    assert worst_gap < 1e-3

    start, end = frames[0]["base"], frames[-1]["base"]
    span = len(frames) - 1
    travel = end[:3, 3] - start[:3, 3]
    yaw_drift = math.atan2(end[1, 0], end[0, 0]) - math.atan2(start[1, 0], start[0, 0])
    heading = math.atan2(start[1, 0], start[0, 0])
    speed = float(np.linalg.norm(travel[:2]) / (span / FPS))

    def flatten(pose: np.ndarray, index: int) -> np.ndarray:
        """Hold the robot in place: remove forward travel and slow yaw drift, face +X."""
        share = index / span
        out = pose.copy()
        out[:3, 3] -= start[:3, 3] * np.array([1, 1, 0]) + travel * np.array([1, 1, 0]) * share
        angle = -(heading + yaw_drift * share)
        c, s = math.cos(angle), math.sin(angle)
        spin = np.array([[c, -s, 0, 0], [s, c, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]])
        return spin @ out

    flat = [{link: flatten(f[link], i) for link in links} for i, f in enumerate(frames)]
    seam = max(float(np.linalg.norm(flat[-1][l][:3, 3] - flat[0][l][:3, 3])) for l in links)
    steps = [
        max(float(np.linalg.norm(flat[i + 1][l][:3, 3] - flat[i][l][:3, 3])) for l in links) for i in range(span)
    ]
    print(
        f"loop: {span} frames, {span / FPS:.2f} s, {speed:.3f} m/s, yaw drift {math.degrees(yaw_drift):.2f} deg, "
        f"seam {seam * 1000:.1f} mm against median step {np.median(steps) * 1000:.1f} mm, max {max(steps) * 1000:.1f}"
    )

    stand_flat = {}
    s_heading = math.atan2(stand["base"][1, 0], stand["base"][0, 0])
    c, s = math.cos(-s_heading), math.sin(-s_heading)
    spin = np.array([[c, -s, 0, 0], [s, c, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]])
    for link in links:
        pose = stand[link].copy()
        pose[:2, 3] -= stand["base"][:2, 3]
        stand_flat[link] = spin @ pose

    def pack(pose: np.ndarray) -> list[float]:
        return [*pose[:3, 3], *matrix_to_quat_xyzw(pose[:3, :3])]

    motion = np.array([[pack(f[link]) for link in links] for f in flat[:-1]], np.float32)
    return {
        "motion": motion,
        "joints": np.array(joints[:-1], np.float32),
        "stand": np.array([pack(stand_flat[link]) for link in links], np.float32),
        "speed": speed,
        "seam_mm": seam * 1000,
    }


def export_motion(out: Path, links: list[str], sha: str) -> None:
    clip = record(links)
    blob = Blob()
    header = {
        "source": {"repository": "robot", "commit": sha, "policy": "assets/policies/walk.onnx"},
        "how": "Trained policy at 50 Hz over the 250 Hz control loop, safety supervisor and simulated CAN actuators, in MuJoCo.",
        "fps": FPS,
        "frames": int(clip["motion"].shape[0]),
        "speed": round(clip["speed"], 4),
        "gaitPeriod": GAIT_PERIOD,
        "links": links,
        "joints": [
            {
                "name": j.name,
                "code": j.code,
                "actuator": j.actuator.model,
                "peak": j.actuator.peak_torque,
                "rated": j.actuator.rated_torque,
                "stall": j.actuator.stall_torque,
            }
            for j in JOINTS
        ],
        "layout": "motion Float32 [frame][link][px py pz qx qy qz qw], Z up, robot held in place facing +X. "
        "joints Float32 [frame][joint][angle rad, torque N·m]. stand Float32 [link][7].",
        "motion": blob.add(clip["motion"]),
        "jointData": blob.add(clip["joints"]),
        "stand": blob.add(clip["stand"]),
    }
    blob.write(out / "walk.bin")
    (out / "walk.json").write_text(json.dumps(header, indent=1))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--motion-only", action="store_true")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    snapshot = Path.cwd() / "SNAPSHOT_SHA"
    sha = (
        snapshot.read_text().strip()
        if snapshot.exists()
        else subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    )
    if args.motion_only:
        links = sorted({item.link for item in assembly.placed_items()})
    else:
        links = export_geometry(args.out, sha)
    export_motion(args.out, links, sha)
    return 0


if __name__ == "__main__":
    sys.exit(main())
