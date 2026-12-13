"""TEST-ONLY wrapper, run with Hermes's interpreter (`python -I run_sidecar.py ...`).

1. Installs an audit hook BEFORE anything Hermes is imported. It records, to the file
   in KD_TEST_AUDIT_LOG, every open / mkdir / listdir / scandir / sqlite3.connect /
   rename / remove / rmtree / chmod whose path is under the REAL ~/.hermes
   (KD_TEST_REAL_HERMES), and EVERY process spawn (Popen / exec / posix_spawn / system /
   fork). tests assert that file stays empty: the proof that the redirection
   (HOME, HERMES_HOME, HERMES_KANBAN_HOME/DB/WORKSPACES_ROOT/ATTACHMENTS_ROOT) is total
   and that nothing here can start a Hermes worker.
2. KD_TEST_CLOCK_FILE: time.time() returns the number in that file (when non-empty), so
   tests control native timestamps (kanban_db uses int(time.time())).
3. KD_TEST_FAKE_VERSION / KD_TEST_DROP_FUNC: break the sidecar's version/schema gate.

Modes: no args = run native/kanban_sidecar.py as __main__;
       `tick '<json list of actions>'` = run native helpers on the temp board (the stand-in
       for the gateway: dispatch_once(..., max_spawn=0) only) and print JSON results.
"""

import json
import os
import sys

REAL = [p for p in {os.environ.get("KD_TEST_REAL_HERMES", "")} if p]
REAL += [os.path.realpath(p) for p in REAL]
_LOG = open(os.environ["KD_TEST_AUDIT_LOG"], "a", buffering=1, encoding="utf-8")
_busy = False
PATH_EVENTS = {"open", "os.mkdir", "os.listdir", "os.scandir", "sqlite3.connect", "sqlite3.connect/handle",
               "os.rename", "os.remove", "os.rmdir", "shutil.rmtree", "os.chmod", "os.symlink", "os.link",
               "os.truncate", "os.utime", "shutil.copyfile", "shutil.move"}
SPAWN_EVENTS = {"subprocess.Popen", "os.exec", "os.posix_spawn", "os.spawn", "os.system", "os.fork",
                "os.forkpty", "pty.spawn"}


def _hook(event, args):
    global _busy
    if _busy:
        return
    if event in SPAWN_EVENTS:
        _busy = True
        try:
            _LOG.write(json.dumps({"event": event}) + "\n")
        finally:
            _busy = False
        return
    if event not in PATH_EVENTS or not args:
        return
    a = args[0]
    if isinstance(a, int):
        return
    if isinstance(a, bytes):
        a = a.decode("utf-8", "replace")
    s = os.path.abspath(str(a)) if isinstance(a, (str, os.PathLike)) else str(a)
    if any(s == r or s.startswith(r + os.sep) for r in REAL):
        _busy = True
        try:
            _LOG.write(json.dumps({"event": event, "path": s}) + "\n")
        finally:
            _busy = False


sys.addaudithook(_hook)

import time  # noqa: E402

_clock = os.environ.get("KD_TEST_CLOCK_FILE")
if _clock:
    _real_time = time.time

    def _fake_time():
        try:
            with open(_clock, encoding="utf-8") as fh:
                v = fh.read().strip()
            return float(v) if v else _real_time()
        except OSError:
            return _real_time()

    time.time = _fake_time

if os.environ.get("KD_TEST_FAKE_VERSION"):
    import importlib.metadata as _md
    _orig_version = _md.version
    _md.version = lambda name: (os.environ["KD_TEST_FAKE_VERSION"] if name == "hermes-agent"
                                else _orig_version(name))

if os.environ.get("KD_TEST_DROP_FUNC"):
    from hermes_cli import kanban_db as _k
    delattr(_k, os.environ["KD_TEST_DROP_FUNC"])

if os.environ.get("KD_TEST_SHADOW_TASKS"):  # a "Hermes update" that dropped task columns
    from hermes_cli import kanban_db as _k2
    _orig_connect = _k2.connect

    def _shadow_connect(*a, **kw):
        c = _orig_connect(*a, **kw)
        c.execute("CREATE TEMP TABLE IF NOT EXISTS tasks (id TEXT, title TEXT)")  # temp shadows main
        return c

    _k2.connect = _shadow_connect

SIDECAR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "src", "hermes_mobile_bridge",
                       "native", "kanban_sidecar.py")


def tick(actions):
    from hermes_cli import kanban_db as k
    conn = k.connect()
    out = []
    for a in actions:
        op = a["op"]
        if op == "dispatch_once":
            r = k.dispatch_once(conn, max_spawn=0)  # NEVER anything else: max_spawn=0 spawns nothing
            out.append({"spawned": len(getattr(r, "spawned", []) or []),
                        "skipped_nonspawnable": list(getattr(r, "skipped_nonspawnable", []) or []),
                        "reclaimed": getattr(r, "reclaimed", None), "promoted": getattr(r, "promoted", None)})
        elif op == "recompute_ready":
            out.append(k.recompute_ready(conn))
        elif op == "claim":
            t = k.claim_task(conn, a["id"], ttl_seconds=a.get("ttl", 900), claimer=a.get("claimer", "kd:test"))
            out.append(t.status if t else None)
        elif op == "status":
            r = conn.execute("SELECT status, block_kind, block_recurrences, tenant, assignee, created_by "
                             "FROM tasks WHERE id = ?", (a["id"],)).fetchone()
            out.append(dict(r) if r else None)
        elif op == "paths":
            out.append({"db": str(k.kanban_db_path()), "home": str(k.kanban_home()),
                        "logs": str(k.worker_logs_dir()), "ws": str(k.workspaces_root()),
                        "att": str(k.attachments_root()), "boards": str(k.boards_root())})
        elif op == "create_raw":  # a task made by "Hermes" (not the app), e.g. a chat agent
            out.append(k.create_task(conn, title=a["title"], assignee=a.get("assignee"),
                                     created_by=a.get("created_by"), tenant=a.get("tenant"),
                                     triage=a.get("triage", False)))
        elif op == "raw_set":  # TEMP BOARD ONLY: put a task in a state the app can't (review, a dir workspace)
            cols = {k: v for k, v in a["set"].items() if k in ("status", "workspace_kind", "workspace_path")}
            with k.write_txn(conn):
                conn.execute(f"UPDATE tasks SET {', '.join(c + ' = ?' for c in cols)} WHERE id = ?",
                             (*cols.values(), a["id"]))
            out.append(True)
        elif op == "runs":
            out.append([dict(r) for r in conn.execute(
                "SELECT status, outcome, claim_lock FROM task_runs WHERE task_id = ? ORDER BY id", (a["id"],))])
        elif op == "touch":  # sanity check of the audit hook itself
            open(a["path"], "a").close()
            out.append(True)
        elif op == "unblock":
            out.append(k.unblock_task(conn, a["id"]))
        elif op == "heartbeat_note":
            out.append(k.heartbeat_worker(conn, a["id"], note=a["note"]))
        else:
            raise SystemExit(f"unknown tick op {op}")
    print(json.dumps(out))


if __name__ == "__main__":
    if len(sys.argv) > 2 and sys.argv[1] == "tick":
        tick(json.loads(sys.argv[2]))
    else:
        import runpy
        sys.argv = [SIDECAR]
        runpy.run_path(SIDECAR, run_name="__main__")
