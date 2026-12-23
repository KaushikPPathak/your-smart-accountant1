// Tally / Busy import for the offline (local-only) build.
//
// Reads Tally XML exports in two formats:
//   - ledger-statement XML (LVACCTITLE / DSPVCHDATE), one block per account;
//   - standard voucher XML (TALLYMESSAGE / VOUCHER), e.g. Day Book exports.
// Both are streamed, so 100 MB+ files are read piece by piece. The result is
// turned into ledgers, stock items and two-sided vouchers and written to the
// local Dexie cache, so they show in every report. Nothing is sent to a server.
//
// Not covered yet: Busy files, CSV/Excel/ZIP inputs, stock-item master records
// (STOCKITEM), and undo of an import.
import { type Database } from "@/integrations/supabase/types";
import { newId, getDbInstance } from "@/lib/utils/sys-utils";
import { emitDataChange } from "@/lib/ai/cache-events";
import { isDateInLockedPeriod } from "@/lib/offline/frozen-guard";
import {
  guessGroupCode, defaultLedgerTypeForGroup, type AccountSide,
} from "@/lib/account-groups";
import {
  parseDspChunks, parseDspText, looksLikeDspExport, type DspBlock,
} from "@/lib/tally/dsp-ledger-xml";
import {
  parseStandardVoucher, looksLikeStandardVoucherXml, type StdVoucher,
} from "@/lib/tally/standard-voucher-xml";
import { readHeadText, readTextChunks, streamTallyElements } from "@/lib/tally/xml-text";
import {
  parseMasterLedger, parseMasterItem, parseMasterGroup, type MasterLedger, type MasterItem, type MasterGroup,
} from "@/lib/tally/master-xml";
import { ACCOUNT_GROUPS } from "@/lib/account-groups";

export type LedgerType = Database["public"]["Enums"]["ledger_type"];
export type VoucherType = Database["public"]["Enums"]["voucher_type"];

export interface LedgerRecord {
  /** "master": taken from a Tally master export. Its group, GSTIN and opening are authoritative. */
  source?: "master";
  name: string;
  type: LedgerType;
  group?: string;
  phone?: string;
  email?: string;
  gstin?: string;
  /** Opening balance in rupees. Positive = debit, negative = credit. */
  opening?: number;
  group_code?: string;
}

export interface ItemRecord {
  /** "master": taken from a Tally master export. Its unit, HSN, GST rate and opening are authoritative. */
  source?: "master";
  name: string;
  unit?: string;
  hsn?: string;
  rate?: number;
  gst_rate?: number;
  opening_qty?: number;
  opening_rate?: number;
  sale_price?: number;
}

export interface VoucherEntry {
  ledger: string;
  /** Rupees debited to this ledger (0 when credited). */
  debit: number;
  /** Rupees credited to this ledger (0 when debited). */
  credit: number;
}

export interface VoucherRecord {
  /** GSTIN of the party as printed on the voucher. Used to fill the party ledger's GSTIN when it has none. */
  party_gstin?: string;
  vtype: VoucherType;
  date: string;
  voucher_no: string;
  party?: string;
  total: number;
  narration?: string;
  original_voucher_id?: string;
  /** Two-sided postings, debit total equal to credit total. */
  entries?: VoucherEntry[];
  /** Header tax figures in rupees (sales/purchase family). round_off is signed. */
  header?: { subtotal: number; cgst: number; sgst: number; igst: number; round_off: number };
  /** Stock lines in rupees, written as item rows of the voucher. */
  items?: VoucherItemLine[];
}

export interface VoucherItemLine {
  name: string;
  qty: number;
  rate: number;
  /** Value before GST (rupees, positive). */
  taxable: number;
  gst_rate: number;
  hsn?: string;
}

export interface ParsedRow { [key: string]: any }
export interface PostResult { created: number; updated: number; skipped: number }
export interface PostResultEx extends PostResult { failed: { name: string; reason: string }[] }
export type ProgressCb = (done: number, total: number, label?: string) => void;

export type EncodingChoice = "utf8" | "utf16le" | "win1252";

export interface ImportSettings {
  encoding: EncodingChoice;
  previewLimit: number;
  chunkSize: number;
  skipDuplicates: boolean;
  autoCreateMasters: boolean;
  stripNuls?: boolean;
}

export const DEFAULT_IMPORT_SETTINGS: ImportSettings = {
  encoding: "utf8",
  previewLimit: 100,
  chunkSize: 1000,
  skipDuplicates: true,
  autoCreateMasters: true,
  stripNuls: false,
};

export interface ImportBatchRow {
  id: string;
  company_id: string;
  created_at: string;
  kind: string;
  status: string;
  summary: any;
  source?: string;
  label?: string;
  file_name?: string;
  ledgers_created?: number;
  items_created?: number;
  vouchers_created?: number;
}

export interface LedgerMappingRow {
  external_name: string;
  local_ledger_id?: string;
  group_code?: string;
  ledger_type?: LedgerType;
  source_name?: string;
}

export interface FuzzySuggestion {
  name: string;
  score: number;
  id: string;
  index: number;
  source?: string;
  match?: any;
}

const lc = (s: string) => (s || "").toLowerCase().trim();
const decodeNameText = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const cleanName = (s: string) => (s || "").replace(/\s+/g, " ").trim();
const paise = (rupees: number) => Math.round(Math.abs(rupees) * 100);

export function normalizeName(s: string) { return lc(s); }
export function similarity(a: string, b: string) { return a === b ? 1 : 0; }

const VOUCHER_TYPE_BY_TALLY: Record<string, VoucherType> = {
  sale: "sales", sales: "sales",
  purc: "purchase", purchase: "purchase",
  rcpt: "receipt", receipt: "receipt",
  pymt: "payment", payment: "payment",
  jrnl: "journal", journal: "journal",
  contra: "contra",
  "c/note": "credit_note", "credit note": "credit_note",
  "d/note": "debit_note", "debit note": "debit_note",
};

