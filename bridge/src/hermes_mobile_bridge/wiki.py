"""Notes / wiki, Wave 1 (plan docs/plans/2026-11-28-notion-wiki.md, Revision 2).

Markdown files on disk are the store. The wiki shows existing folders IN PLACE as
"roots" (config: HERMES_MOBILE_WIKI_ROOTS); only an `owned` root (``~/notes``) uses
the app's page layout (``id:``/``title:`` front matter). Rules:

- Reads never modify a file.
- In a root the app doesn't own, a write changes the BODY only: no ``id:``, no
  ``order:``, no front-matter rewrite; ids there are always derived
  (``ph_`` + sha256(root/relpath)). App metadata (order) lives in the bridge DB
  keyed by (root, path), for every root.
- A read-only root (``research`` = ``~/wiki``) refuses every write (ReadOnlyRoot).
- Dotfiles/dirs, non-``.md`` files and ``*.sync-conflict-*.md`` are never pages
  (conflicts are listed as warnings). Symlinks are followed for reads only when the
  target stays inside a root this root's audience can see, and are never written
  through; others are listed as "external".
- Nothing here logs. Titles, bodies, task text and file names are content.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import threading
import time
import unicodedata
from dataclasses import dataclass, field
from datetime import date as _date
from pathlib import Path
from typing import Any, Callable, Optional

# ----------------------------------------------------------------- roots config

ROOT_ID_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
SCOPES = ("personal", "household")
_ROOT_KEYS = {"id", "path", "scope", "profile", "writable", "owned", "title"}

# F9: no roots by default; the wiki is opt-in (HERMES_MOBILE_WIKI_ROOTS). An example
# (README "Roots"):
#   [{"id": "notes", "path": "~/notes", "owned": true, "title": "Notes"},
#    {"id": "research", "path": "~/wiki", "writable": false}]
DEFAULT_ROOTS: tuple = ()


@dataclass(frozen=True)
class RootConfig:
    id: str
    path: str  # absolute, ~ expanded (not resolved: the dir may not exist yet)
    scope: str = "personal"  # personal = one profile; household = every profile
    profile: str = "default"  # the owner of a personal root
    writable: bool = True
    owned: bool = False  # the app's layout (id:/title: front matter, the trash)
    title: Optional[str] = None


def _root_from(obj: Any) -> RootConfig:
    if not isinstance(obj, dict):
        raise ValueError("each wiki root must be an object")
    unknown = set(obj) - _ROOT_KEYS
    if unknown:
        raise ValueError(f"unknown wiki root keys: {sorted(unknown)}")
    rid, path = obj.get("id"), obj.get("path")
    if not isinstance(rid, str) or not ROOT_ID_RE.match(rid):
        raise ValueError("wiki root id must match [a-z][a-z0-9_-]{0,31}")
    if not isinstance(path, str) or not path:
        raise ValueError(f"wiki root {rid}: path required")
    path = os.path.expanduser(path)
    if not os.path.isabs(path):
        raise ValueError(f"wiki root {rid}: path must be absolute or start with ~")
    scope = obj.get("scope", "personal")
    if scope not in SCOPES:
        raise ValueError(f"wiki root {rid}: scope must be personal or household")
    profile = obj.get("profile", "default")
    writable, owned = obj.get("writable", True), obj.get("owned", False)
    title = obj.get("title")
    if not isinstance(profile, str) or not re.match(r"^[a-z0-9][a-z0-9_-]{0,63}$", profile):
        raise ValueError(f"wiki root {rid}: bad profile")
    if not isinstance(writable, bool) or not isinstance(owned, bool):
        raise ValueError(f"wiki root {rid}: writable/owned must be booleans")
    if owned and not writable:
        raise ValueError(f"wiki root {rid}: an owned root must be writable")
    if title is not None and not isinstance(title, str):
        raise ValueError(f"wiki root {rid}: title must be a string")
    return RootConfig(id=rid, path=os.path.normpath(path), scope=scope, profile=profile,
                      writable=writable, owned=owned, title=title)


def parse_roots(raw: Optional[str]) -> tuple[RootConfig, ...]:
    """HERMES_MOBILE_WIKI_ROOTS: unset (None) or "" = wiki disabled (F9: opt-in);
    else a JSON list of {id, path, scope?, profile?, writable?, owned?, title?}.
    Bad config raises ValueError (the bridge refuses to start)."""
    if raw is None:
        items: Any = list(DEFAULT_ROOTS)
        if not items:
            return ()
    elif not raw.strip():
        return ()
    else:
        try:
            items = json.loads(raw)
        except ValueError as exc:
            raise ValueError("HERMES_MOBILE_WIKI_ROOTS is not valid JSON") from exc
        if not isinstance(items, list):
            raise ValueError("HERMES_MOBILE_WIKI_ROOTS must be a JSON list")
    roots = tuple(_root_from(o) for o in items)
    ids = [r.id for r in roots]
    if len(set(ids)) != len(ids):
        raise ValueError("duplicate wiki root id")
    for a in roots:
        for b in roots:
            if a is not b and (a.path == b.path or b.path.startswith(a.path.rstrip("/") + "/")):
                raise ValueError(f"wiki roots {a.id} and {b.id} overlap")
    return roots


# ------------------------------------------------------------------ page files

_FM_KEY_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*?)[ \t]*$")
_DELIM_RE = re.compile(r"^---[ \t]*$")


@dataclass(frozen=True)
class Parsed:
    """A page file split into its front-matter LINES (kept byte for byte) and body.
    `fm` is None when the file has no front matter; `meta` is the flat key: value view
    (a nested or list value reads as its first line's remainder, usually "")."""
    fm: Optional[tuple[str, ...]]
    open_line: str
    close_line: str
    body: str
    newline: str

    @property
    def meta(self) -> dict[str, str]:
        out: dict[str, str] = {}
        for line in self.fm or ():
            m = _FM_KEY_RE.match(line.rstrip("\r\n"))
            if m and m.group(1) not in out:
                out[m.group(1)] = m.group(2)
        return out

    @property
    def keys(self) -> list[str]:
        return list(self.meta)

    def with_body(self, body: str) -> "Parsed":
        return Parsed(self.fm, self.open_line, self.close_line, body, self.newline)

    def with_meta(self, key: str, value: str) -> "Parsed":
        """Replace the first `key:` line, or append one; every other line is untouched."""
        nl = self.newline
        line = f"{key}: {value}"
        if self.fm is None:
            return Parsed((line + nl,), "---" + nl, "---" + nl, self.body, nl)
        lines = list(self.fm)
        for i, raw in enumerate(lines):
            m = _FM_KEY_RE.match(raw.rstrip("\r\n"))
            if m and m.group(1) == key:
                ending = raw[len(raw.rstrip("\r\n")):] or nl
                lines[i] = line + ending
                break
        else:
            if lines and not lines[-1].endswith("\n"):
                lines[-1] += nl
            lines.append(line + nl)
        return Parsed(tuple(lines), self.open_line, self.close_line, self.body, self.newline)


def parse_page(text: str) -> Parsed:
    lines = text.splitlines(keepends=True)
    nl = "\r\n" if lines and lines[0].endswith("\r\n") else "\n"
    if not lines or not _DELIM_RE.match(lines[0].rstrip("\r\n")) or not lines[0].endswith("\n"):
        return Parsed(None, "", "", text, nl)
    for i in range(1, len(lines)):
        if _DELIM_RE.match(lines[i].rstrip("\r\n")):
            return Parsed(tuple(lines[1:i]), lines[0], lines[i], "".join(lines[i + 1:]), nl)
    return Parsed(None, "", "", text, nl)


def render_page(p: Parsed) -> str:
    if p.fm is None:
        return p.body
    close = p.close_line
    if p.body and not close.endswith("\n"):
        # R4: a file that ended exactly at the closing `---` gained a body; without
        # the newline the body would glue onto the delimiter and the front matter
        # would be lost on the next parse. Nothing changes when the body is empty,
        # so an unedited round trip stays byte-identical.
        close += p.newline
    return p.open_line + "".join(p.fm) + close + p.body


def _unquote(v: str) -> str:
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
        return v[1:-1]
    return v


_FENCE_RE = re.compile(r"^\s{0,3}(`{3,}|~{3,})")


def _fenced_lines(body: str):
    """(index, line, inside_fence) for each line of the body (line without its ending)."""
    fence: Optional[str] = None
    for i, raw in enumerate(body.splitlines()):
        m = _FENCE_RE.match(raw)
        if fence is None and m:
            fence = m.group(1)
            yield i, raw, True
            continue
        if fence is not None:
            if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence) \
                    and not raw.strip()[len(m.group(1)):].strip():
                fence = None
            yield i, raw, True
            continue
        yield i, raw, False


