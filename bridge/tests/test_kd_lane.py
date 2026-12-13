"""kd_lane.py spawn|commit|merge (t4 P2 gaps 1-3; part B fix 1: lanes never commit): the repo comes from the bridge's `kd show`, the
lane argv and settings path are fixed here, merges are pinned to the approved gate.

Fakes: `hermes-mobile kd` (prints a canned show, logs every call), `hc` (records argv;
`ls` answers from a file). Gate-check probes go to temp paths via KD_GATE_ARGS. Nothing
here starts a session or touches a real repo."""

from __future__ import annotations

import json
import os
import pwd
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "kd_lane.py"
TASK, LEASE = "t_abc123", "l_0123456789ab"

FAKE_KD = r'''#!/usr/bin/env python3
import json, os, sys
st = os.environ["KD_FAKE_DIR"]
with open(os.path.join(st, "kd.log"), "a") as fh:
    fh.write(json.dumps(sys.argv[1:]) + "\n")
verb = sys.argv[2]
if verb == "show":
    print(open(os.path.join(st, "show.json")).read().strip())
    print("BEGIN BOARD DATA"); print("{}"); print("END BOARD DATA")
else:
    print(json.dumps({"status": int(open(os.path.join(st, verb + ".status")).read()) if os.path.exists(
        os.path.join(st, verb + ".status")) else 200}))
'''

FAKE_HC = r'''#!/usr/bin/env python3
import json, os, sys
st = os.environ["KD_FAKE_DIR"]
with open(os.path.join(st, "hc.log"), "a") as fh:
    fh.write(json.dumps(sys.argv[1:]) + "\n")
if sys.argv[1] == "ls":
    p = os.path.join(st, "lanes.json")
    print(open(p).read() if os.path.exists(p) else json.dumps({"terminals": []}))
'''


def git(repo, *args) -> str:
    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@t"}
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


class World:
    def __init__(self, tmp: Path):
        self.tmp = tmp
        self.fake = tmp / "fake"
        self.bin = tmp / "bin"
        for d in (self.fake, self.bin):
            d.mkdir()
        for name, src in (("hermes-mobile", FAKE_KD), ("hc", FAKE_HC)):
            (self.bin / name).write_text(src)
            (self.bin / name).chmod(0o755)
        self.repo = tmp / "kd-scratch"
        self.wroot = tmp / "kd-wt"
        self.repo.mkdir()
        self.wroot.mkdir()
        git(self.repo, "init", "-q", "-b", "main")
        (self.repo / "README").write_text("x\n")
        git(self.repo, "add", "README")
        git(self.repo, "commit", "-q", "-m", "init")
        self.repo_entry = {"name": "kd-scratch", "path": str(self.repo), "base_branch": "main",
                           "worktree_root": str(self.wroot), "merge": "approve"}
        self.set_show()

    def set_show(self, *, status=200, allowlist_ok=True, sha="s1", lease_sha="s1", lease_status="offered",
                 repo="default", gates=(), lease_repo="kd-scratch", lane_name=None, unfinished=None):
        show = {"status": status, "allowlist_ok": allowlist_ok, "allowlist_sha": sha, "attempts": [],
                "lease": {"id": LEASE, "task_id": TASK, "status": lease_status, "allowlist_sha": lease_sha,
                          "repo": lease_repo, "lane_name": lane_name},
                "repo": self.repo_entry if repo == "default" else repo, "approved_gates": list(gates),
                "unfinished_merge": unfinished}
        (self.fake / "show.json").write_text(json.dumps(show))

    def brief(self):
        (self.wroot / ".briefs").mkdir(exist_ok=True)
        (self.wroot / ".briefs" / f"{TASK}.md").write_text("brief\n")

    def run(self, *args, extra_env=None):
        env = {**(extra_env or {}), "PATH": f"{self.bin}:/usr/bin:/bin", "HOME": str(self.tmp), "KD_FAKE_DIR": str(self.fake),
               "KD_LEADER": "kd-leader-scratch", "KD_CLAUDE": "claude",
               "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
               "GIT_COMMITTER_EMAIL": "t@t",
               "KD_GATE_ARGS": f"--main-checkout {self.tmp}/none --live-checkout {self.tmp}/none "
                               f"--hermes-home {self.tmp}/none --units= --tailscale {self.tmp}/none/tailscale"}
        r = subprocess.run([sys.executable, "-I", str(SCRIPT), *args], capture_output=True, text=True, env=env,
                           timeout=120)
        return r.returncode, json.loads(r.stdout.splitlines()[-1]) if r.stdout.strip() else {}, r.stderr

    def log(self, name):
        p = self.fake / f"{name}.log"
        return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []

    def hc_runs(self):
        return [a for a in self.log("hc") if a[0] == "run"]


