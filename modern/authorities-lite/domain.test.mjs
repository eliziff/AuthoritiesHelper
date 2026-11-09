import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createEngine} from './engine.mjs';
import {captionStyleOfCause, findTargets} from './domain.mjs';
import {PDFDocument, degrees} from 'pdf-lib';
import {createHash} from 'node:crypto';
import {aliasTarget, canliiPdf} from './client.mjs';

const engine = await createEngine(await readFile(new URL('../../../native/legal-structure-node/target/wasm32-wasip1/release/legal_structure_node-lite.wasm', import.meta.url)));
const record = {citation: '2001 SCC 1', aliases: ['2001 SCC 1']};

test('reporter aliases and CanLII targets come from the shared engine', () => {
  assert.equal(aliasTarget('[2001] 1 S.C.R. 3', engine), '2001 SCC 1');
  assert.match(new URL(canliiPdf('[2001] 1 S.C.R. 3', engine)).pathname, /\/2001scc1\.pdf$/);
});

test('a caption names the decision its own citation follows', () => {
  assert.equal(captionStyleOfCause('SUPREME COURT OF CANADA\nCitation: R. v. Latimer, 2001 SCC 1, [2001] 1 S.C.R. 3\nDate: 20010118\n', record, engine), 'R. v. Latimer');
});
test('a caption of another decision, or a label read into the name, names nothing', () => {
  assert.equal(captionStyleOfCause('Citation: R. v. Sharpe, 2001 SCC 2\n', record, engine), null);
  assert.equal(captionStyleOfCause('Indexed as: R. v. Latimer\nNeutral citation: 2001 SCC 1\n', record, engine), null);
  assert.equal(captionStyleOfCause('2001 SCC 1 (CanLII)\n', record, engine), null);
});

test('native PDF paragraph geometry supplies automatic highlights', async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const paragraphs = ['The board considered the written submissions and gave reasons for its decision.',
    'Only the second paragraph requires thirty days of notice before a hearing.',
    'The appeal is dismissed because the notice complied with the governing legislation.'];
  for (const [index, text] of paragraphs.entries()) {
    page.drawText(`[${index + 1}] ${text}`,
      {x: 50, y: 700 - index * 50, size: 11});
  }
  const bytes = await pdf.save();
  const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
  const native = await engine.openSource(bytes, {documentId: 'lite-test', versionId: 'paragraphs',
    fileType: 'pdf', sourceSha256, pdf: {cacheDir: '/tmp/lite-test-cache'}});
  const findings = await findTargets({native, citations: []}, [{kind: 'paragraph', value: '2'},
    {kind: 'paragraph', value: '99'}], engine);
  assert.equal(findings[0].status, 'found');
  assert.match(findings[0].excerpt, /second paragraph requires thirty days/);
  assert.equal(findings[0].fragments[0].pageNumber, 1);
  assert.ok(findings[0].fragments[0].rects.length);
  assert.ok(findings[0].fragments[0].rects.every(rect => rect.every(value => value >= 0 && value <= 1)));
  assert.equal(findings[1].status, 'unlocated');
});

test('folder identification reads two native pages and preserves vertical margin stamps', async () => {
  const pdf = await PDFDocument.create();
  for (let number = 1; number <= 5; number++) {
    const page = pdf.addPage([612, 792]);
    page.drawText(`Opening source witness on physical page ${number}.`, {x: 60, y: 700, size: 12});
    page.drawText('2030 CanLII 12345 (AB KB)', {x: 20, y: 450, size: 10, rotate: degrees(90)});
  }
  const opening = await engine.pdfOpening(await pdf.save());
  assert.equal(opening.pageCount, 5);
  assert.deepEqual(opening.pages.map(page => page.number), [1, 2]);
  for (const page of opening.pages) {
    assert.ok(page.lines.some(line => line.text.includes(`physical page ${page.number}`)));
    assert.match(page.marginText, /2030 CanLII 12345/);
  }
});

test('a nested item uses native structure and quote geometry within its paragraph', async () => {
  const pdf = await PDFDocument.create(), page = pdf.addPage([612, 792]);
  const lines = [[50, '[1] The appeal concerns the notice that a board must give before a hearing.'],
    [50, '[2] The governing legislation requires the board to consider these items:'],
    [70, '(1) The first item concerns the evidence that the board received.'],
    [70, '(2) The second item requires an opportunity to answer that evidence.'],
    [50, '[3] The notice complied with those requirements and the appeal is dismissed.']];
  for (const [index, [x, text]] of lines.entries()) page.drawText(text, {x, y: 700 - index * 30, size: 11});
  const bytes = await pdf.save();
  const native = await engine.openSource(bytes, {documentId: 'lite-test', versionId: 'items', fileType: 'pdf',
    sourceSha256: createHash('sha256').update(bytes).digest('hex'), pdf: {cacheDir: '/tmp/lite-test-cache'}});
  const [found, missing] = await findTargets({native, citations: []},
    [{kind: 'paragraph', value: '2', item: '2'}, {kind: 'paragraph', value: '2', item: '9'}], engine);
  assert.equal(found.status, 'found');
  assert.match(found.excerpt, /second item requires an opportunity/);
  assert.doesNotMatch(found.excerpt, /first item concerns/);
  assert.ok(found.fragments[0].rects.length);
  assert.equal(missing.status, 'unlocated');
});

test('a cached PDF reopens after asynchronous engine replacement', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('The board must give written notice before refusing a permit.');
  const bytes = await pdf.save();
  const source = {documentId: 'lite-test', versionId: 'restoration', fileType: 'pdf',
    sourceSha256: createHash('sha256').update(bytes).digest('hex'), pdf: {cacheDir: '/tmp/lite-test-cache'}};
  const original = await engine.openSource(bytes, source);
  const expected = engine.documentText(original), summary = engine.pdfDocumentSummary(original);
  engine.recycle();
  const restored = await engine.openSource(undefined, {...source, pdf: {...source.pdf, cacheKey: summary.cacheKey}});
  assert.equal(engine.documentText(restored), expected);
  assert.throws(() => engine.documentText(original), /Reopen it/);
});