def page_title(p: Parsed, stem: str) -> str:
    """Front-matter title > first `# ` heading (outside code fences) > file stem."""
    t = _unquote(p.meta.get("title", ""))
    if t:
        return t
    for _, line, fenced in _fenced_lines(p.body):
        if not fenced and line.startswith("# ") and line[2:].strip():
            return line[2:].strip()
    return stem


PG_ID_RE = re.compile(r"^pg_[A-Za-z0-9_-]{16}$")


def derived_id(root_id: str, rel: str) -> str:
    """`ph_` + 16 hex of sha256("<root>/<relative path>"); folders pass "dir/"."""
    return "ph_" + hashlib.sha256(f"{root_id}/{rel}".encode()).hexdigest()[:16]


def new_id() -> str:
    return "pg_" + secrets.token_urlsafe(12)  # 16 URL-safe chars


def etag_of(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ------------------------------------------------------------------ errors

class WikiError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


class NotFound(WikiError):
    def __init__(self, code: str = "page_not_found", message: str = "no such page"):
        super().__init__(404, code, message)


class ReadOnlyRoot(WikiError):
    def __init__(self):
        super().__init__(403, "read_only_root", "this root is read-only")


class Stale(WikiError):
    def __init__(self, etag: str):
        super().__init__(409, "stale", "the page changed since you loaded it")
        self.etag = etag


class TooLarge(WikiError):
    def __init__(self, code: str = "page_too_large", message: str = "page is over 1 MiB"):
        super().__init__(413, code, message)


class TaskMoved(WikiError):
    """The key no longer matches a line (its words changed, or it was deleted): the
    phone opens the page instead. `page_id` is where the key was last seen."""
    def __init__(self, page_id: Optional[str]):
        super().__init__(409, "task_moved", "that todo changed; open the page")
        self.page_id = page_id


class FolderNotOwned(WikiError):
    """R5: a plain folder in a root the app doesn't own (e.g. a plain notes folder) is never
    moved or trashed wholesale from the app; its pages still are."""

    def __init__(self):
        super().__init__(403, "folder_not_owned",
                         "folders in this root can't be moved or deleted from the app")


class PageHasSubfolder(WikiError):
    """R5: in a non-owned root, a page with a same-named sub-folder (soup.md + soup/)
    would take the whole folder with it: refused. Owned roots keep the subtree move."""

    def __init__(self):
        super().__init__(403, "page_has_subfolder",
                         "this page has a sub-folder in this root; it can't be moved or deleted from the app")


class MoveCycle(WikiError):
    def __init__(self):
        super().__init__(400, "move_cycle", "a page can't move under itself")


def _bad(code: str, message: str) -> WikiError:
    return WikiError(400, code, message)


# ------------------------------------------------------------------ the store

PAGE_MAX_BYTES = 1024 * 1024
MAX_PAGES = 5000  # per root
MAX_DEPTH = 10
SYNC_CONFLICT_RE = re.compile(r"\.sync-conflict-[^/]*\.md$")
TITLE_MAX = 200
TASK_KEY_RE = re.compile(r"^tk_[0-9a-f]{16}$")
SEEN_KEYS_MAX = 20000
SEARCH_DEFAULT, SEARCH_MAX, SNIPPET_MAX = 50, 200, 160


@dataclass(frozen=True)
class Audience:
    """Who is asking: a Principal's profile. Personal roots belong to one profile;
    household roots are open to every profile of this bridge."""
    profile: str


@dataclass
class _File:
    sig: tuple
    size: int
    etag: Optional[str] = None
    parsed: Optional[Parsed] = None
    error: Optional[str] = None  # "too_large" | "not_utf8" | "unreadable"
    tasks: dict = field(default_factory=dict)  # page_id -> (items, warnings)
    folded: Optional[str] = None  # the body casefolded, for search


@dataclass
class _Node:
    id: str
    root: str
    rel: str  # page: "a/b.md"; folder: "a/b"
    folder: bool
    title: str
    order: Optional[float]
    updated_at: float
    dir: Optional[str]  # the child dir's rel, if it exists
    linked: bool  # reached through a symlink: read-only
    parent: Optional["_Node"] = None
    children: list = field(default_factory=list)
    created: Optional[int] = None
    info: Optional[_File] = None

    @property
    def stem(self) -> str:
        name = self.rel.rsplit("/", 1)[-1]
        return name[:-3] if not self.folder else name


@dataclass
class _Scan:
    top: list
    by_id: dict
    count: int
    conflicts: list
    external: list
    warnings: list


def slugify(title: str) -> str:
    s = unicodedata.normalize("NFKD", title).encode("ascii", "ignore").decode().lower()
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")[:80].strip("-")
    return s or "untitled"


def _sort_key(n: _Node):
    return (n.order is None, n.order if n.order is not None else 0.0, n.title.casefold(), n.rel)


def _parent_rel(rel: str) -> str:
    return rel.rsplit("/", 1)[0] if "/" in rel else ""


def _join(d: str, name: str) -> str:
    return f"{d}/{name}" if d else name


def _fsync_dir(path: Path) -> None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _write_tmp(dir_: Path, name: str, data: bytes, mode: int) -> Path:
    tmp = dir_ / f".{name}.hm-{secrets.token_hex(4)}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)  # the umask may have narrowed it
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    return tmp


class WikiStore:
    """Files on disk + app metadata (order) in the bridge DB (`meta`: a db.Store).

    Every call re-walks the root (stat only); a file is re-read only when its
    (mtime_ns, size, inode) changes, so `tree` and `tasks` share one parse.
    Writes hold one lock, so they serialize across roots and profiles.
    """

    def __init__(self, roots: tuple, meta: Any, clock: Callable[[], float] = time.time):
        self._roots = tuple(roots)
        self._by_id = {r.id: r for r in self._roots}
        self.meta = meta
        self.clock = clock
        self._files: dict[str, _File] = {}
        self._lock = threading.RLock()
        self.reads = 0  # file reads (tests count them)
        # task key -> page id, for keys served or located since start: a key that
        # stops matching answers 409 task_moved (open the page) rather than 404.
        self._seen_keys: dict[str, str] = {}

    # ---------------------------------------------------------------- roots
    @property
    def enabled(self) -> bool:
        return bool(self._roots)

    def _visible(self, aud: Audience, r: RootConfig) -> bool:
        return r.scope == "household" or r.profile == aud.profile

    def visible_roots(self, aud: Audience) -> list[RootConfig]:
        return [r for r in self._roots if self._visible(aud, r)]

    def root(self, aud: Audience, root_id: Optional[str]) -> RootConfig:
        r = self._by_id.get(root_id or "")
        if r is None or not self._visible(aud, r):
            raise NotFound("root_not_found", "no such wiki root")
        return r

    def roots(self, aud: Audience) -> list[dict]:
        out = []
        for r in self.visible_roots(aud):
            item: dict[str, Any] = {"id": r.id, "scope": r.scope, "writable": r.writable}
            if r.title:
                item["title"] = r.title
            if not os.path.isdir(r.path):
                item["exists"] = False
            out.append(item)
        return out

    @staticmethod
    def _real(r: RootConfig) -> Optional[Path]:
        try:
            p = Path(r.path).resolve(strict=True)
        except OSError:
            return None
        return p if p.is_dir() else None

    def _allowed_reals(self, r: RootConfig) -> list[Path]:
        """Where a symlink in root r may point: roots r's whole audience can see."""
        if r.scope == "household":
            peers = [x for x in self._roots if x.scope == "household"]
        else:
            peers = [x for x in self._roots if x.scope == "household" or x.profile == r.profile]
        return [p for p in (self._real(x) for x in peers) if p is not None]

    @staticmethod
    def _inside(p: Path, bases: list[Path]) -> bool:
        for b in bases:
            try:
                p.relative_to(b)
                return True
            except ValueError:
                continue
        return False

    # ---------------------------------------------------------------- files
    def _load(self, path: str, st: os.stat_result, follow: bool = False) -> _File:
        sig = (st.st_mtime_ns, st.st_size, st.st_ino, st.st_dev)
        with self._lock:
            cached = self._files.get(path)
            if cached is not None and cached.sig == sig:
                return cached
        info = _File(sig=sig, size=st.st_size)
        if st.st_size > PAGE_MAX_BYTES:
            info.error = "too_large"
        else:
            try:
                self.reads += 1
                # A plain entry is opened without following links, so a swap to a
                # symlink after the scan can't pull an outside file into the index.
                fd = os.open(path, os.O_RDONLY | (0 if follow else os.O_NOFOLLOW))
                with os.fdopen(fd, "rb") as f:
                    data = f.read(PAGE_MAX_BYTES + 1)
                info.etag = etag_of(data)
                info.parsed = parse_page(data.decode("utf-8"))
            except UnicodeDecodeError:
                info.error = "not_utf8"
            except OSError:
                info.error = "unreadable"
        with self._lock:
            self._files[path] = info
        return info

    # ---------------------------------------------------------------- scan
    def _scan(self, r: RootConfig) -> _Scan:
        scan = _Scan([], {}, 0, [], [], [])
        real = self._real(r)
        if real is None:
            return scan
        allowed = self._allowed_reals(r)
        meta = self.meta.wiki_meta(r.id)
        seen_pg: set[str] = set()
        visited = {str(real)}

        def walk(abs_dir: str, rel_dir: str, depth: int, linked: bool, parent: Optional[_Node]) -> list:
            try:
                entries = sorted(os.scandir(abs_dir), key=lambda e: e.name)
            except OSError:
                return []
            pages: dict[str, tuple] = {}
            dirs: dict[str, tuple] = {}
            for e in entries:
                name = e.name
                if name.startswith("."):
                    continue
                rel = _join(rel_dir, name)
                is_link = e.is_symlink()
                try:
                    if is_link:
                        target = Path(e.path).resolve(strict=True)
                        if not self._inside(target, allowed):
                            if name.endswith(".md") or target.is_dir():
                                scan.external.append({"path": rel})
                            continue
                    is_dir, is_file = e.is_dir(), e.is_file()
                except OSError:
                    continue  # dangling link, vanished file
                if is_dir:
                    dirs[name] = (e.path, linked or is_link)
                elif is_file and name.endswith(".md"):
                    if SYNC_CONFLICT_RE.search(name):
                        scan.conflicts.append({"path": rel})
                        continue
                    try:
                        st = os.stat(e.path)
                    except OSError:
                        continue
                    pages[name[:-3]] = (e.path, linked or is_link, st, is_link)
            nodes: list[_Node] = []
            for stem, (path, lnk, st, self_link) in pages.items():
                if scan.count >= MAX_PAGES:
                    scan.warnings.append({"code": "too_many_pages"})
                    break
                rel = _join(rel_dir, stem + ".md")
                info = self._load(path, st, follow=self_link)
                pmeta = info.parsed.meta if info.parsed else {}
                pid = derived_id(r.id, rel)
                if r.owned and PG_ID_RE.match(pmeta.get("id", "")) and pmeta["id"] not in seen_pg:
                    pid = pmeta["id"]
                    seen_pg.add(pid)
                order = _float(meta.get(rel, {}).get("order"))
                if order is None and r.owned:
                    order = _float(pmeta.get("order"))
                created = _int(pmeta.get("created")) if r.owned else None
                title = page_title(info.parsed, stem) if info.parsed else stem
                d = dirs.get(stem)
                node = _Node(id=pid, root=r.id, rel=rel, folder=False, title=title[:TITLE_MAX], order=order,
                             updated_at=st.st_mtime, dir=_join(rel_dir, stem) if d else None, linked=lnk,
                             parent=parent, created=created, info=info)
                scan.count += 1
                nodes.append(node)
                if d:
                    node.children = descend(d, _join(rel_dir, stem), depth, node)
            for name, d in dirs.items():
                if name in pages or scan.count >= MAX_PAGES:
                    continue
                rel = _join(rel_dir, name)
                try:
                    mtime = os.stat(d[0]).st_mtime
                except OSError:
                    continue
                node = _Node(id=derived_id(r.id, rel + "/"), root=r.id, rel=rel, folder=True, title=name,
                             order=_float(meta.get(rel, {}).get("order")), updated_at=mtime, dir=rel,
                             linked=d[1], parent=parent)
                scan.count += 1
                nodes.append(node)
                node.children = descend(d, rel, depth, node)
            for n in nodes:
                scan.by_id[n.id] = n
            nodes.sort(key=_sort_key)
            return nodes

        def descend(d: tuple, rel: str, depth: int, node: _Node) -> list:
            path, lnk = d
            try:
                rp = str(Path(path).resolve(strict=True))
            except OSError:
                return []
            if rp in visited:
                return []  # a symlink loop, or a second link to the same dir
            if depth + 1 > MAX_DEPTH:
                scan.warnings.append({"code": "too_deep", "path": rel})
                return []
            visited.add(rp)
            return walk(path, rel, depth + 1, lnk, node)

        scan.top = walk(str(real), "", 0, False, None)
        return scan

    def _find(self, aud: Audience, page_id: str) -> tuple[RootConfig, _Scan, _Node]:
        if not isinstance(page_id, str) or not re.fullmatch(r"p[gh]_[A-Za-z0-9_-]{16}", page_id):
            raise NotFound()
        for r in self.visible_roots(aud):
            scan = self._scan(r)
            node = scan.by_id.get(page_id)
            if node is not None:
                return r, scan, node
        raise NotFound()

    # ---------------------------------------------------------------- views
    @staticmethod
    def _item(n: _Node) -> dict:
        out: dict[str, Any] = {"id": n.id, "title": n.title, "order": n.order, "updated_at": n.updated_at,
                               "path": n.rel, "children": [WikiStore._item(c) for c in n.children]}
        if n.folder:
            out["folder"] = True
        return out

    def tree(self, aud: Audience, root_id: str) -> dict:
        r = self.root(aud, root_id)
        scan = self._scan(r)
        out = {"root": r.id, "writable": r.writable, "items": [self._item(n) for n in scan.top],
               "count": scan.count, "sync_conflicts": scan.conflicts, "external": scan.external}
        if scan.warnings:
            out["warnings"] = scan.warnings
        return out

    def _page_writable(self, r: RootConfig, n: _Node) -> bool:
        if not r.writable or n.linked:
            return False
        if n.folder:
            return r.owned
        return n.info is not None and n.info.error is None

    def _read_path(self, r: RootConfig, rel: str) -> Path:
        """The file for a READ: may be a symlink, but must still land inside an allowed root."""
        real = self._real(r)
        if real is None:
            raise NotFound()
        p = real.joinpath(*rel.split("/"))
        try:
            target = p.resolve(strict=True)
        except OSError:
            raise NotFound() from None
        if not self._inside(target, self._allowed_reals(r)) or not target.is_file():
            raise NotFound()
        return target

    def _write_path(self, r: RootConfig, rel: str) -> Path:
        """A path for a WRITE: inside the root with no symlink anywhere below the root."""
        real = self._real(r)
        if real is None:
            raise WikiError(503, "root_unavailable", "this root's directory is missing")
        parts = rel.split("/") if rel else []
        if any(not x or x in (".", "..") or x.startswith(".") for x in parts):
            raise NotFound()
        cur = real
        for part in parts:
            cur = cur / part
            if cur.is_symlink():
                raise NotFound()
        return cur

    def _view(self, r: RootConfig, n: _Node, body: str, etag: str) -> dict:
        out: dict[str, Any] = {
            "id": n.id, "title": n.title, "parent_id": n.parent.id if n.parent else None, "root": r.id,
            "writable": self._page_writable(r, n), "body": body, "etag": etag,
            "created_at": n.created, "updated_at": n.updated_at, "path": n.rel, "order": n.order}
        if n.folder:
            out["folder"] = True
        return out

    def get(self, aud: Audience, page_id: str) -> dict:
        r, _, n = self._find(aud, page_id)
        if n.folder:
            return self._view(r, n, "", etag_of(b""))
        path = self._read_path(r, n.rel)
        try:
            data = path.read_bytes() if path.stat().st_size <= PAGE_MAX_BYTES else None
        except OSError:
            raise NotFound() from None
        if data is None:
            raise TooLarge()
        try:
            parsed = parse_page(data.decode("utf-8"))
        except UnicodeDecodeError:
            raise WikiError(422, "not_utf8", "this file is not UTF-8 text") from None
        return self._view(r, n, parsed.body, etag_of(data))

    def _refetch(self, aud: Audience, root_id: str, rel: str) -> dict:
        r = self.root(aud, root_id)
        for n in self._scan(r).by_id.values():
            if n.rel == rel:
                return self.get(aud, n.id)
        raise NotFound()

    # ---------------------------------------------------------------- writes
    def _writable_root(self, aud: Audience, root_id: str) -> RootConfig:
        r = self.root(aud, root_id)
        if not r.writable:
            raise ReadOnlyRoot()
        return r

    def _child_dir(self, r: RootConfig, parent: Optional[_Node]) -> tuple[str, bool]:
        """(rel dir for new children, whether it must be created)."""
        if parent is None:
            return "", False
        if parent.linked:
            raise WikiError(403, "read_only_page", "linked pages are read-only")
        if parent.dir is not None:
            return parent.dir, False
        if not r.owned:
            raise _bad("parent_not_folder", "in this root, pages go in folders")
        return parent.rel[:-3], True

    @staticmethod
    def _free_stem(dir_abs: Path, stem: str, skip: Optional[str] = None) -> str:
        cand, n = stem, 1
        while (cand != skip) and ((dir_abs / f"{cand}.md").exists() or (dir_abs / cand).exists()
                                  or os.path.lexists(dir_abs / f"{cand}.md") or os.path.lexists(dir_abs / cand)):
            n += 1
            cand = f"{stem}-{n}"
        return cand

    @staticmethod
    def _check_title(title: Any) -> str:
        if not isinstance(title, str) or not title.strip() or len(title) > TITLE_MAX or "\n" in title \
                or "\r" in title:
            raise _bad("invalid_request", f"title: 1..{TITLE_MAX} chars, one line")
        return title.strip()

    def create(self, aud: Audience, *, title: Any, root_id: Optional[str] = None,
               parent_id: Optional[str] = None, body: Any = "") -> dict:
        title = self._check_title(title)
        if not isinstance(body, str):
            raise _bad("invalid_request", "body must be a string")
        with self._lock:
            parent = None
            if parent_id is not None:
                pr, _, parent = self._find(aud, parent_id)
                if root_id is not None and root_id != pr.id:
                    raise _bad("root_mismatch", "parent is in another root")
                root_id = pr.id
            if root_id is None:
                raise _bad("invalid_request", "root is required")
            r = self._writable_root(aud, root_id)
            scan = self._scan(r)
            if scan.count >= MAX_PAGES:
                raise TooLarge("too_many_pages", f"a root holds at most {MAX_PAGES} pages")
            rel_dir, mk = self._child_dir(r, parent)
            if rel_dir.count("/") + (1 if rel_dir else 0) >= MAX_DEPTH:
                raise _bad("too_deep", f"pages nest at most {MAX_DEPTH} deep")
            dir_abs = self._write_path(r, rel_dir)
            if mk:
                dir_abs.mkdir(mode=0o700, exist_ok=True)
            stem = self._free_stem(dir_abs, slugify(title))
            if r.owned:
                text = f"---\nid: {new_id()}\ntitle: {title}\ncreated: {int(self.clock())}\n---\n{body}"
            else:
                text = body if body.lstrip().startswith("# ") else f"# {title}\n\n{body}" if body else f"# {title}\n"
            data = text.encode("utf-8")
            if len(data) > PAGE_MAX_BYTES:
                raise TooLarge()
            tmp = _write_tmp(dir_abs, stem + ".md", data, 0o600)
            try:
                os.link(tmp, dir_abs / f"{stem}.md")  # no-clobber
            finally:
                tmp.unlink(missing_ok=True)
            _fsync_dir(dir_abs)
            return self._refetch(aud, r.id, _join(rel_dir, stem + ".md"))

    def update(self, aud: Audience, page_id: str, *, body: Any, etag: str, title: Any = None) -> dict:
        if not isinstance(body, str):
            raise _bad("invalid_request", "body must be a string")
        with self._lock:
            r, _, n = self._find(aud, page_id)
            if not r.writable:
                raise ReadOnlyRoot()
            if n.linked:
                raise WikiError(403, "read_only_page", "linked pages are read-only")
            if title is not None:
                title = self._check_title(title)
            if n.folder:
                if not r.owned:
                    raise _bad("folder_not_page", "a folder has no page here")
                if etag != etag_of(b""):
                    raise Stale(etag_of(b""))
                parent_abs = self._write_path(r, _parent_rel(n.rel))
                p = Parsed(None, "", "", body, "\n").with_meta("id", new_id()) \
                    .with_meta("title", title or n.title).with_meta("created", str(int(self.clock())))
                data = render_page(p).encode("utf-8")
                if len(data) > PAGE_MAX_BYTES:
                    raise TooLarge()
                name = n.rel.rsplit("/", 1)[-1] + ".md"
                tmp = _write_tmp(parent_abs, name, data, 0o600)
                try:
                    os.link(tmp, parent_abs / name)
                except FileExistsError:
                    raise Stale(etag_of(b"")) from None
                finally:
                    tmp.unlink(missing_ok=True)
                return self._refetch(aud, r.id, n.rel + ".md")
            path = self._write_path(r, n.rel)
            try:
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
            except OSError:
                raise NotFound() from None
            with os.fdopen(fd, "rb") as f:
                st = os.fstat(f.fileno())
                if st.st_size > PAGE_MAX_BYTES:
                    raise TooLarge()
                current = f.read()
            cur_tag = etag_of(current)
            if etag != cur_tag:
                raise Stale(cur_tag)
            try:
                parsed = parse_page(current.decode("utf-8")).with_body(body)
            except UnicodeDecodeError:
                raise WikiError(422, "not_utf8", "this file is not UTF-8 text") from None
            if r.owned:
                if not PG_ID_RE.match(parsed.meta.get("id", "")) or n.id != parsed.meta.get("id"):
                    parsed = parsed.with_meta("id", new_id())  # first save of a ph_ page
                if title is not None and title != n.title:
                    parsed = parsed.with_meta("title", title)
            elif title is not None and title != n.title:
                raise _bad("rename_not_supported", "titles of files in this root come from the file")
            data = render_page(parsed).encode("utf-8")
            if len(data) > PAGE_MAX_BYTES:
                raise TooLarge()
            tmp = _write_tmp(path.parent, path.name, data, st.st_mode & 0o7777 if not r.owned else 0o600)
            try:
                os.replace(tmp, path)
            except BaseException:
                tmp.unlink(missing_ok=True)
                raise
            _fsync_dir(path.parent)
            return self._refetch(aud, r.id, n.rel)

    def _set_order(self, root_id: str, rel: str, order: float) -> None:
        self.meta.set_wiki_meta(root_id, rel, "order", repr(float(order)))

    def move(self, aud: Audience, page_id: str, *, parent_id: Optional[str], index: Any = None,
             root_id: Optional[str] = None) -> dict:
        if index is not None and (not isinstance(index, int) or isinstance(index, bool) or index < 0):
            raise _bad("invalid_request", "index must be an integer >= 0")
        with self._lock:
            src, _, n = self._find(aud, page_id)
            if not src.writable:
                raise ReadOnlyRoot()
            if n.linked:
                raise WikiError(403, "read_only_page", "linked pages are read-only")
            parent = None
            if parent_id is not None:
                dst_r, _, parent = self._find(aud, parent_id)
                if root_id is not None and root_id != dst_r.id:
                    raise _bad("root_mismatch", "parent is in another root")
                a = parent
                while a is not None:
                    if a.id == n.id and a.root == n.root:
                        raise MoveCycle()
                    a = a.parent
            else:
                dst_r = self.root(aud, root_id or src.id)
            if not dst_r.writable:
                raise ReadOnlyRoot()
            same_place = dst_r.id == src.id and (parent.id if parent else None) == (n.parent.id if n.parent else None)
            rel_now = n.rel
            if not same_place and not src.owned:  # R5; a reorder in place moves no files
                if n.folder:
                    raise FolderNotOwned()
                if n.dir is not None:
                    raise PageHasSubfolder()
            if not same_place:
                rel_dir, mk = self._child_dir(dst_r, parent)
                if rel_dir.count("/") + (1 if rel_dir else 0) >= MAX_DEPTH:
                    raise _bad("too_deep", f"pages nest at most {MAX_DEPTH} deep")
                src_parent_abs = self._write_path(src, _parent_rel(n.rel))
                dir_abs = self._write_path(dst_r, rel_dir)
                if mk:
                    dir_abs.mkdir(mode=0o700, exist_ok=True)
                stem = self._free_stem(dir_abs, n.stem)
                moves = []
                if n.folder:
                    moves.append((src_parent_abs / n.stem, dir_abs / stem, n.rel, _join(rel_dir, stem)))
                else:
                    moves.append((src_parent_abs / f"{n.stem}.md", dir_abs / f"{stem}.md", n.rel,
                                  _join(rel_dir, stem + ".md")))
                    if n.dir is not None:
                        moves.append((src_parent_abs / n.stem, dir_abs / stem, n.dir, _join(rel_dir, stem)))
                for a_abs, b_abs, a_rel, b_rel in moves:
                    if a_abs.is_symlink():
                        raise NotFound()
                    _move(a_abs, b_abs)
                    self.meta.move_wiki_meta(src.id, a_rel, dst_r.id, b_rel)
                _fsync_dir(dir_abs)
                rel_now = moves[0][3]
            if index is not None:
                scan = self._scan(dst_r)
                me = next((x for x in scan.by_id.values() if x.rel == rel_now), None)
                if me is None:
                    raise NotFound()
                sibs = [x for x in (me.parent.children if me.parent else scan.top) if x is not me]
                if any(s.order is None for s in sibs):
                    for i, s in enumerate(sibs):
                        s.order = float(i + 1)
                        self._set_order(dst_r.id, s.rel, s.order)
                i = min(index, len(sibs))
                prev = sibs[i - 1].order if i > 0 else None
                nxt = sibs[i].order if i < len(sibs) else None
                if prev is None and nxt is None:
                    order = 1.0
                elif prev is None:
                    order = nxt - 1.0
                elif nxt is None:
                    order = prev + 1.0
                else:
                    order = (prev + nxt) / 2.0
                self._set_order(dst_r.id, rel_now, order)
            return self._refetch(aud, dst_r.id, rel_now)

    def _trash_root(self) -> Optional[tuple[RootConfig, Path]]:
        for r in self._roots:
            if r.owned and r.writable:
                real = self._real(r)
                if real is not None:
                    return r, real
        return None

    def trash_dir(self) -> Optional[Path]:
        """<notes root>/.trash, where delete() puts things (None: no owned root)."""
        got = self._trash_root()
        return got[1] / ".trash" if got else None

    def delete(self, aud: Audience, page_id: str) -> None:
        with self._lock:
            r, _, n = self._find(aud, page_id)
            if not r.writable:
                raise ReadOnlyRoot()
            if n.linked:
                raise WikiError(403, "read_only_page", "linked pages are read-only")
            if not r.owned:  # R5
                if n.folder:
                    raise FolderNotOwned()
                if n.dir is not None:
                    raise PageHasSubfolder()
            got = self._trash_root()
            if got is None:
                raise WikiError(503, "trash_unavailable", "no writable notes root to hold the trash")
            parent_abs = self._write_path(r, _parent_rel(n.rel))
            trash = got[1] / ".trash" / r.id
            trash.mkdir(parents=True, exist_ok=True, mode=0o700)
            base = f"{int(self.clock())}-{n.stem}"
            dest, k = trash / base, 1
            while dest.exists():
                k += 1
                dest = trash / f"{base}-{k}"
            dest.mkdir(mode=0o700)
            if n.folder:
                _move(parent_abs / n.stem, dest / n.stem)
            else:
                _move(parent_abs / f"{n.stem}.md", dest / f"{n.stem}.md")
                if n.dir is not None:
                    _move(parent_abs / n.stem, dest / n.stem)
                self.meta.delete_wiki_meta(r.id, n.rel)
            if n.dir is not None:
                self.meta.delete_wiki_meta(r.id, n.dir)


    def tasks(self, aud: Audience, *, root_id: Optional[str] = None, frm: Optional[str] = None,
                    to: Optional[str] = None, open_only: bool = False, undated: bool = False) -> dict:
        """The todo index across the audience's roots (or one), from the same scan + file
        cache as the tree. Dated items filtered by from/to (inclusive, YYYY-MM-DD);
        undated ones only with `undated`. Task text goes to the device, never to a log."""
        roots = [self.root(aud, root_id)] if root_id is not None else self.visible_roots(aud)
        items: list[dict] = []
        warnings = 0
        for r in roots:
            for n in self._scan(r).by_id.values():
                if n.folder or n.info is None or n.info.parsed is None:
                    continue
                got, warn = _tasks_of(n.info, n.id)
                warnings += warn
                for t in got:
                    if open_only and t["done"]:
                        continue
                    if t["date"] is None:
                        if not undated:
                            continue
                    elif (frm and t["date"] < frm) or (to and t["date"] > to):
                        continue
                    items.append({**t, "page_id": n.id, "page_title": n.title, "root": r.id, "scope": r.scope})
                    self._remember(t["key"], n.id)
        items.sort(key=lambda t: (t["date"] is None, t["date"] or "", t["time"] or "", t["root"], t["page_id"],
                                  t["line"]))
        return {"items": items, "count": len(items), "warnings": warnings}

    # ------------------------------------------------------------ Wave 2: done
    def _remember(self, key: str, page_id: str) -> None:
        with self._lock:
            self._seen_keys.pop(key, None)
            self._seen_keys[key] = page_id
            while len(self._seen_keys) > SEEN_KEYS_MAX:
                self._seen_keys.pop(next(iter(self._seen_keys)))

    def _locate(self, aud: Audience, key: str) -> Optional[tuple[RootConfig, _Node]]:
        for r in self.visible_roots(aud):
            for n in self._scan(r).by_id.values():
                if n.folder or n.info is None or n.info.parsed is None:
                    continue
                if any(t["key"] == key for t in _tasks_of(n.info, n.id)[0]):
                    return r, n
        return None

    def set_done(self, aud: Audience, key: Any, done: Any, page_id: Any = None) -> dict:
        """Tick or untick the todo whose KEY is `key` (never by line number). Under the
        write lock: re-read the file, find the line by key, change its one checkbox
        character, write atomically. Nothing else in the file changes; a no-op (already
        in that state) doesn't write."""
        if not isinstance(key, str) or not TASK_KEY_RE.match(key):
            raise NotFound("task_not_found", "no such todo")
        if not isinstance(done, bool):
            raise _bad("invalid_request", "done must be true or false")
        if page_id is not None and not isinstance(page_id, str):
            raise _bad("invalid_request", "page_id must be a string")
        with self._lock:
            hit = self._locate(aud, key)
            if hit is None:
                last = page_id or self._seen_keys.get(key)
                if last:
                    try:
                        self._find(aud, last)
                    except NotFound:
                        pass
                    else:
                        raise TaskMoved(last)
                raise NotFound("task_not_found", "no such todo")
            r, n = hit
            if not r.writable:
                raise ReadOnlyRoot()
            if n.linked:
                raise WikiError(403, "read_only_page", "linked pages are read-only")
            path = self._write_path(r, n.rel)
            try:
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
            except OSError:
                raise TaskMoved(n.id) from None
            with os.fdopen(fd, "rb") as f:
                st = os.fstat(f.fileno())
                if st.st_size > PAGE_MAX_BYTES:
                    raise TooLarge()
                data = f.read()
            try:
                text = data.decode("utf-8")
            except UnicodeDecodeError:
                raise WikiError(422, "not_utf8", "this file is not UTF-8 text") from None
            body = parse_page(text).body
            items, _ = parse_tasks(n.id, body)
            t = next((x for x in items if x["key"] == key), None)
            if t is None:  # the file changed after the scan
                raise TaskMoved(n.id)
            self._remember(key, n.id)
            off = len(text) - len(body) + _checkbox_offset(body, t["line"])
            want = "x" if done else " "
            changed = t["done"] != done
            if changed:
                new = (text[:off] + want + text[off + 1:]).encode("utf-8")
                tmp = _write_tmp(path.parent, path.name, new, st.st_mode & 0o7777)
                try:
                    os.replace(tmp, path)
                except BaseException:
                    tmp.unlink(missing_ok=True)
                    raise
                _fsync_dir(path.parent)
                data = new
            return {"key": key, "done": done, "changed": changed, "page_id": n.id, "root": r.id,
                    "etag": etag_of(data)}

    # ------------------------------------------------------------ Wave 2: search
    def search(self, aud: Audience, q: str, *, root_id: Optional[str] = None,
               limit: int = SEARCH_DEFAULT, with_updated: bool = False) -> dict:
        """Case-insensitive substring over titles + bodies of the audience's roots (or
        one), from the same scan + file cache as the tree. Title hits rank first, then
        root order, then path. q, titles and snippets go to the device, never a log."""
        needle = q.casefold()
        roots = [self.root(aud, root_id)] if root_id is not None else self.visible_roots(aud)
        hits: list[tuple] = []
        for ri, r in enumerate(roots):
            for n in self._scan(r).by_id.values():
                body = n.info.parsed.body if (not n.folder and n.info and n.info.parsed) else ""
                if n.info is not None and n.info.parsed is not None:
                    if n.info.folded is None:
                        n.info.folded = body.casefold()
                    fbody = n.info.folded
                else:
                    fbody = body.casefold()
                in_title = needle in n.title.casefold()
                in_body = needle in fbody
                if not (in_title or in_body):
                    continue
                hits.append((0 if in_title else 1, ri, n.rel, r.id, n, body if in_body else None, body))
        hits.sort(key=lambda h: h[:3])
        items = []
        for _, _, _, rid, n, matched, body in hits[:limit]:
            item = {"id": n.id, "root": rid, "title": n.title, "path": n.rel,
                    "snippet": snippet(matched, q) if matched is not None else snippet(_skip_title(body), None)}
            if with_updated:
                item["updated_at"] = n.updated_at  # RD-B7 /search; /wiki/search keeps its shape
            if n.folder:
                item["folder"] = True
            items.append(item)
        return {"items": items, "count": len(hits), "truncated": len(hits) > limit}

    def recent(self, aud: Audience, limit: int) -> list[dict]:
        """RD-B8: the audience's pages (not folders), most recently changed first, from
        the same scan + file cache as the tree: [{id, root, title, path, preview, updated_at}]."""
        pages = []
        for r in self.visible_roots(aud):
            for n in self._scan(r).by_id.values():
                if not n.folder:
                    pages.append((r.id, n))
        pages.sort(key=lambda x: (-(x[1].updated_at or 0), x[0], x[1].rel))
        out = []
        for rid, n in pages[:limit]:
            body = n.info.parsed.body if (n.info and n.info.parsed) else ""
            out.append({"id": n.id, "root": rid, "title": n.title, "path": n.rel,
                        "preview": snippet(_skip_title(body), None), "updated_at": n.updated_at})
        return out


_LINE_END_RE = re.compile(r"\r?\n")


def _checkbox_offset(body: str, line: int) -> int:
    """Index in `body` of the checkbox character of 0-based line `line` (lines split as
    parse_tasks splits them)."""
    start = ([0] + [m.end() for m in _LINE_END_RE.finditer(body)])[line]
    end = _LINE_END_RE.search(body, start)
    m = TASK_RE.match(body[start:end.start() if end else len(body)])
    if m is None:
        raise ValueError("not a task line")
    return start + m.start(2)


def _skip_title(body: str) -> str:
    """The body without a leading `# ` heading (it repeats the title)."""
    s = body.lstrip()
    if s.startswith("# "):
        nl = s.find("\n")
        return s[nl + 1:] if nl >= 0 else ""
    return body


def snippet(body: str, q: Optional[str], width: int = SNIPPET_MAX) -> str:
    """<= `width` chars of the body around the first match of q (whitespace collapsed),
    with an ellipsis where it was cut; the start of the body when q is None."""
    flat = re.sub(r"\s+", " ", body).strip()
    if len(flat) <= width:
        return flat
    pos = -1
    if q:
        m = re.search(re.escape(q), flat, re.IGNORECASE)
        pos = m.start() if m else flat.casefold().find(q.casefold())
    if pos < 0:
        return flat[:width - 1].rstrip() + "…"
    lead = width // 3
    start = max(0, pos - lead)
    end = start + width
    if end >= len(flat):
        end, start = len(flat), max(0, len(flat) - width)
    out = flat[start:end]
    if start > 0:
        out = "…" + out[1:]
    if end < len(flat):
        out = out[:-1] + "…"
    return out


def _move(a: Path, b: Path) -> None:
    if os.path.lexists(b):
        raise WikiError(409, "conflict", "the target exists")
    try:
        os.rename(a, b)
    except OSError as exc:
        if exc.errno != 18:  # EXDEV: another filesystem
            raise
        shutil.move(str(a), str(b))


def _float(v: Any) -> Optional[float]:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f == f and f not in (float("inf"), float("-inf")) else None


def _int(v: Any) -> Optional[int]:
    try:
        return int(str(v).strip())
    except (TypeError, ValueError):
        return None


# ------------------------------------------------------------------ todos (K15)
# The grammar is a contract shared with the app (app/src/lib/wikiTasks.ts); the case
# table lives in both test suites. Patterns are ASCII-only on purpose ([0-9], not \d).

WEEKDAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
TASK_RE = re.compile(r"^(\s*)[-*+] \[( |x|X)\] ")
MARKER_RE = re.compile(r"(^|\s)@([0-9]{4})-([0-9]{2})-([0-9]{2})(?: ([0-9]{2}):([0-9]{2}))?(!)?"
                       r"(?: every:(\S+))?\s*$")
# A tail that looks meant as a marker but isn't one (for warnings).
LOOSE_RE = re.compile(r"(^|\s)@[0-9]{4}-[0-9]{2}-[0-9]{2}\b(?:\S*|\s[0-9]{2}:[0-9]{2}\S*)(?:\severy:\S*)?\s*$")
_SPAN_RE = re.compile(r"(`+)(?!`)[^\n]*?[^`\n]\1(?!`)")
_DAY_RE = re.compile(r"^(mon|tue|wed|thu|fri|sat|sun)(?:\.\.(mon|tue|wed|thu|fri|sat|sun))?$")


def _mask_code(line: str) -> str:
    """Inline code spans blanked to spaces (same length), as the app's maskCode."""
    return _SPAN_RE.sub(lambda m: " " * len(m.group(0)), line)


def _valid_date(y: int, m: int, d: int) -> bool:
    if m < 1 or m > 12 or d < 1:
        return False
    leap = y % 4 == 0 and (y % 100 != 0 or y % 400 == 0)
    return d <= (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)[m - 1]


def parse_every(v: str) -> Optional[list[str]]:
    """None = invalid; [] = valid but not a weekday list; else Monday-first, deduped days."""
    if re.fullmatch(r"(day|weekday|week|month|year)", v) or re.fullmatch(r"[1-9][0-9]{0,3}d", v):
        return []
    days: set[str] = set()
    for part in v.split(","):
        m = _DAY_RE.match(part)
        if not m:
            return None
        a = WEEKDAYS.index(m.group(1))
        b = WEEKDAYS.index(m.group(2)) if m.group(2) else a
        if b < a:
            return None  # no wrap-around ranges (fri..mon)
        days.update(WEEKDAYS[a:b + 1])
    return [d for d in WEEKDAYS if d in days]


def _marker(text: str, masked: str):
    """(at, fields) for the end-of-line marker; "invalid"; or None."""
    m = MARKER_RE.search(masked)
    if not m:
        return "invalid" if LOOSE_RE.search(masked) else None
    lead, y, mo, d, hh, mm, bang, every = m.groups()
    if not _valid_date(int(y), int(mo), int(d)):
        return "invalid"
    if hh is not None and (int(hh) > 23 or int(mm) > 59):
        return "invalid"
    weekdays = None
    if every is not None:
        e = parse_every(every)
        if e is None:
            return "invalid"
        weekdays = e or None
    time_ = f"{hh}:{mm}" if hh is not None else None
    return m.start() + len(lead), {
        "date": f"{y}-{mo}-{d}", "time": time_, "alarm": bool(bang) and time_ is not None,
        "every": every, "weekdays": weekdays, "_bang_no_time": bool(bang) and time_ is None}


def _fenced(lines: list[str]) -> set[int]:
    out: set[int] = set()
    open_: Optional[tuple[str, int]] = None
    for i, line in enumerate(lines):
        f = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if open_ is not None:
            out.add(i)
            if f and f.group(1)[0] == open_[0] and len(f.group(1)) >= open_[1] \
                    and re.match(r"^ {0,3}[`~]+\s*$", line):
                open_ = None
        elif f:
            out.add(i)
            open_ = (f.group(1)[0], len(f.group(1)))
    return out


def task_key(page_id: str, text: str, n: int) -> str:
    return "tk_" + hashlib.sha256(f"{page_id}\n{text}\n{n}".encode("utf-8")).hexdigest()[:16]


def parse_tasks(page_id: str, body: str) -> tuple[list[dict], int]:
    """(items, warnings) for a page body; `line` is the 0-based body line."""
    lines = re.split(r"\r?\n", body)
    fenced = _fenced(lines)
    seen: dict[str, int] = {}
    items: list[dict] = []
    warnings = 0
    for i, line in enumerate(lines):
        if i in fenced:
            continue
        t = TASK_RE.match(line)
        if not t:
            continue
        masked = _mask_code(line)
        if not TASK_RE.match(masked):
            continue
        head = t.end()
        rest = line[head:]
        got = _marker(rest, masked[head:])
        fields: Optional[dict] = None
        if got == "invalid":
            warnings += 1
        elif got is not None:
            at, fields = got
            if fields.pop("_bang_no_time"):
                warnings += 1
            rest = rest[:at]
        text = re.sub(r"\s+", " ", rest).strip()
        n = seen.get(text, 0)
        seen[text] = n + 1
        items.append({
            "key": task_key(page_id, text, n), "line": i, "text": text, "done": t.group(2) != " ",
            "date": fields["date"] if fields else None, "time": fields["time"] if fields else None,
            "alarm": fields["alarm"] if fields else False, "every": fields["every"] if fields else None,
            "weekdays": fields["weekdays"] if fields else None, "indent": len(t.group(1))})
    return items, warnings


def _tasks_of(info: _File, page_id: str) -> tuple[list[dict], int]:
    got = info.tasks.get(page_id)
    if got is None:
        got = parse_tasks(page_id, info.parsed.body) if info.parsed else ([], 0)
        info.tasks[page_id] = got
    return got


# ------------------------------------------------------------------ git status

GIT_TIMEOUT_S = 5.0


async def git_dirty(path: str) -> Optional[dict]:
    """{dirty: n} = uncommitted changes (incl. untracked) under `path`, if it's inside a
    git work tree; None if it isn't (or the dir is missing). Read-only: optional locks
    off, so git never writes the index (it may run under a read-only sandbox)."""
    import asyncio

    if not os.path.isdir(path):
        return None
    env = {**os.environ, "GIT_OPTIONAL_LOCKS": "0", "GIT_TERMINAL_PROMPT": "0"}
    try:
        proc = await asyncio.create_subprocess_exec(
            "git", "-C", path, "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--", ".",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, env=env)
    except OSError:
        return None
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), GIT_TIMEOUT_S)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return {"dirty": None}
    if proc.returncode != 0:
        return None  # not a repo (128), or git refused
    fields = out.split(b"\0")
    n, i = 0, 0
    while i < len(fields):
        f = fields[i]
        if len(f) >= 3:
            n += 1
            if f[:1] in (b"R", b"C"):
                i += 1  # a rename/copy carries its source path next
        i += 1
    return {"dirty": n}