/** Tally voucher type text to a local voucher type. Handles "SALES GST", "Purchase", "Rcpt" and similar. */
export function mapTallyVoucherType(text: string): VoucherType {
  const t = lc(text);
  if (VOUCHER_TYPE_BY_TALLY[t]) return VOUCHER_TYPE_BY_TALLY[t];
  if (/credit\s*note|c\/note/.test(t)) return "credit_note";
  if (/debit\s*note|d\/note/.test(t)) return "debit_note";
  if (/^sales?\b/.test(t)) return "sales";
  if (/^purc/.test(t)) return "purchase";
  if (/^rec/.test(t)) return "receipt";
  if (/^pay|^pymt/.test(t)) return "payment";
  if (/^contra/.test(t)) return "contra";
  return "journal";
}

export function estimateBand(sizeBytes: number) {
  if (sizeBytes > 50 * 1024 * 1024) return { band: "large" as const, label: "Large", warn: true };
  if (sizeBytes > 5 * 1024 * 1024) return { band: "medium" as const, label: "Medium", warn: false };
  return { band: "small" as const, label: "Small", warn: false };
}

/**
 * Read a Tally XML file. Ledger statements are streamed block by block;
 * standard voucher XML is streamed voucher by voucher. Both keep only one
 * record in memory at a time while reading. Other formats are not supported yet.
 */
export async function parseFileOrZip(file: File, _options?: unknown): Promise<ParsedRow[]> {
  const name = (file.name || "").toLowerCase();
  if (!name.endsWith(".xml")) {
    throw new Error(
      "Only Tally XML is supported right now. Export the ledger statement or the day book as XML (Tally: Display, then Alt+E, then XML).",
    );
  }
  const head = await readHeadText(file);
  const rows: ParsedRow[] = [];
  if (looksLikeDspExport(head)) {
    await parseDspChunks(readTextChunks(file), (block) => {
      rows.push({ kind: "tally_block", block });
    });
    if (rows.length === 0) throw new Error("No ledger statements were found in this file.");
    return rows;
  }
  if (looksLikeStandardVoucherXml(head) || /<(LEDGER|STOCKITEM|GROUP)[\s>]/.test(head)) {
    await streamTallyElements(readTextChunks(file), ["VOUCHER", "LEDGER", "STOCKITEM", "GROUP"], (type, xml) => {
      if (type === "VOUCHER") {
        const voucher = parseStandardVoucher(xml);
        if (voucher) rows.push({ kind: "tally_voucher", voucher });
      } else if (type === "LEDGER") {
        const ledger = parseMasterLedger(xml);
        if (ledger) rows.push({ kind: "tally_master_ledger", ledger });
      } else if (type === "STOCKITEM") {
        const item = parseMasterItem(xml);
        if (item) rows.push({ kind: "tally_master_item", item });
      } else if (type === "GROUP") {
        const group = parseMasterGroup(xml);
        if (group) rows.push({ kind: "tally_master_group", group });
      }
    });
    if (rows.length === 0) throw new Error("No vouchers, ledgers, stock items or groups were found in this file.");
    return rows;
  }
  throw new Error(
    "This XML is not a Tally export. Export a ledger statement or a day book / voucher register as XML from Tally.",
  );
}

export const UNMATCHED_LEDGER = "TALLY UNMATCHED ENTRIES";

const ITEM_VOUCHER_TYPES = new Set<VoucherType>(["sales", "purchase", "credit_note", "debit_note"]);
const round2 = (x: number) => Math.round(x * 100) / 100;

/** Which tax head a ledger name belongs to, from its name. Null for other ledgers. */
function taxKindOf(name: string): "cgst" | "sgst" | "igst" | "round" | null {
  const n = name.toUpperCase();
  if (/ROUND/.test(n)) return "round";
  if (/IGST/.test(n)) return "igst";
  if (/CGST/.test(n)) return "cgst";
  if (/SGST|UTGST/.test(n)) return "sgst";
  return null;
}

interface StatementEntry {
  owner: string;   // ledger whose statement lists this line
  counter: string;
  date: string;
  type: string;
  number: string;
  magnitude: number;
  side: "Dr" | "Cr"; // side of the owner
  used: boolean;
}

const pairKey = (owner: string, counter: string, date: string, type: string, number: string, magnitude: number, side: string) =>
  [owner, counter, date, type, number, magnitude.toFixed(2), side].join("|");

/**
 * Turn the statements into two-sided vouchers.
 *
 * Each ledger's own statement is the source for its balance, so every line of
 * every statement is posted on that ledger's side. A voucher listed in two
 * statements is written once, as a pair. A line whose other side is not found
 * in the other ledger's statement is posted on the visible side, and its
 * missing side goes to TALLY UNMATCHED ENTRIES so that totals still balance.
 * Those vouchers are counted in `unknown` and should be checked in Tally.
 */
