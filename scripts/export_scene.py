"""Record one simulated TK1 run for the site's "what the robot sees" view.

The robot stands a few metres from a table, finds a bottle in its depth camera's photos, walks to it and picks it
up, all through the robot's MCP tools on the simulated robot. This writes what happened: the console rows, the world
pose of every CAD link in every frame, the bottle's motion, the depth camera's points for every `look`, and the
points `locate` returned.

Run from a checkout of the robot repository, with its interpreter:

    cd <robot checkout>
    uv run --frozen python <site>/scripts/export_scene.py --out <site>/public/scene

Writes scene.json and scene.bin.gz. No model chooses the calls: this script does, and it knows only what a model
would: the photos `look` returns and the text of each reply. It finds the bottle by its colour in the photo
(KineBench's own colour mask), and every walk and pick position comes from the numbers in `locate`'s replies.
"""

from __future__ import annotations

import argparse
import atexit
import base64
import hashlib
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import replace
from pathlib import Path

# The MCP server logs every call to this file, by default under the robot checkout. Set before it is imported.
SCRATCH = Path(tempfile.mkdtemp(prefix="tk1-scene-", dir="/private/tmp" if Path("/private/tmp").is_dir() else None))
atexit.register(shutil.rmtree, SCRATCH, ignore_errors=True)
CALL_LOG = SCRATCH / "mcp_calls.jsonl"
os.environ["TK1_MCP_LOG"] = str(CALL_LOG)

import mujoco  # noqa: E402
import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

sys.path.insert(0, str(Path.cwd()))
sys.path.insert(0, str(Path(__file__).parent))

from cad import assembly  # noqa: E402
from export_robot import quat_wxyz_to_matrix  # noqa: E402
from kinebench.agents import LOCATED, _colour_mask  # noqa: E402
from kinebench.episode import Episode  # noqa: E402
from kinebench.tasks import TABLE_TOP, TASKS, Setup  # noqa: E402
from skills.robot import MAX_WALK_DISTANCE  # noqa: E402
from skills.vision import Intrinsics, camera_offset, pixel_to_base  # noqa: E402
from spec.kinematics import link_transforms  # noqa: E402
from spec.robot import DIMENSIONS, LEGS  # noqa: E402
from tkmodel import Blob, pose7  # noqa: E402

FPS = 20
TASK, SEED = "pick-named", 11
"""The KineBench scene: a red bottle and two blocks on the benchmark's table."""
AHEAD = 2.81
"""KineBench puts its table at a robot on the fixed stand. Here everything on it is moved this far ahead of a robot
on legs, metres, which puts the bottle 3.00 m in front of where the robot starts."""
PAUSE = 0.5
"""Seconds of robot time between calls, the robot holding still, as an agent's own deliberation is charged to the
robot's clock in a KineBench episode. `look` takes no robot time and `locate` 0.1 s, so without it they coincide."""
TAIL = 1.0
"""Seconds recorded after the last call."""

FAR_STOP = 1.0
"""The first walk stops this far short of the bottle, metres, to look again from near."""
STANDOFF, BESIDE = 0.18, 0.24
"""The second walk aims to leave the bottle this far ahead of the hips and this far to their right, metres: in front
of the right shoulder, where the arm reaches down onto a table. `walk_to` stops up to 0.08 m short of its goal, so the
bottle ends about 0.25 m ahead."""
HEAD_AT_TABLE = (-25.0, 34.0)
"""Pan and tilt, degrees, that put a bottle standing there in the middle of the depth camera's photo."""
WIDTH = 0.04
"""The bottle's width across the jaws, metres. The one number given to the script instead of seen: it is KineBench's
bottle. `locate` returns the near surface, so the centre is taken half of this further along the line of sight."""

DEPTH_RANGE = 4.0
"""Points the depth camera reports beyond this many metres are left out. The robot repository gives the camera no
range; a D435i's is best to 3 m, and this keeps the table at 3 m and some floor behind it."""
CLOUD_COLUMNS, CLOUD_ROWS = 200, 150
"""The grid each 640 x 480 depth image is sampled on: 30,000 pixels."""
MAX_BYTES = 3_000_000

# MuJoCo's default is to append each warning to MUJOCO_LOG.TXT in the working directory, the robot checkout.
mujoco.set_mju_user_warning(lambda message: print(f"MuJoCo: {message}", file=sys.stderr))

