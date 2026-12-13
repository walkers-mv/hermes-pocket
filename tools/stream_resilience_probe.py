#!/usr/bin/env python3
"""End-to-end stream resilience probe for the LIVE hermes-mobile bridge.

Independent verification harness: it only talks to the running bridge over HTTP,
reads the bridge's journal, and shells out to the bridge CLI to pair its own
throwaway device (for an EXISTING bridge user, --user), which it unpairs again with
DELETE /devices/me (CLI revoke as the fallback). It never imports bridge code.

Checks
  1. KEEPALIVE      tool-heavy turn on POST /sessions/{id}/messages; records the
                    inter-arrival gap of every SSE byte chunk. FAIL if any silent
                    gap exceeds --max-gap (default 20 s).
  2. RESUME         aborts a second turn mid-stream, reconnects with
                    `Last-Event-ID: <last seq>`, and checks the union of seqs is
                    strictly increasing, duplicate-free and contiguous across the
                    resume boundary, ending in `done`.
  3. CLASSIFICATION `stream end ... status=` journal line for each run.
  4. DETACH         aborts a turn hard, waits --detach-wait s (default 20) without
                    reconnecting ("phone in pocket"), then replays
                    GET /sessions/{id}/runs/{run_id}/events?after=<last>. PASS only if
                    the run was NOT cancelled by the disconnect (journal status is not
                    client_disconnected/cancelled/error), the replay holds every seq
                    after <last> contiguously, and `done` arrives before EOF.
  5. CANCEL         control: POST /sessions/{id}/cancel mid-turn must still kill the
                    run (stream ends with bridge.cancelled and no `done`, journal
                    status=cancelled, and a later replay never shows the run finish).

Run:  uv run --with httpx python tools/stream_resilience_probe.py
Exit: 0 all PASS, 1 any FAIL, 2 setup error (pairing, bridge unreachable, ...).

Privacy: the device token is held in memory only and never printed or written.
The report records event names, seqs and timings only: no message text, no tool
names or arguments.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Optional

import httpx

REPO = Path(__file__).resolve().parent.parent
BRIDGE_DIR = REPO / "bridge"
DEFAULT_REPORT = REPO / "tools" / "stream_resilience_report.md"
UNIT = "hermes-mobile-bridge"
# --log-file: read the bridge's log lines from a file instead of the unit's journal
# (for a scratch instance that isn't the systemd unit).
LOG_FILE: Optional[Path] = None

# Two ~25 s sleeps: each sits under Hermes's own 30 s keepalive
# (CHAT_COMPLETIONS_SSE_KEEPALIVE_SECONDS) and over the 20 s budget, so only a
# bridge-side keepalive can keep the phone's socket from going silent.
KEEPALIVE_PROMPT = (
    "This is an automated connectivity test. Use your terminal tool to run these two "
    "shell commands one after the other, waiting for each to finish before starting the "
    "next: `sleep 25 && echo one` and then `sleep 25 && echo two`. Do not run them in the "
    "background and do not combine them. After both have finished, reply with exactly: DONE"
)
# Long enough to abort mid-turn and still have events left to resume.
RESUME_PROMPT = (
    "This is an automated connectivity test. Use your terminal tool to run "
    "`sleep 15 && echo ready` (foreground, wait for it). Then write the numbers 1 to 60, "
    "one per line, each followed by a short word. Nothing else."
)
TERMINAL_EVENTS = {"done"}
CHECKS = ["keepalive", "resume", "detach", "cancel"]


# ---------------------------------------------------------------- SSE capture

@dataclass
class Event:
    t: float                     # seconds since request start
    name: str                    # "event:" (or "comment" for ':' lines)
    sse_id: Optional[int]        # "id:" line
    seq: Optional[int]           # data.seq
    run_id: Optional[str]
    ts: Optional[float] = None   # data.ts (Hermes wall clock, epoch seconds)


@dataclass
class Capture:
    status: Optional[int] = None
    headers: dict = field(default_factory=dict)
    t_headers: Optional[float] = None
    chunk_times: list[float] = field(default_factory=list)
    events: list[Event] = field(default_factory=list)
    keepalives: int = 0
    total_bytes: int = 0
    ended_by: str = ""           # eof | aborted | timeout | error:<kind>
    elapsed: float = 0.0
    error_body: Optional[str] = None

    @property
    def run_id(self) -> Optional[str]:
        return next((e.run_id for e in self.events if e.run_id), None)

    @property
    def seqs(self) -> list[int]:
        # The bridge stamps `id: <seq>` on every relayed Hermes event; synthetic
        # bridge events (card, artifact.created, bridge.cancelled) carry no id.
        return [e.sse_id for e in self.events if e.sse_id is not None]

    def gaps(self) -> list[tuple[float, float, float]]:
        """(gap_s, from_t, to_t), measured from response headers to each chunk."""
        marks = ([self.t_headers] if self.t_headers is not None else []) + self.chunk_times
        out = [(b - a, a, b) for a, b in zip(marks, marks[1:])]
        return sorted(out, reverse=True)

    def names(self) -> list[str]:
        return [e.name for e in self.events]


def _parse_block(block: str, t: float, cap: Capture) -> None:
    name, sse_id, data_lines, comment = "message", None, [], False
    for line in block.split("\n"):
        if line.startswith(":"):
            comment = True
        elif line.startswith("event:"):
            name = line[6:].strip()
        elif line.startswith("id:"):
            try:
                sse_id = int(line[3:].strip())
            except ValueError:
                pass
        elif line.startswith("data:"):
            v = line[5:]
            data_lines.append(v[1:] if v.startswith(" ") else v)
    if comment and not data_lines:
        cap.keepalives += 1
        cap.events.append(Event(t, "comment", None, None, None))
        return
    seq = run_id = ts = None
    try:
        payload = json.loads("\n".join(data_lines)) if data_lines else {}
        if isinstance(payload, dict):
            seq = payload.get("seq") if isinstance(payload.get("seq"), int) else None
            run_id = payload.get("run_id") if isinstance(payload.get("run_id"), str) else None
            ts = payload.get("ts") if isinstance(payload.get("ts"), (int, float)) else None
    except ValueError:
        pass
    cap.events.append(Event(t, name, sse_id, seq, run_id, ts))   # payload itself discarded


def stream(client: httpx.Client, method: str, url: str, *, headers: dict, json_body=None,
           abort_when=None, max_s: float = 300.0) -> Capture:
    """Read an SSE response chunk by chunk, timestamping every byte arrival.

    abort_when(cap) -> bool: checked after every parsed event; True closes the
    socket mid-stream (what a phone losing Wi-Fi looks like to the bridge).
    """
    cap = Capture()
    t0 = time.monotonic()
    buf = ""
    req = client.build_request(method, url, headers=headers, json=json_body)
    try:
        resp = client.send(req, stream=True)
    except httpx.HTTPError as exc:
        cap.ended_by = f"error:{type(exc).__name__}"
        return cap
    try:
        cap.status = resp.status_code
        cap.t_headers = time.monotonic() - t0
        cap.headers = {k.lower(): v for k, v in resp.headers.items()
                       if k.lower() in ("content-type", "x-bridge-run-row")}
        if resp.status_code != 200 or not resp.headers.get("content-type", "").startswith("text/event-stream"):
            body = resp.read().decode(errors="replace")
            try:  # keep only the error code/message, never echo anything else
                j = json.loads(body)
                err = j.get("error") if isinstance(j.get("error"), dict) else {}
                cap.error_body = (f"{err.get('code')}: {err.get('message')}" if err
                                  else f"detail: {j.get('detail')}")
            except (ValueError, AttributeError):
                cap.error_body = f"<{len(body)} bytes non-JSON>"
            cap.ended_by = "http_error"
            return cap
        for chunk in resp.iter_raw():
            t = time.monotonic() - t0
            cap.chunk_times.append(t)
            cap.total_bytes += len(chunk)
            buf += chunk.decode("utf-8", errors="replace").replace("\r\n", "\n")
            while "\n\n" in buf:
                block, buf = buf.split("\n\n", 1)
                if block.strip():
                    _parse_block(block, t, cap)
                    if abort_when is not None and abort_when(cap):
                        cap.ended_by = "aborted"
                        return cap
            if t > max_s:
                cap.ended_by = "timeout"
                return cap
        cap.ended_by = "eof"
    except httpx.ReadTimeout:
        cap.ended_by = "error:ReadTimeout"
    except httpx.HTTPError as exc:
        cap.ended_by = f"error:{type(exc).__name__}"
    finally:
        cap.elapsed = time.monotonic() - t0
        resp.close()   # on an unfinished body this drops the TCP connection
    return cap


# ---------------------------------------------------------------- auth / setup

def run_cli(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["uv", "run", "hermes-mobile", *args], cwd=BRIDGE_DIR,
                          capture_output=True, text=True, timeout=120)


def pair(client: httpx.Client, base: str, user: str, device_name: str) -> tuple[str, int]:
    cp = run_cli("pair", "--user", user)
    m = re.search(r"\):\s*([A-Za-z0-9-]{6,})\s*$", cp.stdout, re.M)
    if cp.returncode != 0 or not m:
        raise SystemExit(f"setup: `hermes-mobile pair` failed (rc={cp.returncode}): {cp.stderr.strip()[:200]}")
    r = client.post(f"{base}/pair", json={"code": m.group(1), "device_name": device_name})
    if r.status_code != 200:
        raise SystemExit(f"setup: POST /pair -> {r.status_code}")
    body = r.json()
    return body["token"], int(body["device_id"])   # token stays in memory only


def journal_stream_end(run_id: Optional[str], since: str, wait_s: float = 15.0,
                       marker: str = "stream end") -> Optional[dict]:
    """Find the bridge's `<marker>` line for run_id; returns its key=value fields."""
    if not run_id:
        return None
    deadline = time.monotonic() + wait_s
    while True:
        if LOG_FILE is not None:
            text = LOG_FILE.read_text(errors="replace") if LOG_FILE.exists() else ""
        else:
            text = subprocess.run(["journalctl", "--user", "-u", UNIT, "--since", since,
                                   "--no-pager", "-o", "cat"], capture_output=True, text=True).stdout
        for line in text.splitlines():
            if marker in line and f"run={run_id}" in line:
                fields = dict(re.findall(r"(\w+)=(\S+)", line.split(marker, 1)[1]))
                fields["_line"] = line.strip()
                return fields
        if time.monotonic() > deadline:
            return None
        time.sleep(1.0)