export async function classifyAndMap(
  rows: ParsedRow[],
  onProgress?: ProgressCb,
  _settings?: unknown,
): Promise<{ ledgers: LedgerRecord[]; items: ItemRecord[]; vouchers: VoucherRecord[]; unknown: number; cancelled: number }> {
  const blocks: DspBlock[] = rows.filter((r) => r.kind === "tally_block").map((r) => r.block as DspBlock);
  const standard: StdVoucher[] = rows.filter((r) => r.kind === "tally_voucher").map((r) => r.voucher as StdVoucher);
  const masterLedgers: MasterLedger[] = rows.filter((r) => r.kind === "tally_master_ledger").map((r) => r.ledger as MasterLedger);
  const masterItems: MasterItem[] = rows.filter((r) => r.kind === "tally_master_item").map((r) => r.item as MasterItem);
  const masterGroups: MasterGroup[] = rows.filter((r) => r.kind === "tally_master_group").map((r) => r.group as MasterGroup);

  // Tally group name -> app group code. A custom group (a Tally group made by the user) is
  // followed up through its parents until a standard group name is found.
  const groupParent = new Map<string, string>();
  for (const g of masterGroups) groupParent.set(lc(cleanName(g.name)), cleanName(g.parent));
  const normName = (t: string) => decodeNameText(t).toLowerCase().replace(/[\s&]+/g, "");
  const groupCodeByName = new Map<string, string>();
  for (const g of ACCOUNT_GROUPS) {
    groupCodeByName.set(normName(g.label), g.code);
    groupCodeByName.set(normName(g.code), g.code);
  }
  const baseGroupCode = (parent: string): string | null => {
    let p = cleanName(parent);
    for (let i = 0; i < 12 && p; i++) {
      const code = groupCodeByName.get(normName(p));
      if (code) return code;
      p = groupParent.get(lc(p)) ?? "";
    }
    return null;
  };
  const masterByKey = new Map<string, MasterLedger>();
  for (const m of masterLedgers) masterByKey.set(lc(cleanName(m.name)), m);
  const ledgerNames = new Map<string, string>(); // key -> display name
  const openingRaw = new Map<string, number>();  // key -> opening, Tally sign (negative = debit)
  const statementKeys = new Set<string>();        // ledgers that have their own statement
  const keyOf = (name: string) => lc(cleanName(name));
  const remember = (name: string) => {
    const clean = cleanName(name);
    const key = keyOf(clean);
    if (clean && !ledgerNames.has(key)) ledgerNames.set(key, clean);
    return key;
  };

  // Ledgers named in the master export exist even when no voucher uses them yet.
  for (const m of masterLedgers) remember(m.name);

  // 1. Collect statement lines and openings.
  const lines: StatementEntry[] = [];
  const index = new Map<string, StatementEntry[]>();
  blocks.forEach((block, i) => {
    if (onProgress && i % 50 === 0) onProgress(i, blocks.length, "Reading statements");
    const ownKey = remember(block.ledger);
    statementKeys.add(ownKey);
    if (block.opening !== undefined) {
      openingRaw.set(ownKey, (openingRaw.get(ownKey) ?? 0) + block.opening);
    }
    for (const e of block.entries) {
      if (!e.counter || e.amount === 0) continue;
      const counterKey = remember(e.counter);
      const magnitude = Math.abs(e.amount);
      const side: "Dr" | "Cr" = e.amount < 0 ? "Dr" : "Cr";
      const entry: StatementEntry = {
        owner: ownKey, counter: counterKey, date: e.date, type: lc(e.type),
        number: cleanName(e.number), magnitude, side, used: false,
      };
      lines.push(entry);
      const k = pairKey(ownKey, counterKey, entry.date, entry.type, entry.number, magnitude, side);
      const bucket = index.get(k);
      if (bucket) bucket.push(entry); else index.set(k, [entry]);
    }
  });

  // 2. Pair lines into vouchers.
  const vouchers: VoucherRecord[] = [];
  let unmatched = 0;
  const opposite = (side: "Dr" | "Cr") => (side === "Dr" ? "Cr" : "Dr");
  const debitCredit = (side: "Dr" | "Cr", amount: number) =>
    side === "Dr" ? { debit: amount, credit: 0 } : { debit: 0, credit: amount };
  const toVoucher = (
    entryA: { ledger: string; side: "Dr" | "Cr" },
    entryB: { ledger: string; side: "Dr" | "Cr" },
    amount: number,
    line: StatementEntry,
  ): VoucherRecord => {
    const a = debitCredit(entryA.side, amount);
    const b = debitCredit(entryB.side, amount);
    return {
      vtype: mapTallyVoucherType(line.type),
      date: line.date,
      voucher_no: line.number,
      party: entryA.ledger,
      total: amount,
      entries: [
        { ledger: entryA.ledger, ...a },
        { ledger: entryB.ledger, ...b },
      ],
    };
  };

  lines.forEach((line, i) => {
    if (onProgress && i % 2000 === 0) onProgress(i, lines.length, "Pairing vouchers");
    if (line.used) return;
    line.used = true;
    const ownerName = ledgerNames.get(line.owner) ?? line.owner;
    const counterName = ledgerNames.get(line.counter) ?? line.counter;

    if (!statementKeys.has(line.counter)) {
      // The other ledger has no statement in this file, so nothing to check against.
      vouchers.push(toVoucher({ ledger: ownerName, side: line.side }, { ledger: counterName, side: opposite(line.side) }, line.magnitude, line));
      return;
    }

    const partnerKey = pairKey(line.counter, line.owner, line.date, line.type, line.number, line.magnitude, opposite(line.side));
    const partner = (index.get(partnerKey) ?? []).find((x) => !x.used);
    if (partner) {
      partner.used = true;
      vouchers.push(toVoucher({ ledger: ownerName, side: line.side }, { ledger: counterName, side: opposite(line.side) }, line.magnitude, line));
      return;
    }

    unmatched++;
    vouchers.push(toVoucher({ ledger: ownerName, side: line.side }, { ledger: UNMATCHED_LEDGER, side: opposite(line.side) }, line.magnitude, line));
  });

  // 2b. Standard voucher XML. Each voucher already lists both sides (stock
  // lines carry their sales/purchase ledger in ACCOUNTINGALLOCATIONS), so these
  // need no pairing. Stock lines also give the item masters.
  const itemMap = new Map<string, ItemRecord>();
  let cancelled = 0;
  for (const sv of standard) {
    if (!sv.active) { cancelled++; continue; }
    const entries: VoucherEntry[] = [];
    for (const l of sv.lines) {
      if (l.amount === 0 || !cleanName(l.ledger)) continue;
      const key = remember(l.ledger);
      entries.push({
        ledger: ledgerNames.get(key) ?? cleanName(l.ledger),
        ...debitCredit(l.amount < 0 ? "Dr" : "Cr", Math.abs(l.amount)),
      });
    }
    const total = Math.round(entries.reduce((sum, e) => sum + e.debit, 0) * 100) / 100;
    const vtype = mapTallyVoucherType(sv.vch_type);

    // Tax and round-off ledgers, by name (CGST / SGST / UTGST / IGST / ROUND OFF).
    const tax = { cgst: 0, sgst: 0, igst: 0, round: 0 };
    for (const l of sv.lines) {
      const kind = taxKindOf(l.ledger);
      if (kind) tax[kind] += Math.abs(l.amount);
    }
    const stockLines = sv.items.filter((it) => cleanName(it.name));
    const taxable = stockLines.reduce((sum, it) => sum + Math.abs(it.amount), 0);
    const taxTotal = tax.cgst + tax.sgst + tax.igst;
    let header: VoucherRecord["header"];
    if (ITEM_VOUCHER_TYPES.has(vtype)) {
      const subtotal = round2(stockLines.length > 0 ? taxable : total - taxTotal - tax.round);
      header = {
        subtotal,
        cgst: round2(tax.cgst),
        sgst: round2(tax.sgst),
        igst: round2(tax.igst),
        round_off: round2(total - subtotal - taxTotal),
      };
    }

    vouchers.push({
      vtype,
      date: sv.date,
      voucher_no: sv.number,
      party: sv.party ? (ledgerNames.get(remember(sv.party)) ?? cleanName(sv.party)) : undefined,
      party_gstin: sv.party_gstin || undefined,
      total,
      narration: sv.narration || undefined,
      entries,
      header,
      items: stockLines.map((it) => ({
        name: cleanName(it.name),
        qty: it.qty ?? 0,
        rate: it.rate ?? 0,
        taxable: Math.abs(it.amount),
        gst_rate: it.gst_rate ?? 0,
        hsn: it.hsn,
      })),
    });
    for (const it of sv.items) {
      const name = cleanName(it.name);
      if (!name) continue;
      const key = lc(name);
      let rec = itemMap.get(key);
      if (!rec) { rec = { name }; itemMap.set(key, rec); }
      if (!rec.unit && it.unit) rec.unit = it.unit;
      if (!rec.hsn && it.hsn) rec.hsn = it.hsn;
      if (rec.gst_rate === undefined && it.gst_rate !== undefined) rec.gst_rate = it.gst_rate;
      if (it.rate !== undefined) {
        if (vtype === "sales") rec.sale_price = it.rate;
        else if (vtype === "purchase") rec.rate = it.rate;
      }
    }
  }

  // Stock item masters: their unit, HSN, GST rate and opening stock are authoritative.
  for (const m of masterItems) {
    const name = cleanName(m.name);
    if (!name) continue;
    const key = lc(name);
    let rec = itemMap.get(key);
    if (!rec) { rec = { name }; itemMap.set(key, rec); }
    rec.source = "master";
    if (m.unit) rec.unit = m.unit;
    if (m.hsn) rec.hsn = m.hsn;
    if (m.gst_rate !== undefined) rec.gst_rate = m.gst_rate;
    if (m.opening_qty) rec.opening_qty = m.opening_qty;
    if (m.opening_rate) rec.opening_rate = m.opening_rate;
  }

  // 3. Movement per ledger across the vouchers.
  const netDebit = new Map<string, number>();
  for (const [key, raw] of openingRaw) netDebit.set(key, -raw);
  for (const v of vouchers) {
    for (const line of v.entries ?? []) {
      const key = line.ledger === UNMATCHED_LEDGER ? UNMATCHED_LEDGER : keyOf(line.ledger);
      netDebit.set(key, (netDebit.get(key) ?? 0) + line.debit - line.credit);
    }
  }

  // 4. Ledger masters.
  const ledgers: LedgerRecord[] = [];
  for (const [key, name] of ledgerNames) {
    const net = netDebit.get(key) ?? 0;
    const side: AccountSide = net >= 0 ? "Dr" : "Cr";
    const m = masterByKey.get(key);
    // Master group and opening are used when the master export has them; otherwise the
    // guess from the statement or voucher movement stands.
    const groupCode = (m && baseGroupCode(m.parent)) || guessGroupCode(name, side);
    const openingTally = m && m.opening !== 0 ? m.opening : (openingRaw.get(key) ?? 0);
    ledgers.push({
      name,
      source: m ? "master" : undefined,
      gstin: m?.gstin || undefined,
      group_code: groupCode,
      group: groupCode,
      type: defaultLedgerTypeForGroup(groupCode) as LedgerType,
      opening: -openingTally,
    });
  }
  if (unmatched > 0) {
    const net = netDebit.get(UNMATCHED_LEDGER) ?? 0;
    const groupCode = net >= 0 ? "CURRENT_ASSETS" : "CURRENT_LIABILITIES";
    ledgers.push({
      name: UNMATCHED_LEDGER,
      group_code: groupCode,
      group: groupCode,
      type: defaultLedgerTypeForGroup(groupCode) as LedgerType,
      opening: 0,
    });
  }

  return { ledgers, items: Array.from(itemMap.values()), vouchers, unknown: unmatched, cancelled };
}