LIMITS = (
    "The run ends with the bottle in the hand. In this simulator a held object creeps out of the closed gripper: "
    "left standing, the robot drops this bottle 15 s after the pick, and turning round and walking back takes about "
    "36 s, so bringing the bottle back could not be recorded."
)


def base_pose(sim) -> np.ndarray:
    """The base frame in the world. Loose props come before the robot in qpos, so its root joint is looked up."""
    root = int(sim.model.joint("root").qposadr[0])
    pose = np.eye(4)
    pose[:3, :3] = quat_wxyz_to_matrix(sim.data.qpos[root + 3 : root + 7])
    pose[:3, 3] = sim.data.qpos[root : root + 3]
    return pose


def start_on_the_floor(sim, props) -> None:
    """Put right what SimRobot.reset does to a legged robot among loose props, before any physics runs.

    It lowers the robot onto its soles by writing qpos[2], taking the robot's root joint to come first in qpos. Loose
    props come before it, so the first prop is lowered instead: the bottle starts 7 mm inside the table and the robot
    9 mm above the floor. This gives the prop its height back and lowers the robot, as reset means to.
    """
    root = int(sim.model.joint("root").qposadr[0])
    first = next(prop for prop in props if not prop.fixed)
    assert root > 0 and int(sim.model.joint(first.name).qposadr[0]) == 0
    drop = min(float(sim.data.site(f"{side}_sole").xpos[2]) for side in ("left", "right")) - 0.002
    assert abs(sim.data.qpos[2] + drop - first.pos[2]) < 1e-9, "reset no longer lowers the first prop"
    sim.data.qpos[2] += drop
    sim.data.qpos[root + 2] -= drop
    mujoco.mj_forward(sim.model, sim.data)


def link_world_poses(sim, links: list[str]) -> dict[str, np.ndarray]:
    """World pose of every CAD link: the MuJoCo base pose composed with the spec's forward kinematics.

    export_robot.link_world_poses with the base found by name: that one reads qpos[0:7], which in a scene with
    loose props is the first prop.
    """
    base = base_pose(sim)
    angles = {name: sim.joint_angle(name) for name in sim.actuators} | sim.servo_angles()
    local = link_transforms(angles)
    return {link: base @ local[link] for link in links}


def gap(pose: np.ndarray, position: np.ndarray, quaternion: np.ndarray) -> float:
    """How far a pose is from a MuJoCo position and quaternion, metres, a rotation counted as in export_robot."""
    turned = float(np.linalg.norm(pose[:3, :3] - quat_wxyz_to_matrix(quaternion))) * 0.1
    return max(float(np.linalg.norm(pose[:3, 3] - position)), turned)


class Recorder:
    """Samples the simulation every 1/FPS s of simulated time, whoever steps it, and checks each sample.

    Skills advance the clock from inside the tools, 0.1 s per status poll, so the samples are taken on the physics
    step itself. Every sample is compared with MuJoCo's own kinematics on a second MjData, never on the live one.
    """

    def __init__(self, sim, links: list[str], loose: list[str]) -> None:
        self.sim, self.links, self.loose = sim, links, loose
        self.every = round(1.0 / FPS / sim.model.opt.timestep)
        assert abs(self.every * sim.model.opt.timestep * FPS - 1.0) < 1e-9, "a frame is not a whole number of steps"
        self.steps = 0
        self.frames: list[list[list[float]]] = []
        self.props: dict[str, list[list[float]]] = {name: [] for name in loose}
        self.grips: list[np.ndarray] = []
        self.worst_gap = 0.0
        self.scratch = mujoco.MjData(sim.model)
        self._address = {name: int(sim.model.joint(name).qposadr[0]) for name in loose}
        self._step = sim.step
        sim.step = self.step  # sleep_until calls self.step, so this sees every physics step
        self.sample()

    def step(self) -> None:
        self._step()
        self.steps += 1
        if self.steps % self.every == 0:
            self.sample()

    def kinematics(self) -> mujoco.MjData:
        """MuJoCo's bodies, sites and cameras for the live state, computed on the scratch data."""
        self.scratch.qpos[:] = self.sim.data.qpos
        mujoco.mj_kinematics(self.sim.model, self.scratch)
        mujoco.mj_camlight(self.sim.model, self.scratch)
        return self.scratch

    def sample(self) -> None:
        poses = link_world_poses(self.sim, self.links)
        truth = self.kinematics()
        for link in self.links:
            body = truth.body(link)
            self.worst_gap = max(self.worst_gap, gap(poses[link], body.xpos, body.xquat))
        self.frames.append([pose7(poses[link]) for link in self.links])
        for name, address in self._address.items():
            x, y, z, qw, qx, qy, qz = self.sim.data.qpos[address : address + 7]
            self.props[name].append([x, y, z, qx, qy, qz, qw])
        self.grips.append(np.array([truth.site(f"{side}_grip").xpos.copy() for side in ("left", "right")]))

    @property
    def time(self) -> float:
        return self.steps * self.sim.model.opt.timestep


