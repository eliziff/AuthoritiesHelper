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
    bytes => bytes, recognizePdf, { parser: createParser?.(module) }), { ready });
}

export function extractCitations(engine, text) {
  return engine.citationExtract(text, { resolve: false, parallel: false }, 'utf16').citations;
}
