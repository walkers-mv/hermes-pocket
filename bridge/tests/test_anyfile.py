"""ANYFILE: any file can be uploaded. The bytes are sniffed into image|pdf|archive|text|file;
nothing is refused for its type. Serving follows the kind only: image inline as its sniffed
raster type, pdf inline as application/pdf, text inline as text/plain, archive/file as an
octet-stream attachment, so uploaded HTML/JS/XML/SVG cannot execute on the bridge origin."""

from __future__ import annotations

import io
import logging
import re
import zipfile

import pytest

from conftest import auth
from test_w2b import APP_NOTE_RE, JPEG, PNG, app, bridge, cache_file, files_under, hermes, run_starts, settings, \
    upload, uploads_dir  # noqa: F401 - fixtures
from hermes_mobile_bridge import uploads

pytestmark = pytest.mark.anyio

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
SECRET_NAME = "SECRET-NAME-payroll"
SECRET_BODY = b"SECRET-BODY-7f3a"


def zip_bytes(name: str = "word/document.xml", body: bytes = b"<w:document/>") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr(name, body)
    return buf.getvalue()


ZIP = zip_bytes()


def assert_inline(f, data: bytes, ctype: str) -> None:
    assert f.status_code == 200 and f.content == data
    assert f.headers["content-type"] == ctype
    assert f.headers["content-disposition"] == "inline"
    assert f.headers["x-content-type-options"] == "nosniff"
    assert "sandbox" in f.headers["content-security-policy"]


def assert_inert(f, data: bytes, name: str) -> None:
    assert f.status_code == 200 and f.content == data
    assert f.headers["content-type"] == "application/octet-stream"
    assert f.headers["content-disposition"] == f'attachment; filename="{name}"'
    assert f.headers["x-content-type-options"] == "nosniff"
    assert "sandbox" in f.headers["content-security-policy"]


# ------------------------------------------------------------------ classify
@pytest.mark.parametrize("declared,data,want", [
    (DOCX, ZIP, (DOCX, "archive")),
    ("application/zip", ZIP, ("application/zip", "archive")),
    ("application/x-zip-compressed", ZIP, ("application/zip", "archive")),
    ("application/epub+zip", ZIP, ("application/epub+zip", "archive")),
    ("application/vnd.android.package-archive", ZIP, ("application/vnd.android.package-archive", "archive")),
    ("", ZIP, ("application/zip", "archive")),
    ("text/plain", ZIP, ("application/zip", "archive")),        # a zip is a zip whatever it says
    ("application/zip", b"PK\x05\x06" + b"\x00" * 18, ("application/zip", "archive")),  # empty zip
    ("application/zip", b"PK\x07\x08" + b"\x00" * 12, ("application/zip", "archive")),  # spanned
    ("text/html", b"<html><script>1</script></html>", ("text/html", "text")),
    ("text/javascript", b"alert(1)", ("text/javascript", "text")),
    ("text/css; charset=utf-8", b"a{}", ("text/css", "text")),
    ("text/xml", b"<a/>", ("text/xml", "text")),
    ("application/x-sqlite3", b"SQLite format 3\x00", ("application/octet-stream", "file")),
    ("image/svg+xml", b"<svg/>", ("application/octet-stream", "file")),
    ("image/heic", JPEG, ("image/jpeg", "image")),             # a mislabeled image is still an image
    ("text/plain", b"abc\x00def", ("application/octet-stream", "file")),      # NUL: not text
    ("text/csv", b"caf\xe9,1\n", ("application/octet-stream", "file")),      # latin-1, not UTF-8
])
def test_classify(declared, data, want):
    assert uploads.classify(declared, data) == want


@pytest.mark.parametrize("raw,mime,want", [
    ("Report.DOCX", DOCX, "Report.docx"),
    ("report", DOCX, "report.docx"),
    ("bundle.zip", "application/zip", "bundle.zip"),
    ("app.jar", "application/zip", "app.jar"),                  # a ZIP-family extension is kept
    ("weird.exe", "application/zip", "weird.exe.zip"),
    ("page.html", "text/html", "page.html"),
    ("data.csv", "text/csv", "data.csv"),
    ("blob.bin", "application/octet-stream", "blob.bin"),
    ("db.sqlite3", "application/octet-stream", "db.sqlite3"),
    ("noext", "application/octet-stream", "noext"),
    ("x.thisisfartoolong", "application/octet-stream", "x.thisisfartoolong"),  # no valid ext: none added
    ("../../etc/x.bin", "application/octet-stream", "x.bin"),
])
def test_sanitize_name(raw, mime, want):
    assert uploads.sanitize_name(raw, mime) == want