def continuous(motion: np.ndarray) -> np.ndarray:
    """Flip quaternions so none jumps to its negative between frames. q and -q are the same rotation."""
    motion = motion.copy()
    for frame in range(1, len(motion)):
        flip = np.sum(motion[frame, ..., 3:] * motion[frame - 1, ..., 3:], axis=-1) < 0.0
        motion[frame, ..., 3:][flip] *= -1.0
    return motion


def back_project(depth: np.ndarray, intrinsics: Intrinsics, servos: dict[str, float]):
    """The sampled pixels of a depth image as points in the robot's base frame, with their pixel indices.

    This is skills.vision.pixel_to_base, the camera model `locate` uses, for many pixels at once.
    """
    v = ((np.arange(CLOUD_ROWS) + 0.5) * intrinsics.height / CLOUD_ROWS).astype(int)
    u = ((np.arange(CLOUD_COLUMNS) + 0.5) * intrinsics.width / CLOUD_COLUMNS).astype(int)
    u, v = np.meshgrid(u, v)
    range_m = depth[v, u].astype(np.float64)
    seen = np.isfinite(range_m) & (range_m > 0.0) & (range_m <= DEPTH_RANGE)
    u, v, range_m = u[seen], v[seen], range_m[seen]
    left = -(u - intrinsics.cx) / intrinsics.fx * range_m
    up = -(v - intrinsics.cy) / intrinsics.fy * range_m
    c, s = math.cos(DIMENSIONS.depth_pitch), math.sin(DIMENSIONS.depth_pitch)
    in_head = camera_offset("depth") + np.stack([c * range_m + s * up, left, -s * range_m + c * up], axis=1)
    head = link_transforms(servos)["head"]
    points = in_head @ head[:3, :3].T + head[:3, 3]
    for index in np.linspace(0, len(points) - 1, 7).astype(int):
        one = pixel_to_base(float(u[index]), float(v[index]), float(range_m[index]), intrinsics, "depth", servos)
        assert np.allclose(points[index], one, atol=1e-9), "the cloud's camera model is not locate's"
    return points, u, v


def shown(arguments: dict) -> str:
    """Arguments as the site's console prints them."""
    return ", ".join(f'{k}="{v}"' if isinstance(v, str) else f"{k}={v:g}" for k, v in arguments.items())


