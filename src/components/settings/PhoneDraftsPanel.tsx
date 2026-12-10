// Vouchers saved on a phone. The phone sends them to the PC; the PC reviews
// each one and posts it or discards it. The card shows only when something is
// waiting, so it stays out of the way otherwise.

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useCompany } from "@/lib/company-context";
import { nearMatchesInBooks } from "@/lib/sync/draft-books";
import { isAndroidTauri } from "@/lib/native-bridge";
import { formatINR } from "@/lib/utils/currency-utils";
import {
  DRAFTS_CHANGED,
  STORAGE_WARN_CHARS,
  discardPcDraft,
  listPcDrafts,
  listPhoneDrafts,
  phoneDraftsChars,
  postPcDraft,
  reconcilePhoneDrafts,
  resendUnacked,
  sendPhoneDrafts,
  type PcDraft,
  type PhoneDraft,
} from "@/lib/sync/phone-drafts";

type AnyDraft = PhoneDraft | PcDraft;

function draftTotalPaise(d: AnyDraft): number {
  if (d.kind === "entry") return Number(d.snap.total ?? 0);
  const totals = d.snap.totals as { total_paise?: number } | undefined;
  return Number(totals?.total_paise ?? 0);
}

function draftLine(d: AnyDraft, provisional = false): string {
  const type = String(d.snap.voucherType ?? "voucher").replace(/_/g, " ");
  const date = String(d.snap.voucherDate ?? "");
  // A phone draft's number is only a provisional reference until the PC posts it.
  const ref = d.snap.refNo
    ? provisional
      ? ` · DRAFT-${String(d.snap.refNo)}`
      : ` · ref ${String(d.snap.refNo)}`
    : "";
  return `${type} · ${date}${ref} · ${formatINR(draftTotalPaise(d))}`;
}

function phoneStatus(d: PhoneDraft): string {
  if (d.finished) {
    if (d.finished.state === "discarded") return "Discarded on the PC";
    return d.finished.number ? `Posted on the PC as ${d.finished.number}` : "Posted on the PC";
  }
  if (d.status === "waiting") return "Waiting to send";
  // Not acknowledged yet: the phone keeps retrying until the PC confirms receipt.
  return d.acked ? "On the PC, waiting for review" : "Waiting to reach the PC (will retry)";
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong");

export function PhoneDraftsPanel() {
  const { activeCompanyId } = useCompany();
  const phone = isAndroidTauri();
  const [drafts, setDrafts] = useState<AnyDraft[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const reload = () => {
    if (!activeCompanyId) return setDrafts([]);
    setDrafts(phone ? listPhoneDrafts(activeCompanyId) : listPcDrafts(activeCompanyId));
  };

  useEffect(() => {
    reload();
    if (phone && activeCompanyId) {
      // Pick up what the PC has received or finished since the last look.
      reconcilePhoneDrafts(activeCompanyId).catch(() => 0).finally(reload);
    }
    window.addEventListener(DRAFTS_CHANGED, reload);
    return () => window.removeEventListener(DRAFTS_CHANGED, reload);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCompanyId, phone]);

  if (!activeCompanyId || drafts.length === 0) return null;
  const companyId = activeCompanyId;

  const run = async (key: string, action: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    try {
      await action();
      if (ok) toast.success(ok);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
      reload();
    }
  };

  const postOne = async (d: PcDraft) => {
    setBusy(d.id);
    try {
      if (d.interrupted) {
        // Show what is already in the books before the user confirms.
        const matches = await nearMatchesInBooks(companyId, {
          voucherDate: String(d.snap.voucherDate ?? ""),
          totalPaise: draftTotalPaise(d),
          refNo: String(d.snap.refNo ?? ""),
        }).catch(() => []);
        const list = matches.length
          ? matches
              .map((m) => `${m.voucher_number ?? "voucher"} · ${m.voucher_date ?? ""} · ${formatINR(Number(m.total_paise ?? 0))}`)
              .join("\n")
          : "None found.";
        const ok = window.confirm(
          `Post this draft anyway?\n\n${draftLine(d)}\n\nSimilar vouchers already in the books:\n${list}`,
        );
        if (!ok) return;
      }
      const outcome = await postPcDraft(companyId, d.id, { force: !!d.interrupted });
      toast.success(
        outcome === "already" ? "This voucher was already in the books. Marked as posted." : "Voucher added to the books.",
      );
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(null);
      reload();
    }
  };

  if (phone) {
    const waiting = (drafts as PhoneDraft[]).filter((d) => d.status === "waiting").length;
    const unacked = (drafts as PhoneDraft[]).filter((d) => d.status === "sent" && !d.acked).length;
    const nearlyFull = phoneDraftsChars(companyId) > STORAGE_WARN_CHARS;
    return (
      <Card className="mt-4">
        <CardHeader>
          <CardTitle>Vouchers from this phone</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {nearlyFull && (
            <p className="text-sm text-amber-600">
              This phone is almost out of storage for drafts. Send them to the PC soon.
            </p>
          )}
          {(drafts as PhoneDraft[]).map((d) => (
            <div key={d.id} className="border-t pt-2 text-sm">
              <div>{draftLine(d, true)}</div>
              <div className="text-muted-foreground">{phoneStatus(d)}</div>
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy !== null || waiting === 0}
              onClick={() => run("send", () => sendPhoneDrafts(companyId), "Sent to the PC.")}
            >
              Send now
            </Button>
            {unacked > 0 && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={() => run("resend", () => resendUnacked(companyId), "Sent again.")}
              >
                Send again
              </Button>
            )}
          </div>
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
        {(drafts as PcDraft[]).map((d) => (
          <div key={d.id} className="space-y-1 border-t pt-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{draftLine(d)}</span>
              <span className="flex gap-2">
                <Button
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => postOne(d)}
                >
                  {d.interrupted ? "Post anyway" : "Post"}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => run(`discard-${d.id}`, () => discardPcDraft(companyId, d.id))}
                >
                  Discard
                </Button>
              </span>
            </div>
            {d.interrupted && (
              <p className="text-amber-600">
                This was being posted when the app stopped. Check the books for it before posting anyway.
              </p>
            )}
            {d.lastError && <p className="text-red-600">Not posted: {d.lastError}</p>}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
