# Release-pinned deploys: one-time setup

`deploy/deploy.sh` runs the bridge from a separate **live worktree** that only moves
to tested, tagged commits. Your working checkout can change freely without touching
the running service.

```
~/hermes-pocket          working checkout (git pull here)
~/hermes-pocket-live     live worktree, detached at a deploy-* tag, has its own bridge/.venv
```

## 1. Local deploy settings (outside the repo)

`deploy.sh` reads `~/.config/hermes-mobile/deploy.env` if it exists (override the
path with `HM_DEPLOY_ENV`). For example:

```sh
HM_SOURCE_REPO=$HOME/hermes-pocket
HM_LIVE_DIR=$HOME/hermes-pocket-live
HM_DEPLOY_STATE=$HOME/.hermes-pocket-deploy-state
HM_DEPLOY_BRANCH=main
HM_BRIDGE_URL=http://100.x.y.z:8643      # your `tailscale ip -4`
```

## 2. Create the live worktree

```sh
bridge/deploy/deploy.sh --dry-run --init main   # shows the plan
bridge/deploy/deploy.sh --init main             # tests, tags, creates the worktree, uv sync
```

## 3. Point the service at it

Copy `deploy/hermes-mobile-bridge.user.service` to
`~/.config/systemd/user/`, replace the placeholders (the live worktree path, your
Tailscale IP, the data directories), and set `HERMES_MOBILE_SOURCE_REPO` to the
working checkout. Keep settings that differ per machine in
`~/.config/hermes-mobile/bridge.env` rather than in the unit. Then:

```sh
systemctl --user daemon-reload
systemctl --user restart hermes-mobile-bridge
bridge/deploy/deploy.sh --status
```

The device database (`HERMES_MOBILE_DB`) is separate from the code. Pointing a new
checkout at the same file keeps every paired device signed in. Back it up before
the first start on a new version, because schema migrations only go forward.

## Later deploys

```sh
cd ~/hermes-pocket && git pull
bridge/deploy/deploy.sh main      # tests, tags, moves the live worktree, syncs
systemctl --user restart hermes-mobile-bridge
bridge/deploy/deploy.sh --rollback   # if needed, then restart again
```

## If `uv sync` failed and the restore failed too (exit 3)

Don't restart. In `<live>/bridge`, run `uv sync --frozen`. If that still fails,
delete `.venv` and run it again. Then check that
`.venv/bin/hermes-mobile --help` works before restarting.
