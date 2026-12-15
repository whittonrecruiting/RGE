export type NavItem = { label: string; href: string };

export const NAV_ITEMS: readonly NavItem[] = [
  { label: "Approvals", href: "/approvals" },
  { label: "MPCs", href: "/mpcs" },
  { label: "Pipeline", href: "/pipeline" },
  { label: "Campaign", href: "/campaign" },
  { label: "Settings", href: "/settings" },
] as const;

/** Shown as bottom tabs on phones (<768px): all five, no Menu sheet. */
export const PHONE_TAB_ITEMS = NAV_ITEMS;

/** The Approvals count shown in the nav: nothing at zero, "99+" above 99. */
export function waitingLabel(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return count > 99 ? "99+" : String(Math.floor(count));
}
