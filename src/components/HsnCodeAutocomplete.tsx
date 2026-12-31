import { useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { usePhone } from "@/hooks/use-phone";
import { closestHeadingFor, suggestHsn, type HsnRecord } from "@/services/hsnService";
import { taxFreeLabel } from "@/lib/gst/exempt-goods";

interface Props {
  value: string;
  onChange: (next: string) => void;
  onResolved?: (rec: HsnRecord) => void;
  id?: string;
  placeholder?: string;
  className?: string;
  /** When the HSN field is empty, suggest by this hint (e.g. the item name). */
  nameHint?: string;
}

/**
 * Reusable HSN/SAC autocomplete bound to the local SQLite hsn_master table.
 * Shows a prefix-match dropdown after 2 characters so users can browse common
 * chapter heads (e.g. "48" → all paper codes including 4802).
 * When `nameHint` is provided and the field is empty, suggestions come from
 * the hint — so typing "rice" in Item Name surfaces matching HSN codes.
 */
export function HsnCodeAutocomplete({
  value, onChange, onResolved, id, placeholder = "Type code or name (e.g. 'rice')…", className, nameHint,
}: Props) {
  const [suggestions, setSuggestions] = useState<HsnRecord[]>([]);
  const [open, setOpen] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  // On phones the list sits in the page flow under the field: a floating
  // dropdown inside a scrolled dialog or behind the on-screen keyboard was not
  // reliably visible or tappable on Android.
  const phone = usePhone();

  useEffect(() => {
    const typed = (value || "").trim();
    const hint = (nameHint || "").trim();
    const q = typed.length >= 2 ? typed : (hint.length >= 2 ? hint : "");
    if (!q) {
      setSuggestions([]);
      setNotFound(false);
      return;
    }
    let cancelled = false;
    const t = window.setTimeout(async () => {
      try {
        const rows = await suggestHsn(q, 40);
        if (cancelled) return;
        setSuggestions(rows);
        setNotFound(rows.length === 0 && typed.length >= 4);
      } catch {
        if (!cancelled) {
          setSuggestions([]);
          setNotFound(true);
        }
      }
    }, 80);
    return () => { cancelled = true; window.clearTimeout(t); };
  }, [value, nameHint]);

  // Close on outside click
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, []);

  const pick = (rec: HsnRecord) => {
    // Strip the internal "_PP" variant marker used to distinguish
    // pre-packaged & labelled rows that share a base HSN with the loose form.
    const cleanCode = rec.hsn_code.replace(/_PP$/i, "");
    onChange(cleanCode);
    // Catalog-only codes carry no verified rate, so they never fill the GST rate.
    if (!rec.catalog_only) onResolved?.({ ...rec, hsn_code: cleanCode });
    setOpen(false);
  };

  return (
    <div ref={containerRef} className={`relative ${className ?? ""}`}>
      <Input
        id={id}
        value={value}
        onChange={(e) => { onChange(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        maxLength={40}
        placeholder={placeholder}
        autoComplete="off"
        onKeyDown={(e) => {
          if (e.key === "Enter" && open && suggestions.length > 0) {
            e.preventDefault();
            e.stopPropagation();
            pick(suggestions[0]);
          }
        }}
      />
      {open && suggestions.length > 0 && (
        <div
          className={`${phone ? "mt-1" : "absolute z-50 left-0 mt-1 w-[min(640px,92vw)]"} overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-xl`}
        >
          <div className="flex items-center justify-between border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
            <span>{suggestions.length >= 40 ? "First 40 matches. Type more to narrow." : `${suggestions.length} matches`}</span>
            <span>Click to choose · Enter picks the first</span>
          </div>
          <div className={`${phone ? "" : "max-h-[360px]"} overflow-y-auto`}>
            {suggestions.map((rec) => {
              const rate = rec.is_exempt ? 0 : (rec.igst_rate || rec.cgst_rate + rec.sgst_rate);
              const rateLabel = rec.catalog_only
                ? "Rate not confirmed"
                : rate === 0
                  ? taxFreeLabel(rec.hsn_code)
                  : `GST ${rate}%`;
              return (
                <button
                  key={rec.hsn_code}
                  type="button"
                  // pointerdown covers touch (Android) and mouse; preventDefault keeps focus in the field.
                  onPointerDown={(e) => { e.preventDefault(); pick(rec); }}
                  className={`w-full text-left px-3 hover:bg-accent hover:text-accent-foreground border-b last:border-0 flex flex-col gap-1 ${phone ? "min-h-12 py-2.5" : "py-2.5"}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <span className="font-mono text-sm font-semibold">{rec.hsn_code.replace(/_PP$/i, "")}</span>
                    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${rec.catalog_only ? "bg-warning/20 text-warning-foreground" : "bg-muted text-muted-foreground"}`}>
                      {rateLabel}
                    </span>
                  </div>
                  <span className="whitespace-normal break-words text-sm leading-snug text-muted-foreground">{rec.description}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {notFound && !open && (() => {
        const typed = (value || "").trim();
        const heading = closestHeadingFor(typed);
        const rate = heading ? (heading.is_exempt ? 0 : (heading.igst_rate || heading.cgst_rate + heading.sgst_rate)) : 0;
        return (
          <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
            {heading ? (
              <>
                {typed} is not in the built-in list. Closest heading: <b>{heading.hsn_code}</b> — {heading.description}
                {rate === 0 ? ` (${taxFreeLabel(heading.hsn_code)})` : ` (GST ${rate}%)`}. You can keep this code.
              </>
            ) : (
              <>HSN code {typed} is not in the built-in list. You can keep this code.</>
            )}
          </p>
        );
      })()}
    </div>
  );
}
