import { describe, expect, it, vi } from "vitest";
import type { Member } from "@/lib/auth";
import { waitingCount } from "@/lib/drafting/waiting";

const member = {} as Member;

describe("waitingCount", () => {
  it("returns the count", async () => {
    expect(await waitingCount(member, async () => 7)).toBe(7);
  });

  it("returns 0 and logs only the error class name when the query fails", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const count = await waitingCount(member, async () => {
      throw new TypeError("select secret_table failed");
    });
    expect(count).toBe(0);
    expect(spy).toHaveBeenCalledWith("waiting count failed:", "TypeError");
    expect(JSON.stringify(spy.mock.calls)).not.toContain("secret_table");
    spy.mockRestore();
  });
});
