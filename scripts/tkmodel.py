"""The site's model format, shared by every exporter.

A model is a folder under public/ with four files:

    model.json      manifest: meshes, and links that hold them
    model.bin.gz    geometry: triangles for hiding, and the lines that get drawn
    motion.json     one loop of motion: frame rate, link order
    motion.bin.gz   the loop: a pose for every link in every frame

Everything is Z up, in metres. A link is a rigid body. Its own mesh is in the link's frame, and motion moves the
link. A part that repeats, such as a servo, is exported once and placed in a link by a matrix.

A mesh is stored on a 16-bit grid over its own box, which holds a part half a metre long to 4 micrometres, and each
number is stored as its step from the one three before it: x from x, corner from corner. Neighbouring vertices are
close, so the steps are small and gzip packs them to less than half of what the same coordinates take as floats.
`Written` reads a folder back the way the site does.

An exporter runs under its own repository's interpreter and imports this file by path:

    sys.path.insert(0, str(Path(__file__).parent))
    from tkmodel import Model, write_motion
"""

from __future__ import annotations

import gzip
import json
import math
import re
import subprocess
from functools import cached_property
from pathlib import Path

import numpy as np

MM = 1000.0
GRID = 65535
GZIP_MAGIC = b"\x1f\x8b"
FULL_SHA = re.compile(r"^[0-9a-f]{40}$")


def validate_commit_sha(sha: object) -> str:
    """Verify `sha` is a full 40-character lowercase hex commit SHA."""
    if not isinstance(sha, str) or not FULL_SHA.fullmatch(sha):
        raise ValueError(f"expected a 40-character lowercase hex commit SHA, got {sha!r}")
    return sha


def read_commit_sha(cwd: Path) -> str:
    """Read a full 40-character commit SHA from SNAPSHOT_SHA or git HEAD in `cwd`."""
    snapshot = cwd / "SNAPSHOT_SHA"
    sha = (
        snapshot.read_text().strip()
        if snapshot.exists()
        else subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=cwd, text=True).strip()
    )
    return validate_commit_sha(sha)


def continuous_quaternions(motion: np.ndarray) -> np.ndarray:
    """Flip antipodal quaternions so none jumps to its negative between consecutive frames. q and -q are one rotation."""
    out = np.array(motion, copy=True)
    for frame in range(1, len(out)):
        flip = np.sum(out[frame, ..., 3:] * out[frame - 1, ..., 3:], axis=-1) < 0.0
        out[frame, ..., 3:][flip] *= -1.0
    return out


def check_loop_seam(
    motion: np.ndarray,
    closing: np.ndarray,
    max_pos_m: float,
    max_rot_deg: float = 10.0,
) -> float:
    """Verify a looping clip's closing frame matches frame 0 in position and orientation with continuous quaternions."""
    if not (np.isfinite(motion).all() and np.isfinite(closing).all()):
        raise AssertionError("walking loop contains non-finite pose values")
    if len(motion) > 1:
        step_dot = float(np.sum(motion[1:, :, 3:] * motion[:-1, :, 3:], axis=-1).min())
        if step_dot <= 0.0:
            raise AssertionError(
                f"walking loop has an interior antipodal quaternion flip (min dot {step_dot:.4f})"
            )
    seam = float(np.linalg.norm(closing[:, :3] - motion[0, :, :3], axis=-1).max())
    if seam > max_pos_m:
        raise AssertionError(f"walking loop seam {seam * 1000:.2f} mm exceeds {max_pos_m * 1000:.1f} mm")
    wrap_dot = float(np.sum(motion[-1, :, 3:] * motion[0, :, 3:], axis=-1).min())
    if wrap_dot <= 0.0:
        raise AssertionError(
            f"walking loop has an antipodal quaternion flip at the wrap seam (min dot {wrap_dot:.4f})"
        )
    close_norm = np.linalg.norm(closing[:, 3:], axis=-1, keepdims=True)
    q0_norm = np.linalg.norm(motion[0, :, 3:], axis=-1, keepdims=True)
    if not (float(close_norm.min()) > 0.0 and float(q0_norm.min()) > 0.0):
        raise AssertionError("walking loop contains a zero-norm quaternion")
    close_dot = np.sum((closing[:, 3:] / close_norm) * (motion[0, :, 3:] / q0_norm), axis=-1)
    if float(close_dot.min()) <= 0.0:
        raise AssertionError(
            f"walking loop closing frame has an antipodal quaternion flip (min dot {float(close_dot.min()):.4f})"
        )
    rot_deg = float(np.degrees(2.0 * np.arccos(np.clip(close_dot, -1.0, 1.0))).max())
    if rot_deg > max_rot_deg:
        raise AssertionError(f"walking loop orientation seam {rot_deg:.2f} deg exceeds {max_rot_deg:.1f} deg")
    return seam


