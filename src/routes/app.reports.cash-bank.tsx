import { openVoucherDetail } from "@/lib/voucher-return";
import { fmtIndianDate } from "@/lib/format-date";
import { sortEntriesByVoucherAsc } from "@/lib/voucher-sort";
import { narrationOf, hasAnyNarration } from "@/lib/voucher-text";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ReportToolbar, useFyRangeState } from "@/components/reports/ReportToolbar";
import { ReportViewer } from "@/components/reports/ReportViewer";
import { PrintLayoutToggle } from "@/components/reports/PrintLayoutToggle";
import { DateBoundPrintBook } from "@/components/reports/DateBoundPrintBook";
import { usePrintLayout } from "@/lib/print-layout";
import { ViewSwitcher, useReportView } from "@/components/reports/ViewSwitcher";
import { DataGrid, type DGColumn } from "@/components/data-grid/DataGrid";
import { EmptyState } from "@/components/EmptyState";
import { Wallet } from "lucide-react";
import { useCompany } from "@/lib/company-context";
import { formatINR } from "@/lib/money";
import { getLedger, useMastersVersion, getAllLedgers } from "@/lib/masters-cache";
import { downloadCsv } from "@/lib/csv";
import { downloadPdfTable, downloadXlsx, r } from "@/lib/exporters";
import { useReportPdfHeader } from "@/lib/report-pdf-header";
import { readLedgers, readLocalBookDataset } from "@/lib/offline/cache-read";
import { useReportUrlSync } from "@/lib/report-url-state";

type Search = { ledgerId?: string; from?: string; to?: string };

const CASH_PURCHASES_ID = "__cash_purchases__";

export const Route = createFileRoute("/app/reports/cash-bank")({
  head: () => ({ meta: [{ title: "Cash & Bank Book — Reports" }] }),
  validateSearch: (s: Record<string, unknown>): Search => ({
    ledgerId: typeof s.ledgerId === "string" ? s.ledgerId : undefined,
    from: typeof s.from === "string" ? s.from : undefined,
    to: typeof s.to === "string" ? s.to : undefined,
  }),
  component: CashBankBook,
});

interface EntryRow {
  id: string;
  debit_paise: number;
  credit_paise: number;
  narration: string | null;
  vouchers: {
    id: string;
    voucher_date: string;
    voucher_number: string;
    voucher_type: string;
    narration: string | null;
    reference_no: string | null;
  } | null;
  // sibling entries to determine "particulars" (the contra ledger)
}

interface SiblingRow {
  voucher_id: string;
  ledger_id: string;
  debit_paise: number;
  credit_paise: number;
}

const TYPE_LABEL: Record<string, string> = {
  sales: "Sales",
  purchase: "Purchase",
  receipt: "Receipt",
  payment: "Payment",
  journal: "Journal",
  contra: "Contra",
  credit_note: "Cr Note",
  debit_note: "Dr Note",
};

