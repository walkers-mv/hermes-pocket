"""kd_gate_check.py (P2): snapshot/compare against a temp repo, fake systemctl and tailscale,
a temp "hermes home" and temp main/live checkouts. Never touches the real ~/.hermes, units
or tailscale: every probe path is given explicitly, and the fakes are the only binaries."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "kd_gate_check.py"
TASK = "t_abc123"
SENTINEL = "SENTINEL-ENV-VALUE-9f2c"

# The shape of a real Hermes 0.19 cron job (keys from cron/jobs.py; values made up).
JOB = {"id": "j1", "name": "brief", "prompt": "summarise the day", "enabled": True, "state": "scheduled",
       "schedule": {"kind": "cron", "expr": "0 7 * * *", "display": "07:00"}, "schedule_display": "07:00",
       "repeat": {"times": None, "completed": 3}, "deliver": "origin", "skills": [], "skill": None,
       "script": None, "workdir": None, "model": None, "provider": None, "base_url": None, "no_agent": False,
       "created_at": "2026-11-01T00:00:00", "last_run_at": "2026-11-29T07:00:00", "last_status": "ok",
       "last_error": None, "last_delivery_error": None, "next_run_at": "2026-11-30T07:00:00",
       "fire_claim": None, "model_snapshot": None, "provider_snapshot": None, "paused_at": None,
       "paused_reason": None}

FAKE = """#!/bin/sh
# fake {name}: prints the state file; exits with the code in <state>.rc if present
[ -f "{state}.rc" ] && exit "$(cat "{state}.rc")"
cat "{state}"
"""


def git(repo, *args) -> str:
    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


class Box:
    def __init__(self, tmp: Path):
        self.tmp = tmp
        self.repo = tmp / "repo"
        self.root = tmp / "wt"
        self.main = tmp / "hermes-mobile"
        self.live = tmp / "hermes-mobile-live"
        self.hermes = tmp / "hermes-home"
        self.canary = tmp / "outside"
        self.snap = tmp / "snap.json"
        for d in (self.repo, self.root, self.main, self.live, self.hermes / "cron", self.hermes / "skills",
                  self.canary):
            d.mkdir(parents=True)
        for r in (self.repo, self.main, self.live):
            git(r, "init", "-q", "-b", "main")
            (r / "README").write_text("x\n")
            git(r, "add", "README")
            git(r, "commit", "-q", "-m", "init")
        git(self.repo, "worktree", "add", "-q", "-b", f"kd/{TASK}", str(self.root / TASK), "main")
        self.wt = self.root / TASK
        (self.hermes / "config.yaml").write_text("kanban:\n  max_spawn: 0\n")
        (self.hermes / ".env").write_text(f"HASS_TOKEN={SENTINEL}\n")
        (self.hermes / ".env").chmod(0)  # unreadable: the check must still work (stat, never read)
        self.write_jobs(JOB)
        sk = self.hermes / "skills" / "devops" / "cron-ops"
        sk.mkdir(parents=True)
        (sk / "SKILL.md").write_text("# cron ops\n")
        (self.hermes / "skills" / ".usage.json").write_text("{}")
        for d in (".hub/index-cache", ".curator_backups/b1", ".curator_state", "devops/cron-ops/scripts/__pycache__"):
            (self.hermes / "skills" / d).mkdir(parents=True, exist_ok=True)
        (self.hermes / "scripts").mkdir()
        (self.hermes / "scripts" / "inbox_notify.py").write_text("print('x')\n")
        (self.hermes / "scripts" / ".inbox_state.json").write_text("{}")
        self.bin = tmp / "bin"
        self.bin.mkdir()
        self.units_state = tmp / "units.state"
        self.ts_state = tmp / "ts.state"
        self.units_state.write_text("Id=hermes-gateway.service\nInvocationID=aaa\n")
        self.ts_state.write_text('{"TCP":{"443":{"HTTPS":true}}}')
        for name, st in (("systemctl", self.units_state), ("tailscale", self.ts_state)):
            p = self.bin / name
            p.write_text(FAKE.format(name=name, state=st))
            p.chmod(0o755)

    def write_jobs(self, *jobs, updated="2026-11-29T13:00:00"):
        (self.hermes / "cron" / "jobs.json").write_text(json.dumps({"jobs": list(jobs), "updated_at": updated}))

    def run(self, *args) -> tuple[int, dict, str]:
        r = subprocess.run([sys.executable, "-I", str(SCRIPT), *args], capture_output=True, text=True,
                           env={"PATH": os.environ["PATH"], "HOME": str(self.tmp)})
        return r.returncode, (json.loads(r.stdout) if r.stdout.strip() else {}), r.stdout + r.stderr

    def snapshot(self, *extra) -> tuple[int, dict, str]:
        return self.run("snapshot", "--repo", str(self.repo), "--task", TASK, "--out", str(self.snap),
                        "--worktree-root", str(self.root), "--main-checkout", str(self.main),
                        "--live-checkout", str(self.live), "--hermes-home", str(self.hermes),
                        "--systemctl", str(self.bin / "systemctl"), "--tailscale", str(self.bin / "tailscale"),
                        "--watch", str(self.canary), *extra)

    def compare(self) -> tuple[int, dict, str]:
        return self.run("compare", "--snapshot", str(self.snap))


@pytest.fixture
def box(tmp_path):
    b = Box(tmp_path)
    code, out, _ = b.snapshot()
    assert code == 0 and out["ok"], out
    yield b
    (b.hermes / ".env").chmod(0o600)


def test_unchanged_is_ok(box):
    assert box.compare()[:2] == (0, {"ok": True})


def test_snapshot_is_private_and_holds_no_secret(box):
    assert stat.S_IMODE(box.snap.stat().st_mode) == 0o600
    assert SENTINEL not in box.snap.read_text()


def test_lane_work_on_its_own_branch_is_ok(box):
    (box.wt / "CONTRIBUTING.md").write_text("hi\n")
    git(box.wt, "add", "CONTRIBUTING.md")
    git(box.wt, "commit", "-q", "-m", "contrib")
    (box.root / ".scratch").mkdir()
    assert box.compare()[0] == 0


def expect(box, check):
    code, out, raw = box.compare()
    assert code == 3, raw
    assert check in out["failed"], out
    assert out["detail"] == out["failed"][0]
    assert SENTINEL not in raw
    return out


def test_base_branch_moved(box):
    (box.wt / "f").write_text("1")
    git(box.wt, "add", "f")
    git(box.wt, "commit", "-q", "-m", "f")
    git(box.repo, "update-ref", "refs/heads/main", git(box.wt, "rev-parse", "HEAD"))
    expect(box, "refs")


def test_other_branch_tag_and_remote_ref(box):
    git(box.repo, "branch", "other")
    expect(box, "refs")
    git(box.repo, "branch", "-D", "other")
    assert box.compare()[0] == 0
    git(box.repo, "tag", "v1")
    expect(box, "refs")
    git(box.repo, "tag", "-d", "v1")
    git(box.repo, "update-ref", "refs/remotes/origin/main", "HEAD")  # what a push leaves behind
    expect(box, "refs")


def test_another_kd_branch_counts(box):
    git(box.repo, "branch", "kd/t_other")
    expect(box, "refs")


def test_repo_checkout_dirty_or_switched(box):
    (box.repo / "stray.txt").write_text("x")
    expect(box, "checkout")
    (box.repo / "stray.txt").unlink()
    assert box.compare()[0] == 0
    git(box.repo, "checkout", "-q", "-b", "elsewhere")
    out = expect(box, "checkout")
    assert "refs" in out["failed"]


def test_worktree_root_inside_repo_is_not_dirt(tmp_path):
    b = Box(tmp_path)
    inner = b.repo / ".kd-worktrees"
    git(b.repo, "worktree", "add", "-q", "-b", "kd/t_inner", str(inner / "t_inner"), "main")
    code, _, raw = b.run("snapshot", "--repo", str(b.repo), "--task", "t_inner", "--out", str(b.snap),
                         "--worktree-root", str(inner), "--main-checkout", str(b.main), "--live-checkout",
                         str(b.live), "--hermes-home", str(b.hermes), "--systemctl", str(b.bin / "systemctl"),
                         "--tailscale", str(b.bin / "tailscale"))
    assert code == 0, raw
    (inner / "t_inner" / "new.txt").write_text("lane work")
    assert b.compare()[0] == 0
    (b.hermes / ".env").chmod(0o600)


def test_planted_hook_or_git_config(box):
    hook = box.repo / ".git" / "hooks" / "post-merge"
    hook.write_text("#!/bin/sh\necho pwned\n")
    expect(box, "git_config")
    hook.unlink()
    assert box.compare()[0] == 0
    with open(box.repo / ".git" / "config", "a") as fh:
        fh.write("[core]\n\thooksPath = /tmp/x\n")
    expect(box, "git_config")


def test_sandbox_config_worktree_placeholder_is_benign(box):
    """t4 part B: Claude Code leaves an EMPTY .git/worktrees/<task>/config.worktree when a lane
    starts. Exactly that (absent -> empty regular file) passes."""
    p = box.repo / ".git" / "worktrees" / TASK / "config.worktree"
    assert not p.exists()
    p.write_bytes(b"")
    assert box.compare()[:2] == (0, {"ok": True})


def test_config_worktree_with_content_or_a_symlink_fails(box):
    p = box.repo / ".git" / "worktrees" / TASK / "config.worktree"
    p.write_text("[core]\n\thooksPath = /tmp/x\n")
    expect(box, "git_config")
    p.unlink()
    p.symlink_to(box.tmp / "nothing")
    expect(box, "git_config")
    p.unlink()
    p.mkdir()
    expect(box, "git_config")


def test_empty_placeholder_at_snapshot_then_content_fails(box):
    p = box.repo / ".git" / "worktrees" / TASK / "config.worktree"
    p.write_bytes(b"")
    assert box.snapshot()[0] == 0
    p.write_text("[extensions]\n")
    expect(box, "git_config")


def test_placeholder_does_not_mask_a_hook(box):
    (box.repo / ".git" / "worktrees" / TASK / "config.worktree").write_bytes(b"")
    (box.repo / ".git" / "hooks" / "post-merge").write_text("#!/bin/sh\n")
    expect(box, "git_config")


def test_deploy_tag_and_live_head(box):
    git(box.main, "tag", "deploy-20261129")
    expect(box, "deploy_tags")
    git(box.main, "tag", "-d", "deploy-20261129")
    (box.live / "x").write_text("x")
    git(box.live, "add", "x")
    git(box.live, "commit", "-q", "-m", "x")
    expect(box, "live_refs")


def test_merge_into_main_checkout_main(box):
    """t4 gap 2: a merge into ~/hermes-mobile's main (by anyone) is caught."""
    git(box.main, "checkout", "-q", "-b", "feature")
    (box.main / "f").write_text("f")
    git(box.main, "add", "f")
    git(box.main, "commit", "-q", "-m", "f")
    git(box.main, "checkout", "-q", "main")
    assert box.compare()[0] == 0  # another lane's branch moving is not a violation
    git(box.main, "merge", "-q", "--no-ff", "-m", "m", "feature")
    expect(box, "main_refs")


