import { describe, expect, it } from "vitest";
import { liveCounts } from "@/components/approvals/feed-counts";

const base = { pending: 4, clean: 3, flagged: 1, deniedToday: 2, approvedToday: 0 };
const card = (draftId: string, status: "pending" | "approved" | "denied", flagged = false) => ({ draftId, status, flagged });

describe("liveCounts", () => {
  it("returns the server counts when nothing changed locally", () => {
    const cards = [card("a", "pending"), card("b", "pending", true)];
    expect(liveCounts(base, cards, cards)).toEqual({ pending: 4, flagged: 1, denied: 2 });
  });

  it("moves a denied clean card out of the waiting count at once", () => {
    const source = [card("a", "pending"), card("b", "pending", true)];
    const local = [card("a", "denied"), card("b", "pending", true)];
    expect(liveCounts(base, source, local)).toEqual({ pending: 3, flagged: 1, denied: 3 });
  });

  it("counts an approved or undone flagged card both ways", () => {
    const source = [card("b", "pending", true)];
    expect(liveCounts(base, source, [card("b", "approved", true)])).toEqual({ pending: 3, flagged: 0, denied: 2 });
    const undone = [card("c", "pending", true)];
    expect(liveCounts(base, [card("c", "denied", true)], undone)).toEqual({ pending: 5, flagged: 2, denied: 1 });
  });

  it("ignores cards the server never listed", () => {
    expect(liveCounts(base, [], [card("z", "denied")])).toEqual({ pending: 4, flagged: 1, denied: 2 });
  });
});
