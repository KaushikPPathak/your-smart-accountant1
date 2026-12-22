// Desktop only: pair a phone directly with this PC (no cloud). Starts pairing,
// shows the six words, and waits for the owner to confirm they match on both
// screens. Sits beside the Dropbox pairing card, which is unchanged.

import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { toast } from "sonner";
import { Smartphone, Loader2 } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { isAndroidRuntime } from "@/lib/native-bridge";
import { useCompany } from "@/lib/company-context";
import { importDirectVouchers, readDirectDraft } from "@/lib/sync/phone-drafts";
import {
  describePairProblem,
  isInProgress,
  needsDecision,
  pcPair,
  pcPairDecide,
  pcFetchLog,
  pcListVouchers,
  type PcFetchRow,
  describeVoucherProblem,
  type PcPairReply,
  type PcVoucher,
} from "@/lib/pc-pairing";

function isTauriDesktop(): boolean {
  const w = window as unknown as { __TAURI__?: unknown; __TAURI_INTERNALS__?: unknown };
  return Boolean(w.__TAURI__ || w.__TAURI_INTERNALS__) && !isAndroidRuntime();
}

export function DirectPairingCard() {
  const [reply, setReply] = useState<PcPairReply | null>(null);
  const [busy, setBusy] = useState(false);
  const [addr, setAddr] = useState<string | null>(null);
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const { activeCompanyId: qrCompanyId } = useCompany();
  // The QR code also names the company selected here, so the phone fetches only that one.
  const qrText = addr && qrCompanyId ? `${addr}|co=${qrCompanyId}` : addr;

  useEffect(() => {
    if (!qrText) {
      setQrUrl(null);
      return;
    }
    QRCode.toDataURL(qrText, { width: 220, margin: 1 }).then(setQrUrl).catch(() => setQrUrl(null));
  }, [qrText]);
  const [vouchers, setVouchers] = useState<PcVoucher[] | null>(null);
  const [fetches, setFetches] = useState<PcFetchRow[] | null>(null);
  const [dismissed, setDismissed] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("ym_dismissed_p2p_vouchers") ?? "[]") as string[];
    } catch {
      return [];
    }
  });
  const { memberships } = useCompany();

  async function loadFetches() {
    try {
      const r = await pcFetchLog();
      setFetches(r.ok ? r.rows : []);
    } catch {
      setFetches([]);
    }
  }

  // Fetches of the company selected on this page only, latest per phone, newest first.
  const latestFetches = (() => {
    const byDevice = new Map<string, PcFetchRow>();
    const mine = (fetches ?? []).filter((f) => f.company_id === qrCompanyId);
    for (const f of [...mine].sort((a, b) => b.at - a.at)) {
      if (!byDevice.has(f.device_id)) byDevice.set(f.device_id, f);
    }
    return [...byDevice.values()];
  })();

  function hideAllWithoutForm() {
    const ids = (vouchers ?? []).filter((v) => readDirectDraft(v.payload) === null).map((v) => v.draft_id);
    const next = [...new Set([...dismissed, ...ids])];
    setDismissed(next);
    try {
      localStorage.setItem("ym_dismissed_p2p_vouchers", JSON.stringify(next));
    } catch {
      /* hidden for this session only */
    }
  }

  function hideVoucher(id: string) {
    const next = [...dismissed, id];
    setDismissed(next);
    try {
      localStorage.setItem("ym_dismissed_p2p_vouchers", JSON.stringify(next));
    } catch {
      /* the list is still hidden until the screen reloads */
    }
  }
  const [voucherError, setVoucherError] = useState<string | null>(null);
  const [voucherNote, setVoucherNote] = useState<string | null>(null);
  const { activeCompanyId } = useCompany();

  async function loadVouchers() {
    try {
      const r = await pcListVouchers();
      if (r.ok) {
        setVouchers(r.vouchers);
        setVoucherError(null);
        if (activeCompanyId) {
          const { added, notPostable } = await importDirectVouchers(activeCompanyId, r.vouchers);
          const parts = [];
          if (added > 0) parts.push(`${added} added to Vouchers from phones, ready to post.`);
          if (notPostable > 0) parts.push(`${notPostable} cannot be posted: they have no voucher form data.`);
          setVoucherNote(parts.length ? parts.join(" ") : null);
        }
      } else {
        setVoucherError(describeVoucherProblem(r.error));
      }
    } catch {
      setVoucherError(describeVoucherProblem(null));
    }
  }

  useEffect(() => {
    if (isTauriDesktop()) {
      void loadVouchers();
      void loadFetches();
    }
  }, []);

  const companyName = (id: string) => {
    const m = memberships.find((x) => (x.companies?.id ?? x.company_id) === id);
    return m?.companies?.name ?? id.slice(0, 8);
  };

  // Keep checking while pairing is open.
  useEffect(() => {
    if (!isInProgress(reply)) return;
    const id = window.setInterval(async () => {
      try {
        const s = await pcPair("pc_pair_status");
        setReply(s);
        if (s.ticket) setAddr(s.ticket);
      } catch {
        /* the next tick tries again */
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [reply]);

  if (!isTauriDesktop()) return null;

  async function start() {
    setBusy(true);
    try {
      const r = await pcPair("pc_pair_start");
      setReply(r);
      if (r.ticket) setAddr(r.ticket);
      if (!r.ok) toast.error(describePairProblem(r.error));
    } finally {
      setBusy(false);
    }
  }

  async function decide(accept: boolean) {
    setBusy(true);
    try {
      const r = await pcPairDecide(accept);
      setReply(r);
      if (!r.ok) toast.error(describePairProblem(r.error));
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    setBusy(true);
    try {
      setReply(await pcPair("pc_pair_cancel"));
    } finally {
      setBusy(false);
    }
  }

  const state = reply?.state;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Smartphone className="h-4 w-4" /> Pair a phone directly
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Connects your phone straight to this PC, without a cloud folder. Both screens show the same six words.
          Confirm only when the words match exactly.
        </p>

        {(!reply || state === "idle" || state === "failed") && (
          <>
            {state === "failed" && reply?.reason && (
              <p className="text-sm text-destructive">{describePairProblem(reply.reason)}</p>
            )}
            {reply && !reply.ok && reply.error && (
              <p className="text-sm text-destructive">{describePairProblem(reply.error)}</p>
            )}
            <Button onClick={start} disabled={busy}>
              {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Start pairing
            </Button>
          </>
        )}

        {state === "waiting" && (
          <div className="space-y-2">
            {addr && (
              <div className="flex flex-col items-center gap-2">
                {qrUrl && <img src={qrUrl} alt="Pairing QR code" className="h-56 w-56 rounded bg-white p-2" />}
                <p className="text-center text-sm">Scan this code with the phone. Only if scanning fails, type it: <span className="break-all font-mono text-xs">{addr}</span></p>
              </div>
            )}
            <div className="flex items-center gap-2 text-sm">
              <Loader2 className="h-4 w-4 animate-spin" /> Waiting for the phone to connect…
              <Button variant="ghost" size="sm" onClick={cancel} disabled={busy}>Cancel</Button>
          </div>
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
              <Button onClick={() => decide(true)} disabled={busy}>The codes match</Button>
              <Button variant="outline" onClick={() => decide(false)} disabled={busy}>They don't match</Button>
            </div>
          </div>
        )}

        {state === "deciding" && (
          <p className="flex items-center gap-2 text-sm">
            <Loader2 className="h-4 w-4 animate-spin" /> Finishing pairing…
          </p>
        )}

        {state === "paired" && (
          <p className="text-sm">
            Phone paired{reply?.device_id ? ` (${reply.device_id.slice(0, 8)})` : ""}. It can now sync with this PC directly.
          </p>
        )}
        <div className="space-y-2 border-t pt-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">Sync with phones</p>
            <Button size="sm" onClick={async () => { await loadVouchers(); await loadFetches(); }}>Sync now</Button>
          </div>
          <p className="text-sm text-muted-foreground">
            Phones send directly to this PC. Sync now reloads what they have sent and what they have fetched.
          </p>
        </div>
        <div className="space-y-2 border-t pt-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">Vouchers received from phones</p>
            <Button variant="ghost" size="sm" onClick={loadVouchers}>Refresh</Button>
          </div>
          {voucherError && <p className="text-sm text-destructive">{voucherError}</p>}
          {voucherNote && <p className="text-sm text-muted-foreground">{voucherNote}</p>}
          {vouchers && vouchers.length === 0 && !voucherError && (
            <p className="text-sm text-muted-foreground">None yet.</p>
          )}
          {vouchers && vouchers.some((v) => !dismissed.includes(v.draft_id) && readDirectDraft(v.payload) === null) && (
            <Button variant="outline" size="sm" onClick={hideAllWithoutForm}>
              Hide all that cannot be posted
            </Button>
          )}
          {vouchers?.filter((v) => !dismissed.includes(v.draft_id)).map((v) => {
            const postable = readDirectDraft(v.payload) !== null;
            return (
              <div key={v.draft_id} className="rounded-md border p-2 text-sm">
                <p>{v.summary || v.draft_id}</p>
                <p className="text-xs text-muted-foreground">
                  from phone {v.device_id.slice(0, 8)} · {v.state} ·{" "}
                  {postable ? "ready to post" : "cannot be posted: no voucher form"}
                </p>
                {!postable && (
                  <Button variant="ghost" size="sm" onClick={() => hideVoucher(v.draft_id)}>
                    Hide
                  </Button>
                )}
              </div>
            );
          })}
        </div>
        <div className="space-y-2 border-t pt-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">Phones that fetched books</p>
            <Button variant="ghost" size="sm" onClick={loadFetches}>Refresh</Button>
          </div>
          {fetches && fetches.length === 0 && <p className="text-sm text-muted-foreground">No phone has fetched books yet.</p>}
          {fetches && qrCompanyId && fetches.length > 0 && latestFetches.length === 0 && (
            <p className="text-sm text-muted-foreground">No phone has fetched this company's books yet.</p>
          )}
          {latestFetches.map((f) => (
            <div key={f.device_id} className="rounded-md border p-2 text-sm">
              <p>{f.device_name || "Phone"} · {companyName(f.company_id)}</p>
              <p className="text-xs text-muted-foreground">
                {new Date(f.at).toLocaleString("en-IN")} · phone {f.device_id.slice(0, 8)}
              </p>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
