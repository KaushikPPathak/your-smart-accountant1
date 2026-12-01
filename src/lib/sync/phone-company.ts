// Creates the paired company on this phone, using the PC's company ID and
// name from the pairing code. Local-only: the phone never writes to the cloud
// for this. Books arrive through sync; the company settings are sent later.

import { offlineDb } from "@/lib/offline/db";
import { forgetTombstones } from "@/lib/recovery/tombstones";

export async function ensurePhoneCompany(companyId: string, name: string): Promise<void> {
  const label = name.trim() || "Company";
  // A company deleted earlier with the same name must not hide the paired one.
  await forgetTombstones(companyId, label);
  const existing = await offlineDb.companies.get(companyId);
  if (existing) {
    if (existing.name !== label && name.trim()) {
      await offlineDb.companies.update(companyId, { name: label });
    }
    return;
  }
  await offlineDb.companies.put({ id: companyId, name: label, has_password: false, account_id: "local-user" });
  await offlineDb.cache_companies.put({
    id: companyId,
    name: label,
    company_id: companyId,
    updated_at: new Date().toISOString(),
    is_synced: true,
  });
}