class Run:
    """One episode, every call through the MCP server's own tools, with what the site needs kept as it goes."""

    def __init__(self, links: list[str]) -> None:
        base = TASKS[TASK]

        def scene(rng: np.random.Generator) -> Setup:
            """KineBench's scene for this seed, moved ahead of a robot on legs."""
            near = base.setup(rng)
            items = [replace(item, xy=(item.xy[0] + AHEAD, item.xy[1])) for item in near.truth["items"]]
            props = [replace(prop, pos=(prop.pos[0] + AHEAD, *prop.pos[1:])) for prop in near.props]
            return Setup(near.instruction, LEGS, props, {"items": items, "target": items[0]})

        self.episode = Episode(replace(base, setup=scene, robot_seconds=600.0, max_calls=100), SEED)
        self.sim = self.episode.sim
        self.setup = self.episode.setup
        start_on_the_floor(self.sim, self.setup.props)
        self.labels = {item.name: item.label for item in self.setup.truth["items"]} | {"table": "table"}
        loose = [prop.name for prop in self.setup.props if not prop.fixed]
        self.recorder = Recorder(self.sim, links, loose)
        self.rows: list[dict] = [{"kind": "user", "text": self.setup.instruction}]
        self.looks: list[dict] = []
        self.locates: list[dict] = []
        self.blob = Blob()
        self.photo: np.ndarray | None = None

    def call(self, tool: str, **arguments) -> str:
        """Call a tool, add its console row, then let PAUSE pass. Returns the tool's reply."""
        t0 = self.recorder.time
        blocks = self.episode.call(tool, arguments)
        result = ""
        for block in blocks:
            if block.kind == "image":
                self.photo = np.asarray(Image.open(io.BytesIO(base64.b64decode(block.data))).convert("RGB"))
                result = f"{block.media_type} {self.photo.shape[1]} × {self.photo.shape[0]}"
            else:
                result = block.text
        self.rows.append(
            {
                "kind": "call",
                "tool": tool,
                "args": shown(arguments),
                "result": result,
                "t0": round(t0, 3),
                "t1": round(self.recorder.time, 3),
            }
        )
        print(f"{t0:6.2f} {self.recorder.time:6.2f}  {tool}({shown(arguments)}) -> {result}", flush=True)
        return result

    def think(self) -> None:
        self.episode.think(PAUSE)

    def look(self) -> tuple[np.ndarray, np.ndarray]:
        """`look`, and the depth camera's points for the same instant. Returns the bottle's pixels in the photo."""
        row, t = len(self.rows), self.recorder.time
        self.call("look", camera="depth")
        cameras = self.episode.robot.cameras
        depth, intrinsics = cameras.depth()
        colour = cameras.color("depth")
        assert self.recorder.time == t, "the look took robot time, so the cloud is not the photo's"
        servos = self.sim.servo_angles()
        points, u, v = back_project(depth, intrinsics, servos)
        base = base_pose(self.sim)
        world = points @ base[:3, :3].T + base[:3, 3]
        shade = (colour[v, u].astype(np.float64) @ np.array([0.299, 0.587, 0.114])).round().astype(np.uint8)
        head = base @ link_transforms(servos)["head"]
        c, s = math.cos(DIMENSIONS.depth_pitch), math.sin(DIMENSIONS.depth_pitch)
        position = head[:3, :3] @ camera_offset("depth") + head[:3, 3]
        forward = head[:3, :3] @ np.array([c, 0.0, -s])
        truth = self.recorder.kinematics()
        camera = self.sim.model.camera("depth").id
        off = float(np.linalg.norm(position - truth.cam_xpos[camera]))
        turned = float(np.linalg.norm(forward + truth.cam_xmat[camera].reshape(3, 3)[:, 2]))
        assert off < 1e-3 and turned < 1e-3, f"the camera is {off * 1000:.2f} mm and {turned:.4f} off MuJoCo's"
        self.looks.append(
            {
                "row": row,
                "t": round(t, 3),
                "camera": [round(float(x), 4) for x in position],
                "forward": [round(float(x), 4) for x in forward],
                "points": self.blob.add(world.astype(np.float32)),
                "shade": self.blob.add(shade),
            }
        )
        self._cloud = world
        self.think()
        colour_name = re.search(r"Pick up the (\w+) (\w+)", self.setup.instruction).group(1)
        rows, columns = np.nonzero(_colour_mask(self.photo.astype(float), colour_name))
        assert rows.size >= 30, f"only {rows.size} {colour_name} pixels in the photo"
        return rows, columns

    def locate(self, u: float, v: float) -> tuple[float, float, float]:
        """`locate` a pixel. Returns the numbers in its reply, which is all the script goes on."""
        row, t = len(self.rows), self.recorder.time
        base = base_pose(self.sim)  # where the robot is when the tool reads the depth image
        reply = self.call("locate", u=float(u), v=float(v))
        found = LOCATED.search(reply)
        assert found is not None, reply
        told = tuple(float(group) for group in found.groups())
        logged = json.loads(CALL_LOG.read_text().splitlines()[-1])
        assert logged["tool"] == "locate" and logged["arguments"] == {"u": float(u), "v": float(v)}
        exact = np.array([logged["result"]["data"][axis] for axis in "xyz"])
        assert np.all(np.abs(exact - told) <= 0.00501), "the reply and the call log disagree"
        point = base[:3, :3] @ exact + base[:3, 3]
        nearest = float(np.min(np.linalg.norm(self._cloud - point, axis=1)))
        self.locates.append(
            {
                "row": row,
                "look": len(self.looks) - 1,
                "t": round(t, 3),
                "point": [round(float(x), 4) for x in point],
                "pixel": [float(u), float(v)],
                "cloud_gap": nearest,
            }
        )
        self.think()
        return told

    def fetch(self) -> None:
        """Stand, find the bottle from far, walk most of the way, find it again, walk up, find it a third time,
        pick it up. Every position passed to `walk_to` and `pick` is arithmetic on `locate`'s replies."""
        self.call("stand")
        self.think()

        rows, columns = self.look()
        x, y, z = self.locate(np.median(columns), np.median(rows))
        self.call("walk_to", forward=round(min(MAX_WALK_DISTANCE, x - FAR_STOP), 2))
        self.think()

        rows, columns = self.look()
        x, y, z = self.locate(np.median(columns), np.median(rows))
        self.call("walk_to", forward=round(x - STANDOFF, 2), left=round(y + BESIDE, 2))
        self.think()

        self.call("point_head", pan_degrees=HEAD_AT_TABLE[0], tilt_degrees=HEAD_AT_TABLE[1])
        self.think()
        rows, columns = self.look()
        side = self.locate(np.median(columns), np.median(rows))
        cap = self.locate(np.median(columns[rows <= rows.min() + 4]), rows.min() + 2)
        table = self.locate(np.median(columns[rows >= rows.max() - 4]), rows.max() + 8)
        # `side` is on the bottle's near surface; its centre is half its width further from the robot, and half way
        # between its top and the table it stands on
        further = 1.0 + WIDTH / 2.0 / math.hypot(side[0], side[1])
        reply = self.call(
            "pick",
            x=round(side[0] * further, 3),
            y=round(side[1] * further, 3),
            z=round((cap[2] + table[2]) / 2.0, 3),
            width=WIDTH,
        )
        assert reply.startswith("Done: holding"), f"the pick failed, so there is no run to show: {reply}"
        self.picked = self.recorder.time
        self.think()
        self.call("show_face", expression="happy", text="Got it.")
        self.episode.think(TAIL)


