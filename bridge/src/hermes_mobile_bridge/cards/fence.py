"""Streaming-safe extraction of ```hermes-card fences and whole-line MEDIA: tags.

The agent writes cards as fenced JSON in its reply text, and artifacts as a line
``MEDIA:<path>``. Neither should ever reach the phone as raw text: the bridge turns
them into structured cards. The same filter runs over live ``assistant.delta``
chunks and over stored history, so streamed text and stored text clean up
identically.

Streaming rule: text is released as soon as it can't be the start of a fence
opener or a MEDIA line. Only a line that *starts* with something like "`", "``",
"```hermes-c…" or "MEDIA…" is held until its newline, and everything inside an
open fence is held until the fence closes. Nothing inside a fence is ever emitted
as a delta.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Callable, Optional

OPEN = "```hermes-card"
CLOSE = "```"
# A whole line that is only a MEDIA tag (optionally quoted/backticked).
MEDIA_LINE_RE = re.compile(r"""^\s{0,3}[`"']?MEDIA:\s*[`"']?(\S+?)[`"'.,;]*\s*$""")
_HOLD_PREFIXES = (OPEN, "MEDIA:", "`MEDIA:", '"MEDIA:', "'MEDIA:")


@dataclass
class Found:
    kind: str  # "card" (raw fence body) | "media" (path)
    raw: str


def _opener(line: str) -> bool:
    s = line.rstrip("\r\n")
    stripped = s.lstrip(" ")
    return len(s) - len(stripped) <= 3 and stripped.startswith(OPEN) and stripped[len(OPEN):].strip() == ""


def _closer(line: str) -> bool:
    s = line.rstrip("\r\n")
    stripped = s.lstrip(" ")
    return len(s) - len(stripped) <= 3 and stripped.rstrip() == CLOSE


def _maybe_special(partial: str) -> bool:
    """Could this partial line (no newline yet) still become an opener or MEDIA line?"""
    p = partial.lstrip(" ")
    if len(partial) - len(p) > 3:
        return False
    for prefix in _HOLD_PREFIXES:
        if prefix.startswith(p) or p.startswith(prefix):
            return True
    return False


@dataclass
class StreamFilter:
    """Feed text chunks; get back the text safe to show plus anything extracted.

    ``is_artifact(path)`` decides whether a MEDIA line is removed (it names an
    artifact the bridge will show as a card) or kept as ordinary text.
    """

    is_artifact: Callable[[str], bool] = lambda _p: False
    _pending: str = ""          # held text: a partial special-looking line
    _at_line_start: bool = True
    _in_fence: bool = False
    _fence: list = field(default_factory=list)
    _opener_line: str = ""

    def feed(self, chunk: str) -> tuple[str, list[Found]]:
        out: list[str] = []
        found: list[Found] = []
        text = self._pending + chunk
        self._pending = ""
        while text:
            nl = text.find("\n")
            if nl == -1:
                self._partial(text, out)
                break
            line, text = text[: nl + 1], text[nl + 1:]
            self._line(line, out, found)
        return "".join(out), found

    def flush(self) -> tuple[str, list[Found]]:
        """End of the message: release whatever is held. An unclosed fence is not a card."""
        out: list[str] = []
        found: list[Found] = []
        if self._in_fence:
            out.append(self._opener_line + "".join(self._fence) + self._pending)
            self._in_fence, self._fence, self._opener_line = False, [], ""
        elif self._pending:
            self._line(self._pending, out, found, final=True)
        self._pending = ""
        self._at_line_start = True
        return "".join(out), found

    # ----------------------------------------------------------- internals
    def _partial(self, text: str, out: list) -> None:
        if self._in_fence or (self._at_line_start and _maybe_special(text)):
            self._pending = text
            return
        out.append(text)
        self._at_line_start = False

    def _line(self, line: str, out: list, found: list, final: bool = False) -> None:
        if self._in_fence:
            if _closer(line):
                found.append(Found("card", "".join(self._fence)))
                self._in_fence, self._fence, self._opener_line = False, [], ""
            else:
                self._fence.append(line)
            self._at_line_start = True
            return
        if self._at_line_start and _opener(line) and not final:
            self._in_fence, self._fence, self._opener_line = True, [], line
            return
        if self._at_line_start:
            m = MEDIA_LINE_RE.match(line.rstrip("\r\n"))
            if m and self.is_artifact(m.group(1)):
                found.append(Found("media", m.group(1)))
                self._at_line_start = True
                return
        out.append(line)
        self._at_line_start = line.endswith("\n")


def strip_text(text: str, is_artifact: Callable[[str], bool] = lambda _p: False) -> tuple[str, list[Found]]:
    """Whole-text version of StreamFilter (history, assistant.completed)."""
    f = StreamFilter(is_artifact=is_artifact)
    a, found = f.feed(text or "")
    b, more = f.flush()
    return a + b, found + more
