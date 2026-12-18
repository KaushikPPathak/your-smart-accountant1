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
import { useCompany } from "@/lib/company-context";
import { ensurePhoneCompany } from "@/lib/sync/phone-company";
import { applyPcBooksToCache } from "@/lib/sync/pc-books-cache";
import { getBoundCompany, setBoundCompany, splitPcQr } from "@/lib/phone-bound-company";
import {
  describeAddressProblem,
  describeSyncProblem,
  phoneFySnapshot,
  phoneListPcCompanies,
  phonePairCancel,
  phonePairDecide,
  phonePairStart,
  phonePairStatus,
  phonePullFy,
  type PcCompany,
} from "@/lib/phone-pairing";

export function PhoneDirectPairFlow() {
  const [address, setAddress] = useState("");
  const [reply, setReply] = useState<PcPairReply | null>(null);
  const [busy, setBusy] = useState(false);
  const [scanNote, setScanNote] = useState<string | null>(null);
  const [pcCompanies, setPcCompanies] = useState<PcCompany[] | null>(null);
  const [companyNote, setCompanyNote] = useState<string | null>(null);
  const [addingId, setAddingId] = useState<string | null>(null);
  const { memberships, refresh } = useCompany();
  const state = reply?.state;
  const idle = !reply || state === "idle" || state === "failed";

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

  // Pairs with the ticket; the company named in the code (if any) is remembered.
  async function pairWith(content: string) {
    const { ticket, companyId } = splitPcQr(content);
    setBoundCompany(companyId);
    setAddress(ticket);
    await run(() => phonePairStart(ticket));
  }

  async function scanPcCode() {
    setScanNote(null);
    const scanned = await scanPcQrCode();
    if (!scanned.ok) return setScanNote(scanned.error);
    await pairWith(scanned.content);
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

  // Once paired: if the QR code named a company, that one only is added to the phone.
  // Otherwise offer the companies the PC shares.
  useEffect(() => {
    if (state !== "paired") return;
    setCompanyNote(null);
    const bound = getBoundCompany();
    phoneListPcCompanies()
      .then((r) => {
        if (!r.ok) return setCompanyNote(describeSyncProblem(r.error));
        if (!bound) return setPcCompanies(r.companies);
        const c = r.companies.find((x) => x.id === bound);
        if (!c) {
          setPcCompanies([]);
          return setCompanyNote("The PC's QR code is for a company the PC does not share yet. Turn on sync for it on the PC, then scan again.");
        }
        setPcCompanies([c]);
        if (!memberships.some((m) => m.company_id === c.id)) void addCompany(c);
      })
      .catch(() => setCompanyNote("Could not list the PC's companies."));
  }, [state]);

  async function addCompany(c: PcCompany) {
    setAddingId(c.id);
    setCompanyNote(null);
    try {
      await ensurePhoneCompany(c.id, c.name);
      const pull = await phonePullFy(c.id);
      if (!pull.ok) {
        setCompanyNote(`${c.name} is on this phone, but its books are not here yet: ${describeSyncProblem(pull.error)}`);
      } else {
        const saved = await phoneFySnapshot(c.id);
        if (saved.ok && saved.json) await applyPcBooksToCache(c.id, saved.json);
        setCompanyNote(`${c.name} added to this phone with the PC's books.`);
      }
      await refresh();
    } catch {
      setCompanyNote(`Could not add ${c.name}.`);
    } finally {
      setAddingId(null);
    }
  }

  if (!isAndroidRuntime()) return null;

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
              <Button onClick={() => pairWith(address)} disabled={busy || !address.trim()}>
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
        <div className="space-y-2">
          <p className="text-sm">Paired with your PC. It can now sync with this phone directly.</p>
          <p className="text-sm font-medium">Companies on your PC</p>
          {pcCompanies === null && !companyNote && (
            <p className="text-xs text-muted-foreground">Loading…</p>
          )}
          {pcCompanies?.length === 0 && (
            <p className="text-xs text-muted-foreground">
              The PC shares no companies yet. Open Smart Accountant on the PC with sync turned on, then try again.
            </p>
          )}
          {pcCompanies?.map((c) => {
            const onPhone = memberships.some((m) => m.company_id === c.id);
            return (
              <div key={c.id} className="flex items-center justify-between gap-2 rounded-md border p-2">
                <span className="text-sm">{c.name}</span>
                {onPhone ? (
                  <span className="text-xs text-muted-foreground">On this phone</span>
                ) : (
                  <Button size="sm" onClick={() => addCompany(c)} disabled={addingId !== null}>
                    {addingId === c.id ? "Adding…" : "Add to this phone"}
                  </Button>
                )}
              </div>
            );
          })}
          {companyNote && <p className="text-sm text-muted-foreground">{companyNote}</p>}
        </div>
      )}
    </div>
  );
}
