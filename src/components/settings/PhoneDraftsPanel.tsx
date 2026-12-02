// Vouchers saved on the phone wait here. On the phone the user sends them to
// the PC; on the PC the user checks them and posts or discards each one.

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useCompany } from "@/lib/company-context";
import { isAndroidTauri } from "@/lib/native-bridge";
import { formatINR } from "@/lib/utils/currency-utils";
import {
  discardPcDraft,
  listPcDrafts,
  listPhoneDrafts,
  postPcDraft,
  receivePhoneDrafts,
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

  const reload = (companyId: string | null | undefined) => {
    if (!companyId) {
      setDrafts([]);
      return;
    }
    setDrafts(phone ? listPhoneDrafts(companyId) : listPcDrafts(companyId));
  };

  useEffect(() => {
    reload(activeCompanyId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCompanyId, phone]);

  if (!activeCompanyId) return null;
  const companyId = activeCompanyId;

  const send = async () => {
    setBusy("send");
    try {
      const n = await sendPhoneDrafts(companyId);
      toast.success(`Sent ${n} draft${n === 1 ? "" : "s"} to the PC.`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
      reload(companyId);
    }
  };

  const check = async () => {
    setBusy("check");
    try {
      const n = await receivePhoneDrafts(companyId);
      toast.success(n === 0 ? "No new drafts from the phone." : `Received ${n} new draft${n === 1 ? "" : "s"} from the phone.`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
      reload(companyId);
    }
  };

  const post = async (d: VoucherDraft) => {
    setBusy(d.id);
    try {
      await postPcDraft(d);
      toast.success("Voucher posted to the books.");
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
      reload(companyId);
    }
  };

  const discard = (d: VoucherDraft) => {
    discardPcDraft(companyId, d.id);
    reload(companyId);
  };

  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle>Phone drafts</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {phone ? (
          <>
            <p className="text-sm text-muted-foreground">
              Vouchers you save on this phone wait here until they are sent to the PC. The PC posts them after review.
            </p>
            <Button size="sm" disabled={busy !== null || drafts.length === 0} onClick={send}>
              Send {drafts.length} draft{drafts.length === 1 ? "" : "s"} to PC
            </Button>
            {drafts.map((d) => (
              <div key={d.id} className="text-sm">{draftLine(d)}</div>
            ))}
          </>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              Vouchers entered on a phone come here after you check. Post a draft to add it to the books, or discard it.
            </p>
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={check}>
              Check for phone drafts
            </Button>
            {drafts.length === 0 && <p className="text-sm text-muted-foreground">No drafts waiting.</p>}
            {drafts.map((d) => (
              <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-sm">
                <span>{draftLine(d)}</span>
                <span className="flex gap-2">
                  <Button size="sm" disabled={busy !== null} onClick={() => post(d)}>Post</Button>
                  <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => discard(d)}>Discard</Button>
                </span>
              </div>
            ))}
          </>
        )}
      </CardContent>
    </Card>
  );
}
