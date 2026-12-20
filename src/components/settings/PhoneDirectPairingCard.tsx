// Android only: pair this phone directly with the PC (steps in PhoneDirectPairFlow),
// then sync books and vouchers with the PC. Sits beside the existing phone pairing card.

import { useState } from "react";
import { Smartphone } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { isAndroidRuntime } from "@/lib/native-bridge";
import { PcDataView } from "@/components/settings/PcDataView";
import { PhoneDirectPairFlow } from "@/components/settings/PhoneDirectPairFlow";
import { useCompany } from "@/lib/company-context";
import { pullBooks } from "@/lib/sync/pull-books";
import { VoucherStatusList, rememberTestVoucher } from "@/components/settings/VoucherStatusList";
import { describeSyncProblem, phoneQueueVoucher, phoneSyncNow } from "@/lib/phone-pairing";

export function PhoneDirectPairingCard() {
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [pcDataVersion, setPcDataVersion] = useState(0);
  const { activeCompanyId, activeMembership } = useCompany();
  const activeCompanyName = activeMembership?.companies?.name ?? null;

  async function addTestVoucher() {
    setSyncBusy(true);
    try {
      const id = `test-${Date.now()}`;
      const r = await phoneQueueVoucher(id, {
        draft_id: id,
        voucherType: "sales",
        voucherDate: new Date().toISOString().slice(0, 10),
        refNo: "TEST-1",
        total: 1180,
      });
      rememberTestVoucher(id);
      setSyncNote(
        r.ok
          ? `Test voucher queued (waiting to sync: ${r.pending}). It has no voucher form, so the PC can show it but cannot post it.`
          : describeSyncProblem(r.error),
      );
    } catch {
      setSyncNote("Could not queue the voucher.");
    } finally {
      setSyncBusy(false);
    }
  }

  async function syncNow() {
    setSyncBusy(true);
    setSyncNote("Syncing…");
    try {
      const r = await phoneSyncNow();
      const sent = r.ok
        ? `Sent ${r.sent}, still waiting ${r.pending}${r.stopped ? ` (stopped: ${r.stopped})` : ""}.`
        : describeSyncProblem(r.error);
      const pull = activeCompanyId
        ? await pullBooks(activeCompanyId)
        : { ok: false, changed: false, error: "NO_COMPANY" as string | null };
      let got: string;
      if (!pull.ok) got = describeSyncProblem(pull.error);
      else if (pull.keptCloud) got = " This phone already has cloud data for this company, so the PC copy was kept separately.";
      else got = pull.changed ? " PC data updated on this phone." : " PC data is already up to date.";
      setSyncNote(`${sent} ${got}`);
      if (pull.ok && pull.changed) setPcDataVersion((v) => v + 1);
    } catch {
      setSyncNote("Sync could not run.");
    } finally {
      setSyncBusy(false);
    }
  }

  if (!isAndroidRuntime()) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Smartphone className="h-4 w-4" /> Pair with your PC directly
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <PhoneDirectPairFlow />

        <div className="space-y-2 border-t pt-3">
          <p className="text-sm font-medium">Sync with your PC</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={addTestVoucher} disabled={syncBusy}>Add test voucher</Button>
            <Button onClick={syncNow} disabled={syncBusy}>Sync now</Button>
          </div>
          {syncNote && <p className="text-sm text-muted-foreground">{syncNote}</p>}
          <VoucherStatusList companyId={activeCompanyId} version={pcDataVersion} />
          {activeCompanyId && (
            <PcDataView companyId={activeCompanyId} companyName={activeCompanyName ?? "this company"} version={pcDataVersion} />
          )}
        </div>
      </CardContent>
    </Card>
  );
}
