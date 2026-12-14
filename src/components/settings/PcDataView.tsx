/**
 * Read-only view of the FY data the PC sent to this phone. Nothing here changes the phone's books.
 */
import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { phoneFySnapshot } from "@/lib/phone-pairing";

interface Row {
  [key: string]: unknown;
}

interface Loaded {
  companyName: string;
  exportedAt: string;
  fyFrom: string;
  fyTo: string;
  ledgers: number;
  items: number;
  vouchers: Row[];
}

function parseSnapshot(json: string): Loaded | null {
  try {
    const d = JSON.parse(json) as Record<string, unknown>;
    const company = d.company as { name?: string } | null;
    const fy = (d.fy ?? {}) as { from?: string; to?: string };
    const arr = (v: unknown) => (Array.isArray(v) ? (v as Row[]) : []);
    return {
      companyName: company?.name ?? "Company",
      exportedAt: typeof d.exported_at === "string" ? d.exported_at : "",
      fyFrom: fy.from ?? "",
      fyTo: fy.to ?? "",
      ledgers: arr(d.ledgers).length,
      items: arr(d.items).length,
      vouchers: arr(d.vouchers).sort((a, b) => String(b.voucher_date).localeCompare(String(a.voucher_date))),
    };
  } catch {
    return null;
  }
}

function rupees(paise: unknown): string {
  const n = typeof paise === "number" ? paise / 100 : 0;
  return n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function PcDataView({ version }: { version: number }) {
  const [data, setData] = useState<Loaded | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    phoneFySnapshot()
      .then((r) => {
        if (cancelled) return;
        if (!r.ok) return setProblem("The PC data saved on this phone could not be read.");
        if (!r.json) return setData(null);
        const parsed = parseSnapshot(r.json);
        setProblem(parsed ? null : "The PC data saved on this phone is damaged. Sync again.");
        setData(parsed);
      })
      .catch(() => setProblem("The PC data saved on this phone could not be read."));
    return () => {
      cancelled = true;
    };
  }, [version]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Data from your PC</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {problem && <p className="text-destructive">{problem}</p>}
        {!problem && !data && <p className="text-muted-foreground">No PC data yet. Press Sync now while the PC app is open.</p>}
        {data && (
          <>
            <p>
              <span className="font-medium">{data.companyName}</span> · FY {data.fyFrom} to {data.fyTo}
            </p>
            <p className="text-xs text-muted-foreground">
              {data.ledgers} ledgers · {data.items} items · {data.vouchers.length} vouchers · from PC at{" "}
              {data.exportedAt ? new Date(data.exportedAt).toLocaleString("en-IN") : "unknown time"}
            </p>
            <div className="max-h-96 space-y-1 overflow-y-auto">
              {data.vouchers.slice(0, 200).map((v) => (
                <div key={String(v.id)} className="flex justify-between gap-2 rounded-md border p-2">
                  <span>
                    {String(v.voucher_date)} · {String(v.voucher_type ?? "")} · {String(v.voucher_number ?? "")}
                  </span>
                  <span className="whitespace-nowrap">₹ {rupees(v.total_paise)}</span>
                </div>
              ))}
            </div>
            {data.vouchers.length > 200 && (
              <p className="text-xs text-muted-foreground">Showing the latest 200 of {data.vouchers.length}.</p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
