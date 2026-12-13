"""W3-B config writer: byte-identical round trips, minimal diffs, the parse gate, the
locked atomic write, backups. Runs on COPIES of a fixture that mirrors the real
config.yaml's structure (comments, nesting, a multi-line quoted scalar, a nested
`mode:` elsewhere) with fake values. Never touches ~/.hermes."""

from __future__ import annotations

import difflib
import fcntl
import os
import stat
from pathlib import Path

import pytest
import yaml

from hermes_mobile_bridge import rules

FIXTURE = Path(__file__).parent / "fixtures" / "hermes_config.yaml"

PATTERNS = [
    {"key": "recursive delete", "description": "recursive delete", "hardline": False},
    {"key": "disk copy", "description": "disk copy", "hardline": False},
    {"key": "pipe remote content to a shell", "description": "pipe remote content to a shell", "hardline": False},
    {"key": "format filesystem (mkfs)", "description": "format filesystem (mkfs)", "hardline": True},
]


@pytest.fixture
def cfg(tmp_path) -> Path:
    p = tmp_path / "home" / "config.yaml"
    p.parent.mkdir()
    p.write_bytes(FIXTURE.read_bytes())
    os.chmod(p, 0o640)
    return p


@pytest.fixture
def writer(cfg, tmp_path) -> rules.Writer:
    return rules.Writer(config_path=str(cfg), backup_dir=str(tmp_path / "backups"))


def changed_lines(old: bytes, new: bytes) -> list[str]:
    return [ln for ln in difflib.unified_diff(old.decode().splitlines(), new.decode().splitlines(),
                                              lineterm="", n=0)
            if ln[:1] in "+-" and not ln.startswith(("+++", "---"))]


def cur_of(data: bytes) -> rules.Current:
    return rules.current(rules.parse(data))


# ------------------------------------------------------------ round trips
def test_fixture_mirrors_the_real_config_shape():
    doc = yaml.safe_load(FIXTURE.read_text())
    assert doc["command_allowlist"] == [] and doc["approvals"]["mode"] == "smart"
    assert doc["session_reset"]["mode"] == "both"  # a second `mode:` the writer must never touch
    assert FIXTURE.read_text().count("#") >= 8


def test_byte_identical_round_trip_when_nothing_changes(cfg, writer, tmp_path):
    before = cfg.read_bytes()
    cur = cur_of(before)
    # Load, change nothing, save, cmp.
    assert rules.edit(before, cur.allow, cur.deny, cur.mode) == before
    after, written = writer.write(rules.etag_of(before), lambda old: rules.edit(old, cur.allow, cur.deny, "smart"))
    assert not written and after == before
    assert cfg.read_bytes() == before
    assert not (tmp_path / "backups").exists() or not list((tmp_path / "backups").glob("*.bak"))


def test_round_trip_after_a_change_and_back_is_byte_identical(cfg, writer):
    before = cfg.read_bytes()
    one, _ = writer.write(rules.etag_of(before), lambda old: rules.edit(old, ["recursive delete"], [], None))
    two, _ = writer.write(rules.etag_of(one), lambda old: rules.edit(old, [], [], None))
    assert two == before == cfg.read_bytes()


def test_changing_one_list_touches_only_that_list(cfg):
    before = cfg.read_bytes()
    new = rules.edit(before, ["recursive delete", "podman *"], [], None)
    assert changed_lines(before, new) == [
        "-command_allowlist: []",
        "+command_allowlist:",
        '+  - "recursive delete"',
        '+  - "podman *"',
    ]
    doc_old, doc_new = yaml.safe_load(before), yaml.safe_load(new)
    assert doc_new.pop("command_allowlist") == ["recursive delete", "podman *"]
    doc_old.pop("command_allowlist")
    assert doc_new == doc_old


def test_new_denylist_goes_right_after_the_allowlist_and_nothing_else_moves(cfg):
    before = cfg.read_bytes()
    new = rules.edit(before, [], ["disk copy"], None)
    assert changed_lines(before, new) == ["+command_denylist:", '+  - "disk copy"']
    text = new.decode()
    assert text.index("command_allowlist: []\ncommand_denylist:\n") > 0


def test_mode_change_is_one_line_and_keeps_neighbours(cfg):
    before = cfg.read_bytes()
    new = rules.edit(before, [], [], "manual")
    assert changed_lines(before, new) == ["-  mode: smart", "+  mode: manual"]
    assert yaml.safe_load(new)["session_reset"]["mode"] == "both"


