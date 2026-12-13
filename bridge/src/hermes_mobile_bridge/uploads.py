"""W2-B uploads: phone attachments stored per profile + user, outside the repo.

Layout: ``<uploads dir>/<profile>/<user>/<upload_id>/<sanitized name>``. The
upload_id is URL-safe random (24 chars), so the parent directory name maps a
history note back to its upload (the app's regex `/([A-Za-z0-9_-]{16,})/[^/]+ \\(`).
Metadata (owner, session, mime, size, name) lives in SQLite; the file name on
disk is sanitized here and never taken from the client verbatim.

The type is SNIFFED from the bytes, and nothing is refused for its type (ANYFILE):
- image: the bytes sniff as PNG/JPEG/GIF/WebP/HEIC/HEIF and the declared type is any
  image/*, application/octet-stream or empty (U1: the picker re-encodes). Stored as
  the sniffed type.
- pdf: sniffed PDF, declared application/pdf, octet-stream or empty.
- archive: a ZIP container (PK\x03\x04, PK\x05\x06, PK\x07\x08). The mime is the
  declared one when it is a known ZIP-family type (docx/xlsx/pptx, odt/ods/odp,
  epub, apk, jar), else application/zip.
- text: any declared text/* (html, xml, javascript and css included) that is UTF-8
  without NULs. The declared type is stored as metadata only.
- file: everything else, stored as application/octet-stream.
What the bridge SERVES depends on the kind only, never the declared type: see the
invariant on app.py's /u route (image inline as its sniffed type, pdf inline,
text always text/plain inline, archive/file an octet-stream attachment).
A declared type that disagrees with the bytes logs both types (metadata only).
Nothing here logs a file name or content.
"""

from __future__ import annotations

import logging
import os
import re
import secrets
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

log = logging.getLogger("hermes_mobile_bridge.uploads")

MAX_BYTES = 50 * 1024 * 1024
UPLOAD_ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
NAME_MAX = 100

# Sniffed type -> (kind, canonical extensions; the first is the default).
TYPES: dict[str, tuple[str, tuple[str, ...]]] = {
    "image/png": ("image", (".png",)),
    "image/jpeg": ("image", (".jpg", ".jpeg")),
    "image/gif": ("image", (".gif",)),
    "image/webp": ("image", (".webp",)),
    "image/heic": ("image", (".heic",)),
    "image/heif": ("image", (".heif", ".heic")),
    "application/pdf": ("pdf", (".pdf",)),
    "text/plain": ("text", (".txt",)),
}
_IMAGE_EXTS = {e for kind, exts in TYPES.values() if kind == "image" for e in exts} | {".jpe", ".heics"}
# Declared types accepted as the same thing as the sniffed one.
ALIASES = {"image/jpg": "image/jpeg", "image/pjpeg": "image/jpeg", "image/heic-sequence": "image/heic",
           "image/heif-sequence": "image/heif"}