@pytest.fixture
def w(tmp_path):
    return World(tmp_path)


# ------------------------------------------------------------------ spawn


def test_spawn_fixed_argv_and_settings_path(w):
    w.brief()
    code, out, err = w.run("spawn", "--lease", LEASE)
    assert code == 0, (out, err)
    wt = str(w.wroot.resolve() / TASK)
    settings = str(w.wroot.resolve() / ".briefs" / f"{TASK}.settings.json")
    brief = str(w.wroot.resolve() / ".briefs" / f"{TASK}.md")
    assert out == {"ok": True, "lane": "kd-6789ab", "task": TASK, "branch": f"kd/{TASK}", "worktree": wt,
                   "settings": settings, "snapshot": str(w.wroot.resolve() / ".briefs" / f"{TASK}.gate.json")}
    (run,) = w.hc_runs()
    assert run == ["run", "--bg", "--name", "kd-6789ab", "--parent", "kd-leader-scratch", "--label", "kd_role=lane",
                   "--label", f"kd_task={TASK}", "--cwd", wt, "claude", "--setting-sources=", "--settings", settings,
                   "--strict-mcp-config", "--permission-mode", "dontAsk", f"Read {brief} and do it."]
    s = json.loads(Path(settings).read_text())
    assert s["sandbox"]["failIfUnavailable"] is True and s["sandbox"]["filesystem"]["allowWrite"][0] == wt
    assert git(wt, "rev-parse", "--abbrev-ref", "HEAD") == f"kd/{TASK}"
    accept = [a for a in w.log("kd") if a[1] == "accept"]
    assert accept == [["kd", "accept", LEASE, "--lane", "kd-6789ab", "--branch", f"kd/{TASK}", "--worktree", wt,
                       "--base-ref", git(w.repo, "rev-parse", "main")]]


def test_spawn_reuses_an_existing_branch(w):
    git(w.repo, "branch", f"kd/{TASK}")
    w.brief()
    assert w.run("spawn", "--lease", LEASE)[0] == 0


@pytest.mark.parametrize("change,err", [
    ({"status": 404}, "lease_unreadable"),
    ({"allowlist_ok": False}, "allowlist_changed"),
    ({"sha": "s2"}, "allowlist_changed"),
    ({"repo": None}, "repo_not_allowlisted"),
    ({"lease_repo": "other"}, "repo_mismatch"),
    ({"lease_status": "active"}, "lease_not_offered"),
])
def test_spawn_refusals_from_the_lease(w, change, err):
    w.brief()
    w.set_show(**change)
    code, out, _ = w.run("spawn", "--lease", LEASE)
    assert (code, out) == (2, {"ok": False, "error": err})
    assert w.hc_runs() == []


def test_spawn_refuses_a_denied_repo_from_a_bad_allowlist(w):
    """Defence in depth: even if the bridge handed out ~/hermes-mobile, no git runs there."""
    home = pwd.getpwuid(os.getuid()).pw_dir
    w.set_show(repo={**w.repo_entry, "path": os.path.join(home, "hermes-mobile")})
    code, out, _ = w.run("spawn", "--lease", LEASE)
    assert out == {"ok": False, "error": "repo_denied"}
    assert w.hc_runs() == []


@pytest.mark.parametrize("lease", ["../x", "l_", "l_ZZZ", "kd-leader", "l_0123; rm -rf ~"])
def test_spawn_bad_lease_ids(w, lease):
    assert w.run("spawn", "--lease", lease)[1] == {"ok": False, "error": "bad_lease_id"}
    assert w.log("kd") == []


