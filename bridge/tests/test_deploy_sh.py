"""A2: bridge/deploy/deploy.sh against a real throwaway git repo in tmp_path, with `uv`,
`systemctl` and `curl` stubbed on PATH. Nothing real is tagged, moved, synced or
restarted: HOME, the source repo, the live dir, TMPDIR and the lock all live in tmp_path."""

from __future__ import annotations

import os
import stat
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "deploy" / "deploy.sh"


def exe(path: Path, body: str) -> None:
    path.write_text("#!/usr/bin/env bash\nS=\"$FAKE_STATE\"\n" + body)
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


class Env:
    def __init__(self, tmp: Path):
        self.tmp = tmp
        self.src, self.live, self.state, self.bin = tmp / "hermes-mobile", tmp / "hermes-mobile-live", \
            tmp / "state", tmp / "bin"
        self.tmpdir = tmp / "tmp"
        for d in (self.src, self.state, self.bin, self.tmpdir, tmp / "home"):
            d.mkdir()
        (self.state / "calls").write_text("")
        self.env = {
            "PATH": f"{self.bin}:/usr/bin:/bin", "HOME": str(tmp / "home"), "FAKE_STATE": str(self.state),
            "TMPDIR": str(self.tmpdir), "HM_SOURCE_REPO": str(self.src), "HM_LIVE_DIR": str(self.live),
            "HM_LOCK_FILE": str(tmp / "deploy.lock"), "HM_HEALTH_TOKEN_FILE": str(tmp / "no-token"),
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid",
        }
        exe(self.bin / "uv", r'''
echo "uv $* @ $PWD" >> "$S/calls"
case "$PWD" in */hm-deploy-test.*) where=test ;; *) where=live ;; esac
[ "$1" = sync ] && [ -e "$S/sync_fail_$where" ] && exit 4
[ "$1" = sync ] && [ "$where" = live ] && [ -e "$S/sync_fail_live_once" ] && { rm "$S/sync_fail_live_once"; exit 4; }
[ "$1" = run ] && [ -e "$S/pytest_fail" ] && exit 1
[ "$1" = run ] && cat VERSION >> "$S/tested"
exit 0
''')
        exe(self.bin / "systemctl", 'echo "systemctl $*" >> "$S/calls"\n')
        exe(self.bin / "curl", 'echo "curl" >> "$S/calls"; cat "$S/agent_status"\n')
        self.git("init", "-q", "-b", "main")
        self.commit("c1")

    def git(self, *a, cwd=None) -> str:
        return subprocess.run(["git", *a], cwd=cwd or self.src, env=self.env, check=True,
                              capture_output=True, text=True).stdout.strip()

    def commit(self, label: str) -> str:
        (self.src / "bridge").mkdir(exist_ok=True)
        (self.src / "bridge" / "VERSION").write_text(label + "\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", label)
        return self.git("rev-parse", "HEAD")

    def run(self, *args, now="20261128-1800", **extra) -> subprocess.CompletedProcess:
        return subprocess.run(["bash", str(SCRIPT), *args], env={**self.env, "HM_NOW": now, **extra},
                              capture_output=True, text=True, cwd=self.tmp)

    def calls(self) -> list[str]:
        return (self.state / "calls").read_text().splitlines()

    def tags(self) -> dict[str, str]:
        out = self.git("for-each-ref", "--format=%(refname:short) %(objectname)", "refs/tags")
        return dict(line.split() for line in out.splitlines() if line)

    def live_head(self) -> str:
        return self.git("rev-parse", "HEAD", cwd=self.live)


@pytest.fixture
def e(tmp_path):
    return Env(tmp_path)


def ok(r):
    assert r.returncode == 0, r.stdout + r.stderr
    assert "could not write the deploy state" not in r.stderr, r.stderr
    return r.stdout


def init(e: Env) -> str:
    sha = e.git("rev-parse", "HEAD")
    ok(e.run("--init", "main"))
    (e.state / "calls").write_text("")  # later asserts see only what came after init
    return sha