# ---------------------------------------------------------------- end to end
async def test_zip_declared_as_docx_is_an_archive_with_its_extension(client, pair_device, uploads_dir):
    r = await upload(client, await pair_device(), data=ZIP, name="Quarterly Report.docx", mime=DOCX)
    assert r.status_code == 201, r.text
    body = r.json()
    assert (body["kind"], body["mime"], body["name"]) == ("archive", DOCX, "Quarterly_Report.docx")
    assert_inert(await client.get(body["url"]), ZIP, "Quarterly_Report.docx")


async def test_plain_zip_is_an_archive(client, pair_device):
    r = await upload(client, await pair_device(), data=ZIP, name="site.zip", mime="application/zip")
    assert r.status_code == 201
    assert (r.json()["kind"], r.json()["mime"], r.json()["name"]) == ("archive", "application/zip", "site.zip")
    assert_inert(await client.get(r.json()["url"]), ZIP, "site.zip")


async def test_html_is_accepted_and_served_inert(client, pair_device):
    page = b"<!doctype html><script>fetch('/sessions')</script>"
    r = await upload(client, await pair_device(), data=page, name="index.html", mime="text/html")
    assert r.status_code == 201
    assert (r.json()["kind"], r.json()["mime"], r.json()["name"]) == ("text", "text/html", "index.html")
    assert_inline(await client.get(r.json()["url"]), page, "text/plain; charset=utf-8")  # stored html, served plain


async def test_misencoded_text_is_a_file_with_its_extension(client, pair_device):
    r = await upload(client, await pair_device(), data=b"caf\xe9,1\n", name="old.csv", mime="text/csv")
    assert r.status_code == 201
    assert (r.json()["kind"], r.json()["mime"], r.json()["name"]) == ("file", "application/octet-stream", "old.csv")
    assert_inert(await client.get(r.json()["url"]), b"caf\xe9,1\n", "old.csv")


async def test_pdf_is_served_inline_as_pdf(client, pair_device):
    from test_w2b import PDF
    r = await upload(client, await pair_device(), data=PDF, name="r.pdf", mime="application/pdf")
    assert (r.json()["kind"], r.json()["mime"]) == ("pdf", "application/pdf")
    assert_inline(await client.get(r.json()["url"]), PDF, "application/pdf")


async def test_unknown_binary_is_accepted_as_octet_stream(client, pair_device):
    blob = bytes(range(256)) * 4
    r = await upload(client, await pair_device(), data=blob, name="firmware.bin", mime="application/x-custom")
    assert r.status_code == 201
    assert (r.json()["kind"], r.json()["mime"], r.json()["name"]) == ("file", "application/octet-stream",
                                                                       "firmware.bin")
    assert_inert(await client.get(r.json()["url"]), blob, "firmware.bin")


async def test_mislabeled_image_is_still_an_inline_image(client, pair_device):
    r = await upload(client, await pair_device(), data=JPEG, name="IMG_1.HEIC", mime="image/heic")
    assert (r.json()["kind"], r.json()["mime"], r.json()["name"]) == ("image", "image/jpeg", "IMG_1.jpg")
    f = await client.get(r.json()["url"])
    assert f.headers["content-type"] == "image/jpeg" and f.headers["content-disposition"] == "inline"
    assert f.headers["x-content-type-options"] == "nosniff"


@pytest.mark.parametrize("data,name,mime,kind", [
    (b"<html><script>1</script></html>", "a.html", "text/html", "text"),
    (b"plain words", "a.txt", "text/plain", "text"),
    (b"alert(1)", "a.js", "text/javascript", "text"),
    (b"%PDF-1.7\n1 0 obj <<>> endobj\n", "a.pdf", "application/pdf", "pdf"),
    (b"<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>", "a.svg", "image/svg+xml", "file"),
    (b"<?xml version='1.0'?><x/>", "a.xml", "application/xml", "file"),
    (b"<html></html>", "a.png", "image/png", "file"),           # HTML pretending to be an image
    (ZIP, "a.zip", "application/zip", "archive"),
    (ZIP, "a.html", "text/html", "archive"),
    (bytes(range(256)), "a.bin", "application/x-unknown", "file"),
    (PNG, "a.html", "text/html", "file"),                       # an image declared as HTML: not inline
])
async def test_invariant_no_upload_is_ever_served_executable(client, pair_device, data, name, mime, kind):
    """INVARIANT: no upload is ever served as a type that can execute script on the bridge
    origin: html/js/svg/xml -> text/plain (or octet-stream when not declared text);
    images inline only as their sniffed image type (next test); pdf -> application/pdf;
    everything unknown -> octet-stream attachment. Never HTML, JS, XML or SVG."""
    r = await upload(client, await pair_device(), data=data, name=name, mime=mime)
    assert r.status_code == 201 and r.json()["kind"] == kind
    f = await client.get(r.json()["url"])
    assert not re.search(r"html|xml|svg|javascript|ecmascript", f.headers["content-type"])
    if kind == "pdf":
        assert_inline(f, data, "application/pdf")
    elif kind == "text":
        assert_inline(f, data, "text/plain; charset=utf-8")
    else:
        assert_inert(f, data, r.json()["name"])


