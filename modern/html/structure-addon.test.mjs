import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { Volume, createFsFromVolume } from 'memfs';
import { PDFDocument } from 'pdf-lib';
import { createStructureAddon } from './structure-addon.mjs';
import { createWasi } from './wasi.mjs';

const engine = await WebAssembly.compile(await readFile(process.env.LEGAL_STRUCTURE_WASM ??
  new URL('../../../native/legal-structure-node/target/wasm32-wasip1/release/legal_structure_node.wasm', import.meta.url)));

function createAddon(recognize) {
  const fs = createFsFromVolume(new Volume());
  fs.mkdirSync('/tmp');
  return createStructureAddon({ instantiate: () => {
    const wasi = createWasi(fs);
    const instance = new WebAssembly.Instance(engine, wasi.imports);
    wasi.initialize(instance);
    return { instance, close: wasi.close, panic: () => '' };
  } }, undefined, recognize);
}

test('cold and explicitly warmed engines read the same Canadian and US authorities', () => {
  const addon = createAddon();
  const request = { text: 'Épine v Rivière, 2034 FC 744 at paras 2–4; 42 U.S.C. § 1983; 123 F.3d 456 (1997).',
    offsetUnit: 'utf16' };
  try {
    const cold = addon.citationExtract(request.text, {}, request.offsetUnit);
    assert.equal(cold.citations.length, 3);
    const keys = cold.citations.filter(citation => citation.authority === 'case').map(citation => citation.key);
    assert.ok(keys.length && keys.every(Boolean));
    assert.deepEqual(addon.a2ajAliasGroups('/not-installed/a2aj.sqlite', keys).map(group => group.keys),
      keys.map(key => [key]));
    for (let step = 0; step < 32 && addon.citationWarmStep(step); step += 1) {}
    assert.deepEqual(addon.citationExtract(request.text, {}, request.offsetUnit), cold);
  } finally { addon.recycle(); }
});

test('opens and reopens a PDF prepared with the host recognizer without a native OCR provider', async () => {
  const addon = createAddon(async () => { throw new Error('A text PDF needs no recognition'); });
  try {
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('The harbour board must give written notice.');
    const bytes = await pdf.save();
    const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
    const profile = { cacheDir: '/cache', ocr: { provider: 'indra', settings: { model_pack: '/not-installed' } } };
    const request = { documentId: 'notice', versionId: 'v1', fileType: 'pdf', sourceSha256, pdf: profile };
    const retained = await addon.openSource(bytes, request);
    const cacheKey = addon.pdfDocumentSummary(retained)?.cacheKey;
    assert.ok(cacheKey);
    assert.match(addon.documentText(retained), /The harbour board must give written notice/);
    addon.recycle();
    const reopened = await addon.openSource(undefined, { ...request, pdf: { ...profile, cacheKey } });
    assert.equal(addon.documentText(reopened), addon.documentText(await addon.openSource(bytes,
      { ...request, versionId: 'v2', pdf: profile })));
  } finally { addon.recycle(); }
});

test('retains the host recognition when a scan is opened and restored by cache key', async () => {
  let recognized = 0;
  const addon = createAddon(async (_bytes, source_sha256, pages) => {
    recognized += 1;
    assert.deepEqual(pages, [0]);
    return { source_sha256, pages: [{ page_index: 0, width: 612, height: 792,
      lines: [{ text: '[1] The harbour board must give written notice before refusing a permit.',
        bbox: [72, 72, 500, 90], confidence: 1 },
      { text: '2] The applicant received the notice and answered the evidence at the hearing.',
        bbox: [72, 102, 500, 120], confidence: 1 },
      { text: '[3] The appeal is dismissed because the board complied with the governing legislation.',
        bbox: [72, 132, 500, 150], confidence: 1 }] }] };
  });
  try {
    const pdf = await PDFDocument.create();
    const pixel = await pdf.embedPng(Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    pdf.addPage([612, 792]).drawImage(pixel, { x: 0, y: 0, width: 612, height: 792 });
    const bytes = await pdf.save();
    const request = { documentId: 'scan', versionId: 'v1', fileType: 'pdf',
      sourceSha256: createHash('sha256').update(bytes).digest('hex'),
      pdf: { cacheDir: '/cache', ocr: { provider: 'indra', settings: { model_pack: '/not-installed' } } } };
    const document = await addon.openSource(bytes, request);
    const summary = addon.pdfDocumentSummary(document);
    assert.deepEqual(summary.ocrRoutedPages, [0]);
    const recognizedText = addon.pdfRecognizedText(document, [1]);
    assert.match(recognizedText[0].lines[0].text, /written notice before refusing a permit/);
    assert.match(addon.pdfPageTexts(document)[0], /written notice before refusing a permit/);
    const geometry = await addon.pdfPassageGeometry(document, [{id: 'notice', locatorKind: 'paragraph', locator: '1',
      exactQuotes: ['written notice before refusing a permit']}]);
    assert.equal(geometry.targets[0].status, 'found');
    assert.deepEqual(geometry.targets[0].pages[0].passageRects, [[72 / 612, 72 / 792, 500 / 612, 90 / 792]]);
    assert.match(geometry.targets[0].pages[0].text, /written notice before refusing a permit/);
    assert.equal(geometry.targets[0].quotes[0].status, 'unavailable', 'line geometry makes no word-level claim');
    const recovered = await addon.pdfPassageGeometry(document, [{id: 'answer', locatorKind: 'paragraph', locator: '2'}]);
    assert.equal(recovered.targets[0].status, 'found');
    assert.deepEqual(recovered.targets[0].pages[0].passageRects, [[72 / 612, 102 / 792, 500 / 612, 120 / 792]]);
    assert.match(recovered.targets[0].pages[0].text, /The applicant received the notice/);
    addon.recycle();
    const reopened = await addon.openSource(undefined, { ...request,
      pdf: { ...request.pdf, cacheKey: summary.cacheKey } });
    assert.match(addon.pdfPageTexts(reopened)[0], /written notice before refusing a permit/);
    assert.deepEqual(addon.pdfRecognizedText(reopened, [1]), recognizedText);
    assert.equal(recognized, 1);
  } finally { addon.recycle(); }
});