def test_init_then_deploy(e):
    c1 = init(e)
    assert e.live_head() == c1 and e.tags() == {"deploy-20261128-1800": c1}
    assert e.git("rev-parse", "--abbrev-ref", "HEAD", cwd=e.live) == "HEAD"  # detached
    c2 = e.commit("c2")
    out = ok(e.run(c2[:10], now="20261128-1810"))
    assert e.live_head() == c2 and e.tags()["deploy-20261128-1810"] == c2
    assert (e.live / "bridge" / "VERSION").read_text() == "c2\n"
    # order: test sync, test pytest (in the throwaway clone), then live sync
    c = [x for x in e.calls() if x.startswith("uv")]
    assert c[-3].startswith("uv sync --frozen") and "hm-deploy-test." in c[-3]
    assert c[-2].startswith("uv run --frozen pytest") and "hm-deploy-test." in c[-2]
    assert c[-1] == f"uv sync --frozen @ {e.live}/bridge"
    assert (e.state / "tested").read_text() == "c1\nc2\n"  # the suite ran AT that commit
    assert "systemctl --user restart hermes-mobile-bridge" in out and "NOT restarted" in out
    assert not any(x.startswith("systemctl") for x in e.calls())  # printed, never run
    assert list(e.tmpdir.iterdir()) == []  # throwaway clone removed


def test_status_shows_undeployed_commits(e):
    c1 = init(e)
    out = ok(e.run("--status"))
    assert "undeployed: none" in out and "deploy-20261128-1800" in out
    e.commit("c2")
    e.commit("c3")
    out = ok(e.run("--status"))
    assert "undeployed: 2 commit(s) on main" in out and " c3" in out and " c2" in out
    assert "running  unknown" in out
    assert e.live_head() == c1 and not any(x.startswith(("uv", "systemctl")) for x in e.calls())


def test_status_reads_the_running_commit_and_flags_a_pending_restart(e):
    c1 = init(e)
    c2 = e.commit("c2")
    ok(e.run(c2, now="20261128-1810"))
    tok = e.tmp / "token"
    tok.write_text("fake-token-for-tests\n")
    (e.state / "agent_status").write_text('{"bridge": {"commit": "%s"}}' % c1)
    out = ok(e.run("--status", HM_HEALTH_TOKEN_FILE=str(tok)))
    assert "RESTART PENDING" in out and "undeployed: 1 commit(s)" in out
    assert "fake-token-for-tests" not in out
    (e.state / "agent_status").write_text('{"bridge": {"commit": "%s"}}' % c2)
    out = ok(e.run("--status", HM_HEALTH_TOKEN_FILE=str(tok)))
    assert "RESTART PENDING" not in out and "undeployed: none" in out


def test_status_warns_about_a_full_privilege_healthcheck_token(e):
    # R7: a device token answers /agent/status without "credential"; a monitoring one says so.
    c1 = init(e)
    tok = e.tmp / "token"
    tok.write_text("fake-token-for-tests\n")
    (e.state / "agent_status").write_text('{"bridge": {"commit": "%s"}}' % c1)
    out = ok(e.run("--status", HM_HEALTH_TOKEN_FILE=str(tok)))
    assert "FULL-PRIVILEGE" in out and "monitor-token rotate ops-healthcheck --create" in out
    assert "fake-token-for-tests" not in out
    (e.state / "agent_status").write_text('{"bridge": {"commit": "%s"}, "credential": "monitor"}' % c1)
    out = ok(e.run("--status", HM_HEALTH_TOKEN_FILE=str(tok)))
    assert "FULL-PRIVILEGE" not in out and "undeployed: none" in out


def test_status_keeps_the_token_off_curls_command_line(e):
    # F10: argv is world-readable (/proc/<pid>/cmdline); the header comes from a file descriptor.
    c1 = init(e)
    exe(e.bin / "curl", r'''
printf 'curl %s\n' "$*" >> "$S/calls"
for a in "$@"; do case "$a" in @*) cat "${a#@}" >> "$S/headers" ;; esac; done
cat "$S/agent_status"
''')
    tok = e.tmp / "token"
    tok.write_text("fake-token-for-tests\n")
    (e.state / "agent_status").write_text('{"bridge": {"commit": "%s"}}' % c1)
    out = ok(e.run("--status", HM_HEALTH_TOKEN_FILE=str(tok)))
    curl_calls = [c for c in e.calls() if c.startswith("curl ")]
    assert curl_calls and all("fake-token-for-tests" not in c for c in curl_calls)
    assert "Authorization: Bearer fake-token-for-tests" in (e.state / "headers").read_text()
    assert "undeployed: none" in out


