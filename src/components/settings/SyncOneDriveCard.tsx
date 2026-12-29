// Sync settings: choose the cloud (OneDrive, Dropbox or Google Drive), turn
// sync on for the open company, sync now, and pair a phone. Books stay on this
// PC; only encrypted files go to the user's cloud folder.

import { useEffect, useState } from "react";
import { toast } from "sonner";
import QRCode from "qrcode";
import { Cloud, Loader2, Smartphone, ShieldCheck, CheckCircle2 } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useCompany } from "@/lib/company-context";
import { connectProvider, isConnected } from "@/lib/cloud-providers";
import { isAndroidTauri } from "@/lib/native-bridge";
import { syncNowPhone } from "@/lib/sync/phone-sync";
import { pairedCompanyIds, pairedCompanyNames } from "@/components/settings/PhonePairingCard";
import { connectOneDrive, ensureOneDriveClientId, isOneDriveSignedIn } from "@/lib/sync/onedrive-session";
import { appKeyStore } from "@/lib/sync/app-key-store";
import {
  SYNC_PROVIDERS,
  SYNC_PROVIDER_LABEL,
  getSyncProvider,
  isSyncOn,
  isDirectShareOn,
  setDirectShareOn,
  setSyncOn,
  setSyncProvider,
  startPhonePairing,
  syncFolderFor,
  syncNowPc,
  turnOffSync,
  turnOnSync,
  type SyncProvider,
} from "@/lib/sync/sync-setup";
import { PAIRING_TTL_MS, type PairingOffer } from "@/lib/sync/pairing";
import { SkippedBatchesNotice } from "@/components/settings/SkippedBatchesNotice";
import {
  DRAFTS_CHANGED,
  interruptedCount,
  reconcilePhoneDrafts,
  receivePhoneDrafts,
  sendPhoneDrafts,
  rereadPhoneBatches,
  type ReceiveCounts,
} from "@/lib/sync/phone-drafts";

type Pairing = PairingOffer & { qr: string };

function isProviderConnected(p: SyncProvider): boolean {
  return p === "onedrive" ? isOneDriveSignedIn() : isConnected(p);
}

