import { describe, expect, test } from "vitest";
import { DEFAULT_SETTINGS } from "@/lib/settings-defaults";
import { advertisedSubject, fillTemplate, firstNameOf, renderDraft, speculativeSubject } from "@/lib/drafting/render";
import { contentHash, emailHtml } from "@/lib/drafting/content";
import type { DraftContent } from "@/lib/drafting/types";

const c: DraftContent = {
  inboxId: "inbox-1",
  toEmail: "dana@example.com",
  subject: "Counsel?",
  body: "Hi Dana,\n\nBody.",
  signatureHtml: "<b>Sam Example</b>",
  postalAddress: "1 Example Way, Phoenix, AZ 85001",
  optOut: "Reply 'stop' and I'll remove you.",
};
const vals = {
  firstName: "Dana",
  location: "Phoenix",
  roleType: "Litigation associate",
  background: "insurance coverage litigation",
  bullets: ["Won 12 coverage motions", "Managed 40 active matters", "Argued before the state court"],
};

describe("fillTemplate", () => {
  test("fills the default template exactly", () => {
    const r = fillTemplate(DEFAULT_SETTINGS.templates.pitch, vals);
    expect(r).toEqual({
      ok: true,
      body: expect.stringContaining("Hi Dana,\n\nI'm working with a Phoenix litigation associate whose insurance coverage litigation"),
    });
    expect(r.ok && r.body).toContain("- Won 12 coverage motions\n- Managed 40 active matters\n- Argued before the state court");
  });
  test("null values leave their placeholders", () => {
    const r = fillTemplate(DEFAULT_SETTINGS.templates.pitch, { ...vals, firstName: null, background: null, bullets: [null, "x", null] });
    expect(r.ok && r.body).toContain("Hi [First Name],");
    expect(r.ok && r.body).toContain("whose [specific background] could");
    expect(r.ok && r.body).toContain("- [bullet]\n- x\n- [bullet]");
  });
  test("a template without exactly three bullets is an error", () => {
    expect(fillTemplate("- [bullet]\n- [bullet]", vals)).toEqual({
      ok: false,
      error: "The pitch template needs three [bullet] lines. Fix it in Settings.",
    });
  });
  test("inserted values are never rescanned for tokens", () => {
    const r = fillTemplate(DEFAULT_SETTINGS.templates.pitch, { ...vals, bullets: ["Led [location] team", "b", "c"] });
    expect(r.ok && r.body).toContain("- Led [location] team");
  });
});

describe("subjects", () => {
  test("advertisedSubject drops trailing requisition parentheses and ends with one ?", () => {
    expect(advertisedSubject("Senior Associate, Litigation (Req 4471)")).toBe("Senior Associate, Litigation?");
    expect(advertisedSubject("Counsel?")).toBe("Counsel?");
    expect(advertisedSubject("Counsel??")).toBe("Counsel?");
    expect(advertisedSubject("  Counsel   (2024-2026)  ")).toBe("Counsel?");
    expect(advertisedSubject("Counsel (Employment)")).toBe("Counsel (Employment)?");
  });
  test("advertisedSubject caps the title at 80 characters", () => {
    const s = advertisedSubject("A".repeat(120));
    expect(s).toBe(`${"A".repeat(80)}?`);
  });
  test("speculativeSubject uses the role type and ends with one ?", () => {
    expect(speculativeSubject("Senior litigation associate")).toBe("Senior litigation associate?");
    expect(speculativeSubject(" Senior   litigation associate?? ")).toBe("Senior litigation associate?");
  });
});

describe("firstNameOf", () => {
  test("rejects empty and odd names", () => {
    expect(firstNameOf("Dana Ruiz")).toBe("Dana");
    expect(firstNameOf("  ")).toBeNull();
    expect(firstNameOf(null)).toBeNull();
    expect(firstNameOf("J.R.R. Tolkien")).toBeNull();
    expect(firstNameOf("Mary-Anne Smith")).toBe("Mary-Anne");
    expect(firstNameOf("O'Neil Lee")).toBe("O'Neil");
    expect(firstNameOf("A".repeat(31))).toBeNull();
  });
});

describe("renderDraft", () => {
  const input = {
    ...vals,
    template: DEFAULT_SETTINGS.templates.pitch,
    kind: "advertised" as const,
    subjectSource: "Litigation Associate (Req 12)",
    inboxId: "inbox-1",
    toEmail: "dana@example.com",
    signatureHtml: null,
    postalAddress: "1 Example Way",
    optOut: "Reply stop.",
  };
  test("advertised and speculative pick their subject; body excludes the footer", () => {
    const a = renderDraft(input);
    expect(a.ok && a.content.subject).toBe("Litigation Associate?");
    expect(a.ok && a.content.body).not.toContain("Reply stop.");
    const s = renderDraft({ ...input, kind: "speculative", subjectSource: "Senior litigation associate" });
    expect(s.ok && s.content.subject).toBe("Senior litigation associate?");
  });
  test("a bad template is an error", () => {
    expect(renderDraft({ ...input, template: "none" }).ok).toBe(false);
  });
});

describe("contentHash", () => {
  test("is a stable lowercase sha-256 and changes with any field", () => {
    expect(contentHash(c)).toMatch(/^[0-9a-f]{64}$/);
    expect(contentHash(c)).toBe(contentHash({ ...c }));
    for (const k of Object.keys(c) as (keyof DraftContent)[]) {
      expect(contentHash({ ...c, [k]: `${c[k]}x` })).not.toBe(contentHash(c));
    }
    expect(contentHash({ ...c, signatureHtml: null })).not.toBe(contentHash(c));
  });
});

describe("emailHtml", () => {
  test("escapes the body and keeps the footer order", () => {
    const html = emailHtml({ ...c, body: "a <b> & c\nnext" });
    expect(html).toContain("a &lt;b&gt; &amp; c<br>next");
    expect(html.indexOf(c.signatureHtml!)).toBeLessThan(html.indexOf(c.postalAddress));
    expect(html.indexOf(c.postalAddress)).toBeLessThan(html.indexOf("&#39;stop&#39;"));
  });
  test("escapes the address and opt-out, and omits an empty signature", () => {
    const html = emailHtml({ ...c, signatureHtml: null, postalAddress: "A & B", optOut: "<x>" });
    expect(html).toContain("<p>A &amp; B</p>");
    expect(html).toContain("<p>&lt;x&gt;</p>");
    expect(html).not.toContain("Sam Example");
  });
});