def test_commit_not_on_the_branch_is_refused(e):
    c1 = init(e)
    e.git("checkout", "-q", "-b", "lane")
    side = e.commit("side")
    e.git("checkout", "-q", "main")
    r = e.run(side, now="20261128-1810")
    assert r.returncode == 2 and "not on main" in r.stderr
    assert e.live_head() == c1 and set(e.tags()) == {"deploy-20261128-1800"}


def test_failing_suite_deploys_nothing(e):
    c1 = init(e)
    c2 = e.commit("c2")
    (e.state / "pytest_fail").touch()
    r = e.run(c2, now="20261128-1810")
    assert r.returncode == 1 and "suite failed" in r.stderr
    assert e.live_head() == c1 and set(e.tags()) == {"deploy-20261128-1800"}
    assert not any(x.endswith(f"@ {e.live}/bridge") for x in e.calls())
    assert list(e.tmpdir.iterdir()) == []


def test_rollback_goes_to_the_previous_tag(e):
    c1 = init(e)
    c2 = e.commit("c2")
    ok(e.run(c2, now="20261128-1810"))
    out = ok(e.run("--rollback"))
    assert "deploy-20261128-1810" in out and "-> deploy-20261128-1800" in out
    assert e.live_head() == c1 and len(e.tags()) == 2  # no new tag
    assert (e.state / "tested").read_text().splitlines()[-1] == "c1"  # same steps: suite ran at c1
    assert "systemctl --user restart hermes-mobile-bridge" in out
    r = e.run("--rollback")
    assert r.returncode == 2 and "no previous release recorded" in r.stderr


def test_dry_run_changes_nothing(e):
    c1 = init(e)
    c2 = e.commit("c2")
    before = (e.tags(), e.live_head(), e.calls())
    out = ok(e.run("--dry-run", c2, now="20261128-1810"))
    assert "would run" in out and "deploy-20261128-1810" in out
    assert (e.tags(), e.live_head(), e.calls()) == before
    ok(e.run(c2, now="20261128-1810"))
    before = (e.tags(), e.live_head(), e.calls())
    assert "deploy-20261128-1800" in ok(e.run("--dry-run", "--rollback"))
    assert (e.tags(), e.live_head(), e.calls()) == before
    assert e.live_head() == c2 and c1 != c2


def test_dry_run_init_creates_nothing(e):
    out = ok(e.run("--dry-run", "--init", "main"))
    assert "worktree add" in out and not e.live.exists() and e.tags() == {}


def test_live_sync_failure_restores_the_old_commit(e):
    c1 = init(e)
    c2 = e.commit("c2")
    (e.state / "sync_fail_live_once").touch()
    r = e.run(c2, now="20261128-1810")
    assert r.returncode == 1 and "restored" in r.stderr
    assert e.live_head() == c1 and set(e.tags()) == {"deploy-20261128-1800"}  # new tag removed


def test_live_sync_failure_with_failed_restore_is_3(e):
    init(e)
    c2 = e.commit("c2")
    (e.state / "sync_fail_live").touch()
    r = e.run(c2, now="20261128-1810")
    assert r.returncode == 3 and "Do NOT restart" in r.stderr


def test_dirty_live_checkout_is_refused(e):
    c1 = init(e)
    c2 = e.commit("c2")
    (e.live / "bridge" / "VERSION").write_text("hand edit\n")
    r = e.run(c2, now="20261128-1810")
    assert r.returncode == 2 and "local changes" in r.stderr
    assert e.git("rev-parse", "HEAD", cwd=e.live) == c1


def test_no_live_checkout_yet_is_refused(e):
    r = e.run("main")
    assert r.returncode == 2 and "cutover" in r.stderr and not e.live.exists()


def test_redeploying_a_commit_reuses_its_tag(e):
    c1 = init(e)
    out = ok(e.run(c1, now="20261128-1900"))
    assert "reusing tag deploy-20261128-1800" in out and e.tags() == {"deploy-20261128-1800": c1}


def test_same_minute_tag_gets_a_suffix(e):
    init(e)
    c2 = e.commit("c2")
    ok(e.run(c2, now="20261128-1800"))
    assert e.tags()["deploy-20261128-1800-2"] == c2
    assert "-> deploy-20261128-1800 " in ok(e.run("--rollback"))


@pytest.mark.parametrize("args", [[], ["--rollback", "x"], ["--status", "--rollback"], ["--bogus"],
                                  ["a", "b"], ["--init"]])
def test_bad_args_are_refused(e, args):
    assert e.run(*args).returncode == 2
    assert e.tags() == {}


