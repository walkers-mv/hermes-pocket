"""TEST-ONLY stand-in for `hc` (the picker and the fake leader call it). State lives in
$KD_FAKE_HC_STATE. `send --if idle kd-leader "KD-DISPATCH …"` runs $KD_FAKE_LEADER with
the line, synchronously, so a test tick is deterministic. Spawns nothing else.

Supported: get <t> --json | ls [--label K=V]... --json | send [--if S] <t> <text> |
run --bg --name N [--label K=V]... <cmd...> (records a live terminal; runs nothing) | kill <t>.
"""
import json
import os
import shlex
import subprocess
import sys

STATE = os.environ["KD_FAKE_HC_STATE"]


def load():
    try:
        with open(STATE) as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {"terminals": {}, "sent": []}


def save(st):
    with open(STATE, "w") as fh:
        json.dump(st, fh)


def main(argv):
    st = load()
    cmd, rest = argv[0], argv[1:]
    rest = [a for a in rest if a != "--json"]
    if cmd == "get":
        t = st["terminals"].get(rest[0])
        if t is None:
            print(json.dumps({"error": {"kind": "not_found"}}))
            return 3
        print(json.dumps({"name": rest[0], "state": t["state"], "status": {"state": t["status"]}, "turn": t["turn"],
                          "labels": t["labels"]}))
        return 0
    if cmd == "ls":
        want = [rest[i + 1] for i, a in enumerate(rest) if a == "--label"]
        out = []
        for name, t in st["terminals"].items():
            if all(t["labels"].get(w.split("=", 1)[0]) == w.split("=", 1)[1] for w in want):
                out.append({"address": name, "state": t["state"], "status": t["status"], "turn": t["turn"]})
        print(json.dumps({"terminals": out}))
        return 0
    if cmd == "send":
        cond = None
        if rest[0] == "--if":
            cond, rest = rest[1], rest[2:]
        name, text = rest[0], rest[1]
        t = st["terminals"].get(name)
        if t is None or t["state"] != "live" or (cond and t["status"] != cond) or t["status"] == "blocked":
            return 1
        st["sent"].append({"to": name, "text": text})
        save(st)
        leader = os.environ.get("KD_FAKE_LEADER")
        if leader and name == os.environ.get("KD_LEADER", "kd-leader"):
            r = subprocess.run([*shlex.split(leader), text])
            return 0 if r.returncode == 0 else 1
        return 0
    if cmd == "run":
        labels, name, i = {}, None, 0
        while i < len(rest):
            a = rest[i]
            if a == "--bg":
                i += 1
            elif a in ("--name", "--label"):
                if a == "--name":
                    name = rest[i + 1]
                else:
                    k, v = rest[i + 1].split("=", 1)
                    labels[k] = v
                i += 2
            else:
                break
        st["terminals"][name] = {"state": "live", "status": "working", "turn": 1, "labels": labels}
        save(st)
        return 0
    if cmd == "kill":
        t = st["terminals"].get(rest[0])
        if t:
            t["state"] = "finished"
        save(st)
        return 0
    return 2


sys.exit(main(sys.argv[1:]))