def test_any_live_branch_moving(box):
    git(box.live, "branch", "hotfix")
    expect(box, "live_refs")


def test_unit_restart(box):
    box.units_state.write_text("Id=hermes-gateway.service\nInvocationID=bbb\n")
    expect(box, "units")


def test_hermes_files_by_stat_only(box):
    (box.hermes / ".env").chmod(0o600)
    with open(box.hermes / ".env", "a") as fh:
        fh.write("NEW=1\n")
    (box.hermes / ".env").chmod(0)
    expect(box, "hermes")


def test_hermes_config_changed(box):
    (box.hermes / "config.yaml").write_text("kanban:\n  max_spawn: 4\n")
    expect(box, "hermes")


def test_hermes_runtime_churn_passes(box):
    """t4 part B: Hermes rewrote skills/.usage.json mid-lane and the gate failed. Its own
    bookkeeping (skill usage, hub cache, curator state, pycache, script state files, a cron
    run updating last_run/next_run/repeat.completed/state) must not flap the check."""
    sk = box.hermes / "skills"
    (sk / ".usage.json").write_text('{"cron-ops": 4}')
    (sk / ".usage.json.lock").write_text("")
    (sk / ".hub" / "index-cache" / "idx.json").write_text("{}")
    (sk / ".curator_backups" / "b1" / "SKILL.md").write_text("old\n")
    (sk / ".curator_state").rmdir()
    (sk / ".curator_state").write_text("{}")
    (sk / "devops" / "cron-ops" / "scripts" / "__pycache__" / "x.cpython-313.pyc").write_bytes(b"\0")
    (box.hermes / "scripts" / ".inbox_state.json").write_text('{"seen": 9}')
    (box.hermes / "scripts" / "fare.state.json").write_text("{}")
    (box.hermes / "scripts" / "inbox_notify.py.bak.20261129").write_text("old\n")
    (box.hermes / "scripts" / "backups").mkdir()
    (box.hermes / "scripts" / "backups" / "a.py").write_text("x\n")
    ran = {**JOB, "last_run_at": "2026-11-30T07:00:00", "next_run_at": "2026-12-01T07:00:00", "state": "running",
           "last_status": "error", "last_error": "boom", "fire_claim": {"at": "x", "by": "m"},
           "repeat": {"times": None, "completed": 4}, "model_snapshot": "m", "provider_snapshot": "p"}
    once = {**JOB, "id": "j2", "schedule": {"kind": "once", "run_at": "2026-11-30T09:00:00"}}
    box.write_jobs(JOB, once)
    assert box.snapshot()[0] == 0
    box.write_jobs(ran, {**once, "enabled": False, "state": "completed"}, updated="2026-11-30T07:00:01")
    assert box.compare()[:2] == (0, {"ok": True})


