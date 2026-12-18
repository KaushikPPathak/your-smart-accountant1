// Android only: the direct-pairing steps. Scan or type the PC's code, check the six
// words match on both screens, then confirm. It does not navigate, so it works on
// the screen where the user starts it (a fresh phone has no company, and navigating
// to Settings there bounces back to the welcome screen).

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isAndroidRuntime } from "@/lib/native-bridge";
import { describePairProblem, isInProgress, needsDecision, type PcPairReply } from "@/lib/pc-pairing";
import { scanPcQrCode } from "@/lib/phone-scan";
import {
  describeAddressProblem,
  phonePairCancel,
  phonePairDecide,
  phonePairStart,
  phonePairStatus,
} from "@/lib/phone-pairing";

export function PhoneDirectPairFlow() {
  const [address, setAddress] = useState("");
  const [reply, setReply] = useState<PcPairReply | null>(null);
  const [busy, setBusy] = useState(false);
  const [scanNote, setScanNote] = useState<string | null>(null);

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

  async function scanPcCode() {
    setScanNote(null);
    const scanned = await scanPcQrCode();
    if (!scanned.ok) return setScanNote(scanned.error);
    setAddress(scanned.content);
    await run(() => phonePairStart(scanned.content));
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

  // Restore the state if the screen is reopened mid-pairing.
  useEffect(() => {
    if (!isAndroidRuntime()) return;
    phonePairStatus().then(setReply).catch(() => undefined);
  }, []);

  if (!isAndroidRuntime()) return null;

  const state = reply?.state;
  const idle = !reply || state === "idle" || state === "failed";

  return (
    <div className="space-y-3">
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
    </div>
  );
}
