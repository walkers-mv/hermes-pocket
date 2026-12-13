"""RX verifier probe: reactions and reply-to-message (docs/plans/2026-12-07-reactions-and-reply.md).

Spins the bridge in-process (httpx.ASGITransport) against the recording fake Hermes
from tests/conftest.py and prints one measurement per line. No network, no live
Hermes, every write under a TemporaryDirectory.

    cd bridge && uv run python scripts/probe_reactions.py

Exit 0 only if every numbered check passes. Each check gets a fresh bridge.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import sys
import tempfile
import traceback
from dataclasses import dataclass, field
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "tests"))

import httpx  # noqa: E402

from conftest import RUNS_ID, UPSTREAM_KEY, FakeHermes, RecordingSender  # noqa: E402
from hermes_mobile_bridge.app import create_app  # noqa: E402
from hermes_mobile_bridge.config import Settings  # noqa: E402
from hermes_mobile_bridge.db import Store  # noqa: E402

SID = "s1"
SECRET_SNIPPET = "ZEBRA-QUOTE-SECRET-77 the deploy failed twice"
SECRET_USER = "OCELOT-USER-SECRET-19"
HISTORY = [
    {"id": 1180, "role": "assistant", "content": "Deploy finished. Want me to tag the release?"},
    {"id": 1190, "role": "user", "content": "what about staging"},
    {"id": 1202, "role": "assistant", "content": "Staging is still on 1.11.0. " + SECRET_SNIPPET},
    *({"id": 1000 + i, "role": "assistant", "content": f"bulk message {i}"} for i in range(1, 21)),
]


class Capture(logging.Handler):
    def __init__(self):
        super().__init__(logging.DEBUG)
        self.records: list[logging.LogRecord] = []

    def emit(self, record):
        self.records.append(record)

    def lines(self, since: int = 0, level: int = logging.DEBUG) -> list[str]:
        out = []
        for r in self.records[since:]:
            if r.levelno >= level:
                try:
                    out.append(f"{r.levelname} {r.name} {r.getMessage()}")
                except Exception:  # noqa: BLE001
                    out.append(f"{r.levelname} {r.name} {r.msg!r}")
        return out


@dataclass
class Env:
    app: object
    store: Store
    fake: FakeHermes
    client: httpx.AsyncClient
    token: str
    tmp: Path
    log: Capture

    @property
    def h(self) -> dict:
        return {"Authorization": f"Bearer {self.token}"}

    def turns(self) -> list[dict]:
        return [q for q in self.fake.requests if q["method"] == "POST"
                and (q["path"].endswith("/chat/stream") or q["path"].endswith("/v1/runs"))]

    def approvals(self) -> list[dict]:
        return [q for q in self.fake.requests if q["path"].endswith("/approval")]

    def system_of(self, turn: dict) -> str | None:
        j = turn["json"] or {}
        return j.get("system_message") if "system_message" in j else j.get("instructions")

    def text_of(self, turn: dict):
        j = turn["json"] or {}
        return j.get("message") if turn["path"].endswith("/chat/stream") else j.get("input")

    async def react(self, mid, reaction, sid=SID) -> httpx.Response:
        return await self.client.post(f"/sessions/{sid}/reactions", headers=self.h,
                                      json={"message_id": mid, "reaction": reaction})

    async def send(self, text, **extra) -> httpx.Response:
        return await self.client.post(f"/sessions/{SID}/messages", headers=self.h,
                                      json={"message": text, **extra})


@contextlib.asynccontextmanager
async def env(chat_path: str = "session"):
    with tempfile.TemporaryDirectory(prefix="probe-rx-") as d:
        tmp = Path(d)
        old = {k: os.environ.get(k) for k in ("HERMES_HOME", "XDG_DATA_HOME")}
        (tmp / "hermes-home").mkdir()
        os.environ["HERMES_HOME"] = str(tmp / "hermes-home")
        os.environ["XDG_DATA_HOME"] = str(tmp / "xdg-data")
        cap = Capture()
        root = logging.getLogger()
        root.addHandler(cap)
        prev_level = root.level
        root.setLevel(logging.DEBUG)
        settings = Settings(hermes_api_url="http://hermes.test", hermes_api_key=UPSTREAM_KEY,
                            db_path=str(tmp / "bridge.db"), multiplex_profiles=True, chat_path=chat_path)
        store = Store(settings.db_path)
        fake = FakeHermes()
        fake.history = json.loads(json.dumps(HISTORY))
        try:
            app = create_app(settings, store=store, upstream_transport=httpx.MockTransport(fake),
                             push_sender=RecordingSender())
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://bridge") as c:
                u = store.get_or_create_user("alice", None)
                code = store.create_pair_code(u["id"], 600)
                r = await c.post("/pair", json={"code": code, "device_name": "probe"})
                assert r.status_code == 200, r.text
                yield Env(app, store, fake, c, r.json()["token"], tmp, cap)
        finally:
            store.close()
            root.removeHandler(cap)
            root.setLevel(prev_level)
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v


def block(system: str | None, header: str) -> str | None:
    """The `[header]` block of a system_message, up to the next blank line + `[`."""
    if not system or header not in system:
        return None
    rest = system[system.index(header):]
    end = rest.find("\n\n[", 1)
    return rest if end < 0 else rest[:end]


def digest_ids(system: str | None) -> list[int]:
    b = block(system, "[Phone reactions]")
    if b is None:
        return []
    out = []
    for line in b.splitlines():
        if line.startswith("- ") and " on message " in line:
            tail = line.split(" on message ", 1)[1]
            num = "".join(ch for ch in tail if ch.isdigit() or ch == " ").split()
            if num:
                out.append(int(num[0]))
    return out


# --------------------------------------------------------------------------- checks
@dataclass
class Result:
    n: int
    name: str
    ok: bool = False
    nums: dict = field(default_factory=dict)
    note: str = ""
    verbatim: list = field(default_factory=list)


async def check_silent(r: Result):
    async with env() as e:
        s_up = await e.react(1180, "up")
        s_down = await e.react(1202, "down")
        s_up2 = await e.react(1180, "up")  # same again -> cleared
        g = await e.client.get(f"/sessions/{SID}/reactions", headers=e.h)
        r.nums = {"status_up": s_up.status_code, "status_down": s_down.status_code,
                  "state_up": _j(s_up).get("state"), "state_down": _j(s_down).get("state"),
                  "state_up_again": _j(s_up2).get("state"),
                  "get_reactions": _j(g).get("reactions") if g.status_code == 200 else g.status_code,
                  "upstream_run_requests": len(e.turns()),
                  "upstream_approval_requests": len(e.approvals())}
        r.ok = (s_up.status_code == 200 and s_down.status_code == 200 and len(e.turns()) == 0
                and len(e.approvals()) == 0 and r.nums["state_up"] == "set"
                and r.nums["state_up_again"] == "cleared")


async def check_yes(r: Result):
    async with env() as e:
        # The app's yes path: send fixed text bound to the message (spec: App, yes/no/too_long).
        s_react = await e.react(1180, "yes")  # recording the chip, if the app does, must not start a run
        runs_after_react = len(e.turns())
        s_send = await e.send("Yes", reply_to={"message_id": 1180, "snippet": "Deploy finished. Want me to tag"})
        turns = e.turns()
        r.nums = {"status_reaction_yes": s_react.status_code, "runs_after_reaction": runs_after_react,
                  "status_send": s_send.status_code, "upstream_run_requests": len(turns),
                  "message_text": e.text_of(turns[0]) if turns else None}
        r.ok = (s_react.status_code == 200 and runs_after_react == 0 and s_send.status_code == 200
                and len(turns) == 1
                and e.text_of(turns[0]) == "Yes")


async def check_system_message(r: Result):
    async with env() as e:
        t1_text = "ok  so  — what's next?\n\tthanks é"
        await e.react(1180, "up")
        await e.react(1202, "down")
        s1 = await e.send(t1_text)
        t2_text = "tag it " + SECRET_USER
        s2 = await e.send(t2_text, reply_to={"message_id": 1202, "snippet": "  Staging is\n still on 1.11.0. "
                                             + SECRET_SNIPPET + " \x07"})
        turns = e.turns()
        sys1 = e.system_of(turns[0]) if len(turns) > 0 else None
        sys2 = e.system_of(turns[1]) if len(turns) > 1 else None
        dig = block(sys1, "[Phone reactions]")
        rep = block(sys2, "[Reply context]")
        msg1 = e.text_of(turns[0]) if len(turns) > 0 else None
        msg2 = e.text_of(turns[1]) if len(turns) > 1 else None
        r.verbatim = [("turn1 system_message", sys1), ("turn2 system_message", sys2)]
        r.nums = {"status_t1": s1.status_code, "status_t2": s2.status_code, "run_requests": len(turns),
                  "t1_digest_present": dig is not None, "t1_digest_ids": digest_ids(sys1),
                  "t1_digest_says_not_approval": bool(dig and "NOT an approval" in dig),
                  "t2_reply_present": rep is not None,
                  "t2_reply_names_1202": bool(rep and "1202" in rep),
                  "t2_reply_has_snippet": bool(rep and SECRET_SNIPPET in rep),
                  "t2_reply_ctrl_char_stripped": bool(rep and "\x07" not in rep),
                  "t1_text_identical": msg1 == t1_text, "t2_text_identical": msg2 == t2_text,
                  "t2_digest_absent": block(sys2, "[Phone reactions]") is None}
        r.ok = (s1.status_code == 200 and s2.status_code == 200 and dig is not None
                and sorted(digest_ids(sys1)) == [1180, 1202] and r.nums["t1_digest_says_not_approval"]
                and rep is not None and r.nums["t2_reply_names_1202"] and r.nums["t2_reply_has_snippet"]
                and r.nums["t2_reply_ctrl_char_stripped"]
                and msg1 == t1_text and msg2 == t2_text)


async def check_digest_bound(r: Result):
    async with env() as e:
        statuses = []
        for i in range(1, 21):  # 1001 oldest ... 1020 newest
            statuses.append((await e.react(1000 + i, "up")).status_code)
            await asyncio.sleep(0.002)  # distinct created_at, without long sleeps
        s = await e.send("next")
        turns = e.turns()
        sysm = e.system_of(turns[0]) if turns else None
        ids = digest_ids(sysm)
        b = block(sysm, "[Phone reactions]") or ""
        r.nums = {"reaction_200s": statuses.count(200), "status_send": s.status_code,
                  "digest_entry_lines": len(ids), "digest_ids": ids,
                  "oldest_kept": min(ids) if ids else None, "newest_kept": max(ids) if ids else None,
                  "block_lines_total": len(b.splitlines())}
        r.ok = (statuses.count(200) == 20 and 0 < len(ids) <= 12
                and sorted(ids) == list(range(1020 - len(ids) + 1, 1021)))


async def check_approval_pending(r: Result):
    async with env(chat_path="runs") as e:
        from test_runs_path import approval_request
        e.fake.runs_hold, e.fake.approval_pending = True, True
        e.fake.run_q.put_nowait(approval_request())
        task = asyncio.create_task(e.send("run it"))
        await asyncio.wait_for(e.fake.streaming.wait(), 2)
        for _ in range(20):  # let the bridge read the approval.request event
            await asyncio.sleep(0.01)
        reacts = [(await e.react(1180, x)).status_code for x in ("up", "down", "yes", "no", "too_long")]
        pending_after = e.fake.approval_pending
        approvals = len(e.approvals())
        runs_mid = len(e.turns())
        e.fake.run_q.put_nowait({"event": "run.completed", "run_id": RUNS_ID, "output": "ok", "usage": {}})
        e.fake.run_q.put_nowait(None)
        resp = await asyncio.wait_for(task, 5)
        r.nums = {"reaction_statuses": reacts, "approval_still_pending": pending_after,
                  "upstream_approval_requests": approvals, "upstream_run_requests": runs_mid,
                  "turn_status": resp.status_code}
        r.ok = pending_after is True and approvals == 0 and runs_mid == 1 and reacts == [200] * 5


async def check_drop_table(r: Result):
    async with env() as e:
        s_pre = await e.react(1180, "up")
        existed = e.store.conn.execute(
            "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='reactions'").fetchone()[0]
        e.store.conn.execute("DROP TABLE IF EXISTS reactions")
        mark = len(e.log.records)
        s = await e.send("still works?", reply_to={"message_id": 1180, "snippet": "Deploy finished."})
        warn = [ln for ln in e.log.lines(mark, logging.WARNING) if "kind=" in ln]
        s_react = await e.react(1202, "up")
        turns = e.turns()
        r.nums = {"reaction_before_drop_status": s_pre.status_code, "reactions_table_existed": existed,
                  "turn_status": s.status_code, "upstream_run_requests": len(turns),
                  "warning_lines_with_kind": len(warn), "warnings": warn,
                  "reaction_post_after_drop_status": s_react.status_code}
        r.ok = existed == 1 and s.status_code == 200 and len(turns) == 1 and len(warn) == 1


async def check_reported_once(r: Result):
    async with env() as e:
        await e.react(1180, "up")
        a = await e.send("turn A")
        b = await e.send("turn B")
        t = e.turns()
        ids_a = digest_ids(e.system_of(t[0])) if len(t) > 0 else None
        ids_b = digest_ids(e.system_of(t[1])) if len(t) > 1 else None
        # failed acceptance: Hermes unreachable when the turn goes out
        await e.react(1202, "down")
        e.fake.down = True
        c = await e.send("turn C (fails)")
        e.fake.down = False
        d = await e.send("turn D")
        t = e.turns()
        ids_d = digest_ids(e.system_of(t[-1])) if len(t) > 2 else None
        r.nums = {"status_A_B_C_D": [a.status_code, b.status_code, c.status_code, d.status_code],
                  "digest_A": ids_a, "digest_B": ids_b, "digest_D_after_failed_C": ids_d,
                  "upstream_turn_requests": len(t)}
        r.ok = (ids_a == [1180] and ids_b == [] and c.status_code >= 400 and ids_d is not None
                and 1202 in ids_d and 1180 not in ids_d)
    # Same, on the runs path with Hermes refusing the turn (429) instead of unreachable.
    async with env(chat_path="runs") as e:
        await e.react(1202, "down")
        e.fake.runs_start_status = 429
        c = await e.send("refused")
        e.fake.runs_start_status = 202
        d = await e.send("accepted")
        t = e.turns()
        ids_c = digest_ids(e.system_of(t[0])) if t else None
        ids_d = digest_ids(e.system_of(t[-1])) if len(t) > 1 else None
        r.nums.update({"runs_status_refused_accepted": [c.status_code, d.status_code],
                       "runs_digest_refused": ids_c, "runs_digest_accepted": ids_d})
        r.ok = r.ok and ids_c == [1202] and ids_d == [1202]


async def check_capabilities(r: Result):
    async with env() as e:
        unknown = (_j(await e.client.get("/health", headers=e.h)).get("commands") or {})
        # Real Hermes 0.19 serves /v1/capabilities; RX needs no Hermes feature flag.
        e.fake.caps_features = {"session_resources": True}
        h = await e.client.get("/health", headers=e.h)
        cmds = (_j(h).get("commands") or {})

        def on(v):
            return v is True or (isinstance(v, dict) and v.get("available") is True)
        r.nums = {"health_status": h.status_code, "commands.reactions": cmds.get("reactions"),
                  "commands.reply": cmds.get("reply"),
                  "info_caps_unknown.reactions": unknown.get("reactions")}
        r.ok = h.status_code == 200 and on(cmds.get("reactions")) and on(cmds.get("reply"))


async def check_redaction(r: Result):
    async with env() as e:
        await e.react(1202, "up")
        await e.react(1180, "down")
        await e.send("hi " + SECRET_USER, reply_to={"message_id": 1202, "snippet": SECRET_SNIPPET})
        lines = e.log.lines()
        leaks = [ln for ln in lines if SECRET_SNIPPET in ln or SECRET_USER in ln or "ZEBRA" in ln]
        rx = [ln for ln in lines if any(k in ln for k in ("reaction session=", "reply session=", "digest session="))]
        r.nums = {"log_lines": len(lines), "leaking_lines": len(leaks), "rx_metadata_lines": rx}
        r.ok = not leaks and any("reaction session=" in ln for ln in rx) \
            and any("reply session=" in ln for ln in rx) and any("digest session=" in ln for ln in rx)


def _j(resp: httpx.Response) -> dict:
    try:
        v = resp.json()
        return v if isinstance(v, dict) else {}
    except ValueError:
        return {}


CHECKS = [
    (1, "silent: up/down make zero upstream run requests", check_silent),
    (2, "yes: exactly one run request, text exactly 'Yes'", check_yes),
    (3, "system_message: digest + reply blocks, user text byte-identical", check_system_message),
    (4, "digest bound: 20 queued -> <=12 lines, oldest dropped", check_digest_bound),
    (5, "approval pending: reactions leave it pending, 0 /approval", check_approval_pending),
    (6, "DROP TABLE reactions: turn starts, no 500, one kind= warning", check_drop_table),
    (7, "reported once: gone after success, kept after failed acceptance", check_reported_once),
    (8, "capability flags: commands.reactions and commands.reply", check_capabilities),
    (9, "log redaction: no snippet/user text, rx metadata lines present", check_redaction),
]


async def main() -> int:
    logging.getLogger("httpx").setLevel(logging.WARNING)
    results = []
    for n, name, fn in CHECKS:
        r = Result(n, name)
        try:
            await asyncio.wait_for(fn(r), 15)
        except Exception as exc:  # noqa: BLE001
            r.ok = False
            r.note = f"{type(exc).__name__}: {exc}".splitlines()[0][:200]
            if os.environ.get("PROBE_TRACE"):
                traceback.print_exc()
        results.append(r)
        print(f"{n}. [{'PASS' if r.ok else 'FAIL'}] {name}")
        for k, v in r.nums.items():
            print(f"     {k} = {json.dumps(v, ensure_ascii=False)}")
        if r.note:
            print(f"     error = {r.note}")
        for label, text in r.verbatim:
            print(f"     --- {label} (verbatim) ---")
            for ln in (text if text is not None else "<none>").splitlines() or [""]:
                print(f"     | {ln}")
    passed = sum(r.ok for r in results)
    print(f"PASS {passed}/{len(results)}")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
