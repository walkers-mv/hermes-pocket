"""HARDEN A3a: patches/hermes-update.sh against a fake `hermes`, `uv`, interpreter,
patch scripts and `systemctl` in tmp_path. Nothing real is updated, installed or
restarted (PATH holds only the fakes plus the system dirs for coreutils)."""

from __future__ import annotations

import os
import stat
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "patches" / "hermes-update.sh"
NAMES = ["apply-hermes-cancel-on-disconnect.sh", "apply-hermes-session-rewind-compress.sh",
         "apply-hermes-run-toolsets.sh", "apply-hermes-approval-rules.sh",
         "apply-hermes-steer.sh", "apply-hermes-profile-confirm.sh", "apply-hermes-approval-binding.sh"]


def exe(path: Path, body: str) -> None:
    path.write_text("#!/usr/bin/env bash\nset -u\nS=\"$FAKE_STATE\"\n" + body)
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


@pytest.fixture
def env(tmp_path):
    st, bin_, pd = tmp_path / "state", tmp_path / "bin", tmp_path / "patches"
    for d in (st, bin_, pd):
        d.mkdir()
    (st / "version").write_text("0.19.0")
    (st / "method").write_text("pip")
    (st / "calls").write_text("")
    exe(bin_ / "hermes", r'''
echo "hermes $*" >> "$S/calls"
if [ "${1:-}" = "--version" ]; then
  [ -e "$S/no_version" ] && exit 1
  echo "Hermes Agent v$(cat "$S/version") (2026.7.20)"; echo "Install method: $(cat "$S/method")"; exit 0
fi
if [ "${1:-}" = "update" ]; then
  [ -e "$S/update_fail" ] && exit 7
  if [ -e "$S/next_version" ]; then cp "$S/next_version" "$S/version"; rm -f "$S"/applied_*; fi
  exit 0
fi
exit 9
''')
    exe(bin_ / "uv", r'''
echo "uv $*" >> "$S/calls"
[ -e "$S/uv_fail" ] && exit 5
# uv tool install hermes-agent==X --force --python P
v="${3#hermes-agent==}"; echo "$v" > "$S/version"; rm -f "$S"/applied_*
''')
    exe(bin_ / "python", 'echo 3.13\n')
    exe(bin_ / "systemctl", 'echo "systemctl $*" >> "$S/calls"\n')
    for n in NAMES:
        exe(pd / n, rf'''
n={n}
echo "patch $n ${{1:-apply}}" >> "$S/calls"
ok=1; [ "$(cat "$S/version")" = "0.19.0" ] || ok=0
if [ "${{1:-}}" = "--check" ]; then
  [ -e "$S/check_fail_$n" ] && exit 1
  [ -e "$S/applied_$n" ] && exit 0
  [ $ok = 1 ] && exit 3 || exit 1
fi
[ -e "$S/apply_fail_$n" ] && exit 1
[ $ok = 1 ] || exit 1
touch "$S/applied_$n"
''')
    e = {"PATH": f"{bin_}:/usr/bin:/bin", "HOME": str(tmp_path), "FAKE_STATE": str(st),
         "HERMES_PY": str(bin_ / "python"), "HERMES_PATCHES_DIR": str(pd)}
    return {"state": st, "env": e}


def run(env, *args):
    return subprocess.run(["bash", str(SCRIPT), *args], env=env["env"], capture_output=True, text=True,
                          timeout=60)


def calls(env) -> list[str]:
    return (env["state"] / "calls").read_text().splitlines()


def no_restart(env):
    assert not any(c.startswith("systemctl") for c in calls(env))


def test_success_updates_applies_in_order_and_checks(env):
    (env["state"] / "next_version").write_text("0.19.0")  # an update that keeps 0.19.0 (pinned)
    r = run(env, "--yes")
    assert r.returncode == 0, r.stdout + r.stderr
    c = calls(env)
    assert "hermes update --yes" in c
    applies = [x.split()[1] for x in c if x.startswith("patch") and x.endswith("apply")]
    checks = [x.split()[1] for x in c if x.endswith("--check")]
    assert applies == NAMES and checks == NAMES
    assert c.index("hermes update --yes") < c.index(f"patch {NAMES[0]} apply")
    assert not any(x.startswith("uv") for x in c)
    assert "systemctl --user restart hermes-gateway" in r.stdout
    no_restart(env)


