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


def test_read_commit_sha_requires_full_40_hex_sha(tmp_path):
    from tkmodel import read_commit_sha

    full = "167fc7ea797dfa9ff0da4bd24c9c9eb73943a87b"
    (tmp_path / "SNAPSHOT_SHA").write_text(f"{full}\n")
    assert read_commit_sha(tmp_path) == full

    (tmp_path / "SNAPSHOT_SHA").write_text("167fc7e\n")
    with pytest.raises(ValueError, match="40"):
        read_commit_sha(tmp_path)

    (tmp_path / "SNAPSHOT_SHA").write_text("not-a-sha\n")
    with pytest.raises(ValueError, match="40"):
        read_commit_sha(tmp_path)


def test_continuous_quaternions_removes_antipodal_sign_flips():
    from tkmodel import continuous_quaternions

    motion = np.array(
        [
            [[0, 0, 0, 0.0, 0.0, 0.0, 1.0]],
            [[0, 0, 0, 0.0, 0.0, 0.0, -1.0]],
            [[0, 0, 0, 0.0, 0.0, 0.1, -0.995]],
        ],
        dtype=np.float64,
    )
    fixed = continuous_quaternions(motion)
    dots = np.sum(fixed[1:, :, 3:] * fixed[:-1, :, 3:], axis=-1)
    assert float(dots.min()) > 0.0
    assert fixed[1, 0, 6] > 0.0 and fixed[2, 0, 6] > 0.0


def test_check_loop_seam_enforces_position_and_quaternion_closure():
    from tkmodel import check_loop_seam

    good = np.array(
        [
            [[0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0]],
            [[0.01, 0.0, 0.0, 0.0, 0.0, 0.05, 0.9987]],
            [[0.002, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0]],  # closing frame: 2 mm from frame 0
        ],
        dtype=np.float64,
    )
    seam_m = check_loop_seam(good[:-1], good[-1], max_pos_m=0.015)
    assert seam_m == pytest.approx(0.002, abs=1e-9)

    bad_pos = good.copy()
    bad_pos[-1, 0, 0] = 0.05  # 50 mm gap
    with pytest.raises(AssertionError, match="seam"):
        check_loop_seam(bad_pos[:-1], bad_pos[-1], max_pos_m=0.015)

    bad_quat = good.copy()
    bad_quat[1, 0, 3:] *= -1.0  # antipodal jump on wrap to frame 0
    with pytest.raises(AssertionError, match="quaternion"):
        check_loop_seam(bad_quat[:-1], bad_quat[-1], max_pos_m=0.015)

    # Zero position error and positive dot product (cos(45 deg) = 0.707 > 0), but a 90 deg orientation jump.
    bad_rot = good.copy()
    angle = math.radians(90.0)
    bad_rot[-1, 0, 3:] = [0.0, 0.0, math.sin(angle / 2.0), math.cos(angle / 2.0)]
    with pytest.raises(AssertionError, match="orientation"):
        check_loop_seam(bad_rot[:-1], bad_rot[-1], max_pos_m=0.015)

    # Non-finite values must also fail loudly rather than passing NaN comparisons.
    bad_nan = good.copy()
    bad_nan[-1, 0, 3] = float("nan")
    with pytest.raises(AssertionError, match="non-finite"):
        check_loop_seam(bad_nan[:-1], bad_nan[-1], max_pos_m=0.015)


def test_brand_tk1_svg_is_lowercase_and_matches_sibling_robot_repo():
    repo_root = Path(__file__).resolve().parent.parent
    tk1_svg = (repo_root / "public" / "brand" / "tk1.svg").read_text()
    # Lowercase tk1 wordmark has viewBox width 344.5 (old uppercase TK1 was 432.8).
    assert 'viewBox="0 0 344.5 185.5"' in tk1_svg

    sibling_brand = repo_root.parent / "robot" / "assets" / "brand"
    if sibling_brand.is_dir():
        for svg in (repo_root / "public" / "brand").glob("*.svg"):
            upstream = sibling_brand / svg.name
            if upstream.exists():
                assert svg.read_bytes() == upstream.read_bytes(), f"{svg.name} drifted from robot/assets/brand/"


def test_lowercase_tk_naming_and_no_legacy_names():
    import re

    repo_root = Path(__file__).resolve().parent.parent
    forbidden = re.compile(r"\b(TK1|TK2|tkdog|tkbench|tkhand)\b")
    checked_paths = [
        repo_root / "README.md",
        *(repo_root / "src").rglob("*"),
        *(repo_root / "scripts").glob("*.mjs"),
        *(repo_root / "scripts").glob("*.py"),
    ]
    offenders: list[str] = []
    for path in checked_paths:
        if not path.is_file() or path.name == "test_tkmodel.py":
            continue
        text = path.read_text(encoding="utf-8")
        for lineno, line in enumerate(text.splitlines(), 1):
            # Allow Python environment variable prefixes like TK1_MCP_LOG.
            if forbidden.search(line) and "TK1_" not in line:
                offenders.append(f"{path.relative_to(repo_root)}:{lineno}: {line.strip()}")
    assert not offenders, "Found uppercase or legacy repo names:\n" + "\n".join(offenders)
