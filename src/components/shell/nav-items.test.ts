import { describe, expect, it } from "vitest";
import { NAV_ITEMS, PHONE_TAB_ITEMS, waitingLabel } from "./nav-items";

describe("nav items", () => {
  it("keeps the agreed order", () => {
    expect(NAV_ITEMS.map((i) => i.label)).toEqual(["Approvals", "MPCs", "Pipeline", "Campaign", "Settings"]);
    expect(NAV_ITEMS.map((i) => i.href)).toEqual(["/approvals", "/mpcs", "/pipeline", "/campaign", "/settings"]);
  });
  it("shows all five as phone tabs", () => {
    expect(PHONE_TAB_ITEMS.map((i) => i.label)).toEqual(["Approvals", "MPCs", "Pipeline", "Campaign", "Settings"]);
  });
  it("labels the waiting count: nothing at zero, capped at 99+", () => {
    expect(waitingLabel(0)).toBeNull();
    expect(waitingLabel(-3)).toBeNull();
    expect(waitingLabel(7)).toBe("7");
    expect(waitingLabel(99)).toBe("99");
    expect(waitingLabel(150)).toBe("99+");
  });
});
