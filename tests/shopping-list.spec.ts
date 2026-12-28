import { expect, test } from "./fixtures";
import { login } from "./login";
import { geminiEmbeddingHandler } from "./mock-handlers";
import { SHOPPING_LIST_ENABLED } from "../app/lib/features";

test.beforeEach(async ({ mocks }) => {
  await mocks.route(
    "https://generativelanguage.googleapis.com/**",
    geminiEmbeddingHandler(),
  );
});

async function createPasta(page: import("@playwright/test").Page) {
  await page.getByRole("link", { name: "+ New recipe" }).click();
  await page.getByLabel("Name").fill("Pasta al limone");
  await page
    .getByRole("row", { name: "Ingredient 1", exact: true })
    .getByLabel("Amount")
    .fill("400");
  await page
    .getByRole("row", { name: "Ingredient 1", exact: true })
    .getByLabel("Unit")
    .fill("g");
  await page
    .getByRole("row", { name: "Ingredient 1", exact: true })
    .getByLabel("Item")
    .fill("spaghetti");
  await page.getByRole("button", { name: "Save recipe" }).click();
  await expect(page).toHaveURL(/\/recipes\/[0-9a-f-]{36}$/);
}

test("shop tab and /shop stay hidden while the list is parked", async ({
  page,
  flat,
}) => {
  test.skip(SHOPPING_LIST_ENABLED, "shopping list is enabled");
  await login(page, flat.user);
  await expect(page.getByTestId("desktop-shop-link")).toHaveCount(0);
  await expect(page.getByTestId("sidebar-shop-link")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Shop" })).toHaveCount(0);
  const hidden = await page.goto("/shop");
  expect(hidden?.status()).toBe(404);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Shop" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Kitchen" })).toBeVisible();
});

test("shop tab is reachable and starts empty", async ({ page, flat }) => {
  test.skip(!SHOPPING_LIST_ENABLED, "shopping list is parked");
  await login(page, flat.user);
  await page.getByTestId("desktop-shop-link").click();
  await expect(page).toHaveURL("/shop");
  await expect(page.getByRole("heading", { name: "Shopping list" })).toHaveCount(0);
  await expect(
    page.getByText("Nothing on the list yet. Finalise a draft or add a household item."),
  ).toBeVisible();
});

test("household item can be added, checked off, and cleared", async ({
  page,
  flat,
}) => {
  test.skip(!SHOPPING_LIST_ENABLED, "shopping list is parked");
  await login(page, flat.user);
  await page.goto("/shop");
  await page.getByTestId("shopping-add-input").fill("Toilet paper");
  await page.getByTestId("shopping-add-button").click();
  await expect(page.getByText("Toilet paper")).toBeVisible();
  await expect(page.getByTestId("shopping-item-icon")).toHaveAttribute(
    "src",
    "/shop-icons/toilet-paper.svg",
  );
  await expect(page.getByTestId("shopping-list-count")).toHaveText("1 open");

  await page.getByRole("button", { name: "Check off Toilet paper" }).click();
  await expect(page.getByTestId("shopping-done")).toBeVisible();
  await expect(page.getByTestId("shopping-list-count")).toHaveText("0 open");

  await page.getByRole("button", { name: "Clear done" }).click();
  await expect(page.getByText("Toilet paper")).toHaveCount(0);
});

