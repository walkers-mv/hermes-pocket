# [approval] `command_denylist` (Block rules) + live reload of the approval lists

**Hermes Agent 0.19.0**, Python 3.13, Linux. Upstream issue/PR draft. Local patch:
`patches/hermes-0.19.0-approval-rules.patch`; apply with
`patches/apply-hermes-approval-rules.sh`. Package S5, decided D8 (rules live in
Hermes config, one set for Telegram, cron and API clients).

## Summary

Three gaps in `tools/approval.py`, found while building a phone UI for approval rules:

1. **`command_allowlist` is loaded once, at import** (`load_permanent_allowlist()` at
   module level) into an add-only set (`_permanent_approved`). Editing config.yaml
   needs a gateway restart, and **removing an entry never takes effect live**: the
   in-memory set keeps it until the process exits.
2. **There is no user Block list keyed like the allowlist.** `approvals.deny` exists,
   but it takes fnmatch globs over the whole command only. A user can't say "never
   recursive delete" with the same pattern keys the allowlist and the approval prompt
   use, so a UI can't offer Auto / Ask / Block per category.
3. **No way to list the categories.** A client that wants to show the rule keys has
   to copy `DANGEROUS_PATTERNS` / `HARDLINE_PATTERNS`.

## Proposed change (what the local patch does)

### `command_denylist` (config.yaml, top level, next to `command_allowlist`)

Same entry format as `command_allowlist`:

- a dangerous-pattern key, for example `recursive delete` (legacy regex-derived keys
  work through `_approval_key_aliases`, as for the allowlist);
- an exact command (case-insensitive);
- a shell glob, for example `podman *`. Unlike the allowlist, which skips compound
  commands, a Block glob is matched against the whole command, its normalized
  variants and **every top-level segment**. So `ls; podman rm x` is blocked by
  `podman *`.

For a pattern key, the command is checked against **every** matching category, not
just the first one `detect_dangerous_command` returns. `rm -r /tmp/x` matches both
`delete in root path` and `recursive delete`, and blocking either one blocks it.

Decision order in `check_all_command_guards` (and `check_dangerous_command`):

```
container skip → HARDLINE → sudo -S guard → approvals.deny → command_denylist
  → yolo / mode=off → command_allowlist (text/glob) → detection → is_approved (keys,
  session) → smart helper → ask (gateway / CLI) ; cron: approvals.cron_mode
```

A Block match returns `{"approved": false, "approval_rule": "<key>", "outcome":
"blocked", "message": "BLOCKED by approval rule '<key>' (command_denylist in
config.yaml) …"}`. The terminal tool passes it to the model as a `status: blocked`
result. It never reaches the smart helper and never queues a prompt. It fires before
yolo/`mode: off`, like `approvals.deny`, because "Block" has to mean block. It also
beats an allowlist entry for the same key. HARDLINE is unchanged and still comes first.
`check_execute_code_guard` honours the key `execute_code`.

### Live reload, with replace semantics

Both lists are read through `load_config_readonly()`, which is already cached on
config.yaml's `(mtime_ns, size)`. An unchanged file costs one `stat()`. The denylist
is read on every check. When the allowlist's contents change, the in-memory
permanent set is **replaced** (`load_permanent` now replaces instead of updating), so
adds and removals both apply on the next command, with no restart.
`_refresh_permanent_allowlist()` runs at the top of `is_approved` and of
`_command_matches_permanent_allowlist`.

- `once` / `session` approvals are untouched (`_session_approved` is separate).
- `always` still persists by writing `command_allowlist`. `approve_permanent` first
  re-syncs from the file, so an `always` answer can't bring back an entry the user
  just deleted. `save_permanent_allowlist` now **appends** new keys and keeps the
  file's existing order (it used to write `list(set)`, which reordered).
- On a YAML parse error, `load_config` keeps serving the last good config in-process,
  so a broken edit does not silently drop the Block list. A **fresh** process with a
  broken file falls back to defaults: no lists, as today.

### `GET /v1/approval-patterns` (API server, read-only)

```json
{"object": "list",
 "data": [{"key": "recursive delete of root filesystem", "description": "…", "hardline": true},
          {"key": "recursive delete", "description": "recursive delete", "hardline": false}, …]}
```

It lists the HARDLINE keys first, then `DANGEROUS_PATTERNS`, the fixed
execution-flag keys (`script execution via -e/-c flag`, …,
`arbitrary program execution via rg --pre`, …) and `execute_code`. Each key appears
once. The two keys that are in both tables (`kill all processes`, `fork bomb`) are
listed as hardline. `description` equals `key` today, because the tables key on their
descriptions; the field is there so a future table can separate the two. The route
uses the same bearer auth as everything else, and is mirrored under `/p/<profile>/`
like every route.

`/v1/capabilities`: `features.approval_rules = {"deny": true, "live_reload": true}`,
`endpoints.approval_patterns`.

## Known limits

- The permanent set is still process-global, as it is today. Under profile
  multiplexing, `load_config` resolves the active profile's file, so the set follows
  whichever profile last triggered a refresh. That's no worse than today's
  import-time load, but upstream should key the set by config path.
- `save_config` (used by `always`) re-serializes the whole file and drops comments.
  That's pre-existing. A client that edits the lists should do its own
  comment-preserving write.
- Matching runs over the same normalized and deobfuscated variants that detection
  uses, so it is as hard to dodge as detection, and no harder.
- The patch does not change `approvals.deny`. The two coexist: `approvals.deny` takes
  globs only, `command_denylist` takes keys, commands and globs.

## Evidence

`patches/scratch-s5/s5-evidence.sh` copies the install, applies the patch with the
real script (twice), and builds a minimal `HERMES_HOME`: a secret-free config and
one provider key. It then runs:

- `inprocess.py`: 33 deterministic checks of the real guard functions, with
  config.yaml rewritten between steps and the smart helper replaced by a spy. They
  cover Block in smart mode with no helper call and nothing queued, deny over allow,
  glob over a later segment, cron with and without rules, `execute_code`, adding and
  removing allowlist keys and globs live, adding and removing a denylist entry live,
  HARDLINE over both lists, `always` persisting and being removable,
  `session` approvals, and the pattern listing.
- `evidence.py`: 13 live checks through `/v1/runs` on a scratch server, using
  `rm -r` of pre-created dirs and `mkfs.ext4` of a 1 MiB image file, all inside the
  scratch home. Covered: (a) a denylisted category in **smart** mode is blocked with
  no `approval.request` and the dir survives, and the tool result names the rule;
  (b) an allowlist add, then a **removal**, each applied without a restart; (c) a
  denylist add and removal, live; (d) HARDLINE still blocks with its key allowlisted;
  (e) with no lists, a flagged command still asks; (f) capabilities and
  `/v1/approval-patterns`, including 401 without the key.
- A control: the same in-process checks on the reverted copy fail 17 times
  (allowlist edits need a restart and `command_denylist` is ignored), so the checks
  are not vacuous.

Output: `patches/scratch-s5/evidence-2026-11-27.txt`.
