import re

from hermes_mobile_bridge.cli import main
from hermes_mobile_bridge.db import Store


def test_pair_list_revoke(tmp_path, monkeypatch, capsys):
    db = str(tmp_path / "cli.db")
    monkeypatch.setenv("HERMES_MOBILE_DB", db)
    assert main(["pair", "--user", "alice"]) == 0
    out = capsys.readouterr().out
    code = re.search(r": ([A-Z0-9]{10})\n", out).group(1)
    assert "expires in 10 min" in out

    s = Store(db)
    device_id, _token, _user = s.redeem_pair_code(code, "pixel")
    assert s.redeem_pair_code(code, "again") is None
    s.close()

    assert main(["devices", "list"]) == 0
    out = capsys.readouterr().out
    assert "pixel" in out and "active" in out

    assert main(["devices", "revoke", str(device_id)]) == 0
    assert main(["devices", "revoke", str(device_id)]) == 1
    capsys.readouterr()
    main(["devices", "list"])
    assert "revoked" in capsys.readouterr().out


def test_pair_refuses_profile_remap(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_MOBILE_DB", str(tmp_path / "cli.db"))
    assert main(["pair", "--user", "guest", "--profile", "guest"]) == 0
    assert main(["pair", "--user", "guest", "--profile", "default"]) == 2


def test_serve_refuses_wildcard(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_MOBILE_DB", str(tmp_path / "cli.db"))
    assert main(["serve", "--host", "0.0.0.0"]) == 2
    assert main(["serve", "--host", "192.168.1.5"]) == 2


def test_api_key_from_systemd_credential(tmp_path, monkeypatch):
    from hermes_mobile_bridge.config import Settings

    (tmp_path / "hermes_api_key").write_text("cred-key-0123456789abcdef\n")
    monkeypatch.delenv("HERMES_API_KEY", raising=False)
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(tmp_path))
    assert Settings.from_env().hermes_api_key == "cred-key-0123456789abcdef"
    monkeypatch.setenv("HERMES_API_KEY", "env-wins-0123456789")
    assert Settings.from_env().hermes_api_key == "env-wins-0123456789"


def test_serve_internal_port_must_differ_on_loopback(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("HERMES_MOBILE_DB", str(tmp_path / "b.db"))
    from hermes_mobile_bridge.cli import main as cli_main
    assert cli_main(["serve", "--host", "127.0.0.1", "--port", "18999", "--internal-port", "18999"]) == 2
    assert "--internal-port must differ" in capsys.readouterr().err
