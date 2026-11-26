"""The site's model format, shared by every exporter.

A model is a folder under public/ with four files:

    model.json     manifest: meshes, and links that hold them
    model.bin.gz   geometry: triangles for hiding, and the lines that get drawn
    motion.json    one loop of motion: frame rate, link order
    motion.bin     the loop: a pose for every link in every frame

Everything is Z up, in metres. A link is a rigid body. Its own mesh is in the link's frame, and motion moves the
link. A part that repeats, such as a servo, is exported once and placed in a link by a matrix.

An exporter runs under its own repository's interpreter and imports this file by path:

    sys.path.insert(0, str(Path(__file__).parent))
    from tkmodel import Model, write_motion
"""

from __future__ import annotations

import gzip
import json
import math
from pathlib import Path

import numpy as np
from OCP.BRep import BRep_Tool
from OCP.TopoDS import TopoDS

MM = 1000.0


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
    """Triangles of a CadQuery shape modelled in millimetres, as metres."""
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


class Model:
    """Collects a model's links and writes model.json and model.bin.gz."""

    def __init__(self, repository: str, commit: str) -> None:
        self.source = {"repository": repository, "commit": commit}
        self.blob = Blob()
        self.meshes: list[dict] = []
        self.groups: dict[str, str] = {}
        self.own: dict[str, dict[str, list]] = {}
        self.instances: dict[str, list[dict]] = {}

    def mesh(self, vertices: np.ndarray, triangles: np.ndarray, lines: np.ndarray) -> int:
        self.meshes.append(
            {"position": self.blob.add(vertices), "index": self.blob.add(triangles), "lines": self.blob.add(lines)}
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
        self.link(link, group)
        self.instances[link].append({"mesh": mesh, "matrix": [round(float(v), 7) for v in matrix.T.flatten()]})

    def write(self, out: Path) -> list[str]:
        """Write the model and return its link names in manifest order."""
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
            "layout": "position Float32 xyz, index Uint32 triangles, lines Float32 xyz segment pairs. [byteOffset, count].",
            "triangles": triangles,
            "segments": segments,
            "bytes": self.blob.size,
            "meshes": self.meshes,
            "links": links,
        }
        (out / "model.json").write_text(json.dumps(manifest, indent=1))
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
    """Write motion.json and motion.bin.

    `motion` is [frame][link][px py pz qx qy qz qw], the world pose of every link in `links`, and it must loop:
    the frame after the last is the first. `speed` is how fast the floor moves under the model along -X, in m/s.
    A model that does not move has one frame.
    """
    motion = np.asarray(motion, np.float32)
    if motion.ndim != 3 or motion.shape[1:] != (len(links), 7):
        raise ValueError(f"motion is {motion.shape}, expected (frames, {len(links)}, 7)")
    blob = Blob()
    header = {
        "source": source,
        "how": how,
        "fps": fps,
        "frames": int(motion.shape[0]),
        "speed": round(float(speed), 4),
        "links": links,
        **(extra or {}),
        "layout": "motion Float32 [frame][link][px py pz qx qy qz qw], Z up, metres.",
        "motion": blob.add(motion),
    }
    for name, array in (arrays or {}).items():
        header[name] = blob.add(np.asarray(array, np.float32))
    out.mkdir(parents=True, exist_ok=True)
    blob.write(out / "motion.bin")
    (out / "motion.json").write_text(json.dumps(header, indent=1))
    print(f"motion: {header['frames']} frames at {fps} fps, {len(links)} links")
