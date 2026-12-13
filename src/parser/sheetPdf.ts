/* A spreadsheet printed to PDF (e.g. Nedbank's "Statement Enquiry" download): one heading row
   (Date, Description, Amount…) and one transaction per line. When the sheet is wider than the page,
   the last columns (often Balance) are printed on later pages on their own; they are joined back
   to the transactions in order. The rebuilt table is then read like a CSV. */
import { parseRowsStatement } from './text';
import type { Line, ParseResult } from './types';
import { anyDate } from './util';

const HEAD_RE = /^(date|description|details|narrative|amount|balance|debits?|credits?|money in|money out|fees?|reference|category|transaction(?: date)?|value date|posting date)$/i;
const isHeader = (l: Line) =>
  l.items.length >= 1 && l.items.every(i => HEAD_RE.test(i.s.trim()));

interface Col { name: string; x: number }

/** Put each item of a line under the heading whose left edge it is nearest to (cells are left-aligned). */
function toCells(l: Line, cols: Col[]): string[] {
  const out = cols.map(() => '');
  for (const it of l.items) {
    let j = 0;
    for (let k = 0; k < cols.length; k++) if (cols[k].x <= it.x + 3) j = k;
    out[j] = out[j] ? out[j] + ' ' + it.s : it.s;
  }
  return out;
}

export function parsePrintedSheet(lines: Line[]): ParseResult | null {
  const hIdx = lines.findIndex(l => isHeader(l) && l.items.length >= 3 && l.items.some(i => /date/i.test(i.s)));
  if (hIdx < 0) return null;
  const head = lines[hIdx];
  const cols: Col[] = head.items.map(i => ({ name: i.s.trim(), x: i.x }));
  const dateCol = cols.findIndex(c => /date/i.test(c.name));
  const pre = lines.slice(0, hIdx).filter(l => l.page === head.page).map(l => l.items.map(i => i.s));

  const main: string[][] = [];
  const pagesWithRows = new Set<number>();
  for (const l of lines.slice(hIdx + 1)) {
    if (l.text === head.text) continue; // heading repeated on each printed page
    const cells = toCells(l, cols);
    if (anyDate(cells[dateCol])) { main.push(cells); pagesWithRows.add(l.page); }
  }
  if (!main.length) return null;

  // Columns printed on pages of their own: a heading line, then one value per transaction
  const spillCols: Col[] = [];
  const spill: string[][] = [];
  for (const page of [...new Set(lines.map(l => l.page))]) {
    if (page <= head.page || pagesWithRows.has(page)) continue;
    const pl = lines.filter(l => l.page === page);
    const hi = pl.findIndex(isHeader);
    if (hi < 0) continue;
    const pcols = pl[hi].items.map(i => ({ name: i.s.trim(), x: i.x }));
    if (!spillCols.length) spillCols.push(...pcols);
    else if (pcols.map(c => c.name).join('|') !== spillCols.map(c => c.name).join('|')) continue;
    for (const l of pl.slice(hi + 1)) if (l.text !== pl[hi].text) spill.push(toCells(l, pcols));
  }
  const joined = spill.length === main.length;
  const header = [...cols.map(c => c.name), ...(joined ? spillCols.map(c => c.name) : [])];
  const rows = main.map((r, i) => (joined ? [...r, ...spill[i]] : r));
  const res = parseRowsStatement([...pre, header, ...rows], undefined, 'Statement');
  if (spill.length && !joined) res.warnings.push('The balance column could not be matched to the transactions, so this import cannot be checked against the closing balance.');
  return res.tx.length ? res : null;
}
