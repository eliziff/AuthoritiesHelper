// Publisher PDFs the page has verified, and answers sources gave to lookups, asked of the page from
// the runtime Worker. The page keeps them in its own store (IndexedDB), PDFs by URL and content
// hash and answers by URL until they expire, so a later import or visit does not fetch them
// again; this Worker's memory holds them only for one visit.
import { hasPdfEndMarker } from "../../../shared/pdf-integrity.mjs";
import { sha256 } from "./sha256.mjs";

const waiting = new Map();
let next = 0;
// A desktop program's runtime (../webview/native-runtime.mjs) reaches its page another way.
let post = (message) => self.postMessage(message);
export const usePage = (send) => { post = send; };

function ask(type, url) {
  const id = ++next;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!waiting.delete(id)) return;
      resolve(null);
    }, 3_000);
    waiting.set(id, (value) => { clearTimeout(timer); resolve(value); });
    post({ type, id, url });
  });
}
/** The bytes the page kept for this URL, or null. */
export const keptPdf = (url) => ask("source-pdf", url);
/** The answer to this lookup the page kept, or null. */
export const keptAnswer = (url) => ask("source-answer", url);
export function pageAnswered({ id, bytes, body }) {
  waiting.get(id)?.(bytes ?? body ?? null);
  waiting.delete(id);
}

/** Asks the page to keep a source's answer to a lookup until it expires. */
export function keepAnswer(url, body, expires) {
  post({ type: "source-answer-fetched", url, body, expires });
}

/** Asks the page to keep a whole PDF: one that starts as a PDF and ends with its end marker. */
export function keepPdf(url, bytes) {
  if (new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-" || !hasPdfEndMarker(bytes)) return;
  post({ type: "source-pdf-fetched", url, sha256: sha256(bytes) });
}
