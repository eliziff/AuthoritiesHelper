// The engine's parse cache, kept by the page (parse-cache-store.mjs) by source hash so a later visit does not parse a PDF
// again. A runtime parses its own PDFs, in its own engine (page-bridge.mjs gives each source one runtime): before it
// opens a source, what the page kept of it is put where the engine reads it; after a parse, what the source's readings
// wrote goes back to the page.
import fs from "./node/fs.mjs";

let asked = 0;
const answers = new Map();
/** The page's reply to a "parse-cache" get. */
export function parseCacheAnswered({ id, files }) {
  answers.get(id)?.(files ?? null);
  answers.delete(id);
}
const fromPage = (sha256) => new Promise((resolve) => {
  const id = ++asked;
  answers.set(id, resolve);
  self.postMessage({ type: "parse-cache", op: "get", id, sha256 });
});

// The files the engine wrote, in order, as its host tells of each (wasi.mjs `written`): what a parse wrote is told from
// them. The cache was once listed whole before and after each parse, 0.8 s of the 9.6 s a runtime spent on 120 sources.
const wrote = [];
let dropped = 0;
/** A file the engine opened to write, or moved into place. */
export function engineWrote(path) {
  wrote.push(path);
  if (wrote.length > 4096) dropped += wrote.splice(0, 2048).length;
}

// Each source's cache files in this runtime, by hash; a source asked of the page once a visit.
const kept = new Map();

export const parseCache = {
  /** What the page kept of this source, where the engine reads it. */
  async seed(sha256) {
    if (!sha256 || kept.has(sha256)) return;
    kept.set(sha256, new Set());
    for (const [path, content] of await fromPage(sha256) ?? []) {
      fs.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
      fs.writeFileSync(path, content);
      kept.get(sha256).add(path);
    }
  },
  /** A mark of what the engine has written so far: what a parse after it wrote is told from it. */
  before: () => dropped + wrote.length,
  /** Gives the page this source's cache files: those it kept, and those written under `directory` since `before`. */
  store(sha256, directory, before) {
    const paths = kept.get(sha256) ?? new Set();
    kept.set(sha256, paths);
    for (const path of wrote.slice(Math.max(0, before - dropped))) if (path.startsWith(`${directory}/`)) paths.add(path);
    const present = [...paths].filter((path) => fs.existsSync(path));
    const copies = present.map((path) => [path, new Uint8Array(fs.readFileSync(path))]);
    self.postMessage({ type: "parse-cache", op: "put", sha256, files: copies }, copies.map(([, content]) => content.buffer));
  },
};
