# DSH + billion-context WebSocket fix

Local compatibility patches for running **DeepSeek Harness (DSH) 0.3.x** with the
**dsh-opencode-go** provider at its default WebSocket transport while
**billion-context (bili)** compresses the conversation.

This repository is a community field fix, not an official release from either
upstream project. Prefer an official upstream fix once one is available.

## Problem

With this stack:

- DSH desktop `2.0.29-next` (bundled `@deepseek-ai/dsh 0.3.0-rc.3`)
- `dsh-opencode-go 0.7.3` / `0.7.4`
- `billion-context 0.1.219`, native DSH plugin enabled
- OpenCode Go provider, default `transport: websocket`

bili's compression tools respond, but the conversation itself is not compressed:

- `acp_status` shows zero captured requests / zero compressed blocks for the session.
- bili logs only sidecar calls; the main model request never reaches its ledger.

The direct cause has two parts:

1. `dsh-opencode-go` constructs `undici`'s WebSocket class directly at connection
   time. That bypasses bili's native `globalThis.WebSocket` wrapper, so bili never
   sees the upgrade.
2. After routing the connection through `globalThis.WebSocket`, DSH's upgrade
   uses `x-bili-plugin: dsh` and `x-bili-plugin-conversation`, but bili 0.1.219
   only admits the existing `opencode` and Codex Responses WebSocket shapes.
   The request reaches the proxy and is rejected with `426`, after which the
   provider falls back to HTTP.

