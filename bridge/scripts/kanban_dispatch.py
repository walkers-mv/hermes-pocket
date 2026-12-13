#!/usr/bin/env python3
"""Kanban dispatch picker: ONE tick (docs/design/kanban-dispatcher.md v1 §2.2, v2 §2.4).

Run by a Hermes no-agent cron job (`kanban-dispatch`, every 2 min) with Hermes's own
python; stdlib only. No LLM: it decides only WHETHER to dispatch and hands ids (never task
text) to the hc leader. The bridge picks the task.

Silent unless the owner needs to know (stdout is delivered to him): an orphan lane, repeated
handoff failures, or the bridge unreachable 3 ticks running. Never prints a token.

Environment (all optional; tests inject them):
  KD_BRIDGE_URL         default http://127.0.0.1:8644 (the bridge's loopback listener)
  KD_PICKER_TOKEN_FILE  default ~/.config/hermes-mobile/kd-picker.token
  KD_HC                 default hc
  KD_LEADER             default kd-leader: the leader's hc terminal name only. The claim's
                        `holder` is always the protocol role "kd-leader" (HOLDER), whatever
                        the terminal is called (part B found a scratch leader's name sent as
                        holder -> 400, dropped silently).
  KD_STATE_FILE         default ~/.local/state/hermes-mobile/kd-picker.json
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
import uuid

URL = os.environ.get("KD_BRIDGE_URL", "http://127.0.0.1:8644").rstrip("/")
TOKEN_FILE = os.path.expanduser(os.environ.get("KD_PICKER_TOKEN_FILE", "~/.config/hermes-mobile/kd-picker.token"))
HC = os.environ.get("KD_HC", "hc")
LEADER = os.environ.get("KD_LEADER", "kd-leader")
STATE_FILE = os.path.expanduser(os.environ.get("KD_STATE_FILE", "~/.local/state/hermes-mobile/kd-picker.json"))
UNREACHABLE_REPORT = 3
HOLDER = "kd-leader"  # must equal hermes_mobile_bridge.kanban_dispatch.HOLDER (stdlib-only: no import)
QUIET_CLAIM_CODES = (201, 204, 409, 423)  # claimed / nothing to do / lease live / dispatch off


def load_state() -> dict:
    try:
        with open(STATE_FILE, encoding="utf-8") as fh:
            v = json.load(fh)
        return v if isinstance(v, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(st: dict) -> None:
    os.makedirs(os.path.dirname(STATE_FILE), mode=0o700, exist_ok=True)
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(st, fh)
    os.replace(tmp, STATE_FILE)


def token() -> str:
    with open(TOKEN_FILE, encoding="utf-8") as fh:
        return fh.read().strip()


def call(method: str, path: str, body=None) -> tuple[int, dict]:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(URL + path, data=data, method=method,
                                 headers={"Authorization": "Bearer " + token(), "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw) if raw else {}
        except ValueError:
            return e.code, {}


def hc_json(*args: str):
    try:
        r = subprocess.run([HC, *args, "--json"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if r.returncode != 0:
        return None
    try:
        return json.loads(r.stdout)
    except ValueError:
        return None


def leader_raw() -> str | None:
    """hc's own status word for the leader (idle, done, working, blocked, ...), None if not live."""
    t = hc_json("get", LEADER)
    if not isinstance(t, dict) or t.get("state") != "live":
        return None
    return (t.get("status") or {}).get("state") if isinstance(t.get("status"), dict) else t.get("status")


def classify(raw: str | None) -> str:
    """idle | working | blocked | gone, from `hc get <leader> --json`'s status word."""
    if raw is None:
        return "gone"
    if raw in ("idle", "done"):
        return "idle"
    if raw == "working":
        return "working"
    return "blocked"


def leader_status() -> str:
    return classify(leader_raw())


def lanes(label: str) -> list:
    v = hc_json("ls", "--label", label)
    items = v.get("terminals", []) if isinstance(v, dict) else []
    return [x for x in items if isinstance(x, dict) and x.get("state") == "live"]


def lane_status(task_id: str) -> tuple[str, object]:
    ls = lanes(f"kd_task={task_id}")
    if not ls:
        return "gone", None
    s = ls[0].get("status")
    return ("working" if s == "working" else "idle"), ls[0].get("turn")


