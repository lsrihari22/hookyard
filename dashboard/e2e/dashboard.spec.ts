import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const signIn = (page: Page) => page.goto("/#key=hy_browser_tests");

async function expectAccessible(page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(violations.map((violation) => `${violation.id}: ${violation.nodes[0]?.html}`)).toEqual([]);
}

test("rejects a wrong key and removes a key from the address bar", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Project API key").fill("hy_wrong");
  await page.getByRole("button", { name: "Open dashboard" }).click();
  await expect(page.getByRole("alert")).toHaveText("Missing or unknown API key");
  await page.goto("about:blank");
  await signIn(page);
  await expect(page.getByText("Browser tests")).toBeVisible();
  expect(page.url()).not.toContain("hy_browser_tests");
});

test("follows a delivery from failure to a successful replay", async ({ page, request }) => {
  const { url } = await (await request.get("/test/target")).json();
  await signIn(page);
  await expect(page.getByText("Live", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Add endpoint" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("URL").fill(url);
  await dialog.getByLabel("Name").fill("Orders");
  await dialog.getByRole("button", { name: "Add endpoint" }).click();
  await expect(page.getByRole("dialog", { name: "Signing secret" }).getByText(/^whsec_/)).toBeVisible();
  await page.getByRole("button", { name: "Close" }).click();

  await page.getByRole("button", { name: "Send event" }).click();
  await dialog.getByLabel("Payload").fill("{oops");
  await dialog.getByRole("button", { name: "Send event" }).click();
  await expect(dialog.getByRole("status")).toHaveText("The payload is not valid JSON");
  await dialog.getByLabel("Payload").fill('{"orderId":7}');
  await dialog.getByRole("button", { name: "Send event" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Sent to 1 endpoint");
  await page.keyboard.press("Escape");

  const row = page.getByRole("row", { name: /order\.paid/ });
  await expect(row).toContainText("Gave up");
  await row.getByRole("button").click();
  await expect(dialog.getByText("database is down")).toHaveCount(2);
  await expect(dialog.getByText('"orderId": 7')).toBeVisible();
  await expectAccessible(page);

  await request.post("/test/recover");
  await dialog.getByRole("button", { name: "Replay" }).click();
  await expect(dialog.getByText("#3 HTTP 200")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(row).toContainText("Delivered");
  await page.getByRole("button", { name: "Show table" }).click();
  await expect(page.getByRole("table").first()).toContainText("Delivered");
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`has no accessibility problems in ${colorScheme} mode and fits a phone`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto("/");
    await expectAccessible(page);
    await signIn(page);
    await expect(page.getByRole("row", { name: /order\.paid/ })).toBeVisible();
    await expectAccessible(page);
    await page.setViewportSize({ width: 375, height: 800 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
}