# ------------------------------------------------------------- trash housekeeping
_TRASHED_AT_RE = re.compile(r"^(\d{9,12})-")
_DURATION_RE = re.compile(r"^(\d+)([dhm])$")


def parse_duration(text: str) -> float:
    """"30d" / "12h" / "90m" -> seconds."""
    m = _DURATION_RE.match(text.strip())
    if not m or int(m.group(1)) <= 0:
        raise ValueError("duration must look like 30d, 12h or 90m")
    return int(m.group(1)) * {"d": 86400, "h": 3600, "m": 60}[m.group(2)]


@dataclass
class TrashCounts:
    entries: int = 0  # trashed items (one per delete)
    files: int = 0
    bytes: int = 0
    kept: int = 0     # entries younger than the cutoff


def purge_trash(trash: Path, older_than_s: float, *, now: Optional[float] = None,
                dry_run: bool = False) -> TrashCounts:
    """R5: remove trash entries (<trash>/<root>/<epoch>-<stem>/) trashed more than
    `older_than_s` ago. Age is the epoch prefix delete() wrote (mtime if absent).
    Symlinks are unlinked, never followed. Never runs on its own: the CLI calls it."""
    import shutil

    now = time.time() if now is None else now
    out = TrashCounts()
    if not trash.is_dir() or trash.is_symlink():
        return out
    for root_dir in sorted(trash.iterdir()):
        if root_dir.is_symlink() or not root_dir.is_dir():
            continue
        for entry in sorted(root_dir.iterdir()):
            m = _TRASHED_AT_RE.match(entry.name)
            try:
                at = float(m.group(1)) if m else entry.lstat().st_mtime
            except OSError:
                continue
            if now - at <= older_than_s:
                out.kept += 1
                continue
            files = size = 0
            if entry.is_symlink() or not entry.is_dir():
                files, size = 1, entry.lstat().st_size
            else:
                for dirpath, _dirs, names in os.walk(entry):  # os.walk does not follow links
                    for name in names:
                        try:
                            size += os.lstat(os.path.join(dirpath, name)).st_size
                        except OSError:
                            continue
                        files += 1
            if not dry_run:
                if entry.is_symlink() or not entry.is_dir():
                    entry.unlink()
                else:
                    shutil.rmtree(entry)
            out.entries += 1
            out.files += files
            out.bytes += size
    return out