@pytest.mark.parametrize("data,name,mime", [(PNG, "a.png", "image/png"), (JPEG, "b.heic", "image/heic")])
async def test_invariant_only_images_are_inline(client, pair_device, data, name, mime):
    r = await upload(client, await pair_device(), data=data, name=name, mime=mime)
    f = await client.get(r.json()["url"])
    assert r.json()["kind"] == "image" and f.headers["content-type"] == r.json()["mime"]
    assert f.headers["content-type"] in uploads.TYPES and f.headers["content-type"].startswith("image/")
    assert f.headers["content-disposition"] == "inline"
    assert f.headers["x-content-type-options"] == "nosniff" and "sandbox" in f.headers["content-security-policy"]


async def test_empty_body_is_still_400(client, pair_device, uploads_dir):
    r = await upload(client, await pair_device(), data=b"", name="x.zip", mime="application/zip")
    assert r.status_code == 400 and r.json()["error"]["code"] == "empty_upload"
    assert files_under(uploads_dir) == []


async def test_zip_attachment_note_format_is_unchanged(client, fake, pair_device, uploads_dir):
    token = await pair_device()
    up = (await upload(client, token, data=ZIP, name="site.zip", mime="application/zip")).json()
    r = await client.post("/sessions/s1/messages", headers=auth(token),
                          json={"message": "unpack this", "attachments": [up["upload_id"]]})
    assert r.status_code == 200
    path = (uploads_dir / "default" / "alice" / up["upload_id"] / "site.zip").resolve()
    note = run_starts(fake)[0]["json"]["input"]
    assert note == f"unpack this\n\nAttached: {path} (application/zip, {len(ZIP)} B)"
    assert APP_NOTE_RE.search(note).group(1) == up["upload_id"]


# --------------------------------------------------------------------- health
async def test_health_reports_the_upload_cap_and_kinds(client, pair_device, settings):
    r = await client.get("/health", headers=auth(await pair_device()))
    assert r.json()["uploads"] == {"max_bytes": settings.upload_max_bytes,
                                   "kinds": ["image", "pdf", "archive", "text", "file"]}


async def test_default_cap_is_50_mb_and_env_configurable(monkeypatch):
    from hermes_mobile_bridge.config import Settings
    assert Settings().upload_max_bytes == 50 * 1024 * 1024
    monkeypatch.setenv("HERMES_MOBILE_UPLOAD_MAX_BYTES", "1234")
    assert Settings.from_env().upload_max_bytes == 1234


# ---------------------------------------------------------------- redaction
async def test_any_file_upload_logs_carry_no_name_or_content(client, pair_device, caplog):
    caplog.set_level(logging.DEBUG)
    token = await pair_device()
    for data, ext, mime in ((zip_bytes(SECRET_NAME + ".txt", SECRET_BODY), ".zip", "application/zip"),
                            (SECRET_BODY + b"<html>", ".html", "text/html"),
                            (b"\x00" + SECRET_BODY, ".bin", "application/x-whatever"),
                            (SECRET_BODY, ".png", "image/png")):               # mismatch path logs too
        r = await upload(client, token, data=data, name=SECRET_NAME + ext, mime=mime)
        assert r.status_code == 201
        await client.get(r.json()["url"])
    text = "\n".join(r.getMessage() for r in caplog.records
                     if not (r.name == "httpx" and "http://bridge/" in r.getMessage()))
    assert "upload created" in text and "kind=archive" in text and "kind=file" in text
    assert "SECRET-NAME" not in text and "SECRET-BODY" not in text and "payroll" not in text