/**
 * Write ledgers into the local cache. A ledger already present by name is skipped,
 * except a master ledger: its group, GSTIN and type are set from the master, and
 * its opening balance is set only where the stored one is zero.
 */
export async function postLedgers(
  companyId: string,
  rows: LedgerRecord[],
  onProgress?: ProgressCb,
  batchId?: string | null,
): Promise<PostResultEx> {
  const db = await getDbInstance();
  const existing: Array<{ id: string; name: string; is_deleted?: boolean; opening_balance_paise?: number }> = await db.cache_ledgers
    .where("company_id").equals(companyId).toArray();
  const byName = new Map<string, { id: string; opening_balance_paise?: number }>();
  for (const r of existing) if (!r.is_deleted) byName.set(lc(r.name), r);
  const result: PostResultEx = { created: 0, updated: 0, skipped: 0, failed: [] };
  const now = new Date().toISOString();
  const fresh: Record<string, unknown>[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (onProgress && i % 200 === 0) onProgress(i, rows.length, "Saving ledgers");
    const name = cleanName(row.name);
    if (!name) { result.failed.push({ name: "(blank)", reason: "Ledger name is empty" }); continue; }
    const have = byName.get(lc(name));
    const opening = row.opening ?? 0;
    if (have) {
      if (row.source !== "master") { result.skipped++; continue; }
      const changes: Record<string, unknown> = {
        group_code: row.group_code ?? row.group ?? null,
        type: row.type,
        updated_at: now,
      };
      if (row.gstin) changes.gstin = row.gstin;
      if (!have.opening_balance_paise && opening !== 0) {
        changes.opening_balance_paise = paise(opening);
        changes.opening_balance_is_debit = opening >= 0;
      }
      await db.cache_ledgers.update(have.id, changes);
      result.updated++;
      continue;
    }
    const id = newId();
    byName.set(lc(name), { id });
    fresh.push({
      id,
      company_id: companyId,
      name,
      type: row.type,
      group_code: row.group_code ?? row.group ?? null,
      subgroup_id: null,
      gstin: row.gstin || null,
      opening_balance_paise: paise(opening),
      opening_balance_is_debit: opening >= 0,
      is_deleted: false,
      is_synced: true,
      import_batch_id: batchId ?? null,
      created_at: now,
      updated_at: now,
    });
  }

  if (fresh.length > 0) await db.cache_ledgers.bulkPut(fresh);
  result.created = fresh.length;
  if (onProgress) onProgress(rows.length, rows.length, "Ledgers saved");
  if (fresh.length > 0 || result.updated > 0) emitDataChange(companyId, "ledger");
  return result;
}

