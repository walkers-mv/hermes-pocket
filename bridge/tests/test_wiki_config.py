"""WIKI1 task 1: HERMES_MOBILE_WIKI_ROOTS (Revision 2: roots in place)."""

from __future__ import annotations

import json
import os

import pytest

from hermes_mobile_bridge.config import Settings
from hermes_mobile_bridge.wiki import RootConfig, parse_roots


def test_unset_disables_the_wiki(monkeypatch, tmp_path):
    # F9: no default roots. A stranger's ~/notes must never become phone-editable by accident.
    monkeypatch.delenv("HERMES_MOBILE_WIKI_ROOTS", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    (tmp_path / "notes").mkdir()
    assert Settings.from_env().wiki_roots == ()
    assert parse_roots(None) == ()


def test_empty_disables_the_wiki(monkeypatch):
    monkeypatch.setenv("HERMES_MOBILE_WIKI_ROOTS", "")
    assert Settings.from_env().wiki_roots == ()


def test_json_list_is_parsed_and_tilde_expanded(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    raw = json.dumps([{"id": "notes", "path": "~/n", "owned": True},
                      {"id": "family", "path": str(tmp_path / "f"), "scope": "household", "title": "Family"},
                      {"id": "ro", "path": "~/ro", "writable": False, "profile": "work"}])
    roots = parse_roots(raw)
    assert roots == (
        RootConfig(id="notes", path=str(tmp_path / "n"), scope="personal", profile="default",
                   writable=True, owned=True, title=None),
        RootConfig(id="family", path=str(tmp_path / "f"), scope="household", profile="default",
                   writable=True, owned=False, title="Family"),
        RootConfig(id="ro", path=str(tmp_path / "ro"), scope="personal", profile="work",
                   writable=False, owned=False, title=None),
    )


@pytest.mark.parametrize("raw", [
    "not json",
    json.dumps({"id": "x", "path": "/x"}),                                   # not a list
    json.dumps([{"path": "/x"}]),                                            # no id
    json.dumps([{"id": "Bad Id", "path": "/x"}]),                            # id shape
    json.dumps([{"id": "a", "path": "rel/x"}]),                              # relative path
    json.dumps([{"id": "a", "path": "/x", "scope": "team"}]),                # scope
    json.dumps([{"id": "a", "path": "/x"}, {"id": "a", "path": "/y"}]),      # duplicate id
    json.dumps([{"id": "a", "path": "/x"}, {"id": "b", "path": "/x/y"}]),    # nested roots
    json.dumps([{"id": "a", "path": "/x", "owned": True, "writable": False}]),  # owned must be writable
    json.dumps([{"id": "a", "path": "/x", "colour": "red"}]),                # unknown key
])
def test_bad_config_fails_loudly(raw):
    with pytest.raises(ValueError):
        parse_roots(raw)


def test_settings_default_is_disabled():
    # Tests build Settings directly: no wiki unless a test asks for one.
    assert Settings().wiki_roots == ()


DEPLOY = os.path.join(os.path.dirname(__file__), "..", "deploy")


def test_user_unit_grants_no_personal_folders():
    # F9: the template has no ReadWritePaths for personal folders, only a commented example.
    with open(os.path.join(DEPLOY, "hermes-mobile-bridge.user.service")) as f:
        raw = f.read()
    lines = [ln.strip() for ln in raw.splitlines() if ln.strip().startswith("ReadWritePaths=")]
    allowed = ("%h/.local/share/hermes-mobile", "%h/.hermes")
    for ln in lines:
        path = ln.split("=", 1)[1].lstrip("-")
        assert path.startswith(allowed), ln
    assert not any(word in ln for ln in lines for word in ("notes", "recipes", "writing", "wiki"))
    assert "#ReadWritePaths=-%h/notes" in raw  # the example to copy
    assert "/home/" not in raw  # %h, never a hardcoded home


def test_system_unit_disables_the_wiki():
    with open(os.path.join(DEPLOY, "hermes-mobile-bridge.service")) as f:
        text = f.read()
    assert "\nEnvironment=HERMES_MOBILE_WIKI_ROOTS=\n" in text and "ProtectHome=yes" in text
