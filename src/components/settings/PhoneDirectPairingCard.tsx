// Android only: pair this phone directly with the PC. Enter the PC's code
// (shown on the PC's "Pair a phone directly" panel), check the six words match on
// both screens, then confirm. Sits beside the existing phone pairing card.

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Smartphone, Loader2 } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isAndroidRuntime } from "@/lib/native-bridge";
import { describePairProblem, isInProgress, needsDecision, type PcPairReply } from "@/lib/pc-pairing";
import { PcDataView } from "@/components/settings/PcDataView";
import { useCompany } from "@/lib/company-context";
import { applyPcBooksToCache } from "@/lib/sync/pc-books-cache";
import { VoucherStatusList, rememberTestVoucher } from "@/components/settings/VoucherStatusList";
import { describeAddressProblem, describeSyncProblem, phoneFySnapshot, phonePullFy, phoneQueueVoucher, phoneSyncNow, phonePairCancel, phonePairDecide, phonePairStart, phonePairStatus } from "@/lib/phone-pairing";

export function PhoneDirectPairingCard() {
  const [address, setAddress] = useState("");
  const [reply, setReply] = useState<PcPairReply | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [scanNote, setScanNote] = useState<string | null>(null);

  async function scanPcCode() {
    setScanNote(null);
    setBusy(true);
    try {
      const { checkPermissions, requestPermissions, scan, Format } = await import("@tauri-apps/plugin-barcode-scanner");
      if ((await checkPermissions()) !== "granted" && (await requestPermissions()) !== "granted") {
        setScanNote("Camera permission is needed to scan the code.");
        return;
      }
      const result = await scan({ formats: [Format.QRCode], windowed: false });
      setAddress(result.content);
      setBusy(false);
      await run(() => phonePairStart(result.content));
    } catch (e) {
      setScanNote(e instanceof Error ? e.message : "Scanning failed.");
    } finally {
      setBusy(false);
    }
  }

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

  const [pcDataVersion, setPcDataVersion] = useState(0);
  const { activeCompanyId, activeMembership } = useCompany();
  const activeCompanyName = activeMembership?.companies?.name ?? null;

  async function syncNow() {
    setSyncBusy(true);
    setSyncNote("Syncing…");
    try {
      const r = await phoneSyncNow();
      const sent = r.ok
        ? `Sent ${r.sent}, still waiting ${r.pending}${r.stopped ? ` (stopped: ${r.stopped})` : ""}.`
        : describeSyncProblem(r.error);
      const pull = activeCompanyId ? await phonePullFy(activeCompanyId) : { ok: false, bytes: 0, error: "NO_COMPANY" };
      let got = pull.ok
        ? `PC data received (${Math.round(pull.bytes / 1024)} KB).`
        : describeSyncProblem(pull.error);
      if (pull.ok && activeCompanyId) {
        const saved = await phoneFySnapshot(activeCompanyId);
        if (saved.ok && saved.json) {
          const applied = await applyPcBooksToCache(activeCompanyId, saved.json);
          got += applied.applied
            ? " Books updated on this phone."
            : " This phone already has cloud data for this company, so the PC copy was kept separately.";
        }
      }
      setSyncNote(`${sent} ${got}`);
      if (pull.ok) setPcDataVersion((v) => v + 1);
    } catch {
      setSyncNote("Sync could not run.");
    } finally {
      setSyncBusy(false);
    }
  }

  useEffect(() => {
    if (!isInProgress(reply)) return;
    const id = window.setInterval(async () => {
      try {
        setReply(await phonePairStatus());
      } catch {
        /* the next tick tries again */
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [reply]);

  // Restore the state after the screen is reopened.
  useEffect(() => {
    if (!isAndroidRuntime()) return;
    phonePairStatus().then(setReply).catch(() => undefined);
  }, []);

  if (!isAndroidRuntime()) return null;

  async function run(action: () => Promise<PcPairReply>) {
    setBusy(true);
    try {
      const r = await action();
      setReply(r);
      if (!r.ok) toast.error(describeAddressProblem(r.error) || describePairProblem(r.error));
    } finally {
      setBusy(false);
    }
  }

  const state = reply?.state;
  const idle = !reply || state === "idle" || state === "failed";

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Smartphone className="h-4 w-4" /> Pair with your PC directly
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Enter the code shown on the PC's "Pair a phone directly" panel. Confirm only when the six words match on both screens.
        </p>

        {idle && (
          <>
            {state === "failed" && reply?.reason && (
              <p className="text-sm text-destructive">{describePairProblem(reply.reason)}</p>
            )}
            <div className="space-y-3">
              <Button className="w-full" onClick={scanPcCode} disabled={busy}>
                {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                Scan the QR code on the PC
              </Button>
              {scanNote && <p className="text-sm text-destructive">{scanNote}</p>}
              <p className="text-xs text-muted-foreground">Or type the code shown on the PC:</p>
              <div className="flex gap-2">
                <Input
                  placeholder="Code from the PC"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                />
                <Button onClick={() => run(() => phonePairStart(address))} disabled={busy || !address.trim()}>
                  Pair
                </Button>
              </div>
            </div>
          </>
        )}

        {state === "waiting" && (
          <div className="flex items-center gap-2 text-sm">
            <Loader2 className="h-4 w-4 animate-spin" /> Connecting to the PC…
            <Button variant="ghost" size="sm" onClick={() => run(phonePairCancel)} disabled={busy}>Cancel</Button>
          </div>
        )}

        {needsDecision(reply ?? { ok: false }) && reply?.words && (
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-2 rounded-md border p-3 text-center font-mono text-sm">
              {reply.words.map((w, i) => (
                <span key={i}>{w}</span>
              ))}
            </div>
            <div className="flex gap-2">
              <Button onClick={() => run(() => phonePairDecide(true))} disabled={busy}>The codes match</Button>
              <Button variant="outline" onClick={() => run(() => phonePairDecide(false))} disabled={busy}>They don't match</Button>
            </div>
          </div>
        )}

        {state === "deciding" && (
          <p className="flex items-center gap-2 text-sm">
            <Loader2 className="h-4 w-4 animate-spin" /> Finishing pairing…
          </p>
        )}

        {state === "paired" && (
          <p className="text-sm">Paired with your PC. It can now sync with this phone directly.</p>
        )}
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
