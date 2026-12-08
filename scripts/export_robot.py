"""Export the tk1 for the site: every CAD part as a display mesh and drawing lines, and a walking loop
recorded from the trained policy in MuJoCo through the real control stack.

Run with the robot repository's interpreter, from a checkout of that repository:

    cd <robot checkout>
    <robot>/.venv/bin/python <site>/scripts/export_robot.py --out <site>/public/tk1

Writes model.json and model.bin.gz (geometry), motion.json and motion.bin.gz (the walking loop). See tkmodel.py.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

import mujoco
import numpy as np

sys.path.insert(0, str(Path.cwd()))
sys.path.insert(0, str(Path(__file__).parent))

from cad import assembly  # noqa: E402
from cad.lib import vendor  # noqa: E402
from lowlevel.control import GAIT_PERIOD, ControlLoop  # noqa: E402
from lowlevel.policy import DEFAULT_POLICY, OnnxPolicy  # noqa: E402
from lowlevel.safety import Mode  # noqa: E402
from sim.world import SimRobot  # noqa: E402
from spec.kinematics import link_transforms  # noqa: E402
from spec.robot import CONTROL_RATE_HZ  # noqa: E402
from tkmodel import (  # noqa: E402
    MM,
    Model,
    check_loop_seam,
    continuous_quaternions,
    heading,
    pose7,
    read_commit_sha,
    tessellate,
    turn,
    validate_commit_sha,
    write_motion,
)

FPS = 50
WALK_SPEED = 0.25
SETTLE_S = 6.0
LOOP_STRIDES = 3
SEAM_MAX = 0.015  # metres: RL walking loop must close within 15 mm across all links
SEAM_ROT_MAX_DEG = 10.0  # degrees: RL walking loop must close orientation within 10 deg across all links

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


def export_geometry(out: Path, sha: str) -> list[str]:
    """One mesh per link for the parts we make, and one shared mesh per actuator model, placed by matrix."""
    model = Model("tk1", sha)
    by_model: dict[str, int] = {}
    outline: dict[str, np.ndarray] = {}
    mirror = np.diag([1.0, -1.0, 1.0, 1.0])

    for item in assembly.placed_items():
        component = item.component
        group = LINK_GROUP[item.link]
        if component is not None and component.actuator is not None and component.frame is not None:
            name = component.actuator.model
            canonical = vendor.load(component.actuator.geometry.step)
            if name not in by_model:
                by_model[name] = model.shared(canonical, tolerance=0.6, min_line_mm=2.5)
                outline[name] = tessellate(canonical, 0.6)[0].astype(np.float64)
                print(f"  {name:60s} (shared)", flush=True)
            matrix = component.frame.copy()
            matrix[:3, 3] /= MM
            if item.flipped:
                matrix = mirror @ matrix
            # The shared mesh, placed, must fill the box of the solid the assembly placed. Its own vertices are
            # compared, not its box's corners: a turned actuator's box is larger than the actuator.
            box = item.solid.BoundingBox()
            corners = np.array([[box.xmin, box.ymin, box.zmin], [box.xmax, box.ymax, box.zmax]]) / MM
            moved = outline[name] @ matrix[:3, :3].T + matrix[:3, 3]
            gap = np.abs(np.array([moved.min(0), moved.max(0)]) - corners).max()
            assert gap < 1e-3, f"{item.label}: shared actuator mesh lands {gap * 1000:.2f} mm off"
            model.place(item.link, group, by_model[name], matrix)
            continue
        vendor_part = component is not None and component.solid is not component.clash_solid
        triangles = model.add(
            item.link, group, item.solid, tolerance=0.4 if vendor_part else 0.2, min_line_mm=1.5 if vendor_part else 0.4
        )
        print(f"  {item.label:60s} {triangles:7d} tris", flush=True)
    return model.write(out)


def quat_wxyz_to_matrix(q: np.ndarray) -> np.ndarray:
    w, x, y, z = q
    return np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
            [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
            [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
        ]
    )


def link_world_poses(sim: SimRobot, links: list[str]) -> dict[str, np.ndarray]:
    """World pose of every CAD link: the MuJoCo base pose composed with the spec's forward kinematics."""
    root = int(sim.model.joint("root").qposadr[0])
    base = np.eye(4)
    base[:3, :3] = quat_wxyz_to_matrix(sim.data.qpos[root + 3 : root + 7])
    base[:3, 3] = sim.data.qpos[root : root + 3]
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
    tick = 0
    worst_gap = 0.0
    while len(frames) <= loop_frames:
        loop.tick()
        assert loop.robot.supervisor.mode == Mode.RUNNING, loop.robot.supervisor.reason
        tick += 1
        if tick >= settle_ticks and (tick - settle_ticks) % decimation == 0:
            frames.append(link_world_poses(sim, links))
            if len(frames) % 25 == 1:
                worst_gap = max(worst_gap, check_frames(sim, links))
    print(f"frame check walking: {worst_gap * 1000:.3f} mm")
    assert worst_gap < 1e-3

    start, end = frames[0]["base"], frames[-1]["base"]
    span = len(frames) - 1
    travel = end[:3, 3] - start[:3, 3]
    yaw_drift = turn(start, end)
    facing = heading(start)
    speed = float(np.linalg.norm(travel[:2]) / (span / FPS))

    def flatten(pose: np.ndarray, index: int) -> np.ndarray:
        """Hold the robot in place: remove forward travel and slow yaw drift, face +X."""
        share = index / span
        out = pose.copy()
        out[:3, 3] -= start[:3, 3] * np.array([1, 1, 0]) + travel * np.array([1, 1, 0]) * share
        angle = -(facing + yaw_drift * share)
        c, s = math.cos(angle), math.sin(angle)
        spin = np.array([[c, -s, 0, 0], [s, c, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]])
        return spin @ out

    flat = [{link: flatten(f[link], i) for link in links} for i, f in enumerate(frames)]
    full = continuous_quaternions(np.array([[pose7(f[link]) for link in links] for f in flat], np.float64))
    motion = full[:-1].astype(np.float32)
    closing = full[-1]
    steps = [
        max(float(np.linalg.norm(flat[i + 1][l][:3, 3] - flat[i][l][:3, 3])) for l in links) for i in range(span)
    ]
    seam = check_loop_seam(full[:-1], closing, max_pos_m=SEAM_MAX, max_rot_deg=SEAM_ROT_MAX_DEG)
    print(
        f"loop: {span} frames, {span / FPS:.2f} s, {speed:.3f} m/s, yaw drift {math.degrees(yaw_drift):.2f} deg, "
        f"seam {seam * 1000:.1f} mm against median step {np.median(steps) * 1000:.1f} mm, max {max(steps) * 1000:.1f}"
    )

    return {
        "motion": motion,
        "speed": speed,
        "seam_mm": seam * 1000,
    }