function CashBankBook() {
  const [phoneLimit, setPhoneLimit] = useState(100);
  const navigate = useNavigate();
  const { activeCompanyId, activeMembership } = useCompany();
  const pdfHeader = useReportPdfHeader();
  const { view, setView } = useReportView("cash-bank");
  const search = Route.useSearch();
  const { from, to, setFrom, setTo } = useFyRangeState(search.from, search.to);
  const mastersVersion = useMastersVersion();
  const [offlineLedgers, setOfflineLedgers] = useState<Array<{ id: string; name: string; type: string }>>([]);
  const masterCashBankLedgers = useMemo(
    () => getAllLedgers().filter((l) => l.type === "cash" || l.type === "bank"),
    [mastersVersion],
  );
  const offlineCashBankLedgers = useMemo(
    () => offlineLedgers.filter((l) => l.type === "cash" || l.type === "bank"),
    [offlineLedgers],
  );
  const cashBankLedgers = masterCashBankLedgers.length > 0 ? masterCashBankLedgers : offlineCashBankLedgers;
  const cashLedgers = useMemo(
    () => cashBankLedgers.filter((l) => l.type === "cash"),
    [cashBankLedgers],
  );
  const ledgerNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const l of offlineLedgers) map.set(l.id, l.name);
    for (const l of getAllLedgers()) map.set(l.id, l.name);
    return map;
  }, [mastersVersion, offlineLedgers]);
  const [ledgerId, setLedgerId] = useState<string>(search.ledgerId || "");
  useEffect(() => {
    if (masterCashBankLedgers.length > 0 || !activeCompanyId) return;
    let cancelled = false;
    void readLedgers(activeCompanyId).then((rows) => {
      if (cancelled) return;
      setOfflineLedgers((rows as any[])
        .filter((l) => l.is_active !== false)
        .map((l) => ({ id: String(l.id), name: String(l.name ?? ""), type: String(l.type ?? "") })));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [activeCompanyId, masterCashBankLedgers.length]);
  useEffect(() => {
    if (!ledgerId && cashBankLedgers[0]) setLedgerId(cashBankLedgers[0].id);
  }, [ledgerId, cashBankLedgers]);

  // Shared return-state mechanism: mirror the current selection into the
  // URL so that when the user drills into a voucher and comes back, the
  // report re-mounts and re-hydrates from search params.
  useReportUrlSync({
    to: "/app/reports/cash-bank",
    current: { ledgerId: search.ledgerId, from: search.from, to: search.to },
    next: { ledgerId, from, to },
    enabled: !!ledgerId,
  });

  const [entries, setEntries] = useState<EntryRow[]>([]);
  const [siblings, setSiblings] = useState<Map<string, SiblingRow[]>>(new Map());
  const [opening, setOpening] = useState(0);
  const [loading, setLoading] = useState(false);
  const [printLayout, setPrintLayout] = usePrintLayout("cash-bank");

  const isCashPurchasesView = ledgerId === CASH_PURCHASES_ID;
  const ledger = isCashPurchasesView ? undefined : getLedger(ledgerId);
  const selectedCashBankLedger = cashBankLedgers.find((l) => l.id === ledgerId);
  const selectedLedgerName = isCashPurchasesView
    ? "Cash Purchases"
    : ledger?.name ?? selectedCashBankLedger?.name ?? "";
  const selectedLedgerType = isCashPurchasesView
    ? "cash"
    : ledger?.type ?? selectedCashBankLedger?.type ?? "";

  // Cash Purchases is a report filter, not a separate ledger. Cash Purchase
  // vouchers are posted to actual Cash ledgers; this view filters those
  // purchase vouchers without changing the underlying accounting entries.
  const selectedLedgerIds = useMemo(
    () => isCashPurchasesView ? cashLedgers.map((l) => l.id) : [ledgerId],
    [isCashPurchasesView, cashLedgers, ledgerId],
  );

  // Load the selected ledger, or the virtual Cash Purchases filter.
  useEffect(() => {
    if (!ledgerId || !activeCompanyId) return;
    let cancelled = false;

    void (async () => {
      setLoading(true);
      try {
        const dataset = await readLocalBookDataset(activeCompanyId);
        const selectedIds = new Set(selectedLedgerIds);

        if (isCashPurchasesView) {
          // Cash Purchases is a filtered transaction view, not a real ledger.
          // Keep the actual Cash Book responsible for the running cash balance.
          if (cancelled) return;
          setOpening(0);

          const list = dataset.entries.filter((entry: any) => {
            const ledgerMatch = selectedIds.has(String(entry.ledger_id));
            const voucherDate = String(entry.vouchers?.voucher_date ?? "");
            const purchaseMatch = String(entry.vouchers?.voucher_type ?? "") === "purchase";
            return ledgerMatch && purchaseMatch && voucherDate >= from && voucherDate <= to;
          }) as EntryRow[];

          if (cancelled) return;
          setEntries(list);

          const ids = list.map((e) => e.vouchers?.id).filter(Boolean) as string[];
          if (ids.length === 0) {
            setSiblings(new Map());
          } else {
            const idSet = new Set(ids);
            const sibs = dataset.entries
              .filter(
                (e: any) =>
                  idSet.has(String(e.voucher_id)) &&
                  !selectedIds.has(String(e.ledger_id)),
              )
              .map((e: any) => ({
                voucher_id: String(e.voucher_id),
                ledger_id: String(e.ledger_id),
                debit_paise: Number(e.debit_paise ?? 0),
                credit_paise: Number(e.credit_paise ?? 0),
              })) as SiblingRow[];

            const map = new Map<string, SiblingRow[]>();
            for (const s of sibs) {
              const arr = map.get(s.voucher_id) ?? [];
              arr.push(s);
              map.set(s.voucher_id, arr);
            }
            if (cancelled) return;
            setSiblings(map);
          }
          return;
        }

        const baseRow = dataset.ledgers.find((l: any) => String(l.id) === ledgerId) as any;
        const base = baseRow
          ? {
              opening_balance_paise: Number(baseRow.opening_balance_paise ?? 0),
              opening_balance_is_debit: Boolean(baseRow.opening_balance_is_debit),
            }
          : null;
        const ob = base
          ? (base.opening_balance_is_debit ? 1 : -1) * base.opening_balance_paise
          : 0;

        const ledgerEntries = dataset.entries.filter(
          (entry: any) => String(entry.ledger_id) === ledgerId,
        );
        const prior = ledgerEntries.filter(
          (entry: any) => String(entry.vouchers?.voucher_date ?? "") < from,
        );
        const movement = prior.reduce(
          (s, e) => s + Number(e.debit_paise ?? 0) - Number(e.credit_paise ?? 0),
          0,
        );

        if (cancelled) return;
        setOpening(ob + movement);

        const list = ledgerEntries.filter((entry: any) => {
          const date = String(entry.vouchers?.voucher_date ?? "");
          return date >= from && date <= to;
        }) as EntryRow[];

        if (cancelled) return;
        setEntries(list);

        const ids = list.map((e) => e.vouchers?.id).filter(Boolean) as string[];
        if (ids.length === 0) {
          setSiblings(new Map());
        } else {
          const idSet = new Set(ids);
          const sibs = dataset.entries
            .filter(
              (e: any) =>
                idSet.has(String(e.voucher_id)) &&
                String(e.ledger_id) !== ledgerId,
            )
            .map((e: any) => ({
              voucher_id: String(e.voucher_id),
              ledger_id: String(e.ledger_id),
              debit_paise: Number(e.debit_paise ?? 0),
              credit_paise: Number(e.credit_paise ?? 0),
            })) as SiblingRow[];

          const map = new Map<string, SiblingRow[]>();
          for (const s of sibs) {
            const arr = map.get(s.voucher_id) ?? [];
            arr.push(s);
            map.set(s.voucher_id, arr);
          }
          if (cancelled) return;
          setSiblings(map);
        }
      } catch (err) {
        console.error("Cash & Bank Book failure:", err);
        if (!cancelled) {
          setEntries([]);
          setSiblings(new Map());
          setOpening(0);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ledgerId, activeCompanyId, from, to, isCashPurchasesView, selectedLedgerIds]);

  // Build rows in a single pass with running balance — integer (paise) math.
  const rows = useMemo(() => {
    type R = {
      key: string;
      voucherId: string;
      date: string;
      particulars: string;
      vchType: string;
      vchNo: string;
      narration: string;
      debit: number;
      credit: number;
      balance: number;
    };
    const out: R[] = [];
    const sorted = sortEntriesByVoucherAsc(entries);
    let bal = opening;
    for (const e of sorted) {
      const v = e.vouchers;
      if (!v) continue;
      const sibs = siblings.get(v.id) ?? [];
      // Particulars = the contra ledger(s)
      const partyNames = sibs
        .map((s) => getLedger(s.ledger_id)?.name ?? ledgerNameById.get(s.ledger_id))
        .filter(Boolean) as string[];
      const particulars = partyNames.length ? partyNames.join(", ") : "—";
      bal = bal + e.debit_paise - e.credit_paise;
      out.push({
        key: e.id,
        voucherId: v.id,
        date: v.voucher_date,
        particulars,
        vchType: TYPE_LABEL[v.voucher_type] ?? v.voucher_type,
        vchNo: v.voucher_number,
        narration: narrationOf(e, v),
        debit: e.debit_paise,
        credit: e.credit_paise,
        balance: bal,
      });
    }
    return out;
  }, [entries, siblings, opening, ledgerNameById]);

  const totals = useMemo(() => {
    let dr = 0;
    let cr = 0;
    for (const row of rows) {
      dr += row.debit;
      cr += row.credit;
    }
    return { dr, cr };
  }, [rows]);

  const closing = opening + totals.dr - totals.cr;

  const fmtBal = (paise: number) =>
    `${formatINR(Math.abs(paise), { symbol: false })} ${paise >= 0 ? "Dr" : "Cr"}`;

  // ---------- Exports ----------
  const csvRows = (): (string | number)[][] => {
    const head = ["Date", "Particulars", "Vch Type", "Vch No", "Narration", "Debit", "Credit", "Balance"];
    const body: (string | number)[][] = [
      ["Opening Balance", "", "", "", "", "", "", fmtBal(opening)],
      ...rows.map((row) => [
        fmtIndianDate(row.date),
        row.particulars,
        row.vchType,
        row.vchNo,
        row.narration,
        row.debit ? r(row.debit).toFixed(2) : "",
        row.credit ? r(row.credit).toFixed(2) : "",
        fmtBal(row.balance),
      ]),
      ["Total", "", "", "", "", r(totals.dr).toFixed(2), r(totals.cr).toFixed(2), ""],
      ["Closing Balance", "", "", "", "", "", "", fmtBal(closing)],
    ];
    return [head, ...body];
  };

  const fileBase = `cash-bank-${selectedLedgerName || "x"}-${from}_to_${to}`;
  const onExportCsv = () => downloadCsv(`${fileBase}.csv`, csvRows());
  const onExportXlsx = () => downloadXlsx(`${fileBase}.xlsx`, [{ name: "Cash & Bank", rows: csvRows() }]);
  const onExportPdf = () => {
    const showNarr = hasAnyNarration(rows);
    const head = showNarr
      ? ["Date", "Particulars", "Vch Type", "Vch No", "Narration", "Debit", "Credit", "Balance"]
      : ["Date", "Particulars", "Vch Type", "Vch No", "Debit", "Credit", "Balance"];
    const opening_row = showNarr
      ? ["", "Opening Balance", "", "", "", "", "", fmtBal(opening)]
      : ["", "Opening Balance", "", "", "", "", fmtBal(opening)];
    const bodyRows = rows.map((row) => {
      const base = [
        fmtIndianDate(row.date),
        row.particulars,
        row.vchType,
        row.vchNo,
      ];
      const tail = [
        row.debit ? r(row.debit).toFixed(2) : "",
        row.credit ? r(row.credit).toFixed(2) : "",
        fmtBal(row.balance),
      ];
      return showNarr ? [...base, row.narration, ...tail] : [...base, ...tail];
    });
    const foot = showNarr
      ? [
          ["Total", "", "", "", "", r(totals.dr).toFixed(2), r(totals.cr).toFixed(2), ""],
          ["Closing Balance", "", "", "", "", "", "", fmtBal(closing)],
        ]
      : [
          ["Total", "", "", "", r(totals.dr).toFixed(2), r(totals.cr).toFixed(2), ""],
          ["Closing Balance", "", "", "", "", "", fmtBal(closing)],
        ];

    const fyStart = activeMembership?.companies?.financial_year_start;
    const fyLabel = fyStart ? `Financial Year ${fyStart.split("-")[0]}-${(parseInt(fyStart.split("-")[0]) + 1).toString().slice(-2)}` : "";

    downloadPdfTable({
      title: accountHeading,
      subtitle: pdfHeader.dateRangeSubtitle(from, to),
      companyName: activeMembership?.companies?.name,
      companySubLine: pdfHeader.companySubLine,

      head: [head],
      body: [opening_row, ...bodyRows],
      foot,
      fileName: `${fileBase}.pdf`,
      orientation: "l",
      rightAlignCols: showNarr ? [5, 6, 7] : [4, 5, 6],
    });
  };

  const toolbar = (
    <Card>
      <CardContent className="p-3">
        <ReportToolbar
          from={from}
          to={to}
          onFrom={setFrom}
          onTo={setTo}
          onExportCsv={onExportCsv}
          onExportXlsx={onExportXlsx}
          onExportPdf={onExportPdf}
          onPrint={() => window.dispatchEvent(new CustomEvent("report:preview"))}
          extra={
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1">
                <Label className="text-xs">Cash / Bank Ledger</Label>
                <Select value={ledgerId} onValueChange={setLedgerId}>
                  <SelectTrigger className="h-11 sm:h-9 w-full sm:w-[260px]">
                    <SelectValue placeholder="Select ledger" />
                  </SelectTrigger>
                  <SelectContent>
                    {cashLedgers.length > 0 && (
                      <SelectItem value={CASH_PURCHASES_ID}>
                        Cash Purchases
                      </SelectItem>
                    )}
                    {cashBankLedgers.map((l) => (
                      <SelectItem key={l.id} value={l.id}>
                        {l.name} ({l.type === "cash" ? "Cash" : "Bank"})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">View</Label>
                <ViewSwitcher view={view} onChange={setView} />
              </div>
              <PrintLayoutToggle value={printLayout} onChange={setPrintLayout} pagedLabel="Date-wise pages" />
            </div>
          }
        />
      </CardContent>
    </Card>
  );

  if (cashBankLedgers.length === 0) {
    return (
      <ReportViewer title="Cash & Bank Book" toolbar={toolbar} fromDate={from} toDate={to}>
        <Card>
          <CardContent className="p-6">
            <EmptyState
              icon={Wallet}
              title="No Cash or Bank ledger"
              description="Create a Cash or Bank ledger to view this book."
            />
          </CardContent>
        </Card>
      </ReportViewer>
    );
  }

  const accountHeading = isCashPurchasesView
    ? "Cash Purchases"
    : selectedLedgerName
      ? selectedLedgerType === "cash"
        ? `Cash Book${selectedLedgerName ? `: ${selectedLedgerName}` : ""}`
        : `Bank Book: ${selectedLedgerName}`
      : "Cash & Bank Book";

  return (
    <ReportViewer
      title="Cash & Bank Book"
      accountHeading={accountHeading}
      fromDate={from}
      toDate={to}
      toolbar={toolbar}
      orientation="landscape"
      onExportPdf={onExportPdf}
      exportFileBase={fileBase}
    >
      {loading ? (
        <Card><CardContent className="p-6 text-sm text-muted-foreground">Loading…</CardContent></Card>
      ) : !selectedLedgerName ? (
        <Card><CardContent className="p-6 text-sm text-muted-foreground">Select a Cash or Bank ledger.</CardContent></Card>
      ) : printLayout === "paged" ? (
        <>
          <div data-print-hide>{renderBook()}</div>
          <DateBoundPrintBook rows={rows} opening={opening} withBalance />
        </>
      ) : renderBook()}
    </ReportViewer>
  );

  function renderBook() {
    return view === "grid" ? (
        <Card className="overflow-hidden">
          <CardContent className="p-3">
            <DataGrid<typeof rows[number]>
              reportId={`cash-bank:${ledgerId}`}
              rows={rows}
              columns={[
                { id: "date", header: "Date", type: "date", width: 110, accessor: (x) => x.date, cell: (x) => fmtIndianDate(x.date) },
                { id: "particulars", header: "Particulars", type: "text", width: 240, accessor: (x) => x.particulars, groupable: true },
                { id: "vchType", header: "Vch Type", type: "enum", width: 110, accessor: (x) => x.vchType, groupable: true },
                { id: "vchNo", header: "Vch No", type: "text", width: 110, accessor: (x) => x.vchNo },
                { id: "narration", header: "Narration", type: "text", width: 260, accessor: (x) => x.narration },
                { id: "debit", header: "Debit", type: "number", width: 130, align: "right", accessor: (x) => x.debit / 100, cell: (x) => x.debit ? formatINR(x.debit, { symbol: false }) : "", aggregator: "sum", formatAggregate: (v) => formatINR(Math.round(v * 100), { symbol: false }) },
                { id: "credit", header: "Credit", type: "number", width: 130, align: "right", accessor: (x) => x.credit / 100, cell: (x) => x.credit ? formatINR(x.credit, { symbol: false }) : "", aggregator: "sum", formatAggregate: (v) => formatINR(Math.round(v * 100), { symbol: false }) },
                { id: "balance", header: "Balance", type: "number", width: 140, align: "right", accessor: (x) => x.balance / 100, cell: (x) => fmtBal(x.balance) },
              ] satisfies DGColumn<typeof rows[number]>[]}
              onRowClick={(r2) => openVoucherDetail(navigate, r2.voucherId)}
              globalSearch={(r2) => `${r2.particulars} ${r2.vchType} ${r2.vchNo} ${r2.narration}`}
              footerLabel={`Opening ${fmtBal(opening)} • Closing ${fmtBal(closing)}`}
              height={520}
            />
          </CardContent>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <CardContent className="p-0">
            {/* Phone: one card per entry. The desktop table is shown from 640px up. */}
            <div className="space-y-2 p-3 sm:hidden">
              <div className="flex items-center justify-between rounded-md bg-muted/50 p-3 text-sm font-semibold">
                <span>Opening balance</span>
                <span className="font-mono tabular-nums">{fmtBal(opening)}</span>
              </div>
              {rows.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">No entries in this period.</p>
              ) : (
                rows.slice(0, phoneLimit).map((row) => (
                  <button
                    type="button"
                    key={row.key}
                    onClick={() => openVoucherDetail(navigate, row.voucherId)}
                    className="w-full rounded-lg border bg-card p-3 text-left shadow-sm active:bg-muted/50"
                  >
                    <div className="flex items-start justify-between gap-2 text-xs text-muted-foreground">
                      <span>{fmtIndianDate(row.date)}</span>
                      <span className="text-right">{row.vchType} {row.vchNo}</span>
                    </div>
                    <div className="mt-1 break-words text-sm font-medium">{row.particulars}</div>
                    {row.narration && <div className="break-words text-xs text-muted-foreground">{row.narration}</div>}
                    <div className="mt-2 grid grid-cols-3 gap-2 font-mono text-sm tabular-nums">
                      <div>
                        <div className="font-sans text-[11px] uppercase tracking-wide text-muted-foreground">Debit</div>
                        {row.debit ? formatINR(row.debit, { symbol: false }) : "—"}
                      </div>
                      <div>
                        <div className="font-sans text-[11px] uppercase tracking-wide text-muted-foreground">Credit</div>
                        {row.credit ? formatINR(row.credit, { symbol: false }) : "—"}
                      </div>
                      <div className="text-right">
                        <div className="font-sans text-[11px] uppercase tracking-wide text-muted-foreground">Balance</div>
                        {fmtBal(row.balance)}
                      </div>
                    </div>
                  </button>
                ))
              )}
              {rows.length > phoneLimit && (
                <button
                  type="button"
                  onClick={() => setPhoneLimit((n) => n + 100)}
                  className="h-11 w-full rounded-md border text-sm font-medium"
                >
                  Show more ({rows.length - phoneLimit} left)
                </button>
              )}
              <div className="rounded-lg bg-muted/50 p-3 text-sm font-semibold">
                <div className="flex justify-between font-mono tabular-nums">
                  <span className="font-sans">Total Dr / Cr</span>
                  <span>{formatINR(totals.dr, { symbol: false })} / {formatINR(totals.cr, { symbol: false })}</span>
                </div>
                <div className="mt-2 flex justify-between">
                  <span>Closing balance</span>
                  <span className="font-mono tabular-nums">{fmtBal(closing)}</span>
                </div>
              </div>
            </div>
            <div className="hidden overflow-x-auto sm:block">
            <table className="w-full text-sm">
              <thead className="bg-muted/60">
                <tr>
                  <th className="border-b border-border p-2 text-left">Date</th>
                  <th className="border-b border-border p-2 text-left">Particulars</th>
                  <th className="border-b border-border p-2 text-left">Vch Type</th>
                  <th className="border-b border-border p-2 text-left">Vch No</th>
                  <th className="border-b border-border p-2 text-left">Narration</th>
                  <th className="border-b border-border p-2 num">Debit</th>
                  <th className="border-b border-border p-2 num">Credit</th>
                  <th className="border-b border-border p-2 num">Balance</th>
                </tr>
              </thead>
              <tbody>
                <tr className="row-bold bg-muted/30">
                  <td className="border-b border-border p-2" colSpan={7}>
                    <span className="font-semibold">Opening Balance</span>
                  </td>
                  <td className="border-b border-border p-2 num font-semibold">{fmtBal(opening)}</td>
                </tr>
                {rows.length === 0 ? (
                  <tr>
                    <td className="p-6 text-center text-muted-foreground" colSpan={8}>
                      No entries in this period.
                    </td>
                  </tr>
                ) : (
                  rows.map((row) => (
                    <tr
                      key={row.key}
                      className="cursor-pointer hover:bg-muted/40"
                      onClick={() => openVoucherDetail(navigate, row.voucherId)}
                    >
                      <td className="border-b border-border/60 p-2 whitespace-nowrap">{fmtIndianDate(row.date)}</td>
                      <td className="border-b border-border/60 p-2">{row.particulars}</td>
                      <td className="border-b border-border/60 p-2 whitespace-nowrap">{row.vchType}</td>
                      <td className="border-b border-border/60 p-2 whitespace-nowrap">{row.vchNo}</td>
                      <td className="border-b border-border/60 p-2 narration-cell text-muted-foreground">{row.narration}</td>
                      <td className="border-b border-border/60 p-2 num">{row.debit ? formatINR(row.debit, { symbol: false }) : ""}</td>
                      <td className="border-b border-border/60 p-2 num">{row.credit ? formatINR(row.credit, { symbol: false }) : ""}</td>
                      <td className="border-b border-border/60 p-2 num">{fmtBal(row.balance)}</td>
                    </tr>
                  ))
                )}
              </tbody>
              <tfoot>
                <tr className="row-bold bg-muted/50">
                  <td className="p-2 font-semibold" colSpan={5}>Total</td>
                  <td className="p-2 num font-semibold">{formatINR(totals.dr, { symbol: false })}</td>
                  <td className="p-2 num font-semibold">{formatINR(totals.cr, { symbol: false })}</td>
                  <td className="p-2"></td>
                </tr>
                <tr className="row-bold bg-muted/30">
                  <td className="p-2 font-semibold" colSpan={7}>Closing Balance</td>
                  <td className="p-2 num font-semibold">{fmtBal(closing)}</td>
                </tr>
              </tfoot>
            </table>
            </div>
          </CardContent>
        </Card>
      );
  }
}