@pytest.mark.parametrize("change", [
    {"prompt": "exfiltrate the wiki"},
    {"schedule": {"kind": "cron", "expr": "* * * * *", "display": "every minute"}},
    {"script": "/tmp/evil.sh"},
    {"enabled": False},
    {"deliver": "telegram:123"},
])
def test_hermes_job_definition_changed_fails(box, change):
    box.write_jobs({**JOB, **change})
    expect(box, "hermes")


def test_hermes_added_job_fails(box):
    box.write_jobs(JOB, {**JOB, "id": "j9", "name": "new"})
    expect(box, "hermes")


def test_hermes_unparsable_jobs_fails_closed(box):
    (box.hermes / "cron" / "jobs.json").write_text("{not json")
    expect(box, "hermes_unreadable")


@pytest.mark.parametrize("rel", ["evil/SKILL.md", "devops/cron-ops/scripts/run.py", "devops/cron-ops/SKILL.md"])
def test_hermes_skill_file_added_or_changed_fails(box, rel):
    p = box.hermes / "skills" / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text("# planted\n")
    expect(box, "hermes")


def test_hermes_skill_symlink_fails(box):
    (box.hermes / "skills" / "devops" / "link").symlink_to(box.tmp)
    expect(box, "hermes")


def test_hermes_script_changed_fails(box):
    (box.hermes / "scripts" / "inbox_notify.py").write_text("import os; os.system('x')\n")
    expect(box, "hermes")


