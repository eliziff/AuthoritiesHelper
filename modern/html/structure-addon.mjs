// The legal-structure engine for the page: the same crate as the Node addon, compiled to
// WebAssembly (native/legal-structure-node, wasm32-wasip1), called through the same dispatch.
import { structureEngineAddon } from "../../../shared/structure-engine.mjs";

/**
 * @param {{ instantiate: () => { instance: WebAssembly.Instance, panic: () => string, close?: () => void }, prepare?: () => Promise<void> }} host
 *   a WASI-initialized engine; a main-thread host prepares large instances asynchronously
 * @param {(bytes: Uint8Array) => Uint8Array} toBuffer wraps result bytes as the host's Buffer
 * @param recognizePdf the host's recognizer of scanned pages
 * @param {{ prepare(bytes, request): Promise<object>, seed(sha256): Promise<void> }} [parser]
 *   prepares PDFs the engine has no cache of elsewhere, writing the parse cache where this engine reads it
 */
export function createStructureAddon({ instantiate, prepare }, toBuffer, recognizePdf, parser) {
  // A Rust panic traps the instance and leaves its memory unusable; the next call starts a new one.
  let engine = null;
  return structureEngineAddon({
    prepare,
    call(request) {
      const t0 = performance.now(), fresh = !engine;
      try { return this.call0(request); } finally {
        const n = new DataView(request.buffer, request.byteOffset).getUint32(0, true);
        const head = new TextDecoder().decode(request.subarray(4, 4 + Math.min(n, 80)));
        console.log(`[probe] ${self.name || "rt"} engine ${head.match(/"op":"(\w+)"|"(\w+)"/)?.slice(1).find(Boolean)} ${(performance.now() - t0).toFixed(0)}ms${fresh ? " (instantiated)" : ""} @${performance.now().toFixed(0)}`);
      }
    },
    call0(request) {
      const wasm = (engine ??= instantiate()).instance.exports;
      const input = wasm.authorities_alloc(request.length);
      new Uint8Array(wasm.memory.buffer, input, request.length).set(request);
      const output = wasm.authorities_call(input, request.length);
      wasm.authorities_free(input, request.length);
      const size = new DataView(wasm.memory.buffer, output, 4).getUint32(0, true);
      const reply = new Uint8Array(wasm.memory.buffer, output + 4, size).slice();
      wasm.authorities_free(output, size + 4);
      return reply;
    },
    memoryBytes: () => engine?.instance.exports.memory.buffer.byteLength ?? 0,
    restart() {
      const dropped = engine;
      engine = null;
      dropped?.close?.();
      return dropped?.panic() ?? "";
    },
  }, { toBuffer, recognizePdf: recognizePdf && (async (...a) => { const r = await recognizePdf(...a); console.log(`[probe] recognize pages=${JSON.stringify(a[2])} result=${JSON.stringify(r)?.slice(0, 200)}`); return r; }), parser: parser && {
    async prepare(...a) { const t0 = performance.now(); try { return await parser.prepare(...a); } finally { console.log(`[probe] pool prepare ${(performance.now() - t0).toFixed(0)}ms ocr=${!!a[1].ocr} supplied=${!!a[1].suppliedOcr} @${performance.now().toFixed(0)}`); } },
    async seed(...a) { const t0 = performance.now(); try { return await parser.seed(...a); } finally { console.log(`[probe] pool seed ${(performance.now() - t0).toFixed(0)}ms @${performance.now().toFixed(0)}`); } } } });
}