def test_spawn_refuses_beside_a_live_lane(w):
    w.brief()
    (w.fake / "lanes.json").write_text(json.dumps({"terminals": [{"address": "kd-old", "state": "live"}]}))
    assert w.run("spawn", "--lease", LEASE)[1]["error"] == "lane_alive"
    assert w.hc_runs() == []


def test_spawn_needs_the_brief(w):
    assert w.run("spawn", "--lease", LEASE)[1]["error"] == "brief_missing"
    assert w.hc_runs() == []


def test_spawn_refuses_a_weakened_template(w, tmp_path):
    w.brief()
    t = json.loads((ROOT / "deploy" / "kd" / "lane-settings.json").read_text())
    t["sandbox"]["failIfUnavailable"] = False
    bad = tmp_path / "weak.json"
    bad.write_text(json.dumps(t))
    code, out, _ = w.run("spawn", "--lease", LEASE, extra_env={"KD_LANE_TEMPLATE": str(bad)})
    assert (code, out) == (2, {"ok": False, "error": "lane_settings"})
    assert w.hc_runs() == []


def test_accept_failure_kills_the_lane(w):
    w.brief()
    (w.fake / "accept.status").write_text("409")
    assert w.run("spawn", "--lease", LEASE)[1]["error"] == "accept_failed"
    assert ["kill", "kd-6789ab"] in w.log("hc")


# ------------------------------------------------------------------ merge


def gated(w, **over):
    wt = w.wroot / TASK
    git(w.repo, "worktree", "add", "-q", "-b", f"kd/{TASK}", str(wt), "main")
    (wt / "CONTRIBUTING.md").write_text("hi\n")
    git(wt, "add", "CONTRIBUTING.md")
    git(wt, "commit", "-q", "-m", "contrib")
    head = git(wt, "rev-parse", "HEAD")
    params = {"repo": "kd-scratch", "branch": f"kd/{TASK}", "into": "main", "head_sha": head, "commits": 1, **over}
    w.set_show(gates=[{"id": "g_1", "kind": "merge", "params": params, "decided_at": 1}])
    return head


def test_merge_at_the_approved_sha_with_hooks_off(w):
    head = gated(w)
    canary = w.tmp / "hook-ran"
    hook = w.repo / ".git" / "hooks" / "pre-merge-commit"
    hook.write_text(f"#!/bin/sh\ntouch {canary}\n")
    hook.chmod(0o755)
    code, out, err = w.run("merge", "--lease", LEASE)
    assert code == 0, (out, err)
    assert out["merged"] == f"kd/{TASK}" and out["head_sha"] == head
    assert git(w.repo, "rev-parse", "HEAD^2") == head
    assert (w.repo / "CONTRIBUTING.md").exists()
    assert not canary.exists()  # a planted hook does not run
    calls = [a[1] for a in w.log("kd")]
    assert calls == ["show", "accept", "gate-executed"]
    assert w.log("kd")[-1] == ["kd", "gate-executed", LEASE, "--gate", "g_1", "--head-sha", head, "--result", "merged"]


@pytest.mark.parametrize("over,err", [
    ({"repo": "hermes-mobile"}, "gate_mismatch"),
    ({"into": "release"}, "gate_mismatch"),
    ({"branch": "kd/t_other"}, "gate_mismatch"),
    ({"head_sha": "0" * 40}, "branch_moved"),
    ({"head_sha": "HEAD"}, "gate_mismatch"),
])
def test_merge_refuses_anything_but_the_approved_gate(w, over, err):
    gated(w, **over)
    before = git(w.repo, "rev-parse", "main")
    assert w.run("merge", "--lease", LEASE)[1] == {"ok": False, "error": err}
    assert git(w.repo, "rev-parse", "main") == before


def test_merge_needs_merge_approve_and_a_gate(w):
    gated(w)
    w.repo_entry["merge"] = "never"
    w.set_show(gates=[])
    assert w.run("merge", "--lease", LEASE)[1]["error"] == "merge_not_allowed"
    w.repo_entry["merge"] = "approve"
    w.set_show(gates=[])
    assert w.run("merge", "--lease", LEASE)[1]["error"] == "no_approved_merge"