/**
 * Write stock items into the local cache. An item already present by name is skipped,
 * except a master item: its unit, HSN and GST rate are set from the master, and its
 * opening stock is set only where the stored one is zero.
 * Rate fields come from vouchers: sale rate from sales lines, purchase rate from purchase lines.
 */
export async function postItems(
  companyId: string,
  rows: ItemRecord[],
  onProgress?: ProgressCb,
  batchId?: string | null,
): Promise<PostResultEx> {
  const db = await getDbInstance();
  const existing: Array<{ id: string; name: string; is_deleted?: boolean; opening_stock_qty?: number; opening_stock_rate_paise?: number }> =
    await db.cache_items.where("company_id").equals(companyId).toArray();
  const byName = new Map<string, { id: string; opening_stock_qty?: number; opening_stock_rate_paise?: number }>();
  for (const r of existing) if (!r.is_deleted) byName.set(lc(r.name), r);
  const result: PostResultEx = { created: 0, updated: 0, skipped: 0, failed: [] };
  const now = new Date().toISOString();
  const fresh: Record<string, unknown>[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (onProgress && i % 200 === 0) onProgress(i, rows.length, "Saving items");
    const name = cleanName(row.name);
    if (!name) { result.failed.push({ name: "(blank)", reason: "Item name is empty" }); continue; }
    const have = byName.get(lc(name));
    const openingQty = row.opening_qty ?? 0;
    const openingRatePaise = paise(row.opening_rate ?? 0);
    if (have) {
      if (row.source !== "master") { result.skipped++; continue; }
      const changes: Record<string, unknown> = { updated_at: now };
      if (row.unit) changes.unit = cleanName(row.unit);
      if (row.hsn) changes.hsn_code = cleanName(row.hsn);
      if (typeof row.gst_rate === "number") changes.gst_rate = row.gst_rate;
      if (!have.opening_stock_qty && openingQty) {
        changes.opening_stock_qty = openingQty;
        changes.opening_stock_rate_paise = openingRatePaise;
      }
      await db.cache_items.update(have.id, changes);
      result.updated++;
      continue;
    }
    const id = newId();
    byName.set(lc(name), { id });
    fresh.push({
      id,
      company_id: companyId,
      name,
      unit: cleanName(row.unit ?? "") || "NOS",
      hsn_code: row.hsn ? cleanName(row.hsn) : null,
      gst_rate: typeof row.gst_rate === "number" && Number.isFinite(row.gst_rate) ? row.gst_rate : 0,
      is_active: true,
      is_deleted: false,
      opening_stock_qty: openingQty,
      opening_stock_rate_paise: openingRatePaise,
      purchase_price_paise: paise(row.rate ?? 0),
      sale_price_paise: paise(row.sale_price ?? 0),
      reorder_level: 0,
      import_batch_id: batchId ?? null,
      created_at: now,
      updated_at: now,
    });
  }

  if (fresh.length > 0) await db.cache_items.bulkPut(fresh);
  result.created = fresh.length;
  if (onProgress) onProgress(rows.length, rows.length, "Items saved");
  if (fresh.length > 0 || result.updated > 0) emitDataChange(companyId, "item");
  return result;
}

const VOUCHER_BATCH = 300;

/** Rupees to paise, keeping the sign (used for the signed round-off). */
const signedPaise = (rupees: number | undefined) => Math.round((rupees ?? 0) * 100);

interface StoredVoucherMatch { id: string; total: number; hasItems: boolean; used: boolean; party: string | null }

/** Header fields of a voucher, from the import (or the plain total when there is no tax breakdown). */
function headerFieldsOf(v: VoucherRecord, debitPaise: number, partyId: string | null, stamp: string) {
  const h = v.header;
  if (!h) {
    return {
      party_ledger_id: partyId,
      is_interstate: false,
      subtotal_paise: debitPaise,
      cgst_paise: 0, sgst_paise: 0, igst_paise: 0, round_off_paise: 0,
      total_paise: debitPaise,
      narration: v.narration ?? null,
      updated_at: stamp,
    };
  }
  return {
    party_ledger_id: partyId,
    is_interstate: h.igst > 0,
    subtotal_paise: signedPaise(h.subtotal),
    cgst_paise: signedPaise(h.cgst),
    sgst_paise: signedPaise(h.sgst),
    igst_paise: signedPaise(h.igst),
    round_off_paise: signedPaise(h.round_off),
    total_paise: debitPaise,
    narration: v.narration ?? null,
    updated_at: stamp,
  };
}

/** Item rows of a voucher. GST is split on each line as the app does (half CGST + half SGST, or IGST). */
function itemRowsOf(voucherId: string, companyId: string, v: VoucherRecord, itemIds: Map<string, string>, interstate: boolean, stamp: string) {
  return (v.items ?? []).map((it, idx) => {
    const taxable = Math.abs(signedPaise(it.taxable));
    const rate = it.gst_rate || 0;
    const half = Math.round((taxable * rate) / 200);
    const full = Math.round((taxable * rate) / 100);
    return {
      id: newId(),
      voucher_id: voucherId,
      company_id: companyId,
      item_id: itemIds.get(lc(it.name)) ?? null,
      line_no: idx + 1,
      description: it.name,
      qty: it.qty || 0,
      rate_paise: Math.abs(signedPaise(it.rate)),
      discount_paise: 0,
      amount_paise: taxable,
      taxable_paise: taxable,
      gst_rate: rate,
      cgst_paise: interstate ? 0 : half,
      sgst_paise: interstate ? 0 : half,
      igst_paise: interstate ? full : 0,
      updated_at: stamp,
    };
  });
}