test("check-off stays put while a slower reload is still in flight", async ({
  page,
  flat,
}) => {
  test.skip(!SHOPPING_LIST_ENABLED, "shopping list is parked");
  await login(page, flat.user);
  await page.goto("/shop");
  await page.getByTestId("shopping-add-input").fill("Milk");
  await page.getByTestId("shopping-add-button").click();
  await expect(page.getByRole("button", { name: "Check off Milk" })).toBeVisible();

  await page.route("**/shop.data**", async (route) => {
    if (route.request().method() === "GET") {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    await route.continue();
  });

  await page.evaluate(() => {
    const log: string[] = [];
    (window as unknown as { __shopStates: string[] }).__shopStates = log;
    const read = () => {
      const text = (selector: string) =>
        [...document.querySelectorAll(selector)].map((el) => el.textContent ?? "");
      log.push(
        JSON.stringify({
          open: text('[data-testid="shopping-open-item"]'),
          done: text('[data-testid="shopping-done-item"]'),
        }),
      );
    };
    read();
    new MutationObserver(read).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
  });

  await page.getByRole("button", { name: "Check off Milk" }).click();
  await expect(page.getByRole("button", { name: "Uncheck Milk" })).toBeVisible();
  await page.waitForTimeout(1200);
  await page.getByRole("button", { name: "Uncheck Milk" }).click();
  await expect(page.getByRole("button", { name: "Check off Milk" })).toBeVisible();
  await page.waitForTimeout(1200);

  const states = await page.evaluate(
    () => (window as unknown as { __shopStates: string[] }).__shopStates,
  );
  let phase: "open" | "done" | "reopened" = "open";
  for (const raw of states) {
    const state = JSON.parse(raw) as { open: string[]; done: string[] };
    const inOpen = state.open.some((text) => text.includes("Milk"));
    const inDone = state.done.some((text) => text.includes("Milk"));
    if (phase === "open" && inDone && !inOpen) phase = "done";
    else if (phase === "done" && inOpen && !inDone) phase = "reopened";
    else if (phase === "reopened" && inDone && !inOpen) {
      throw new Error(`Milk returned to done after unchecking: ${raw}`);
    }
  }
  expect(phase).toBe("reopened");
});

test("long-press menu removes an item", async ({ page, flat }) => {
  test.skip(!SHOPPING_LIST_ENABLED, "shopping list is parked");
  await login(page, flat.user);
  await page.goto("/shop");
  await page.getByTestId("shopping-add-input").fill("Soap");
  await page.getByTestId("shopping-add-button").click();
  await expect(page.getByText("Soap")).toBeVisible();

  const tile = page.getByRole("button", { name: "Check off Soap" });
  await expect(tile).toBeVisible();
  await tile.click({ delay: 700 });
  await expect(page.getByTestId("shopping-item-menu")).toBeVisible();
  await expect(tile).toBeVisible();
  await page.getByRole("menuitem", { name: "Remove Soap" }).click();
  await expect(page.getByText("Soap")).toHaveCount(0);
});

test("finalise puts recipe ingredients on the shopping list", async ({
  page,
  flat,
}) => {
  test.skip(!SHOPPING_LIST_ENABLED, "shopping list is parked");
  await login(page, flat.user);
  await createPasta(page);
  await page.getByRole("button", { name: "+ Add to draft" }).click();
  await expect(page.getByRole("button", { name: "✓ In draft" })).toBeVisible();
  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("link", { name: "Send to Bring!" })).toBeVisible();
  await page.goto("/shop");
  await expect(page.getByText("400 g spaghetti")).toBeVisible();
  await expect(page.getByTestId("shopping-item-icon")).toHaveAttribute(
    "src",
    "/shop-icons/pasta.svg",
  );
});

test("unknown items show no icon", async ({ page, flat }) => {
  test.skip(!SHOPPING_LIST_ENABLED, "shopping list is parked");
  await login(page, flat.user);
  await page.goto("/shop");
  await page.getByTestId("shopping-add-input").fill("fnord widget");
  await page.getByTestId("shopping-add-button").click();
  await expect(page.getByText("fnord widget")).toBeVisible();
  await expect(page.getByTestId("shopping-item-icon")).toHaveCount(0);
});

test("shop tab works on a phone viewport", async ({ page, flat }) => {
  test.skip(!SHOPPING_LIST_ENABLED, "shopping list is parked");
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, flat.user);
  await page.getByRole("link", { name: "Shop" }).click();
  await expect(page).toHaveURL("/shop");
  await page.getByTestId("shopping-add-input").fill("Milk");
  await page.getByTestId("shopping-add-button").click();
  await expect(page.getByRole("button", { name: "Check off Milk" })).toBeVisible();
  await page.getByRole("button", { name: "Check off Milk" }).click();
  await expect(page.getByRole("button", { name: "Uncheck Milk" })).toBeVisible();
});

test("checking off still works offline after the list was loaded", async ({
  page,
  flat,
  context,
}) => {
  test.skip(!SHOPPING_LIST_ENABLED, "shopping list is parked");
  await login(page, flat.user);
  await page.goto("/shop");
  await page.getByTestId("shopping-add-input").fill("Bananas");
  const added = page.waitForResponse(
    (response) =>
      response.url().endsWith("/shop") &&
      response.request().method() === "POST" &&
      response.ok(),
  );
  await page.getByTestId("shopping-add-button").click();
  await added;
  await expect(page.getByText("Bananas")).toBeVisible();

  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect(page.getByText("Bananas")).toBeVisible();
  await page.waitForFunction(() => navigator.serviceWorker?.controller != null);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Shopping list" })).toHaveCount(0);
  await expect(page.getByText("Bananas")).toBeVisible();
  await expect(page.getByTestId("shopping-offline")).toBeVisible();

  await page.getByRole("button", { name: "Check off Bananas" }).click();
  await expect(page.getByTestId("shopping-done-item")).toBeVisible();

  await context.setOffline(false);
  await page.waitForFunction(() => navigator.onLine);
  await page.goto("/shop");
  await expect(page.getByRole("button", { name: "Uncheck Bananas" })).toBeVisible();
  await expect(page.getByTestId("shopping-offline")).toHaveCount(0);
});

test("manifest and service worker are served", async ({ request }) => {
  const sw = await request.get("/sw.js");
  expect(sw.ok()).toBe(true);
  expect(await sw.text()).toContain("beckerbuch-shell-v4");
  expect(await sw.text()).toContain("SHOPPING_LIST_ENABLED = false");
  const offline = await request.get("/offline-shop.html");
  expect(offline.ok()).toBe(true);
});