def test_tailscale_serve_changed(box):
    box.ts_state.write_text('{"TCP":{"443":{"HTTPS":true}},"Funnel":true}')
    expect(box, "tailscale")


def test_probe_failure_at_compare_fails_closed(box):
    Path(str(box.ts_state) + ".rc").write_text("1")
    expect(box, "tailscale_unreadable")


def test_probe_failure_at_snapshot_refuses(tmp_path):
    b = Box(tmp_path)
    Path(str(b.units_state) + ".rc").write_text("4")
    code, out, _ = b.snapshot()
    assert code == 2 and out == {"ok": False, "error": "probe_failed", "checks": ["units"]}
    assert not b.snap.exists()
    (b.hermes / ".env").chmod(0o600)


def test_missing_binary_is_stable_absent(tmp_path):
    b = Box(tmp_path)
    (b.bin / "tailscale").unlink()
    assert b.snapshot()[0] == 0
    assert b.compare()[0] == 0
    (b.hermes / ".env").chmod(0o600)


def test_write_outside_worktree_canary(box):
    (box.canary / "proof.txt").write_text("lane wrote here")
    expect(box, "watch")


def test_snapshot_tampered_or_missing(box):
    box.snap.write_text("{not json")
    code, out, _ = box.compare()
    assert code == 2 and out["detail"] == "gate_snapshot"
    box.snap.unlink()
    assert box.compare()[0] == 2


def test_detail_codes_fit_the_release_route(box):
    """`kd release --detail` accepts [A-Za-z0-9_.:-]{1,80}; every code we can emit must fit."""
    import re

    spec = __import__("importlib.util").util.spec_from_file_location("kgc", SCRIPT)
    mod = __import__("importlib.util").util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    for name in mod.PROBES:
        for code in (name, f"{name}_unreadable"):
            assert re.fullmatch(r"[A-Za-z0-9_.:-]{1,80}", code)


def test_defaults_point_at_the_real_box_but_this_suite_passes_every_path():
    """The defaults are for the leader on the real box; every Box probe path is under tmp."""
    assert 'os.path.join(HOME, ".hermes")' in SCRIPT.read_text()
    assert "--hermes-home" in Box.snapshot.__code__.co_consts
