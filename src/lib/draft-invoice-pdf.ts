/**
 * The invoice for a bill prepared on the phone, before the PC posts it.
 * Drawn from the draft itself, so it works offline. The number is shown as DRAFT.
 */
import type { ItemVoucherSnap } from "@/lib/offline/voucher-executors";
import { readCompanies, readCompanySettings, readItems, readLedgers } from "@/lib/offline/cache-read";
import { renderInvoiceDocument, type InvoiceBundle } from "@/lib/invoice-pdf";
import { sharePdf } from "@/lib/share-pdf";

type Row = Record<string, any>;

const DEFAULT_SETTINGS = {
  invoice_footer_note: null,
  invoice_terms: null,
  show_bank_details: true,
  show_signatory: true,
};

/** The invoice bundle for a phone draft, built from the draft and the phone's cached masters. */
export async function draftInvoiceBundle(snap: ItemVoucherSnap): Promise<InvoiceBundle> {
  const [ledgers, items, companies, settings] = await Promise.all([
    readLedgers(snap.companyId) as Promise<Row[]>,
    readItems(snap.companyId) as Promise<Row[]>,
    readCompanies() as Promise<Row[]>,
    readCompanySettings(snap.companyId) as Promise<Row | null>,
  ]);
  const party = ledgers.find((l) => String(l.id) === String(snap.partyId)) ?? null;
  const t = snap.totals;
  const v = {
    voucher_number: snap.voucherNumber || "DRAFT",
    voucher_date: snap.voucherDate,
    voucher_type: snap.voucherType,
    reference_no: snap.refNo || null,
    narration: snap.narration || null,
    is_interstate: snap.interstate,
    subtotal_paise: t.subtotal_paise,
    cgst_paise: t.cgst_paise,
    sgst_paise: t.sgst_paise,
    igst_paise: t.igst_paise,
    round_off_paise: t.round_off_paise ?? 0,
    total_paise: t.total_paise,
    place_of_supply_code: snap.placeOfSupply || null,
    vendor_invoice_no: null,
    vendor_invoice_date: null,
    party_ledger_id: snap.partyId || null,
    ledgers: party
      ? { name: party.name, gstin: party.gstin ?? null, pan: party.pan ?? null, address: party.address ?? null, state: party.state ?? null, state_code: party.state_code ?? null, phone: party.phone ?? null }
      : null,
  };
  const rows = snap.lines.map((ln, i) => {
    const master = items.find((m) => String(m.id) === String(ln.l.item_id));
    return {
      line_no: i + 1,
      description: ln.l.description,
      qty: Number(ln.l.qty),
      // The form keeps rates in rupees as text.
      rate_paise: Math.round(Number(ln.l.rate) * 100),
      discount_paise: ln.c.discount_paise,
      taxable_paise: ln.c.taxable_paise,
      gst_rate: ln.c.gst_rate,
      cgst_paise: ln.c.cgst_paise,
      sgst_paise: ln.c.sgst_paise,
      igst_paise: ln.c.igst_paise,
      amount_paise: ln.c.total_paise ?? ln.c.amount_paise,
      items: master ? { name: master.name, hsn_code: master.hsn_code ?? null, unit: master.unit ?? null } : null,
    };
  });
  const company = (companies.find((c) => String(c.id) === String(snap.companyId)) ?? {}) as Row;
  return {
    v: v as unknown as InvoiceBundle["v"],
    items: rows as unknown as InvoiceBundle["items"],
    company: company as unknown as InvoiceBundle["company"],
    settings: ((settings as Row | null) ?? DEFAULT_SETTINGS) as unknown as InvoiceBundle["settings"],
  };
}

/** Draw the draft's invoice and open the share sheet. */
export async function shareDraftBill(snap: ItemVoucherSnap): Promise<{ ok: boolean; error?: string }> {
  const bundle = await draftInvoiceBundle(snap);
  const r = await renderInvoiceDocument(bundle, snap.companyId);
  const companyName = String((bundle.company as unknown as Row).name ?? "Company");
  return sharePdf({
    company: companyName,
    fileName: r.fileName,
    bytes: r.doc.output("arraybuffer"),
    title: `Bill ${r.voucherNumber} · ${r.partyName ?? ""}`.trim(),
  });
}
