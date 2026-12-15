import { test, expect, type Page } from "@playwright/test";
import { FITS, overflowReport } from "./fit";

// Runs against /dev/approvals (made-up drafts, no-op actions; 404 in production).
// Fixture order: 1 flagged (Northwind Example Logistics), 2 clean advertised (Harlow Example LLP),
// 3 clean speculative (Juniper Example Health), 4 clean speculative from an earlier day
// (Copperline Example Group), 5 approved today (Bayview Example Partners).

const cards = (page: Page) => page.getByRole("list", { name: "Drafts" }).locator(":scope > li");
/** Opens the dev feed and waits until it is hydrated, so clicks and keys reach React. */
async function open(page: Page, path = "/dev/approvals") {
  await page.goto(path);
  await expect(page.locator("[data-feed-ready]")).toHaveCount(1);
}

const noEmDash = async (page: Page) => expect(await page.locator("body").innerText()).not.toContain("—");

test("cards render the full email on white with the footer in order", async ({ page }) => {
  await open(page);
  const card = cards(page).nth(1);
  await expect(card).toContainText("Harlow Example LLP");
  const preview = card.getByTestId("email-preview");
  await expect(preview).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(preview).toContainText("To: dana.reyes@harlow.example.com");
  await expect(preview).toContainText("Subject: Commercial Litigation Associate?");
  const frame = preview.locator("iframe");
  await expect(frame).toHaveAttribute("sandbox", "");
  const doc = (await frame.getAttribute("srcdoc")) ?? "";
  const order = [
    "Hi Dana,",
    "First chaired two jury trials to verdict",
    "Would you be open to a call to discuss?",
    "Jordan Sample",
    "100 Example Street",
    "Prefer not to receive these candidate introductions?",
  ].map((t) => doc.indexOf(t));
  expect(order.every((i) => i >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(doc).toContain("background:#fff");
  // Sized to its content: taller than a stub, and the whole email shows without an inner scroll.
  await expect.poll(async () => (await frame.boundingBox())?.height ?? 0).toBeGreaterThan(250);
  const inner = page.frameLocator('[data-testid="email-preview"] iframe').nth(1).locator("body");
  await expect(inner).toContainText("Prefer not to receive these candidate introductions?");
});

test("flagged card has the amber reason and is not counted in Approve N", async ({ page }) => {
  await open(page);
  const flagged = cards(page).first();
  await expect(flagged.locator("article")).toHaveCSS("border-top-color", "rgb(224, 162, 58)");
  await expect(flagged.getByText("The email address is not fully verified")).toHaveCSS("color", "rgb(224, 162, 58)");
  await expect(flagged.getByText("No consent on file")).toBeVisible();
  await expect(page.getByText("3 ready · 1 flagged wait for you")).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve 3" })).toBeVisible();
  await expect(cards(page).nth(3)).toContainText("Researched Dec 11, 2026");
  await page.getByRole("button", { name: "Approve 3" }).click();
  await expect(cards(page).nth(1)).toContainText("Approved");
  await expect(cards(page).nth(2)).toContainText("Approved");
  await expect(cards(page).nth(3)).toContainText("Approved");
  await expect(flagged.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await expect(page.getByText("0 ready · 1 flagged wait for you")).toBeVisible();
});

test("deny collapses to one line with Undo", async ({ page }) => {
  await open(page);
  const card = cards(page).nth(2);
  await card.getByRole("button", { name: "Deny", exact: true }).click();
  await expect(card).toHaveText(/Denied · Juniper Example Health · Undo/);
  await expect(card.getByTestId("email-preview")).toHaveCount(0);
  await card.getByRole("button", { name: "Undo" }).click();
  await expect(card.getByTestId("email-preview")).toBeVisible();
});

test("keyboard J/K moves focus and A approves the focused clean card", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await expect(cards(page).first()).toBeVisible();
  await page.keyboard.press("j");
  await expect(cards(page).nth(0).locator("article")).toBeFocused();
  await page.keyboard.press("j");
  await expect(cards(page).nth(1).locator("article")).toBeFocused();
  await page.keyboard.press("k");
  await expect(cards(page).nth(0).locator("article")).toBeFocused();
  await page.keyboard.press("j");
  await page.keyboard.press("m");
  await expect(cards(page).nth(1).getByText("Why this company")).toBeVisible();
  await page.keyboard.press("a");
  await expect(cards(page).nth(1)).toContainText("Approved");
  await expect(page.getByRole("button", { name: "Approve 2" })).toBeVisible();
  // Keys typed in the Ask panel are not shortcuts.
  await page.getByRole("textbox", { name: "Message" }).fill("a");
  await page.getByRole("textbox", { name: "Message" }).press("d");
  await expect(page.getByRole("button", { name: "Approve 2" })).toBeVisible();
});

test("Ask RGE is docked at 1440 and a sheet at 390", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  const panel = page.getByRole("complementary", { name: "Ask RGE" });
  await expect(panel).toBeVisible();
  const box = await panel.boundingBox();
  expect(box!.x + box!.width).toBeGreaterThanOrEqual(1439);
  expect(box!.height).toBeGreaterThan(800);
  await expect(page.getByRole("button", { name: "AI", exact: true })).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toBeHidden();
  await page.getByRole("button", { name: "AI", exact: true }).click();
  await expect(panel).toBeVisible();
  const sheet = await panel.boundingBox();
  expect(sheet!.x).toBe(0);
  expect(sheet!.width).toBe(390);
  await panel.getByRole("textbox", { name: "Message" }).fill("Why this company?");
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByText("Why this company?")).toBeVisible();
  await expect(panel.getByRole("button", { name: /Add to the never-say list/ })).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toBeHidden();
});

