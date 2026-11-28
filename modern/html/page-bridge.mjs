import { inflateAsset } from "../browser-ocr/packed-asset.mjs";
import { holdBackground, recognizePdf, readRecognizedText, recognitionWaiting } from './recognize-pdf.mjs';
import { readParseCache, writeParseCache } from './parse-cache-store.mjs';
import { decodeFrame, encodeFrame } from './runtime-frames.mjs';import { lazy, spent } from './payload-blocks.mjs';
import { readEngineImage, writeEngineImage } from './engine-image-store.mjs';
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
// An asset the page uses once: its base64 is decoded as the inflating starts, and dropped.
const inflateOnce = (packed) => { const inflated = inflate(packed); spent(packed); return inflated; };
// The viewer's PDF.js worker, inflated once when PDF.js first asks, as a data: URL: a module worker
// started from a file:// page cannot load a blob:null one.
let viewerWorker;
globalThis.AUTHORITIES_PDF_WORKER_URL = () => viewerWorker ??= parsed.then(() => inflate(payload.viewerPdfWorker)).then(response => response.blob())
  .then((blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(new Blob([blob], { type: "text/javascript" }));
  }));
// PDF.js's image decoders, by file name, as data: URLs for the viewer and the recognizer alike.
let decoders;
globalThis.AUTHORITIES_PDF_DECODERS = () => decoders ??= parsed.then(() => Promise.all(Object.entries(payload.pdfDecoders)
  .map(async ([name, packed]) => [name, await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error);
    inflate(packed).then(response => response.blob()).then((blob) => reader.readAsDataURL(new Blob([blob], { type: "application/wasm" })), reject);
  })]))).then(Object.fromEntries);

let nextId = 0;
// A desktop program runs the runtime itself, natively, and names where the page reaches it
// (../webview/native-runtime.mjs); its page carries no runtime or engine.
// The runtime is carried gzipped: it is inflated off the main thread, then started as its Worker.
let runtimeCode;
// The engine, compiled once as it streams in, for every runtime the page starts: a compiled module is shared, not copied.
let engineModule, docAsset;
const compiledEngine = () => engineModule ??= parsed.then(() => payload.engine).then((engine) => inflateOnce(
  typeof engine === "string" ? engine : { url: new URL(engine.url, location.href).href })).then((response) =>
  WebAssembly.compileStreaming(new Response(response.body, { headers: { "Content-Type": "application/wasm" } })));
const preparedDoc = () => docAsset ??= parsed.then(() => payload.doc).then((doc) => doc
  ? inflateOnce(typeof doc === "string" ? doc : { url: new URL(doc.url, location.href).href })
      .then((response) => response.arrayBuffer()).then((buffer) => new Uint8Array(buffer))
  : null);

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
let worker, failure = null, engineBytes = 0;
// The draft's runtime starts from a warmed engine's memory where the page kept one (engine-image-store.mjs).
const ready = (native ? Promise.resolve([null, null, null, null]) : Promise.all([runtimeCode ??= parsed.then(() => inflateOnce(payload.runtime))
  .then(response => response.blob()), compiledEngine(), readEngineImage(payload.engineId), preparedDoc()]))
  .then(([code, module, image, doc]) => new Promise((resolve, reject) => {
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
    // A runtime's engine, warmed and not yet used, kept for the runtimes started after it; or one it could not start from, dropped.
    if (data.type === "engine-image") { void writeEngineImage(payload.engineId, data.memory); return; }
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
    // The engine's parse cache, kept by source hash for later visits.
    if (data.type === "parse-cache") {
      if (data.op === "put") { writeParseCache(data.sha256, data.files); return; }
      readParseCache(data.sha256).then((files) => worker.postMessage({ type: "parse-cache", id: data.id, files },
        (files ?? []).map(([, content]) => content.buffer)));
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
    if (data.type === "result") engineBytes = data.engineBytes ?? engineBytes;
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
  worker.postMessage(native ? { type: "init" } : { type: "init", warm: true, module, engineId: payload.engineId, image, doc,
    providerServiceUrl: globalThis.ALR_PROVIDER_SERVICE_URL
    ? new URL(globalThis.ALR_PROVIDER_SERVICE_URL, location.href).href : undefined,
    pdfServiceUrl: globalThis.ALR_PDF_SERVICE_URL ? new URL(globalThis.ALR_PDF_SERVICE_URL, location.href).href : undefined });
}));
ready.catch(() => { /* each request reports it */ });
return { ready, pending, drafts: new WeakMap(), recentDrafts: [],
  post: (message, transfer) => worker.postMessage(message, transfer), close: () => worker?.terminate(),
  get failure() { return failure; }, get engineBytes() { return engineBytes; } };
}
// Two runtimes do the page's work. The draft's makes every change the user asks for, the book and its previews; the
// reading runtime finds the sources and reads them ahead (their pages, their marks, the check of the brief against
// them), work that holds an engine for seconds at a time: a tab label waited 23 s behind one statute read. What one
// runtime reads is kept in the page's parse cache, where the other finds it.
const READING = new Set(["sources", "excerpt-pages", "annotations", "source-read", "discrepancies"]);
const runtimes = { draft: undefined, reading: undefined };
// The stores the page gave its runtimes (mount-store), given again to one it starts after.
const mounts = new Map();
/** A runtime started after the page gave it stores: given those it had been given by then, as it starts. */
function withMounts(started) {
  const ready = started.ready, given = [...mounts.values()];
  started.ready = ready.then(() => Promise.all(given.map((input) => ask(started, "mount-store", input))));
  started.ready.catch(() => { /* each request reports it */ });
  return started;
}
/** The page's runtime for `role`, started if it has none: its first, one it gave up while idle, or one that stopped
 *  (what that one read is in the page's store, and the next reads it from there). A desktop program's runtime is
 *  native and does both. */
