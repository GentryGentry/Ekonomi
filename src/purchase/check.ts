import { readFileSync } from 'node:fs';
import { divRound } from '../invoicing/money.js';
import type { Ore } from '../core/api.js';

export interface PurchaseCategory {
  code: string; label: string; kind: 'asset' | 'expense' | 'representation' | 'private';
  incomeDeduction: 'yes' | 'no' | 'partial' | 'unknown'; vatDeduction: 'yes' | 'no' | 'partial' | 'unknown';
  basAccount: number; validFrom: string; validTo: string; verified: boolean; note: string; source: string;
}
export interface PurchaseRules {
  taxYear: number; retrieved: string;
  constants: { halfPriceBaseAmountOre: Ore };
  categories: PurchaseCategory[];
}

export function loadPurchaseRules(file: URL | string = new URL('../../config/purchase-rules.json', import.meta.url)): PurchaseRules {
  return JSON.parse(readFileSync(file, 'utf8')) as PurchaseRules;
}

export interface PurchaseCheckInput {
  category: string; grossOre: Ore; vatRate: number; businessSharePct: number; date: string;
}
export interface PurchaseCheckResult {
  category: PurchaseCategory; grossOre: Ore; vatOre: Ore; netOre: Ore;
  businessNetOre: Ore;           // netto som hör till verksamheten
  deductibleVatOre: Ore | null;  // null = ej avgjort
  treatment: 'direct' | 'depreciate' | 'none' | 'unknown';
  /** Pengar som faktiskt kommer tillbaka som moms. Resten av nettot minskar bara skatt och egenavgifter. */
  cashOutAfterVatOre: Ore;
  warnings: string[];
}

const isDate = /^\d{4}-\d{2}-\d{2}$/;

/** Ren funktion, heltal i öre. Ger ingen skatterådgivning: varningar ska läsas. */
export function checkPurchase(rules: PurchaseRules, i: PurchaseCheckInput): PurchaseCheckResult {
  if (!isDate.test(i.date)) throw new Error(`ogiltigt datum: ${i.date}`);
  if (!Number.isSafeInteger(i.grossOre) || i.grossOre <= 0) throw new Error('belopp måste vara > 0');
  if (!Number.isInteger(i.businessSharePct) || i.businessSharePct < 0 || i.businessSharePct > 100) throw new Error('affärsandel måste vara 0-100');
  if (![0, 6, 12, 25].includes(i.vatRate)) throw new Error('momssats måste vara 0, 6, 12 eller 25');
  const cat = rules.categories.find(c => c.code === i.category);
  if (!cat) throw new Error(`okänd kategori: ${i.category} (se list-categories)`);

  const warnings: string[] = [];
  if (i.date < cat.validFrom || i.date > cat.validTo) warnings.push(`Regeln gäller ${cat.validFrom} till ${cat.validTo}, inte ${i.date}. Uppdatera regelboken.`);
  if (!cat.verified) warnings.push('Regeln är OBEKRÄFTAD (ej kontrollerad av konsult/lagtext). Fråga innan du drar av.');
  if (Date.parse(i.date) - Date.parse(rules.retrieved) > 365 * 86400_000) warnings.push(`Regelboken hämtades ${rules.retrieved}, över ett år gammal.`);

  const share = cat.kind === 'private' ? 0 : i.businessSharePct;
  const vatOre = divRound(i.grossOre * i.vatRate, 100 + i.vatRate);
  const netOre = i.grossOre - vatOre;
  const businessNetOre = divRound(netOre * share, 100);

  let deductibleVatOre: Ore | null;
  if (cat.vatDeduction === 'no') deductibleVatOre = 0;
  else if (cat.vatDeduction === 'yes') deductibleVatOre = divRound(vatOre * share, 100);
  else deductibleVatOre = null;

  let treatment: PurchaseCheckResult['treatment'];
  if (cat.incomeDeduction === 'no' || share === 0) treatment = 'none';
  else if (cat.incomeDeduction === 'unknown') treatment = 'unknown';
  else if (cat.kind === 'asset' || cat.kind === 'expense' || cat.kind === 'representation')
    treatment = cat.kind === 'asset' && businessNetOre > rules.constants.halfPriceBaseAmountOre ? 'depreciate' : 'direct';
  else treatment = 'direct';

  if (cat.kind === 'representation') warnings.push('Representation har egna beloppsgränser per person. Kontrollera dem manuellt, de räknas inte här.');
  if (share > 0 && share < 100 && cat.kind !== 'private') warnings.push('Delvis privat användning: affärsandelen ska kunna dokumenteras (t.ex. logg).');
  if (cat.kind === 'private') warnings.push('Privat utgift: betala från privatkontot, inte från företagskontot.');
  warnings.push('Kontantmetoden: ingående moms dras av när utgiften är betald. Timingen är inte bekräftad av konsult.');

  return { category: cat, grossOre: i.grossOre, vatOre, netOre, businessNetOre, deductibleVatOre, treatment,
    cashOutAfterVatOre: i.grossOre - (deductibleVatOre ?? 0), warnings };
}
