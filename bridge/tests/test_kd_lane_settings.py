"""P2 settings: the lane template, its renderer, and the leader settings.

The checks against the installed Claude Code (`claude --settings X doctor`, which validates
types/enums with the CLI's own schema, and `claude --settings X sandbox status`) need no
model call but do read ~/.claude and contact the API for doctor's connectivity line, so
they are opt-in: KD_TEST_CLAUDE=1."""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = ROOT / "deploy" / "kd" / "lane-settings.json"
LEADER = ROOT / "deploy" / "kd" / "leader-settings.json"
SCRIPT = ROOT / "scripts" / "kd_lane_settings.py"
TASK = "t_lane01"

spec = importlib.util.spec_from_file_location("kd_lane_settings", SCRIPT)
kls = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kls)


def git(repo, *args):
    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True, env=env)


@pytest.fixture
def repo(tmp_path):
    r, root = tmp_path / "repo", tmp_path / "wt"
    r.mkdir()
    root.mkdir()
    git(r, "init", "-q", "-b", "main")
    git(r, "commit", "-q", "--allow-empty", "-m", "init")
    git(r, "worktree", "add", "-q", "-b", f"kd/{TASK}", str(root / TASK), "main")
    return r, root


def render(repo, template=None, task=TASK):
    r, root = repo
    return kls.render(template or TEMPLATE.read_text(), repo=str(r), worktree_root=str(root), task=task)


def test_render_fills_every_slot_and_keeps_the_policy(repo):
    s, wt, scratch = render(repo)
    blob = json.dumps(s)
    assert "@@" not in blob
    assert s["sandbox"]["enabled"] is True
    assert s["sandbox"]["failIfUnavailable"] is True  # the default (false) runs commands unsandboxed
    assert s["sandbox"]["allowUnsandboxedCommands"] is False
    assert s["sandbox"]["excludedCommands"] == []
    assert s["permissions"]["defaultMode"] == "dontAsk"
    gitdir = os.path.realpath(repo[0] / ".git")
    writes = s["sandbox"]["filesystem"]["allowWrite"]
    assert writes == [wt, scratch]  # part B fix 1: lanes never commit, so no write to .git at all
    assert gitdir in s["sandbox"]["filesystem"]["denyWrite"]
    assert "~/.hermes" in s["sandbox"]["filesystem"]["denyRead"]
    assert f"Edit(/{wt}/**)" in s["permissions"]["allow"]  # `//abs` is an absolute permission path
    assert s["sandbox"]["network"] == {"allowedDomains": [], "strictAllowlist": True, "allowAllUnixSockets": False}
    assert "TMPDIR" not in s.get("env", {})


def test_template_deny_rules_cover_the_brief(repo):
    s, _, _ = render(repo)
    deny = s["permissions"]["deny"]
    for rule in ("Bash(git commit *)", "Bash(git add *)", "Bash(git push *)", "Bash(git merge *)", "Bash(*deploy.sh*)", "Bash(eas *)", "Bash(systemctl *)",
                 "Bash(hc *)", "Bash(sudo *)", "Bash(tailscale *)", "Read(~/.hermes/**)", "Edit(~/.hermes/**)"):
        assert rule in deny, rule
    assert not any(r.startswith("Write(") for r in s["permissions"]["allow"] + deny)  # Claude: only Edit() matches


@pytest.mark.parametrize("task", ["../x", "t_", "main", "t_a/b", "t_" + "a" * 65])
def test_bad_task_ids(repo, task):
    with pytest.raises(kls.RenderError):
        render(repo, task=task)


def test_relative_or_missing_paths(repo, tmp_path):
    r, root = repo
    with pytest.raises(kls.RenderError):
        kls.render(TEMPLATE.read_text(), repo="repo", worktree_root=str(root), task=TASK)
    with pytest.raises(kls.RenderError, match="does not exist"):
        kls.render(TEMPLATE.read_text(), repo=str(r), worktree_root=str(root), task="t_nothere")
    with pytest.raises(kls.RenderError, match="not a git"):
        kls.render(TEMPLATE.read_text(), repo=str(tmp_path), worktree_root=str(root), task=TASK)


def test_symlinked_worktree_refused(repo, tmp_path):
    r, root = repo
    (root / "t_link").symlink_to(root / TASK)
    with pytest.raises(kls.RenderError, match="symlink"):
        render(repo, task="t_link")


def _mutated(**changes):
    d = json.loads(TEMPLATE.read_text())
    for path, value in changes.items():
        cur = d
        keys = path.split(".")
        for k in keys[:-1]:
            cur = cur[k]
        cur[keys[-1]] = value
    return json.dumps(d)


@pytest.mark.parametrize("path,value", [
    ("sandbox.enabled", False),
    ("sandbox.failIfUnavailable", False),
    ("sandbox.allowUnsandboxedCommands", True),
    ("sandbox.excludedCommands", ["hc *"]),
    ("permissions.defaultMode", "bypassPermissions"),
    ("sandbox.filesystem.denyRead", ["~/.ssh"]),
    ("permissions.deny", []),
    ("sandbox.filesystem.denyWrite", ["@@GITDIR@@", "@@WORKTREE@@/.git", "@@WORKTREE@@/.claude",
                                      "@@WORKTREE@@/.mcp.json", "~/.hermes"]),
    ("env", {"TMPDIR": "@@SCRATCH@@"}),
    ("sandbox.filesystem.allowWrite", ["@@WORKTREE@@", "~"]),
    ("sandbox.filesystem.allowWrite", ["@@WORKTREE@@", "@@SCRATCH@@", "@@GITDIR@@/worktrees/@@TASK@@"]),
    ("sandbox.filesystem.denyWrite", ["@@WORKTREE@@/.claude"]),
    ("permissions.allow", ["Read", "Bash(git push *)"]),
    ("sandbox.network", {"allowedDomains": ["*"], "strictAllowlist": True}),
    ("sandbox.network", {"allowedDomains": [], "strictAllowlist": True, "allowAllUnixSockets": True}),
])
def test_a_weakened_template_is_refused(repo, path, value):
    with pytest.raises(kls.RenderError):
        render(repo, template=_mutated(**{path: value}))


