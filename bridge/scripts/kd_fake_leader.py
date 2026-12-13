#!/usr/bin/env python3
"""FAKE kd-leader for the P1b end-to-end test (design v1 §7 P1 `kd-e2e`). No LLM, no real hc.

Invoked once per `KD-DISPATCH <task_id> <lease_id>` line (the fake hc calls it on `send`).
Talks to the bridge only through `hermes-mobile kd …` (KD_CLI), exactly like the real
leader will, and runs "lanes" through `$KD_HC run/kill` (the fake hc records them).

Normal run: show -> worktree kd/<task> -> one lane -> accept -> notes -> commit hello.txt ->
merge gate (lane ends at the gate, Q6). Re-dispatch with that merge gate approved: re-check
the branch head, merge --no-ff into the base branch, gate-executed, complete.

KD_FAKE_LEADER_MODE: normal | die (accept, then leader and lane vanish without a word) |
fail (lane "exits": release failed) | hold (accept, note, lane keeps working) |
ignore (never accepts) | merge_then_die (after Approve: merge, gate-executed, then release
before complete; the next dispatch must complete with no lane and no second merge).
"""

from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys

CLI = shlex.split(os.environ.get("KD_CLI", "hermes-mobile"))
HC = os.environ.get("KD_HC", "hc")
MODE = os.environ.get("KD_FAKE_LEADER_MODE", "normal")
LOG = os.environ.get("KD_FAKE_LEADER_LOG")


def log(msg: str) -> None:
    if LOG:
        with open(LOG, "a", encoding="utf-8") as fh:
            fh.write(msg + "\n")


def kd(*args: str) -> dict:
    r = subprocess.run([*CLI, "kd", *args], capture_output=True, text=True, timeout=60)
    first = r.stdout.splitlines()[0] if r.stdout.strip() else "{}"
    out = json.loads(first)
    log(f"kd {args[0]} -> {out.get('status')}")
    return out


def git(repo: str, *args: str) -> str:
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, check=True).stdout.strip()


