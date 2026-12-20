import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, parseKrToOre } from '../src/cli/main.js';

// Allt påhittat. Ingen riktig data.
function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'ekonomi-cli-'));
  const db = join(dir, 'test.db');
  const out: string[] = []; const err: string[] = [];
  const run = (...a: string[]) => runCli([...a, '--db', db], { out: s => out.push(s), err: s => err.push(s) }, {}, () => new Date('2026-12-20T10:00:00Z'));
  return { dir, run, out, err };
}

describe('parseKrToOre', () => {
  it('tolkar kronor utan flyttal', () => {
    expect(parseKrToOre('4498,75')).toBe(449875);
    expect(parseKrToOre('4498.7')).toBe(449870);
    expect(parseKrToOre('12')).toBe(1200);
  });
  it('avvisar skräp och negativa tal', () => {
    for (const s of ['', '-5', '1,234', 'abc', '1e3']) expect(() => parseKrToOre(s)).toThrow();
  });
});

describe('CLI från första faktura till betalning', () => {
  it('init, utfärda, PDF, betala, verifiera', async () => {
    const h = harness();
    const issuer = join(h.dir, 'issuer.json'); const cust = join(h.dir, 'cust.json'); const pdf = join(h.dir, 'f.pdf');
    writeFileSync(issuer, JSON.stringify({ name: 'Testfirma', addressLines: ['Testvägen 1', '123 45 Teststad'], vatNumber: 'SE000000000001', fSkatt: true,
      cashMethod: true, cashMethodText: 'TESTTEXT', paymentDays: 30, firstNumber: 1001, bankgiro: '000-0000' }));
    writeFileSync(cust, JSON.stringify({ name: 'Brf Testet', addressLines: ['Brfvägen 2'] }));
    expect(await h.run('init', '--year', '2026', '--seed-articles')).toBe(0);
    expect(await h.run('init', '--year', '2026')).toBe(1); // inte om igen
    expect(await h.run('issuer-add', '--file', issuer)).toBe(0);
    expect(await h.run('customer-add', '--file', cust)).toBe(0);
    expect(await h.run('draft', '--issuer', '1', '--customer', '1')).toBe(0);
    expect(await h.run('line', '--invoice', '1', '--article', 'STANDARD', '--qty', '1')).toBe(0);
    expect(await h.run('issue', '--invoice', '1', '--date', '2026-12-20', '--delivery', '2026-12', '--out', pdf)).toBe(0);
    expect(h.out.join('\n')).toContain('Faktura 1001 utfärdad');
    expect(readFileSync(pdf).subarray(0, 4).toString()).toBe('%PDF');
    expect(await h.run('open')).toBe(0);
    expect(h.out.join('\n')).toContain('873,75'); // 699 kr + 25 % moms
    expect(await h.run('pay', '--invoice', '1', '--id', 'P1', '--date', '2026-12-21', '--amount', '873,75')).toBe(0);
    expect(await h.run('pay', '--invoice', '1', '--id', 'P2', '--date', '2026-12-21', '--amount', '1')).toBe(1); // överbetalning
    expect(await h.run('verify')).toBe(0);
  });

  it('utfärdande utan fakturatext ger fel och förbrukar inget nummer', async () => {
    const h = harness();
    const issuer = join(h.dir, 'i.json'); const cust = join(h.dir, 'c.json'); const pdf = join(h.dir, 'x.pdf');
    writeFileSync(issuer, JSON.stringify({ name: 'T', addressLines: ['a'], vatNumber: 'SE0', fSkatt: true, cashMethod: true, paymentDays: 30, firstNumber: 1001 }));
    writeFileSync(cust, JSON.stringify({ name: 'K', addressLines: ['b'] }));
    await h.run('init', '--year', '2026', '--seed-articles'); await h.run('issuer-add', '--file', issuer); await h.run('customer-add', '--file', cust);
    await h.run('draft', '--issuer', '1', '--customer', '1'); await h.run('line', '--invoice', '1', '--article', 'STANDARD', '--qty', '1');
    expect(await h.run('issue', '--invoice', '1', '--date', '2026-12-20', '--delivery', '2026-12', '--out', pdf)).toBe(1);
    expect(h.err.join('\n')).toContain('CASH_METHOD_TEXT_MISSING');
    expect(existsSync(pdf)).toBe(false);
  });

  it('okänt kommando och saknade flaggor ger exit 1', async () => {
    const h = harness();
    expect(await h.run('strunt')).toBe(1);
    await h.run('init', '--year', '2026');
    expect(await h.run('draft')).toBe(1);
  });
});
