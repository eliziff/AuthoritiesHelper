// The shared Authorities application operations, called directly from the page worker.
import { Buffer } from "buffer";
import fs from "./node/fs.mjs";
import { ENGINE_PATH, process } from "./node/globals.mjs";
import { createWasi } from "./wasi.mjs";
import { mounted } from "node:sqlite";
import { createStructureAddon } from "./structure-addon.mjs";
import { ApplicationError } from "../../../backend/src/lib/applicationError";
import { createAuthoritiesOperations } from "../../../backend/src/lib/authoritiesOperations";
import { authoritySourceServices } from "../../../backend/src/lib/authoritiesSourceResolution";
import { reachForeignCaseHosts } from "../../../backend/src/lib/legalSources";
import { structureNative } from "../../../backend/src/lib/structureNative";
import { keptPdf, pageAnswered } from "./source-pdf-cache.mjs";
import { engineWrote, parseCache, parseCacheAnswered } from "./parse-cache.mjs";

// A page built without the US and UK publishers' hosts (undici.mjs) looks for no decision there.
reachForeignCaseHosts(__UK_CASE_LAW__);

// structureNative() loads its engine through process.dlopen: here, the same crate compiled for WASI, compiled once by
// the page and given to each of its runtimes.
let engineModule;
// The engine's id; where the page kept a warmed engine's memory for it, an instance given that memory, which the first
// engine is; the engine's instance; whether it began from that memory; and whether an operation has been run.
let engineId, warmed = null, engineInstance, restored = false, touched = false;
let recognitionId = 0;
const recognition = new Map();
function recognizePdf(bytes, sourceSha256, pages, signal, completed) {
  const id = ++recognitionId;
  return new Promise((resolve, reject) => {
    const abort = () => {
      recognition.delete(id);
      self.postMessage({ type: 'cancel-recognition', id });
      reject(new DOMException('Recognition cancelled', 'AbortError'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    recognition.set(id, { resolve, reject, completed, cleanup: () => signal?.removeEventListener('abort', abort) });
    const copy = new Uint8Array(bytes);
    self.postMessage({ type: 'recognize', id, bytes: copy, sourceSha256, pages }, [copy.buffer]);
  });
}
/** An instance of the engine and its host, not yet started. */
function engineHost() {
  let stderr = "";
  const wasi = createWasi(fs, { stderr: (text) => { stderr = `${stderr}\n${text}`.slice(-4_000); },
    // The PDF parse cache lives in this tab's memory, not on a disk: keep it small.
    env: { LEGALPDF_CACHE_MAX_BYTES: String(64 * 1024 * 1024) },
    // The engine reads the stores the user picked (the A2AJ store) itself.
    mounted, written: engineWrote });
  const instance = new WebAssembly.Instance(engineModule, wasi.imports);
  // The panic hook writes "thread ... panicked at file:line:\nmessage".
  return { wasi, instance, host: { instance, close: wasi.close, pass: wasi.pass,
    panic: () => stderr.split(/panicked at [^\n]*\n/u).at(-1).trim().split("\n")[0] ?? "" } };
}
/** An instance given the warmed engine's memory the page kept (engine-image-store.mjs), read straight into its own. */
async function warmedHost(image) {
  const made = engineHost(), memory = made.instance.exports.memory, lacking = image.size - memory.buffer.byteLength;
  if (lacking > 0) memory.grow(lacking / 65536);
  let at = 0;
  for (const reader = image.stream().getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    new Uint8Array(memory.buffer, at, value.byteLength).set(value);
    at += value.byteLength;
  }
  if (at !== image.size) throw new Error("The kept engine memory was cut short");
  return made;
}
process.dlopen = (module, filename) => {
  if (filename !== ENGINE_PATH || !engineModule) throw new Error(`Cannot load ${filename}`);
  module.exports = createStructureAddon({ instantiate: () => {
    // The first engine is the instance given the warmed memory, where the page kept one.
    const { wasi, instance, host } = warmed ?? engineHost();
    wasi.initialize(instance, !!warmed);
    warmed = null;
    engineInstance = instance;
    return host;
  } }, (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), recognizePdf, { cache: parseCache });
};

// A product with its own preparation (Authority Linker) builds it before its first document arrives.
// It stops when the first operation arrives: a document builds what it reads itself, and steps run beside it only
// held its reading up (a brief chosen as the page opened waited 0.7 s behind them).
const warming = new AbortController();
async function warmEngine() {
  if (!operations["warm-up"]) return;
  try {
    await operations["warm-up"](undefined, { signal: warming.signal });
    // Warmed and asked nothing yet, the engine's memory is what any runtime's warmed engine holds: the page keeps it,
    // and a runtime started after this one begins from it. One that began from it has nothing new to keep.
    if (!warming.signal.aborted && !touched && !restored && engineId && engineInstance)
      self.postMessage({ type: "engine-image", memory: new Blob([new Uint8Array(engineInstance.exports.memory.buffer)]) });
  } catch (error) {
    if (!warming.signal.aborted) console.warn("The engine could not be warmed", error);
    // A kept memory this engine could not start from is dropped: the next runtime warms its own.
    if (restored) self.postMessage({ type: "engine-image", memory: null });
  }
}
let operations;
const active = new Map(), residentDrafts = new Map();
function keepResidentDraft(draftId, draft) {
  residentDrafts.delete(draftId);
  residentDrafts.set(draftId, draft);
  if (residentDrafts.size > 16) residentDrafts.delete(residentDrafts.keys().next().value);
}
async function handle({ id, operation, input }) {
  warming.abort();
  touched = true;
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
    // With how large its engine's memory has grown, which never shrinks: the page replaces a runtime left idle and grown.
    self.postMessage({ type: "result", id, result: outgoing, engineBytes: structureNative().memoryBytes?.() ?? 0 },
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

self.onmessage = async ({ data }) => {
  if (data.type === "source-pdf" || data.type === "source-answer") pageAnswered(data);
  else if (data.type === "parse-cache") parseCacheAnswered(data);
  else if (data.type === "recognize-progress") recognition.get(data.id)?.completed?.(data.recognized);
  else if (data.type === "recognized") {
    const pending = recognition.get(data.id);
    if (!pending) return;
    recognition.delete(data.id); pending.cleanup();
    data.error ? pending.reject(new Error(data.error)) : pending.resolve(data.result);
  } else if (data.type === "init") {
    try {
      if (__NETWORK__ && data.providerServiceUrl) process.env.ALR_PROVIDER_SERVICE_URL = data.providerServiceUrl;
      if (__NETWORK__ && data.pdfServiceUrl) process.env.ALR_PDF_SERVICE_URL = data.pdfServiceUrl;
      engineModule = data.module;
      engineId = data.engineId;
      // A kept memory that cannot be read is done without: the engine warms as it does where none is kept.
      warmed = data.image ? await warmedHost(data.image).catch(() => null) : null;
      restored = !!warmed;
      // structureNative() checks that its engine file exists before loading it.
      fs.mkdirSync("/engine", { recursive: true });
      fs.writeFileSync(ENGINE_PATH, "");
      if (data.doc) {
        fs.mkdirSync("/doc", { recursive: true });
        fs.writeFileSync("/doc/doc.safetensors", data.doc);
      }
      // A publisher's original the page kept from an earlier fetch stands in for one it blocked now.
      operations = createAuthoritiesOperations({ services: { ...authoritySourceServices, stored: keptPdf },
        citedCases: __CASE_MISMATCH_MODE__ });
      // A page built with local stores (runtime-bundle.mjs) gives the runtime the files it reads them from.
      if (__LOCAL_STORES__) operations["mount-store"] = (await import("./local-stores.mjs")).mountStore;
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
