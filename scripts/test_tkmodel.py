"""Tests of the model format's own logic. They need only numpy and pytest:

    uv run --no-project --with numpy --with pytest pytest scripts -q
"""

import ast
import gzip
import hashlib
import math
import re
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))

from tkmodel import GRID, GZIP_MAGIC, Blob, Model, Written, turn, write_motion  # noqa: E402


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


@pytest.mark.parametrize("bad_sha", ["167fc7e", "A" * 40, "not-a-sha", "", None])
def test_model_and_write_motion_reject_invalid_commit_shas(tmp_path, bad_sha):
    with pytest.raises(ValueError, match="40"):
        Model("tk1", bad_sha)  # type: ignore[arg-type]

    out = tmp_path / "bad"
    motion = np.zeros((1, 1, 7), np.float32)
    motion[0, 0, 6] = 1.0
    source = {"repository": "tk1", "commit": bad_sha} if bad_sha is not None else {"repository": "tk1"}
    with pytest.raises(ValueError, match="40"):
        write_motion(out, source, "test", ["base"], motion, 50)
    assert not (out / "motion.json").exists()
    assert not (out / "motion.bin.gz").exists()


def test_write_motion_accepts_full_40_hex_commit_sha(tmp_path):
    full = "167fc7ea797dfa9ff0da4bd24c9c9eb73943a87b"
    motion = np.zeros((1, 1, 7), np.float32)
    motion[0, 0, 6] = 1.0
    write_motion(tmp_path, {"repository": "tk1", "commit": full}, "test", ["base"], motion, 50)
    written = Written(tmp_path)
    assert written.header["source"] == {"repository": "tk1", "commit": full}


@pytest.mark.parametrize(
    "script_name",
    sorted(p.name for p in Path(__file__).resolve().parent.glob("export_*.py")),
)
def test_exporters_use_read_commit_sha_instead_of_raw_git(script_name):
    script = Path(__file__).resolve().parent / script_name
    tree = ast.parse(script.read_text(encoding="utf-8"), filename=str(script))

    imports_read_commit_sha = any(
        isinstance(node, ast.ImportFrom)
        and node.module == "tkmodel"
        and any(alias.name == "read_commit_sha" for alias in node.names)
        for node in ast.walk(tree)
    )
    calls_read_commit_sha = any(
        isinstance(node, ast.Call)
        and (
            (isinstance(node.func, ast.Name) and node.func.id == "read_commit_sha")
            or (isinstance(node.func, ast.Attribute) and node.func.attr == "read_commit_sha")
        )
        for node in ast.walk(tree)
    )
    calls_git_rev_parse = any(
        isinstance(node, ast.Constant) and node.value == "rev-parse" for node in ast.walk(tree)
    )

    assert imports_read_commit_sha, f"{script_name} must import read_commit_sha from tkmodel"
    assert calls_read_commit_sha, f"{script_name} must call read_commit_sha(...)"
    assert not calls_git_rev_parse, f"{script_name} must not bypass read_commit_sha with raw git rev-parse"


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

    # Interior antipodal flip on a 4-frame clip (not on the wrap boundary) must also fail.
    four_frame = np.array(
        [
            [[0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0]],
            [[0.01, 0.0, 0.0, 0.0, 0.0, 0.05, -0.9987]],
            [[0.01, 0.0, 0.0, 0.0, 0.0, 0.05, 0.9987]],
            [[0.002, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0]],
        ],
        dtype=np.float64,
    )
    with pytest.raises(AssertionError, match="quaternion"):
        check_loop_seam(four_frame[:-1], four_frame[-1], max_pos_m=0.015)

    # Non-finite values must also fail loudly rather than passing NaN comparisons.
    bad_nan = good.copy()
    bad_nan[-1, 0, 3] = float("nan")
    with pytest.raises(AssertionError, match="non-finite"):
        check_loop_seam(bad_nan[:-1], bad_nan[-1], max_pos_m=0.015)


def test_blob_write_gzip_normalizes_mtime_and_os_header(tmp_path):
    blob = Blob()
    blob.add(np.array([1.0, 2.0, 3.0], np.float32))
    out = tmp_path / "det.bin.gz"
    blob.write_gzip(out)
    raw = out.read_bytes()
    assert raw[:2] == GZIP_MAGIC
    assert raw[3] == 0x00  # FLG has no FHCRC
    assert raw[4:8] == b"\x00\x00\x00\x00"  # mtime == 0
    assert raw[9] == 0x03  # normalized Unix OS header byte for cross-OS determinism
    assert gzip.decompress(raw) == b"".join(blob.chunks)


