"use client";

import { useEffect, useRef } from "react";

export type FeedKey = "approve" | "deny" | "next" | "previous" | "more";

const KEYS: Record<string, FeedKey> = { a: "approve", d: "deny", j: "next", k: "previous", m: "more" };

/** True when the key press belongs to something the recruiter is typing in, or to the Ask panel. */
function ignored(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [data-ask-panel], [role='dialog']")) return true;
  return false;
}

/**
 * Desktop shortcuts for the feed: A approve, D deny, J and K next and previous card, M toggles More.
 * Ignored while focus is in an input, a textarea, the Ask panel or a dialog, and with Ctrl, Alt or Meta held.
 */
export function FeedKeys({ onKey }: { onKey: (key: FeedKey) => void }) {
  const latest = useRef(onKey);
  useEffect(() => {
    latest.current = onKey;
  });
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const key = KEYS[e.key.toLowerCase()];
      if (!key || ignored(e.target)) return;
      e.preventDefault();
      latest.current(key);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  return null;
}