# ---------------------------------------------------------------- checks

@dataclass
class Result:
    name: str
    ok: bool
    summary: str
    detail: list[str] = field(default_factory=list)
    expected_fail: bool = False


def fmt_timeline(cap: Capture, limit: int = 200) -> list[str]:
    rows, last = [], None
    for e in cap.events:
        key = (e.name,)
        if e.name == "assistant.delta" and last == key:
            rows[-1][1] += 1
            rows[-1][3] = e.t
            rows[-1][4] = e.sse_id
            continue
        rows.append([e.name, 1, e.t, e.t, e.sse_id, e.sse_id])
        last = key
    out = ["| t (s) | event | count | id (seq) |", "| ---: | --- | ---: | --- |"]
    for name, n, t_a, t_b, id_b, id_a in rows[:limit]:
        t = f"{t_a:.2f}" if n == 1 else f"{t_a:.2f}–{t_b:.2f}"
        ids = "" if id_a is None else (str(id_a) if n == 1 else f"{id_a}–{id_b}")
        out.append(f"| {t} | {'`: keepalive`' if name == 'comment' else name} | {n} | {ids} |")
    return out


def check_keepalive(cap: Capture, max_gap: float, keepalive_deployed: bool) -> Result:
    gaps = cap.gaps()
    longest = gaps[0] if gaps else (cap.elapsed, 0.0, cap.elapsed)
    hermes_events = sum(1 for e in cap.events if e.name != "comment")
    tools = sum(1 for e in cap.events if e.name == "tool.started")
    finished = "done" in cap.names()
    ok = cap.status == 200 and finished and longest[0] <= max_gap
    why = []
    if cap.status != 200:
        why.append(f"HTTP {cap.status} ({cap.error_body})")
    if not finished:
        why.append(f"no `done` event (ended_by={cap.ended_by})")
    if longest[0] > max_gap:
        why.append(f"silent gap {longest[0]:.2f}s > {max_gap:.0f}s budget")
    if tools == 0:
        why.append("WARNING: turn ran no tools, so it did not exercise a silent tool phase")
    summary = (f"longest silent gap {longest[0]:.2f}s (t={longest[1]:.2f}→{longest[2]:.2f}s), "
               f"{cap.keepalives} keepalive comment(s), turn {cap.elapsed:.2f}s, "
               f"{tools} tool call(s), {hermes_events} events")
    detail = [
        f"- HTTP status: {cap.status}; ended_by: {cap.ended_by}; X-Bridge-Run-Row: {cap.headers.get('x-bridge-run-row')}",
        f"- run_id: `{cap.run_id}`",
        f"- turn duration: {cap.elapsed:.2f}s; time to headers: {cap.t_headers or 0:.2f}s; "
        f"byte chunks: {len(cap.chunk_times)}; bytes: {cap.total_bytes}",
        f"- `: keepalive` comments: {cap.keepalives} at t = "
        + (", ".join(f"{e.t:.2f}s" for e in cap.events if e.name == "comment") or "—"),
        f"- tool.started events: {tools}",
        "- 5 longest inter-arrival gaps (s): "
        + ", ".join(f"{g:.2f} (t={a:.2f}→{b:.2f})" for g, a, b in gaps[:5]),
        f"- gaps > {max_gap:.0f}s: {sum(1 for g, _, _ in gaps if g > max_gap)}; "
        f"gaps > 10s: {sum(1 for g, _, _ in gaps if g > 10)}",
    ] + [f"- {w}" for w in why]
    only_gap = cap.status == 200 and finished and longest[0] > max_gap
    return Result("KEEPALIVE", ok, summary, detail, expected_fail=only_gap and not keepalive_deployed)


