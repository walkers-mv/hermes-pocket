# [api_server] Per-request `toolsets` on `POST /v1/runs` (narrow only)

**Hermes Agent 0.19.0**, Python 3.13, Linux. Upstream issue/PR draft. Local patch:
`patches/hermes-0.19.0-run-toolsets.patch`; apply with
`patches/apply-hermes-run-toolsets.sh`. Package S4, decided D7 (Hermes patch + upstream).

## Summary

The API server builds every run's agent with the platform toolsets from
`platform_toolsets.api_server` (`_create_agent` → `_get_platform_tools(user_config,
"api_server")`). A client can't say "this turn, files only" or "no terminal for this
one" without changing config.yaml for every caller. Chat UIs want a per-message tool
toggle, and orchestrators want least-privilege runs.

This proposal adds an optional `toolsets` array to `POST /v1/runs`. It can only
**narrow** the run's tools: the agent gets the **intersection** with the platform
toolsets, never anything the operator didn't enable. `GET /v1/capabilities` gains
`features.run_toolsets: true`.

## API

```
POST /v1/runs
{"input": "…", "toolsets": ["file", "memory"], …}
```

| Request | Result |
| --- | --- |
| field absent (or `null`) | unchanged: platform toolsets, `202 {run_id, status}` exactly as today |
| every name enabled on the platform | `202 {run_id, status, toolsets: [effective, sorted]}` |
| some enabled, some known but platform-disabled | `202`, disabled names dropped; `toolsets` echoes what the run really gets |
| a name that isn't a toolset (or the aliases `all` / `*`) | `400 unknown_toolset` (`param: "toolsets"`) |
| only platform-disabled names (a widening attempt) | `400 toolsets_not_enabled` |
| not an array, empty array, or a non-string / blank entry | `400 invalid_toolsets` |

"Known" means `toolsets.validate_toolset(name)` or a name in the platform set (this
covers MCP server toolsets enabled on the platform). `all` and `*` are rejected on
purpose: they mean "everything", which is not a narrowing.

Matching is on toolset **names** as `_get_platform_tools` returns them (the
configurable keys such as `file`, `terminal`, `web`, `browser`, plus recovered
non-configurable and plugin/MCP toolsets: the same names `GET /v1/toolsets` lists
with `enabled: true`). A composite such as `hermes-cli` isn't in that set, so on its
own it returns 400 `toolsets_not_enabled`. A client should offer toggles from
`GET /v1/toolsets` (`enabled: true` rows) and send a subset.

All 400s are returned before any run state is created, like the existing input
errors. Validation runs inside the request's profile scope (the `/p/<profile>/`
middleware), so it checks against that profile's config.

## Implementation (one file, ~90 added lines)

1. `APIServerAdapter._resolve_run_toolsets(raw)` (new staticmethod) validates and
   intersects, returning `(effective | None, error_response | None)`.
2. `_handle_runs` calls it after the existing input checks and passes the result
   into `_create_agent(..., toolsets=run_toolsets)`. It echoes `toolsets` in the
   202 body only when the client sent the field.
3. `_create_agent` gains `toolsets: Optional[List[str]] = None`. When it's set, it
   **re-intersects** with the platform set at build time (config may change between
   the request and the run starting), and raises `ValueError` if the result is empty,
   so the run ends as `run.failed`. This fails closed: AIAgent never receives `[]` or
   anything wider than the platform. (`[]` would mean "no tools" to
   `get_tool_definitions`, which checks `is not None`, but an empty run is never
   what the client asked for.)
4. `/v1/capabilities` gains `features.run_toolsets: true`.

Upstream could extend the same field to `/v1/responses`, `/v1/chat/completions` and
`/api/sessions/{id}/chat[/stream]` through the shared `_create_agent` parameter.
The local patch only touches `/v1/runs`, because that is the path our mobile client
uses (decision D1).

## Verified (scratch instance, not the live gateway)

Run with `patches/scratch-s4/s4-evidence.sh`. It uses a copied install (already
carrying the cancel and S1 patches), S4 applied by the real apply script (twice), the
API-server adapter alone on `127.0.0.1:8653` with its own key, and a minimal
`HERMES_HOME` (config.yaml with secret and network sections removed, plus a `.env`
holding only the model provider key). Output: `patches/scratch-s4/evidence-2026-11-27.txt`.

- **Narrowed run (a).** In process, the `/v1/runs` agent built with `toolsets=['file']` has
  `enabled_toolsets == ['file']` and tools `patch, read_file, search_files, write_file`.
  The default build has 13 toolsets, including `terminal`, `web` and `browser`. Over HTTP,
  a prompt asking it to run `uname -s` in the terminal and search the web made **zero**
  tool calls with `toolsets: ["file"]` and completed.
- **Control run (c).** The same prompt with no field called `terminal`, then
  `browser_navigate` ×2 and `browser_console`. The 202 body is exactly `{run_id, status}`.
- **Widening (b).** `["clarify"]` (known, platform-disabled) returns 400
  `toolsets_not_enabled`. `["no_such_toolset_s4"]`, `["file","no_such_toolset_s4"]`,
  `["all"]` and `["*"]` return 400 `unknown_toolset`. `[]` and `"file"` return 400
  `invalid_toolsets`. `["file","clarify"]` returns 202 with `toolsets: ["file"]`.
- **Build-time recheck.** `_create_agent(toolsets=[<no overlap>])` raises `ValueError`.
- **Capabilities (d).** `features.run_toolsets` is `true`.
- The server log contains no prompt text. `--revert` leaves the copy byte-identical
  to the installed file.

**Not proven live:** `web_search` / `web_extract` themselves. They need a
search-provider key, and the scratch home holds only the one model key, so they
weren't registered even without narrowing. The exclusion of `web` is shown at the
`enabled_toolsets` level (present by default, absent when narrowed). The control
run's web reach went through `browser`, which the narrowed run also lacked.

## Compatibility

All changes are additive. Without `toolsets`, the request and response are
byte-for-byte today's. The new `_create_agent` keyword defaults to `None`.