for (const vp of [
  { w: 390, h: 844, name: "390" },
  { w: 1440, h: 900, name: "1440" },
]) {
  test(`fits at ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await open(page);
    await expect(cards(page)).toHaveCount(5);
    expect(await overflowReport(page)).toEqual(FITS);
    for (let i = 0; i < 5; i++) {
      const more = cards(page).nth(i).getByRole("button", { name: "More" });
      if (await more.count()) await more.click();
    }
    await page.getByText(/^Held/).click();
    await expect(page.getByRole("button", { name: "Retry" }).first()).toBeVisible();
    expect(await overflowReport(page)).toEqual(FITS);
    await noEmDash(page);
  });

  test(`blocked banner and empty state fit at ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await open(page, "/dev/approvals?view=empty");
    await expect(page.getByText("No drafts waiting. New drafts appear after the morning research run.")).toBeVisible();
    await expect(page.getByText("Drafting is waiting: add the agency postal address in Settings.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Open Settings" })).toHaveAttribute("href", "/settings");
    expect(await overflowReport(page)).toEqual(FITS);
  });
}

test("filter chips link with ?filter= and Deny all asks first", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("link", { name: "Flagged" })).toHaveAttribute("href", "/dev/approvals?filter=flagged");
  await page.getByRole("button", { name: "Deny all" }).click();
  const dialog = page.getByRole("dialog", { name: "Deny all waiting drafts?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(cards(page).nth(1).getByRole("button", { name: "Approve", exact: true })).toBeVisible();
});

test("header counts follow decisions at once", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  const header = page.getByText(/ drafts? · \d+ denied · \d+ need your call/);
  await expect(header).toContainText("4 drafts · 1 denied · 1 need your call");
  await cards(page).nth(2).getByRole("button", { name: "Deny", exact: true }).click();
  await expect(header).toContainText("3 drafts · 2 denied · 1 need your call");
  await cards(page).nth(2).getByRole("button", { name: "Undo" }).click();
  await expect(header).toContainText("4 drafts · 1 denied · 1 need your call");
  await cards(page).first().getByRole("button", { name: "Deny", exact: true }).click();
  await expect(header).toContainText("3 drafts · 2 denied · 0 need your call");
});

test("the email preview sends no referrer", async ({ page }) => {
  await open(page);
  await expect(cards(page).nth(1).locator("iframe")).toHaveAttribute("referrerpolicy", "no-referrer");
});

test("D acts only on pending cards", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await page.keyboard.press("j");
  await expect(cards(page).nth(0).locator("article")).toBeFocused();
  await page.keyboard.press("j");
  await expect(cards(page).nth(1).locator("article")).toBeFocused();
  await page.keyboard.press("a");
  await expect(cards(page).nth(1)).toContainText("Approved");
  await page.keyboard.press("d");
  await expect(cards(page).nth(1)).toContainText("Approved");
  await expect(cards(page).nth(1)).not.toContainText("Denied");
});

test("the bottom bar text takes at most two lines at 390", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const text = page.getByText(/^\d+ ready · \d+ flagged/);
  await expect(text).toHaveText("3 ready · 1 flagged", { useInnerText: true });
  const box = await text.boundingBox();
  expect(box!.height).toBeLessThanOrEqual(2 * 20);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(text).toHaveText("3 ready · 1 flagged wait for you", { useInnerText: true });
});
