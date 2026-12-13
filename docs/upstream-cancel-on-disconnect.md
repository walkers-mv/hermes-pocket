# [api_server] `/api/sessions/{id}/chat/stream`: client disconnect does not stop the agent run

**Hermes Agent 0.19.0**, aiohttp 3.14.5, Python 3.13, Linux.

## Symptom

A client POSTs `/api/sessions/{id}/chat/stream` and disconnects mid-stream (a mobile
app is backgrounded, or a proxy closes the upstream). The API server logs:

```
ERROR aiohttp.server: Error handling request from 127.0.0.1
...
  File ".../gateway/platforms/api_server.py", line 2641, in _handle_session_chat_stream
    await response.write(f"event: {name}\ndata: {data}\n\n".encode("utf-8"))
...
aiohttp.client_exceptions.ClientConnectionResetError: Cannot write to closing transport
```

**The agent turn keeps running to completion anyway.** LLM calls and tool calls
continue with nobody listening, and new messages keep landing in the session. In
production we saw a turn continue for minutes after the client left, still making
tool calls and writing assistant text.

## Repro

1. Run the API server (`API_SERVER_KEY=<16+ chars>`), then `POST /api/sessions` to get a session id.
2. `POST /api/sessions/{id}/chat/stream` with a prompt that runs several slow tool calls:
   > Use the terminal tool to run `sleep 5; date` six separate times, one tool call per
   > command, sequentially. Before each call, write one short sentence saying which run
   > number it is. At the end, list the six timestamps.
3. Close the connection right after the first `assistant.delta`.
4. Poll `GET /api/sessions/{id}/messages` for 30 s.

Measured on a standalone adapter instance (same model, same prompt):

|                                         | unpatched | patched |
| --- | --- | --- |
| messages at disconnect                  | 1 | 1 |
| messages added in the next 30 s         | **9** (13 by the end of the turn) | 1 (the interrupted partial assistant text, persisted at +0.1 s) |
| tool calls executed after disconnect    | 6 | 0 |
| agent thread alive after disconnect     | **38 s** (ran the whole turn) | ~0.1 s (`Turn ended: reason=interrupted_during_api_call`) |
| `_inflight_agent_runs` after disconnect | 0 immediately, though the thread was still running | 0 once the thread has exited |

I also checked a disconnect *during* a `sleep 40` tool call. The disconnect is noticed
on the next keepalive write (30 s), and the interrupt then ends the tool early
(`reason=interrupted_by_user`). No messages were added.

## Root cause

`_handle_session_chat_stream` runs the turn as `task = asyncio.create_task(_run_and_signal())`,
and on a write failure its write loop does `except (asyncio.CancelledError, ConnectionResetError): task.cancel(); raise`
(`api_server.py:2643-2645`). `ClientConnectionResetError` is a `ConnectionResetError`
subclass, so this branch does run. The cancel lands on `await self._run_agent(...)`
inside `_run_and_signal` (`:2576`). But `_run_agent` (`:4622`) runs
`agent.run_conversation()` in a thread via `loop.run_in_executor(None, _run)` (`:4703`).
Cancelling an asyncio future that wraps an executor job cannot stop the thread. The
await is abandoned, `_run_agent`'s `finally` decrements `_inflight_agent_runs`, and the
task leaves `_background_tasks`, all while the thread carries on. The only way to stop a
running `AIAgent` is `agent.interrupt()`, and this handler never gets an agent
reference: it does not pass `agent_ref=` to `_run_agent`. The sibling streaming paths do
pass it and call `agent.interrupt("SSE client disconnected")` on disconnect:
`/v1/chat/completions` (`:3158`) and `/v1/responses` (`:3730`, `:3749`). The
session-stream handler was simply missed.

## Suggested patch

Have `_run_and_signal` own the agent for its whole lifetime:

- Pass `agent_ref` to `_run_agent`.
- Await the run through `asyncio.shield`, so cancelling the task doesn't drop the executor future.
- On `CancelledError`, call `agent.interrupt()` and wait for the thread to exit before re-raising.
- Poll for `agent_ref[0]` in case the cancel arrives while the agent is still being built.
  `run_conversation` honours an interrupt that was requested before it started
  (`agent/turn_context.py:780`).