def check_resume(first: Capture, second: Optional[Capture], last_id: Optional[int],
                 resume_url: Optional[str], tried: list[str]) -> Result:
    detail = [
        f"- leg 1: status {first.status}, run_id `{first.run_id}`, aborted after id {last_id} "
        f"at t={first.elapsed:.2f}s, ids {first.seqs[:1]}…{first.seqs[-1:]} ({len(first.seqs)} ids)",
        "- reconnect attempts: " + ("; ".join(tried) or "—"),
    ]
    if second is None or second.status != 200:
        return Result("RESUME", False, "no resume stream: " + (tried[-1] if tried else "nothing tried"), detail)
    a, b = first.seqs, second.seqs
    allseq = a + b
    dups = sorted({s for s in allseq if allseq.count(s) > 1})
    non_inc = [(x, y) for x, y in zip(allseq, allseq[1:]) if y <= x]
    boundary_ok = bool(b) and last_id is not None and b[0] == last_id + 1
    intra_gaps = [(x, y) for x, y in zip(allseq, allseq[1:]) if y > x + 1]
    run_ids = {c.run_id for c in (first, second) if c.run_id}
    finished = "done" in second.names()
    ok = not dups and not non_inc and boundary_ok and not intra_gaps and finished and len(run_ids) == 1
    detail += [
        f"- leg 2: `{resume_url}` → status {second.status}, ended_by {second.ended_by}, "
        f"run_id `{second.run_id}`, ids {b[:1]}…{b[-1:]} ({len(b)} ids), done={finished}",
        f"- boundary: last before abort = {last_id}, first after resume = {b[0] if b else None} "
        f"→ {'contiguous' if boundary_ok else 'NOT contiguous'}",
        f"- duplicates: {dups[:20] or 'none'}",
        f"- non-increasing pairs: {non_inc[:10] or 'none'}",
        f"- gaps (missing seqs): {intra_gaps[:10] or 'none'}",
        f"- distinct run_ids across legs: {len(run_ids)}",
    ]
    summary = ("resumed cleanly" if ok else "resume broken") + \
        f": {len(allseq)} ids, {len(dups)} duplicate(s), {len(intra_gaps)} gap(s), boundary {'ok' if boundary_ok else 'bad'}"
    return Result("RESUME", ok, summary, detail)


