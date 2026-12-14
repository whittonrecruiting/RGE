import { test, expect, type Page } from "@playwright/test";
import { FITS, overflowReport } from "./fit";

// Runs against /dev/research (made-up runs, prospects, usage and audit log; 404 in production).

const noEmDash = async (page: Page) => expect(await page.locator("body").innerText()).not.toContain("\u2014");

/** Opens every "More" disclosure and every audit row so their contents are checked too. */
async function openAll(page: Page) {
  await page.locator("details").evaluateAll((els) => els.forEach((e) => ((e as HTMLDetailsElement).open = true)));
}

for (const vp of [
  { w: 390, h: 844, name: "phone" },
  { w: 1440, h: 900, name: "desktop" },
]) {
  test(`research page fits on ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await page.goto("/dev/research");
    await expect(page.getByRole("heading", { level: 2 })).toHaveText(["Run", "MPCs", "Prospects", "Needs research", "Failed", "Usage"]);
    await expect(page.getByRole("list", { name: "Prospects" }).locator(":scope > li")).toHaveCount(4);
    expect(await overflowReport(page)).toEqual(FITS);
    await openAll(page);
    expect(await overflowReport(page)).toEqual(FITS);
    await noEmDash(page);
  });

  test(`research log fits on ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await page.goto("/dev/research?view=log");
    await expect(page.getByRole("list", { name: "Audit log" }).locator("li")).toHaveCount(4);
    expect(await overflowReport(page)).toEqual(FITS);
    await openAll(page);
    await expect(page.getByText('"email_status": "verified"')).toBeVisible();
    expect(await overflowReport(page)).toEqual(FITS);
    await noEmDash(page);
  });

  test(`empty research page fits on ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await page.goto("/dev/research?view=empty");
    await expect(page.getByText("Research runs at 5:00 AM on send days once inboxes are connected.")).toBeVisible();
    expect(await overflowReport(page)).toEqual(FITS);
  });
}

test("prospects are advertised first, then by score", async ({ page }) => {
  await page.goto("/dev/research");
  const rows = page.getByRole("list", { name: "Prospects" }).locator(":scope > li");
  await expect(rows.nth(0)).toContainText("Advertised");
  await expect(rows.nth(0)).toContainText("Score 15");
  await expect(rows.nth(1)).toContainText("Advertised");
  await expect(rows.nth(1)).toContainText("Score 10");
  await expect(rows.nth(2)).toContainText("Speculative");
  await expect(rows.nth(2)).toContainText("Score 12");
});

test("flagged rows show the amber reason", async ({ page }) => {
  await page.goto("/dev/research");
  const reason = page.getByText("The email address is not fully verified");
  await expect(reason).toBeVisible();
  await expect(reason).toHaveCSS("color", "rgb(224, 162, 58)");
  await expect(page.getByText("The candidate is missing years of experience or a pay target")).toHaveCSS("color", "rgb(224, 162, 58)");
});

test("More shows score parts, the posting link and checks passed", async ({ page }) => {
  await page.goto("/dev/research");
  const first = page.getByRole("list", { name: "Prospects" }).locator(":scope > li").first();
  await first.getByText("More").click();
  await expect(first.getByText("Hiring signal")).toBeVisible();
  await expect(first.getByRole("link", { name: "Senior Litigation Associate, Insurance Defense" })).toHaveAttribute("href", /^https:\/\//);
  await expect(first.getByText("Checks passed")).toBeVisible();
  await expect(first.getByText("Verified work email")).toBeVisible();
});

test("MPC table shows the exhausted badge and shortfall reasons", async ({ page }) => {
  await page.goto("/dev/research");
  const table = page.getByRole("list", { name: "MPC results" });
  await expect(table.getByText("Exhausted")).toHaveCount(1);
  await expect(table.getByText("Found 7 of 10: 4 outside the area, 2 without a verified email")).toBeVisible();
});

test("failed candidates say RGE will not retry", async ({ page }) => {
  await page.goto("/dev/research");
  const failed = page.getByRole("list", { name: "Failed research" });
  await expect(failed.getByText("Research stopped before this company was finished")).toBeVisible();
  await expect(failed.getByText("RGE will not retry this one.")).toBeVisible();
});

test("recruiters see no usage card or audit log link", async ({ page }) => {
  await page.goto("/dev/research?view=recruiter");
  await expect(page.getByRole("heading", { name: "Usage" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "View the audit log" })).toHaveCount(0);
});
