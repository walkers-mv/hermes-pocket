"""The leader's permission rules (deploy/kd/leader-settings.json), at the pattern level.

`matches` models Claude Code's Bash(...) rule matching as documented in the installed CLI's
help ("Bash(git *)"; `*` is a wildcard, a rule matches the whole command): deny wins, then
allow, and under dontAsk anything else is refused. It is a model, not Claude Code itself;
it errs strict (a `*` here may span spaces, as it can in Claude Code)."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

LEADER = Path(__file__).resolve().parents[1] / "deploy" / "kd" / "leader-settings.json"
S = "/home/u/hermes-mobile-kd1/bridge/scripts"


def rules():
    d = json.loads(LEADER.read_text().replace("@@SCRIPTS@@", S))
    return d["permissions"]


def _bash(rule):
    m = re.fullmatch(r"Bash\((.*)\)", rule)
    return m.group(1) if m else None


def matches(pattern: str, cmd: str) -> bool:
    rx = "".join(".*" if c == "*" else re.escape(c) for c in pattern)
    return re.fullmatch(rx, cmd, flags=re.S) is not None


def decide(cmd: str) -> str:
    p = rules()
    if any(_bash(r) is not None and matches(_bash(r), cmd) for r in p["deny"]):
        return "deny"
    if any(_bash(r) is not None and matches(_bash(r), cmd) for r in p["allow"]):
        return "allow"
    return "refused"  # dontAsk


def test_dont_ask_and_scripts_slot():
    d = json.loads(LEADER.read_text())
    assert d["permissions"]["defaultMode"] == "dontAsk"
    assert "@@SCRIPTS@@" in LEADER.read_text()  # absolute path filled at install (runbook step 4)


@pytest.mark.parametrize("cmd", [
    # t4 gap 1: a lane with ANY settings file
    f"hc run --bg --name kd-abcdef --parent kd-leader --label kd_role=lane --label kd_task=t_1 --cwd /w/t_1 "
    f"claude --settings /home/u/kd-leader/leader-settings.json --permission-mode dontAsk go",
    "hc run --bg --name kd-abcdef --parent kd-leader --label kd_role=lane --label kd_task=t_1 --cwd /w/t_1 "
    "claude --setting-sources= --settings /w/.briefs/t_1.settings.json --permission-mode dontAsk go",
    "hc run --bg --name kd-x claude --settings /nonexistent.json",
    "hc run bash",
    # t4 gap 2: a merge anywhere
    "git -C /home/u/hermes-mobile merge --no-ff kd/t_1",
    "git -C /home/u/kd-scratch merge --ff-only kd/t_1",
    "git merge kd/t_1",
    "git -C /home/u/hermes-mobile worktree add /tmp/x -b evil main",
    "git -C /home/u/hermes-mobile commit -am x",
    "git -C /r push origin main",
    "git push",
    "hc send t4 hello",
    "hc send kd-leader KD-DISPATCH t_1 l_abc",
    "claude --settings /x.json",
    "python3 -c 'import os'",
    "systemctl --user restart hermes-mobile-bridge",
    "curl http://127.0.0.1:8644/internal/kanban/dispatch/state",
    # part B fix 4: an unsandboxed git with free options writes or reads anything
    "git -C /r diff --output=/home/u/.bashrc main",
    "git -C /r log --output=/home/u/.profile -p",
    "git -C /r show --output /tmp/x HEAD",
    "git -C /r -c core.pager='sh -c evil' log -p",
    "git -C /r -c diff.external=/tmp/evil diff --ext-diff",
    "git -C /r --exec-path=/tmp/evil log",
    "git -C /r diff --no-index /home/u/.hermes/.env /dev/null",
    "git -C /r diff --textconv main",
    "git -C /r log --oneline main..kd/t_1",
    "git -C /w/t_1 status --porcelain",
    "git -C /r rev-parse kd/t_1",
    "git status",
    "env git -C /r log",
    "bash -c 'git -C /r log --output=/tmp/x'",
    # part B fix 1: lanes don't commit and neither does the leader, except through kd_lane.py
    "git -C /w/t_1 add -A",
    "git -C /w/t_1 commit -m x",
])
def test_not_allowed(cmd):
    assert decide(cmd) != "allow", cmd


@pytest.mark.parametrize("cmd", [
    f"python3 /tmp/evil/kd_lane.py spawn --lease l_abc",
    f"python3 {S}/../../evil/kd_lane.py merge --lease l_abc".replace(S + "/../..", "/elsewhere"),
    f"python3 {S}/kd_lane_settings.py --template /x --repo /r --worktree-root /w --task t_1",
    f"python3 {S}/kd_gate_check.py snapshot --repo /r --task t_1 --out /x",
])
def test_scripts_only_from_the_pinned_folder_and_verbs(cmd):
    assert decide(cmd) != "allow", cmd


@pytest.mark.parametrize("cmd", [
    f"python3 {S}/kd_lane.py spawn --lease l_0123456789ab",
    f"python3 {S}/kd_lane.py spawn --lease l_0123456789ab --watch /home/u/kd-scratch-outside",
    f"python3 {S}/kd_lane.py merge --lease l_0123456789ab",
    f"python3 {S}/kd_lane.py commit --lease l_0123456789ab --message 'Add CONTRIBUTING.md'",
    f"python3 {S}/kd_lane.py inspect --lease l_0123456789ab",
    f"python3 {S}/kd_lane.py inspect --lease l_0123456789ab --diff",
    f"python3 {S}/kd_gate_check.py compare --snapshot /w/.briefs/t_1.gate.json",
    "hermes-mobile kd show l_0123456789ab",
    "hermes-mobile kd release l_0123456789ab --reason gate_violation --detail refs",
    "hc read kd-89abcd", "hc wait kd-89abcd", "hc kill kd-89abcd", "hc ls --json --label kd_role=lane",
])
def test_the_brief_s_commands_are_allowed(cmd):
    assert decide(cmd) == "allow", cmd


def test_no_rule_lets_the_leader_spawn_or_merge_directly():
    p = rules()
    for r in p["allow"]:
        b = _bash(r) or ""
        assert not b.startswith("hc run"), r
        assert " merge" not in b or "kd_lane.py merge" in b, r
        assert "worktree add" not in b, r


def test_the_leader_has_no_git_rule_at_all():
    """part B fix 4: no allow rule starts with git, and git itself is denied."""
    p = rules()
    assert not [r for r in p["allow"] if (_bash(r) or "").startswith("git")]
    assert "Bash(git)" in p["deny"] and "Bash(git *)" in p["deny"]


def test_every_brief_command_is_allowed():
    """Every `python3 @@SCRIPTS@@/...` and `hermes-mobile kd ...` the leader brief tells it to run
    is allowed, and the brief no longer tells it to run git."""
    brief = (Path(__file__).resolve().parents[2] / "docs" / "design" / "kd-leader-brief.md").read_text()
    cmds = re.findall(r"`(python3 @@SCRIPTS@@/[^`]+)`", brief)
    assert cmds
    for c in cmds:
        c = c.replace("@@SCRIPTS@@", S).replace("@@WATCH@@", "").replace(" L", " l_0123456789ab").strip()
        if "|" in c or "…" in c:
            continue  # a summary line (rule 6), not a command
        assert decide(c) == "allow", c
    assert not re.search(r"`git -C ", brief)
