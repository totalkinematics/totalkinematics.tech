"""Tests of the model format's own logic. They need only numpy and pytest:

    uv run --no-project --with numpy --with pytest pytest scripts -q
"""

import gzip
import math
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))

from tkmodel import GRID, GZIP_MAGIC, Blob, Model, Written, turn  # noqa: E402


def facing(degrees: float) -> np.ndarray:
    """A pose turned about Z to face this many degrees from +X."""
    a = math.radians(degrees)
    m = np.eye(4)
    m[:2, :2] = [[math.cos(a), -math.sin(a)], [math.sin(a), math.cos(a)]]
    return m


@pytest.mark.parametrize(("start", "end", "turned"), [(179, -179, 2), (-179, 179, -2), (10, 15, 5), (0, 0, 0)])
def test_a_turn_is_measured_the_short_way_round(start, end, turned):
    assert math.degrees(turn(facing(start), facing(end))) == pytest.approx(turned, abs=1e-9)


def test_a_blob_never_starts_the_way_gzip_does(tmp_path):
    blob = Blob()
    first = np.frombuffer(GZIP_MAGIC + b"\x08\x00", np.uint16)
    offset, count = blob.add(first)
    blob.write_gzip(tmp_path / "x.bin.gz")
    data = gzip.decompress((tmp_path / "x.bin.gz").read_bytes())
    assert not data.startswith(GZIP_MAGIC)
    # The array is where its offset says, still on a 4-byte boundary.
    assert offset % 4 == 0 and data[offset : offset + 2 * count] == first.tobytes()


def test_a_blob_that_starts_otherwise_is_unchanged():
    assert Blob().add(np.array([1, 2], np.uint16)) == [0, 2]


def test_mesh_index_switches_to_uint32_before_webgl2_primitive_restart(tmp_path):
    """WebGL2 permanently enables PRIMITIVE_RESTART_FIXED_INDEX, so 0xFFFF (65535) must never appear in Uint16Array."""
    # 65535 vertices -> max vertex index is 65534 (< 0xFFFF): Uint16 is safe.
    m_narrow = Model("tk1", "0" * 40)
    verts_narrow = np.zeros((GRID, 3), np.float32)
    tris_narrow = np.array([[0, 1, GRID - 1]], np.uint32)
    idx_narrow = m_narrow.mesh(verts_narrow, tris_narrow, np.zeros((0, 3), np.float32))
    assert m_narrow.meshes[idx_narrow]["wide"] is False

    # 65536 vertices -> vertex index 65535 (0xFFFF) requires Uint32 (`wide=True`).
    m_wide = Model("tk1", "0" * 40)
    verts_wide = np.zeros((GRID + 1, 3), np.float32)
    tris_wide = np.array([[0, 1, GRID]], np.uint32)
    m_wide.link("part", "body")
    m_wide.own["part"]["v"].append(verts_wide)
    m_wide.own["part"]["i"].append(tris_wide)
    m_wide.own["part"]["l"].append(np.zeros((0, 3), np.float32))
    m_wide.write(tmp_path)

    written = Written(tmp_path)
    assert written.manifest["meshes"][0]["wide"] is True
    decoded = written.triangles(0)
    assert decoded.dtype == np.uint32
    assert np.array_equal(decoded, tris_wide)
