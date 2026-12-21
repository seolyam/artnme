"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, useCallback } from "react";
import { motion } from "framer-motion";
import { cn } from "@/lib/utils";
import {
  LayoutDashboard,
  KanbanSquare,
  Users,
  Trash2,
  LogOut,
  Menu,
  Plus,
  ExternalLink,
  BarChart3,
  Search,
  Tags,
  UserCog,
  Sparkles,
  Activity,
} from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { ThemeToggle } from "@/components/theme-toggle";
import { logout } from "@/app/actions/auth";
import { OPEN_PALETTE_EVENT } from "@/components/dashboard/command-palette";
import { initials } from "@/lib/order-status";
import { AlertsToggle } from "@/components/dashboard/live-updates";
import { StaffGuideButton } from "@/components/dashboard/staff-guide";
import { InstallAppButton } from "@/components/dashboard/pwa";

export type SidebarUser = { fullName: string; role: string; /** AI features on (shows Ask the shop). */ ai?: boolean };

const navItems = [
  { label: "Command center", href: "/dashboard", icon: LayoutDashboard },
  { label: "Orders board", href: "/dashboard/orders", icon: KanbanSquare, badge: true },
  { label: "Customers", href: "/dashboard/customers", icon: Users },
  { label: "Reports", href: "/dashboard/reports", icon: BarChart3 },
  { label: "Price list", href: "/dashboard/prices", icon: Tags },
  { label: "Ask the shop", href: "/dashboard/assistant", icon: Sparkles, aiOnly: true },
  // Not prefetched: the page calls the Supabase admin API, so only load it on a real visit.
  { label: "Staff", href: "/dashboard/staff", icon: UserCog, adminOnly: true, prefetch: false },
  { label: "Trash", href: "/dashboard/orders/trash", icon: Trash2, adminOnly: true },
  { label: "AI usage", href: "/dashboard/ai", icon: Activity, adminOnly: true, aiOnly: true },
];

function isActive(pathname: string, href: string) {
  if (href === "/dashboard") return pathname === href;
  if (href === "/dashboard/orders") {
    return pathname.startsWith(href) && !pathname.startsWith("/dashboard/orders/trash");
  }
  return pathname.startsWith(href);
}

