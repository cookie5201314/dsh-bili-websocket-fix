# Verification record

Date: 2026-12-18 (local time, UTC+08:00). Platform: Windows 11, Node.js
`v26.13.1` for build/unit checks. No API keys, account identifiers, private
hostnames, session contents, or configuration files are reproduced here.

## Versions

| Component | Version / baseline |
|---|---|
| DSH desktop | `dsh-desktop-next 2.0.29-next`, bundled `@deepseek-ai/dsh 0.3.0-rc.3` |
| Provider plugin | `dsh-opencode-go 0.7.3` installed; source patch built from tag `v0.7.3` (`2fbb910e93f02a46b5fad07ccb5cb9521742c00d`) |
| Provider source compatibility check | `origin/main` `0.7.4` (`3b8f1206c2edb6e520dd49ba34c427aaa4e5bd78`); `src/host/llm/inference.ts` identical to `v0.7.3` at check time |
| Compression plugin | `billion-context 0.1.219`, source baseline `master` `f04194a946783fe558f454e9522c105935ae1b84` |
| Provider / model | OpenCode Go, `deepseek-v4.1-flash`, reasoning effort `max` |
| Transport | `websocket` |

## 1. dsh-opencode-go checks

- `tsc --noEmit` on patched source: passed.
- `node scripts/build.mjs` on patched `v0.7.3` source: passed; produced a
  `lib/index.js` of 214,831 bytes (unpatched installed file was 214,809 bytes).
- `node node_modules/vitest/vitest.mjs run tests/host/websocket.spec.ts --reporter=dot`
  on patched source (run while checked out at upstream `origin/main`): **63/63
  tests passed**.
- The built plugin was installed over a backed-up copy of
  `.../profiles/desktop/node_modules/dsh-opencode-go/lib` (the installed package
  itself remained version `0.7.3`).

## 2. Offline bridge check

Command:

```sh
npm install
node verification/verify-bili-dsh-ws.mjs <path-to>/billion-context/dist
```

The script starts a loopback-only bridge with a fake `dispatch`, so no model
request or provider call is made. It checks:

1. A DSH upgrade (`x-bili-plugin: dsh`, `x-bili-plugin-conversation`, no
   `stream` flag) is admitted.
2. The fake dispatch receives the DSH headers and `stream: true` is injected;
   the synthetic `response.create` type does not leak.
3. A `previous_response_id` frame on the same socket expands against the
   per-connection server history.
4. A foreign plugin marker is refused with HTTP 426 and never reaches dispatch.
5. A DSH marker without a conversation id is refused with HTTP 426.
6. The existing Codex lane (`session-id` header, `stream: true`) still works.

Result: `ok: true` for all checks. The check was also run against a fresh copy
whose `dist` files were restored from the pre-patch backup and then processed by
`scripts/patch-bili-dist.mjs`; first run patched, second run was idempotent, and
verification passed.

## 3. Live field result

Observed in bili's state/log for one real DSH conversation:

- After routing `dsh-opencode-go` WebSocket construction through the host
  constructor, the request reached bili and was refused with `426` until the DSH
  Responses codec was added. DSH then fell back to HTTP and the conversation
  continued. This isolated the two parts of the fix.
- After adding the codec and restarting the bili proxy, bili logged:
  - `[dsh-responses-ws] ... Responses socket connected (ACP request pipeline)`
  - `upstream connected phase=handshake`
  - `forward WS → wss://…/inference/go/openai/v1/responses`
  - full requests followed by `mode=delta` continuations
  - `acp-usage` entries for the session with high cache-hit percentages
- `acp_status` reported one active compressed block: about **127.9K → 2.4K**
  (summary length around 9.5K characters; status view reports 2.4K tokens), and
  the proxy session listing accumulated `tokensSaved=127864` / `blocks=1` during
  the observed window.
- A short sample after the repair window showed 25 `forward WS` events and zero
  `upstream rejected` events in the subsequent observation window. (Counts are
  illustrative observations from this one test session, not guarantees.)

### Anomalies seen during the field test

- During one window, an unusually large next request (a 826-message / 3.43 MB
  WebSocket frame after a 2.26 MB successful request) received upstream
  `400001` ("rejected by an internal MaaS component"). Removing
  `prompt_cache_key` for an A/B retry still returned 400. DSH's automatic HTTP
  POST fallback, which does not use the added WebSocket codec, also returned
  400001 for the same turn. Later requests succeeded over WebSocket; no
  recurrence was seen in the remaining observation window. This is evidence
  that the failure was tied to that request/turn rather than the framing patch,
  but the upstream error did not name a field and a controlled HTTP-vs-WebSocket
  comparison on identical payloads was not possible. The root cause of that 400
  remains unconfirmed.
- Restarting the bili proxy while the DSH session was open produced
  split-brain/digest-drift storage diagnostics in bili's log (`unified shadow
  DIGEST DRIFT`, after the old proxy process was stopped and a new one started).
  One of the two copies retained the unified store; the observed conversation
  continued working. This repository does not patch storage behavior; if you
  restart bili mid-session, inspect `acp_status` and bili storage diagnostics.

## Scope not verified

- No full end-to-end automated test of the DSH application + patched plugins.
- No formal `billion-context` upstream build/test run from source; live
  verification used the patched `dist` bundle.
- No testing on macOS/Linux, other DSH 0.3.x builds, other models/providers, or
  other `billion-context` / `dsh-opencode-go` versions.
- No claim that this exact implementation matches upstream maintainers' preferred
  design. The source patches are intended as a reproducible starting point for
  an upstream PR.
