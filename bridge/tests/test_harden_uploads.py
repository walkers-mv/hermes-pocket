"""HARDEN U1: the phone's picker re-encodes, so an image's declared type can be the
original's while the bytes are JPEG. The sniffed type is stored and served."""

from __future__ import annotations

import logging

import pytest

from conftest import auth
from test_w2b import HEIC, JPEG, PDF, PNG, app, bridge, cache_file, files_under, hermes, settings, upload, \
    uploads_dir  # noqa: F401 - fixtures
from hermes_mobile_bridge import uploads
from hermes_mobile_bridge.uploads import UploadError

pytestmark = pytest.mark.anyio


@pytest.mark.parametrize("declared,data,want", [
    ("image/heic", JPEG, "image/jpeg"),
    ("image/png", JPEG, "image/jpeg"),
    ("image/jpeg", PNG, "image/png"),
    ("image/webp", HEIC, "image/heic"),
    ("application/octet-stream", JPEG, "image/jpeg"),
    ("", JPEG, "image/jpeg"),
    (None, PNG, "image/png"),
    ("application/octet-stream", PDF, "application/pdf"),
    ("", PDF, "application/pdf"),
    ("application/pdf", PDF, "application/pdf"),
])
def test_u1_classify_accepts_and_returns_the_sniffed_type(declared, data, want):
    assert uploads.classify(declared, data)[0] == want


@pytest.mark.parametrize("declared,data,want", [
    # ANYFILE: a type disagreement is no longer refused; it is stored as an inert file.
    ("text/html", JPEG, ("application/octet-stream", "file")),
    ("text/html", PDF, ("application/octet-stream", "file")),
    ("text/html", b"<html></html>", ("text/html", "text")),
    ("application/pdf", JPEG, ("application/octet-stream", "file")),
    ("text/plain", PNG, ("application/octet-stream", "file")),
    ("image/png", PDF, ("application/octet-stream", "file")),
    ("application/zip", PDF, ("application/octet-stream", "file")),
    ("application/octet-stream", b"PK\x03\x04 unknown binary", ("application/zip", "archive")),
    ("image/jpeg", b"PK\x03\x04 unknown binary", ("application/zip", "archive")),
])
def test_u1_classify_no_longer_refuses_a_mismatch(declared, data, want):
    assert uploads.classify(declared, data) == want


async def test_u1_heic_declared_jpeg_bytes_is_stored_and_served_as_jpeg(client, pair_device):
    token = await pair_device()
    r = await upload(client, token, data=JPEG, name="IMG_0001.HEIC", mime="image/heic")
    assert r.status_code == 201, r.text
    assert r.json()["mime"] == "image/jpeg" and r.json()["name"].endswith(".jpg")
    f = await client.get(r.json()["url"])
    assert f.status_code == 200 and f.headers["content-type"].startswith("image/jpeg")


async def test_u1_png_declared_jpeg_bytes_and_octet_stream_pdf_are_accepted(client, pair_device):
    token = await pair_device()
    r = await upload(client, token, data=JPEG, name="shot.png", mime="image/png")
    assert r.status_code == 201 and r.json()["mime"] == "image/jpeg"
    r = await upload(client, token, data=PDF, name="doc.pdf", mime="application/octet-stream")
    assert r.status_code == 201 and r.json()["mime"] == "application/pdf"


async def test_u1_jpeg_declared_html_is_stored_as_an_inert_file(client, pair_device, uploads_dir):
    r = await upload(client, await pair_device(), data=JPEG, name="x.html", mime="text/html")
    assert r.status_code == 201 and (r.json()["kind"], r.json()["mime"]) == ("file", "application/octet-stream")
    f = await client.get(r.json()["url"])  # never served as HTML (nor as the JPEG it is)
    assert f.headers["content-type"] == "application/octet-stream"
    assert f.headers["content-disposition"].startswith("attachment")


async def test_u1_mismatch_logs_types_only(client, pair_device, caplog):
    caplog.set_level(logging.INFO)
    r = await upload(client, await pair_device(), data=PDF, name="SECRET-NAME-holiday.png", mime="image/png")
    assert r.status_code == 201
    lines = [m for m in caplog.messages if "upload type mismatch" in m]
    assert lines == ["upload type mismatch declared=image/png sniffed=application/pdf"]
    assert "SECRET-NAME" not in caplog.text and "%PDF" not in caplog.text


def test_u1_junk_declared_type_is_not_logged_verbatim(caplog):
    caplog.set_level(logging.INFO)
    assert uploads.classify("text/plain" + "x" * 300 + " evil\nline", b"\x00\xff") == \
        ("application/octet-stream", "file")
    uploads.classify("x" * 300 + " evil\nline", PNG)
    assert "evil" not in caplog.text and "declared=<invalid> sniffed=image/png" in caplog.text


@pytest.mark.parametrize("picked_name,picked_mime", [("IMG_20261128_155701.heic", "image/heic"),
                                                      ("Screenshot_20261128.png", "image/png"),
                                                      ("IMG_20261128_155701.HEIC", "image/heif")])
async def test_u1_gallery_pick_reencoded_to_jpeg_is_accepted_as_jpg_on_disk(client, pair_device, uploads_dir,
                                                                             picked_name, picked_mime):
    """the owner's repro: launchImageLibraryAsync(quality 0.8) re-encodes to JPEG, but the
    asset keeps the original's mimeType and fileName (Composer.tsx sends both)."""
    r = await upload(client, await pair_device(), data=JPEG, name=picked_name, mime=picked_mime)
    assert r.status_code == 201, r.text
    body = r.json()
    stem = picked_name.rsplit(".", 1)[0]
    assert body["mime"] == "image/jpeg" and body["kind"] == "image" and body["name"] == stem + ".jpg"
    on_disk = files_under(uploads_dir)
    assert len(on_disk) == 1 and on_disk[0].endswith("/" + stem + ".jpg")
    assert ".heic" not in on_disk[0].lower() and ".png" not in on_disk[0]
    f = await client.get(body["url"])
    assert f.headers["content-type"].startswith("image/jpeg") and f.content == JPEG


def test_u1_non_image_extension_is_still_kept_in_the_stem():
    assert uploads.sanitize_name("image.exe", "image/png") == "image.exe.png"
    assert uploads.sanitize_name("photo.heic", "image/jpeg") == "photo.jpg"
    assert uploads.sanitize_name("doc.png", "application/pdf") == "doc.png.pdf"
