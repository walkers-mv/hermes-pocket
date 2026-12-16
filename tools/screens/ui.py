"""Tiny uiautomator helper for tools/screens/screens.sh. Talks only to $SERIAL via $ADB.

    ui.py wait  <regex> [timeout_s]     wait until a node's text/desc matches; print its centre
    ui.py tap   <regex> [timeout_s]     wait, then tap it
    ui.py fill  <n> <text>              tap the n-th (0-based) EditText and type text
    ui.py has   <regex>                 exit 0 if on screen now, 1 if not, 3 if unreadable
    ui.py dump                          print text/desc of every node (debugging)

Matches text, content-desc and hint (case-insensitive, full-match on the stripped string).
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

ADB = [os.environ["ADB"], "-s", os.environ["SERIAL"]]


def adb(*args: str, timeout: float = 30) -> str:
    return subprocess.run([*ADB, *args], capture_output=True, text=True, timeout=timeout).stdout


def nodes() -> list[dict]:
    for _ in range(5):
        out = adb("exec-out", "uiautomator dump /dev/tty", timeout=30)
        i = out.find("<?xml")
        j = out.rfind("</hierarchy>")
        if i >= 0 and j > i:
            root = ET.fromstring(out[i:j + len("</hierarchy>")])
            res = []
            for n in root.iter("node"):
                m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", n.get("bounds", ""))
                if not m:
                    continue
                x1, y1, x2, y2 = map(int, m.groups())
                res.append({"text": n.get("text", ""), "desc": n.get("content-desc", ""),
                            "hint": n.get("hint", ""), "cls": n.get("class", ""),
                            "x": (x1 + x2) // 2, "y": (y1 + y2) // 2, "area": (x2 - x1) * (y2 - y1)})
            # A cold emulator often shows "System UI isn't responding": wait it out, look again.
            if any("isn't responding" in n["text"] or "isn’t responding" in n["text"] for n in res):
                wait_btn = next((n for n in res if n["text"].strip().lower() == "wait"), None)
                if wait_btn:
                    adb("shell", "input", "tap", str(wait_btn["x"]), str(wait_btn["y"]))
                    print("ui: dismissed a not-responding dialog", file=sys.stderr)
                    time.sleep(2)
                    continue
            return res
        time.sleep(1)
    return []


def find(pattern: str) -> dict | None:
    rx = re.compile(pattern, re.I | re.S)
    hits = [n for n in nodes() if any(rx.fullmatch(v.strip()) for v in (n["text"], n["desc"], n["hint"]) if v)]
    return min(hits, key=lambda n: n["area"]) if hits else None


def wait(pattern: str, timeout: float) -> dict | None:
    end = time.time() + timeout
    while True:
        n = find(pattern)
        if n or time.time() > end:
            return n
        time.sleep(1)


def main() -> int:
    cmd, *rest = sys.argv[1:] or ["help"]
    if cmd in ("wait", "tap"):
        n = wait(rest[0], float(rest[1]) if len(rest) > 1 else 20)
        if not n:
            print(f"ui: not found: {rest[0]!r}", file=sys.stderr)
            return 1
        if cmd == "tap":
            adb("shell", "input", "tap", str(n["x"]), str(n["y"]))
        print(n["x"], n["y"])
        return 0
    if cmd == "has":  # 0 on screen, 1 not on screen, 3 the screen could not be read
        ns = nodes()
        if not ns:
            return 3
        rx = re.compile(rest[0], re.I | re.S)
        return 0 if any(rx.fullmatch(v.strip()) for n in ns for v in (n["text"], n["desc"], n["hint"]) if v) else 1
    if cmd == "fill":  # type, read it back, retry: `input text` drops keys on a busy emulator
        idx, want = int(rest[0]), rest[1]
        for attempt in range(4):
            edits = [n for n in nodes() if n["cls"] == "android.widget.EditText"]
            if idx >= len(edits):
                time.sleep(2)
                continue
            adb("shell", "input", "tap", str(edits[idx]["x"]), str(edits[idx]["y"]))
            time.sleep(1)
            adb("shell", "input", "keyevent", "KEYCODE_MOVE_END")
            adb("shell", "input", "keyevent", *["KEYCODE_DEL"] * 60)  # clear anything prefilled
            adb("shell", "input", "text", want.replace(" ", "%s"))
            end, last = time.time() + 15, None
            while time.time() < end:  # keys can land seconds late on a loaded host
                time.sleep(1)
                edits = [n for n in nodes() if n["cls"] == "android.widget.EditText"]
                cur = edits[idx]["text"] if idx < len(edits) else None
                if cur == want:
                    return 0
                if cur == last and cur is not None and not want.startswith(cur):
                    break  # stable and wrong: retype
                last = cur
            print(f"ui: field {idx} reads {edits[idx]['text'] if idx < len(edits) else None!r}, retrying",
                  file=sys.stderr)
        print(f"ui: could not fill field {idx}", file=sys.stderr)
        return 1
    if cmd == "dump":
        for n in nodes():
            if n["text"] or n["desc"] or n["hint"]:
                print(f'{n["cls"].rsplit(".", 1)[-1]:14} ({n["x"]},{n["y"]}) text={n["text"]!r} '
                      f'desc={n["desc"]!r} hint={n["hint"]!r}')
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