def test_new_version_patches_refuse_so_it_rolls_back(env):
    (env["state"] / "next_version").write_text("0.20.0")
    r = run(env)
    assert r.returncode == 1, r.stdout + r.stderr
    assert "uv tool install hermes-agent==0.19.0 --force --python 3.13" in calls(env)
    assert (env["state"] / "version").read_text().strip() == "0.19.0"
    assert all((env["state"] / f"applied_{n}").exists() for n in NAMES)  # re-applied
    assert "UPDATE FAILED" in r.stderr and "apply-hermes-cancel-on-disconnect.sh exited 1" in r.stderr
    assert "Rolled back to 0.19.0" in r.stderr
    no_restart(env)


def test_update_command_failure_rolls_back(env):
    (env["state"] / "update_fail").write_text("")
    r = run(env)
    assert r.returncode == 1 and "hermes update exited 7" in r.stderr
    assert any(x.startswith("uv tool install hermes-agent==0.19.0") for x in calls(env))
    no_restart(env)


def test_a_failing_check_rolls_back(env):
    (env["state"] / f"check_fail_{NAMES[3]}").write_text("")
    r = run(env)
    # the check keeps failing after the rollback too: that is a failed rollback
    assert r.returncode == 3 and "ROLLBACK FAILED" in r.stderr and "Do NOT restart" in r.stderr
    assert f"{NAMES[3]} --check exited 1" in r.stderr
    no_restart(env)


def test_a_check_failing_only_before_rollback_exits_1(env, tmp_path):
    # S4 fails to apply once on the new code, fine after the reinstall.
    st = env["state"]
    (st / "next_version").write_text("0.19.0")
    (st / f"apply_fail_{NAMES[2]}").write_text("")
    uv = Path(env["env"]["PATH"].split(":")[0]) / "uv"
    uv.write_text(uv.read_text().replace('rm -f "$S"/applied_*',
                                                 'rm -f "$S"/applied_* "$S"/apply_fail_*'))
    r = run(env)
    assert r.returncode == 1, r.stdout + r.stderr
    assert f"{NAMES[2]} exited 1" in r.stderr and all((st / f"applied_{n}").exists() for n in NAMES)


def test_reinstall_failure_is_exit_3(env):
    (env["state"] / "next_version").write_text("0.20.0")
    (env["state"] / "uv_fail").write_text("")
    r = run(env)
    assert r.returncode == 3 and "reinstall exited 5" in r.stderr and "Do NOT restart" in r.stderr
    no_restart(env)


def test_dry_run_changes_nothing(env):
    (env["state"] / "next_version").write_text("0.20.0")
    r = run(env, "--dry-run", "--yes")
    assert r.returncode == 0, r.stderr
    assert "DRY RUN" in r.stdout and "hermes update --yes" in r.stdout
    assert "uv tool install hermes-agent==0.19.0 --force --python 3.13" in r.stdout
    assert all(x == "hermes --version" for x in calls(env))  # only read the version
    assert (env["state"] / "version").read_text().strip() == "0.19.0"


def test_refuses_a_git_install_which_restarts_gateways_itself(env):
    (env["state"] / "method").write_text("git")
    r = run(env)
    assert r.returncode == 2 and "restarts the gateway" in r.stderr
    assert not any(x.startswith(("hermes update", "uv", "patch")) for x in calls(env))


def test_refuses_without_a_version_or_with_check_passthrough(env):
    assert run(env, "--check").returncode == 2
    (env["state"] / "no_version").write_text("")
    r = run(env)
    assert r.returncode == 2 and "could not read the current version" in r.stderr
    assert not any(x.startswith(("hermes update", "uv")) for x in calls(env))