class Blob:
    def __init__(self) -> None:
        self.chunks: list[bytes] = []
        self.size = 0

    def add(self, array: np.ndarray) -> list[int]:
        data = np.ascontiguousarray(array).tobytes()
        if self.size == 0 and data.startswith(GZIP_MAGIC):
            # The site gunzips a file that starts the way gzip does. A server that sends the file with
            # Content-Encoding has undone the gzip already, so the data itself must never start that way.
            self.chunks.append(b"\0" * 4)
            self.size = 4
        offset = self.size
        self.chunks.append(data)
        self.size += len(data)
        pad = (-self.size) % 4
        if pad:
            self.chunks.append(b"\0" * pad)
            self.size += pad
        return [offset, int(array.size)]

    def write_gzip(self, path: Path) -> None:
        """Cloudflare does not compress binary responses, so they ship gzipped."""
        raw = gzip.compress(b"".join(self.chunks), compresslevel=9, mtime=0)
        # Normalize RFC 1952 OS header byte (offset 9) to Unix (0x03) for cross-OS determinism.
        # FLG byte (offset 3) has no FHCRC bit set, and the trailer CRC32 covers uncompressed payload bytes only.
        path.write_bytes(raw[:9] + b"\x03" + raw[10:])


def steps(rows: np.ndarray, kind: type) -> np.ndarray:
    """Each row of whole numbers as its step from the row before, wrapped into `kind`. `sums` undoes it."""
    return np.diff(rows.astype(np.int64), axis=0, prepend=0).astype(kind)


def sums(stepped: np.ndarray) -> np.ndarray:
    """The rows that `steps` was given."""
    return np.cumsum(stepped.astype(np.int64), axis=0).astype(stepped.dtype)


def tessellate(shape, tolerance: float) -> tuple[np.ndarray, np.ndarray]:
    """Triangles of a CadQuery shape modelled in millimetres, as metres."""
    vertices, triangles = shape.tessellate(tolerance, 0.35)
    if not triangles:
        return np.zeros((0, 3), np.float32), np.zeros((0, 3), np.uint32)
    v = np.array([(p.x, p.y, p.z) for p in vertices], np.float64) / MM
    return v.astype(np.float32), np.array(triangles, np.uint32)


def seam_edges(shape) -> set:
    """Edges that close a periodic face onto itself, such as the seam of a cylinder. Drawings omit them."""
    from OCP.BRep import BRep_Tool
    from OCP.TopoDS import TopoDS

    seams = set()
    for face in shape.Faces():
        for edge in face.Edges():
            if BRep_Tool.IsClosed_s(TopoDS.Edge_s(edge.wrapped), face.wrapped):
                seams.add(edge)
    return seams


def drawing_lines(shape, min_length_mm: float) -> np.ndarray:
    """The edges of a CadQuery shape as line segments in metres, without seams and edges too short to see."""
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


def pose7(matrix: np.ndarray) -> list[float]:
    """A 4x4 world pose in metres as [px, py, pz, qx, qy, qz, qw]."""
    return [*matrix[:3, 3], *matrix_to_quat_xyzw(matrix[:3, :3])]


def heading(matrix: np.ndarray) -> float:
    """Which way a 4x4 pose faces about Z, in radians from +X."""
    return math.atan2(matrix[1, 0], matrix[0, 0])