# ---------------------------------------------------------------- P2-2: deploy state record
# --rollback returns to the release that was ACTIVE before the last deploy, from a state file
# next to the live checkout, not to "the deploy-* tag sorted before the current one" (which
# missed the previous release whenever an older, already-tagged commit was redeployed).


def state_file(e: Env) -> Path:
    return e.tmp / ".hermes-mobile-deploy-state"  # default: next to HM_LIVE_DIR


def test_rollback_after_redeploying_an_older_tagged_commit_returns_to_the_one_moved_off(e):
    c1 = init(e)                                  # A, tagged deploy-...1800
    c2 = e.commit("c2")
    ok(e.run(c2, now="20261128-1810"))            # B
    out = ok(e.run(c1, now="20261128-1820"))      # back to A: reuses its old tag
    assert "reusing tag deploy-20261128-1800" in out and e.live_head() == c1
    out = ok(e.run("--rollback"))
    assert e.live_head() == c2, out               # back to B, the release just moved off
    assert "-> deploy-20261128-1810" in out
    assert len(e.tags()) == 2                     # no new tag


def test_rollback_steps_back_through_the_recorded_history_then_refuses(e):
    c1 = init(e)
    c2 = e.commit("c2")
    ok(e.run(c2, now="20261128-1810"))
    c3 = e.commit("c3")
    ok(e.run(c3, now="20261128-1820"))
    ok(e.run("--rollback"))
    assert e.live_head() == c2
    ok(e.run("--rollback"))
    assert e.live_head() == c1
    r = e.run("--rollback")
    assert r.returncode == 2 and "no previous release recorded" in r.stderr
    assert e.live_head() == c1


def test_state_file_records_previous_and_status_shows_it(e):
    c1 = init(e)
    assert state_file(e).exists()
    c2 = e.commit("c2")
    ok(e.run(c2, now="20261128-1810"))
    text = state_file(e).read_text()
    assert f"current {c2} deploy-20261128-1810" in text
    assert f"previous {c1} deploy-20261128-1800" in text
    out = ok(e.run("--status"))
    assert "previous deploy-20261128-1800" in out and "--rollback returns here" in out
    # a redeploy of the same commit records nothing new
    ok(e.run(c2, now="20261128-1830"))
    assert state_file(e).read_text() == text


def test_rollback_refuses_when_the_record_does_not_match_the_live_checkout(e):
    c1 = init(e)
    c2 = e.commit("c2")
    ok(e.run(c2, now="20261128-1810"))
    e.git("checkout", "-q", "--detach", c1, cwd=e.live)  # moved by hand, outside deploy.sh
    r = e.run("--rollback")
    assert r.returncode == 2 and "deploy state" in r.stderr
    assert e.live_head() == c1


def test_dry_run_rollback_leaves_the_state_file_alone(e):
    init(e)
    c2 = e.commit("c2")
    ok(e.run(c2, now="20261128-1810"))
    before = state_file(e).read_text()
    ok(e.run("--dry-run", "--rollback"))
    ok(e.run("--dry-run", e.git("rev-parse", "HEAD~1"), now="20261128-1820"))
    assert state_file(e).read_text() == before and e.live_head() == c2


def test_failed_deploy_does_not_touch_the_state_file(e):
    init(e)
    before = state_file(e).read_text()
    c2 = e.commit("c2")
    (e.state / "pytest_fail").touch()
    assert e.run(c2, now="20261128-1810").returncode == 1
    (e.state / "pytest_fail").unlink()
    (e.state / "sync_fail_live_once").touch()
    assert e.run(c2, now="20261128-1810").returncode == 1
    assert state_file(e).read_text() == before


def test_no_state_file_falls_back_to_tag_order(e):
    """A live checkout cut over before P2-2 has no record yet: the old rule still works once."""
    c1 = init(e)
    c2 = e.commit("c2")
    ok(e.run(c2, now="20261128-1810"))
    state_file(e).unlink()
    out = ok(e.run("--rollback"))
    assert e.live_head() == c1 and "no deploy state" in out
    assert state_file(e).exists()  # recorded from now on


def test_state_path_override(e, tmp_path):
    alt = tmp_path / "alt" / "state"
    c1 = init(e)
    c2 = e.commit("c2")
    ok(e.run(c2, now="20261128-1810", HM_DEPLOY_STATE=str(alt)))
    assert f"previous {c1}" in alt.read_text()
