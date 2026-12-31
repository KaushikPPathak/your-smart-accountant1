import { memo, useEffect, useRef } from "react";
import { Pencil, Trash2, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { TableCell, TableRow } from "@/components/ui/table";
import { Combo } from "@/components/vouchers/Combo";
import { LedgerBalanceChip } from "@/components/vouchers/LedgerBalanceChip";
import { useFocusHints } from "./FocusHints";

export interface EntryRowData {
  id: string;
  ledger_id: string;
  debit?: string;
  credit?: string;
  amount?: string;
  narration: string;
}

interface LedgerOpt { id: string; name: string; type: string }

/** Keep digits and one decimal point, so "100.10" can be typed directly (no spinner arrows). */
const cleanDecimal = (value: string) => {
  const cleaned = value.replace(/[^0-9.]/g, "");
  const [first, ...rest] = cleaned.split(".");
  return rest.length ? `${first}.${rest.join("")}` : first;
};

interface BalanceInfo { paise: number }

interface CommonProps {
  idx: number;
  row: EntryRowData;
  ledgerOptions: LedgerOpt[];
  balance?: BalanceInfo;
  canDelete: boolean;
  onCommit: (idx: number, patch: Partial<EntryRowData>) => void;
  onFocusRow: (idx: number) => void;
  onDelete: (idx: number) => void;
  onAddLedger: (idx: number) => void;
  onEditLedger: (idx: number, ledgerId: string) => void;
}

interface DoubleProps extends CommonProps { mode: "double" }
interface SimpleProps extends CommonProps { mode: "simple" }

type Props = DoubleProps | SimpleProps;

function EntryRowImpl(props: Props) {
  const { idx, row, ledgerOptions, balance, canDelete, onCommit, onFocusRow, onDelete, onAddLedger, onEditLedger, mode } = props;
  const { setHints, clearHints } = useFocusHints();
  const zone = "entry-row";
  const handleFocus = () => {
    onFocusRow(idx);
    setHints(zone, [
      "Enter: next",
      "F3: new ledger",
      "Shift+F3: edit ledger",
      "Ctrl+D: delete row",
      "Ctrl+R: recall narration",
      "Ctrl+S: accept",
    ]);
  };
  const handleBlur = () => clearHints(zone);

  const dRef = useRef<HTMLInputElement | null>(null);
  const cRef = useRef<HTMLInputElement | null>(null);
  const aRef = useRef<HTMLInputElement | null>(null);
  const nRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    // Sync uncontrolled inputs when props change, but never stomp the field
    // the user is currently typing in. Lets auto-mirror (debit → credit on
    // the counterpart row) reflect in the DOM.
    const active = document.activeElement;
    if (dRef.current && active !== dRef.current) dRef.current.value = row.debit ?? "";
    if (cRef.current && active !== cRef.current) cRef.current.value = row.credit ?? "";
    if (aRef.current && active !== aRef.current) aRef.current.value = row.amount ?? "";
    if (nRef.current && active !== nRef.current) nRef.current.value = row.narration ?? "";
  }, [row.id, row.debit, row.credit, row.amount, row.narration]);

  return (
    <TableRow onFocusCapture={handleFocus} onBlurCapture={handleBlur} onClick={() => onFocusRow(idx)}>
      <TableCell className="e-ledger" data-label="Account">
        <div className="flex gap-1">
          <Combo
            className="flex-1"
            value={row.ledger_id}
            onChange={(v) => { onFocusRow(idx); onCommit(idx, { ledger_id: v }); }}
            options={ledgerOptions.map((lg) => ({ value: lg.id, label: lg.name, hint: lg.type }))}
            placeholder="Select ledger"
            emptyText="No ledgers — Alt+C to create"
            onCreate={() => onAddLedger(idx)}
            createLabel="New ledger"
          />
          <button
            type="button"
            className="inline-flex h-9 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-foreground hover:bg-muted hover:underline"
            title="New ledger (F3)"
            onClick={() => onAddLedger(idx)}
          >
            <UserPlus className="h-3.5 w-3.5" aria-hidden="true" /> New
          </button>
          {row.ledger_id && (
            <Button type="button" variant="ghost" size="icon" className="h-12 w-12 sm:h-9 sm:w-9 shrink-0" title="Edit ledger (Shift+F3)" onClick={() => onEditLedger(idx, row.ledger_id)}>
              <Pencil className="h-4 w-4" />
            </Button>
          )}
        </div>
        {row.ledger_id && (
          <div className="mt-1">
            <LedgerBalanceChip ledgerId={row.ledger_id} prefix="Bal" compact />
          </div>
        )}
      </TableCell>
      {mode === "simple" ? (
        <TableCell className="e-amt" data-label="Amount">
          <Input
            ref={aRef}
            className="h-12 sm:h-9 text-right font-mono"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            maxLength={14}
            onFocus={(e) => e.currentTarget.select()}
            defaultValue={row.amount ?? ""}
            onBlur={(e) => onCommit(idx, { amount: cleanDecimal(e.target.value) })}
          />
        </TableCell>
      ) : (
        <>
          <TableCell className="e-amt" data-label="Debit">
            <Input
              ref={dRef}
              className="h-12 sm:h-9 text-right font-mono"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              maxLength={14}
              onFocus={(e) => e.currentTarget.select()}
              defaultValue={row.debit ?? ""}
              onBlur={(e) => {
                const v = cleanDecimal(e.target.value);
                onCommit(idx, { debit: v, ...(v ? { credit: "" } : {}) });
              }}
            />
          </TableCell>
          <TableCell className="e-cr" data-label="Credit">
            <Input
              ref={cRef}
              className="h-12 sm:h-9 text-right font-mono"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              maxLength={14}
              onFocus={(e) => e.currentTarget.select()}
              defaultValue={row.credit ?? ""}
              onBlur={(e) => {
                const v = cleanDecimal(e.target.value);
                onCommit(idx, { credit: v, ...(v ? { debit: "" } : {}) });
              }}
            />
          </TableCell>
        </>
      )}
      <TableCell className="e-narr" data-label="Narration">
        <Input
          ref={nRef}
          className="h-12 sm:h-9"
          defaultValue={row.narration}
          onBlur={(e) => onCommit(idx, { narration: e.target.value })}
        />
      </TableCell>
      <TableCell className="e-del">
        <Button variant="ghost" size="icon" onClick={() => onDelete(idx)} disabled={!canDelete} title="Delete row (Ctrl+D)">
          <Trash2 className="h-4 w-4" />
        </Button>
      </TableCell>
    </TableRow>
  );
}

export const EntryRow = memo(EntryRowImpl, (prev, next) => {
  return (
    prev.idx === next.idx &&
    prev.row === next.row &&
    prev.balance === next.balance &&
    prev.ledgerOptions === next.ledgerOptions &&
    prev.canDelete === next.canDelete &&
    prev.mode === next.mode
  );
});