def check_classification(rows: list[tuple[str, Optional[str], str, Optional[dict]]]) -> Result:
    detail, ok = [], True
    for label, run_id, expected, fields in rows:
        if fields is None:
            ok = False
            detail.append(f"- {label}: run `{run_id}` → **no `stream end` line found** (expected status={expected})")
            continue
        got = fields.get("status")
        good = got in expected.split("|")
        ok &= good
        detail.append(f"- {label}: run `{run_id}` → status=**{got}** (expected {expected}) "
                      f"events={fields.get('events')} last_seq={fields.get('last_seq')} "
                      f"first_delta_ms={fields.get('first_delta_ms')} total_ms={fields.get('total_ms')}")
        detail.append(f"  - journal: `{fields['_line'].split(' INFO ', 1)[-1]}`")
    summary = ", ".join(f"{lbl}={(f or {}).get('status', 'MISSING')}" for lbl, _, _, f in rows)
    return Result("CLASSIFICATION", ok, summary, detail)


# Statuses that mean the bridge killed (or lost) the run rather than letting it finish.
KILLED_STATUSES = {"client_disconnected", "cancelled", "error", "upstream_error", "fell_behind"}


def _journal_line(fields: Optional[dict]) -> str:
    return f"`{fields['_line'].split(' INFO ', 1)[-1]}`" if fields else "—"