def branch_exists(repo: str, branch: str) -> bool:
    return subprocess.run(["git", "-C", repo, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"],
                          capture_output=True).returncode == 0


def main(line: str) -> int:
    parts = line.split()
    if len(parts) != 3 or parts[0] != "KD-DISPATCH":
        log("ignored a line that is not KD-DISPATCH")
        return 0  # rule 1: act only on KD-DISPATCH
    _, task, lease = parts
    show = kd("show", lease)
    # rule 1: the line is a hint, whoever sent it; the bridge's lease is the authority
    ls = show.get("lease") or {}
    if show.get("status") != 200 or ls.get("task_id") != task or ls.get("holder") != "kd-leader" \
            or ls.get("status") not in ("offered", "active"):
        log("ignored a KD-DISPATCH the bridge does not back")
        return 0
    if show.get("status") != 200 or not show.get("allowlist_ok") or show["allowlist_sha"] != show["lease"]["allowlist_sha"]:
        kd("release", lease, "--reason", "failed", "--detail", "allowlist_changed")
        return 0
    if MODE == "ignore":
        return 0
    repo = show["repo"]
    path, base, root = repo["path"], repo["base_branch"], repo["worktree_root"]
    branch = f"kd/{task}"
    wt = os.path.join(root, task)
    approved = [g for g in show["approved_gates"] if g["kind"] == "merge"]
    lane = "kd-" + lease[-6:]
    um = show.get("unfinished_merge")
    if not approved and um:
        # The merge ran but the lease ended before complete: no lane, no second merge.
        head = um["params"]["head_sha"]
        merged = subprocess.run(["git", "-C", path, "merge-base", "--is-ancestor", head, base]).returncode == 0
        if not branch_exists(path, branch) or git(path, "rev-parse", branch) != head or not merged:
            kd("release", lease, "--reason", "failed", "--detail", "not_merged")
            return 0
        kd("accept", lease, "--lane", lane, "--branch", branch, "--worktree", wt, "--base-ref", git(path, "rev-parse", base))
        kd("complete", lease, "--summary", f"Merged {branch} into {base}", "--branch", branch, "--commits", head)
        return 0
    if approved:
        # Resume after Approve: a fresh lane would verify; the leader merges at the approved sha only.
        g = approved[-1]
        subprocess.run([HC, "run", "--bg", "--name", lane, "--label", f"kd_task={task}", "--label", "kd_role=lane",
                        "true"], check=True)
        kd("accept", lease, "--lane", lane, "--branch", branch, "--worktree", wt, "--base-ref", git(path, "rev-parse", base))
        head = git(path, "rev-parse", branch)
        if head != g["params"]["head_sha"]:
            kd("release", lease, "--reason", "failed", "--detail", "branch_moved")
            return 0
        if git(path, "status", "--porcelain") or git(path, "rev-parse", "--abbrev-ref", "HEAD") != base:
            kd("release", lease, "--reason", "failed", "--detail", "checkout_not_clean")
            return 0
        git(path, "merge", "--no-ff", "-m", f"Merge {branch}", branch)
        if kd("gate-executed", lease, "--gate", g["id"], "--head-sha", head, "--result", "merged").get("status") != 200:
            kd("release", lease, "--reason", "failed", "--detail", "gate_executed_failed")  # as kd_lane.py does
            return 0
        if MODE == "merge_then_die":  # merged and reported, then the lease ends before complete
            kd("release", lease, "--reason", "failed", "--detail", "lane_exited")
            subprocess.run([HC, "kill", lane], check=False)
            return 0
        kd("note", lease, f"Merged {branch} into {base}")
        kd("complete", lease, "--summary", f"Merged {branch} into {base}", "--branch", branch, "--commits", head)
        subprocess.run([HC, "kill", lane], check=False)
        return 0
    if os.path.isdir(wt):
        pass  # a previous attempt's worktree: reuse it
    elif branch_exists(path, branch):
        git(path, "worktree", "add", wt, branch)
    else:
        git(path, "worktree", "add", wt, "-b", branch, base)
    base_ref = git(path, "rev-parse", base)
    subprocess.run([HC, "run", "--bg", "--name", lane, "--label", f"kd_task={task}", "--label", "kd_role=lane", "true"],
                   check=True)
    kd("accept", lease, "--lane", lane, "--branch", branch, "--worktree", wt, "--base-ref", base_ref)
    if MODE == "die":
        subprocess.run([HC, "kill", lane], check=False)
        subprocess.run([HC, "kill", os.environ.get("KD_LEADER", "kd-leader")], check=False)
        return 0
    if MODE == "hold":  # keeps working: the lane stays live until someone stops it
        kd("note", lease, f"Working in {lane}")
        return 0
    if MODE == "fail":
        subprocess.run([HC, "kill", lane], check=False)
        kd("release", lease, "--reason", "failed", "--detail", "lane_exited")
        return 0
    kd("note", lease, f"Starting in {lane}")
    with open(os.path.join(wt, "hello.txt"), "w", encoding="utf-8") as fh:
        fh.write(f"hello from {task}\n")
    git(wt, "add", "hello.txt")
    git(wt, "commit", "-m", f"{task}: hello")
    head = git(wt, "rev-parse", "HEAD")
    kd("note", lease, "Committed hello.txt; tests pass")
    params = json.dumps({"repo": repo["name"], "branch": branch, "into": base, "head_sha": head, "commits": 1})
    kd("gate", lease, "--kind", "merge", "--params", params, "--reason", "Done; one commit, tests pass")
    subprocess.run([HC, "kill", lane], check=False)  # Q6: the lane ends at the gate
    return 0


if __name__ == "__main__":
    sys.exit(main(" ".join(sys.argv[1:])))