def test_mode_off_is_quoted_so_yaml_reads_a_string(cfg):
    new = rules.edit(cfg.read_bytes(), [], [], "off")
    assert "  mode: 'off'\n" in new.decode()
    assert yaml.safe_load(new)["approvals"]["mode"] == "off"


def test_mode_line_inline_comment_and_quotes_survive(tmp_path):
    data = b"approvals:\n  timeout: 60\n  mode: \"smart\"   # chosen 27 Nov\nother: 1\n"
    new = rules.edit(data, [], [], "manual")
    assert new == b"approvals:\n  timeout: 60\n  mode: \"manual\"   # chosen 27 Nov\nother: 1\n"


def test_missing_keys_are_added_minimally():
    data = b"model:\n  default: x  # keep\n"
    # Absent approvals.mode IS manual to Hermes: asking for manual changes nothing.
    assert rules.edit(data, [], [], "manual") == data
    new = rules.edit(data, ["podman *"], ["disk copy"], "smart")
    assert new.startswith(data)
    assert yaml.safe_load(new) == {"model": {"default": "x"}, "command_allowlist": ["podman *"],
                                   "command_denylist": ["disk copy"], "approvals": {"mode": "smart"}}
    # approvals present but without mode: inserted as its first child, same indent.
    data2 = b"approvals:\n    timeout: 60\n"
    assert rules.edit(data2, [], [], "smart") == b"approvals:\n    mode: smart\n    timeout: 60\n"


def test_no_trailing_newline_is_handled():
    new = rules.edit(b"a: 1", ["x y"], [], None)
    assert yaml.safe_load(new) == {"a": 1, "command_allowlist": ["x y"]}


def test_existing_block_list_is_replaced_and_its_key_comment_kept():
    data = (b"x: 1\ncommand_allowlist:  # managed by hermes-mobile\n  - \"recursive delete\"\n"
            b"  - podman *\n\n# next section\ny: 2\n")
    new = rules.edit(data, ["podman *"], [], None)
    assert new == (b"x: 1\ncommand_allowlist:  # managed by hermes-mobile\n  - \"podman *\"\n"
                   b"\n# next section\ny: 2\n")
    empty = rules.edit(data, [], [], None)
    assert empty == b"x: 1\ncommand_allowlist: []  # managed by hermes-mobile\n\n# next section\ny: 2\n"


def test_unindented_block_sequence_is_recognised():
    data = b"command_allowlist:\n- a b\n- c d\ny: 2\n"
    assert rules.edit(data, ["c d"], [], None) == b"command_allowlist:\n  - \"c d\"\ny: 2\n"


def test_crlf_files_stay_crlf():
    data = b"a: 1\r\ncommand_allowlist: []\r\napprovals:\r\n  mode: smart\r\n"
    new = rules.edit(data, ["x y"], [], "manual")
    assert new == b"a: 1\r\ncommand_allowlist:\r\n  - \"x y\"\r\napprovals:\r\n  mode: manual\r\n"


def test_unicode_and_quotes_in_globs_round_trip():
    globs = ['echo "hi" *', "naïve – thing *", "back\\slash *"]
    new = rules.edit(b"a: 1\n", globs, [], None)
    assert yaml.safe_load(new)["command_allowlist"] == globs


# ------------------------------------------------------------ refusals (gate)
@pytest.mark.parametrize("data", [
    b"base: &b\n  - x\ncommand_allowlist: *b\n",                       # alias
    b"command_allowlist: &al\n  - x\nother: *al\n",                    # anchor used elsewhere
    b"command_allowlist: []\ncommand_allowlist: [a]\n",                # duplicate key
    b"approvals: {mode: smart}\n",                                     # flow mapping
    b"approvals:\n  mode: !!str smart\n",                              # tag on mode
])
def test_shapes_the_writer_wont_edit_are_refused(data):
    with pytest.raises(rules.Unsupported):
        rules.edit(data, ["p q"], ["r s"], "manual")


def test_gate_refuses_an_edit_that_would_change_anything_else(monkeypatch):
    real = rules._replace_list

    def sloppy(lines, key, items, nl, after_key=None):
        out = real(lines, key, items, nl, after_key)
        return out + ["extra: 1\n"]  # a bug that leaks outside the list
    monkeypatch.setattr(rules, "_replace_list", sloppy)
    with pytest.raises(rules.Unsupported):
        rules.edit(b"a: 1\ncommand_allowlist: []\n", ["x y"], [], None)


# ------------------------------------------------------------- validation
def body(patterns=(), custom=(), **kw):
    return {"patterns": list(patterns), "custom": list(custom), **kw}


EMPTY = rules.Current(allow=[], deny=[], mode="smart", mode_raw="smart", cron_mode="deny")