def check_detach(first: Capture, replay: Optional[Capture], last_id: Optional[int], t_abort: float,
                 wait_s: float, stream_end: Optional[dict], resume_end: Optional[dict],
                 replay_url: str) -> Result:
    jstatus = (stream_end or {}).get("status")
    detail = [
        f"- leg 1 (POST, aborted hard): status {first.status}, run_id `{first.run_id}`, "
        f"last id before abort {last_id} at t={first.elapsed:.2f}s; names {first.names()}",
        f"- waited {wait_s:.0f}s without reconnecting",
        f"- journal stream end: status=**{jstatus}** "
        f"events={(stream_end or {}).get('events')} last_seq={(stream_end or {}).get('last_seq')} "
        f"total_ms={(stream_end or {}).get('total_ms')}",
        f"  - {_journal_line(stream_end)}",
        f"- journal resume end: {_journal_line(resume_end)}",
    ]
    if first.ended_by != "aborted" or last_id is None:
        detail.append(f"- turn ended ({first.ended_by}) before the abort point; nothing to detach")
        return Result("DETACH", False, f"could not abort mid-turn ({first.ended_by})", detail)
    if replay is None or replay.status != 200:
        st = None if replay is None else replay.status
        detail.append(f"- replay `{replay_url}` → {st} {replay and replay.error_body}")
        return Result("DETACH", False, f"replay request failed: HTTP {st}", detail)

    b = replay.seqs
    done = next((e for e in replay.events if e.name == "done"), None)
    terminal_seq = done.sse_id if done else None
    expected_through = terminal_seq if terminal_seq is not None else (b[-1] if b else last_id)
    want = set(range(last_id + 1, expected_through + 1))
    missing = sorted(want - set(b))
    dups = sorted({x for x in b if b.count(x) > 1})
    contiguous = bool(b) and b == list(range(last_id + 1, last_id + 1 + len(b)))
    done_before_eof = done is not None and replay.ended_by == "eof"
    not_killed = jstatus is not None and jstatus not in KILLED_STATUSES
    abort_to_terminal = (done.ts - t_abort) if done and done.ts else None
    replay_nonkeep = [e for e in replay.events if e.name != "comment"]
    ok = not_killed and contiguous and not missing and not dups and done_before_eof

    detail += [
        f"- replay `{replay_url}` → 200, ended_by {replay.ended_by}, {replay.elapsed:.2f}s, "
        f"run_id `{replay.run_id}`",
        f"- events replayed: {len(replay_nonkeep)} ({len(b)} with ids; ids {b[:1]}…{b[-1:]}); "
        f"`: keepalive` during replay: {replay.keepalives}",
        f"- terminal `done`: {'seq ' + str(terminal_seq) if done else 'NOT received'}; before EOF: {done_before_eof}",
        f"- abort → terminal (done.ts − abort wall clock): "
        + (f"{abort_to_terminal:.2f}s" if abort_to_terminal is not None else "n/a (no done)"),
        f"- missing seqs after {last_id}: {missing[:20] or 'none'}; duplicates: {dups[:20] or 'none'}; "
        f"contiguous from {last_id + 1}: {contiguous}",
    ]
    if jstatus == "client_disconnected" and done is None:
        diag = "run was cancelled by the disconnect (pre-detach behaviour): nothing after the abort was ever produced"
    elif not not_killed:
        diag = f"journal status {jstatus!r} means the run did not finish on its own"
    elif not ok:
        diag = "run survived the disconnect, but the replay is incomplete"
    else:
        diag = "run survived the disconnect and replayed completely"
    detail.append(f"- diagnosis: {diag}")
    summary = (f"{diag}; journal status={jstatus}, replayed {len(b)} ids, missing {len(missing)}, "
               f"dups {len(dups)}, done={'yes' if done else 'no'}, abort→terminal "
               + (f"{abort_to_terminal:.2f}s" if abort_to_terminal is not None else "n/a"))
    return Result("DETACH", ok, summary, detail)


def check_cancel(cap: Capture, cancel_resp: Optional[tuple[int, dict]], t_cancel: Optional[float],
                 stream_end: Optional[dict], post: Optional[Capture], post_wait: float) -> Result:
    names = cap.names()
    jstatus = (stream_end or {}).get("status")
    got_cancelled = "bridge.cancelled" in names
    got_done = "done" in names
    cancel_ok = cancel_resp is not None and cancel_resp[0] == 200 and cancel_resp[1].get("cancelled") is True
    t_end = cap.elapsed - t_cancel if t_cancel is not None else None
    # A replay after the cancel must never show the run going on to finish.
    post_finished = post is not None and post.status == 200 and \
        any(e.name in ("run.completed", "done", "assistant.completed") for e in post.events)
    ok = cancel_ok and got_cancelled and not got_done and jstatus == "cancelled" and not post_finished
    detail = [
        f"- stream: status {cap.status}, run_id `{cap.run_id}`, ended_by {cap.ended_by}, "
        f"ids {cap.seqs[:1]}…{cap.seqs[-1:]}",
        f"- POST /cancel at t={t_cancel if t_cancel is None else round(t_cancel, 2)}s → "
        + (f"HTTP {cancel_resp[0]} cancelled={cancel_resp[1].get('cancelled')}" if cancel_resp else "not sent"),
        f"- cancel → stream EOF: " + (f"{t_end:.2f}s" if t_end is not None else "n/a"),
        f"- `bridge.cancelled` received: {got_cancelled}; `done` received: {got_done}",
        f"- journal stream end: status=**{jstatus}** events={(stream_end or {}).get('events')} "
        f"last_seq={(stream_end or {}).get('last_seq')}",
        f"  - {_journal_line(stream_end)}",
        f"- replay after {post_wait:.0f}s: " + ("not attempted" if post is None else
            f"HTTP {post.status} {post.error_body or ''} events={len([e for e in post.events if e.name != 'comment'])} "
            f"names={[e.name for e in post.events if e.name != 'comment'][:12]} → run finished anyway: {post_finished}"),
    ]
    summary = (f"cancel HTTP {cancel_resp[0] if cancel_resp else None}, bridge.cancelled={got_cancelled}, "
               f"done={got_done}, journal status={jstatus}, run finished after cancel={post_finished}")
    return Result("CANCEL", ok, summary, detail)