/**
 * Write vouchers and their entries into the local cache.
 *
 * A voucher is matched to a stored one by type, number and date. An exact total
 * match is preferred. A stored voucher with no item rows (one written from a
 * ledger-statement export) is upgraded in place when the incoming voucher has
 * stock lines: its party, tax split, item rows and entries are replaced, and its
 * id and import tag are kept. Any other match is skipped. Vouchers whose ledgers
 * are missing, or whose debits and credits differ, are reported as failed.
 */
export async function postVouchers(
  companyId: string,
  rows: VoucherRecord[],
  onProgress?: ProgressCb,
  batchId?: string | null,
): Promise<PostResultEx> {
  const db = await getDbInstance();
  const ledgerRows: Array<{ id: string; name: string; is_deleted?: boolean; gstin?: string | null }> = await db.cache_ledgers
    .where("company_id").equals(companyId).toArray();
  const ledgerId = new Map<string, string>();
  const ledgerWithoutGstin = new Set<string>();
  for (const l of ledgerRows) {
    if (l.is_deleted) continue;
    ledgerId.set(lc(l.name), l.id);
    if (!l.gstin) ledgerWithoutGstin.add(l.id);
  }
  // Party GSTIN printed on the vouchers. A party ledger with no GSTIN gets it, so its sales
  // and purchases are classified as registered (B2B) rather than unregistered.
  const gstinFill = new Map<string, string>();

  const itemRows: Array<{ id: string; name: string; is_deleted?: boolean }> = await db.cache_items
    .where("company_id").equals(companyId).toArray();
  const itemIds = new Map<string, string>();
  for (const it of itemRows) if (!it.is_deleted) itemIds.set(lc(it.name), it.id);

  // Stored vouchers by type|number|date. Numbers repeat in Tally exports, so
  // several can share a key; each incoming voucher takes one candidate.
  const existingVouchers: any[] = await db.cache_vouchers.where("company_id").equals(companyId).toArray();
  const itemsPerVoucher = new Map<string, number>();
  for (const it of await db.cache_voucher_items.where("company_id").equals(companyId).toArray()) {
    itemsPerVoucher.set(it.voucher_id, (itemsPerVoucher.get(it.voucher_id) ?? 0) + 1);
  }
  const stored = new Map<string, StoredVoucherMatch[]>();
  for (const v of existingVouchers) {
    if (v.is_deleted || !v.voucher_number) continue;
    const k = `${v.voucher_type}|${v.voucher_number}|${v.voucher_date}`;
    const list = stored.get(k) ?? [];
    list.push({ id: v.id, total: v.total_paise ?? 0, hasItems: (itemsPerVoucher.get(v.id) ?? 0) > 0, used: false, party: v.party_ledger_id ?? null });
    stored.set(k, list);
  }

  const result: PostResultEx = { created: 0, updated: 0, skipped: 0, failed: [] };
  const now = new Date().toISOString();
  let pending: { vouchers: Record<string, unknown>[]; entries: Record<string, unknown>[]; items: Record<string, unknown>[] } =
    { vouchers: [], entries: [], items: [] };

  const flush = async () => {
    if (pending.vouchers.length === 0) return;
    await db.transaction("rw", db.cache_vouchers, db.cache_voucher_items, db.cache_voucher_entries, async () => {
      await db.cache_vouchers.bulkPut(pending.vouchers);
      await db.cache_voucher_entries.bulkPut(pending.entries);
      if (pending.items.length > 0) await db.cache_voucher_items.bulkPut(pending.items);
    });
    result.created += pending.vouchers.length;
    pending = { vouchers: [], entries: [], items: [] };
  };

  for (let i = 0; i < rows.length; i++) {
    const v = rows[i];
    if (onProgress && i % 100 === 0) onProgress(i, rows.length, "Saving vouchers");
    const label = `${v.vtype} ${v.voucher_no || "(no no.)"} ${v.date}`;

    const lines = v.entries ?? [];
    if (lines.length < 2) { result.failed.push({ name: label, reason: "Voucher has fewer than two entries" }); continue; }
    const missing = lines.find((l) => !ledgerId.has(lc(l.ledger)));
    if (missing) { result.failed.push({ name: label, reason: `Ledger not found: ${missing.ledger}` }); continue; }
    const debitPaise = lines.reduce((s, l) => s + paise(l.debit), 0);
    const creditPaise = lines.reduce((s, l) => s + paise(l.credit), 0);
    if (debitPaise !== creditPaise) {
      result.failed.push({ name: label, reason: "Debits and credits differ" });
      continue;
    }
    const partyId = v.party ? (ledgerId.get(lc(v.party)) ?? null) : null;
    // A named party that does not resolve must not be matched to another party's voucher.
    if (v.party && !partyId) {
      result.failed.push({
        name: label,
        reason: `Party not found: ${v.party}. Check the party ledger before importing this voucher.`,
      });
      continue;
    }
    if (partyId && v.party_gstin && ledgerWithoutGstin.has(partyId) && !gstinFill.has(partyId)) {
      gstinFill.set(partyId, v.party_gstin);
    }
    const hasItems = (v.items ?? []).length > 0;

    const dupKey = `${v.vtype}|${v.voucher_no}|${v.date}`;
    const seenHere = v.voucher_no ? (stored.get(dupKey) ?? []) : [];
    if (v.voucher_no) {
      // Only vouchers of the same party are candidates. The same number, date and total
      // from another party is a different invoice.
      const cands = seenHere.filter((c) => !c.used && c.party === partyId);
      const pick = cands.find((c) => c.total === debitPaise)
        ?? (hasItems ? cands.find((c) => !c.hasItems) : undefined);
      if (pick) {
        pick.used = true;
        if (hasItems && !pick.hasItems) {
          const interstate = (v.header?.igst ?? 0) > 0;
          const entries = lines.map((l, idx) => ({
            id: newId(),
            voucher_id: pick.id,
            company_id: companyId,
            ledger_id: ledgerId.get(lc(l.ledger)),
            debit_paise: paise(l.debit),
            credit_paise: paise(l.credit),
            narration: null,
            line_no: idx + 1,
            updated_at: now,
          }));
          const items = itemRowsOf(pick.id, companyId, v, itemIds, interstate, now);
          await flush();
          await db.transaction("rw", db.cache_vouchers, db.cache_voucher_items, db.cache_voucher_entries, async () => {
            await db.cache_vouchers.update(pick.id, headerFieldsOf(v, debitPaise, partyId, now));
            await db.cache_voucher_entries.where("voucher_id").equals(pick.id).delete();
            await db.cache_voucher_items.where("voucher_id").equals(pick.id).delete();
            await db.cache_voucher_entries.bulkPut(entries);
            if (items.length > 0) await db.cache_voucher_items.bulkPut(items);
          });
          pick.hasItems = true;
          result.updated++;
        } else {
          result.skipped++;
        }
        continue;
      }
      // The same voucher (same total) already stored or earlier in this file: skip it.
      if (seenHere.some((c) => c.total === debitPaise && c.party === partyId)) {
        result.skipped++;
        continue;
      }
      // Same number, date and party but a different total: import it, but flag it for checking.
      // Different parties can share a number (numbers repeat across parties in some exports).
      if (seenHere.some((c) => c.party === partyId)) {
        result.failed.push({
          name: label,
          reason: "Imported, but a voucher with this type, number and date already exists with a different total. Check for a duplicate.",
        });
      }
    }

    const voucherId = newId();
    if (v.voucher_no) {
      const list = stored.get(dupKey) ?? [];
      list.push({ id: voucherId, total: debitPaise, hasItems, used: true, party: partyId });
      stored.set(dupKey, list);
    }
    const interstate = (v.header?.igst ?? 0) > 0;
    pending.vouchers.push({
      id: voucherId,
      company_id: companyId,
      voucher_type: v.vtype,
      voucher_number: v.voucher_no || "",
      voucher_date: v.date,
      reference_no: null,
      place_of_supply_code: null,
      itc_class: null,
      itc_eligible: true,
      supply_nature: "taxable",
      ...headerFieldsOf(v, debitPaise, partyId, now),
      import_batch_id: batchId ?? null,
      is_deleted: false,
      is_synced: true,
      created_at: now,
    });
    lines.forEach((l, idx) => {
      pending.entries.push({
        id: newId(),
        voucher_id: voucherId,
        company_id: companyId,
        ledger_id: ledgerId.get(lc(l.ledger)),
        debit_paise: paise(l.debit),
        credit_paise: paise(l.credit),
        narration: null,
        line_no: idx + 1,
        updated_at: now,
      });
    });
    pending.items.push(...itemRowsOf(voucherId, companyId, v, itemIds, interstate, now));

    if (pending.vouchers.length >= VOUCHER_BATCH) await flush();
  }
  await flush();
  for (const [ledgerKey, gstin] of gstinFill) {
    await db.cache_ledgers.update(ledgerKey, { gstin, updated_at: now });
  }
  if (gstinFill.size > 0) emitDataChange(companyId, "ledger");

  if (onProgress) onProgress(rows.length, rows.length, "Vouchers saved");
  if (result.created > 0 || result.updated > 0) emitDataChange(companyId, "voucher");
  return result;
}

