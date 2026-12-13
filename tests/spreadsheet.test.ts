import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { anyDate, parseRowsStatement, parseStatementLines, readXlsx } from '../src/parser';
import { htmlTableRows } from '../src/parser/xlsx';
import { L } from './fixtures';

/** A minimal ZIP writer (deflated entries), enough to build .xlsx test files. */
function zip(files: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let off = 0;
  for (const [name, body] of Object.entries(files)) {
    const nb = enc.encode(name), raw = enc.encode(body), data = new Uint8Array(deflateRawSync(raw));
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(8, 8, true);
    lh.setUint32(18, data.length, true); lh.setUint32(22, raw.length, true); lh.setUint16(26, nb.length, true);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(10, 8, true);
    ch.setUint32(20, data.length, true); ch.setUint32(24, raw.length, true); ch.setUint16(28, nb.length, true); ch.setUint32(42, off, true);
    parts.push(new Uint8Array(lh.buffer), nb, data);
    central.push(new Uint8Array(ch.buffer), nb);
    off += 30 + nb.length + data.length;
  }
  const cdSize = central.reduce((s, p) => s + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, Object.keys(files).length, true); end.setUint16(10, Object.keys(files).length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0));
  let p = 0;
  for (const a of all) { out.set(a, p); p += a.length; }
  return out;
}

const WB = '<workbook xmlns:r="r"><sheets><sheet name="Transactions" sheetId="1" r:id="rId1"/></sheets></workbook>';
const RELS = '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>';

describe('Excel (.xlsx) downloads', () => {
  it("reads Nedbank's Statement Enquiry sheet (text cells, run-together dates, card numbers)", async () => {
    const strings = ['Statement Enquiry:', 'Account Number:', '1352312409', 'Account Description:', 'Private Bundle',
      'Date', 'Description', 'Amount', 'Balance', '26Nov2026', 'Salary', '20000.00', '19999.23',
      'TotalSports Gr4606390203619783', '-1102.90', '18896.33', '27Nov2026', 'Instant payment fee', '-10.00', '18886.33'];
    const sst = '<sst>' + strings.map(s => `<si><t>${s}</t></si>`).join('') + '</sst>';
    const c = (ref: string, i: number) => `<c r="${ref}" t="s"><v>${i}</v></c>`;
    const sheet = '<worksheet><sheetData>' +
      `<row r="1">${c('A1', 0)}</row><row r="2">${c('A2', 1)}${c('B2', 2)}</row><row r="3">${c('A3', 3)}${c('B3', 4)}</row>` +
      `<row r="4">${c('A4', 5)}${c('B4', 6)}${c('C4', 7)}${c('D4', 8)}</row>` +
      `<row r="5">${c('A5', 9)}${c('B5', 10)}${c('C5', 11)}${c('D5', 12)}</row>` +
      `<row r="6">${c('A6', 9)}${c('B6', 13)}${c('C6', 14)}${c('D6', 15)}</row>` +
      `<row r="7">${c('A7', 16)}${c('B7', 17)}${c('C7', 18)}${c('D7', 19)}</row>` +
      '</sheetData></worksheet>';
    const sheets = await readXlsx(zip({ 'xl/workbook.xml': WB, 'xl/_rels/workbook.xml.rels': RELS, 'xl/sharedStrings.xml': sst, 'xl/worksheets/sheet1.xml': sheet }));
    const r = parseRowsStatement(sheets[0].rows, 'Statement_1352312409.xlsx', 'Excel');
    expect(r.bank).toBe('Nedbank');
    expect(r.account).toBe('Nedbank 2409');
    expect(r.tx.map(t => [t.d, t.amt, t.desc])).toEqual([
      ['2026-11-26', 20000, 'Salary'],
      ['2026-11-26', -1102.9, 'TotalSports Gr'],
      ['2026-11-27', -10, 'Instant payment fee'],
    ]);
    expect(r.tx[2].fee).toBe(true);
    expect(r.opening).toBe(-0.77);
    expect(r.recon?.ok).toBe(true);
  });

  it('reads numeric cells, date-formatted serials and inline strings', async () => {
    const styles = '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/></cellXfs></styleSheet>';
    const is = (ref: string, s: string) => `<c r="${ref}" t="inlineStr"><is><t>${s}</t></is></c>`;
    const sheet = '<worksheet><sheetData>' +
      `<row r="1">${is('A1', 'Transaction Date')}${is('B1', 'Description')}${is('C1', 'Money In')}${is('D1', 'Money Out')}${is('E1', 'Balance')}</row>` +
      `<row r="2"><c r="A2" s="1"><v>46000</v></c>${is('B2', 'Woolworths &amp; Co')}<c r="D2"><v>250.5</v></c><c r="E2"><v>749.5</v></c></row>` +
      `<row r="3"><c r="A3" s="2"><v>46001</v></c>${is('B3', 'Salary')}<c r="C3"><v>10000</v></c><c r="E3"><v>10749.5</v></c></row>` +
      '</sheetData></worksheet>';
    const [s] = await readXlsx(zip({ 'xl/workbook.xml': WB, 'xl/_rels/workbook.xml.rels': RELS, 'xl/styles.xml': styles, 'xl/worksheets/sheet1.xml': sheet }));
    expect(s.rows[1]).toEqual(['2025-12-09', 'Woolworths & Co', '', '250.50', '749.50']);
    const r = parseRowsStatement(s.rows, 'export.xlsx', 'Excel');
    expect(r.bank).toBe('Excel');
    expect(r.tx.map(t => [t.d, t.amt])).toEqual([['2025-12-09', -250.5], ['2025-12-10', 10000]]);
    expect(r.recon?.ok).toBe(true);
  });

  it('reads an HTML table saved as .xls', () => {
    const rows = htmlTableRows('<table><tr><th>Date</th><th>Description</th><th>Amount</th></tr><tr><td>2025-01-02</td><td>Spar&nbsp;</td><td>-12.00</td></tr></table>'.replace('&nbsp;', ''));
    expect(rows).toEqual([['Date', 'Description', 'Amount'], ['2025-01-02', 'Spar', '-12.00']]);
  });
});

