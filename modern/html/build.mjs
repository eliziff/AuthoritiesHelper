// Builds the self-contained Authorities.html: Beaver's Authorities workspace and
// runtime, the legal-structure engine compiled to WebAssembly, and the PDF.js fonts.
// Run from the combined checkout. Compile the browser engine explicitly after Rust changes.
//
//   node AuthoritiesHelper/modern/html/build.mjs [output.html] [--release]
import { browserOcrAssets, browserOcrKey } from '../browser-ocr/package.mjs';
import { encodeBase122 } from "../browser-ocr/packed-asset.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { bundleRuntime } from "./runtime-bundle.mjs";
import { cached, inputStamp } from "./build-cache.mjs";
import { withContentSecurityPolicy } from "./content-policy.mjs";
import { payloadBlocks } from "./payload-blocks.mjs";
import { DEFAULT_SERVICE_URL } from "../provider-pdf-service.mjs";

// The Beaver checkout being built: the one a build names (BEAVER_CHECKOUT; a worktree reaches this folder by a link),
// else the one holding this folder.
const repo = path.resolve(process.env.BEAVER_CHECKOUT || path.join(import.meta.dirname, "../../.."));
const here = path.join(repo, "AuthoritiesHelper/modern/html"), frontend = path.join(repo, "frontend");
const backend = path.join(repo, "backend");
const engineCrate = path.join(repo, "native/legal-structure-node");
const frontendRequire = createRequire(path.join(frontend, "package.json"));
const pdfjs = path.dirname(frontendRequire.resolve("pdfjs-dist/package.json"));
const fonts = path.join(pdfjs, "standard_fonts");
const cacheDir = path.join(here, "../out/.build-cache");

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// The files a bundler reported reading, without its virtual modules or query suffixes.
const bundledFiles = (ids, base) => ids.map((id) => id.replace(/[?#].*$/u, ""))
  .filter((id) => !id.startsWith("\0") && !/^[\w-]{2,}:/u.test(id)).map((id) => path.resolve(base, id))
  .filter((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
const packageManifests = files => [...new Set(files.flatMap(file => {
  const parts = file.replaceAll('\\', '/').split('/'), index = parts.lastIndexOf('node_modules');
  return index < 0 ? [] : [path.join(parts.slice(0, index + (parts[index + 1].startsWith('@') ? 3 : 2)).join('/'), 'package.json')];
}))];

async function buildFrontend(release, entry, store, native) {
  const require = createRequire(path.join(frontend, "package.json"));
  const { build, loadConfigFromFile } = await import(pathToFileURL(require.resolve("vite")).href);
  const configFile = path.join(frontend, 'vite.config.ts');
  const observed = { [configFile]: inputStamp(configFile) };
  const loaded = await loadConfigFromFile({ command: "build", mode: release ? "authorities" : "authorities-dev" },
    path.join(frontend, "vite.config.ts"), frontend);
  assert(loaded, "Authorities could not load the frontend build config");
  const mode = release ? 'authorities' : 'authorities-dev';
  const envFiles = loaded.config.envDir === false ? [] : ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`]
    .map(name => path.resolve(frontend, loaded.config.envDir ?? '.', name));
  Object.assign(observed, Object.fromEntries([...loaded.dependencies, ...envFiles].map(file => [file, inputStamp(file)])));
  let watch = [], config;
  const outDir = mkdtempSync(path.join(tmpdir(), "authorities-html-"));
  try {
  const { codeSplitting: _groups, ...output } = loaded.config.build?.rolldownOptions?.output ?? {};
  const result = await build({ ...loaded.config, root: frontend, configFile: false, logLevel: "warn",
    // The name the page keeps its drafts and settings under (pageStore.ts).
    define: { ...loaded.config.define, ...store && { "import.meta.env.VITE_PAGE_STORE": JSON.stringify(store) } },
    plugins: [...(loaded.config.plugins ?? []), {
      name: 'authorities-build-inputs',
      configResolved(resolved) { config = resolved; },
      generateBundle() { watch = this.getWatchFiles?.() ?? []; },
    }, {name:'browser-pdf-text',enforce:'pre',
      resolveId(source, importer) {
        // Another app built on this page (ALR, Authority Linker) starts from its own entry, outside the
        // frontend: its packages are the frontend's, so the page holds one React.
        if (entry && /[\\/]authoritiesMain\.tsx$/u.test(source)) return entry;
        // "beaver/…" names a file of this checkout, as in the runtime's bundle (an app's own plugin).
        if (source.startsWith('beaver/')) return this.resolve(path.join(repo, source.slice('beaver/'.length)), importer, { skipSelf: true });
        if (entry && importer && /^[@\w]/u.test(source) && !source.startsWith('@/') &&
            (!path.resolve(importer).startsWith(repo) || path.resolve(importer).startsWith(path.dirname(entry))))
          return this.resolve(source, path.join(frontend, 'src/authoritiesMain.tsx'), { skipSelf: true });
        if (source === './standalonePdfText' && !native) return '\0standalone-pdf-text';
        // The viewer's PDF.js worker and image decoders come from the page bridge, gzipped, not inlined as data: URLs.
        if (source === './pdfWorkerUrl') return '\0standalone-pdf-worker';
        if (source === './pdfDecoders') return '\0standalone-pdf-decoders';
      },
      load(id) {
        if (id === '\0standalone-pdf-text') return 'export const prepareSourceText = (...a) => globalThis.AUTHORITIES_PDF_TEXT.prepare(...a);\nexport const readSourceText = (...a) => globalThis.AUTHORITIES_PDF_TEXT.read(...a);\nexport const recognitionWaiting = (...a) => globalThis.AUTHORITIES_PDF_TEXT.waiting(...a);';
        if (id === '\0standalone-pdf-worker') return 'export const pdfWorkerUrl = () => globalThis.AUTHORITIES_PDF_WORKER_URL();';
        if (id === '\0standalone-pdf-decoders') return 'export const pdfDecoders = () => globalThis.AUTHORITIES_PDF_DECODERS();';
      }}],
    build: { ...loaded.config.build, outDir, emptyOutDir: true, modulePreload: false,
      cssCodeSplit: false, assetsInlineLimit: () => true,
      rolldownOptions: { ...loaded.config.build?.rolldownOptions,
        input: { authorities: path.join(frontend, "authorities.html") },
        // One file cannot load chunks: every dynamic import is part of the page.
        output: { ...output, codeSplitting: false } } } });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap(({ output }) => output);
  const chunks = outputs.filter((item) => item.type === "chunk");
  assert.equal(chunks.length, 1, `Authorities must build to one script, not ${chunks.length}`);
  const css = outputs.filter((item) => item.type === "asset" && item.fileName.endsWith(".css"))
    .map((item) => String(item.source)).join("\n");
  const html = readFileSync(path.join(outDir, "authorities.html"), "utf8");
  const resolvedEnvFiles = config.envDir === false ? [] : ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`]
    .map(name => path.join(config.envDir, name));
  const files = bundledFiles([...Object.keys(chunks[0].modules), ...watch.filter(input => !/[*?{[]/u.test(input))], frontend);
  // These are the actual compiler/plugin imports in vite.config.ts, including its delivery-only compiler.
  const compilers = ['vite', 'rolldown', '@vitejs/plugin-react', '@tailwindcss/vite', '@tailwindcss/node', '@tailwindcss/oxide',
    ...release ? ['@rolldown/plugin-babel', '@babel/core', 'babel-plugin-react-compiler'] : []].map(name => require.resolve(name));
  return { value: { html, script: chunks[0].code, css }, watch: [...watch, ...loaded.dependencies], observed,
    inputs: [...loaded.dependencies, ...envFiles, ...resolvedEnvFiles, ...files, ...packageManifests([...files, ...compilers]),
      path.join(here, 'build-cache.mjs'), path.join(frontend, 'package.json'), path.join(repo, 'shared/package.json')] };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

// One PDF.js for the page: the recognizer's renderer is built from the viewer's copy, and shares its worker and decoders.
async function bundleScript(entry, define) {
  const { build } = createRequire(path.join(repo, "backend/package.json"))("esbuild");
  const result = await build({ entryPoints: [path.join(here, entry)], bundle: true, write: false,
    format: "iife", target: "es2022", minify: true, define, alias: { "pdfjs-dist": pdfjs } });
  return result.outputFiles[0].text;
}

const inline = (code) => code.replaceAll("</script", "<\\/script");

/** The engine as a page carries it: the grammar corpus compiled into it (legal-structure/data/grammar-corpus.json)
 *  says where each grammar came from, naming other repositories' files, in "provenance" and "description" notes the
 *  engine never reads. Each note's text is blanked in place, its length kept, so the corpus parses to the same
 *  grammars and the engine is otherwise byte for byte the one built. */
export function withoutGrammarNotes(engine) {
  const text = engine.toString("latin1"), out = Buffer.from(engine);
  for (let marker = text.indexOf('"format": "legal-grammar-corpus:v1"'); marker >= 0;
    marker = text.indexOf('"format": "legal-grammar-corpus:v1"', marker + 1)) {
    const start = text.lastIndexOf("{", marker);
    let end = start, depth = 0, quoted = false;
    for (; end < text.length; end += 1) {
      const char = text[end];
      if (quoted) { if (char === "\\") end += 1; else if (char === '"') quoted = false; }
      else if (char === '"') quoted = true;
      else if (char === "{" || char === "[") depth += 1;
      else if ((char === "}" || char === "]") && --depth === 0) break;
    }
    const corpus = text.slice(start, end + 1);
    const blanked = corpus.replace(/("(?:provenance|description)":\s*")((?:[^"\\]|\\.)*)"/gu,
      (_, key, note) => `${key}${" ".repeat(note.length)}"`);
    const notes = (value) => JSON.stringify(JSON.parse(Buffer.from(value, "latin1").toString("utf8"), (key, item) =>
      key === "provenance" || key === "description" ? undefined : item));
    assert.equal(notes(blanked), notes(corpus), "Blanking the grammar corpus's notes changed its grammars");
    out.write(blanked, start, "latin1");
  }
  return out;
}

/** `app`: another app made of this page (ALR): its `name`, its page `title` and `description`, the `entry` that starts it in
 *  place of authoritiesMain.tsx, the `store` it keeps its drafts and settings under in place of Authorities' (pages
 *  opened from files share one browser store), esbuild `runtimePlugins` that give its runtime its operations, and
 *  `localStores` when its runtime reads local legal data files the page gives it, and `ukCaseLaw` when it reaches
 *  the National Archives for UK decisions (runtime-bundle.mjs). `network: false` gives it a runtime that reaches nothing
 *  off the computer and holds no code that would (runtime-bundle.mjs). `workExtents: false` leaves the works pack
 *  out of its runtime (runtime-bundle.mjs). `connectSources`: the only hosts the page and its
 *  Workers may connect to (content-policy.mjs), in place of those its runtime reaches (undici.mjs); [] for none.
 *  `pdfs: false`: a page that reads no PDFs (Authority Linker) carries no recognizer, PDF worker, decoders or fonts.
 *  `nativeRuntime`: the page of a desktop program that runs the runtime itself (../webview/native-runtime.mjs): it
 *  carries neither the runtime nor its engine. */
export async function buildAuthoritiesHtml(output, { release = false, doc = false, app, asset } = {}) {
  const native = !!app?.nativeRuntime, pdfs = app?.pdfs !== false;
  // A dev page takes the engine built last, fast to compile; a release page only the optimized one,
  // and never one older than the engine's latest changes. A page that reads no PDFs takes the Word-only engine.
  const flavour = !pdfs ? "-word" : app?.alr ? "-alr" : "",
    engineFlags = `${!pdfs ? " --word" : app?.alr ? " --alr" : ""}${release ? " --release" : ""}`;
  const built = (profile) => path.join(engineCrate, `target/wasm32-wasip1/${profile}/legal_structure_node${flavour}.wasm`);
  const stamp = (file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const artifact = release || stamp(built("release")) >= stamp(built("iterate")) ? built("release") : built("iterate");
  if (!native && !existsSync(artifact)) throw new Error(`Browser engine missing. Run node AuthoritiesHelper/modern/html/build-engine.mjs${engineFlags} first.`);
  if (!native && release && stamp(built("iterate")) > stamp(artifact))
    throw new Error(`The optimized engine is older than the engine's latest build. Run node AuthoritiesHelper/modern/html/build-engine.mjs${engineFlags} first.`);
  const engine = native ? null : withoutGrammarNotes(readFileSync(artifact));
  // The build's own code: a change to how it builds reruns its steps.
  const builder = [import.meta.filename, path.join(here, "runtime-bundle.mjs"),
    path.join(here, "../scripts/authorities-package/bundle.mjs")];
  const viteEnvironment = JSON.stringify(Object.entries(process.env)
    .filter(([name]) => name.startsWith("VITE_") || ['NODE_ENV', 'BEAVER_API_ORIGIN'].includes(name)).sort());
  const localStores = app?.localStores !== false;
  const [runtime, { html, script, css }, assets, rasterWorker] = await Promise.all([
    // An app's runtime is its own checkout's: two copies of one app (a checkout and a packaging copy) share a name.
    native ? { modules: 0 } : cached(cacheDir, app ? `runtime-${app.name}` : "runtime",
      [app?.entry, localStores && "local-stores", app?.ukCaseLaw && "uk-case-law", app?.network === false && "no-network",
        app?.citedCases]
        .filter(Boolean).join(" "), async () => {
      const { code, inputs } = await bundleRuntime({ plugins: app?.runtimePlugins ?? [], localStores,
        ukCaseLaw: !!app?.ukCaseLaw, network: app?.network !== false,
        citedCases: app?.citedCases ?? "resolve" });
      const files = bundledFiles(inputs, backend);
      // A contract's TypeScript source, once written, replaces the JavaScript the runtime bundled.
      const contracts = files.flatMap((file) => /[\\/]shared[\\/]runtime[\\/][^\\/]+\.mjs$/u.test(file)
        ? [path.join(repo, "shared/contracts", path.basename(file).replace(/\.mjs$/u, ".mts"))] : []);
      return { value: { code, modules: inputs.length },
        inputs: [...files, ...contracts, ...packageManifests([...files, createRequire(path.join(backend, 'package.json')).resolve('esbuild')]),
          path.join(backend, 'package.json'), path.join(repo, 'shared/package.json'), ...builder] };
    }, backend),
    cached(cacheDir, `frontend-${native ? "native-" : ""}${release ? "release" : "development"}${app ? `-${app.name}` : ""}`,
      sha256(process.version + viteEnvironment + buildFrontend.toString() + bundledFiles.toString() + packageManifests.toString() + (app?.entry ?? "") + (app?.store ?? "")),
      () => buildFrontend(release, app?.entry, app?.store, native), frontend),
    native || !pdfs ? {} : browserOcrAssets(),
    native || !pdfs ? "" : bundleScript("raster-worker.mjs"),
  ]);
  const ocr = { ...assets };
  const pdfWorker = readFileSync(path.join(pdfjs, "legacy/build/pdf.worker.min.mjs"));
  if (rasterWorker) ocr.rasterWorker = Buffer.from(rasterWorker).toString("base64");
  // Cached recognition binds both model assets and the adapter's rendering/preprocessing.
  const ocrKey = browserOcrKey({ ...ocr, pdfWorker: pdfWorker.toString("base64"),
    adapter: Buffer.from(await bundleScript('../browser-ocr/ocr.mjs')).toString("base64") });
  // Gzip keeps the page small (these assets, the runtime and the fonts go in at a third of their
  // size): the page inflates the runtime as it starts and the recognizer's assets before the first
  // page is read, and the runtime Worker its engine, all off the main thread. Each is compressed
  // once per content; the last build's results are kept for the next.
  const gzipDir = path.join(cacheDir, "gzip"), packedNow = new Set();
  mkdirSync(gzipDir, { recursive: true });
  const gzip = (bytes) => {
    const level = release ? 9 : 1, file = path.join(gzipDir, `${sha256(bytes)}-${level}.gz`);
    packedNow.add(path.basename(file));
    if (existsSync(file)) { const gz = readFileSync(file); return asset ? asset(gz) : encodeBase122(gz); }
    const gz = gzipSync(bytes, { level });
    writeFileSync(`${file}.${process.pid}`, gz);
    renameSync(`${file}.${process.pid}`, file);
    return asset ? asset(gz) : encodeBase122(gz);
  };
  const packed = native ? [] : Object.keys(ocr).filter(name => Buffer.from(ocr[name], 'base64').length > 1024);
  for (const name of packed) ocr[name] = gzip(Buffer.from(ocr[name], "base64"));
  const docPackPath = path.join(repo, "legal-pdf-parser/runtime/doc/doc.safetensors");
  const docBytes = doc && pdfs && !native && existsSync(docPackPath) ? readFileSync(docPackPath) : null;
  const payload = {
    ...!native && { runtime: gzip(Buffer.from(runtime.code)), engine: gzip(engine),
      ...docBytes && { doc: gzip(docBytes) } }, ocr: { ...ocr, gzip: packed },
    ...pdfs ? {
      viewerPdfWorker: gzip(pdfWorker),
      pdfDecoders: Object.fromEntries(["jbig2.wasm", "openjpeg.wasm", "qcms_bg.wasm"]
        .map((name) => [name, gzip(readFileSync(path.join(pdfjs, "wasm", name)))])),
      fonts: Object.fromEntries(readdirSync(fonts).filter((name) => !name.startsWith("LICENSE"))
        .map((name) => [name, gzip(readFileSync(path.join(fonts, name)))])),
    } : { pdfDecoders: {}, fonts: {} },
  };
  for (const name of readdirSync(gzipDir)) if (!packedNow.has(name)) rmSync(path.join(gzipDir, name), { force: true });
  // The payload is data, never script (payload-blocks.mjs): the bridge carries its shape.
  const { shape, html: blocks } = payloadBlocks(payload);
  const [bridgeHead, ...bridgeTail] = (await bundleScript("page-bridge.mjs",
    { __OCR_RUNTIME_SHA256__: JSON.stringify(ocrKey) })).split("__AUTHORITIES_PAYLOAD__");
  assert.equal(bridgeTail.length, 1, "The page bridge must read its payload once");
  const bridge = bridgeHead + shape + bridgeTail[0];
  // Drop the build's external tags; the page carries everything inline.
  const page = html.replace(/<title>[^<]*<\/title>/u, () => `<title>${app?.title ?? "Authorities"}</title>`)
    .replace(/(<meta name="description" content=")[^"]*"/u, (tag, head) => app?.description ? `${head}${app.description}"` : tag)
    .replace(/<script\b[^>]*\bsrc=[^>]*><\/script>\s*/gu, "")
    .replace(/<link\b[^>]*\brel="(?:stylesheet|modulepreload|icon)"[^>]*>\s*/gu, "")
    .replace("</head>", () => `<style>${css.replaceAll("</style", "<\\/style")}</style>\n` +
      `<script>${inline(bridge)}</script>\n</head>`)
    // The app starts as soon as it is read, ahead of the payload, so the first screen draws while the rest parses.
    .replace("</body>", () => `<script type="module" async>${inline(script)}</script>\n${blocks}\n</body>`);
  assert(!/\b(?:src|href)="\/(?:assets|src)\//u.test(page), "Authorities.html still references a build file");
  // The hosts the runtime reaches (undici.mjs), unless the app names its own.
  const connectSources = app?.connectSources ?? ["https://api.a2aj.ca", "https://laws-lois.justice.gc.ca",
    ...localStores && app?.network !== false ? ["https://huggingface.co", "https://*.hf.co", "https://*.huggingface.co"] : [],
    ...app?.ukCaseLaw ? ["https://caselaw.nationalarchives.gov.uk", "https://www.gov.uk", "https://www.courtlistener.com"] : [], new URL(DEFAULT_SERVICE_URL).origin];
  const secured = withContentSecurityPolicy(page, connectSources);
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, secured);
  return { bytes: Buffer.byteLength(secured), runtimeModules: runtime.modules };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const target = process.argv.slice(2).find((value) => !value.startsWith("--"));
  const output = path.resolve(target ?? path.join(here, "../out/Authorities.html"));
  const { bytes } = await buildAuthoritiesHtml(output, {
    release: process.argv.includes("--release"), doc: process.argv.includes("--doc"),
  });
  console.log(`Built ${output} (${bytes} bytes)`);
}