def tick() -> int:
    st = load_state()
    try:
        code, s = call("GET", "/internal/kanban/dispatch/state")
    except (OSError, urllib.error.URLError):
        st["unreachable"] = st.get("unreachable", 0) + 1
        if st["unreachable"] == UNREACHABLE_REPORT:
            print("Kanban dispatcher: the bridge has been unreachable for 3 ticks.")
        save_state(st)
        return 0
    st["unreachable"] = 0
    if code != 200:
        save_state(st)
        return 0
    raw = leader_raw()  # one `hc get` per tick, reused by every branch below
    lstat = classify(raw)
    try:
        # The app calls the leader offline when it hasn't been seen for 5 min, and an idle
        # leader never uses its token — so tell the bridge what `hc` says, every tick.
        # `alive: false` is not sent as "gone": a dead leader must age out, not be refreshed.
        call("POST", "/internal/kanban/leader/seen", {"alive": lstat != "gone"})
    except (OSError, urllib.error.URLError):
        pass  # liveness is a nicety: never lose the tick over it
    lease = s.get("active_lease")
    if lease:
        lane, turn = lane_status(lease["task_id"])
        st["seq"] = st.get("seq", 0) + 1
        save_state(st)
        call("POST", f"/internal/kanban/leases/{lease['id']}/alive",
             {"seq": st["seq"], "leader": lstat, "lane": lane, "lane_turn": turn})
        return 0  # D32: never claim beside a live lease; the leader acts on cancel, not us
    if not s.get("enabled"):
        save_state(st)
        return 0
    if lstat != "idle":
        save_state(st)
        return 0
    orphans = lanes("kd_role=lane")
    if orphans:  # D32, second check: a lane with no lease
        names = sorted(str(o.get("address")) for o in orphans)
        if st.get("orphans") != names:
            print(f"Kanban dispatcher: {len(names)} kd lane(s) alive with no lease: {', '.join(names)}. "
                  "Not dispatching.")
            st["orphans"] = names
        save_state(st)
        return 0
    st.pop("orphans", None)
    key = st.get("claim_key") or uuid.uuid4().hex  # reused if the last claim never answered
    st["claim_key"] = key
    save_state(st)
    code, r = call("POST", "/internal/kanban/dispatch/claim", {"holder": HOLDER, "idempotency_key": key})
    st.pop("claim_key", None)
    if code not in QUIET_CLAIM_CODES:  # a refused claim is a bug or misconfig: say so once per code
        err = (r.get("error") or {}).get("code") if isinstance(r, dict) else None
        if st.get("claim_error") != code:
            print(f"Kanban dispatcher: the bridge refused the claim (HTTP {code} {err or ''}).".replace(" )", ")"))
            st["claim_error"] = code
        save_state(st)
        return 0
    st.pop("claim_error", None)
    if code != 201:
        save_state(st)
        return 0
    lid, tid = r["lease"]["id"], r["task_id"]
    # `hc send --if` matches hc's status word exactly and only knows idle|working; Claude Code
    # reports "done" after a turn (part B: `--if idle` refused a done leader twice). So --if idle
    # only when hc says idle; a done leader gets a plain send. Never --force: a blocked leader
    # (a dialog) is never typed into.
    guard = ["--if", "idle"] if raw == "idle" else []
    sent = subprocess.run([HC, "send", *guard, LEADER, f"KD-DISPATCH {tid} {lid}"],
                          capture_output=True, text=True, timeout=120)
    if sent.returncode != 0:
        call("POST", f"/internal/kanban/leases/{lid}/release",
             {"client_id": f"{lid}-handoff", "reason": "handoff_failed"})
        st["handoff_failures"] = st.get("handoff_failures", 0) + 1
        if st["handoff_failures"] == 2:
            print("Kanban dispatcher: handing work to kd-leader failed twice in a row.")
    else:
        st["handoff_failures"] = 0
    save_state(st)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(tick())
    except Exception as exc:  # never a traceback with request data into the delivered output
        print(f"Kanban dispatcher: picker error ({type(exc).__name__}).")
        sys.exit(0)
