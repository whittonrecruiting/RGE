import type { Settings } from "@/lib/settings-defaults";
import { TEMPLATE_BULLETS_ERROR } from "./types";

export const NO_POSTAL_ADDRESS = "Drafting is waiting: add the agency postal address in Settings.";

/**
 * Why nothing can be drafted for an agency, or null when it can. The feed shows this text.
 * Kept apart from the tick so the draft step can share it without an import cycle.
 */
export function draftingBlocked(settings: Settings): string | null {
  if ((settings.postalAddress?.trim() ?? "") === "") return NO_POSTAL_ADDRESS;
  if ((settings.templates.pitch.match(/\[bullet\]/g) ?? []).length !== 3) return TEMPLATE_BULLETS_ERROR;
  return null;
}