function NavLinks({
  onNavigate,
  webQuotes,
  layoutGroup,
  isAdmin,
  ai = false,
}: {
  onNavigate?: () => void;
  webQuotes: number;
  layoutGroup: string;
  isAdmin: boolean;
  ai?: boolean;
}) {
  const pathname = usePathname();

  return (
    <nav aria-label="Dashboard" className="flex-1 space-y-0.5 px-3 py-4">
      <button
        type="button"
        onClick={() => {
          onNavigate?.();
          window.dispatchEvent(new Event(OPEN_PALETTE_EVENT));
        }}
        className="mb-3 flex min-h-10 w-full items-center gap-3 border border-outline-variant/50 px-3.5 text-sm text-on-surface-variant transition-colors hover:border-on-surface-variant hover:text-on-surface"
      >
        <Search className="h-4 w-4" />
        Search
        <kbd className="spec ml-auto text-[10px]">Ctrl K</kbd>
      </button>
      {navItems.filter((item) => (!item.adminOnly || isAdmin) && (!item.aiOnly || ai)).map((item) => {
        const active = isActive(pathname, item.href);

        return (
          <Link
            key={item.href}
            href={item.href}
            prefetch={"prefetch" in item ? item.prefetch : true}
            onClick={onNavigate}
            aria-current={active ? "page" : undefined}
            className={cn(
              "group relative flex min-h-11 items-center gap-3 px-3.5 text-sm font-semibold transition-colors",
              active ? "text-on-surface" : "text-on-surface-variant hover:text-on-surface",
            )}
          >
            {active && (
              <motion.span
                layoutId={`${layoutGroup}-active`}
                className="absolute inset-0 bg-surface-container-high"
                transition={{ type: "spring", stiffness: 420, damping: 38 }}
              >
                <span className="absolute bottom-1.5 left-0 top-1.5 w-[3px] bg-brand" />
              </motion.span>
            )}
            <item.icon
              className={cn(
                "relative h-4 w-4 shrink-0 transition-colors",
                active ? "text-brand" : "group-hover:text-on-surface",
              )}
            />
            <span className="relative truncate">{item.label}</span>
            {item.badge && webQuotes > 0 && (
              <span className="spec relative ml-auto bg-brand px-1.5 py-0.5 text-[10px] tracking-[0.08em] text-white">
                {webQuotes} new
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}

function SignOut() {
  return (
    <form action={logout}>
      <button
        type="submit"
        className="flex min-h-11 w-full items-center gap-3 px-3.5 text-sm text-on-surface-variant transition-colors hover:text-accent-ink"
      >
        <LogOut className="h-4 w-4" />
        Sign out
      </button>
    </form>
  );
}

function Account({ user, onNavigate }: { user: SidebarUser; onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <Link
      href="/dashboard/account"
      onClick={onNavigate}
      aria-current={pathname === "/dashboard/account" ? "page" : undefined}
      className="flex min-h-12 items-center gap-3 px-3.5 transition-colors hover:bg-surface-container-high"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center bg-on-surface font-headline text-[11px] font-bold text-surface">
        {initials(user.fullName)}
      </span>
      <span className="min-w-0">
        <span className="block truncate text-sm font-semibold">{user.fullName}</span>
        <span className="spec block text-[10px] text-on-surface-variant">{user.role}</span>
      </span>
    </Link>
  );
}

function Brand() {
  return (
    <div className="flex items-center gap-3 border-b border-outline-variant/30 px-5 py-5">
      <img src="/images/art-n-me-logo.jpg" alt="" className="h-10 w-10 object-cover" />
      <div className="flex flex-col">
        <span className="font-headline text-lg font-bold uppercase leading-tight tracking-tight">
          Art &apos;n Me
        </span>
        <span className="spec text-[10px] text-on-surface-variant">Staff portal</span>
      </div>
    </div>
  );
}

function DesktopSidebar({ webQuotes, user, pushKey }: { webQuotes: number; user: SidebarUser; pushKey?: string | null }) {
  return (
    <aside className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col border-r border-outline-variant/30 bg-surface-container-lowest md:flex print:hidden">
      <Brand />
      <NavLinks webQuotes={webQuotes} layoutGroup="desktop" isAdmin={user.role === "admin"} ai={user.ai} />
      <div className="space-y-1 border-t border-outline-variant/30 px-3 py-4">
        <Account user={user} />
        <AlertsToggle pushKey={pushKey} />
        <InstallAppButton />
        <StaffGuideButton />
        <Link
          href="/"
          className="flex min-h-11 items-center gap-3 px-3.5 text-sm text-on-surface-variant transition-colors hover:text-on-surface"
        >
          <ExternalLink className="h-4 w-4" />
          View public site
        </Link>
        <SignOut />
        <div className="flex items-center justify-between px-3.5 pt-2">
          <span className="spec text-[10px] text-on-surface-variant">Theme</span>
          <ThemeToggle />
        </div>
      </div>
    </aside>
  );
}

/** Phone top bar: brand, search and theme. Navigation lives in the bottom tab bar. */
function MobileHeader() {
  return (
    <header className="sticky top-0 z-40 flex items-center justify-between border-b border-outline-variant/30 bg-surface-container-lowest px-4 py-2.5 md:hidden print:hidden">
      <div className="flex items-center gap-2.5">
        <img src="/images/art-n-me-logo.jpg" alt="" className="h-8 w-8 object-cover" />
        <span className="font-headline text-base font-bold uppercase tracking-tight">
          Art &apos;n Me
        </span>
      </div>

      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-label="Search"
          onClick={() => window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))}
          className="flex h-11 w-11 items-center justify-center"
        >
          <Search className="h-5 w-5" />
        </button>
        <ThemeToggle />
      </div>
    </header>
  );
}

const tabs = [
  { label: "Home", href: "/dashboard", icon: LayoutDashboard },
  { label: "Orders", href: "/dashboard/orders", icon: KanbanSquare },
  { label: "New order", href: "/dashboard/orders/new", icon: Plus, primary: true },
  { label: "Customers", href: "/dashboard/customers", icon: Users },
];

function tabActive(pathname: string, href: string) {
  if (href === "/dashboard/orders/new") return pathname === href;
  if (href === "/dashboard/orders") return isActive(pathname, href) && pathname !== "/dashboard/orders/new";
  return isActive(pathname, href);
}

/**
 * Phone bottom tab bar: the four screens staff use most, one thumb away, and
 * "More" for the full menu. order-last puts it under <main> in the layout's
 * column, so it never covers the page.
 */
function MobileTabBar({ webQuotes, user, pushKey }: { webQuotes: number; user: SidebarUser; pushKey?: string | null }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const closeSheet = useCallback(() => setOpen(false), []);

  return (
    <nav
      aria-label="Quick links"
      className="order-last grid shrink-0 grid-cols-5 border-t border-outline-variant/30 bg-surface-container-lowest pb-[env(safe-area-inset-bottom)] md:hidden print:hidden"
    >
      {tabs.map((tab) => {
        const active = tabActive(pathname, tab.href);
        return (
          <Link
            key={tab.href}
            href={tab.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "relative flex min-h-16 flex-col items-center justify-center gap-1 text-xs font-semibold",
              active ? "text-on-surface" : "text-on-surface-variant",
            )}
          >
            {active && !tab.primary && <span className="absolute inset-x-4 top-0 h-[3px] bg-brand" />}
            {tab.primary ? (
              <span className="flex h-8 w-8 items-center justify-center bg-brand text-white">
                <tab.icon className="h-5 w-5" />
              </span>
            ) : (
              // Same 32px slot as the New order box, so the labels line up.
              <span className="flex h-8 items-center">
                <tab.icon className={cn("h-5 w-5", active && "text-brand")} />
              </span>
            )}
            <span className="truncate">{tab.label}</span>
            {tab.href === "/dashboard/orders" && webQuotes > 0 && (
              <span className="spec absolute right-2 top-1.5 min-w-5 bg-brand px-1 text-center text-[10px] text-white">
                {webQuotes}
              </span>
            )}
          </Link>
        );
      })}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <button
            type="button"
            className="flex min-h-16 flex-col items-center justify-center gap-1 text-xs font-semibold text-on-surface-variant"
          >
            <span className="flex h-8 items-center">
              <Menu className="h-5 w-5" />
            </span>
            More
          </button>
        </SheetTrigger>
        <SheetContent side="left" className="w-72 bg-surface-container-lowest p-0">
            <SheetHeader className="border-b border-outline-variant/30 px-5 py-5">
              <SheetTitle className="flex items-center gap-2.5 font-headline text-lg uppercase tracking-tight">
                <img src="/images/art-n-me-logo.jpg" alt="" className="h-8 w-8 object-cover" />
                Art &apos;n Me
              </SheetTitle>
            </SheetHeader>
            <div className="flex flex-1 flex-col">
              <NavLinks
                onNavigate={closeSheet}
                webQuotes={webQuotes}
                layoutGroup="mobile"
                isAdmin={user.role === "admin"} ai={user.ai}
              />
              <div className="border-t border-outline-variant/30 px-3 py-4">
                <Account user={user} onNavigate={closeSheet} />
                <AlertsToggle pushKey={pushKey} />
                <InstallAppButton onNavigate={closeSheet} />
                <StaffGuideButton onNavigate={closeSheet} />
                <SignOut />
              </div>
            </div>
          </SheetContent>
      </Sheet>
    </nav>
  );
}

export function SidebarNav({
  webQuotes = 0,
  user,
  pushKey,
}: {
  webQuotes?: number;
  user: SidebarUser;
  /** VAPID public key when phone push alerts are set up. */
  pushKey?: string | null;
}) {
  return (
    <>
      <DesktopSidebar webQuotes={webQuotes} user={user} pushKey={pushKey} />
      <MobileHeader />
      <MobileTabBar webQuotes={webQuotes} user={user} pushKey={pushKey} />
    </>
  );
}