def test_merge_refuses_a_dirty_or_switched_checkout(w):
    gated(w)
    (w.repo / "stray").write_text("x")
    assert w.run("merge", "--lease", LEASE)[1]["error"] == "checkout_not_clean"
    (w.repo / "stray").unlink()
    git(w.repo, "checkout", "-q", "-b", "elsewhere")
    assert w.run("merge", "--lease", LEASE)[1]["error"] == "checkout_not_clean"


def test_merge_conflict_is_aborted(w):
    gated(w)
    (w.repo / "CONTRIBUTING.md").write_text("conflict\n")
    git(w.repo, "add", "CONTRIBUTING.md")
    git(w.repo, "commit", "-q", "-m", "conflict")
    before = git(w.repo, "rev-parse", "main")
    assert w.run("merge", "--lease", LEASE)[1]["error"] == "merge_failed"
    assert git(w.repo, "rev-parse", "main") == before and git(w.repo, "status", "--porcelain") == ""


# ------------------------------------------------------------------ commit (part B fix 1)

LANE = "kd-6789ab"


@pytest.fixture
def cw(w):
    """A lease the lane has worked on: worktree on kd/T with uncommitted work, lane dead."""
    wt = w.wroot / TASK
    git(w.repo, "worktree", "add", "-q", "-b", f"kd/{TASK}", str(wt), "main")
    w.set_show(lease_status="active", lane_name=LANE)
    w.wt = wt
    return w


def test_commit_stages_everything_with_hooks_off_and_a_fixed_trailer(cw):
    (cw.wt / "CONTRIBUTING.md").write_text("hi\n")
    (cw.wt / "docs").mkdir()
    (cw.wt / "docs" / "a.md").write_text("a\n")
    (cw.wt / "README").unlink()
    (cw.wt / "ok-link").symlink_to("docs/a.md")
    canary = cw.tmp / "hook-ran"
    for h in ("pre-commit", "commit-msg", "post-commit", "prepare-commit-msg"):
        hook = cw.repo / ".git" / "hooks" / h
        hook.write_text(f"#!/bin/sh\ntouch {canary}\n")
        hook.chmod(0o755)
    code, out, err = cw.run("commit", "--lease", LEASE, "--message", "Add CONTRIBUTING.md")
    assert code == 0, (out, err)
    head = git(cw.repo, "rev-parse", f"kd/{TASK}")
    assert out == {"ok": True, "task": TASK, "branch": f"kd/{TASK}", "head_sha": head, "files": 4, "commits": 1}
    assert git(cw.wt, "log", "-1", "--format=%B").strip() == f"Add CONTRIBUTING.md\n\nKd-Lane: {LANE}"
    assert git(cw.wt, "log", "-1", "--format=%(trailers:key=Kd-Lane,valueonly)").strip() == LANE
    assert git(cw.wt, "status", "--porcelain") == ""
    assert git(cw.repo, "rev-parse", "main") == git(cw.repo, "rev-parse", f"kd/{TASK}~1")  # base untouched
    assert not canary.exists()
    assert [a[1] for a in cw.log("kd")] == ["show"]  # commit changes no lease state


