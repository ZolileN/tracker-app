/* Excel downloads (.xlsx), read without a library: an .xlsx file is a ZIP of XML parts.
   Each sheet becomes rows of text cells, which the CSV reader (text.ts) then reads like any CSV.
   Dates stored as Excel serial numbers are written out as ISO dates (YYYY-MM-DD). */

export type Sheet = { name: string; rows: string[][] };

/* ---------- ZIP ---------- */

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The files in a ZIP archive, by path, unpacked on request. */
function zipEntries(buf: Uint8Array): Map<string, () => Promise<Uint8Array>> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a valid .xlsx file');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const out = new Map<string, () => Promise<Uint8Array>>();
  for (let n = 0; n < count && dv.getUint32(p, true) === 0x02014b50; n++) {
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const raw = buf.subarray(start, start + size);
    out.set(name.replace(/^\/+/, ''), async () => {
      if (method === 0) return raw;
      if (method === 8) return inflateRaw(raw);
      throw new Error('unsupported compression in .xlsx file');
    });
  }
  return out;
}

/* ---------- XML helpers (the parts are machine-written, so plain patterns are enough) ---------- */

const unesc = (s: string) =>
  s.replace(/&(?:#(\d+)|#x([\da-f]+)|(lt|gt|amp|quot|apos));/gi, (_, d, h, n) =>
    d ? String.fromCodePoint(+d) : h ? String.fromCodePoint(parseInt(h, 16)) : ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" } as Record<string, string>)[n.toLowerCase()]);

const attr = (tag: string, name: string) => tag.match(new RegExp('\\s' + name + '="([^"]*)"'))?.[1];

/** All text runs in a string item (<si>/<is>), skipping phonetic runs. */
const runText = (xml: string) =>
  unesc([...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(m => m[1]).join(''));

/** Column index from a cell reference: "C12" → 2. */
function colIndex(ref: string): number {
  let c = 0;
  for (const ch of ref.replace(/\d+$/, '')) c = c * 26 + (ch.charCodeAt(0) - 64);
  return c - 1;
}

/** Built-in number formats that are dates (14–22, 45–47 and the common locale variants 27–36, 50–58). */
const DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** Which cell styles (by index) show a date. */
function dateStyles(stylesXml: string): Set<number> {
  const custom = new Map<number, string>();
  for (const m of stylesXml.matchAll(/<numFmt\b[^>]*>/g)) custom.set(+(attr(m[0], 'numFmtId') ?? -1), unesc(attr(m[0], 'formatCode') ?? ''));
  const isDate = (id: number) => {
    if (DATE_FMT_IDS.has(id)) return true;
    const code = custom.get(id);
    if (!code) return false;
    const bare = code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
    return /[dy]/i.test(bare) || /m{3,}/i.test(bare);
  };
  const out = new Set<number>();
  const xfs = stylesXml.match(/<cellXfs\b[\s\S]*?<\/cellXfs>/)?.[0] ?? '';
  [...xfs.matchAll(/<xf\b[^>]*>/g)].forEach((m, i) => { if (isDate(+(attr(m[0], 'numFmtId') ?? 0))) out.add(i); });
  return out;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Excel serial date → YYYY-MM-DD. */
function serialToIso(v: number, date1904: boolean): string {
  // days from the workbook's epoch to 1970-01-01 (1900 system: serial 25569; 1904 system: 24107)
  const d = new Date((Math.floor(v) - (date1904 ? 24107 : 25569)) * 86400000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** A number as the bank would print it: up to 2 decimals, no float noise (e.g. -1102.9 → "-1102.90"). */
function numText(v: number): string {
  if (Number.isInteger(v)) return String(v);
  const r = Math.round(v * 100) / 100;
  return Math.abs(r - v) < 1e-9 ? r.toFixed(2) : String(v);
}

function sheetRows(xml: string, shared: string[], dates: Set<number>, date1904: boolean): string[][] {
  const rows: string[][] = [];
  for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rAttr = attr(rm[0].slice(0, rm[0].indexOf('>') + 1), 'r');
    const ri = rAttr ? +rAttr - 1 : rows.length;
    const row: string[] = [];
    let next = 0;
    for (const cm of (rm[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const open = '<c' + cm[1] + '>';
      const ref = attr(open, 'r');
      const ci = ref ? colIndex(ref) : next;
      next = ci + 1;
      const t = attr(open, 't') ?? 'n';
      const body = cm[2] ?? '';
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let s = '';
      if (t === 's') s = v != null ? shared[+v] ?? '' : '';
      else if (t === 'inlineStr') s = runText(body.match(/<is>([\s\S]*?)<\/is>/)?.[1] ?? '');
      else if (t === 'str' || t === 'e') s = unesc(v ?? '');
      else if (t === 'b') s = v === '1' ? 'TRUE' : 'FALSE';
      else if (t === 'd') s = (v ?? '').slice(0, 10);
      else if (v != null && v !== '') {
        const num = +v;
        s = Number.isFinite(num) && dates.has(+(attr(open, 's') ?? 0)) && num > 0 && num < 2958466 ? serialToIso(num, date1904) : Number.isFinite(num) ? numText(num) : v;
      }
      row[ci] = s.trim();
    }
    for (let i = 0; i < row.length; i++) row[i] ??= '';
    rows[ri] = row;
  }
  return [...rows].map(r => r ?? []).filter(r => r.some(c => c));
}

/** Every sheet of an .xlsx workbook as rows of text. */
export async function readXlsx(data: Uint8Array): Promise<Sheet[]> {
  const zip = zipEntries(data);
  const text = async (path: string) => {
    const get = zip.get(path);
    return get ? new TextDecoder().decode(await get()) : '';
  };
  const workbook = await text('xl/workbook.xml');
  if (!workbook) throw new Error('not an Excel workbook');
  const rels = await text('xl/_rels/workbook.xml.rels');
  const target = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], 'Id'), tg = attr(m[0], 'Target');
    if (id && tg) target.set(id, tg.startsWith('/') ? tg.slice(1) : 'xl/' + tg.replace(/^\.\//, ''));
  }
  const shared = [...(await text('xl/sharedStrings.xml')).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g)].map(m => runText(m[1] ?? ''));
  const dates = dateStyles(await text('xl/styles.xml'));
  const date1904 = /<workbookPr\b[^>]*\sdate1904="(?:1|true)"/.test(workbook);
  const sheets: Sheet[] = [];
  const list = [...workbook.matchAll(/<sheet\b[^>]*>/g)];
  for (const [i, m] of list.entries()) {
    const rid = attr(m[0], 'r:id') ?? '';
    const path = target.get(rid) ?? `xl/worksheets/sheet${i + 1}.xml`;
    const xml = await text(path);
    if (xml) sheets.push({ name: unesc(attr(m[0], 'name') ?? `Sheet${i + 1}`), rows: sheetRows(xml, shared, dates, date1904) });
  }
  return sheets;
}

/** Excel 97–2003 (.xls) binary workbooks start with this signature; they are not read (save as .xlsx or CSV). */
export const isLegacyXls = (b: Uint8Array) => b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0;
export const isZip = (b: Uint8Array) => b[0] === 0x50 && b[1] === 0x4b;

/** Some banks' "Excel" downloads are really an HTML table saved as .xls: read its rows. */
export function htmlTableRows(html: string): string[][] {
  const cell = (s: string) => unesc(s.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')).replace(/[\s ]+/g, ' ').trim();
  return [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map(m => [...m[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => cell(c[1])))
    .filter(r => r.some(c => c));
}
