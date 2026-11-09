// The same native engine and transport as full Authorities; Lite calls only the products it needs.
import fs from '../html/node/fs.mjs';
import { createWasi } from '../html/wasi.mjs';
import { createStructureAddon } from '../html/structure-addon.mjs';

export async function createEngine(bytes, recognizePdf, createParser) {
  const module = await WebAssembly.compile(bytes);
  let current, starting;
  async function ready() {
    if (current) return;
    await (starting ??= (async () => {
      let stderr = '';
      const wasi = createWasi(fs, { stderr: text => { stderr = `${stderr}\n${text}`.slice(-4000); },
        env: { LEGALPDF_CACHE_MAX_BYTES: String(64 * 1024 * 1024) } });
      const instance = await WebAssembly.instantiate(module, wasi.imports);
      wasi.initialize(instance);
      current = { instance, close() { wasi.close(); current = null; },
        panic: () => stderr.split(/panicked at [^\n]*\n/u).at(-1).trim().split('\n')[0] };
    })().finally(() => { starting = null; }));
  }
  await ready();
  return Object.assign(createStructureAddon({ instantiate: () => current, prepare: ready },
    bytes => bytes, recognizePdf, createParser?.(module)), { ready });
}

export function citationCall(engine, method, request) {
  return engine.citationEngineCall(method, request);
}
/** The engine as the shared folder matcher calls it. */
export const caller = engine => (method, request) => citationCall(engine, method, request);

export function extractCitations(engine, text) {
  return citationCall(engine, 'extract', { text, offsetUnit: 'utf16', options: { resolve: false, parallel: false } }).citations;
}
