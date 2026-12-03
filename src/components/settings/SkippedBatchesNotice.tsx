// Shows batches from a phone that this PC cannot read with its current key,
// and lets the user read them with the recovery copy of the older key.

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useCompany } from "@/lib/company-context";
import {
  DRAFTS_CHANGED,
  listSkippedBatches,
  recoverSkippedBatches,
  type SkippedBatch,
} from "@/lib/sync/phone-drafts";

const errorText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong");

export function SkippedBatchesNotice() {
  const { activeCompanyId } = useCompany();
  const [skipped, setSkipped] = useState<SkippedBatch[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const read = () => setSkipped(activeCompanyId ? listSkippedBatches(activeCompanyId) : []);
    read();
    window.addEventListener(DRAFTS_CHANGED, read);
    return () => window.removeEventListener(DRAFTS_CHANGED, read);
  }, [activeCompanyId]);

  if (!activeCompanyId || skipped.length === 0) return null;
  const companyId = activeCompanyId;

  const recover = async () => {
    setBusy(true);
    try {
      const r = await recoverSkippedBatches(companyId);
      const parts = [
        r.recovered > 0 ? `Read ${r.recovered} older batch${r.recovered === 1 ? "" : "es"} (${r.drafts} draft${r.drafts === 1 ? "" : "s"}).` : "",
        r.stillUnreadable > 0 ? `${r.stillUnreadable} still cannot be read.` : "",
        r.missing > 0 ? `${r.missing} no longer in the cloud folder.` : "",
      ].filter(Boolean);
      toast.success(parts.join(" ") || "Nothing to read.");
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 rounded-md border border-amber-500 p-3 text-amber-600">
      <p>
        {skipped.length} batch{skipped.length === 1 ? "" : "es"} from a phone could not be read with this
        computer&apos;s current key. The drafts in them are not on this PC.
      </p>
      <ul className="list-disc pl-5">
        {skipped.map((b) => (
          <li key={`${b.sender}:${b.batch}`}>
            Batch {b.batch} from phone ending {b.sender.slice(-4)}, noticed {new Date(b.skippedAt).toLocaleString()}
          </li>
        ))}
      </ul>
      <p className="text-xs">
        Read them with the recovery copy of the older key, which is stored in your cloud folder. Drafts with an ID
        already on this PC are not added twice.
      </p>
      <Button size="sm" variant="outline" disabled={busy} onClick={recover}>
        Read with recovery file
      </Button>
    </div>
  );
}
