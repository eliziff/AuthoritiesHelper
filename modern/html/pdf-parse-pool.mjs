// PDFs are parsed in Workers beside the runtime (parse-worker.mjs), a few at once, and the
// parse cache they write is kept by source hash: in this runtime's filesystem, where its own
// engine reads documents from it, and in the page's store, so a later visit does not parse
// the same PDF again. A Worker left idle is closed, and the memory its parse used with it.
/* global __PARSE_WORKER__ */
import fs from "./node/fs.mjs";

const PARSERS = Math.max(1, Math.min(2, Math.floor((globalThis.navigator?.hardwareConcurrency ?? 4) / 4)));
const IDLE_MS = 30_000;
// Kept in this runtime's memory; the page's store keeps more, and a parse refills from it.
const MEMORY_LIMIT = 32 * 1024 * 1024;

let engine, source, store;
const idle = [], queue = [];
let running = 0;

// `warm`: a text the worker's engine reads as it starts, so its first parse finds the citation grammars built.
function spawn(warm) {
  source ??= URL.createObjectURL(new Blob([__PARSE_WORKER__], { type: "text/javascript" }));
  const worker = new Worker(source, { name: "authorities-pdf-parse" });
  worker.postMessage({ module: engine, warm });
  return worker;
}

// Release a used parser after its idle window; DOCX-only sessions never start one.
function park(worker) {
  const parked = { worker, timer: setTimeout(() => {
    idle.splice(idle.indexOf(parked), 1); worker.terminate();
  }, IDLE_MS) };
  idle.push(parked);
}

function run(job) {
  return new Promise((resolve, reject) => {
    const entry = { job, resolve, reject };
    const abort = () => {
      reject(job.signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      const queued = queue.indexOf(entry);
      if (queued >= 0) { queue.splice(queued, 1); return; }
      // A parse under way cannot be interrupted; its Worker is closed instead.
      entry.worker.onmessage = entry.worker.onerror = null;
      entry.worker.terminate();
      running -= 1; drain();
    };
    job.signal?.addEventListener("abort", abort, { once: true });
    entry.done = () => job.signal?.removeEventListener("abort", abort);
    queue.push(entry); drain();
  });
}

function drain() {
  while (running < PARSERS && queue.length) {
    const entry = queue.shift(), { job } = entry;
    const parked = idle.pop();
    clearTimeout(parked?.timer);
    const worker = entry.worker = parked?.worker ?? spawn();
    running += 1;
    const finish = (settle) => {
      worker.onmessage = worker.onerror = null;
      entry.done();
      running -= 1;
      settle();
      if (worker.healthy) park(worker); else worker.terminate();
      drain();
    };
    worker.healthy = true;
    worker.onmessage = ({ data }) => data.started || finish(() => {
      data.error ? entry.reject(new Error(data.error)) : entry.resolve(data);
    });
    worker.onerror = (event) => {
      event.preventDefault?.(); worker.healthy = false;
      finish(() => entry.reject(new Error(event.message || "The PDF parser stopped.")));
    };
    // What earlier parses of this source left, as copies: the filesystem keeps its own buffers.
    const cache = [...kept.get(job.sha256) ?? []].filter((path) => fs.existsSync(path))
      .map((path) => [path, new Uint8Array(fs.readFileSync(path))]);
    worker.postMessage({ id: 1, op: job.op, bytes: job.bytes, request: job.request, cache },
      [job.bytes.buffer, ...cache.map(([, content]) => content.buffer)]);
  }
}

// The cache files each source's parses wrote, least recently used first.
const kept = new Map();
// Sources the page's store had nothing for this visit.
const unstored = new Set();
let asked = 0;
const answers = new Map();

function askPage(sha256) {
  const id = ++asked;
  return new Promise((resolve) => {
    answers.set(id, resolve);
    self.postMessage({ type: "parse-cache", op: "get", id, sha256 });
  });
}
/** The page's reply to askPage. */
export function parseCacheAnswered({ id, files }) {
  answers.get(id)?.(files ?? null);
  answers.delete(id);
}

export const pageParseCache = {
  get: askPage,
  put(sha256, files) {
    self.postMessage({ type: "parse-cache", op: "put", sha256, files },
      files.map(([, content]) => content.buffer));
  },
};

function keep(sha256, files) {
  const paths = kept.get(sha256) ?? new Set();
  kept.delete(sha256); kept.set(sha256, paths);
  for (const [path, content] of files) {
    fs.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    fs.writeFileSync(path, content);
    paths.add(path);
  }
  const size = (path) => { try { return fs.statSync(path).size; } catch { return 0; } };
  let total = [...kept.values()].reduce((sum, set) => sum + [...set].reduce((bytes, path) => bytes + size(path), 0), 0);
  for (const [other, set] of kept) {
    if (total <= MEMORY_LIMIT || other === sha256) break;
    for (const path of set) { total -= size(path); fs.rmSync(path, { force: true }); }
    kept.delete(other);
  }
}

/** Makes the parse cache kept for this source readable by the runtime's engine. */
export async function seed(sha256) {
  if (!sha256) return;
  const paths = kept.get(sha256);
  if (paths && [...paths].every((path) => fs.existsSync(path))) {
    kept.delete(sha256); kept.set(sha256, paths); return;
  }
  if (unstored.has(sha256)) return;
  const files = await store.get(sha256);
  if (files?.length) keep(sha256, files); else unstored.add(sha256);
}

/** A parse Worker's job on a source (`op`), the cache files it writes kept here and in the page's store. */
async function parsed(op, bytes, request) {
  const sha256 = request.expectedSourceSha256;
  const { summary, files } = await run({ op, sha256, bytes: new Uint8Array(bytes), request });
  keep(sha256, files);
  unstored.delete(sha256);
  store.put(sha256, [...kept.get(sha256)].map((path) => [path, new Uint8Array(fs.readFileSync(path))]));
  return summary;
}

export const pdfParser = {
  start(module, cache) { engine = module; store = cache; },
  /** A parser started, its engine reading `text`, while the page waits for its first PDF; kept, unlike an idle one,
   *  until that parse. */
  warm(text) { if (!idle.length && !running) idle.push({ worker: spawn(text) }); },
  /** preparePdfDocument, in a parse Worker: the engine asks only for a reading it has no cache of (its cache key
   *  computed, its request named by `expectedSourceSha256`), and only once at a time. The cache files it writes are
   *  kept here and in the page's store. */
  async prepare(bytes, request) {
    return parsed("prepare", bytes, request);
  },
  /** pdfPagesNeedingOcr, in a parse Worker: the extraction it reads is kept with the source's parse cache, so the
   *  parse after the recognition reads it back instead of extracting the PDF a second time. */
  async pagesNeedingOcr(bytes, request) {
    return parsed("pagesNeedingOcr", bytes, request);
  },
  seed,
};