describe('spreadsheet printed to PDF', () => {
  it('joins a Balance column printed on its own page back to the transactions', () => {
    const r = parseStatementLines([
      L(1, 777, [53, 141, 'Statement Enquiry:']),
      L(1, 762, [53, 133, 'Account Number:'], [169, 226, '1304521303']),
      L(1, 748, [53, 148, 'Account Description:'], [169, 260, 'CURRENT ACCOUNT']),
      L(1, 733, [53, 75, 'Date'], [169, 222, 'Description'], [399, 436, 'Amount']),
      L(1, 719, [53, 105, '26Nov2026'], [169, 259, 'THEAURUM SALARY'], [399, 441, '27695.37']),
      L(1, 704, [53, 105, '26Nov2026'], [169, 192, 'Ester'], [399, 439, '-4000.00']),
      L(1, 690, [53, 105, '27Nov2026'], [169, 192, 'DMC'], [209, 260, 'C44736623'], [273, 306, '261127'], [399, 433, '-975.00']),
      L(2, 733, [53, 89, 'Balance']),
      L(2, 719, [53, 95, '27695.37']),
      L(2, 704, [53, 95, '23695.37']),
      L(2, 690, [53, 95, '22720.37']),
    ]);
    expect(r.bank).toBe('Nedbank');
    expect(r.account).toBe('Nedbank 1303');
    expect(r.tx.map(t => [t.d, t.amt, t.bal, t.desc])).toEqual([
      ['2026-11-26', 27695.37, 27695.37, 'THEAURUM SALARY'],
      ['2026-11-26', -4000, 23695.37, 'Ester'],
      ['2026-11-27', -975, 22720.37, 'DMC C44736623 261127'],
    ]);
    expect(r.recon?.ok).toBe(true);
  });
});

describe('run-together dates', () => {
  it('reads "26Nov2026"', () => expect(anyDate('26Nov2026')).toBe('2026-11-26'));
  it('reads "01Dec2026"', () => expect(anyDate('01Dec2026')).toBe('2026-12-01'));
});