@pytest.mark.parametrize("b,code", [
    (body([{"key": "format filesystem (mkfs)", "rule": "auto"}]), "hardline_locked"),
    (body([{"key": "format filesystem (mkfs)", "rule": "ask"}]), "hardline_locked"),
    (body(custom=[{"glob": "format filesystem (mkfs)", "rule": "auto"}]), "hardline_locked"),
    (body([{"key": "nope", "rule": "auto"}]), "unknown_pattern"),
    (body([{"key": "disk copy", "rule": "maybe"}]), "invalid_pattern_rule"),
    (body([{"key": "disk copy", "rule": "auto"}, {"key": "disk copy", "rule": "block"}]), "duplicate_rule"),
    (body(custom=[{"glob": "*", "rule": "auto"}]), "invalid_glob"),
    (body(custom=[{"glob": " ** ", "rule": "auto"}]), "invalid_glob"),
    (body(custom=[{"glob": "?*[]", "rule": "block"}]), "invalid_glob"),
    (body(custom=[{"glob": "   ", "rule": "auto"}]), "invalid_glob"),
    (body(custom=[{"glob": "a\nb", "rule": "auto"}]), "invalid_glob"),
    (body(custom=[{"glob": "x" * 201, "rule": "auto"}]), "invalid_glob"),
    (body(custom=[{"glob": "disk copy", "rule": "auto"}]), "invalid_glob"),
    (body(custom=[{"glob": "ls *", "rule": "ask"}]), "invalid_custom_rule"),
    (body(custom=[{"glob": "ls -la *", "rule": "auto"}, {"glob": "ls -la *", "rule": "block"}]), "duplicate_rule"),
    (body(custom=[{"glob": "ls *", "rule": "auto"}] * 201), "too_many_rules"),
    (body(mode="yolo"), "invalid_mode"),
    ({"patterns": "x"}, "invalid_request"),
    ([], "invalid_request"),
])
def test_validation(b, code):
    with pytest.raises(rules.RulesError) as e:
        rules.desired(b, PATTERNS, EMPTY)
    assert e.value.code == code


def test_desired_keeps_existing_order_and_appends_new():
    cur = rules.Current(allow=["podman *", "recursive delete"], deny=[], mode="smart", mode_raw="smart",
                        cron_mode="deny")
    allow, deny, mode = rules.desired(body(
        [{"key": "disk copy", "rule": "auto"}, {"key": "recursive delete", "rule": "auto"},
         {"key": "pipe remote content to a shell", "rule": "block"}],
        [{"glob": "podman *", "rule": "auto"}]), PATTERNS, cur)
    assert allow == ["podman *", "recursive delete", "disk copy"]
    assert deny == ["pipe remote content to a shell"] and mode is None


def test_view_deny_wins_and_hardline_is_block():
    cur = rules.Current(allow=["disk copy", "ls *"], deny=["disk copy", "rm -rf build"], mode="smart",
                        mode_raw="smart", cron_mode="deny")
    v = rules.view(cur, PATTERNS)
    rule = {p["key"]: p["rule"] for p in v["patterns"]}
    assert rule == {"recursive delete": "ask", "disk copy": "block", "pipe remote content to a shell": "ask",
                    "format filesystem (mkfs)": "block"}
    assert v["custom"] == [{"glob": "rm -rf build", "rule": "block"}, {"glob": "ls *", "rule": "auto"}]


def test_if_match_parsing():
    tag = "a" * 64
    assert rules.parse_if_match(f'"{tag}"') == tag
    assert rules.parse_if_match(f'W/"{tag}"') == tag
    for bad in (None, "", "*", '"abc"', "x" * 64):
        assert rules.parse_if_match(bad) is None


# ------------------------------------------------------------------ writer
def test_write_backs_up_first_and_replaces_atomically(cfg, writer, tmp_path):
    before = cfg.read_bytes()
    ino = cfg.stat().st_ino
    new, written = writer.write(rules.etag_of(before), lambda old: rules.edit(old, ["ls *"], [], None))
    assert written and cfg.read_bytes() == new != before
    assert cfg.stat().st_ino != ino  # renamed into place, not rewritten in place
    assert stat.S_IMODE(cfg.stat().st_mode) == 0o640  # mode kept
    [bak] = list((tmp_path / "backups").glob("config.yaml.*.bak"))
    assert bak.read_bytes() == before
    assert stat.S_IMODE(bak.stat().st_mode) == 0o600
    assert stat.S_IMODE((tmp_path / "backups").stat().st_mode) == 0o700
    assert [p.name for p in cfg.parent.iterdir()] == ["config.yaml"]  # no temp file left


