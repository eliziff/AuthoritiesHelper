// The legal-structure engine for the page: the same crate as the Node addon, compiled to
// WebAssembly (native/legal-structure-node, wasm32-wasip1), called through the same dispatch.
import { structureEngineAddon } from "../../../shared/structure-engine.mjs";

/**
 * @param {{ instantiate: () => { instance: WebAssembly.Instance, panic: () => string, close?: () => void }, prepare?: () => Promise<void> }} host
 *   a WASI-initialized engine; a main-thread host prepares large instances asynchronously
 * @param {(bytes: Uint8Array) => Uint8Array} toBuffer wraps result bytes as the host's Buffer
 * @param recognizePdf the host's recognizer of scanned pages
 * @param {{ parser?: object, cache?: object }} [pdfs] how the host reads PDFs (shared/structure-engine.mjs): a `parser`
 *   prepares them elsewhere, writing the parse cache where this engine reads it; a `cache` keeps what this engine parses
 */
export function createStructureAddon({ instantiate, prepare }, toBuffer, recognizePdf, { parser, cache } = {}) {
  // A Rust panic traps the instance and leaves its memory unusable; the next call starts a new one.
  let engine = null;
  const call = (request) => {
    const wasm = (engine ??= instantiate()).instance.exports;
    const input = wasm.authorities_alloc(request.length);
    new Uint8Array(wasm.memory.buffer, input, request.length).set(request);
    const output = wasm.authorities_call(input, request.length);
    wasm.authorities_free(input, request.length);
    const size = new DataView(wasm.memory.buffer, output, 4).getUint32(0, true);
    const reply = new Uint8Array(wasm.memory.buffer, output + 4, size).slice();
    wasm.authorities_free(output, size + 4);
    return reply;
  };
  return structureEngineAddon({
    prepare,
    call,
    // A call made off its caller's turn waits on no request the engine sends, where its host can make it so (wasi.mjs
    // `pass`): each request is begun, and the call made again when its reply is in, so several lookups are out at once
    // and other calls are made between.
    async callAsync(request) {
      for (const replies = new Map(); ;) {
        const host = engine ??= instantiate();
        if (!host.pass) return call(request);
        const { reply, waiting } = host.pass(replies, () => call(request));
        if (!waiting) return reply;
        await waiting;
      }
    },
    memoryBytes: () => engine?.instance.exports.memory.buffer.byteLength ?? 0,
    restart() {
      const dropped = engine;
      engine = null;
      dropped?.close?.();
      return dropped?.panic() ?? "";
    },
  }, { toBuffer, recognizePdf, parser, cache });
}
