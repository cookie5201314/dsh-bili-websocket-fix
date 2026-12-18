import http from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Offline bridge-level check against a fake dispatch: no model provider traffic
// leaves the machine. Requires the `ws` devDependency (npm install at repo root).

const dist = process.argv[2];
if (!dist) {
    console.error("Usage: node verification/verify-bili-dsh-ws.mjs <path-to>/billion-context/dist");
    process.exit(2);
}

const require = createRequire(import.meta.url);
const WebSocket = require("ws");
const bridgePath = resolve(dist, "chunks", "bili-KKNVCWT4.js");
const bridge = await import(pathToFileURL(bridgePath).href);
const { installWebSocketBridge, responsesCodec, codexResponsesCodec, dshResponsesCodec } = bridge;

if (!dshResponsesCodec) {
    throw new Error("This dist does not export dshResponsesCodec. Run scripts/patch-bili-dist.mjs first.");
}

const calls = [];
const logs = [];
let responseSeq = 0;
const dispatch = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(raw);
    calls.push({ url: req.url, headers: req.headers, body, rawLength: raw.length });
    const id = `resp_verify_${++responseSeq}`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id, status: "in_progress", output: [] } })}\n\n`);
    res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" })}\n\n`);
    res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id, status: "completed", output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } })}\n\n`);
    res.end();
};

const server = http.createServer((req, res) => {
    res.writeHead(426, { "content-type": "text/plain" });
    res.end("upgrade required");
});
const upgrade = installWebSocketBridge(
    server,
    dispatch,
    (level, message) => logs.push(`${level}: ${message}`),
    [responsesCodec, codexResponsesCodec, dshResponsesCodec],
    () => false,
    "verify-instance",
);
server.on("upgrade", (req, socket, head) => {
    if (upgrade(req, socket, head)) return;
    socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const port = server.address().port;
const wsUrl = `ws://127.0.0.1:${port}/bili/https://example.com/v1/responses`;

function openWith(headers) {
    return new Promise((done, fail) => {
        const ws = new WebSocket(wsUrl, { headers });
        const timer = setTimeout(() => { ws.terminate(); fail(new Error("upgrade timeout")); }, 5000);
        ws.once("open", () => { clearTimeout(timer); done(ws); });
        ws.once("unexpected-response", (_req, res) => {
            clearTimeout(timer);
            res.resume();
            fail(Object.assign(new Error(`rejected ${res.statusCode}`), { statusCode: res.statusCode }));
        });
        ws.once("error", (err) => { clearTimeout(timer); fail(err); });
    });
}

function exchange(ws, frame, timeoutMs = 6000) {
    return new Promise((done, fail) => {
        const events = [];
        const timer = setTimeout(() => {
            ws.terminate();
            fail(new Error(`exchange timeout; events=${JSON.stringify(events)}; logs=${JSON.stringify(logs.slice(-4))}`));
        }, timeoutMs);
        const onMessage = (data) => {
            const text = data.toString("utf8");
            try { events.push(JSON.parse(text)); } catch { events.push({ raw: text }); }
            if (events.some((event) => event.type === "response.completed" || event.type === "error")) {
                clearTimeout(timer);
                ws.off("message", onMessage);
                done(events);
            }
        };
        ws.on("message", onMessage);
        ws.send(JSON.stringify(frame));
    });
}

try {
    // 1. Real DSH wire shape: dsh marker + plugin conversation, no stream flag.
    const dsh = await openWith({
        "x-bili-plugin": "dsh",
        "x-bili-plugin-conversation": "verify-dsh-session",
        "x-bili-plugin-model": "deepseek-v4.1-flash",
        "x-bili-plugin-purpose": "conversation",
    });
    const dshEvents = await exchange(dsh, {
        type: "response.create",
        model: "deepseek-v4.1-flash",
        input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }],
        store: false,
    });
    if (calls.length !== 1) throw new Error(`DSH frame: expected 1 dispatch, got ${calls.length}`);
    const first = calls[0];
    if (first.headers["x-bili-plugin"] !== "dsh") throw new Error("dispatch lost x-bili-plugin=dsh");
    if (first.headers["x-bili-plugin-conversation"] !== "verify-dsh-session") throw new Error("dispatch lost DSH conversation id");
    if (first.body.stream !== true) throw new Error("bridge did not set stream:true on expanded body");
    if (first.body.type !== undefined) throw new Error("response.create type leaked into expanded HTTP body");
    if (first.body.model !== "deepseek-v4.1-flash") throw new Error("model lost");
    if (!dshEvents.some((event) => event.type === "response.completed")) throw new Error("client missed response.completed");

    // 2. Second turn on the same socket verifies previous_response_id expansion.
    const dsh2Events = await exchange(dsh, {
        type: "response.create",
        model: "deepseek-v4.1-flash",
        previous_response_id: "resp_verify_1",
        input: [{ type: "input_text", text: "again" }],
        store: false,
    });
    if (calls.length !== 2) throw new Error(`second DSH frame: expected dispatch #2, got ${calls.length}; events=${JSON.stringify(dsh2Events)}; logs=${JSON.stringify(logs.slice(-4))}`);
    if (!Array.isArray(calls[1].body.input) || calls[1].body.input.length < 2) throw new Error("previous_response_id was not expanded from history");
    if (!dsh2Events.some((event) => event.type === "response.completed")) throw new Error("second turn missed response.completed");
    dsh.close();

    // 3. A foreign marker on the DSH path must still be refused, with no dispatch.
    let foreignStatus;
    try {
        const foreign = await openWith({ "x-bili-plugin": "not-dsh", "x-bili-plugin-conversation": "verify-foreign" });
        foreign.terminate();
    } catch (error) { foreignStatus = error.statusCode; }
    if (foreignStatus !== 426) throw new Error(`foreign marker expected 426, got ${foreignStatus}`);
    if (calls.length !== 2) throw new Error("foreign marker reached dispatch");

    // 4. DSH marker without its conversation id must still be refused.
    let missingStatus;
    try {
        const missing = await openWith({ "x-bili-plugin": "dsh" });
        missing.terminate();
    } catch (error) { missingStatus = error.statusCode; }
    if (missingStatus !== 426) throw new Error(`missing conversation expected 426, got ${missingStatus}`);

    // 5. Existing codex lane still claims its own session-id shape.
    const codex = await openWith({ "session-id": "verify-codex-session", "x-codex-turn-metadata": "{}" });
    const codexEvents = await exchange(codex, {
        type: "response.create",
        model: "gpt-test",
        input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }],
        store: false,
        stream: true,
    });
    if (calls.length !== 3) throw new Error(`codex frame: expected dispatch #3, got ${calls.length}`);
    if (calls[2].headers["session-id"] !== "verify-codex-session") throw new Error("codex session-id missing");
    if (!codexEvents.some((event) => event.type === "response.completed")) throw new Error("codex missed response.completed");
    codex.close();

    console.log(JSON.stringify({
        ok: true,
        checks: [
            "DSH marker + conversation + no stream flag admitted",
            "DSH plugin headers preserved into dispatch; stream:true injected by bridge",
            "DSH previous_response_id expanded from per-socket server history",
            "foreign plugin marker rejected 426 without dispatch",
            "DSH marker without conversation id rejected 426",
            "existing codex Responses WebSocket lane unaffected",
        ],
        dispatches: calls.map((call) => ({
            url: call.url,
            plugin: call.headers["x-bili-plugin"] ?? null,
            stream: call.body.stream,
            inputLength: Array.isArray(call.body.input) ? call.body.input.length : null,
        })),
    }, null, 2));
} finally {
    await new Promise((done) => server.close(done));
}
