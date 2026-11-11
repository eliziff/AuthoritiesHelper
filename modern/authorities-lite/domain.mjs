// MIT. Citation recognition and structural boundaries belong to the shared Rust engine.
import { citationCall, extractCitations } from './engine.mjs';
export { canliiFileCitation } from '../../../shared/folder-pdf-match.mjs';
export const key = (text, engine) => citationCall(engine, 'keyForText', { text: String(text || '') }).key;
/** The style of cause a decision prints before its own citation, as a CanLII PDF opens: "Citation: Pell v
 *  Marlow Holdings, 2030 ABKB 12" gives "Pell v Marlow Holdings". A caption that is not a plain "Name, citation" (a label such as "Neutral
 *  citation:" or a heading's bracket read into the name) names nothing. */
export const captionStyleOfCause = (text, record, engine) => citationCall(engine, 'captionStyleOfCause',
  { text: String(text), keys: [...new Set(record.aliases.map(alias => key(alias, engine)).filter(Boolean))] });
export const targetLabel =t => `${t.kind === 'page' ? 'Page' : 'Para'} ${t.value}${t.item ? ` · item ${t.item}` : ''}`;
/** The paragraphs or pages a pinpoint names, a range written out by the engine (expandLabels). */
export function expandLocator({ kind, first, last }, engine) {
  if (last && /^\d+$/.test(first) && /^\d+$/.test(last)) {
    const numbers = engine.expandLabels([`${first}-${last}`], kind, 500)[0];
    if (!numbers) throw new Error('Pinpoint range is reversed or too large.');
    return numbers;
  }
  return !last && /^\d+[a-z]?$/i.test(first) ? [first] : [];
}
export function parseInstructions(text, engine) {
  if (text.length > 150_000) throw new Error('Paste no more than 150,000 characters at once.');
  const records = new Map();
  const occurrences = extractCitations(engine, text).filter(o => o.form === 'full' && o.authority === 'case');
  for (let i = 0; i < occurrences.length; i++) {
    const occurrence = occurrences[i];
    const hit = occurrence.span;
    const id = occurrence.key || `unresolved:${hit.start}:${hit.end}`;
    const name = occurrence.style?.text || occurrence.shortName || hit.text;
    const tail = text.slice(hit.end, Math.min(occurrences[i+1]?.fullSpan.start ?? text.length, text.indexOf('\n', hit.end) === -1 ? text.length : text.indexOf('\n', hit.end)));
    const pinpoints = occurrence.pinpoints || [];
    const nested = /\bitem\s+(\d+[a-z]?)\b/i.exec(tail)?.[1];
    const targets = pinpoints.filter(p => ['paragraph', 'page'].includes(p.kind)).flatMap(p => expandLocator(p, engine).map(value => ({ kind: p.kind, value })));
    if (nested && targets.length === 1) targets[0].item = nested;
    const previous = records.get(id);
    const record = previous || { id, citation: hit.text.trim(), name, aliases: [hit.text.trim()], targets: [], enabled: Boolean(occurrence.key),
      status: occurrence.key ? 'Ready to find PDF' : 'Citation identity needs review', notes: [], court: occurrence.court?.text || '', family: occurrence.format, sourceUrl: null };
    for (const target of targets) if (!record.targets.some(t => JSON.stringify(t) === JSON.stringify(target))) record.targets.push(target);
    records.set(id, record);
  }
  return [...records.values()];
}
export async function findTargets(document, targets, engine) {
  const requests = [], findings = Array(targets.length), items = new Map();
  let outline, text;
  for (const [index, target] of targets.entries()) {
    if (target.kind === 'page') {
      const pages = engine.pdfPrintedPages(document.native, document.citations, [String(target.value)])[0];
      findings[index] = pages.length ? { target, status: 'unlocated', pdfPage: pages[0],
        message: 'Printed page mapped to PDF ' + pages.join(', ') + '; open it to mark the passage.' }
        : { target, status: 'unlocated', message: 'Printed page could not be mapped; use the PDF page controls to add a mark.' };
      continue;
    }
    const request = { id: String(index), locatorKind: 'paragraph', locator: String(target.value) };
    if (target.item) {
      const paragraphs = engine.readDocumentRange(document.native, 'paragraph', String(target.value), String(target.value), 0)?.selected ?? [];
      outline ??= engine.documentOutline(document.native);
      // Both outline and passage ranges address the query text. Raw node extents address the source text.
      const below = index => {
        let end = index + 1;
        while (end < outline.length && outline[end].level > outline[index].level) end++;
        return outline.slice(index + 1, end);
      };
      const candidates = paragraphs.flatMap(paragraph => {
        const index = outline.findIndex(entry => entry.kind === 'paragraph'
          && paragraph.ranges.some(range => range.start <= entry.start && entry.start < range.end));
        return index < 0 ? [] : below(index).filter(entry => entry.kind === 'list_item');
      });
      const matching = candidates.filter(entry => entry.label?.replace(/^\(|[.)]$/g, '') === target.item);
      if (matching.length !== 1) {
        findings[index] = { target, status: 'unlocated', message: 'Paragraph found; item ' + target.item + ' needs review.' };
        continue;
      }
      const start = matching[0].start;
      const end = Math.max(matching[0].end, ...below(outline.indexOf(matching[0])).map(entry => entry.end));
      text ??= engine.documentText(document.native);
      const excerpt = text.slice(start, end).trim();
      items.set(index, excerpt);
      request.exactQuotes = [excerpt];
    }
    requests.push(request);
  }
  if (requests.length) {
    const result = await engine.pdfPassageGeometry(document.native, requests);
    for (const placed of result.targets) {
      const index = Number(placed.id), target = targets[index], quote = placed.quotes[0];
      const selected = target.item ? quote?.fragments ?? (quote?.pageNumber ? [{ pageNumber: quote.pageNumber, rects: quote.rects }] : [])
        : placed.pages.map(page => ({ pageNumber: page.pageNumber, rects: page.passageRects }));
      const fragments = selected.map(fragment => {
        const page = placed.pages.find(page => page.pageNumber === fragment.pageNumber);
        return { pageNumber: fragment.pageNumber, rects: fragment.rects.map(rect => rect.map((value, coordinate) =>
          Math.max(0, Math.min(1, value / (coordinate % 2 ? page.height : page.width))))) };
      }).filter(fragment => fragment.rects.length);
      const found = placed.status === 'found' && (!target.item || quote?.status === 'found') && fragments.length;
      findings[index] = found ? { target, status: 'found', fragments,
        excerpt: (items.get(index) ?? placed.pages.map(page => page.text).join('\n')).slice(0, 2000) }
        : { target, status: 'unlocated', message: 'Paragraph address or page geometry was not confidently located.' };
    }
  }
  return findings;
}
export function initialMarks(findings) {
  return findings.filter(f => f.status === 'found').map((f, i) => ({ id: `auto-${i}-${f.target.value}`, kind: 'highlight', origin: 'automatic', label: targetLabel(f.target),
    excerpt: f.excerpt, rgb: [1, .93, .45], opacity: .3, fragments: f.fragments }));
}
