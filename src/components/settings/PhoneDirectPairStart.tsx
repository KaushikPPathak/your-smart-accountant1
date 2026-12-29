/**
 * Opening screen: pair this phone with the PC directly, or restore the books copy kept in
 * Downloads (after a reinstall). Pairing runs right here (no navigation), so the scan
 * result and the six-word check stay on this screen.
 */
import { useState } from "react";
import { Smartphone } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { PhoneDirectPairFlow } from "@/components/settings/PhoneDirectPairFlow";
import { useCompany } from "@/lib/company-context";
import { ensurePhoneCompany } from "@/lib/sync/phone-company";
import { applyPcBooksToCache } from "@/lib/sync/pc-books-cache";
import { restoreBooksFromText } from "@/lib/sync/phone-copy";
import { pickFileNative, readAbsoluteTextFileNative } from "@/lib/native-bridge";

export function PhoneDirectPairStart() {
  const { refresh } = useCompany();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  async function restoreCopy() {
    setNote(null);
    const picked = await pickFileNative(undefined, [{ name: "Books copy", extensions: ["json"] }]);
    if (!picked.ok || !picked.path) {
      if (picked.error !== "cancelled") setNote(picked.error ?? "Could not open the file chooser.");
      return;
    }
    setBusy(true);
    try {
      const read = await readAbsoluteTextFileNative(picked.path);
      if (!read.ok || !read.text) return setNote("Could not read that file. Choose the Smart Accountant copy from Downloads.");
      // Name the company and the file before anything is replaced.
      let copyName = "Company";
      let copyDate = "an unknown date";
      try {
        const parsed = JSON.parse(read.text) as { company?: { name?: unknown }; exported_at?: unknown };
        if (typeof parsed.company?.name === "string") copyName = parsed.company.name;
        if (typeof parsed.exported_at === "string" && !Number.isNaN(Date.parse(parsed.exported_at))) {
          copyDate = new Date(parsed.exported_at).toLocaleString();
        }
      } catch {
        /* restoreBooksFromText reports the bad file */
      }
      const fileName = picked.path.split(/[\\/]/).pop() ?? "the copy";
      const sure = window.confirm(
        `Restore "${copyName}" from ${fileName}?\nCopy made: ${copyDate}\n\nThis replaces this phone's saved books for "${copyName}" with the copy. Cancel to keep what this phone has.`,
      );
      if (!sure) return setNote("Restore cancelled. Nothing was changed.");
      const r = await restoreBooksFromText(read.text);
      if (!r.ok || !r.companyId) return setNote(r.error ?? "This file is not a Smart Accountant books copy.");
      await ensurePhoneCompany(r.companyId, r.companyName ?? "Company");
      // Ask the PC for the newest books on the next sync, not the copy's version.
      for (const key of [r.companyId, `${r.companyId}-current`]) {
        try {
          localStorage.removeItem(`ym_pc_version:${key}`);
        } catch {
          /* storage unavailable: the next sync checks anyway */
        }
      }
      const applied = await applyPcBooksToCache(r.companyId, read.text);
      const msg = applied.applied
        ? `${r.companyName ?? "Company"} books restored from the copy.`
        : "This phone already has cloud data for this company, so the copy was kept aside.";
      setNote(msg);
      toast.success(msg);
      await refresh();
    } catch {
      setNote("Could not restore the books.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Smartphone className="h-4 w-4" /> Pair with your PC directly
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <PhoneDirectPairFlow />
        <div className="space-y-2 border-t pt-3">
          <p className="text-sm font-medium">Restore books from a Downloads copy</p>
          <p className="text-xs text-muted-foreground">
            After a reinstall, pick the "Smart Accountant - &lt;company&gt;.json" file from Downloads to bring its books back
            . No storage permission is needed: you choose the file. Keep that file in Downloads: the app never deletes it,
            but deleting it in the Files app removes the copy, and an uninstall does not.
          </p>
          <Button variant="outline" onClick={restoreCopy} disabled={busy}>Choose a copy from Downloads</Button>
          {note && <p className="text-sm text-muted-foreground">{note}</p>}
        </div>
      </CardContent>
    </Card>
  );
}
