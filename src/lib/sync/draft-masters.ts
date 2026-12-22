// Masters (party ledger and items) that a phone bill refers to. The phone's ids
// exist only on the phone, so each bill also carries the names and tax details.
// The PC matches them to its own masters by id, then by name, and creates any
// that are missing. Only the matching is pure here, so it can be tested directly.

export interface MasterParty {
  id: string;
  name: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type: any;
  gstin: string | null;
  state_code: string | null;
}

export interface MasterItem {
  id: string;
  name: string;
  unit: string;
  gst_rate: number;
  hsn_code: string | null;
}

export interface DraftMasters {
  party: MasterParty | null;
  items: MasterItem[];
}

export interface PcMasterSets {
  ledgers: Array<{ id: string; name: string }>;
  items: Array<{ id: string; name: string }>;
}

export interface MasterPlan {
  /** The PC party id to use, or null when the bill has no party. */
  partyId: string | null;
  /** A party to create on the PC, when no match exists. */
  createParty: MasterParty | null;
  /** Phone item id -> PC item id, for items that already exist. */
  existingItemIds: Record<string, string>;
  /** Items to create on the PC, each once, keyed by the phone item id. */
  createItems: MasterItem[];
}

const norm = (s: string) => s.trim().toLowerCase();

/** Build the masters block for a bill from the phone's party and item records. */
export function buildDraftMasters(party: MasterParty | null, items: MasterItem[]): DraftMasters {
  const seen = new Set<string>();
  const unique: MasterItem[] = [];
  for (const it of items) {
    if (!it.id || seen.has(it.id)) continue;
    seen.add(it.id);
    unique.push(it);
  }
  return { party, items: unique };
}

/** Decide which PC masters the bill uses, and which must be created. Pure. */
export function planMasterMapping(
  masters: DraftMasters | undefined,
  phonePartyId: string | null,
  pc: PcMasterSets,
): MasterPlan {
  const plan: MasterPlan = { partyId: phonePartyId, createParty: null, existingItemIds: {}, createItems: [] };
  if (!masters) return plan;

  if (phonePartyId) {
    if (pc.ledgers.some((l) => l.id === phonePartyId)) {
      plan.partyId = phonePartyId;
    } else if (masters.party) {
      const byName = pc.ledgers.find((l) => norm(l.name) === norm(masters.party!.name));
      if (byName) plan.partyId = byName.id;
      else {
        plan.createParty = masters.party;
        plan.partyId = null;
      }
    }
  }

  for (const it of masters.items) {
    if (pc.items.some((p) => p.id === it.id)) {
      plan.existingItemIds[it.id] = it.id;
      continue;
    }
    const byName = pc.items.find((p) => norm(p.name) === norm(it.name));
    if (byName) plan.existingItemIds[it.id] = byName.id;
    else plan.createItems.push(it);
  }
  return plan;
}

/** Rewrite a snapshot's party and line item ids using the created or matched PC ids. */
export function rewriteSnapIds(
  snap: Record<string, unknown>,
  partyId: string | null,
  itemIds: Record<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...snap, partyId: partyId ?? snap.partyId };
  const lines = Array.isArray(snap.lines) ? (snap.lines as Array<{ l?: { item_id?: string } }>) : [];
  out.lines = lines.map((line) => {
    const phoneId = line?.l?.item_id;
    if (!phoneId || !itemIds[phoneId]) return line;
    return { ...line, l: { ...line.l, item_id: itemIds[phoneId] } };
  });
  return out;
}

/**
 * Apply a plan: create the missing masters, then rewrite the snapshot's ids.
 * The creators are passed in so this can be tested without a database.
 */
export async function resolveDraftMasters(
  snap: Record<string, unknown>,
  masters: DraftMasters | undefined,
  pc: PcMasterSets,
  create: {
    party: (p: MasterParty) => Promise<string>;
    item: (i: MasterItem) => Promise<string>;
  },
): Promise<Record<string, unknown>> {
  const phonePartyId = typeof snap.partyId === "string" && snap.partyId ? snap.partyId : null;
  const plan = planMasterMapping(masters, phonePartyId, pc);
  let partyId = plan.partyId;
  if (plan.createParty) partyId = await create.party(plan.createParty);
  const itemIds = { ...plan.existingItemIds };
  for (const it of plan.createItems) itemIds[it.id] = await create.item(it);
  return rewriteSnapIds(snap, partyId, itemIds);
}
