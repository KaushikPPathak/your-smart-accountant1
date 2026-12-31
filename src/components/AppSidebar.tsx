import { Link, useLocation } from "@tanstack/react-router";
import {
  Settings,
  ShieldCheck,
  TrendingUp,
  TrendingDown,
  Undo2,
  ArrowLeftRight,
  Banknote,
  BookOpen,
  FileMinus,
  FilePlus,
  type LucideIcon,
} from "lucide-react";
import { useCompany } from "@/lib/company-context";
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
  { label: "Credit note", icon: FileMinus, to: "/app/vouchers/new/credit_note" },
  { label: "Debit note", icon: FilePlus, to: "/app/vouchers/new/debit_note" },
  { label: "Journal book", icon: BookOpen, to: "/app/reports/journal-book" },
];

/** A transaction card: gold icon tile, bold label, same size for every card. */
function CardTile({ card, active }: { card: PanelCard; active: boolean }) {
  const Icon = card.icon;
  return (
    <Link
      to={card.to}
      title={card.label}
      aria-label={card.label}
      className="block rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div
        className={cn(
          "flex aspect-square flex-col justify-between rounded-2xl border border-border/80 bg-card p-3 shadow-sm transition-all duration-150 hover:-translate-y-0.5 hover:border-[#F5B841] hover:shadow-md",
          active && "border-[#F5B841] ring-2 ring-[#F5B841]/60",
        )}
      >
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#F5B841] text-[#3F342C] shadow-sm">
          <Icon className="h-5 w-5" aria-hidden="true" />
        </span>
        <span className="line-clamp-2 text-sm font-semibold leading-tight text-card-foreground">{card.label}</span>
      </div>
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
  const { activeMembership } = useCompany();

  const isActive = (to: string) => location.pathname === to || location.pathname.startsWith(`${to}/`);

  return (
    <aside aria-label="Left panel" className="hidden w-[232px] shrink-0 flex-col border-r border-border bg-background text-foreground md:flex">
      <div className="border-b border-border px-4 py-4">
        <span className="block truncate text-sm font-semibold">{activeMembership?.companies?.name ?? "Company"}</span>
      </div>

      <div className="flex flex-1 flex-col gap-5 overflow-y-auto p-3">
        <section aria-label="Vouchers" className="space-y-2">
          <h2 className="px-1 text-xs font-semibold uppercase tracking-wide text-foreground/70">Transactions</h2>
          <div className="grid grid-cols-2 gap-2">
          {CARDS.map((c) => (
            <CardTile key={c.label} card={c} active={isActive(c.to)} />
          ))}
          </div>
        </section>

      </div>

      <div className="space-y-1 border-t border-border p-3">
        <FooterLink to="/app/settings" icon={Settings} label="Company settings" collapsed={collapsed} active={isActive("/app/settings")} />
        <FooterLink to="/app/settings/license" icon={ShieldCheck} label="License" collapsed={collapsed} active={isActive("/app/settings/license")} />
      </div>
    </aside>
  );
}

