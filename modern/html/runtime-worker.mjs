// The shared Authorities application operations, called directly from the page worker.
import fs from "./wasi-fs.mjs";
import { createWasi } from "./wasi.mjs";
import { createStructureAddon } from "./structure-addon.mjs";
import { ApplicationError } from "../../../backend/src/lib/applicationError";
import { createAuthoritiesBookOperations } from "../../../backend/src/lib/authoritiesBookOperations";
import { authoritySourceServices } from "../../../backend/src/lib/authoritiesSources";
import { PublisherDownloadFailure, publisherOriginalUrls } from "../../../backend/src/lib/publisherOriginal";
import { reachForeignCaseHosts } from "../../../backend/src/lib/legalSources";
import { structureNative, useStructureNative } from "../../../backend/src/lib/structureNative";
import { hasPdfEndMarker } from "../../../shared/pdf-integrity.mjs";
import { bytesToUtf8 } from "../../../shared/bytes.mjs";
import { sha256 } from "./sha256.mjs";
import { configureServices, fetch as browserFetch } from "./undici.mjs";
import { keptPdf, pageAnswered } from "./source-pdf-cache.mjs";

const MAX_ORIGINAL_PDF_BYTES = 100 * 1024 * 1024;
const UNANSWERED_CODES = new Set(["timeout", "publisher_error", "service_error", "rate_limited"]);

async function browserDownloadOriginalPdf(input, signal) {
  const { sourceUrl: rawSource, pdfUrl } = input;
  const queue = publisherOriginalUrls(rawSource, pdfUrl);
  const totalTimeout = AbortSignal.timeout(15_000);
  let failed = false;
  for (const rawUrl of queue.slice(0, 6)) {
    signal?.throwIfAborted();
    if (totalTimeout.aborted) { failed = true; break; }
    let response;
    try {
      const requestSignal = signal ? AbortSignal.any([signal, totalTimeout]) : totalTimeout;
      response = await browserFetch(rawUrl, {
        signal: requestSignal,
        headers: { Accept: "application/pdf, application/octet-stream" },
      });
    } catch (error) {
      signal?.throwIfAborted();
      const { code, pdfUrl: advertisedPdf } = error ?? {};
      if (code === "verification_required") throw new PublisherDownloadFailure(rawUrl, "blocked", advertisedPdf);
      if (code === "origin_denied") throw new PublisherDownloadFailure(rawUrl, "refused");
      if (totalTimeout.aborted) { failed = true; break; }
      if (error instanceof TypeError || error?.name === "TimeoutError" || UNANSWERED_CODES.has(String(code))) {
        failed = true;
        continue;
      }
      throw error;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      continue;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.byteLength || bytes.byteLength > MAX_ORIGINAL_PDF_BYTES ||
        !bytesToUtf8(bytes.subarray(0, 1024)).includes("%PDF-") || !hasPdfEndMarker(bytes)) {
      continue;
    }
    return { bytes, sourceSha256: sha256(bytes), url: response.url || rawUrl };
  }
  if (failed) throw new PublisherDownloadFailure(rawSource ?? pdfUrl ?? "", "failed");
  return null;
}

// A page built without the US and UK publishers' hosts (undici.mjs) looks for no decision there.
reachForeignCaseHosts(__UK_CASE_LAW__);

