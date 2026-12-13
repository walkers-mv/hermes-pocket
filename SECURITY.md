# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub's
[private vulnerability reporting](https://github.com/walkers-mv/hermes-pocket/security/advisories/new),
not through public issues. Include steps to reproduce and the version or commit.
You should get a reply within a week.

## Threat model in brief

Hermes Pocket gives a phone remote control of an AI agent that can run commands on
your machine. Deploy it with that in mind.

- **Network.** The bridge has no TLS of its own and is meant to be reachable only
  over a private network: Tailscale (`hermes-mobile serve` binds to your Tailscale
  address and refuses others unless you pass `--allow-non-tailscale`). For HTTPS to
  the phone, use `tailscale serve` or a TLS reverse proxy you control. Never expose
  the bridge or the Hermes API server to the public internet.
- **Devices.** Each paired device holds a random bearer token (stored on the phone
  in the Android Keystore-backed SecureStore, and on the server only as a SHA-256
  hash). Anyone with a paired phone can talk to your agent as that user. Revoke lost
  devices with `hermes-mobile devices revoke <id>`. Unpairing in the app also
  revokes the token on the bridge.
- **Admin.** Only admin users can change approval rules, turn on kanban dispatch or
  revoke other users' devices. The first user paired is the admin.
- **Agent output is untrusted.** Chat Markdown doesn't load remote images, and links
  ask for confirmation before opening. HTML artifacts render in a sandboxed WebView
  with no network access and no JS bridge. Actions an artifact requests (copy,
  prefill) need your confirmation. Still treat agent output, and anything the agent
  read from the web, as potentially hostile (prompt injection).
- **On-box integrations.** `POST /internal/notify` is served only on the loopback
  internal listener (`--internal-port`). Set `HERMES_MOBILE_INTERNAL_TOKEN` if other
  local users share the machine.
- **Secrets.** The Hermes API key is read from the environment or a systemd
  credential and is never written to disk by the bridge. Logs record metadata only,
  and URL tokens are redacted.

The full pre-release review, with each finding and its status, is in
[`docs/SECURITY-REVIEW.md`](docs/SECURITY-REVIEW.md).
