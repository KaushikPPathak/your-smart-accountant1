import { Link, useLocation } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  Settings,
  ShieldCheck,
  TrendingUp,
  TrendingDown,
  Undo2,
  ArrowLeftRight,
  Banknote,
  Wallet,
  Landmark,
  type LucideIcon,
} from "lucide-react";
import { useCompany } from "@/lib/company-context";
import { Card, CardContent } from "@/components/ui/card";
import { readLedgers } from "@/lib/offline/cache-read";
import { cn } from "@/lib/utils";

/** A small card in the left panel. Cards show a name only, never an amount. */
interface PanelCard {
  label: string;
  icon: LucideIcon;
  to: string;
  search?: Record<string, string>;
}

/** The fixed cards, in the order a day's work usually runs. */
const CARDS: PanelCard[] = [
  { label: "Sales", icon: TrendingUp, to: "/app/vouchers/new/sales" },
  { label: "Purchase", icon: TrendingDown, to: "/app/vouchers/new/purchase" },
  { label: "Sales return", icon: Undo2, to: "/app/vouchers/new/credit_note" },
  { label: "Purchase return", icon: Undo2, to: "/app/vouchers/new/debit_note" },
  { label: "Receipt", icon: ArrowLeftRight, to: "/app/vouchers/new/receipt" },
  { label: "Payment", icon: Banknote, to: "/app/vouchers/new/payment" },
];

interface LedgerRow {
  id: string;
  name: string;
  type: string;
  is_deleted?: boolean;
}

function CardTile({ card, active }: { card: PanelCard; active: boolean }) {
  const Icon = card.icon;
  return (
    <Link
      to={card.to}
      search={card.search as never}
      title={card.label}
      aria-label={card.label}
      className="block rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Card className={cn("aspect-square transition-colors hover:border-primary", active && "border-primary")}>
        <CardContent className="flex h-full flex-col justify-between p-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Icon className="h-4 w-4" aria-hidden="true" />
          </span>
          <span className="line-clamp-2 text-sm font-medium leading-tight">{card.label}</span>
        </CardContent>
      </Card>
    </Link>
  );
}

/** Bottom links: company settings and licence, always visible. */
function FooterLink({ to, icon: Icon, label, collapsed, active }: { to: string; icon: LucideIcon; label: string; collapsed: boolean; active: boolean }) {
  return (
    <Link
      to={to}
      title={label}
      className={cn(
        "flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-foreground transition-colors hover:bg-accent",
        active && "bg-accent font-medium",
        collapsed && "justify-center px-0",
      )}
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      {!collapsed && <span>{label}</span>}
    </Link>
  );
}

export function AppSidebar() {
  // The panel is a fixed-width column beside the page; it does not collapse.
  const collapsed = false;
  const location = useLocation();
  const { activeCompanyId, activeMembership } = useCompany();
  const [ledgers, setLedgers] = useState<LedgerRow[]>([]);

  // Cash and bank ledgers each get their own card, so this lists them from the local cache.
  useEffect(() => {
    if (!activeCompanyId) {
      setLedgers([]);
      return;
    }
    let cancelled = false;
    readLedgers(activeCompanyId)
      .then((rows) => {
        if (!cancelled) setLedgers(rows as LedgerRow[]);
      })
      .catch(() => {
        if (!cancelled) setLedgers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeCompanyId]);

  const cashLedgers = ledgers.filter((l) => !l.is_deleted && String(l.type || "").toLowerCase() === "cash");
  const bankLedgers = ledgers.filter((l) => !l.is_deleted && String(l.type || "").toLowerCase() === "bank");

  const ledgerCards: PanelCard[] = [
    ...cashLedgers.map((l) => ({
      label: l.name,
      icon: Wallet,
      to: "/app/reports/ledger",
      search: { ledgerId: l.id },
    })),
    ...bankLedgers.map((l) => ({
      label: l.name,
      icon: Landmark,
      to: "/app/reports/ledger",
      search: { ledgerId: l.id },
    })),
  ];

  const isActive = (to: string) => location.pathname === to || location.pathname.startsWith(`${to}/`);

  return (
    <aside aria-label="Left panel" className="hidden w-[232px] shrink-0 flex-col border-r border-border bg-background text-foreground md:flex">
      <div className="border-b border-border px-4 py-4">
        <span className="block truncate text-sm font-semibold">{activeMembership?.companies?.name ?? "Company"}</span>
      </div>

      <div className="flex flex-1 flex-col gap-5 overflow-y-auto p-3">
        <section aria-label="Vouchers" className="space-y-2">
          <h2 className="px-1 text-xs font-medium text-muted-foreground">Vouchers</h2>
          <div className="grid grid-cols-2 gap-2">
          {CARDS.map((c) => (
            <CardTile key={c.label} card={c} active={isActive(c.to)} />
          ))}
          </div>
        </section>

        {ledgerCards.length > 0 && (
          <section aria-label="Cash and bank" className="space-y-2">
            <h2 className="px-1 text-xs font-medium text-muted-foreground">Cash and bank</h2>
            <div className="grid grid-cols-2 gap-2">
            {ledgerCards.map((c) => (
              <CardTile key={`${c.to}-${c.search?.ledgerId}`} card={c} active={false} />
            ))}
            </div>
          </section>
        )}
      </div>

      <div className="space-y-1 border-t border-border p-3">
        <FooterLink to="/app/settings" icon={Settings} label="Company settings" collapsed={collapsed} active={isActive("/app/settings")} />
        <FooterLink to="/app/settings/license" icon={ShieldCheck} label="License" collapsed={collapsed} active={isActive("/app/settings/license")} />
      </div>
    </aside>
  );
}