// The engine compiled once by the page and installed onto structureNative without a filesystem probe.
let engineModule;
let mountedStores;
let hostId = 0;
const recognition = new Map();
function askHost(type, cancelType, payload, transfer = [], { signal, completed } = {}) {
  const id = ++hostId;
  return new Promise((resolve, reject) => {
    const abort = () => {
      recognition.delete(id);
      self.postMessage({ type: cancelType, id });
      reject(new DOMException("Recognition cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    recognition.set(id, { resolve, reject, completed, cleanup: () => signal?.removeEventListener("abort", abort) });
    self.postMessage({ type, id, ...payload }, transfer);
  });
}
function recognizePdf(bytes, sourceSha256, pages, signal, completed) {
  const copy = new Uint8Array(bytes);
  return askHost("recognize", "cancel-recognition", { bytes: copy, sourceSha256, pages }, [copy.buffer], { signal, completed });
}
/** An instance of the engine and its host, not yet started. */
function engineHost() {
  let stderr = "";
  const wasi = createWasi(fs, { stderr: (text) => { stderr = `${stderr}\n${text}`.slice(-4_000); },
    // The engine reads the mounted local stores (the A2AJ store) and routes HTTP via undici.mjs.
    mounted: mountedStores, fetch: browserFetch });
  const instance = new WebAssembly.Instance(engineModule, wasi.imports);
  // The panic hook writes "thread ... panicked at file:line:\nmessage".
  return { wasi, instance, host: { instance, close: wasi.close, pass: wasi.pass,
    panic: () => stderr.split(/panicked at [^\n]*\n/u).at(-1).trim().split("\n")[0] ?? "" } };
}
// A product with its own preparation (Authority Linker) builds it before its first document arrives.
// It stops when the first operation arrives: a document builds what it reads itself, and steps run beside it only
// held its reading up (a brief chosen as the page opened waited 0.7 s behind them).
const warming = new AbortController();
async function warmEngine() {
  if (!operations["warm-up"] || warming.signal.aborted) return;
  try {
    await operations["warm-up"](undefined, { signal: warming.signal });
  } catch (error) {
    if (!warming.signal.aborted) console.warn("The engine could not be warmed", error);
  }
}
let operations;
const active = new Map(), residentDrafts = new Map();
function keepResidentDraft(draftId, draft) {
  residentDrafts.delete(draftId);
  residentDrafts.set(draftId, draft);
  if (residentDrafts.size > 4) residentDrafts.delete(residentDrafts.keys().next().value);
}
async function handle({ id, operation, input }) {
  warming.abort();
  const controller = new AbortController();
  active.set(id, controller);
  try {
    controller.signal.throwIfAborted();
    let effectiveInput = input;
    if (input?.draftId !== undefined) {
      if (input.draft === undefined) {
        const cached = residentDrafts.get(input.draftId);
        if (!cached) throw Object.assign(new ApplicationError(409, "Authorities draft is not resident"), { code: "DRAFT_NOT_RESIDENT" });
        keepResidentDraft(input.draftId, cached);
        effectiveInput = { ...input, draft: cached };
      } else if (typeof input.draft === "object" && input.draft !== null) {
        keepResidentDraft(input.draftId, input.draft);
      }
    }
    const result = await operations[operation](effectiveInput, { signal: controller.signal,
      progress: message => self.postMessage({ type: "progress", id, message }),
      quoteProgress: value => self.postMessage({ type: "quote-progress", id, value }),
      sourceProgress: value => self.postMessage({ type: "source-progress", id, value }) });
    controller.signal.throwIfAborted();
    // Each result owns its outgoing copies; moving them cannot detach cached native buffers.
    const outgoing = { ...result, files: result.files?.map(file => ({ ...file, bytes: Uint8Array.from(file.bytes) })) };
    self.postMessage({ type: "result", id, result: outgoing },
      (outgoing.files ?? []).map(file => file.bytes.buffer));
  } catch (error) {
    if (!controller.signal.aborted) {
      const status = error instanceof ApplicationError ? error.status : 500;
      if (status === 500) console.error(error);
      self.postMessage({ type: "error", id, status, ...(error?.code ? { code: error.code } : {}),
        message: status === 500 ? "Authorities could not complete that operation" : error.message });
    }
  } finally { active.delete(id); }
}

let a2ajIdbHandler;

self.onmessage = async ({ data }) => {
  if (data.type === "source-pdf" || data.type === "source-answer") pageAnswered(data);
  else if (data.type === "a2aj-idb") a2ajIdbHandler?.(data);
  else if (data.type === "recognize-progress") recognition.get(data.id)?.completed?.(data.recognized);
  else if (data.type === "recognized") {
    const pending = recognition.get(data.id);
    if (!pending) return;
    recognition.delete(data.id); pending.cleanup();
    data.error ? pending.reject(new Error(data.error)) : pending.resolve(data.result);
  } else if (data.type === "init") {
    try {
      if (__NETWORK__) configureServices({ providerServiceUrl: data.providerServiceUrl, pdfServiceUrl: data.pdfServiceUrl });
      if (__LOCAL_STORES__) mountedStores = (await import("./mounted-files.mjs")).mounted;
      engineModule = data.module;
      useStructureNative(createStructureAddon({ instantiate: () => {
        const { wasi, instance, host } = engineHost();
        wasi.initialize(instance);
        return host;
      } }, (bytes) => bytes, recognizePdf));
      if (data.doc) {
        fs.mkdirSync("/doc", { recursive: true });
        fs.writeFileSync("/doc/doc.safetensors", data.doc);
      }
      // A publisher's original the page kept from an earlier fetch stands in for one it blocked now.
      operations = createAuthoritiesBookOperations({
        services: { ...authoritySourceServices, stored: keptPdf, download: browserDownloadOriginalPdf },
        citedCases: __CASE_MISMATCH_MODE__,
      });
      // A page built with local stores (runtime-bundle.mjs) gives the runtime the files it reads them from,
      // and installs/mounts the local A2AJ database in browser OPFS.
      if (__LOCAL_STORES__) {
        const { mountStore } = await import("./local-stores.mjs");
        const { a2ajIdbAnswered, autoMountA2AJ, a2ajStatus, a2ajInstall, a2ajRemove, a2ajSetLocalOnly } = await import("./a2aj-browser-install.mjs");
        a2ajIdbHandler = a2ajIdbAnswered;
        operations["mount-store"] = mountStore;
        operations["a2aj-status"] = a2ajStatus;
        operations["a2aj-install"] = a2ajInstall;
        operations["a2aj-remove"] = a2ajRemove;
        operations["a2aj-local-only"] = a2ajSetLocalOnly;
        await autoMountA2AJ();
      }
      // While the page waits for its first brief, each of its runtimes builds the citation grammars a reading builds
      // first: 0.7 s native, several times that here. It goes a step at a time, between the operations that arrive.
      operations["warm-up"] ??= async (_input, { signal } = {}) => {
        const engine = structureNative();
        for (let step = 0, steps = 1; step < steps && !signal?.aborted; step += 1) {
          steps = engine.citationWarmStep(step);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        // Then a reading and its review of three lines, so the first brief finds the engine's reading code already run
        // once: a first reading measured 2.5 s cold and 0.5 s after one (the browser makes the engine's code as it is
        // first called).
        if (!signal?.aborted) try {
          const unit = (id, kind, ordinal, footnoteId, text) => ({ id, kind, ordinal, footnoteId, pageNumbers: [],
            footnoteRefs: [], text, ...kind === "body" ? { path: [0] } : { noteMark: String(footnoteId), restartSequence: 0 } });
          const read = engine.briefReading([
            unit("body:0", "body", 0, null, "In R v Oakes the Court applied section 1 of the Charter and the Criminal Code."),
            unit("footnote:1", "footnote", 1, 1, "R v Oakes, [1986] 1 SCR 103 at para 70; Criminal Code, RSC 1985, c C-46, s 2."),
            unit("footnote:2", "footnote", 2, 2, "Ibid at para 71; Oakes, supra note 1 at para 72."),
          ], "safe", false, null, "/no-local-store/a2aj.sqlite");
          engine.briefReview(read.reading, read.statutes.map(() => []));
        } catch { /* Warming only: the first brief does this work itself. */ }
        return { data: {} };
      };
    } catch (error) {
      // A rejected handler does not reach the page's onerror; say so, or every request waits.
      self.postMessage({ type: "failed", message: error instanceof Error ? error.message : String(error) });
      return;
    }
    self.postMessage({ type: "ready" });
    if (data.warm) void warmEngine();
  } else if (data.type === "operation") {
    void handle(data);
  } else if (data.type === "abort") {
    active.get(data.id)?.abort();
  }
};