def test_model_mesh_and_place_validate_bounds_and_finiteness():
    m = Model("tk1", "0" * 40)
    verts = np.array([[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], np.float32)
    tris = np.array([[0, 1, 2]], np.uint32)
    lines = np.array([[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]], np.float32)

    bad_verts = verts.copy()
    bad_verts[0, 1] = float("nan")
    with pytest.raises(ValueError, match="non-finite"):
        m.mesh(bad_verts, tris, lines)

    bad_lines = lines.copy()
    bad_lines[1, 2] = float("inf")
    with pytest.raises(ValueError, match="non-finite"):
        m.mesh(verts, tris, bad_lines)

    with pytest.raises(ValueError, match="pairs"):
        m.mesh(verts, tris, np.zeros((3, 3), np.float32))

    with pytest.raises(ValueError, match="out of bounds"):
        m.mesh(verts, np.array([[0, 1, 3]], np.uint32), lines)

    with pytest.raises(ValueError, match="out of bounds"):
        m.mesh(verts, np.array([[0, -1, 2]], np.int32), lines)

    with pytest.raises(ValueError, match="integer"):
        m.mesh(verts, np.array([[0.0, 1.0, 2.0]], np.float32), lines)

    idx = m.mesh(verts, tris, lines)
    with pytest.raises(ValueError, match="mesh index"):
        m.place("base", "torso", idx + 1, np.eye(4))

    bad_mat = np.eye(4)
    bad_mat[0, 3] = float("nan")
    with pytest.raises(ValueError, match="finite"):
        m.place("base", "torso", idx, bad_mat)


def test_write_motion_validates_frames_fps_finiteness_and_keys(tmp_path):
    sha = "a" * 40
    source = {"repository": "tk1", "commit": sha}
    good = np.zeros((1, 1, 7), np.float32)
    good[0, 0, 6] = 1.0

    with pytest.raises(ValueError, match="frame"):
        write_motion(tmp_path / "empty", source, "test", ["base"], np.zeros((0, 1, 7), np.float32), 50)

    with pytest.raises(ValueError, match="fps"):
        write_motion(tmp_path / "fps0", source, "test", ["base"], good, 0)

    with pytest.raises(ValueError, match="fps"):
        write_motion(tmp_path / "fpsbool", source, "test", ["base"], good, True)  # type: ignore[arg-type]

    bad_nan = good.copy()
    bad_nan[0, 0, 0] = float("nan")
    with pytest.raises(ValueError, match="non-finite"):
        write_motion(tmp_path / "nan", source, "test", ["base"], bad_nan, 50)

    bad_q = np.zeros((1, 1, 7), np.float32)
    with pytest.raises(ValueError, match="zero-norm"):
        write_motion(tmp_path / "zeroq", source, "test", ["base"], bad_q, 50)

    with pytest.raises(ValueError, match="speed"):
        write_motion(tmp_path / "speed", source, "test", ["base"], good, 50, speed=float("nan"))

    with pytest.raises(ValueError, match="non-finite"):
        write_motion(
            tmp_path / "arrnan",
            source,
            "test",
            ["base"],
            good,
            50,
            arrays={"jointData": np.array([float("inf")], np.float32)},
        )

    with pytest.raises(ValueError, match="reserved"):
        write_motion(tmp_path / "collide", source, "test", ["base"], good, 50, extra={"source": {"repository": "bad"}})

    with pytest.raises(ValueError, match="reserved"):
        write_motion(tmp_path / "collide2", source, "test", ["base"], good, 50, arrays={"motion": np.zeros(1, np.float32)})


def test_exporter_hardening_invariants():
    scripts_dir = Path(__file__).resolve().parent

    tkmodel_src = (scripts_dir / "tkmodel.py").read_text(encoding="utf-8")
    assert tkmodel_src.count("allow_nan=False") >= 2

    scene_src = (scripts_dir / "export_scene.py").read_text(encoding="utf-8")
    assert "log_path=CALL_LOG" in scene_src
    assert "validate_commit_sha" in scene_src
    assert "diverged" in scene_src
    assert "allow_nan=False" in scene_src
    scene_tree = ast.parse(scene_src, filename="export_scene.py")
    standoff_val = None
    for node in ast.walk(scene_tree):
        if isinstance(node, ast.Assign):
            for tgt in node.targets:
                if isinstance(tgt, ast.Tuple) and len(tgt.elts) == 2:
                    if isinstance(tgt.elts[0], ast.Name) and tgt.elts[0].id == "STANDOFF":
                        if isinstance(node.value, ast.Tuple) and isinstance(node.value.elts[0], ast.Constant):
                            standoff_val = float(node.value.elts[0].value)
    assert standoff_val is not None and standoff_val >= 0.22, f"STANDOFF={standoff_val} must be >= 0.22"

    glove_src = (scripts_dir / "export_glove1.py").read_text(encoding="utf-8")
    assert "BALL_LINK_STEM_LEN" in glove_src
    assert "BALL_LINK_BARREL_D" in glove_src

    robot_src = (scripts_dir / "export_robot.py").read_text(encoding="utf-8")
    assert "validate_commit_sha" in robot_src
    assert "commit mismatch" in robot_src.lower()

    dog_src = (scripts_dir / "export_dog1.py").read_text(encoding="utf-8")
    assert "check_loop_seam" in dog_src


# Pinned to robot/assets/brand/ at commit 167fc7ea797dfa9ff0da4bd24c9c9eb73943a87b (lowercase tk1 wordmark).
BRAND_SVG_SHA256 = {
    "tk-mark-reverse.svg": "e0cdd039951389bb15c32d9d6b81f44d0979c4718b01c26f8f15bfb691451be7",
    "tk-mark.svg": "76c50cf3c302453948a0fcdbf84a4ff538907c7b385198f7cee1364d4b970ec7",
    "tk1.svg": "355eefb159e4ddcd591477dd3083bba4c7da46fd001b82ff536dbaa7cfc46d28",
    "total-kinematics-horizontal-reverse.svg": "9662db759f37d491b97b2f80271ef34c0b67b4e2d13bdfe78e31fdef528ffe86",
    "total-kinematics-horizontal.svg": "af88209be96d9e4c2cf4bb89c8c67eba9ae49da85db173389cfab20f138a5436",
    "total-kinematics-stacked.svg": "0f2e521ee5eb91402fcc899db722d6acfff3102da7ff84d79622a043ced476d7",
}
TEXT_SUFFIXES = {".astro", ".css", ".html", ".js", ".json", ".md", ".mjs", ".svg", ".ts", ".txt"}


def test_brand_svgs_match_pinned_hashes_and_tk1_is_lowercase():
    repo_root = Path(__file__).resolve().parent.parent
    brand_dir = repo_root / "public" / "brand"
    tk1_svg = (brand_dir / "tk1.svg").read_text(encoding="utf-8")
    # Lowercase tk1 wordmark has viewBox width 344.5 (old uppercase TK1 was 432.8).
    assert 'viewBox="0 0 344.5 185.5"' in tk1_svg

    actual = {svg.name: hashlib.sha256(svg.read_bytes()).hexdigest() for svg in sorted(brand_dir.glob("*.svg"))}
    assert actual == BRAND_SVG_SHA256


def test_brand_svgs_match_sibling_robot_repo():
    repo_root = Path(__file__).resolve().parent.parent
    sibling_brand = next(
        (
            repo_root.parent / name / "assets" / "brand"
            for name in ("tk1", "robot")
            if (repo_root.parent / name / "assets" / "brand").is_dir()
        ),
        None,
    )
    if sibling_brand is None:
        pytest.skip(f"sibling tk1/robot checkout not present beside {repo_root}")
    for svg in sorted((repo_root / "public" / "brand").glob("*.svg")):
        upstream = sibling_brand / svg.name
        assert upstream.exists(), f"missing upstream brand asset {upstream}"
        assert svg.read_bytes() == upstream.read_bytes(), f"{svg.name} drifted from {sibling_brand}"


def test_lowercase_tk_naming_and_no_legacy_names():
    repo_root = Path(__file__).resolve().parent.parent
    # Word boundaries naturally ignore env vars like TK1_MCP_LOG because '_' is a word character.
    forbidden = re.compile(r"\b(TK1|TK2|tkdog|tkbench|tkhand)\b")
    assert not forbidden.search('os.environ["TK1_MCP_LOG"] = "x"')
    assert forbidden.search('label = "TK1"  # TK1_MCP_LOG')

    checked_paths = [
        repo_root / "README.md",
        *(p for p in (repo_root / "src").rglob("*") if p.suffix.lower() in TEXT_SUFFIXES),
        *(repo_root / "scripts").glob("*.mjs"),
        *(repo_root / "scripts").glob("*.py"),
    ]
    offenders: list[str] = []
    for path in checked_paths:
        if not path.is_file() or path.name == "test_tkmodel.py":
            continue
        text = path.read_text(encoding="utf-8")
        for lineno, line in enumerate(text.splitlines(), 1):
            if forbidden.search(line):
                offenders.append(f"{path.relative_to(repo_root)}:{lineno}: {line.strip()}")
    assert not offenders, "Found uppercase or legacy repo names:\n" + "\n".join(offenders)
