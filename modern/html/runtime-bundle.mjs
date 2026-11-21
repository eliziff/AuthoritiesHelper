// Bundles the Authorities runtime (Beaver's shared application code) for a browser Worker.
// Node built-ins and undici resolve to this directory's browser adapters;
// everything else is the same source the loopback package bundles.
import { createRequire } from "node:module";
import path from "node:path";
import { localOnly, sharedContractSource } from "../scripts/authorities-package/bundle.mjs";

// The Beaver checkout being built: the one a build names (BEAVER_CHECKOUT; a worktree reaches this folder by a link),
// else the one holding this folder.
const repo = path.resolve(process.env.BEAVER_CHECKOUT || path.join(import.meta.dirname, "../../.."));
const here = path.join(repo, "AuthoritiesHelper/modern/html"), backend = path.join(repo, "backend");
const require = createRequire(import.meta.url);
const own = (file) => path.join(here, file);
const SUBSTITUTES = {
  fs: own("node/fs.mjs"), "fs/promises": own("node/fs-promises.mjs"), crypto: own("node/crypto.mjs"),
  os: own("node/os.mjs"), url: own("node/url.mjs"), net: own("node/net.mjs"), dns: own("node/dns.mjs"),
  "dns/promises": own("node/dns.mjs"), "stream/promises": own("node/stream-promises.mjs"),
  child_process: own("node/unavailable.mjs"), sqlite: own("node/unavailable.mjs"),
  diagnostics_channel: own("node/diagnostics-channel.mjs"),
  path: require.resolve("path-browserify"), stream: require.resolve("readable-stream"),
  util: require.resolve("util/"), events: require.resolve("events/"), buffer: require.resolve("buffer/"),
  undici: own("undici.mjs"),
};

export const browserRuntime = (substitutes = SUBSTITUTES) => ({
  name: "authorities-browser-runtime",
  setup(build) {
    build.onResolve({ filter: /[\\/]pdfProfile$/ }, () => ({ path: own("pdf-profile.mjs") }));
    build.onResolve({ filter: /^(?:node:)?[a-z_]+(?:\/[a-z_]+)?$/ }, ({ path: name, importer }) => {
      // readable-stream probes for a native stream; it is the stream implementation here.
      if (name === "stream" && /node_modules[\\/]readable-stream[\\/]/.test(importer)) return { path: own("node/absent.mjs") };
      const substitute = substitutes[name.replace(/^node:/, "")];
      return substitute ? { path: substitute } : null;
    });
  },
});

// The works pack left out: its module is an empty pack.
const withoutWorkExtents = {
  name: "without-work-extents",
  setup(build) {
    build.onResolve({ filter: /work-extents-data\.mjs$/u }, () => ({ path: "work-extents-data", namespace: "without-work-extents" }));
    build.onLoad({ filter: /.*/u, namespace: "without-work-extents" }, () => ({ contents: 'export default "";', loader: "js" }));
  },
};

// `plugins` run first: a product built on this runtime (ALR) supplies its own operations through them.
// `localStores`: the runtime reads local legal data files the page gives it (node/sqlite.mjs, with SQLite's
// WebAssembly build, and the "mount-store" operation in runtime-worker.mjs); without it, neither is part of it.
// `ukCaseLaw`: the runtime reaches the National Archives' Find Case Law for UK decisions (undici.mjs).
// `network: false`: the runtime reaches nothing off the computer, not A2AJ, a court publisher or the publisher PDF
// service (undici.mjs); its sources are the local stores and the files the person attaches.
// `workExtents: false`: the runtime holds no works pack (shared/work-extents-data.mjs, 2.6 MB, 0.7 MB gzipped), and the citation
// engine's locator rules know no work's extent.
export async function bundleRuntime({ plugins = [], localStores = false, ukCaseLaw = false, network = true,
  workExtents = true, citedCases = "resolve" } = {}) {
  const { build } = createRequire(path.join(backend, "package.json"))("esbuild");
  const options = {
    absWorkingDir: backend, bundle: true, write: false, preserveSymlinks: true,
    platform: "browser", format: "iife", target: "es2022", minify: true, legalComments: "none",
    mainFields: ["browser", "module", "main"], conditions: ["worker", "browser"],
    inject: [own("node/globals.mjs")], logLevel: "warning",
    plugins: [...plugins, sharedContractSource, localOnly, ...workExtents ? [] : [withoutWorkExtents],
      browserRuntime(localStores ? { ...SUBSTITUTES, sqlite: own("node/sqlite.mjs") } : SUBSTITUTES)],
    ...localStores ? { loader: { ".wasm": "binary" } } : {},
  };
  const result = await build({ ...options, entryPoints: [own("runtime-worker.mjs")], metafile: true,
    // Server code locates siblings from its own directory; the runtime has one virtual root.
    define: { "process.env.NODE_ENV": '"production"', __dirname: '"/app"', __filename: '"/app/runtime.js"',
      __LOCAL_STORES__: String(localStores),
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
