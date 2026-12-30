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
import {
  Sidebar,
  SidebarContent,
  SidebarHeader,
  useSidebar,
} from "@/components/ui/sidebar";
import { useCompany } from "@/lib/company-context";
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

function CardTile({ card, collapsed, active }: { card: PanelCard; collapsed: boolean; active: boolean }) {
  const Icon = card.icon;
  return (
    <Link
      to={card.to}
      search={card.search as never}
      title={card.label}
      aria-label={card.label}
      className={cn(
        "flex min-w-0 items-center gap-2 rounded-lg border border-sidebar-border bg-sidebar-accent/40 px-2.5 py-2 text-xs font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent",
        active && "border-sidebar-primary bg-sidebar-accent",
        collapsed && "justify-center px-0",
      )}
    >
      <Icon className="h-4 w-4 shrink-0 text-sidebar-foreground/70" aria-hidden="true" />
      {!collapsed && <span className="truncate">{card.label}</span>}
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
        "flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm text-sidebar-foreground hover:bg-sidebar-accent",
        active && "bg-sidebar-accent font-medium",
        collapsed && "justify-center px-0",
      )}
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      {!collapsed && <span>{label}</span>}
    </Link>
  );
}

export function AppSidebar() {
  const { state } = useSidebar();
  const collapsed = state === "collapsed";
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
    <Sidebar collapsible="icon">
      <SidebarHeader className="border-b border-sidebar-border px-3 py-3">
        {!collapsed ? (
          <div className="flex flex-col">
            <span className="truncate text-sm font-semibold text-sidebar-foreground">
              {activeMembership?.companies?.name ?? "Company"}
            </span>
            <span className="text-[11px] text-sidebar-foreground/60">
              {activeMembership?.companies?.financial_year_start
                ? `FY ${String(activeMembership.companies.financial_year_start).slice(0, 4)}-${String(Number(String(activeMembership.companies.financial_year_start).slice(0, 4)) + 1).slice(2)}`
                : "Financial year not set"}
            </span>
          </div>
        ) : (
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-accent text-sm font-bold text-accent-foreground">
            म
          </div>
        )}
      </SidebarHeader>

      <SidebarContent className="gap-0">
        <div className="space-y-3 p-2">
          <section aria-label="Vouchers" className={cn("grid gap-1.5", collapsed ? "grid-cols-1" : "grid-cols-2")}>
            {CARDS.map((c) => (
              <CardTile key={c.label} card={c} collapsed={collapsed} active={isActive(c.to)} />
            ))}
          </section>

          {ledgerCards.length > 0 && (
            <section aria-label="Cash and bank" className={cn("grid gap-1.5", collapsed ? "grid-cols-1" : "grid-cols-2")}>
              {ledgerCards.map((c) => (
                <CardTile key={`${c.to}-${c.search?.ledgerId}`} card={c} collapsed={collapsed} active={false} />
              ))}
            </section>
          )}
        </div>

        <div className="mt-auto space-y-0.5 border-t border-sidebar-border p-2">
          <FooterLink to="/app/settings" icon={Settings} label="Company settings" collapsed={collapsed} active={isActive("/app/settings")} />
          <FooterLink to="/app/settings/license" icon={ShieldCheck} label="License" collapsed={collapsed} active={isActive("/app/settings/license")} />
        </div>
      </SidebarContent>
    </Sidebar>
  );
}