```diff
--- a/gateway/platforms/api_server.py
+++ b/gateway/platforms/api_server.py
@@ -2568,20 +2568,30 @@
                 event_name = event_type.replace("tool.", "tool.")
                 _enqueue(event_name, {"message_id": message_id, "tool_name": tool_name, "preview": preview, "args": args})
 
+        # The agent runs in an executor thread (see _run_agent); Task.cancel()
+        # only cancels the asyncio future awaiting that thread, never the
+        # thread itself. Keep a handle on the AIAgent so cancellation can be
+        # translated into agent.interrupt(), and keep owning the run until
+        # the thread has actually exited.
+        agent_ref: list = [None]
+
         async def _run_and_signal() -> None:
+            agent_future = None
             try:
                 await queue.put(_event_payload("run.started", {"user_message": {"role": "user", "content": user_message}}))
                 await queue.put(_event_payload("message.started", {"message": {"id": message_id, "role": "assistant"}}))
                 history = await self._conversation_history_for_session(session_id)
-                result, usage = await self._run_agent(
+                agent_future = asyncio.ensure_future(self._run_agent(
                     user_message=user_message,
                     conversation_history=history,
                     ephemeral_system_prompt=system_prompt,
                     session_id=session_id,
                     stream_delta_callback=_delta,
                     tool_progress_callback=_tool_progress,
+                    agent_ref=agent_ref,
                     gateway_session_key=gateway_session_key,
-                )
+                ))
+                result, usage = await asyncio.shield(agent_future)
                 final_response = _resolve_media_to_data_urls(result.get("final_response", "") if isinstance(result, dict) else "")
                 effective_session_id = result.get("session_id", session_id) if isinstance(result, dict) else session_id
                 turn_messages = self._turn_transcript_messages(history, user_message, result) if isinstance(result, dict) else []
@@ -2600,6 +2610,30 @@
                     "messages": turn_messages,
                     "usage": usage,
                 }))
+            except asyncio.CancelledError:
+                # SSE client disconnected (or server-side cancel). Interrupt
+                # the agent -- it may not exist yet if we were cancelled while
+                # it was being created, so poll until it appears or the thread
+                # finishes -- and wait for the executor thread to exit so this
+                # task's lifetime matches the agent's.
+                if agent_future is not None:
+                    interrupted = False
+                    while not agent_future.done():
+                        agent = agent_ref[0]
+                        if agent is not None and not interrupted:
+                            try:
+                                agent.interrupt("SSE client disconnected")
+                            except Exception:
+                                logger.debug("[api_server] agent.interrupt failed", exc_info=True)
+                            interrupted = True
+                        try:
+                            await asyncio.wait({agent_future}, timeout=0.25)
+                        except asyncio.CancelledError:
+                            break  # cancelled again (shutdown); interrupt already sent
+                    if agent_future.done() and not agent_future.cancelled():
+                        agent_future.exception()  # mark retrieved
+                    logger.info("[api_server] session chat stream cancelled; agent interrupted (session=%s run=%s)", session_id, run_id)
+                raise
             except Exception as exc:
                 logger.exception("[api_server] session chat stream failed")
                 await queue.put(_event_payload("error", {"message": _redact_api_error_text(exc)}))
```

The `_run_agent` await is shielded, so its `finally` (the `_inflight_agent_runs`
decrement) now runs only when the thread actually finishes. Drain accounting stays
truthful too.

## Not addressed (follow-ups worth considering)

- **Detection latency.** aiohttp does not cancel handlers on disconnect by default, so a
  disconnect during a silent stretch (a long tool call, no deltas) is noticed only at the
  next keepalive write, up to `CHAT_COMPLETIONS_SSE_KEEPALIVE_SECONDS` (30 s). Watching
  `request.transport.is_closing()` (or a shorter keepalive) would tighten this.
- **Log noise.** The handler still re-raises `ClientConnectionResetError`, so every
  disconnect still logs an `aiohttp.server` ERROR with a traceback. The `/v1/responses`
  path treats a disconnect as INFO. Doing the same here would be friendlier, but it is
  cosmetic and left out to keep the patch minimal.
- Check whether other `run_in_executor` users without `agent_ref` (e.g. `/v1/runs`,
  `:5005`) have the same gap when their consumer goes away. `/v1/runs/{id}/stop` does
  call `agent.interrupt()` (`:5296`).
