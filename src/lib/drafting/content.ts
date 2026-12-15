import { createHash } from "node:crypto";
import type { DraftContent } from "./types";

/** Lowercase hex SHA-256 over the content fields in a fixed order. */
export function contentHash(c: DraftContent): string {
  const json = JSON.stringify({
    inboxId: c.inboxId,
    toEmail: c.toEmail,
    subject: c.subject,
    body: c.body,
    signatureHtml: c.signatureHtml,
    postalAddress: c.postalAddress,
    optOut: c.optOut,
  });
  return createHash("sha256").update(json).digest("hex");
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const withBreaks = (s: string) => escapeHtml(s).replace(/\r\n|\r|\n/g, "<br>");

/**
 * The email as HTML, used by both the preview and the send: the escaped body, then the signature
 * as stored, then the escaped postal address, then the escaped opt-out line, each in its own paragraph.
 */
export function emailHtml(c: DraftContent): string {
  const parts = [`<p>${withBreaks(c.body)}</p>`];
  if (c.signatureHtml) parts.push(`<p>${c.signatureHtml}</p>`);
  parts.push(`<p>${withBreaks(c.postalAddress)}</p>`, `<p>${withBreaks(c.optOut)}</p>`);
  return parts.join("\n");
}