HEIC_BRANDS = {b"heic", b"heix", b"heim", b"heis", b"hevc", b"hevx"}
HEIF_BRANDS = {b"mif1", b"msf1", b"heif"}
ZIP_MAGIC = (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")
# Declared ZIP-family types kept as the stored mime -> their extensions (first = default).
ZIP_FAMILY: dict[str, tuple[str, ...]] = {
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": (".docx",),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": (".xlsx",),
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": (".pptx",),
    "application/vnd.oasis.opendocument.text": (".odt",),
    "application/vnd.oasis.opendocument.spreadsheet": (".ods",),
    "application/vnd.oasis.opendocument.presentation": (".odp",),
    "application/epub+zip": (".epub",),
    "application/vnd.android.package-archive": (".apk",),
    "application/java-archive": (".jar",),
    "application/zip": (".zip",),
}
ZIP_ALIASES = {"application/x-zip-compressed": "application/zip", "application/x-zip": "application/zip",
               "application/x-java-archive": "application/java-archive"}
_ZIP_EXTS = {e for exts in ZIP_FAMILY.values() for e in exts}
OCTET = "application/octet-stream"
KINDS = ("image", "pdf", "archive", "text", "file")
_EXT_RE = re.compile(r"\.[a-z0-9]{1,10}")
TOKEN_RE = re.compile(r"^[a-z0-9][a-z0-9.+-]{0,126}$")
# Declared types an image or a PDF may arrive under besides its own (U1).
GENERIC_DECLARED = {"", "application/octet-stream"}
_LOGGABLE_MIME_RE = re.compile(r"^[a-z0-9][a-z0-9.+-]{0,62}/[a-z0-9][a-z0-9.+-]{0,62}$")


class UploadError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def sniff(head: bytes) -> Optional[str]:
    """The binary type these leading bytes prove, or None (maybe text, maybe junk)."""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in HEIC_BRANDS:
            return "image/heic"
        if brand in HEIF_BRANDS:
            return "image/heif"
        return None  # mp4/mov and friends: not allowed
    if head.startswith(b"%PDF-"):
        return "application/pdf"
    return None


def is_text(data: bytes) -> bool:
    if b"\x00" in data:
        return False
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return False
    return True


def _loggable(mime: str) -> str:
    return mime if _LOGGABLE_MIME_RE.match(mime) else ("-" if not mime else "<invalid>")


def _mismatch(decl: str, found: Optional[str]) -> None:
    # Types only (never the file name or bytes); a client-sent value that isn't
    # MIME-shaped is replaced, so the log can't be stuffed with arbitrary text.
    log.info("upload type mismatch declared=%s sniffed=%s", _loggable(decl), found or "-")


def classify(declared: Optional[str], data: bytes) -> tuple[str, str]:
    """(mime, kind) for an upload; never refuses on type (see the module doc)."""
    decl = (declared or "").split(";", 1)[0].strip().lower()
    decl = ALIASES.get(decl, ZIP_ALIASES.get(decl, decl))
    found = sniff(data[:64])
    if found is not None:
        kind = TYPES[found][0]
        same = decl == found or {decl, found} == {"image/heic", "image/heif"}
        loose = decl in GENERIC_DECLARED or (kind == "image" and decl.startswith("image/"))
        if same or loose:
            return found, kind
        _mismatch(decl, found)
        return OCTET, "file"
    if data[:4] in ZIP_MAGIC:
        return (decl if decl in ZIP_FAMILY else "application/zip"), "archive"
    if decl.startswith("text/") and TOKEN_RE.match(decl[5:]):
        if is_text(data):
            return decl, "text"
        _mismatch(decl, None)
    return OCTET, "file"


def sanitize_name(raw: Optional[str], mime: str) -> str:
    """A safe display + on-disk name: basename only, [A-Za-z0-9._-], no leading dot,
    with an extension that fits the stored type (image/pdf: the sniffed one; archive:
    a ZIP-family one, else the mime's default; text: its own, else .txt; file: its
    own when [a-z0-9]{1,10}, else none)."""
    base = (raw or "").replace("\\", "/").rsplit("/", 1)[-1]
    base = re.sub(r"[^A-Za-z0-9._-]+", "_", base).strip("._-")
    base = re.sub(r"\.{2,}", ".", base)
    stem, dot, ext = base.rpartition(".")
    if not dot:
        stem, ext = base, ""
    ext = "." + ext.lower() if ext else ""
    valid_ext = bool(ext) and bool(_EXT_RE.fullmatch(ext))
    if mime in TYPES and TYPES[mime][0] != "text":
        allowed = TYPES[mime][1]
        if ext not in allowed:
            # U1: another image type's extension (a re-encoded IMG_1.heic) is swapped
            # for the sniffed one; anything else is kept in the stem (image.exe.png).
            swap = ext in _IMAGE_EXTS and TYPES[mime][0] == "image"
            stem, ext = (stem if swap else (base if base else "")), allowed[0]
    elif mime in ZIP_FAMILY:
        if ext not in _ZIP_EXTS:
            stem, ext = (base if base else ""), ZIP_FAMILY[mime][0]
    elif mime.startswith("text/"):
        if not valid_ext:
            stem, ext = (base if base else ""), ".txt"
    elif not valid_ext:
        stem, ext = (base if base else ""), ""
    stem = stem.strip("._-") or "upload"
    return stem[:NAME_MAX - len(ext)] + ext


def human_note(path: Path, mime: str, size: int) -> str:
    return f"Attached: {path} ({mime}, {size} B)"


@dataclass(frozen=True)
class Saved:
    upload_id: str
    path: Path
    name: str


class UploadStore:
    """Files only; SQLite rows are the Store's. base None = uploads disabled."""

    def __init__(self, base_dir: Optional[str]):
        self.base = Path(base_dir).expanduser().resolve() if base_dir else None

    @property
    def enabled(self) -> bool:
        return self.base is not None

    def _user_dir(self, profile: str, user: str) -> Path:
        assert self.base is not None
        # profile and user names are validated by db.PROFILE_RE / NAME_RE.
        if "/" in profile or "/" in user or profile.startswith(".") or user.startswith("."):
            raise UploadError(400, "invalid_request", "bad owner")
        return self.base / profile / user

    def save(self, profile: str, user: str, name: str, data: bytes) -> Saved:
        if self.base is None:
            raise UploadError(503, "uploads_unavailable", "uploads are disabled on this bridge")
        upload_id = secrets.token_urlsafe(18)  # 24 chars of [A-Za-z0-9_-]
        d = self._user_dir(profile, user) / upload_id
        try:
            d.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            d.mkdir(mode=0o700)
            path = d / name
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(data)
        except OSError as exc:
            shutil.rmtree(d, ignore_errors=True)
            raise UploadError(503, "uploads_unavailable", "could not store the upload") from exc
        return Saved(upload_id, path, name)

    def path_for(self, profile: str, user: str, upload_id: str, name: str) -> Optional[Path]:
        """The stored file, if it still exists and is a regular file inside the user's dir."""
        if self.base is None or not UPLOAD_ID_RE.match(upload_id):
            return None
        root = self._user_dir(profile, user)
        p = root / upload_id / name
        try:
            real = p.resolve(strict=True)
            real.relative_to(root.resolve(strict=True))
        except (OSError, ValueError):
            return None
        return real if real.is_file() and not p.is_symlink() else None

    def delete(self, profile: str, user: str, upload_id: str) -> None:
        if self.base is None or not UPLOAD_ID_RE.match(upload_id):
            return
        d = self._user_dir(profile, user) / upload_id
        if d.is_dir() and not d.is_symlink():
            shutil.rmtree(d, ignore_errors=True)
