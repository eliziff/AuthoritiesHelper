import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/build/pdf.mjs';
import { PDFDocument } from 'pdf-lib';
import * as pdfLib from 'pdf-lib';
import { createSearchablePdf } from '../../../legal-browser-ocr/pdf-export.js';
import { OCR_DPI } from '../../../legal-browser-ocr/ocr-tiers.js';
import { cropToPdfTransform } from '../../../legal-browser-ocr/text-layer.js';
import { recognizePage } from './ocr.mjs';
import { assetURL } from '../browser-ocr/assets.mjs';
import { findTargets, initialMarks } from './domain.mjs';
import { caller } from './engine.mjs';
import { verifyIdentity } from '../../../shared/folder-pdf-match.mjs';
import { ANNOTATION_SCHEMA, decodeAnnotationSet } from '../../../shared/pdf-annotations.mjs';
import { writeAuthorityAnnotations } from '../../../shared/pdf-annotation-writer.mjs';
import { removeActiveContent } from '../../../shared/runtime/pdfAssembly.mjs';
import { dropUnreachable } from '../../../shared/runtime/authoritiesBook.mjs';

export async function hash(bytes) { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join(''); }
const clamp = value => Math.max(0, Math.min(1, value));
const CACHE_DIRECTORY = '/tmp/lite-pdf-cache';

// PDF.js draws the original and provides its interactive selection layer; the Rust parser reads it.
export async function openPdf(data) {
  GlobalWorkerOptions.workerPort ||= new Worker(assetURL('pdfWorker'), { type: 'module' });
  return getDocument({ data: new Uint8Array(data).slice(), isEvalSupported: false, useSystemFonts: true }).promise;
}

// Recognition is a host capability. The parser chooses the pages and owns their resulting structure.
export async function recognizePdf(data, sourceSha256, pages, signal, completed = () => {}) {
  const pdf = await openPdf(data), recognized = [];
  try {
    for (const page_index of pages) {
      signal?.throwIfAborted();
      const page = await pdf.getPage(page_index + 1), physical = page.getViewport({ scale: 1 });
      const scale = Math.min(OCR_DPI / 72, Math.sqrt(12_000_000 / (physical.width * physical.height)));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
      try {
        await page.render({ canvasContext: canvas.getContext('2d', { willReadFrequently: true }), viewport }).promise;
        const lines = await recognizePage(canvas, signal);
        const x = value => clamp(value / canvas.width) * physical.width;
        const y = value => clamp(value / canvas.height) * physical.height;
        recognized.push({ page_index, width: physical.width, height: physical.height,
          lines: lines.map(line => ({ text: line.text, confidence: .5,
            bbox: [x(line.x), y(line.y), x(line.x + line.width), y(line.y + line.height)] })) });
        completed(recognized.length);
      } finally { canvas.width = canvas.height = 1; page.cleanup(); }
    }
    signal?.throwIfAborted();
    return { source_sha256: sourceSha256, pages: recognized };
  } finally { await pdf.destroy(); }
}

async function readPdf(data, engine, { recognize = false, signal, progress = () => {} } = {}) {
  signal?.throwIfAborted();
  const sourceSha256 = await hash(data);
  const summary = await engine.preparePdfDocument(data, { id: 'lite:' + sourceSha256,
    expectedSourceSha256: sourceSha256, cacheDir: CACHE_DIRECTORY, maxOutputBytes: 64 * 1024 * 1024,
    ...(recognize && { ocr: { provider: 'host' } }) }, signal,
  (done, total) => progress('Recognizing page ' + done + ' of ' + total));
  const native = await engine.openSource(undefined, { documentId: 'lite', versionId: sourceSha256,
    fileType: 'pdf', sourceSha256, pdf: { cacheDir: CACHE_DIRECTORY, cacheKey: summary.cacheKey } });
  if (!native) throw new Error('The PDF reading could not be reopened.');
  signal?.throwIfAborted();
  const texts = engine.pdfPageTexts(native);
  return { native, sourceSha256, summary, pages: texts.map((text, index) => ({ number: index + 1,
    lines: text.split('\n').map(text => ({ text, source: 'native' })), ocr: false })) };
}

// Folder matching reads at most the opening two pages, without rendering or recognizing.
export async function inspectOpening(data, engine) {
  const opening = await engine.pdfOpening(data);
  if (opening.pageCount > 2000) throw new Error('PDF exceeds the 2,000-page limit.');
  return opening;
}

export async function inspectPdf(data, engine, progress = () => {}, signal, expectedRecord, options = {}) {
  if (data.byteLength > 100 * 1024 * 1024) throw new Error('PDF exceeds the 100 MiB limit.');
  progress('Reading PDF');
  const opening = options.opening ?? await inspectOpening(data, engine);
  signal?.throwIfAborted();
  if (expectedRecord && options.verify !== false) verifyIdentity(opening.pages, expectedRecord, caller(engine));
  const reading = await readPdf(data, engine, { signal, progress, recognize: options.recognize !== false });
  reading.pages.splice(0, opening.pages.length, ...opening.pages);
  const pageBindings = engine.pdfPageMap(reading.native, expectedRecord?.aliases ?? []);
  const ocrPages = Array.from({ length: reading.summary.pageCount }, () => ({ lines: [], transform: [1, 0, 0, 1, 0, 0] }));
  const recognized = engine.pdfRecognizedText(reading.native) ?? [];
  if (recognized.length) {
    const pdf = await openPdf(data);
    try {
      for (const page of recognized) {
        signal?.throwIfAborted();
        const source = await pdf.getPage(page.number), viewport = source.getViewport({ scale: 1 });
        reading.pages[page.number - 1] = { ...page, ocr: true, lines: page.lines.map(line => ({
          text: line.text, source: 'ocr', rect: line.bbox.map((value, index) => clamp(value / (index % 2 ? page.height : page.width))) })) };
        ocrPages[page.number - 1] = { lines: page.lines.map(({ text, bbox: [x, y, right, bottom] }) => ({
          text, x, y, width: right - x, height: bottom - y })),
        transform: cropToPdfTransform(viewport.transform, null, viewport.width, viewport.height) };
        source.cleanup();
      }
    } finally { await pdf.destroy(); }
  }
  progress('Locating requested passages');
  return { ...reading, data: new Uint8Array(data), citations: expectedRecord?.aliases ?? [], ocrPages,
    pageBindings, pageLabels: pageBindings.map(binding => binding.label) };
}

export async function attachFindings(document, record, engine) {
  document.findings = await findTargets(document, record.targets, engine);
  document.marks = initialMarks(document.findings); document.undo = []; document.redo = [];
  return document;
}

export async function exportPdf(document) {
  let data = document.data;
  if (document.ocrPages.some(page => page.lines.length)) data = await createSearchablePdf({ pdfBytes: data, pages: document.ocrPages });
  const output = await PDFDocument.load(data, { updateMetadata: false });
  removeActiveContent(pdfLib, output);
  const set = decodeAnnotationSet({ schemaVersion: ANNOTATION_SCHEMA, sourceSha256: document.sourceSha256, marks: document.marks });
  writeAuthorityAnnotations(pdfLib, output, set, 'authorities-html', { author: null, comments: false });
  dropUnreachable(pdfLib, output);
  return output.save({ updateFieldAppearances: false });
}