def test_backups_keep_the_last_n(cfg, tmp_path):
    w = rules.Writer(config_path=str(cfg), backup_dir=str(tmp_path / "backups"), keep=20)
    for i in range(25):
        data = cfg.read_bytes()
        w.write(rules.etag_of(data), lambda old, i=i: rules.edit(old, [f"cmd{i} *"], [], None))
    baks = sorted((tmp_path / "backups").glob("config.yaml.*.bak"))
    assert len(baks) == 20
    assert yaml.safe_load(baks[-1].read_bytes())["command_allowlist"] == ["cmd23 *"]


def test_stale_etag_is_a_conflict_and_nothing_is_written(cfg, writer, tmp_path):
    before = cfg.read_bytes()
    with pytest.raises(rules.Conflict):
        writer.write("0" * 64, lambda old: rules.edit(old, ["ls *"], [], None))
    assert cfg.read_bytes() == before
    assert not list((tmp_path / "backups").glob("*.bak"))


def test_lock_held_elsewhere_is_reported(cfg, tmp_path):
    w = rules.Writer(config_path=str(cfg), backup_dir=str(tmp_path / "backups"), lock_wait_s=0.1)
    (tmp_path / "backups").mkdir()
    fd = os.open(tmp_path / "backups" / ".config.lock", os.O_RDWR | os.O_CREAT, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    try:
        with pytest.raises(rules.LockHeld):
            w.write(rules.etag_of(cfg.read_bytes()), lambda old: rules.edit(old, ["ls *"], [], None))
    finally:
        os.close(fd)
    assert cfg.read_bytes() == FIXTURE.read_bytes()


def test_a_failed_edit_leaves_the_file_and_no_backup(cfg, writer, tmp_path):
    def boom(old):
        raise rules.Unsupported("no")
    with pytest.raises(rules.Unsupported):
        writer.write(rules.etag_of(cfg.read_bytes()), boom)
    assert cfg.read_bytes() == FIXTURE.read_bytes()
    assert not list((tmp_path / "backups").glob("*.bak"))


def test_symlinked_config_replaces_the_target_and_keeps_the_link(cfg, tmp_path):
    link = tmp_path / "link.yaml"
    link.symlink_to(cfg)
    w = rules.Writer(config_path=str(link), backup_dir=str(tmp_path / "backups"))
    w.write(rules.etag_of(cfg.read_bytes()), lambda old: rules.edit(old, ["ls *"], [], None))
    assert link.is_symlink()
    assert yaml.safe_load(cfg.read_bytes())["command_allowlist"] == ["ls *"]


def test_suggestions_only_for_keys_still_on_ask():
    v = rules.view(rules.Current(allow=["disk copy"], deny=[], mode="manual", mode_raw="manual",
                                 cron_mode="deny"), PATTERNS)
    s = rules.suggestions([("disk copy", 9, 5.0), ("recursive delete", 4, 6.0), ("format filesystem (mkfs)", 9, 1.0),
                           ("pipe remote content to a shell", 2, 1.0), ("gone", 9, 1.0)], v)
    assert s == [{"key": "recursive delete", "count": 4, "days": 30, "last_at": 6.0}]


# ------------------------------------------------------------ F5: broad auto-allow globs
@pytest.mark.parametrize("glob", ["*a*", "*;*", "rm*", "* x *", "[abc]?*", "a b"])
def test_new_auto_glob_needs_three_literal_chars(glob):
    with pytest.raises(rules.RulesError) as e:
        rules.desired(body(custom=[{"glob": glob, "rule": "auto"}]), PATTERNS, EMPTY)
    assert e.value.code == "glob_too_broad"


@pytest.mark.parametrize("glob", ["git status*", "npm test", "*pytest*"])
def test_specific_auto_glob_is_fine(glob):
    allow, _deny, _mode = rules.desired(body(custom=[{"glob": glob, "rule": "auto"}]), PATTERNS, EMPTY)
    assert glob in allow


def test_broad_block_glob_and_existing_broad_allow_stay_editable():
    # Blocking broadly is not a weakening; a broad allow already on disk must not lock the screen.
    allow, deny, _ = rules.desired(body(custom=[{"glob": "*;*", "rule": "block"}]), PATTERNS, EMPTY)
    assert "*;*" in deny
    cur = rules.Current(allow=["ls *"], deny=[], mode="manual", mode_raw="manual", cron_mode="deny")
    allow, _, _ = rules.desired(body(custom=[{"glob": "ls *", "rule": "auto"}]), PATTERNS, cur)
    assert allow == ["ls *"]
