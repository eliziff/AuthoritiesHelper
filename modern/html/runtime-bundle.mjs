// Bundles the Authorities runtime (Beaver's shared application code) for a browser Worker.
// Browser capabilities resolve explicitly here; Node built-ins are rejected unless `localStores` mounts SQLite.
import { createRequire } from "node:module";
import path from "node:path";
import { sharedContractSource } from "../scripts/authorities-package/bundle.mjs";

// The Beaver checkout being built: the one a build names (BEAVER_CHECKOUT; a worktree reaches this folder by a link),
// else the one holding this folder.
const repo = path.resolve(process.env.BEAVER_CHECKOUT || path.join(import.meta.dirname, "../../.."));
const here = path.join(repo, "AuthoritiesHelper/modern/html"), backend = path.join(repo, "backend");
const require = createRequire(import.meta.url);
const own = (file) => path.join(here, file);

const STUB_SOURCES = {
  "convert-stub": 'export const wordToPdfAvailable = () => false; export const docxToPdf = async () => { throw new Error("Word conversion is unavailable in the browser."); };',
  "pdf-lifecycle-stub": "export const pdfLifecycleMark = () => {}; export const pdfLifecyclePhase = (_p, _d, op) => op();",
  "structure-loader-stub": 'export function loadNodeStructureAddon() { throw new Error("Structure engine not initialized."); }',
  "hansard-stub": 'export const hansardLegalSourceProvider = { id: "hansard", canSearch: () => false, search: async () => null, readPassage: async () => [] };',
};

export const browserRuntime = () => ({
  name: "authorities-browser-runtime",
  setup(build) {
    build.onResolve({ filter: /[\\/]pdfProfile$/ }, () => ({ path: own("pdf-profile.mjs") }));
    build.onResolve({ filter: /[\\/]hash$/ }, () => ({ path: own("sha256.mjs") }));
    build.onResolve({ filter: /[\\/]legalDataPath$/ }, () => ({ path: own("browser-stores.mjs") }));
    build.onResolve({ filter: /[\\/]a2ajHansard$/ }, () => ({ path: "hansard-stub", namespace: "authorities-stub" }));
    build.onResolve({ filter: /[\\/]structureNativeLoader$/ }, () => ({ path: "structure-loader-stub", namespace: "authorities-stub" }));
    build.onResolve({ filter: /[\\/]convert$/ }, () => ({ path: "convert-stub", namespace: "authorities-stub" }));
    build.onResolve({ filter: /[\\/]pdfLifecycleDiagnostics$/ }, () => ({ path: "pdf-lifecycle-stub", namespace: "authorities-stub" }));
    build.onResolve({ filter: /^undici$/ }, () => ({ path: own("undici.mjs") }));
    build.onResolve({ filter: /^(?:node:)?sqlite$/ }, () => ({ path: "sqlite-stub", namespace: "authorities-stub" }));
    build.onLoad({ filter: /.*/, namespace: "authorities-stub" }, ({ path: stub }) => ({
      contents: STUB_SOURCES[stub] ?? 'export class DatabaseSync { constructor() { throw new Error("Node sqlite is disabled in browser runtime."); } }',
      loader: "js",
    }));
  },
});

// `plugins` run first: a product built on this runtime (ALR) supplies its own operations through them.
// `localStores`: the runtime reads local legal data files via WASI (mounted-files.mjs and engine.wasm C SQLite,
// plus "mount-store" in runtime-worker.mjs); without it, neither is part of it.
// `ukCaseLaw`: the runtime reaches the National Archives' Find Case Law for UK decisions (undici.mjs).
// `network: false`: the runtime reaches nothing off the computer, not A2AJ, a court publisher or the publisher PDF
// service (undici.mjs); its sources are the local stores and the files the person attaches.
export async function bundleRuntime({ plugins = [], localStores = false, ukCaseLaw = false, network = true,
  citedCases = "resolve" } = {}) {
  const { build } = createRequire(path.join(backend, "package.json"))("esbuild");
  const options = {
    absWorkingDir: backend, bundle: true, write: false, preserveSymlinks: true,
    platform: "browser", format: "iife", target: "es2022", minify: true, legalComments: "none",
    mainFields: ["browser", "module", "main"], conditions: ["worker", "browser"],
    logLevel: "warning",
    plugins: [...plugins, sharedContractSource, browserRuntime()],
  };
  const result = await build({ ...options, entryPoints: [own("runtime-worker.mjs")], metafile: true,
    define: { "process.env.NODE_ENV": '"production"', __LOCAL_STORES__: String(localStores),
      __CASE_MISMATCH_MODE__: JSON.stringify(citedCases),
      __UK_CASE_LAW__: String(ukCaseLaw), __NETWORK__: String(network) },
  });
  // Every file the bundle read, relative to the backend.
  const inputs = Object.keys(result.metafile.inputs)
    .map((file) => file.replaceAll("\\", "/"));
  // esbuild writes ASCII except in regular expression literals, which it copies: a few curly quotes in them had every
  // Worker hold the whole script at two bytes a character, twice (20 MB where 10 does). Escaped, each is the same character.
  // shortcut: a tagged template's raw text would change too, and the runtime has none with such a character.
  const code = result.outputFiles[0].text.replace(/[^\x00-\x7f]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return { code, inputs };
}