# ---------------------------------------------------------------- main

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--base", default="http://100.x.y.z:8643",
                    help="the bridge's main listener; REPLACE 100.x.y.z with its `tailscale ip -4`")
    ap.add_argument("--log-file", type=Path, default=None,
                    help="bridge log file to classify runs from, instead of the unit's journal")
    ap.add_argument("--user", default="alice",
                    help="an existing bridge user (pair refuses to create a new non-admin user)")
    ap.add_argument("--device-name", default="e2e-probe")
    ap.add_argument("--max-gap", type=float, default=20.0, help="silent-gap budget in seconds")
    ap.add_argument("--abort-after-ids", type=int, default=6,
                    help="abort the resume turn once this many seq'd events have arrived")
    ap.add_argument("--resume-path", action="append", default=None,
                    help="resume URL template(s) tried in order; {sid} {run_id} {last} expand. "
                         "Default: the C-1 route from docs/FEATURES.md")
    ap.add_argument("--resume-via-post", action="store_true",
                    help="also try re-POSTing the same message with Last-Event-ID. On a bridge that "
                         "ignores the header this STARTS A NEW TURN (it shows up as duplicate seqs)")
    ap.add_argument("--keepalive-deployed", action="store_true",
                    help="label a keepalive FAIL as a real regression rather than the expected baseline")
    ap.add_argument("--keep-sessions", action="store_true", help="don't delete the probe sessions")
    ap.add_argument("--report", type=Path, default=DEFAULT_REPORT)
    ap.add_argument("--label", default="", help="free text for the report header (e.g. 'baseline')")
    ap.add_argument("--skip", action="append", default=[], choices=CHECKS)
    ap.add_argument("--only", action="append", default=[], choices=CHECKS,
                    help="run only these checks (repeatable); classification always runs")
    ap.add_argument("--detach-wait", type=float, default=20.0,
                    help="seconds to stay disconnected before replaying (DETACH)")
    ap.add_argument("--detach-abort-after-ids", type=int, default=3,
                    help="abort the DETACH turn once this many seq'd events arrived (3 = mid-tool)")
    args = ap.parse_args()
    global LOG_FILE
    LOG_FILE = args.log_file
    if args.only:
        args.skip = [c for c in CHECKS if c not in args.only]
    resume_paths = args.resume_path or [
        "/sessions/{sid}/runs/{run_id}/events?after={last}",
    ]

    since = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    started = datetime.now().astimezone().isoformat(timespec="seconds")
    timeout = httpx.Timeout(connect=10.0, read=180.0, write=30.0, pool=10.0)
    client = httpx.Client(timeout=timeout)
    base = args.base.rstrip("/")
    notes: list[str] = []

    try:
        h = client.get(f"{base}/health")
    except httpx.HTTPError as exc:
        print(f"setup: bridge unreachable at {base}: {type(exc).__name__}", file=sys.stderr)
        return 2
    print(f"bridge /health without auth -> {h.status_code} (expect 401)")

    token, device_id = pair(client, base, args.user, args.device_name)
    auth = {"Authorization": f"Bearer {token}"}
    print(f"paired probe device id={device_id} (token held in memory only)")
    sessions: list[str] = []
    results: list[Result] = []
    caps: dict[str, Capture] = {}
    journal_rows: list = []

    def new_session(title: str) -> str:
        # Hermes titles are unique per profile: stamp them.
        r = client.post(f"{base}/sessions", headers=auth,
                        json={"title": f"{title} {datetime.now():%Y%m%d-%H%M%S}"})
        if r.status_code not in (200, 201):
            raise SystemExit(f"setup: POST /sessions -> {r.status_code} {r.text[:200]}")
        body = r.json()
        sess = body.get("session") if isinstance(body.get("session"), dict) else body
        sid = sess.get("id") or sess.get("session_id")
        if not sid:
            raise SystemExit(f"setup: POST /sessions gave no session id (keys: {sorted(body)})")
        sessions.append(sid)
        return sid

    try:
        health = client.get(f"{base}/health", headers=auth).json()
        notes.append(f"bridge /health: status={health.get('status')} api_version={health.get('api_version')} "
                     f"upstream={health.get('upstream')}")

        # 1. KEEPALIVE -------------------------------------------------------
        if "keepalive" not in args.skip:
            sid = new_session("e2e-probe keepalive")
            print(f"[keepalive] session {sid}: tool-heavy turn (~60s)...", flush=True)
            cap = stream(client, "POST", f"{base}/sessions/{sid}/messages", headers=auth,
                         json_body={"message": KEEPALIVE_PROMPT})
            caps["keepalive"] = cap
            results.append(check_keepalive(cap, args.max_gap, args.keepalive_deployed))
            print(f"[keepalive] {results[-1].summary}")
            journal_rows.append(("keepalive turn", cap.run_id, "completed"))

        # 2. RESUME ----------------------------------------------------------
        if "resume" not in args.skip:
            sid = new_session("e2e-probe resume")
            print(f"[resume] session {sid}: abort after {args.abort_after_ids} ids...", flush=True)
            first = stream(client, "POST", f"{base}/sessions/{sid}/messages", headers=auth,
                           json_body={"message": RESUME_PROMPT},
                           abort_when=lambda c: len(c.seqs) >= args.abort_after_ids)
            caps["resume_leg1"] = first
            last_id = first.seqs[-1] if first.seqs else None
            journal_rows.append(("aborted resume leg 1", first.run_id, "client_disconnected"))
            second, used, tried = None, None, []
            if first.ended_by != "aborted":
                tried.append(f"turn ended ({first.ended_by}) before the abort point; nothing to resume")
            else:
                time.sleep(1.0)  # let the bridge notice the disconnect
                hdr = {**auth, "Last-Event-ID": str(last_id), "Accept": "text/event-stream"}
                for tpl in resume_paths:
                    url = base + tpl.format(sid=sid, run_id=first.run_id, last=last_id)
                    c = stream(client, "GET", url, headers=hdr)
                    tried.append(f"GET {tpl} → {c.status} {c.error_body or c.ended_by}")
                    if c.status == 200:
                        second, used = c, tpl
                        break
                if second is None and args.resume_via_post:
                    c = stream(client, "POST", f"{base}/sessions/{sid}/messages", headers=hdr,
                               json_body={"message": RESUME_PROMPT})
                    tried.append(f"POST /sessions/{{sid}}/messages + Last-Event-ID → {c.status} "
                                 f"{c.error_body or c.ended_by}")
                    if c.status == 200:
                        second, used = c, "POST /sessions/{sid}/messages (Last-Event-ID)"
                        journal_rows.append(("resume via re-POST", c.run_id, "completed"))
            if second is not None:
                caps["resume_leg2"] = second
            results.append(check_resume(first, second, last_id, used, tried))
            print(f"[resume] {results[-1].summary}")

        # 4. DETACH ----------------------------------------------------------
        if "detach" not in args.skip:
            sid = new_session("e2e-probe detach")
            print(f"[detach] session {sid}: abort after {args.detach_abort_after_ids} ids, "
                  f"then {args.detach_wait:.0f}s offline...", flush=True)
            first = stream(client, "POST", f"{base}/sessions/{sid}/messages", headers=auth,
                           json_body={"message": RESUME_PROMPT},
                           abort_when=lambda c: len(c.seqs) >= args.detach_abort_after_ids)
            t_abort = time.time()
            caps["detach_leg1"] = first
            last_id = first.seqs[-1] if first.seqs else None
            replay = None
            tpl = "/sessions/{sid}/runs/{run_id}/events?after={last}"
            if first.ended_by == "aborted" and last_id is not None:
                time.sleep(args.detach_wait)   # no reconnect: the phone is in a pocket
                replay = stream(client, "GET", base + tpl.format(sid=sid, run_id=first.run_id, last=last_id),
                                headers={**auth, "Accept": "text/event-stream"})
                caps["detach_replay"] = replay
            # A detached run may only log `stream end` once it finishes: wait for it.
            s_end = journal_stream_end(first.run_id, since, wait_s=120.0)
            r_end = journal_stream_end(first.run_id, since, wait_s=5.0, marker="resume end")
            results.append(check_detach(first, replay, last_id, t_abort, args.detach_wait,
                                        s_end, r_end, tpl))
            print(f"[detach] {results[-1].summary}")

        # 5. CANCEL (control) ------------------------------------------------
        if "cancel" not in args.skip:
            sid = new_session("e2e-probe cancel")
            print(f"[cancel] session {sid}: POST /cancel mid-turn...", flush=True)
            cstate: dict = {}
            t_start = time.monotonic()

            def fire_cancel(c: Capture) -> bool:
                if "resp" not in cstate and len(c.seqs) >= args.detach_abort_after_ids:
                    cstate["t"] = time.monotonic() - t_start
                    r = client.post(f"{base}/sessions/{sid}/cancel", headers=auth)
                    try:
                        body = r.json()
                    except ValueError:
                        body = {}
                    cstate["resp"] = (r.status_code, body if isinstance(body, dict) else {})
                return False   # keep reading: the bridge must end the stream itself

            cap = stream(client, "POST", f"{base}/sessions/{sid}/messages", headers=auth,
                         json_body={"message": RESUME_PROMPT}, abort_when=fire_cancel, max_s=120.0)
            caps["cancel"] = cap
            post = None
            if cap.run_id and cap.seqs:
                time.sleep(args.detach_wait)   # long enough for a runaway run to show itself
                post = stream(client, "GET", f"{base}/sessions/{sid}/runs/{cap.run_id}/events?after={cap.seqs[-1]}",
                              headers={**auth, "Accept": "text/event-stream"}, max_s=60.0)
                caps["cancel_replay"] = post
            s_end = journal_stream_end(cap.run_id, since, wait_s=30.0)
            results.append(check_cancel(cap, cstate.get("resp"), cstate.get("t"), s_end, post,
                                        args.detach_wait))
            print(f"[cancel] {results[-1].summary}")

        # 3. CLASSIFICATION --------------------------------------------------
        if journal_rows:   # nothing to grade when only detach/cancel ran (they grade their own)
            rows = [(lbl, rid, exp, journal_stream_end(rid, since)) for lbl, rid, exp in journal_rows]
            results.append(check_classification(rows))
            print(f"[classification] {results[-1].summary}")
    finally:
        if not args.keep_sessions:
            for sid in sessions:
                try:
                    r = client.delete(f"{base}/sessions/{sid}", headers=auth)
                    notes.append(f"deleted probe session {sid}: HTTP {r.status_code}")
                except httpx.HTTPError as exc:
                    notes.append(f"delete {sid} failed: {type(exc).__name__}")
        # Unpair itself over HTTP (DELETE /devices/me); the CLI revoke is the fallback for an
        # older bridge without that route, or an unreachable one.
        try:
            r = client.delete(f"{base}/devices/me", headers=auth)
            revoked = r.status_code == 200
        except httpx.HTTPError:
            revoked = False
        if revoked:
            notes.append(f"revoked probe device {device_id}: DELETE /devices/me")
        else:
            cp = run_cli("devices", "revoke", str(device_id))
            notes.append(f"revoked probe device {device_id}: rc={cp.returncode}")
        del token, auth
        client.close()

    failed = [r for r in results if not r.ok]
    write_report(args, started, results, caps, notes, resume_paths)
    for r in results:
        tag = "PASS" if r.ok else ("FAIL (expected baseline)" if r.expected_fail else "FAIL")
        print(f"{tag:<26} {r.name}: {r.summary}")
    print(f"report: {args.report}")
    return 1 if failed else 0