export interface ImportBatchInfo {
  source?: string;
  label?: string;
  fileName?: string;
}

/** Record that an import has started. Returns the batch id to tag its rows with. */
export async function createImportBatch(companyId: string, info: ImportBatchInfo = {}): Promise<string> {
  const db = await getDbInstance();
  const id = newId();
  await db.cache_import_batches.put({
    id,
    company_id: companyId,
    created_at: new Date().toISOString(),
    kind: "tally_xml",
    source: info.source ?? "tally",
    label: info.label ?? null,
    file_name: info.fileName ?? null,
    status: "running",
    ledgers_created: 0,
    items_created: 0,
    vouchers_created: 0,
    summary: null,
  });
  return id;
}

/** Store the counts for a finished import. A batch left "running" did not finish. */
export async function finalizeImportBatch(
  id: string | null,
  summary: { ledgers?: number; items?: number; vouchers?: number },
): Promise<void> {
  if (!id) return;
  const db = await getDbInstance();
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  await db.cache_import_batches.update(id, {
    status: "done",
    ledgers_created: n(summary.ledgers),
    items_created: n(summary.items),
    vouchers_created: n(summary.vouchers),
    summary,
  });
}

export async function fetchLedgerMappings(_companyId: string): Promise<Map<string, LedgerMappingRow>> {
  return new Map();
}

export async function saveLedgerMappings(_companyId: string, _mappings: unknown): Promise<{ saved: number }> {
  return { saved: 0 };
}

export function applyMappingsToLedgers(ledgers: LedgerRecord[], _mappings: Map<string, LedgerMappingRow>) {
  return ledgers;
}

/** Import history for a company, newest first. */
export async function listImportBatches(companyId: string): Promise<ImportBatchRow[]> {
  const db = await getDbInstance();
  const rows: any[] = await db.cache_import_batches.where("company_id").equals(companyId).toArray();
  rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return rows.map((r) => {
    // An undone import no longer holds anything, so its counts show as zero.
    const undone = r.status === "undone";
    return {
      id: r.id,
      company_id: r.company_id,
      created_at: r.created_at,
      kind: r.kind,
      status: r.status,
      summary: r.summary,
      source: r.source,
      label: r.label ?? undefined,
      file_name: r.file_name ?? undefined,
      ledgers_created: undone ? 0 : r.ledgers_created,
      items_created: undone ? 0 : r.items_created,
      vouchers_created: undone ? 0 : r.vouchers_created,
    };
  });
}

