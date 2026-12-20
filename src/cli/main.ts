import Database from 'better-sqlite3';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { createLedger } from '../core/ledger.js';
import { initSchema, seedAccounts, openFiscalYear } from '../core/bas.js';
import { InvoicingService, initInvoicingSchema, type IssuerInput, type CustomerInput } from '../invoicing/service.js';
import { formatOre } from '../invoicing/money.js';

/**
 * CLI (D-008): det första fakturan kräver nummer, PDF och betalning, inget webb-UI.
 * Allt går via InvoicingService och kärnans API. CLI:t har ingen egen bokföringslogik.
 * Utfärdare och kunder läses från JSON-filer UTANFÖR repot (riktig data ska inte in i repot).
 */
export interface CliIo { out(s: string): void; err(s: string): void }

export class CliError extends Error {}

/** "4498,75" eller "4498.75" eller "4498" till öre, utan flyttal. */
export function parseKrToOre(s: string): number {
  const m = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(s.trim());
  if (!m) throw new CliError(`ogiltigt belopp: ${s} (ange kronor, t.ex. 4498,75)`);
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || '0');
}

const USAGE = `Användning: ekonomi <kommando> [--db fil]   (standard: data/ekonomi.db, eller env EKONOMI_DB)
  init --year ÅÅÅÅ [--seed-articles]       skapa databas, kontoplan, räkenskapsår
  open-year --year ÅÅÅÅ                    öppna nytt räkenskapsår
  issuer-add --file issuer.json            skapa utfärdare (JSON utanför repot)
  customer-add --file customer.json        skapa kund (JSON utanför repot)
  draft --issuer N --customer N [--reference TEXT]
  line --invoice N --article KOD --qty ANTAL [--desc TEXT]
  issue --invoice N --date ÅÅÅÅ-MM-DD --delivery TEXT --out fil.pdf
  pay --invoice N --id BETALNINGS-ID --date ÅÅÅÅ-MM-DD --amount KR
  credit --invoice N --date ÅÅÅÅ-MM-DD --out fil.pdf
  open [--as-of ÅÅÅÅ-MM-DD]                utestående fakturor
  verify                                   kontrollera hash-kedjan och obokade betalningar`;

function req(v: string | undefined, name: string): string {
  if (v == null || v === '') throw new CliError(`--${name} krävs`);
  return v;
}
function reqInt(v: string | undefined, name: string): number {
  const s = req(v, name);
  if (!/^\d+$/.test(s)) throw new CliError(`--${name} måste vara ett heltal`);
  return Number(s);
}
function readJson<T>(file: string): T {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch (e) { throw new CliError(`kan inte läsa ${file}: ${(e as Error).message}`); }
}
function writeFileMkdir(file: string, data: Uint8Array) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data); }