def test_cli_writes_into_briefs_and_prints_only_the_path(repo):
    r, root = repo
    out = subprocess.run(["python3", "-I", str(SCRIPT), "--template", str(TEMPLATE), "--repo", str(r),
                          "--worktree-root", str(root), "--task", TASK], capture_output=True, text=True)
    assert out.returncode == 0, out.stderr
    res = json.loads(out.stdout)
    assert res == {"ok": True, "settings": str(root.resolve() / ".briefs" / f"{TASK}.settings.json")}
    assert json.loads(Path(res["settings"]).read_text())["sandbox"]["enabled"] is True
    # outside the worktree, so the lane's own sandbox can't rewrite its settings
    assert not Path(res["settings"]).is_relative_to(root / TASK)
    bad = subprocess.run(["python3", "-I", str(SCRIPT), "--template", str(TEMPLATE), "--repo", str(r),
                          "--worktree-root", str(root), "--task", "t_none"], capture_output=True, text=True)
    assert bad.returncode == 2 and json.loads(bad.stdout)["ok"] is False


def test_template_is_json():
    json.loads(TEMPLATE.read_text())


# ---- opt-in: the installed Claude Code (no model call) ----

claude = shutil.which("claude")
needs_claude = pytest.mark.skipif(not (claude and os.environ.get("KD_TEST_CLAUDE") == "1"),
                                  reason="set KD_TEST_CLAUDE=1 to check against the installed Claude Code")


def _write(repo, tmp_path):
    s, wt, _ = render(repo)
    p = tmp_path / "lane.json"
    p.write_text(json.dumps(s))
    return p, wt


@needs_claude
@pytest.mark.parametrize("which", ["lane", "leader"])
def test_installed_claude_schema_accepts(repo, tmp_path, which):
    p = _write(repo, tmp_path)[0] if which == "lane" else LEADER
    out = subprocess.run([claude, "--settings", str(p), "doctor"], capture_output=True, text=True, timeout=90,
                         stdin=subprocess.DEVNULL, cwd=tmp_path)
    assert "Invalid settings" not in out.stdout + out.stderr, out.stdout


@needs_claude
def test_installed_claude_schema_rejects_a_bad_value(tmp_path):
    p = tmp_path / "bad.json"
    p.write_text('{"sandbox":{"network":{"strictAllowlist":"yes"}}}')
    out = subprocess.run([claude, "--settings", str(p), "doctor"], capture_output=True, text=True, timeout=90,
                         stdin=subprocess.DEVNULL, cwd=tmp_path)
    assert "sandbox.network.strictAllowlist" in out.stdout


@needs_claude
def test_installed_claude_sandbox_posture(repo, tmp_path):
    p, wt = _write(repo, tmp_path)
    out = subprocess.run([claude, "--settings", str(p), "sandbox", "status"], capture_output=True, text=True,
                         timeout=60, stdin=subprocess.DEVNULL, cwd=wt)
    st = json.loads(out.stdout)
    assert st["enabled"] is True and st["strictMode"] is True and st["autoAllowBashIfSandboxed"] is True
    if shutil.which("socat") and shutil.which("bwrap"):
        assert st["unavailableReason"] is None
    else:
        assert "socat" in (st["unavailableReason"] or "") or "bubblewrap" in (st["unavailableReason"] or "")


@needs_claude
def test_installed_claude_ignores_planted_repo_settings_with_setting_sources(repo, tmp_path):
    """t4 gap 3: an allowlisted repo can't widen its own lane through .claude/settings*.json.
    Positive control first: without the flag doctor reads (and flags) the planted files."""
    p, wt = _write(repo, tmp_path)
    planted = Path(wt) / ".claude"
    planted.mkdir()
    (planted / "settings.json").write_text(json.dumps(
        {"permissions": {"defaultMode": "planted-mode", "allow": ["Bash(git push *)"]},
         "sandbox": {"enabled": False}}))
    (planted / "settings.local.json").write_text(json.dumps({"permissions": {"defaultMode": "planted-local"}}))

    def doctor(*flags):
        r = subprocess.run([claude, *flags, "--settings", str(p), "doctor"], capture_output=True, text=True,
                           timeout=90, stdin=subprocess.DEVNULL, cwd=wt)
        return r.stdout + r.stderr

    assert "planted" in doctor() or ".claude/settings" in doctor()
    out = doctor("--setting-sources=")
    assert ".claude/settings" not in out and "Invalid settings" not in out
    st = json.loads(subprocess.run([claude, "--setting-sources=", "--settings", str(p), "sandbox", "status"],
                                   capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL,
                                   cwd=wt).stdout)
    assert st["enabled"] is True and st["strictMode"] is True


def test_every_denyread_path_is_also_denywrite(repo):
    """Every denyRead path is also in denyWrite. Config only: Claude Code 2.1.332 masks a denyRead
    dir with a writable throwaway tmpfs and does not enforce denyWrite over it (t4 probes, 29 Nov:
    writes print success, vanish, never reach the host). Kept for when Claude Code enforces it."""
    s, _, _ = render(repo)
    fs = s["sandbox"]["filesystem"]
    assert set(fs["denyRead"]) <= set(fs["denyWrite"])
    for p in ("~/hermes-mobile", "~/hermes-mobile-live", "~/.hermes", "~/.ssh"):
        assert p in fs["denyWrite"], p