export interface UndoResult {
  vouchers: number;
  ledgers: number;
  items: number;
  /** Ledgers from this import kept because other records still use them. */
  ledgers_kept: number;
}

/**
 * Undo one import. Removes the vouchers (with their entries), and the ledgers
 * and items the import created, unless other records still use them. All or
 * nothing: if any voucher is in a locked period, nothing is removed.
 */
export async function deleteImportBatch(id: string): Promise<UndoResult> {
  const db = await getDbInstance();
  const batch = await db.cache_import_batches.get(id);
  if (!batch) throw new Error("This import is no longer in the history.");
  if (batch.status === "undone") throw new Error("This import has already been undone.");
  const companyId: string = batch.company_id;

  const vouchers: any[] = await db.cache_vouchers.where("import_batch_id").equals(id).toArray();
  const lockedDates: string[] = [];
  for (const v of vouchers) {
    if (await isDateInLockedPeriod(companyId, v.voucher_date)) lockedDates.push(String(v.voucher_date).slice(0, 10));
  }
  if (lockedDates.length > 0) {
    throw new Error(
      `${lockedDates.length} voucher(s) fall in a locked period (first: ${lockedDates[0]}). Unlock the period before undoing this import. Nothing was removed.`,
    );
  }

  const voucherIds = vouchers.map((v) => v.id as string);
  const voucherSet = new Set(voucherIds);

  // A ledger created by this import stays if an entry outside the import uses it.
  const ledgerRows: any[] = (await db.cache_ledgers.where("company_id").equals(companyId).toArray())
    .filter((l: any) => l.import_batch_id === id);
  const removableLedgers: string[] = [];
  let ledgersKept = 0;
  for (const l of ledgerRows) {
    const outside = await db.cache_voucher_entries.where("ledger_id").equals(l.id)
      .filter((e: any) => !voucherSet.has(e.voucher_id)).count();
    if (outside > 0) ledgersKept++; else removableLedgers.push(l.id);
  }

  // An item stays if a voucher line still refers to it.
  const itemRows: any[] = (await db.cache_items.where("company_id").equals(companyId).toArray())
    .filter((i: any) => i.import_batch_id === id);
  const removableItems: string[] = [];
  for (const it of itemRows) {
    const used = await db.cache_voucher_items
      .filter((x: any) => x.item_id === it.id && !voucherSet.has(x.voucher_id)).count();
    if (used === 0) removableItems.push(it.id);
  }

  await db.transaction(
    "rw",
    [db.cache_vouchers, db.cache_voucher_entries, db.cache_voucher_items, db.cache_ledgers, db.cache_items, db.cache_import_batches],
    async () => {
      for (let i = 0; i < voucherIds.length; i += VOUCHER_BATCH) {
        const slice = voucherIds.slice(i, i + VOUCHER_BATCH);
        await db.cache_voucher_entries.where("voucher_id").anyOf(slice).delete();
        await db.cache_voucher_items.where("voucher_id").anyOf(slice).delete();
      }
      await db.cache_vouchers.bulkDelete(voucherIds);
      await db.cache_ledgers.bulkDelete(removableLedgers);
      await db.cache_items.bulkDelete(removableItems);
      await db.cache_import_batches.update(id, { status: "undone", undone_at: new Date().toISOString() });
    },
  );

  if (voucherIds.length > 0) emitDataChange(companyId, "voucher");
  if (removableLedgers.length > 0) emitDataChange(companyId, "ledger");
  if (removableItems.length > 0) emitDataChange(companyId, "item");
  return { vouchers: voucherIds.length, ledgers: removableLedgers.length, items: removableItems.length, ledgers_kept: ledgersKept };
}

/**
 * Delete vouchers of one type within a date range (both ends optional).
 * All or nothing: if any matching voucher is in a locked period, nothing is
 * removed. Returns the number of vouchers deleted.
 */
export async function bulkDeleteVouchers(
  companyId: string,
  type: VoucherType,
  range?: { from?: string; to?: string },
): Promise<number> {
  const db = await getDbInstance();
  const from = range?.from ? range.from.slice(0, 10) : "";
  const to = range?.to ? range.to.slice(0, 10) : "";
  const vouchers: any[] = (await db.cache_vouchers.where("company_id").equals(companyId).toArray())
    .filter((v: any) => {
      if (v.voucher_type !== type) return false;
      const d = String(v.voucher_date ?? "").slice(0, 10);
      return (!from || d >= from) && (!to || d <= to);
    });
  const locked: string[] = [];
  for (const v of vouchers) {
    if (await isDateInLockedPeriod(companyId, v.voucher_date)) locked.push(String(v.voucher_date).slice(0, 10));
  }
  if (locked.length > 0) {
    throw new Error(
      `${locked.length} voucher(s) fall in a locked period (first: ${locked[0]}). Unlock the period before deleting. Nothing was deleted.`,
    );
  }
  const ids = vouchers.map((v) => v.id as string);
  if (ids.length === 0) return 0;
  await db.transaction("rw", [db.cache_vouchers, db.cache_voucher_entries], async () => {
    for (let i = 0; i < ids.length; i += VOUCHER_BATCH) {
      await db.cache_voucher_entries.where("voucher_id").anyOf(ids.slice(i, i + VOUCHER_BATCH)).delete();
    }
    await db.cache_vouchers.bulkDelete(ids);
  });
  emitDataChange(companyId, "voucher");
  return ids.length;
}

export function buildFuzzySuggestions(_ledgers: LedgerRecord[], _mappings: Map<string, LedgerMappingRow>, _threshold: number): FuzzySuggestion[] {
  return [];
}

export function applyFuzzySuggestions(ledgers: LedgerRecord[], _suggestions: FuzzySuggestion[]) {
  return ledgers;
}

export async function yieldToUI() { await new Promise((r) => setTimeout(r, 0)); }

/** Parse a whole XML string into statements (used by tests and small files). */
export function parseTallyStatementsText(xml: string): DspBlock[] {
  return parseDspText(xml);
}
