"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { waitingLabel, type NavItem } from "./nav-items";

function useActive(href: string) {
  const pathname = usePathname();
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** The gold count of drafts waiting on the member. Shown on Approvals only, and only above zero. */
function WaitingCount({ count, className }: { count: number; className: string }) {
  const label = waitingLabel(count);
  if (!label) return null;
  return (
    <span data-testid="waiting-count" aria-label={`${label} waiting`} className={`font-semibold text-gold ${className}`}>
      {label}
    </span>
  );
}

export function SidebarLink({ item, count = 0 }: { item: NavItem; count?: number }) {
  const active = useActive(item.href);
  return (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      className={`flex min-h-10 items-center justify-between gap-2 rounded-md px-3 text-sm font-medium transition-colors ${
        active ? "bg-hover text-gold" : "text-text-soft hover:bg-hover hover:text-text"
      }`}
    >
      {item.label}
      <WaitingCount count={count} className="text-xs" />
    </Link>
  );
}

export function TabLink({ item, count = 0 }: { item: NavItem; count?: number }) {
  const active = useActive(item.href);
  return (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      className={`relative flex min-h-14 flex-1 items-center justify-center px-1 text-[11px] font-semibold uppercase tracking-wider transition-colors ${
        active ? "text-gold" : "text-muted hover:text-text"
      }`}
    >
      {item.label}
      <WaitingCount count={count} className="absolute right-1.5 top-1.5 text-[11px] leading-none" />
    </Link>
  );
}
