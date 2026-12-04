import { decodeBase122, inflateAsset } from "../browser-ocr/packed-asset.mjs";
import { holdBackground, recognizePdf, readRecognizedText, recognitionWaiting } from './recognize-pdf.mjs';
import { readA2AJStore, writeA2AJStore, writeA2AJLocalOnly } from './a2aj-idb-store.mjs';
import { decodeFrame, encodeFrame } from './runtime-frames.mjs';import { lazy, spent } from './payload-blocks.mjs';
// Runs before the Authorities workspace in the self-contained HTML. It starts the
// runtime Worker, supplies the direct Authorities operation client and serves
// PDF.js standard fonts. External requests still go to the network.
/* global __AUTHORITIES_PAYLOAD__ */

const FONTS = "/pdfjs-standard-fonts/";
// The payload's shape; each large string sits in a data element after the page (payload-blocks.mjs).
const parsed = new Promise((resolve) => document.readyState === "loading"
  ? document.addEventListener("DOMContentLoaded", resolve, { once: true }) : resolve());
const payload = lazy(__AUTHORITIES_PAYLOAD__);
const native = globalThis.AUTHORITIES_NATIVE_RUNTIME;
globalThis.AUTHORITIES_ASSETS = payload.ocr;
if (!native) globalThis.AUTHORITIES_PDF_TEXT = {
  read: readRecognizedText,
  waiting: recognitionWaiting,
  async prepare(product, role, file, priority, scanned, signal, completed) {
    const hash = product.state.bindings[role].lastSeen.sha256;
    const pages = scanned ? [...new Set([...(priority ?? []).filter(page=>scanned.includes(page)),...scanned])]
      .map(page=>page-1) : undefined;
    await recognizePdf(new Uint8Array(await file.arrayBuffer()),hash,pages,signal,completed,(priority ?? []).map(page=>page-1),
      product.state.authorityOrder.findIndex(id=>product.state.authorities[id].source.sources?.some(source=>source.bindingRole===role)));
  },
};
const inflate = inflateAsset;
// An asset the page uses once: its encoded text is read as the inflating starts, and dropped.
const inflateOnce = (packed) => { const inflated = inflate(packed); spent(packed); return inflated; };
const UNPACK_SRC = `(${((decode) => {
  onmessage = async ({ data: { id, text, compile, mime } }) => {
    try {
      const raw = text.startsWith("~") ? decode(text) : Uint8Array.fromBase64
        ? Uint8Array.fromBase64(text) : Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
      const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"));
      if (compile) {
        const module = await WebAssembly.compileStreaming(new Response(stream, { headers: { "Content-Type": "application/wasm" } }));
        postMessage({ id, module });
      } else {
        const buf = await new Response(stream).arrayBuffer();
        if (mime) postMessage({ id, dataUrl: new FileReaderSync().readAsDataURL(new Blob([buf], { type: mime })) });
        else postMessage({ id, buf }, [buf]);
      }
    } catch (e) { postMessage({ id, error: e?.message ?? String(e) }); }
  };
}).toString()})(${decodeBase122.toString()});`;
let unpacker = null, unpackIdle;
const unpackOffMain = (packed, compile = false, mime = null) => {
  if (typeof packed !== "string") {
    const response = inflateOnce(packed);
    if (compile)
      return response.then((r) => WebAssembly.compileStreaming(new Response(r.body, { headers: { "Content-Type": "application/wasm" } })));
    return response.then((r) => r.arrayBuffer()).then((buf) => !mime ? buf : new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob([buf], { type: mime }));
    }));
  }
  if (!unpacker) {
    const url = URL.createObjectURL(new Blob([UNPACK_SRC], { type: "text/javascript" }));
    const worker = new Worker(url, { name: "authorities-unpack" });
    URL.revokeObjectURL(url);
    const waiting = new Map();
    let seq = 0;
    worker.onmessage = ({ data }) => {
      const slot = waiting.get(data.id);
      if (!slot) return;
      waiting.delete(data.id);
      if (data.error) slot.reject(new Error(data.error)); else slot.resolve(data.dataUrl ?? data.module ?? data.buf);
      if (!waiting.size) unpackIdle = setTimeout(() => { if (!waiting.size && unpacker === entry) { worker.terminate(); unpacker = null; } }, 200);
    };
    worker.onerror = (e) => { for (const slot of waiting.values()) slot.reject(new Error(e.message)); waiting.clear(); unpacker = null; };
    const entry = { worker, waiting, next: () => ++seq };
    unpacker = entry;
  }
  clearTimeout(unpackIdle);
  const entry = unpacker, id = entry.next();
  return new Promise((resolve, reject) => {
    entry.waiting.set(id, { resolve, reject });
    entry.worker.postMessage({ id, text: packed, compile, mime });
    spent(packed);
  });
};
const unpackAsset = (packed, compile = false, mime = null) => unpackOffMain(
  typeof packed === "string" ? packed : { url: new URL(packed.url, location.href).href }, compile, mime);