def write_report(args, started, results, caps, notes, resume_paths) -> None:
    git = subprocess.run(["git", "-C", str(REPO), "rev-parse", "--short", "HEAD"],
                         capture_output=True, text=True).stdout.strip()
    pid = subprocess.run(["systemctl", "--user", "show", UNIT, "-p", "MainPID,ActiveEnterTimestamp"],
                         capture_output=True, text=True).stdout.split()
    L = [f"# Stream resilience probe — {args.label or 'run'}", "",
         f"- started: {started}", f"- bridge: {args.base} (unit `{UNIT}`: {' '.join(pid)})",
         f"- repo HEAD: {git}", f"- silent-gap budget: {args.max_gap:.0f}s",
         f"- keepalive fix deployed: {'yes' if args.keepalive_deployed else 'no (baseline)'}",
         f"- resume routes tried: {', '.join(f'`{p}`' for p in resume_paths)}"
         + (" + re-POST" if args.resume_via_post else ""), "",
         "| check | result | summary |", "| --- | --- | --- |"]
    for r in results:
        tag = "PASS" if r.ok else ("FAIL (expected)" if r.expected_fail else "**FAIL**")
        L.append(f"| {r.name} | {tag} | {r.summary} |")
    for r in results:
        L += ["", f"## {r.name}", ""] + r.detail
    for key, cap in caps.items():
        L += ["", f"### Timeline: {key}", ""] + fmt_timeline(cap)
    L += ["", "## Notes", ""] + [f"- {n}" for n in notes] + [""]
    args.report.write_text("\n".join(L))


if __name__ == "__main__":
    sys.exit(main())