def export_motion(out: Path, links: list[str], sha: str) -> None:
    clip = record(links)
    write_motion(
        out,
        {"repository": "tk1", "commit": sha, "policy": "assets/policies/walk.onnx"},
        "Trained policy at 50 Hz over the 250 Hz control loop, safety supervisor and simulated CAN actuators, in MuJoCo. "
        "The robot is held in place facing +X.",
        links,
        clip["motion"],
        FPS,
        clip["speed"],
        extra={"gaitPeriod": GAIT_PERIOD, "seamMm": round(clip["seam_mm"], 2)},
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--motion-only", action="store_true")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    sha = read_commit_sha(Path.cwd())
    if args.motion_only:
        manifest_path = args.out / "model.json"
        if not manifest_path.exists():
            raise FileNotFoundError(f"--motion-only requires an existing {manifest_path}")
        manifest = json.loads(manifest_path.read_text())
        source = manifest.get("source") or {}
        existing_sha = validate_commit_sha(source.get("commit"))
        if source.get("repository") != "tk1" or existing_sha != sha:
            raise ValueError(
                f"--motion-only commit mismatch: {manifest_path} has {source!r}, expected repository 'tk1' at {sha}"
            )
        links = [link["name"] for link in manifest["links"]]
        unknown = set(links) - set(LINK_GROUP)
        assert not unknown, f"{manifest_path} lists unknown links: {sorted(unknown)}"
    else:
        links = export_geometry(args.out, sha)
    export_motion(args.out, links, sha)
    return 0


if __name__ == "__main__":
    sys.exit(main())
