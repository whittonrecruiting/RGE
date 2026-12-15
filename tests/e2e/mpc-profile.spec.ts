import { test, expect } from "@playwright/test";
import { FITS, overflowReport } from "./fit";

// Runs against /dev/mpc-profile: 40 facts (all statuses and source kinds, long URL) and a 90 character restriction.

for (const vp of [
  { w: 390, h: 844, name: "phone" },
  { w: 1440, h: 900, name: "desktop" },
]) {
  test(`edit mode has no horizontal scroll and actions are visible on ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await page.goto("/dev/mpc-profile?consent=none");
    await expect(page.getByRole("main")).toBeVisible();
    expect(await overflowReport(page)).toEqual(FITS);

    // Open the consent form too, then check the whole page again.
    await page.getByRole("button", { name: "Record consent" }).scrollIntoViewIfNeeded();
    await expect(page.getByRole("button", { name: "Record consent" })).toBeVisible();
    await expect(page.getByText("No consent on file. Outreach can still run; record consent to protect the agency.")).toBeVisible();
    await page.getByRole("button", { name: "Record consent" }).click();
    await expect(page.getByRole("button", { name: "Save consent" })).toBeVisible();
    expect(await overflowReport(page)).toEqual(FITS);

    for (const name of ["Confirm", "Edit", "Delete", "Add fact", "Add restriction", "Save restrictions", "Add credential", "Save credentials"]) {
      const btn = page.getByRole("button", { name, exact: true }).first();
      await btn.scrollIntoViewIfNeeded();
      await expect(btn).toBeVisible();
      const box = await btn.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(vp.w);
    }
    // Editing a fact opens a textarea that must also fit.
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
    expect(await overflowReport(page)).toEqual(FITS);
  });

  test(`read-only mode has no horizontal scroll and no edit buttons on ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await page.goto("/dev/mpc-profile?view=readonly");
    await expect(page.getByRole("main")).toBeVisible();
    expect(await overflowReport(page)).toEqual(FITS);
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Record consent" })).toHaveCount(0);
    await expect(page.getByText("To confirm (").first()).toBeVisible();
    await expect(page.getByText("Ready to use (").first()).toBeVisible();
  });
}

test("only https web sources are links", async ({ page }) => {
  await page.goto("/dev/mpc-profile");
  const hrefs = await page.locator("a[href^='http']").evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href));
  expect(hrefs.length).toBeGreaterThan(0);
  expect(hrefs.every((h) => h.startsWith("https://"))).toBe(true);
});

test("facts changed by hand are labelled", async ({ page }) => {
  await page.goto("/dev/mpc-profile");
  await expect(page.getByText("Source: Edited by hand").first()).toBeVisible();
  await expect(page.getByText("Source: Added by hand").first()).toBeVisible();
});