globalThis.AUTHORITIES_UNPACK = (packed, mime) => unpackAsset(packed, false, mime);
// The viewer's PDF.js worker, inflated off the main thread once when PDF.js first asks, as a data: URL: a module worker
// started from a file:// page cannot load a blob:null one.
let viewerWorker;
globalThis.AUTHORITIES_PDF_WORKER_URL = () => viewerWorker ??= parsed.then(() => unpackAsset(payload.viewerPdfWorker, false, "text/javascript"));
// PDF.js's image decoders, by file name, as data: URLs for the viewer and the recognizer alike.
let decoders;
globalThis.AUTHORITIES_PDF_DECODERS = () => decoders ??= parsed.then(() => Promise.all(Object.entries(payload.pdfDecoders)
  .map(async ([name, packed]) => [name, await unpackAsset(packed, false, "application/wasm")]))).then(Object.fromEntries);

let nextId = 0;
// A desktop program runs the runtime itself, natively, and names where the page reaches it
// (../webview/native-runtime.mjs); its page carries no runtime or engine.
// The runtime is carried gzipped: it is inflated off the main thread, then started as its Worker.
let runtimeCode;
// The engine, compiled once as it streams in, for every runtime the page starts: a compiled module is shared, not copied.
let engineModule, docAsset;
const compiledEngine = () => engineModule ??= parsed.then(() => payload.engine).then((engine) => unpackAsset(engine, true));
const preparedDoc = () => docAsset ??= parsed.then(() => payload.doc).then((doc) => doc
  ? unpackAsset(doc).then((buffer) => new Uint8Array(buffer)) : null);

/** The program's runtime as a Worker is spoken to: messages go in POST bodies, in order, and come back from a
 *  request the program holds until it has some. Bytes travel as bytes (runtime-frames.mjs). */
function nativeChannel(base) {
  const session = crypto.randomUUID(), outgoing = [];
  const address = (path) => new URL(`${base}${path}?session=${session}`, location.href);
  let sending = false, stopped = false;
  // The program serves every page open at once; this one's work ends as it goes (a reload, a closed Word pane).
  const close = () => { stopped = true; navigator.sendBeacon(address("close")); };
  addEventListener("pagehide", close, { once: true });
  const channel = { onmessage: null, onerror: null, terminate: close };
  const fail = (error) => { if (!stopped) { stopped = true; channel.onerror?.({ message: error.message }); } };
  const answered = async (response) => {
    if (!response.ok) throw new Error(await response.text().catch(() => "") || `the program answered ${response.status}`);
    return response;
  };
  async function send() {
    sending = true;
    try {
      while (outgoing.length && !stopped)
        await fetch(address("send"), { method: "POST", body: encodeFrame(outgoing.splice(0)),
          headers: { "Content-Type": "application/octet-stream" } }).then(answered);
    } catch (error) { fail(error); } finally { sending = false; }
  }
  channel.postMessage = (message) => { outgoing.push(message); if (!sending) void send(); };
  void (async () => {
    while (!stopped) {
      const response = await fetch(address("poll"), { cache: "no-store" }).then(answered);
      if (response.status === 204) continue;
      for (const data of decodeFrame(new Uint8Array(await response.arrayBuffer()))) if (!stopped) channel.onmessage?.({ data });
    }
  })().catch(fail);
  return channel;
}

