"""Draw a model folder's lines to a PNG, to check an export without the site.

    uv run --no-project --with numpy --with pillow python scripts/preview_model.py public/hand1 out.png
        [--frame 0] [--azimuth 35] [--elevation 12]

Nothing is hidden, so the far side shows through. The site hides it with the triangles.
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw


def quat_matrix(q: np.ndarray) -> np.ndarray:
    x, y, z, w = q
    return np.array(
        [
            [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
            [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
            [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
        ]
    )


def world_lines(folder: Path, frame: int) -> np.ndarray:
    manifest = json.loads((folder / "model.json").read_text())
    geometry = gzip.decompress((folder / "model.bin.gz").read_bytes())
    header = json.loads((folder / "motion.json").read_text())
    offset, count = header["motion"]
    motion = np.frombuffer((folder / "motion.bin").read_bytes(), np.float32, count, offset)
    motion = motion.reshape(header["frames"], len(header["links"]), 7)
    pose = dict(zip(header["links"], motion[frame % header["frames"]]))

    def lines(mesh: int) -> np.ndarray:
        offset, count = manifest["meshes"][mesh]["lines"]
        return np.frombuffer(geometry, np.float32, count, offset).reshape(-1, 3)

    out = []
    for link in manifest["links"]:
        p = pose[link["name"]]
        world = np.eye(4)
        world[:3, :3] = quat_matrix(p[3:])
        world[:3, 3] = p[:3]
        parts = [(link["mesh"], np.eye(4))] if link["mesh"] is not None else []
        parts += [(i["mesh"], np.array(i["matrix"]).reshape(4, 4).T) for i in link["instances"]]
        for mesh, local in parts:
            points = lines(mesh)
            m = world @ local
            out.append(points @ m[:3, :3].T + m[:3, 3])
    return np.concatenate(out)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("folder", type=Path)
    parser.add_argument("png", type=Path)
    parser.add_argument("--frame", type=int, default=0)
    parser.add_argument("--azimuth", type=float, default=35.0)
    parser.add_argument("--elevation", type=float, default=12.0)
    parser.add_argument("--size", type=int, default=1100)
    args = parser.parse_args()

    points = world_lines(args.folder, args.frame)
    az, el = math.radians(args.azimuth), math.radians(args.elevation)
    right = np.array([-math.sin(az), math.cos(az), 0.0])
    toward = np.array([math.cos(el) * math.cos(az), math.cos(el) * math.sin(az), math.sin(el)])
    up = np.cross(toward, right)
    flat = np.stack([points @ right, points @ up], axis=1)
    low, high = flat.min(0), flat.max(0)
    scale = (args.size - 80) / max(high - low)
    flat = (flat - (low + high) / 2) * scale
    flat[:, 1] *= -1
    flat += args.size / 2

    image = Image.new("RGB", (args.size, args.size), "#0b0b0c")
    draw = ImageDraw.Draw(image)
    for a, b in flat.reshape(-1, 2, 2):
        draw.line([tuple(a), tuple(b)], fill="#edebe5", width=1)
    image.save(args.png)
    box = np.array([points.min(0), points.max(0)])
    print(f"{args.png}: {len(points) // 2} segments, box min {box[0].round(3)}, max {box[1].round(3)} m")


if __name__ == "__main__":
    main()