// Sample pitch card states (?pitch=preview|saved|draft|empty).
for (const vp of [
  { w: 390, h: 844, name: "phone" },
  { w: 1440, h: 900, name: "desktop" },
]) {
  test(`sample pitch card fits and shows its controls in every state on ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    const inView = async (name: string) => {
      const btn = page.getByRole("button", { name, exact: true });
      await btn.scrollIntoViewIfNeeded();
      await expect(btn).toBeVisible();
      const box = await btn.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(vp.w);
    };

    await page.goto("/dev/mpc-profile?pitch=preview");
    expect(await overflowReport(page)).toEqual(FITS);
    const email = page.getByTestId("sample-pitch-email");
    await expect(email).toContainText("Subject:");
    await expect(email).toContainText("Hi [First Name],");
    expect(await email.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(255, 255, 255)");
    await expect(page.getByText("Only 2 bullets passed the checks. Regenerate to try again.")).toHaveClass(/text-flag/);
    for (const name of ["Regenerate", "Swap bullet 1", "Swap bullet 2", "Use these bullets"]) await inView(name);
    await expect(page.getByRole("button", { name: "Use these bullets" })).toBeDisabled();

    await page.goto("/dev/mpc-profile?pitch=saved");
    expect(await overflowReport(page)).toEqual(FITS);
    await expect(page.getByText("Saved bullets in use")).toBeVisible();
    await inView("Clear");

    await page.goto("/dev/mpc-profile?pitch=empty");
    expect(await overflowReport(page)).toEqual(FITS);
    await expect(page.getByText("Needs facts", { exact: true })).toBeVisible();
    await expect(page.getByText("Only 2 strong facts. Confirm a note or run Find more.")).toBeVisible();
    await inView("Preview a pitch");

    await page.goto("/dev/mpc-profile?pitch=draft");
    expect(await overflowReport(page)).toEqual(FITS);
    await expect(page.getByText("Activate this MPC before previewing a pitch.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Preview a pitch" })).toHaveCount(0);
  });
}

test("a teammate sees the saved bullets and preview but no pitch controls", async ({ page }) => {
  await page.goto("/dev/mpc-profile?view=readonly&pitch=saved");
  await expect(page.getByText("Saved bullets in use")).toBeVisible();
  for (const name of ["Clear", "Regenerate", "Swap bullet 1", "Use these bullets", "Preview a pitch"]) {
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  }
});

for (const vp of [
  { w: 390, h: 844, name: "phone" },
  { w: 1440, h: 900, name: "desktop" },
]) {
  for (const state of ["normal", "exhausted", "preview", "none"]) {
    test(`research card (${state}) fits on ${vp.name}`, async ({ page }) => {
      await page.setViewportSize({ width: vp.w, height: vp.h });
      await page.goto(`/dev/mpc-profile?research=${state}`);
      const card = page.locator("section", { has: page.getByRole("heading", { name: "Research", exact: true }) });
      await expect(card).toBeVisible();
      await card.locator("details").evaluateAll((els) => els.forEach((e) => ((e as HTMLDetailsElement).open = true)));
      expect(await overflowReport(page)).toEqual(FITS);
      expect(await card.innerText()).not.toContain("\u2014");
    });
  }
}

test("research card shows the last result, shortfall and preview", async ({ page }) => {
  await page.goto("/dev/mpc-profile");
  const card = page.locator("section", { has: page.getByRole("heading", { name: "Research", exact: true }) });
  await expect(card.getByText("Found 7 of 10 today", { exact: true })).toBeVisible();
  await expect(card.getByText("Found 7 of 10: 4 outside the area, 2 without a verified email")).toBeVisible();
  await expect(card.getByRole("button", { name: "Preview research" })).toBeEnabled();
  await expect(card.getByText("Finds companies and decision makers without using Apollo credits. Results are not drafted.")).toBeVisible();
  await expect(card.getByText("Preview run: no paid email lookup was made").first()).toBeVisible();
});

test("an exhausted MPC asks to widen the search", async ({ page }) => {
  await page.goto("/dev/mpc-profile?research=exhausted");
  const card = page.locator("section", { has: page.getByRole("heading", { name: "Research", exact: true }) });
  await expect(
    card.getByText("No new companies left for this search. Widen it with more target cities, adjacent specialties or remote."),
  ).toBeVisible();
  await expect(card.getByRole("link", { name: "Edit the search" })).toHaveAttribute("href", /#profile$/);
});

test("read-only viewers get no preview button", async ({ page }) => {
  await page.goto("/dev/mpc-profile?view=readonly&research=exhausted");
  await expect(
    page.locator("section", { has: page.getByRole("heading", { name: "Research", exact: true }) }).getByRole("link", { name: "Edit the search" }),
  ).toHaveCount(0);
  const card = page.locator("section", { has: page.getByRole("heading", { name: "Research", exact: true }) });
  await expect(card.getByRole("button", { name: "Preview research" })).toHaveCount(0);
});

for (const vp of [
  { w: 390, h: 844, name: "phone" },
  { w: 1440, h: 900, name: "desktop" },
]) {
  test(`approval mode auto needs the warning confirm on ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await page.goto("/dev/mpc-profile");
    const select = page.getByLabel("Approval mode");
    await select.scrollIntoViewIfNeeded();
    await expect(select).toHaveValue("default");
    await expect(select.locator("option").first()).toHaveText("Agency default (manual)");
    await expect(page.getByText("Emails will send without your review.")).toHaveCount(0);

    await select.selectOption("auto");
    const warning = page.getByRole("alert").filter({ hasText: "Emails will send without your review. You are responsible for every message sent from your account." });
    await expect(warning).toBeVisible();
    await expect(warning.getByText("Auto only approves clean drafts. Flagged drafts and replies always wait for you.")).toBeVisible();
    await expect(warning.getByRole("button", { name: "Turn on Auto" })).toBeVisible();
    expect(await overflowReport(page)).toEqual(FITS);

    // Cancel puts the choice back; nothing was saved.
    await warning.getByRole("button", { name: "Cancel" }).click();
    await expect(warning).toHaveCount(0);
    await expect(select).toHaveValue("default");
  });
}

for (const vp of [
  { w: 390, h: 844, name: "phone" },
  { w: 1440, h: 900, name: "desktop" },
]) {
  test(`a manager who does not own the MPC is not offered Auto on ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await page.goto("/dev/mpc-profile?view=manager");
    const select = page.getByLabel("Approval mode");
    await select.scrollIntoViewIfNeeded();
    const auto = select.locator('option[value="auto"]');
    await expect(auto).toBeDisabled();
    await expect(auto).toHaveText("Auto (owner only)");
    await expect(page.getByText("Only the recruiter who owns this MPC can turn on Auto.")).toBeVisible();
    await expect(select.locator('option[value="manual"]')).toBeEnabled();
    expect(await overflowReport(page)).toEqual(FITS);
  });
}

test("approval mode is hidden from teammates who cannot edit", async ({ page }) => {
  await page.goto("/dev/mpc-profile?view=readonly");
  await expect(page.getByLabel("Approval mode")).toHaveCount(0);
});