/** The runtime Worker, with what it was asked and why it stopped. */
function startRuntime() {
const pending = new Map(), recognition = new Map();
let worker, failure = null;
const ready = (native ? Promise.resolve([null, null, null])
  : Promise.all([runtimeCode ??= parsed.then(() => inflateOnce(payload.runtime)).then((response) => response.blob()),
    compiledEngine(), preparedDoc()]))
  .then(([code, module, doc]) => new Promise((resolve, reject) => {
  const workerUrl = code && URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  worker = native ? nativeChannel(native) : new Worker(workerUrl, { name: "authorities-runtime" });
  const stop = (message) => {
    // Before start-up this rejects `ready`; afterwards it ends every open request.
    if (workerUrl) URL.revokeObjectURL(workerUrl);
    for (const controller of recognition.values()) controller.abort();
    recognition.clear();
    failure = new Error(`Authorities stopped working: ${message}. Reload the page to continue.`);
    reject(failure);
    for (const request of [...pending.values()]) request.fail(failure);
  };
  worker.onerror = (event) => stop(event.message);
  worker.onmessage = ({ data }) => {
    if (data.type === "cancel-recognition") { recognition.get(data.id)?.abort(); return; }
    if (data.type === "recognize") {
      const controller = new AbortController(); recognition.set(data.id, controller);
      recognizePdf(data.bytes, data.sourceSha256, data.pages, controller.signal,
        recognized => worker.postMessage({ type: 'recognize-progress', id: data.id, recognized })).then(
        result => worker.postMessage({ type: 'recognized', id: data.id, result }),
        error => worker.postMessage({ type: 'recognized', id: data.id, error: error.message })).finally(() => recognition.delete(data.id));
      return;
    }
    // Publisher PDFs kept by the page's own store (registered by the workspace), by URL and hash.
    if (data.type === "source-pdf") {
      Promise.resolve(globalThis.AUTHORITIES_SOURCE_PDFS?.read(data.url)).catch(() => null).then((bytes) =>
        worker.postMessage({ type: "source-pdf", id: data.id, bytes: bytes ?? null }, bytes ? [bytes.buffer] : []));
      return;
    }
    // Local A2AJ SQLite Blob + offline preference in IndexedDB (works on file://).
    if (data.type === "a2aj-idb") {
      const done = data.op === "read" ? readA2AJStore()
        : data.op === "write" ? writeA2AJStore(data.blob, data.localOnly)
        : data.op === "local-only" ? writeA2AJLocalOnly(data.localOnly)
        : Promise.reject(new Error(`Unknown a2aj-idb op: ${data.op}`));
      done.then(
        (result) => worker.postMessage({ type: "a2aj-idb", id: data.id, result }),
        (error) => worker.postMessage({ type: "a2aj-idb", id: data.id, error: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    if (data.type === "source-pdf-fetched") {
      Promise.resolve(globalThis.AUTHORITIES_SOURCE_PDFS?.remember(data.url, data.sha256)).catch(() => {});
      return;
    }
    // Answers sources gave to lookups, kept by the page's store until they expire.
    if (data.type === "source-answer") {
      Promise.resolve(globalThis.AUTHORITIES_SOURCE_ANSWERS?.read(data.url)).catch(() => null).then((body) =>
        worker.postMessage({ type: "source-answer", id: data.id, body: body ?? null }));
      return;
    }
    if (data.type === "source-answer-fetched") {
      Promise.resolve(globalThis.AUTHORITIES_SOURCE_ANSWERS?.remember(data.url, data.body, data.expires)).catch(() => {});
      return;
    }
    if (data.type === "ready") { if (workerUrl) URL.revokeObjectURL(workerUrl); return resolve(); }
    if (data.type === "failed") return stop(data.message);
    const request = pending.get(data.id);
    if (!request) return;
    if (data.type === "progress") request.progress?.(data.message);
    else if (data.type === "quote-progress") request.quoteProgress?.(data.value);
    else if (data.type === "source-progress") request.sourceProgress?.(data.value);
    else if (data.type === "result") request.resolve(data.result);
    else if (data.type === "error") request.fail(Object.assign(new Error(data.message), { status: data.status,
      ...(data.code ? { code: data.code } : {}) }));
  };
  // The runtime warms its engine before its first document (runtime-worker.mjs).
  worker.postMessage(native ? { type: "init" } : { type: "init", warm: true, module, doc,
    providerServiceUrl: globalThis.ALR_PROVIDER_SERVICE_URL
    ? new URL(globalThis.ALR_PROVIDER_SERVICE_URL, location.href).href : undefined,
    pdfServiceUrl: globalThis.ALR_PDF_SERVICE_URL ? new URL(globalThis.ALR_PDF_SERVICE_URL, location.href).href : undefined });
}));
ready.catch(() => { /* each request reports it */ });
return { ready, pending, drafts: new WeakMap(), recentDrafts: [],
  post: (message, transfer) => worker.postMessage(message, transfer), close: () => worker?.terminate(),
  get failure() { return failure; } };
}
// Persistent main runtime + on-demand parallel worker pool (sharing the compiled WebAssembly.Module) for heavy PDF/annotation ops.
let runtime;
const pool = [];
const POOL_MAX = Math.min(4, Math.max(2, (globalThis.navigator?.hardwareConcurrency || 4) - 1));
const POOL_IDLE_MS = 10_000;
const PARALLEL_OPS = new Set(["annotations", "pdf", "source-read", "source-text", "excerpt-pages", "source-quotes", "book-front", "pdf-authority"]);
const workerByRole = new Map();
function scheduleIdleReclaim(worker) {
  if (worker === runtime) return;
  clearTimeout(worker.idleTimer);
  if (worker.pending.size > 0) return;
  worker.idleTimer = setTimeout(() => {
    const idx = pool.indexOf(worker);
    if (idx !== -1 && worker.pending.size === 0) {
      pool.splice(idx, 1);
      for (const [k, v] of workerByRole) if (v === worker) workerByRole.delete(k);
      worker.close();
    }
  }, POOL_IDLE_MS);
}
const mounts = new Map();
function withMounts(started) {
  const ready = started.ready, given = [...mounts.values()];
  if (!given.length) return started;
  started.ready = ready.then(() => Promise.all(given.map((input) => ask(started, "mount-store", input))));
  started.ready.catch(() => { /* each request reports it */ });
  return started;
}
function mainRuntime() {
  if (runtime?.failure) { runtime.close(); runtime = undefined; }
  return runtime ??= withMounts(startRuntime());
}
function runtimeFor(operation, input) {
  const main = mainRuntime();
  if (native || !PARALLEL_OPS.has(operation)) return main;
  for (let i = pool.length - 1; i >= 0; i--) {
    if (pool[i].failure) {
      for (const [k, v] of workerByRole) if (v === pool[i]) workerByRole.delete(k);
      pool[i].close();
      pool.splice(i, 1);
    }
  }
  const roleKey = input?.bindingRole ?? input?.role;
  if (roleKey) {
    const pinned = workerByRole.get(roleKey);
    if (pinned && !pinned.failure && (pinned === main || pool.includes(pinned))) {
      clearTimeout(pinned.idleTimer);
      return pinned;
    }
  }
  if (main.pending.size === 0) {
    if (roleKey) workerByRole.set(roleKey, main);
    return main;
  }
  const idle = pool.find((w) => w.pending.size === 0);
  if (idle) {
    clearTimeout(idle.idleTimer);
    if (roleKey) workerByRole.set(roleKey, idle);
    return idle;
  }
  if (pool.length < POOL_MAX - 1) {
    const extra = withMounts(startRuntime());
    pool.push(extra);
    if (roleKey) workerByRole.set(roleKey, extra);
    return extra;
  }
  const chosen = [main, ...pool].reduce((best, w) => (w.pending.size < best.pending.size ? w : best), main);
  if (roleKey) workerByRole.set(roleKey, chosen);
  return chosen;
}
// The runtime starts as soon as the page parses, so WASM compilation and warmup overlap initial setup.
void parsed.then(() => setTimeout(mainRuntime, 0));

let nextDraftId = 0;
function draftPayload(asked, input) {
  if (!input?.draft || typeof input.draft !== "object") return { payload: input };
  const existing = asked.drafts.get(input.draft);
  if (existing) return { payload: { ...input, draft: undefined, draftId: existing }, draft: input.draft, draftId: existing };
  const draftId = String(++nextDraftId);
  return { payload: { ...input, draftId }, draft: input.draft, draftId };
}
function rememberDraft(asked, draft, draftId) {
  if (!draft) return;
  asked.drafts.set(draft, draftId);
  const index = asked.recentDrafts.indexOf(draft);
  if (index !== -1) asked.recentDrafts.splice(index, 1);
  asked.recentDrafts.push(draft);
  if (asked.recentDrafts.length > 4) asked.drafts.delete(asked.recentDrafts.shift());
}

/** `operation` asked of the runtime `asked`. */
function ask(asked, operation, input, { signal, progress, quoteProgress, sourceProgress } = {}) {
  const { post, pending } = asked;
  const { payload, draft, draftId } = draftPayload(asked, input);
  const id = ++nextId;
  let built;
  if (operation === "build") holdBackground(new Promise(resolve => { built = resolve; }));
  return new Promise((resolve, reject) => {
    clearTimeout(asked.idleTimer);
    const finish = () => { pending.delete(id); signal?.removeEventListener("abort", onAbort); built?.(); scheduleIdleReclaim(asked); };
    const onAbort = () => { post({ type: "abort", id }); finish(); reject(new DOMException("The operation was aborted.", "AbortError")); };
    pending.set(id, { progress, quoteProgress, sourceProgress,
      resolve: result => { finish(); rememberDraft(asked, draft, draftId); resolve(result); },
      fail: error => { finish(); reject(error); } });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      post({ type: "operation", id, operation, input: payload }, (payload.files ?? []).map(file => file.bytes.buffer));
    } catch (error) { pending.get(id)?.fail(error); }
  });
}

globalThis.AUTHORITIES_OPERATIONS = async (operation, input, options = {}) => {
  const { signal } = options;
  signal?.throwIfAborted();
  const asked = runtimeFor(operation, input);
  if (operation === "mount-store" && !native) mounts.set(input.store, input);
  await asked.ready;
  signal?.throwIfAborted();
  if (asked.failure) throw asked.failure;
  try {
    const result = await ask(asked, operation, input, options);
    if (!native && result?.mount) {
      mounts.set(result.mount.store, result.mount);
      const { mount: _mount, ...rest } = result;
      return rest;
    }
    return result;
  }
  catch (error) {
    if (!native && (operation === "a2aj-install" || operation === "a2aj-remove")) mounts.delete("a2aj");
    throw error;
  }
};

/** The page-relative path the loopback server would see, or null for another site.
 *  From a Windows file the workspace's "/api/..." resolves to file:///C:/api/...:
 *  file URLs keep the drive letter, so it is not part of the route. */
function localRoute(url, page) {
  if (url.protocol === "file:") return url.pathname.replace(/^\/[A-Za-z]:(?=\/)/u, "");
  return url.origin === page.origin ? url.pathname : null;
}

const nativeFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  const route = localRoute(url, location);
  if (route?.startsWith(FONTS)) {
    await parsed;
    const name = route.slice(FONTS.length), font = Object.hasOwn(payload.fonts, name) && payload.fonts[name];
    // The fonts are carried gzipped and inflated as PDF.js asks for each.
    return font ? inflate(font) : new Response(null, { status: 404 });
  }
  // A browser cannot read other local files; say which one instead of "Failed to fetch".
  if (url.protocol === "file:") return new Response(JSON.stringify({ detail: `Authorities has no file at ${route}` }),
    { status: 404, headers: { "Content-Type": "application/json" } });
  return nativeFetch(input, init);
};
