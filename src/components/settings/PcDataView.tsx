/**
 * Books the PC sent to this phone. The closed year is view and share only.
 * The open year is shown for reference; new vouchers are entered on the phone
 * and posted on the PC.
 */
import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { shareTextAndroid } from "@/lib/native-bridge";
import { phoneFySnapshot } from "@/lib/phone-pairing";
import {
  parseBooksSnapshot,
  receiptPaymentRows,
  registerRows,
  rupees,
  toCsv,
  trialBalance,
  type BooksSnapshot,
} from "@/lib/phone-reports";

type Tab = "sales" | "purchase" | "receipts" | "trial";
const TABS: { id: Tab; label: string }[] = [
  { id: "sales", label: "Sales register" },
  { id: "purchase", label: "Purchase register" },
  { id: "receipts", label: "Receipts & payments" },
  { id: "trial", label: "Trial balance" },
];

export function PcDataView({ version }: { version: number }) {
  const [books, setBooks] = useState<BooksSnapshot | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [yearIndex, setYearIndex] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>("sales");
  const [shareNote, setShareNote] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    phoneFySnapshot()
      .then((r) => {
        if (cancelled) return;
        if (!r.ok) return setProblem("The PC data saved on this phone could not be read.");
        if (!r.json) return setBooks(null);
        const parsed = parseBooksSnapshot(r.json);
        setProblem(parsed ? null : "The PC data saved on this phone is damaged. Sync again.");
        setBooks(parsed);
      })
      .catch(() => setProblem("The PC data saved on this phone could not be read."));
    return () => {
      cancelled = true;
    };
  }, [version]);

  // Show the open year by default; otherwise the latest year.
  const years = books?.years ?? [];
  const current = yearIndex ?? (years.findIndex((y) => !y.closed) >= 0 ? years.findIndex((y) => !y.closed) : years.length - 1);
  const fy = years[current];

  const data = useMemo(() => {
    if (!books || !fy) return null;
    return {
      sales: registerRows(books, fy, "sales"),
      purchase: registerRows(books, fy, "purchase"),
      receipts: receiptPaymentRows(books, fy),
      trial: trialBalance(books, fy),
    };
  }, [books, fy]);

  async function share() {
    if (!books || !fy || !data) return;
    const company = books.company?.name ?? "Company";
    let csv = "";
    let name = "";
    if (tab === "sales" || tab === "purchase") {
      csv = toCsv(
        ["Date", "Number", "Party", "Taxable", "Tax", "Total", "Supplier invoice"],
        data[tab].map((r) => [r.date, r.number, r.party, r.taxable, r.tax, r.total, r.vendorInvoice]),
      );
      name = tab;
    } else if (tab === "receipts") {
      csv = toCsv(["Date", "Number", "Type", "Party", "Total"], data.receipts.map((r) => [r.date, r.number, r.kind, r.party, r.total]));
      name = "receipts-payments";
    } else {
      csv = toCsv(
        ["Ledger", "Opening", "Debit", "Credit", "Closing"],
        data.trial.map((r) => [r.ledger, r.opening, r.debit, r.credit, r.closing]),
      );
      name = "trial-balance";
    }
    const text = `${company} · FY ${fy.label} · ${name}\n${csv}`;
    const ok = await shareTextAndroid(text).catch(() => false);
    setShareNote(ok ? null : "Sharing was cancelled or is not available.");
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Books from your PC</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {problem && <p className="text-destructive">{problem}</p>}
        {!problem && !books && <p className="text-muted-foreground">No PC data yet. Press Sync now while the PC app is open.</p>}
        {books && fy && data && (
          <>
            <div className="flex flex-wrap gap-2">
              {years.map((y, i) => (
                <Button key={y.label} size="sm" variant={i === current ? "default" : "outline"} onClick={() => setYearIndex(i)}>
                  FY {y.label}{y.closed ? " (closed)" : ""}
                </Button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              {books.company?.name ?? "Company"} · {fy.from} to {fy.to} · from PC at{" "}
              {books.exported_at ? new Date(books.exported_at).toLocaleString("en-IN") : "unknown time"}
            </p>
            <p className="rounded-md bg-muted px-2 py-1 text-xs">
              {fy.closed
                ? "Closed year: view and share only. Nothing here can be changed."
                : "Open year: view here. Enter new vouchers on the phone; the PC posts them after review."}
            </p>
            <div className="flex flex-wrap gap-2">
              {TABS.map((t) => (
                <Button key={t.id} size="sm" variant={tab === t.id ? "default" : "ghost"} onClick={() => setTab(t.id)}>
                  {t.label}
                </Button>
              ))}
            </div>

            {(tab === "sales" || tab === "purchase") && (
              <div className="max-h-96 space-y-1 overflow-y-auto">
                {data[tab].length === 0 && <p className="text-muted-foreground">No {tab} vouchers in this year.</p>}
                {data[tab].map((r, i) => (
                  <div key={`${r.number}-${i}`} className="rounded-md border p-2">
                    <div className="flex justify-between gap-2">
                      <span>{r.date} · {r.number}</span>
                      <span>₹ {rupees(r.total)}</span>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {r.party} · taxable ₹ {rupees(r.taxable)} · tax ₹ {rupees(r.tax)}
                      {r.vendorInvoice ? ` · invoice ${r.vendorInvoice}` : ""}
                    </p>
                  </div>
                ))}
              </div>
            )}

            {tab === "receipts" && (
              <div className="max-h-96 space-y-1 overflow-y-auto">
                {data.receipts.length === 0 && <p className="text-muted-foreground">No receipts or payments in this year.</p>}
                {data.receipts.map((r, i) => (
                  <div key={`${r.number}-${i}`} className="flex justify-between gap-2 rounded-md border p-2">
                    <span>{r.date} · {r.kind} · {r.number} · {r.party}</span>
                    <span>₹ {rupees(r.total)}</span>
                  </div>
                ))}
              </div>
            )}

            {tab === "trial" && (
              <div className="max-h-96 overflow-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      <th className="py-1">Ledger</th>
                      <th className="text-right">Opening</th>
                      <th className="text-right">Debit</th>
                      <th className="text-right">Credit</th>
                      <th className="text-right">Closing</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.trial.map((r, i) => (
                      <tr key={i} className="border-t">
                        <td className="py-1">{r.ledger}</td>
                        <td className="text-right">{rupees(Math.abs(r.opening))} {r.opening < 0 ? "Cr" : "Dr"}</td>
                        <td className="text-right">{rupees(r.debit)}</td>
                        <td className="text-right">{rupees(r.credit)}</td>
                        <td className="text-right">{rupees(Math.abs(r.closing))} {r.closing < 0 ? "Cr" : "Dr"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="flex items-center gap-2">
              <Button size="sm" onClick={share}>Share this report</Button>
              {shareNote && <span className="text-xs text-muted-foreground">{shareNote}</span>}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