def turn(start: np.ndarray, end: np.ndarray) -> float:
    """How far a 4x4 pose turned about Z from `start` to `end`, in radians, the short way round."""
    return math.remainder(heading(end) - heading(start), math.tau)


class Model:
    """Collects a model's links and writes model.json and model.bin.gz."""

    def __init__(self, repository: str, commit: str) -> None:
        if not isinstance(repository, str) or not repository.strip():
            raise ValueError(f"expected a non-empty repository name, got {repository!r}")
        self.source = {"repository": repository, "commit": validate_commit_sha(commit)}
        self.blob = Blob()
        self.meshes: list[dict] = []
        self.groups: dict[str, str] = {}
        self.own: dict[str, dict[str, list]] = {}
        self.instances: dict[str, list[dict]] = {}

    def mesh(self, vertices: np.ndarray, triangles: np.ndarray, lines: np.ndarray) -> int:
        vertices = np.asarray(vertices, np.float64).reshape(-1, 3)
        lines = np.asarray(lines, np.float64).reshape(-1, 3)
        triangles = np.asarray(triangles).reshape(-1, 3)
        if not np.isfinite(vertices).all():
            raise ValueError("mesh vertices contain non-finite values")
        if not np.isfinite(lines).all():
            raise ValueError("mesh lines contain non-finite values")
        if len(lines) % 2 != 0:
            raise ValueError(f"mesh lines must contain pairs of points, got {len(lines)}")
        if len(triangles):
            if not np.issubdtype(triangles.dtype, np.integer):
                raise ValueError(f"triangle indices must be integers, got {triangles.dtype}")
            tri_min, tri_max = int(triangles.min()), int(triangles.max())
            if tri_min < 0 or tri_max >= len(vertices):
                raise ValueError(
                    f"triangle indices [{tri_min}, {tri_max}] out of bounds for {len(vertices)} vertices"
                )
        points = np.concatenate([vertices, lines])
        low = points.min(0) if len(points) else np.zeros(3)
        span = np.maximum(points.max(0) - low, 1e-9) if len(points) else np.ones(3)
        # WebGL2 reserves 0xFFFF (65535 == GRID) for PRIMITIVE_RESTART_FIXED_INDEX in Uint16Array index buffers,
        # so any mesh with >= 65536 vertices (max index >= 65535) must use Uint32Array.
        wide = len(vertices) > GRID
        self.meshes.append(
            {
                "low": low.tolist(),
                "span": span.tolist(),
                "position": self.blob.add(steps(np.round((vertices - low) / span * GRID), np.uint16)),
                "index": self.blob.add(steps(triangles, np.uint32 if wide else np.uint16)),
                "wide": wide,
                "lines": self.blob.add(steps(np.round((lines - low) / span * GRID), np.uint16)),
            }
        )
        return len(self.meshes) - 1

    def shared(self, shape, tolerance: float = 0.4, min_line_mm: float = 1.5) -> int:
        """A mesh for a part that repeats. Place it with `place`."""
        vertices, triangles = tessellate(shape, tolerance)
        return self.mesh(vertices, triangles, drawing_lines(shape, min_line_mm))

    def link(self, name: str, group: str) -> None:
        if self.groups.setdefault(name, group) != group:
            raise ValueError(f"{name} is in group {self.groups[name]}, not {group}")
        self.own.setdefault(name, {"v": [], "i": [], "l": []})
        self.instances.setdefault(name, [])

    def add(self, link: str, group: str, shape, tolerance: float = 0.2, min_line_mm: float = 0.4) -> int:
        """Add a shape that is already in the link's frame, in millimetres. Returns its triangle count."""
        self.link(link, group)
        vertices, triangles = tessellate(shape, tolerance)
        entry = self.own[link]
        entry["i"].append(triangles + sum(len(v) for v in entry["v"]))
        entry["v"].append(vertices)
        entry["l"].append(drawing_lines(shape, min_line_mm))
        return len(triangles)

    def place(self, link: str, group: str, mesh: int, matrix: np.ndarray) -> None:
        """Place a shared mesh in a link. `matrix` is 4x4, link from mesh, with its translation in metres."""
        if not isinstance(mesh, int) or isinstance(mesh, bool) or not (0 <= mesh < len(self.meshes)):
            raise ValueError(f"mesh index {mesh!r} out of range [0, {len(self.meshes)})")
        mat = np.asarray(matrix, np.float64)
        if mat.shape != (4, 4) or not np.isfinite(mat).all():
            raise ValueError(f"placement matrix for {link} must be a finite 4x4 array")
        self.link(link, group)
        self.instances[link].append({"mesh": mesh, "matrix": [round(float(v), 7) for v in mat.T.flatten()]})

    def write(self, out: Path) -> list[str]:
        """Write the model and return its link names in manifest order."""
        validate_commit_sha(self.source.get("commit"))
        out.mkdir(parents=True, exist_ok=True)
        links = []
        for name in sorted(self.groups):
            entry = self.own[name]
            mesh = None
            if entry["v"]:
                mesh = self.mesh(
                    np.concatenate(entry["v"]),
                    np.concatenate(entry["i"]).astype(np.uint32),
                    np.concatenate(entry["l"]),
                )
            links.append({"name": name, "group": self.groups[name], "mesh": mesh, "instances": self.instances[name]})
        self.blob.write_gzip(out / "model.bin.gz")
        triangles = sum(m["index"][1] // 3 for m in self.meshes)
        segments = sum(m["lines"][1] // 6 for m in self.meshes)
        manifest = {
            "source": self.source,
            "frame": "Z up, metres. A link's mesh is in its own frame; each instance is placed by a column-major matrix.",
            "layout": "model.bin.gz, gunzipped, little endian, [byteOffset, count]. position Uint16 xyz, index Uint16 "
            "triangles (Uint32 where the mesh is wide), lines Uint16 xyz segment pairs. Each number is its step from "
            "the one three before it; the running sum, wrapped to its width, is the number. A coordinate in metres is "
            "low + number / 65535 * span.",
            "triangles": triangles,
            "segments": segments,
            "bytes": self.blob.size,
            "meshes": self.meshes,
            "links": links,
        }
        (out / "model.json").write_text(json.dumps(manifest, indent=1, allow_nan=False))
        print(f"geometry: {len(self.meshes)} meshes, {triangles} triangles, {segments} segments, {self.blob.size / 1e6:.1f} MB")
        return [link["name"] for link in links]


def write_motion(
    out: Path,
    source: dict,
    how: str,
    links: list[str],
    motion: np.ndarray,
    fps: int,
    speed: float = 0.0,
    extra: dict | None = None,
    arrays: dict[str, np.ndarray] | None = None,
) -> None:
    """Write motion.json and motion.bin.gz.

    `motion` is [frame][link][px py pz qx qy qz qw], the world pose of every link in `links`, and it must loop:
    the frame after the last is the first. `speed` is how fast the floor moves under the model along -X, in m/s.
    A model that does not move has one frame.
    """
    if not isinstance(source, dict):
        raise ValueError(f"expected source metadata dict, got {source!r}")
    if not isinstance(source.get("repository"), str) or not source["repository"].strip():
        raise ValueError(f"expected a non-empty source repository name, got {source.get('repository')!r}")
    validate_commit_sha(source.get("commit"))
    motion = np.asarray(motion, np.float32)
    if motion.ndim != 3 or motion.shape[1:] != (len(links), 7):
        raise ValueError(f"motion is {motion.shape}, expected (frames, {len(links)}, 7)")
    if motion.shape[0] < 1:
        raise ValueError("motion must contain at least 1 frame")
    if not isinstance(fps, int) or isinstance(fps, bool) or fps <= 0:
        raise ValueError(f"fps must be a positive integer, got {fps!r}")
    if not math.isfinite(float(speed)):
        raise ValueError(f"speed must be finite, got {speed!r}")
    if not np.isfinite(motion).all():
        raise ValueError("motion contains non-finite pose values")
    if len(links) and float(np.linalg.norm(motion[:, :, 3:], axis=-1).min()) <= 0.0:
        raise ValueError("motion contains a zero-norm quaternion")
    reserved = {"source", "how", "fps", "frames", "speed", "links", "layout", "motion"}
    extra_keys = set(extra or {})
    array_keys = set(arrays or {})
    if extra_keys & reserved:
        raise ValueError(f"extra collides with reserved motion header keys: {sorted(extra_keys & reserved)}")
    if array_keys & (reserved | extra_keys):
        raise ValueError(
            f"arrays collides with reserved/extra motion header keys: {sorted(array_keys & (reserved | extra_keys))}"
        )
    blob = Blob()
    header = {
        "source": source,
        "how": how,
        "fps": fps,
        "frames": int(motion.shape[0]),
        "speed": round(float(speed), 4),
        "links": links,
        **(extra or {}),
        "layout": "motion.bin.gz, gunzipped, little endian, [byteOffset, count]. motion Float32 [frame][link][px py pz "
        "qx qy qz qw], Z up, metres.",
        "motion": blob.add(motion),
    }
    for name, array in (arrays or {}).items():
        arr = np.asarray(array, np.float32)
        if not np.isfinite(arr).all():
            raise ValueError(f"motion array {name!r} contains non-finite values")
        header[name] = blob.add(arr)
    out.mkdir(parents=True, exist_ok=True)
    blob.write_gzip(out / "motion.bin.gz")
    (out / "motion.json").write_text(json.dumps(header, indent=1, allow_nan=False))
    print(f"motion: {header['frames']} frames at {fps} fps, {len(links)} links")


class Written:
    """A model folder read back the way the site reads it, for an exporter to check what it wrote. A file is read
    when it is first asked for, so the geometry can be read before the motion is written."""

    def __init__(self, folder: Path) -> None:
        self.folder = folder

    @cached_property
    def manifest(self) -> dict:
        return json.loads((self.folder / "model.json").read_text())

    @cached_property
    def header(self) -> dict:
        return json.loads((self.folder / "motion.json").read_text())

    @cached_property
    def geometry(self) -> bytes:
        return gzip.decompress((self.folder / "model.bin.gz").read_bytes())

    @cached_property
    def arrays(self) -> bytes:
        return gzip.decompress((self.folder / "motion.bin.gz").read_bytes())

    def _points(self, mesh: int, key: str) -> np.ndarray:
        entry = self.manifest["meshes"][mesh]
        offset, count = entry[key]
        grid = sums(np.frombuffer(self.geometry, np.uint16, count, offset).reshape(-1, 3))
        return np.array(entry["low"]) + grid / GRID * np.array(entry["span"])

    def vertices(self, mesh: int) -> np.ndarray:
        """A mesh's triangle vertices, in metres."""
        return self._points(mesh, "position")

    def lines(self, mesh: int) -> np.ndarray:
        """A mesh's line segments as pairs of points, in metres."""
        return self._points(mesh, "lines")

    def triangles(self, mesh: int) -> np.ndarray:
        entry = self.manifest["meshes"][mesh]
        offset, count = entry["index"]
        kind = np.uint32 if entry["wide"] else np.uint16
        return sums(np.frombuffer(self.geometry, kind, count, offset).reshape(-1, 3))

    def array(self, name: str) -> np.ndarray:
        """An array of motion.bin.gz by its name in motion.json, flat."""
        offset, count = self.header[name]
        return np.frombuffer(self.arrays, np.float32, count, offset)

    def motion(self) -> np.ndarray:
        """[frame][link][px py pz qx qy qz qw]."""
        return self.array("motion").reshape(self.header["frames"], len(self.header["links"]), 7)

    def sizes(self) -> str:
        names = ("model.json", "model.bin.gz", "motion.json", "motion.bin.gz")
        return "\n".join(f"  {name:13s} {(self.folder / name).stat().st_size:8d} bytes" for name in names)