export async function runCli(argv: string[], io: CliIo, env: Record<string, string | undefined> = {}, now: () => Date = () => new Date()): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help') { io.out(USAGE); return cmd ? 0 : 1; }
  let db: Database.Database | undefined;
  try {
    const { values: v } = parseArgs({
      args: rest, strict: true,
      options: {
        db: { type: 'string' }, year: { type: 'string' }, 'seed-articles': { type: 'boolean' }, file: { type: 'string' },
        issuer: { type: 'string' }, customer: { type: 'string' }, reference: { type: 'string' }, invoice: { type: 'string' },
        article: { type: 'string' }, qty: { type: 'string' }, desc: { type: 'string' }, date: { type: 'string' },
        delivery: { type: 'string' }, out: { type: 'string' }, id: { type: 'string' }, amount: { type: 'string' }, 'as-of': { type: 'string' },
      },
    });
    const dbPath = v.db ?? env.EKONOMI_DB ?? 'data/ekonomi.db';
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    db = new Database(dbPath);
    db.pragma('foreign_keys = ON');
    db.pragma('journal_mode = WAL');
    // Kärnan förbereder SQL mot tabellerna, så den skapas först efter init.
    const ledger = () => createLedger(db!, { now });
    const svc = () => new InvoicingService(db!, ledger());

    switch (cmd) {
      case 'init': {
        const year = reqInt(v.year, 'year');
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account'").get())
          throw new CliError('databasen är redan initierad (använd open-year för nytt räkenskapsår)');
        initSchema(db); seedAccounts(db); openFiscalYear(db, year);
        initInvoicingSchema(db);
        const seeded = v['seed-articles'] ? svc().seedArticles(new URL('../../config/articles.seed.json', import.meta.url)) : 0;
        io.out(`Databas klar: ${dbPath}, räkenskapsår ${year}${seeded ? `, ${seeded} artiklar` : ''}`);
        return 0;
      }
      case 'open-year': {
        const year = reqInt(v.year, 'year');
        if (db.prepare('SELECT 1 FROM fiscal_year WHERE start_date=?').get(`${year}-01-01`)) throw new CliError(`räkenskapsår ${year} finns redan`);
        openFiscalYear(db, year); io.out(`Räkenskapsår ${year} öppnat`); return 0;
      }
      case 'issuer-add': {
        const id = svc().createIssuer(readJson<IssuerInput>(req(v.file, 'file')));
        io.out(`Utfärdare ${id} skapad`); return 0;
      }
      case 'customer-add': {
        const id = svc().createCustomer(readJson<CustomerInput>(req(v.file, 'file')));
        io.out(`Kund ${id} skapad`); return 0;
      }
      case 'draft': {
        const id = svc().createDraft({ issuerId: reqInt(v.issuer, 'issuer'), customerId: reqInt(v.customer, 'customer'), customerReference: v.reference });
        io.out(`Utkast ${id} skapat`); return 0;
      }
      case 'line': {
        const qty = Number(req(v.qty, 'qty').replace(',', '.'));
        if (!Number.isFinite(qty)) throw new CliError('--qty måste vara ett tal');
        svc().addLine(reqInt(v.invoice, 'invoice'), { articleCode: req(v.article, 'article'), qty, description: v.desc });
        io.out('Rad tillagd'); return 0;
      }
      case 'issue': {
        const s = svc(); const id = reqInt(v.invoice, 'invoice');
        const r = await s.issue(id, { invoiceDate: req(v.date, 'date'), deliveryDate: req(v.delivery, 'delivery') });
        writeFileMkdir(req(v.out, 'out'), s.getPdf(id));
        io.out(`Faktura ${r.number} utfärdad, PDF ${v.out}, sha256 ${r.pdfSha256}`); return 0;
      }
      case 'pay': {
        const r = svc().recordPayment({ paymentId: req(v.id, 'id'), invoiceId: reqInt(v.invoice, 'invoice'), paidDate: req(v.date, 'date'), amountOre: parseKrToOre(req(v.amount, 'amount')) });
        io.out(`Betalning bokförd, verifikation B${r.voucherNumber}`); return 0;
      }
      case 'credit': {
        const s = svc(); const id = reqInt(v.invoice, 'invoice');
        const r = await s.createCreditNote(id, { creditDate: req(v.date, 'date') });
        writeFileMkdir(req(v.out, 'out'), s.getPdf(r.creditId));
        io.out(`Kreditfaktura ${r.number} utfärdad, PDF ${v.out}`); return 0;
      }
      case 'open': {
        const rows = svc().listOpen(v['as-of'] ?? now().toISOString().slice(0, 10));
        if (!rows.length) io.out('Inga utestående fakturor');
        for (const r of rows) io.out(`${r.number}\tförfaller ${r.dueDate}\t${formatOre(r.outstandingOre)} kr${r.overdue ? '\tFÖRFALLEN' : ''}${r.outstandingOre < 0 ? '\tÅTERBETALNING KRÄVS' : ''}`);
        return 0;
      }
      case 'verify': {
        const integ = ledger().verifyIntegrity();
        const unbooked = svc().unbookedPayments();
        for (const p of integ.problems) io.out(`INTEGRITET: ${p}`);
        for (const u of unbooked) io.out(`OBOKFÖRD BETALNING: ${u.id} (faktura ${u.invoiceId}, ${u.paidDate}, ${formatOre(u.amountOre)} kr)`);
        if (integ.ok && !unbooked.length) { io.out('OK: hash-kedjan intakt, inga obokförda betalningar'); return 0; }
        return 2;
      }
      default:
        io.err(`okänt kommando: ${cmd}\n${USAGE}`); return 1;
    }
  } catch (e) {
    io.err(`Fel: ${(e as Error).message}`); return 1;
  } finally {
    db?.close();
  }
}