export function SyncOneDriveCard() {
  const { activeCompanyId, activeMembership, refresh: refreshCompanies } = useCompany();
  // Drafts whose post was interrupted need a decision; show the count on this card.
  const [interrupted, setInterrupted] = useState(0);
  useEffect(() => {
    const read = () => setInterrupted(activeCompanyId ? interruptedCount(activeCompanyId) : 0);
    read();
    window.addEventListener(DRAFTS_CHANGED, read);
    return () => window.removeEventListener(DRAFTS_CHANGED, read);
  }, [activeCompanyId]);
  const [provider, setProviderState] = useState<SyncProvider>("onedrive");
  const [connected, setConnected] = useState<Record<SyncProvider, boolean>>({
    onedrive: false,
    dropbox: false,
    gdrive: false,
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [syncOn, setSyncOnState] = useState(false);
  const [directOn, setDirectOnState] = useState(false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [now, setNow] = useState(Date.now());

  const refreshConnected = () =>
    setConnected({
      onedrive: isProviderConnected("onedrive"),
      dropbox: isProviderConnected("dropbox"),
      gdrive: isProviderConnected("gdrive"),
    });

  useEffect(() => {
    refreshConnected();
  }, []);

  // Per company: sync on/off and the chosen cloud survive a restart.
  useEffect(() => {
    if (!activeCompanyId) {
      setSyncOnState(false);
      return;
    }
    setSyncOnState(isSyncOn(activeCompanyId));
    setDirectOnState(isDirectShareOn(activeCompanyId));
    setProviderState(getSyncProvider(activeCompanyId));
  }, [activeCompanyId]);

  // Count down the pairing offer.
  useEffect(() => {
    if (!pairing) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pairing]);

  const expired = pairing ? now > pairing.expiresAt : false;
  const secondsLeft = pairing ? Math.max(0, Math.ceil((pairing.expiresAt - now) / 1000)) : 0;
  const chosenConnected = connected[provider];

  const onConnect = async (p: SyncProvider) => {
    setBusy(`connect-${p}`);
    try {
      if (p === "onedrive") {
        const store = await appKeyStore();
        await connectOneDrive(store);
      } else {
        await connectProvider(p);
      }
      refreshConnected();
      toast.success(`${SYNC_PROVIDER_LABEL[p]} connected`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : `Could not connect ${SYNC_PROVIDER_LABEL[p]}`);
    } finally {
      setBusy(null);
    }
  };

  const onChoose = (p: SyncProvider) => {
    if (!activeCompanyId) return;
    try {
      setSyncProvider(activeCompanyId, p);
      setProviderState(p);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not change the cloud");
    }
  };

  const onTurnOn = async () => {
    if (!activeCompanyId) return;
    setBusy("on");
    try {
      ensureOneDriveClientId();
      const store = await appKeyStore();
      const res = await turnOnSync(syncFolderFor(provider, store), store, activeCompanyId);
      setSyncOn(activeCompanyId, true);
      setSyncOnState(true);
      toast.success(
        res.recoveryCreated
          ? `Sync is on. Recovery copy saved to ${SYNC_PROVIDER_LABEL[provider]}.`
          : "Sync is on.",
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not turn on sync");
    } finally {
      setBusy(null);
    }
  };

  const onTurnOff = () => {
    if (!activeCompanyId) return;
    if (
      !window.confirm(
        "Turn off sync for this company? Files already in your cloud are kept. Sync will send everything again to the cloud you choose next, and the phone must pair again.",
      )
    ) {
      return;
    }
    turnOffSync(activeCompanyId);
    setSyncOnState(false);
    setPairing(null);
    toast.success("Sync is off. You can now choose a cloud.");
  };

  // Share with phones over the direct connection only: no OneDrive folder is set up.
  const onShareDirect = () => {
    if (!activeCompanyId) return;
    setDirectShareOn(activeCompanyId, true);
    setDirectOnState(true);
    toast.success("This company is shared with phones over the direct connection. No cloud folder is used.");
  };

  const onStopDirect = () => {
    if (!activeCompanyId) return;
    setDirectShareOn(activeCompanyId, false);
    setDirectOnState(false);
    setPairing(null);
    toast.success("Direct sharing is off for this company.");
  };

  const onSyncNow = async () => {
    if (!activeCompanyId) return;
    setBusy("now");
    try {
      const store = await appKeyStore();
      const res = await syncNowPc(store, activeCompanyId);
      // Phone drafts arrive in the same step, so one Sync now does everything.
      const fromPhones = await receivePhoneDrafts(activeCompanyId).catch((e) => {
        toast.error(`Vouchers from phones could not be read: ${e instanceof Error ? e.message : String(e)}`);
        return { added: 0, skipped: 0 } as { added: number; skipped: number; counts?: ReceiveCounts };
      });
      toast.success(
        [
          res.entriesSent === 0
            ? "Nothing new to send."
            : `Sent ${res.entriesSent} change${res.entriesSent === 1 ? "" : "s"} to ${SYNC_PROVIDER_LABEL[provider]}.`,
          fromPhones.added > 0
            ? `${fromPhones.added} new voucher${fromPhones.added === 1 ? "" : "s"} from the phone to review.`
            : "",
          fromPhones.counts && fromPhones.added === 0 && fromPhones.skipped === 0
            ? `Phone check: ${fromPhones.counts.files} files in the folder, ${fromPhones.counts.otherCompany} voucher(s) for another company, ${fromPhones.counts.alreadyKnown} already on this PC.`
            : "",
          fromPhones.skipped > 0
            ? `${fromPhones.skipped} batch${fromPhones.skipped === 1 ? "" : "es"} from a phone could not be read with this PC's key and were skipped.`
            : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Sync failed");
    } finally {
      setBusy(null);
    }
  };

  const onPair = async () => {
    if (!activeCompanyId) return;
    setBusy("pair");
    try {
      const store = await appKeyStore();
      const offer = await startPhonePairing(
        store,
        activeCompanyId,
        undefined,
        activeMembership?.companies?.name,
      );
      const qr = await QRCode.toDataURL(offer.qrText, { width: 220, margin: 1 });
      setNow(Date.now());
      setPairing({ ...offer, qr });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not start pairing");
    } finally {
      setBusy(null);
    }
  };

  // On the phone the books are paired from the PC, so only the cloud matters here.
  if (isAndroidTauri()) {
    const paired = activeCompanyId ? getSyncProvider(activeCompanyId) : provider;
    const isPairedConnected = connected[paired];
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Cloud className="h-5 w-5" /> Sync with your cloud
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p>
            This phone syncs with <strong>{SYNC_PROVIDER_LABEL[paired]}</strong>, the cloud your PC uses for this
            company. Sign in to the same {SYNC_PROVIDER_LABEL[paired]} account as the PC.
          </p>
          <div className="flex items-center justify-between gap-2 rounded border px-3 py-2">
            <span>
              {SYNC_PROVIDER_LABEL[paired]}{" "}
              <span className="text-muted-foreground">{isPairedConnected ? "connected" : "not connected"}</span>
            </span>
            {!isPairedConnected && (
              <Button variant="outline" size="sm" onClick={() => onConnect(paired)} disabled={busy !== null}>
                {busy === `connect-${paired}` && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Connect
              </Button>
            )}
          </div>
          <div className="rounded border bg-muted/30 p-2 text-[11px] text-muted-foreground">
            <div>Company open on this phone: {activeMembership?.companies?.name ?? "none"}</div>
            <div>
              Paired for:{" "}
              {pairedCompanyIds().length === 0
                ? "nothing yet"
                : pairedCompanyIds()
                    .map((id) => pairedCompanyNames()[id] ?? id.slice(0, 8))
                    .join(", ")}
            </div>
          </div>
          {activeCompanyId && pairedCompanyIds().includes(activeCompanyId) ? (
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Books from the PC; vouchers you saved here go to the PC</span>
              <Button
                size="sm"
                disabled={busy !== null || !isPairedConnected}
                onClick={async () => {
                  setBusy("now");
                  try {
                    // Send vouchers saved on this phone that have not gone yet.
                    await sendPhoneDrafts(activeCompanyId).catch((e) => {
                      toast.error(`Vouchers could not be sent to the PC: ${e instanceof Error ? e.message : String(e)}`);
                      return 0;
                    });
                    const r = await syncNowPhone(activeCompanyId);
                    // Update which phone drafts the PC has received or finished.
                    await reconcilePhoneDrafts(activeCompanyId).catch((e) => {
                      toast.error(`Phone vouchers could not be checked: ${e instanceof Error ? e.message : String(e)}`);
                      return 0;
                    });
                    // Reload the company so its synced settings (inventory, FY) apply at once.
                    await refreshCompanies().catch(() => undefined);
                    toast.success(
                      r.entriesReceived === 0
                        ? "Nothing new from the PC."
                        : `Received ${r.entriesReceived} change${r.entriesReceived === 1 ? "" : "s"} from the PC.`,
                    );
                  } catch (e) {
                    toast.error(e instanceof Error ? e.message : "Sync failed");
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                {busy === "now" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Sync now
              </Button>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              This phone is paired for a different company. Open{" "}
              {pairedCompanyIds().map((id) => pairedCompanyNames()[id] ?? "that company").join(", ") || "the paired company"}{" "}
              on this phone to receive its books.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Sales bills and receipts saved on this phone are sent to the PC automatically. Sync now sends any that are still waiting and receives the latest books. The status of each voucher is listed under "Vouchers from this phone" in Settings.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Cloud className="h-5 w-5" /> Sync with your cloud
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p>
          Your books stay on this computer. Sync sends only encrypted files to your own cloud folder,
          which the app alone can read.
        </p>

        <SkippedBatchesNotice />

        {interrupted > 0 && (
          <p className="rounded-md border border-amber-500 p-2 text-amber-600">
            {interrupted} phone draft{interrupted === 1 ? " was" : "s were"} interrupted while being posted. Review
            them under &quot;Vouchers from phones&quot; below.
          </p>
        )}

        <div className="space-y-2">
          <div className="font-medium">Cloud for sync</div>
          {SYNC_PROVIDERS.map((p) => {
            const isChosen = provider === p;
            return (
              <div key={p} className="flex items-center justify-between gap-2 rounded border px-3 py-2">
                <div className="flex items-center gap-2">
                  {isChosen && <CheckCircle2 className="h-4 w-4 text-primary" />}
                  <span>{SYNC_PROVIDER_LABEL[p]}</span>
                  <span className="text-muted-foreground">{connected[p] ? "connected" : "not connected"}</span>
                </div>
                <div className="flex items-center gap-2">
                  {!connected[p] && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onConnect(p)}
                      disabled={busy !== null}
                    >
                      {busy === `connect-${p}` && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                      Connect
                    </Button>
                  )}
                  {connected[p] && !syncOn && (
                    <Button
                      variant={isChosen ? "default" : "outline"}
                      size="sm"
                      onClick={() => onChoose(p)}
                      disabled={busy !== null || isChosen}
                    >
                      {isChosen ? "Selected" : "Use this"}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
          {syncOn && (
            <p className="text-xs text-muted-foreground">
              Sync is on, so the cloud is locked. Turn sync off below to choose a different one.
            </p>
          )}
        </div>

        {!syncOn && !directOn && (
          <div className="mb-3">
            <Button variant="outline" onClick={onShareDirect} disabled={!activeCompanyId}>
              <Smartphone className="mr-2 h-4 w-4" /> Share with phones directly (no cloud folder)
            </Button>
          </div>
        )}
        {!syncOn && directOn && (
          <div className="mb-3 flex items-center justify-between gap-2">
            <p className="text-muted-foreground">Shared with phones over the direct connection. No cloud folder is used.</p>
            <Button variant="outline" onClick={onStopDirect}>Stop direct sharing</Button>
          </div>
        )}
        {!syncOn ? (
          <div className="space-y-2">
            {!chosenConnected && (
              <p className="text-muted-foreground">
                Connect {SYNC_PROVIDER_LABEL[provider]} above before turning on sync.
              </p>
            )}
            <Button onClick={onTurnOn} disabled={busy !== null || !activeCompanyId || !chosenConnected}>
              {busy === "on" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              <ShieldCheck className="mr-2 h-4 w-4" /> Turn on sync for this company
            </Button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <p className="flex items-center gap-2 text-muted-foreground">
              <ShieldCheck className="h-4 w-4" /> Sync is on, using {SYNC_PROVIDER_LABEL[provider]}
            </p>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={onTurnOff} disabled={busy !== null}>
                Turn off sync
              </Button>
              <Button size="sm" onClick={onSyncNow} disabled={busy !== null}>
                {busy === "now" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Sync now
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={async () => {
                  setBusy("reread");
                  try {
                    if (!activeCompanyId) return;
                    const r = await rereadPhoneBatches(activeCompanyId);
                    const c = r.counts;
                    toast.success(
                      c
                        ? `Read phone batches again: ${r.added} new voucher(s), ${c.alreadyKnown} already here, ${c.otherCompany} for another company, ${r.skipped} skipped.`
                        : `Read phone batches again: ${r.added} new voucher(s).`,
                    );
                  } catch (e) {
                    toast.error(`Phone batches could not be read again: ${e instanceof Error ? e.message : String(e)}`);
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                {busy === "reread" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Read phone vouchers again
              </Button>
            </div>
          </div>
        )}

        {syncOn && (
          <div className="space-y-3 border-t pt-3">
            {!pairing || expired ? (
              <Button variant="outline" onClick={onPair} disabled={busy !== null}>
                {busy === "pair" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                <Smartphone className="mr-2 h-4 w-4" />
                {expired ? "Make a new code" : "Pair a phone"}
              </Button>
            ) : (
              <div className="space-y-2">
                <p>Scan this code on the phone, then type the PIN.</p>
                <img src={pairing.qr} alt="Pairing QR code" className="h-56 w-56 rounded border bg-white p-1" />
                <p className="text-2xl font-semibold tracking-widest">
                  {pairing.pin.slice(0, 4)} {pairing.pin.slice(4)}
                </p>
                <p className="text-muted-foreground">
                  Expires in {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, "0")}
                  {" "}(valid for {PAIRING_TTL_MS / 60000} minutes)
                </p>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
