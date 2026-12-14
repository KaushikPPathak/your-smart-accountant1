/**
 * The selected company's books as fetched from the PC. Shows what was fetched;
 * it does not open reports.
 */
import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { phoneFySnapshot } from "@/lib/phone-pairing";
import { parseBooksSnapshot, yearSummaries, type BooksSnapshot } from "@/lib/phone-reports";

export function PcDataView({ companyId, companyName, version }: { companyId: string; companyName: string; version: number }) {
  const [books, setBooks] = useState<BooksSnapshot | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    phoneFySnapshot(companyId)
      .then((r) => {
        if (cancelled) return;
        setLoaded(true);
        if (!r.ok) return setProblem("The PC data saved on this phone could not be read.");
        if (!r.json) return (setBooks(null), setProblem(null));
        const parsed = parseBooksSnapshot(r.json);
        if (!parsed) return (setBooks(null), setProblem("The PC data saved on this phone is damaged. Sync again."));
        setProblem(null);
        setBooks(parsed);
      })
      .catch(() => {
        if (!cancelled) setProblem("The PC data saved on this phone could not be read.");
      });
    return () => {
      cancelled = true;
    };
  }, [companyId, version]);

  const years = useMemo(() => (books ? yearSummaries(books) : []), [books]);
  // A file for another company must never be shown under this company's name.
  const wrongCompany = !!books && !!books.company?.id && books.company.id !== companyId;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Company data from your PC</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {problem && <p className="text-destructive">{problem}</p>}
        {!problem && loaded && !books && (
          <p className="text-muted-foreground">
            No data for {companyName} yet. Open the Smart Accountant app on the PC with this company, then press Sync now.
          </p>
        )}
        {wrongCompany && (
          <p className="text-destructive">
            The saved data is for another company. Press Sync now to fetch {companyName}.
          </p>
        )}
        {books && !wrongCompany && (
          <>
            <p>
              <span className="font-medium">{companyName}</span> · {books.ledgers.length} ledgers · {books.items.length} items ·{" "}
              {books.vouchers.length} vouchers
            </p>
            <p className="text-xs text-muted-foreground">
              Fetched from the PC at {books.exported_at ? new Date(books.exported_at).toLocaleString("en-IN") : "unknown time"}
            </p>
            <div className="space-y-1">
              {years.map((y) => (
                <div key={y.label} className="flex justify-between rounded-md border p-2">
                  <span>FY {y.label} {y.closed ? "(closed)" : "(open)"}</span>
                  <span>{y.vouchers} vouchers</span>
                </div>
              ))}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
