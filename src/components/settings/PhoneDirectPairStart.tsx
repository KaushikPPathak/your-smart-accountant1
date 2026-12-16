/**
 * Opening screen: pair this phone with the PC directly. Scanning or typing the code
 * opens Settings, where the six words are checked and the pairing is confirmed.
 */
import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Smartphone, ScanLine } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { scanPcQrCode } from "@/lib/phone-scan";
import { setPendingDirectCode } from "@/lib/phone-direct-pending";

export function PhoneDirectPairStart() {
  const navigate = useNavigate();
  const [code, setCode] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function hand(c: string) {
    setPendingDirectCode(c);
    navigate({ to: "/app/settings" });
  }

  async function scan() {
    setNote(null);
    setBusy(true);
    try {
      const r = await scanPcQrCode();
      if (!r.ok) return setNote(r.error);
      hand(r.content);
    } finally {
      setBusy(false);
    }
  }

  function pairTyped() {
    const c = code.trim();
    if (!c) return setNote("Type the code shown on the PC first.");
    hand(c);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Smartphone className="h-4 w-4" /> Pair with your PC directly
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          On the PC, open the Smart Accountant app and find "Pair a phone directly". Scan the QR code shown there.
          Both screens will show six words. Confirm only when the words match.
        </p>
        <Button className="w-full" onClick={scan} disabled={busy}>
          <ScanLine className="mr-2 h-4 w-4" /> Scan the QR code on the PC
        </Button>
        <p className="text-xs text-muted-foreground">Or type the code shown on the PC:</p>
        <div className="flex gap-2">
          <Input placeholder="Code from the PC" value={code} onChange={(e) => setCode(e.target.value)} />
          <Button onClick={pairTyped} disabled={busy}>Pair</Button>
        </div>
        {note && <p className="text-destructive">{note}</p>}
      </CardContent>
    </Card>
  );
}