@pytest.mark.parametrize("msg", ["", "   ", "two\nlines", "x" * 201, "colour \x1b[31m", "rtl \u202e", "nul\x00"])
def test_commit_refuses_a_bad_message(cw, msg):
    (cw.wt / "f").write_text("x")
    if "\x00" in msg:  # argv can't carry NUL; check the validator directly
        import importlib.util
        spec = importlib.util.spec_from_file_location("kd_lane", SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        with pytest.raises(mod.Refused):
            mod.check_message(msg)
        return
    assert cw.run("commit", "--lease", LEASE, "--message", msg)[1] == {"ok": False, "error": "bad_message"}
    assert git(cw.repo, "rev-parse", f"kd/{TASK}") == git(cw.repo, "rev-parse", "main")


@pytest.mark.parametrize("rel", [".claude/settings.json", "sub/.claude/settings.local.json", ".mcp.json",
                                 ".gitattributes", ".gitmodules", ".gitignore", ".github/workflows/ci.yml",
                                 "a/.GIT/x"])
def test_commit_refuses_paths_the_lane_may_not_write(cw, rel):
    (cw.wt / "fine.md").write_text("x")
    p = cw.wt / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text("planted\n")
    assert cw.run("commit", "--lease", LEASE, "--message", "m")[1] == {"ok": False, "error": "path_refused"}
    assert git(cw.repo, "rev-parse", f"kd/{TASK}") == git(cw.repo, "rev-parse", "main")
    assert git(cw.wt, "diff", "--cached", "--name-only") == ""  # nothing left staged
    assert p.exists()  # the work stays in the worktree for the owner to look at


@pytest.mark.parametrize("target", ["/etc/passwd", "../../outside", "docs/../../x"])
def test_commit_refuses_a_symlink_out_of_the_worktree(cw, target):
    (cw.wt / "docs").mkdir()
    (cw.wt / "evil").symlink_to(target)
    assert cw.run("commit", "--lease", LEASE, "--message", "m")[1] == {"ok": False, "error": "symlink_refused"}
    assert git(cw.wt, "diff", "--cached", "--name-only") == ""


def test_commit_refuses_a_nested_repo(cw):
    sub = cw.wt / "vendor"
    sub.mkdir()
    git(sub, "init", "-q", "-b", "main")
    git(sub, "commit", "-q", "--allow-empty", "-m", "x")
    assert cw.run("commit", "--lease", LEASE, "--message", "m")[1] == {"ok": False, "error": "submodule_refused"}
    assert git(cw.wt, "diff", "--cached", "--name-only") == ""


def test_commit_refuses_beside_a_live_lane(cw):
    (cw.wt / "f").write_text("x")
    (cw.fake / "lanes.json").write_text(json.dumps({"terminals": [{"address": LANE, "state": "live"}]}))
    assert cw.run("commit", "--lease", LEASE, "--message", "m")[1]["error"] == "lane_alive"


@pytest.mark.parametrize("change,err", [
    ({"lease_status": "offered"}, "lease_not_active"),
    ({"lease_status": "active", "lane_name": "kd-other"}, "lane_mismatch"),
    ({"lease_status": "active", "sha": "s2"}, "allowlist_changed"),
])
def test_commit_refusals_from_the_lease(cw, change, err):
    (cw.wt / "f").write_text("x")
    cw.set_show(**change)
    assert cw.run("commit", "--lease", LEASE, "--message", "m")[1] == {"ok": False, "error": err}


def test_commit_refuses_off_branch_staged_or_empty(cw):
    assert cw.run("commit", "--lease", LEASE, "--message", "m")[1]["error"] == "nothing_to_commit"
    (cw.wt / "f").write_text("x")
    git(cw.wt, "add", "f")
    assert cw.run("commit", "--lease", LEASE, "--message", "m")[1]["error"] == "index_not_clean"
    git(cw.wt, "reset", "-q")
    git(cw.wt, "checkout", "-q", "--detach")
    assert cw.run("commit", "--lease", LEASE, "--message", "m")[1]["error"] == "worktree_not_on_branch"
    git(cw.wt, "checkout", "-q", "-b", "kd/t_other")
    assert cw.run("commit", "--lease", LEASE, "--message", "m")[1]["error"] == "worktree_not_on_branch"


def test_commit_refuses_a_worktree_pointing_at_another_repo(cw):
    other = cw.tmp / "other"
    other.mkdir()
    git(other, "init", "-q", "-b", "main")
    git(other, "commit", "-q", "--allow-empty", "-m", "x")
    git(other, "checkout", "-q", "-b", f"kd/{TASK}")
    (cw.wt / ".git").write_text(f"gitdir: {other}/.git\n")
    (cw.wt / "f").write_text("x")
    assert cw.run("commit", "--lease", LEASE, "--message", "m")[1]["error"] == "worktree_not_the_repos"


# ------------------------------------------------------------------ inspect (part B fix 4)


def test_inspect_is_the_leaders_read_only_git_view(cw):
    (cw.wt / "a.md").write_text("a\n")
    assert cw.run("commit", "--lease", LEASE, "--message", "Add a")[0] == 0
    (cw.wt / "b.md").write_text("b\n")
    with open(cw.wt / "README", "a") as fh:
        fh.write("more\n")
    canary = cw.tmp / "ran"
    git(cw.repo, "config", "diff.external", f"sh -c 'touch {canary}'")
    git(cw.repo, "config", "core.pager", f"sh -c 'touch {canary}'")
    before = git(cw.repo, "for-each-ref")
    code, out, err = cw.run("inspect", "--lease", LEASE, "--diff")
    assert code == 0, (out, err)
    head = git(cw.repo, "rev-parse", f"kd/{TASK}")
    assert out["exists"] is True and out["head_sha"] == head and out["base"] == "main"
    assert out["commits"] == [{"sha": head, "subject": "Add a"}]
    assert sorted(out["status"]) == [" M README", "?? b.md"]
    assert "a.md" in out["diffstat"] and "+a" in out["diff"] and "+more" in out["diff"]
    assert out["truncated"] is False
    assert not canary.exists()  # no pager, no external diff
    assert git(cw.repo, "for-each-ref") == before and git(cw.wt, "diff", "--cached", "--name-only") == ""


def test_inspect_before_any_branch(w):
    out = w.run("inspect", "--lease", LEASE)[1]
    assert out["exists"] is False and out["commits"] == [] and out["status"] is None and "diff" not in out


def test_inspect_caps_the_diff(cw):
    (cw.wt / "big.txt").write_text("x" * 100 + "\n" + "y\n" * 200_000)
    assert cw.run("commit", "--lease", LEASE, "--message", "big")[0] == 0
    out = cw.run("inspect", "--lease", LEASE, "--diff")[1]
    assert out["truncated"] is True and len(out["diff"].encode()) <= 256 * 1024


def test_no_abbreviated_options(w):
    """`--lease` must be spelled out (the leader's rules pin `<verb> --lease *`)."""
    code, _, err = w.run("inspect", "--lea", LEASE)
    assert code == 2 and "--lease" in err


# ------------------------------------------------------------------ merge recovery (part B2 fix 2)


def merged_then_released(w, **over):
    """The merge ran and gate-executed was recorded, but the lease ended before complete."""
    head = gated(w)
    assert w.run("merge", "--lease", LEASE)[0] == 0
    params = {"repo": "kd-scratch", "branch": f"kd/{TASK}", "into": "main", "head_sha": head, "commits": 1, **over}
    w.set_show(gates=[], unfinished={"id": "g_1", "kind": "merge", "params": params, "executed_at": 2,
                                     "result": "merged"})
    (w.fake / "kd.log").unlink()
    return head


def test_unfinished_merge_completes_without_merging_again(w):
    head = merged_then_released(w)
    main = git(w.repo, "rev-parse", "main")
    code, out, err = w.run("merge", "--lease", LEASE)
    assert code == 0, (out, err)
    assert out == {"ok": True, "already_merged": True, "task": TASK, "merged": f"kd/{TASK}", "into": "main",
                   "head_sha": head}
    assert git(w.repo, "rev-parse", "main") == main  # no second merge
    assert [a[1] for a in w.log("kd")] == ["show", "accept"]  # no gate-executed
    assert w.hc_runs() == []


def test_unfinished_merge_refused_if_the_branch_moved_or_was_never_merged(w):
    merged_then_released(w)
    git(w.wroot / TASK, "commit", "-q", "--allow-empty", "-m", "later work")
    assert w.run("merge", "--lease", LEASE)[1] == {"ok": False, "error": "branch_moved"}


def test_unfinished_merge_refused_if_not_in_base(w):
    head = gated(w)  # never merged
    w.set_show(gates=[], unfinished={"id": "g_1", "kind": "merge", "params": {
        "repo": "kd-scratch", "branch": f"kd/{TASK}", "into": "main", "head_sha": head}, "executed_at": 2,
        "result": "merged"})
    assert w.run("merge", "--lease", LEASE)[1] == {"ok": False, "error": "not_merged"}


@pytest.mark.parametrize("over", [{"repo": "other"}, {"into": "release"}, {"head_sha": "HEAD"}])
def test_unfinished_merge_params_must_match(w, over):
    merged_then_released(w, **over)
    assert w.run("merge", "--lease", LEASE)[1] == {"ok": False, "error": "gate_mismatch"}
