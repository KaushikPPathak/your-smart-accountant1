/** What the PC has done with the vouchers this phone sent: posted, ready, or cannot be posted. */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { describeVoucherState, phoneVoucherStatus, type PhoneVoucherStatus } from "@/lib/phone-pairing";
import { listPhoneDrafts } from "@/lib/sync/phone-drafts";

const TEST_IDS_KEY = "ym_test_voucher_ids";

/** Remember a test voucher's id so its status can be shown later. */
export function rememberTestVoucher(id: string): void {
  try {
    const ids = JSON.parse(localStorage.getItem(TEST_IDS_KEY) ?? "[]") as string[];
    localStorage.setItem(TEST_IDS_KEY, JSON.stringify([...ids, id].slice(-20)));
  } catch {
    /* status for this test voucher will not be listed */
  }
}

function testIds(): string[] {
  try {
    return JSON.parse(localStorage.getItem(TEST_IDS_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}

export function VoucherStatusList({ companyId, version }: { companyId: string | null; version: number }) {
  const [rows, setRows] = useState<PhoneVoucherStatus[] | null>(null);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    if (!companyId) return;
    setBusy(true);
    try {
      const drafts = listPhoneDrafts(companyId);
      const ids = [...drafts.map((d) => d.id), ...testIds()];
      const names: Record<string, string> = {};
      for (const d of drafts) {
        const s = d.snap as Record<string, unknown>;
        names[d.id] = `${String(s.voucherType ?? d.kind)} · ${String(s.voucherDate ?? "")} · ${String(s.refNo ?? "")}`;
      }
      for (const id of testIds()) names[id] = "Test voucher";
      setLabels(names);
      if (ids.length === 0) return setRows([]);
      const r = await phoneVoucherStatus(ids);
      if (!r.ok) return (setRows(null), setProblem(r.error === "NOT_PAIRED" ? null : "The PC status could not be read."));
      setProblem(null);
      setRows(r.statuses);
    } catch {
      setProblem("The PC status could not be read.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, version]);

  if (!companyId) return null;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium">Status of vouchers sent from this phone</p>
        <Button variant="ghost" size="sm" onClick={load} disabled={busy}>
          Refresh
        </Button>
      </div>
      {problem && <p className="text-sm text-destructive">{problem}</p>}
      {rows?.length === 0 && <p className="text-sm text-muted-foreground">No vouchers sent from this phone yet.</p>}
      {rows?.map((r) => (
        <div key={r.draft_id} className="rounded-md border p-2 text-sm">
          <p>{labels[r.draft_id] ?? "Voucher"}</p>
          <p className="text-xs text-muted-foreground">{describeVoucherState(r.state, r.detail)}</p>
        </div>
      ))}
    </div>
  );
}
