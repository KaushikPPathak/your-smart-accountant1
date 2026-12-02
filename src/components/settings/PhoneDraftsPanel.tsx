// Vouchers saved on a phone. The phone sends them to the PC by itself; the
// PC gets them on Sync now. Here the PC user reviews and posts or discards.
// The card shows only when there is something waiting.

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useCompany } from "@/lib/company-context";
import { isAndroidTauri } from "@/lib/native-bridge";
import { formatINR } from "@/lib/utils/currency-utils";
import {
  DRAFTS_CHANGED,
  discardPcDraft,
  listPcDrafts,
  listPhoneDrafts,
  postPcDraft,
  sendPhoneDrafts,
  type VoucherDraft,
} from "@/lib/sync/phone-drafts";

function draftTotalPaise(d: VoucherDraft): number {
  if (d.kind === "entry") return Number(d.snap.total ?? 0);
  const totals = d.snap.totals as { total_paise?: number } | undefined;
  return Number(totals?.total_paise ?? 0);
}

function draftLine(d: VoucherDraft): string {
  const type = String(d.snap.voucherType ?? "voucher").replace(/_/g, " ");
  const date = String(d.snap.voucherDate ?? "");
  const ref = d.snap.refNo ? ` · ref ${String(d.snap.refNo)}` : "";
  return `${type} · ${date}${ref} · ${formatINR(draftTotalPaise(d))}`;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong");

export function PhoneDraftsPanel() {
  const { activeCompanyId } = useCompany();
  const phone = isAndroidTauri();
  const [drafts, setDrafts] = useState<VoucherDraft[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const reload = () => {
    if (!activeCompanyId) return setDrafts([]);
    setDrafts(phone ? listPhoneDrafts(activeCompanyId) : listPcDrafts(activeCompanyId));
  };

  useEffect(() => {
    reload();
    window.addEventListener(DRAFTS_CHANGED, reload);
    return () => window.removeEventListener(DRAFTS_CHANGED, reload);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCompanyId, phone]);

  if (!activeCompanyId || drafts.length === 0) return null;
  const companyId = activeCompanyId;

  const sendNow = async () => {
    setBusy("send");
    try {
      await sendPhoneDrafts(companyId);
      toast.success("Sent to the PC.");
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
      reload();
    }
  };

  const post = async (d: VoucherDraft) => {
    setBusy(d.id);
    try {
      await postPcDraft(d);
      toast.success("Voucher added to the books.");
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
      reload();
    }
  };

  const discard = (d: VoucherDraft) => {
    discardPcDraft(companyId, d.id);
    reload();
  };

  if (phone) {
    return (
      <Card className="mt-4">
        <CardHeader>
          <CardTitle>Waiting to go to the PC</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            {drafts.length} voucher{drafts.length === 1 ? "" : "s"} saved on this phone. They go to the PC automatically when this phone is online.
          </p>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={sendNow}>
            Send now
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle>Vouchers from phones</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Check each one, then post it to add it to the books, or discard it.
        </p>
        {drafts.map((d) => (
          <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-sm">
            <span>{draftLine(d)}</span>
            <span className="flex gap-2">
              <Button size="sm" disabled={busy !== null} onClick={() => post(d)}>Post</Button>
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => discard(d)}>Discard</Button>
            </span>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
