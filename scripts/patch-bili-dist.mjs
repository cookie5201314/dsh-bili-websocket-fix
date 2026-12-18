import fs from "node:fs";
import { join } from "node:path";

// This patcher targets the published package layout of billion-context 0.1.219.
// It adds DSH's Responses WebSocket codec to the already-bundled dist files.
// Prefer building from source if you are working on the upstream repository.

const dist = process.argv[2];
if (!dist) {
    console.error("Usage: node scripts/patch-bili-dist.mjs <path-to>/billion-context/dist");
    process.exit(2);
}

const chunkPath = join(dist, "chunks", "bili-KKNVCWT4.js");
const inlinePath = join(dist, "inline-engine.js");
const indexChunkRef = join(dist, "index.js");

for (const file of [chunkPath, inlinePath, indexChunkRef]) {
    if (!fs.existsSync(file)) {
        throw new Error(`Missing expected billion-context 0.1.219 dist file: ${file}`);
    }
}

const codec = String.raw`var dshResponsesCodec={name:"dsh-responses-ws",pluginMarker:"dsh",conversationHeader:"x-bili-plugin-conversation",matchUpgrade:url=>/^\/bili\/(https?:\/\/.*\/responses(?:\?.*)?)$/.exec(url??"")?.[1],createSession:context=>new ResponsesWsSession(context)};`;
const codecAnchor = 'var responsesCodec={name:"responses-ws"';
const list = "[responsesCodec,codexResponsesCodec]";
const listPatched = "[responsesCodec,codexResponsesCodec,dshResponsesCodec]";
const exportAnchor = "readLogLines,responsesCodec,codexResponsesCodec,handle";
const exportPatched = "readLogLines,dshResponsesCodec,responsesCodec,codexResponsesCodec,handle";
const inlineImport = 'import{codexResponsesCodec,createEngineContext,handle,installWebSocketBridge,responsesCodec}from"./chunks/bili-KKNVCWT4.js";';
const inlineImportPatched = 'import{codexResponsesCodec,createEngineContext,dshResponsesCodec,handle,installWebSocketBridge,responsesCodec}from"./chunks/bili-KKNVCWT4.js";';

function replaceOnce(text, needle, replacement, label) {
    const count = text.split(needle).length - 1;
    if (count !== 1) {
        throw new Error(`${label}: expected exactly 1 anchor, found ${count}. This dist is not the supported 0.1.219 build or is partially patched.`);
    }
    return text.replace(needle, replacement);
}

let chunk = fs.readFileSync(chunkPath, "utf8");
if (chunk.includes("dshResponsesCodec")) {
    console.log("Already patched: chunks/bili-KKNVCWT4.js");
} else {
    chunk = replaceOnce(chunk, codecAnchor, codec + codecAnchor, "codec anchor");
    chunk = replaceOnce(chunk, list, listPatched, "server codec list");
    chunk = replaceOnce(chunk, exportAnchor, exportPatched, "chunk export list");
    fs.writeFileSync(chunkPath, chunk);
    console.log("Patched: chunks/bili-KKNVCWT4.js");
}

let inline = fs.readFileSync(inlinePath, "utf8");
if (inline.includes("dshResponsesCodec")) {
    console.log("Already patched: inline-engine.js");
} else {
    inline = replaceOnce(inline, inlineImport, inlineImportPatched, "inline import");
    inline = replaceOnce(inline, list, listPatched, "inline codec list");
    fs.writeFileSync(inlinePath, inline);
    console.log("Patched: inline-engine.js");
}

const verifyChunk = fs.readFileSync(chunkPath, "utf8");
const verifyInline = fs.readFileSync(inlinePath, "utf8");
if (!verifyChunk.includes("dshResponsesCodec") || !verifyInline.includes("dshResponsesCodec")) {
    throw new Error("Patch verification failed");
}
console.log("Done. Restart the bili proxy so the new codec is loaded.");