def prop_shape(prop) -> dict:
    """A prop's shape for the site: full sizes, not MuJoCo's half sizes."""
    if prop.kind == "box":
        return {"shape": "box", "size": [round(2.0 * half, 4) for half in prop.size]}
    assert prop.kind == "cylinder", prop.kind
    return {"shape": "cylinder", "size": [round(prop.size[0], 4), round(2.0 * prop.size[1], 4)]}


def export(out: Path, sha: str, links: list[str]) -> None:
    run = Run(links)
    run.fetch()
    recorder, sim = run.recorder, run.sim
    assert abs(sim.now() - recorder.time) < 1e-6, "physics was stepped where the recorder could not see it"

    score = TASKS[TASK].score(run.episode)
    status = run.episode.daemon.call("status", {})
    assert score.success and status["safety"] == "running", (score, status["fault"])

    motion = continuous(np.array(recorder.frames, np.float64))
    frames = len(motion)
    duration = (frames - 1) / FPS
    print(f"steps: {recorder.steps} of {sim.model.opt.timestep} s, {recorder.time:.3f} s; last frame at {duration:.2f} s")
    assert 0.0 <= recorder.time - duration < 1.0 / FPS
    assert recorder.worst_gap < 1e-3, f"link frames differ from MuJoCo's bodies by {recorder.worst_gap * 1000:.2f} mm"

    held = round(run.picked * FPS)
    target = run.setup.truth["target"]
    bottle = np.array(recorder.props[target.name])
    hand = np.array([grips[1] for grips in recorder.grips])  # the right hand: the bottle is put to its right
    apart = np.linalg.norm(bottle[held:, :3] - hand[held:], axis=1)
    lifted = float(bottle[held:, 2].min() - (TABLE_TOP + target.kind.half_height))
    assert apart.max() < 0.03 and lifted > 0.03, f"the bottle is {apart.max():.3f} m from the hand, lifted {lifted:.3f}"

    blob = run.blob
    props, fixed = [], []
    for prop in run.setup.props:
        entry = {"name": run.labels[prop.name], **prop_shape(prop), "colour": [round(c, 3) for c in prop.rgba[:3]]}
        poses = None if prop.fixed else continuous(np.array(recorder.props[prop.name]))
        if poses is not None and float(np.abs(poses - poses[0]).max()) > 5e-4:
            props.append({**entry, "motion": blob.add(poses.astype(np.float32))})
        else:
            pose = [*prop.pos, 0.0, 0.0, 0.0, 1.0] if poses is None else poses[0]
            fixed.append({**entry, "pose": [round(float(x), 5) for x in pose]})

    worst_locate = max(entry.pop("cloud_gap") for entry in run.locates)
    assert worst_locate < 0.03, f"a located point is {worst_locate * 100:.1f} cm from its look's cloud"

    scene = {
        "source": {"repository": "robot", "commit": sha},
        "how": (
            f"KineBench's {TASK} scene of seed {SEED}, moved {AHEAD} m ahead of a TK1 on legs and run in MuJoCo "
            "through the robot's MCP tools by a script, no model: it finds the bottle in each photo by its colour and "
            "takes every walk and pick position from locate's replies."
        ),
        "limits": LIMITS,
        "instruction": run.setup.instruction,
        "outcome": score.detail,
        "duration": round(duration, 3),
        "pause": PAUSE,
        "rows": run.rows,
        "fps": FPS,
        "frames": frames,
        "links": links,
        "motion": blob.add(motion.astype(np.float32)),
        "props": props,
        "fixed": fixed,
        "depthRange": DEPTH_RANGE,
        "looks": run.looks,
        "locates": run.locates,
        "layout": (
            "scene.bin.gz, gunzipped, little endian, [byteOffset, count]. motion Float32 [frame][link][px py pz qx qy "
            "qz qw], the world pose of each link in `links`, Z up, metres, frame f at f / fps seconds. props[].motion "
            "Float32 [frame][7], the same. fixed[].pose is one such pose. A box's size is its full x, y, z; a "
            "cylinder's is its radius and its height along its own z. looks[].points Float32 xyz, world metres; "
            "looks[].shade Uint8, one luminance per point. Rows and looks give times in seconds from the start."
        ),
    }
    out.mkdir(parents=True, exist_ok=True)
    blob.write_gzip(out / "scene.bin.gz")
    (out / "scene.json").write_text(json.dumps(scene, indent=1, ensure_ascii=False) + "\n")
    packed = (out / "scene.bin.gz").stat().st_size
    assert packed <= MAX_BYTES, f"scene.bin.gz is {packed} bytes, over {MAX_BYTES}"

    print(f"score: {score.detail}; safety {status['safety']}; hottest {status['hottest_joint']}")
    print(f"frames: {frames} at {FPS} fps, {duration:.2f} s, {len(links)} links")
    print(f"link frames against MuJoCo: {recorder.worst_gap * 1000:.4f} mm at worst over every frame")
    print(f"located points: at most {worst_locate * 1000:.1f} mm from their look's cloud")
    print(f"bottle after the pick: at most {apart.max() * 1000:.1f} mm from the grip point, {lifted * 1000:.0f} mm up")
    for look in run.looks:
        print(f"look at {look['t']:.2f} s: {look['points'][1] // 3} points")
    print(f"moving: {[p['name'] for p in props]}; fixed: {[p['name'] for p in fixed]}")
    for name in ("scene.json", "scene.bin.gz"):
        data = (out / name).read_bytes()
        print(f"{name}: {len(data)} bytes, sha256 {hashlib.sha256(data).hexdigest()[:16]}")
    print(f"scene.bin: {blob.size} bytes before gzip")
    run.episode.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    snapshot = Path.cwd() / "SNAPSHOT_SHA"
    sha = (
        snapshot.read_text().strip()
        if snapshot.exists()
        else subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    )
    links = sorted({item.link for item in assembly.placed_items()})
    model = args.out.parent / "tk1" / "model.json"
    if model.exists():
        drawn = [link["name"] for link in json.loads(model.read_text())["links"]]
        assert links == drawn, "the links recorded here are not the ones the site's model.json draws"
    export(args.out, sha, links)
    return 0


if __name__ == "__main__":
    sys.exit(main())