function runtimeFor(role = "draft") {
  if (native) role = "draft";
  const running = runtimes[role];
  if (running?.failure) { clearTimeout(running.idle); running.close(); runtimes[role] = undefined; }
  if (!runtimes[role]) rested(runtimes[role] = withMounts(startRuntime()));
  return runtimes[role];
}
const mainRuntime = () => runtimeFor("draft");
// A runtime left idle is closed, and its engine's memory with it (124 MB warmed, 230 MB after a book of 120
// authorities, none of which an engine ever gives back): what it read is in the page's store, and the next reads it
// from there. It starts from a warmed engine's memory where the page kept one (engine-image-store.mjs), is kept
// longer while its engine has not grown, and is started again as its user comes back to the page (below), before the
// first thing asked of it.
const IDLE_MS = 30_000, RUNTIME_KEPT_MS = 120_000, RUNTIME_GROWN_BYTES = 160 * 1024 * 1024;
function rested(asked) {
  clearTimeout(asked.idle);
  if (native) return;
  asked.idle = setTimeout(() => {
    if (asked.pending.size) return;
    for (const role in runtimes) if (runtimes[role] === asked) runtimes[role] = undefined;
    asked.close();
  }, asked.engineBytes <= RUNTIME_GROWN_BYTES ? RUNTIME_KEPT_MS : IDLE_MS);
}
// The runtime loads once the page has drawn, so the first request finds it ready.
(globalThis.requestIdleCallback ?? setTimeout)(mainRuntime, { timeout: 2000 });
// A runtime the page gave up while idle is started again as its user comes back: the page shown, a key or a click.
if (!native) {
  document.addEventListener("visibilitychange", () => { if (!document.hidden) mainRuntime(); });
  for (const type of ["pointerdown", "keydown"]) addEventListener(type, mainRuntime, { capture: true, passive: true });
}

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
  if (asked.recentDrafts.length > 8) asked.drafts.delete(asked.recentDrafts.shift());
}

/** `operation` asked of the runtime `asked`. */
function ask(asked, operation, input, { signal, progress, quoteProgress, sourceProgress } = {}) {
  const { post, pending } = asked;
  const { payload, draft, draftId } = draftPayload(asked, input);
  const id = ++nextId;
  let built;
  if (operation === "build") holdBackground(new Promise(resolve => { built = resolve; }));
  return new Promise((resolve, reject) => {
    const finish = () => { pending.delete(id); signal?.removeEventListener("abort", onAbort); built?.(); };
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
  const asked = runtimeFor(READING.has(operation) ? "reading" : "draft");
  // A store is every running runtime's now, and a later runtime's as it starts (withMounts).
  if (operation === "mount-store" && !native) {
    mounts.set(input.store, input);
    for (const other of Object.values(runtimes)) if (other && other !== asked)
      void other.ready.then(() => ask(other, operation, input)).catch(() => { /* its next request reports it */ });
  }
  clearTimeout(asked.idle);
  try {
    await asked.ready;
    signal?.throwIfAborted();
    if (asked.failure) throw asked.failure;
    try { return await ask(asked, operation, input, options); }
    catch (error) {
      if (error?.code === "DRAFT_NOT_RESIDENT" && input?.draft &&
          !(input.files?.some(file => file.bytes.buffer.byteLength === 0))) {
        asked.drafts.delete(input.draft);
        return await ask(asked, operation, input, options);
      }
      throw error;
    }
  } finally { rested(asked); }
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
