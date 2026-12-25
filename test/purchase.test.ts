import { describe, it, expect } from 'vitest';
import { loadPurchaseRules, checkPurchase } from '../src/purchase/check.js';
import { runCli } from '../src/cli/main.js';

const rules = loadPurchaseRules();
const base = { vatRate: 25, businessSharePct: 100, date: '2026-12-25' };

describe('inköpskontroll', () => {
  it('dator 12 500 kr inkl moms: moms 2 500 kr tillbaka, direktavdrag på 10 000 kr', () => {
    const r = checkPurchase(rules, { ...base, category: 'dator', grossOre: 1250000 });
    expect(r).toMatchObject({ vatOre: 250000, netOre: 1000000, businessNetOre: 1000000, deductibleVatOre: 250000, treatment: 'direct', cashOutAfterVatOre: 1000000 });
  });
  it('dator över halvt prisbasbelopp avskrivs', () => {
    // netto 40 000 kr > 29 600 kr
    const r = checkPurchase(rules, { ...base, category: 'dator', grossOre: 5000000 });
    expect(r.treatment).toBe('depreciate');
  });
  it('affärsandel 50 % halverar underlag och moms', () => {
    const r = checkPurchase(rules, { ...base, category: 'dator', grossOre: 1250000, businessSharePct: 50 });
    expect(r).toMatchObject({ businessNetOre: 500000, deductibleVatOre: 125000 });
    expect(r.warnings.join(' ')).toContain('Delvis privat');
  });
  it('privat utgift ger aldrig avdrag eller moms, även med 100 % angivet', () => {
    const r = checkPurchase(rules, { ...base, category: 'privat', grossOre: 100000 });
    expect(r).toMatchObject({ treatment: 'none', deductibleVatOre: 0, businessNetOre: 0 });
  });
  it('personbil ger ingen moms', () => {
    expect(checkPurchase(rules, { ...base, category: 'personbil', grossOre: 20000000 }).deductibleVatOre).toBe(0);
  });
  it('obekräftad regel och okänt momsavdrag flaggas, inget gissas', () => {
    const r = checkPurchase(rules, { ...base, category: 'representation-enklare', grossOre: 10000 });
    expect(r.warnings.join(' ')).toContain('OBEKRÄFTAD');
    expect(r.deductibleVatOre).toBeNull();
    expect(checkPurchase(rules, { ...base, category: 'hemmakontor', grossOre: 10000 }).treatment).toBe('unknown');
  });
  it('utgången regel och gammal regelbok varnar', () => {
    const r = checkPurchase(rules, { ...base, category: 'dator', grossOre: 10000, date: '2027-06-01' });
    expect(r.warnings.join(' ')).toContain('Regeln gäller');
    const old = checkPurchase(rules, { ...base, category: 'dator', grossOre: 10000, date: '2028-01-01' });
    expect(old.warnings.join(' ')).toContain('över ett år');
  });
  it('avvisar ogiltig indata', () => {
    expect(() => checkPurchase(rules, { ...base, category: 'finns-inte', grossOre: 100 })).toThrow('okänd kategori');
    expect(() => checkPurchase(rules, { ...base, category: 'dator', grossOre: 0 })).toThrow();
    expect(() => checkPurchase(rules, { ...base, category: 'dator', grossOre: 100, businessSharePct: 101 })).toThrow();
    expect(() => checkPurchase(rules, { ...base, category: 'dator', grossOre: 100, vatRate: 7 })).toThrow();
  });
  it('varje kategori har källa och giltig period', () => {
    for (const c of rules.categories) {
      expect(c.source).toMatch(/^https:\/\//);
      expect(c.validFrom < c.validTo).toBe(true);
    }
  });
});

describe('CLI purchase-check', () => {
  const run = async (...a: string[]) => {
    const out: string[] = []; const err: string[] = [];
    const code = await runCli(a, { out: s => out.push(s), err: s => err.push(s) }, {}, () => new Date('2026-12-25T10:00:00Z'));
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  it('skriver svar utan databas', async () => {
    const r = await run('purchase-check', '--category', 'dator', '--amount', '12500');
    expect(r.code).toBe(0);
    expect(r.out).toContain('2\u00a0500,00 kr');
    expect(r.out).toContain('Ingen skatterådgivning');
  });
  it('list-categories och fel', async () => {
    expect((await run('list-categories')).out).toContain('dator');
    expect((await run('purchase-check', '--category', 'x', '--amount', '1')).code).toBe(1);
  });
});