Related upstream report: [billion-context#8802](https://github.com/ranxianglei/billion-context/issues/8802).

## What is in this repository

| Path | Purpose |
|---|---|
| [`patches/dsh-opencode-go-0.7.3-global-websocket.patch`](patches/dsh-opencode-go-0.7.3-global-websocket.patch) | Makes `connectSocket` use the runtime `globalThis.WebSocket`, preserving the existing headers and proxy dispatcher. |
| [`patches/billion-context-0.1.219-dsh-responses-ws.patch`](patches/billion-context-0.1.219-dsh-responses-ws.patch) | Adds and registers a DSH-specific Responses WebSocket codec in the bili source. |
| [`scripts/patch-bili-dist.mjs`](scripts/patch-bili-dist.mjs) | Applies the equivalent bili change directly to an installed `billion-context 0.1.219` `dist` directory. Idempotent and anchored to the tested build. |
| [`verification/verify-bili-dsh-ws.mjs`](verification/verify-bili-dsh-ws.mjs) | Offline bridge check with a fake dispatch. Verifies admission, header preservation, framing, history expansion, rejection paths, and Codex non-regression. |
| [`docs/verification.md`](docs/verification.md) | Commands, observed results, environment, and caveats from the local field test. |

## The two changes

### 1. Use the host WebSocket constructor in dsh-opencode-go

Baseline: tag `v0.7.3` (`2fbb910e93f02a46b5fad07ccb5cb9521742c00d`).
The same file is identical on upstream `main` at `0.7.4`
(`3b8f1206c2edb6e520dd49ba34c427aaa4e5bd78`) when checked.

`src/host/llm/inference.ts` previously imported the constructor as a runtime value
and called it directly:

```ts
import { WebSocket as UndiciSocket } from 'undici'
const socket = new UndiciSocket(handshake.url, {
  headers: { ...handshake.headers },
  dispatcher: transport.dispatcherFor(proxy),
})
```

The patch changes the import to type-only and reads the host constructor when
connecting:

```ts
const Socket = globalThis.WebSocket as unknown as new (
  url: string,
  init: { headers: Record<string, string>; dispatcher: unknown },
) => UndiciWebSocket
const socket = new Socket(handshake.url, {
  headers: { ...handshake.headers },
  dispatcher: transport.dispatcherFor(proxy),
})
```

`readyState` checks use `globalThis.WebSocket.OPEN` / `CLOSING`. No header,
dispatcher, request, model, or retry behavior is changed.

### 2. Admit DSH's Responses WebSocket lane in billion-context

Baseline: `billion-context` `master` at
`f04194a946783fe558f454e9522c105935ae1b84` (package version `0.1.219`).

`src/responses-ws.ts` adds a third codec alongside `responsesCodec` (OpenCode)
and `codexResponsesCodec` (Codex):

```ts
export const dshResponsesCodec: WsBridgeCodec = {
  name: "dsh-responses-ws",
  pluginMarker: "dsh",
  conversationHeader: "x-bili-plugin-conversation",
  matchUpgrade: url =>
    /^\/bili\/(https?:\/\/.*\/responses(?:\?.*)?)$/.exec(url ?? "")?.[1],
  createSession: context => new ResponsesWsSession(context),
}
```

It is added to the codec arrays in `src/server.ts` and `src/inline-ws.ts`.

Why this shape:

- bili's bridge admits a loopback upgrade only when the expected conversation
  header is present, any `pluginMarker` matches `x-bili-plugin`, and the URL
  matches the codec.
- DSH stamps `x-bili-plugin: dsh` and `x-bili-plugin-conversation`; it does not
  send Codex's `session-id`.
- DSH sends `response.create` frames without a `stream` field. The new codec
  therefore leaves `allowStreamFlag` unset; the existing `ResponsesWsSession`
  converts admitted frames into the normal request pipeline, injects
  `stream: true`, supports `previous_response_id` continuation, and preserves
  the existing compression path.
- The existing OpenCode and Codex codecs are unchanged.

## Using it locally

Back up the installed plugin directories first. Do this only on a copy/profile
you can restore.

### dsh-opencode-go

Apply the patch to a `dsh-opencode-go` checkout matching the installed version,
build it with the project's toolchain, and replace the installed
`node_modules/dsh-opencode-go/lib` with the rebuilt `lib`.

Commands exercised during verification from the source checkout:

```sh
git apply /path/to/dsh-opencode-go-0.7.3-global-websocket.patch
npm ci
npx tsc --noEmit
node scripts/build.mjs
```

Keep a backup of the original `node_modules/dsh-opencode-go/lib` so you can
restore it if an upstream update is preferable.

### billion-context

For source-based installation, apply
`patches/billion-context-0.1.219-dsh-responses-ws.patch` and build with the
upstream repository's build instructions.

For an already-installed npm package, the tested local workaround is to patch
the compiled `dist`:

```sh
node scripts/patch-bili-dist.mjs <path-to>/node_modules/billion-context/dist
```

The script is specific to the `0.1.219` bundle layout. It checks its anchors and
fails rather than guessing if the bundle does not match.

Restart the bili proxy after patching its `dist`, then restart DSH so the
provider loads the rebuilt `lib`. Make sure the OpenCode Go transport setting is
`websocket` (DSH plugin config key: `transport: websocket`).

### Verify

From this repository:

```sh
npm install
node verification/verify-bili-dsh-ws.mjs <path-to>/billion-context/dist
```

Then confirm on a live session:

- bili's session list includes the session.
- `bili.log` contains `[dsh-responses-ws] ... upstream connected phase=handshake`
  and `forward WS → wss://.../responses`.
- `acp_status` shows a compressed block / captured requests and `acp-usage`
  appears for the session.

## Rollback

1. Stop DSH and the bili proxy.
2. Restore the original `dsh-opencode-go/lib` and bili `dist` backups (or
   reinstall the unmodified package versions).
3. Optionally set OpenCode Go's transport back to `http`.
4. Restart DSH; the bili plugin will launch its proxy again.

## Verification summary

See [`docs/verification.md`](docs/verification.md) for the detailed field record.
In short, on one Windows machine with DSH 0.3.0-rc.3, `deepseek-v4.1-flash`,
`dsh-opencode-go 0.7.3`, and `billion-context 0.1.219`:

- The patched `dsh-opencode-go` passed typechecking and the upstream WebSocket
  test suite (63/63).
- The fake-dispatch bridge test passed all six checks, including rejection of a
  foreign plugin marker and a missing conversation id.
- A live DSH session established the WebSocket lane, sent Requests through it
  (full then incremental `delta` frames), and produced a real compression block
  (`~127.9K → 2.4K` in the bili status view).

## Caveats

- This is a local hotfix. Upstream packages do not include it, and plugin
  updates/reinstalls can overwrite it.
- The `billion-context` source patch was not built or submitted through that
  project's full release gates here; the live verification used the compiled
  `dist` patcher. The `dsh-opencode-go` upstream WebSocket tests passed, but no
  formal end-to-end automated test is included for the full DSH + bili stack.
- Tested only with the configuration above. Other DSH versions, providers,
  models, transports, or bili releases may need changes.
- Both upstream projects are MIT-licensed. This repository is independent and
  not endorsed by their maintainers.
