import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import { login } from "./login";
import { geminiEmbeddingHandler } from "./mock-handlers";

test.beforeEach(async ({ mocks }) => {
  await mocks.route("https://generativelanguage.googleapis.com/**", geminiEmbeddingHandler());
});

async function createRecipeWithIngredient(
  page: Page,
  name: string,
  amount: string,
  unit: string,
  item: string,
): Promise<string> {
  await page.goto("/");
  await page.getByRole("link", { name: "+ New recipe" }).click();
  await page.getByLabel("Name").fill(name);
  await page.getByRole("row", { name: "Ingredient 1", exact: true }).getByLabel("Amount").fill(amount);
  await page.getByRole("row", { name: "Ingredient 1", exact: true }).getByLabel("Unit").fill(unit);
  await page.getByRole("row", { name: "Ingredient 1", exact: true }).getByLabel("Item").fill(item);
  await page.getByRole("button", { name: "Save recipe" }).click();
  await expect(page).toHaveURL(/\/recipes\/[0-9a-f-]{36}$/);
  const url = page.url();
  await page.getByRole("button", { name: "+ Add to draft" }).click();
  await expect(page.getByRole("button", { name: "✓ In draft" })).toBeVisible();
  return url;
}

test("ingredients tab: empty when nothing in stock", async ({ page, flat }) => {
  await login(page, flat.user);
  await page.goto("/kitchen?lane=ingredients");

  // The visible label text for the Ingredients segment should be on screen.
  await expect(page.getByText("Ingredients", { exact: true })).toBeVisible();
  await expect(
    page.getByText("No planned ingredients", { exact: false }),
  ).toBeVisible();
});

test("ingredients tab: shows ingredients from in-stock recipes with recipe name", async ({
  page,
  flat,
}) => {
  await login(page, flat.user);

  // Create a recipe with one ingredient.
  await page.goto("/");
  await page.getByRole("link", { name: "+ New recipe" }).click();
  await page.getByLabel("Name").fill("Pasta al limone");
  await page.getByRole("row", { name: "Ingredient 1", exact: true }).getByLabel("Amount").fill("400");
  await page.getByRole("row", { name: "Ingredient 1", exact: true }).getByLabel("Unit").fill("g");
  await page.getByRole("row", { name: "Ingredient 1", exact: true }).getByLabel("Item").fill("spaghetti");
  await page.getByRole("button", { name: "Save recipe" }).click();
  await expect(page).toHaveURL(/\/recipes\/[0-9a-f-]{36}$/);

  // Add to draft, then finalise to move it to in-stock.
  await page.getByRole("button", { name: "+ Add to draft" }).click();
  await expect(page.getByRole("button", { name: "✓ In draft" })).toBeVisible();

  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  // Wait for the finalise redirect to complete before navigating away.
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  // Navigate to the ingredients tab.
  await page.goto("/kitchen?lane=ingredients");

  await expect(page.getByRole("heading", { name: "Planned ingredients" })).toBeVisible();
  // The ingredient from the in-stock recipe should be listed.
  await expect(page.getByText("400 g spaghetti")).toBeVisible();
  // The recipe name should appear as context.
  await expect(page.getByText("Pasta al limone")).toBeVisible();
});

test("ingredients tab: merges duplicate ingredients into one combined row", async ({
  page,
  flat,
}) => {
  await login(page, flat.user);

  await createRecipeWithIngredient(page, "Pasta al pomodoro", "300", "g", "tomato");
  await createRecipeWithIngredient(page, "Tomato soup", "300", "g", "tomatos");

  // Finalise the draft to move both recipes to in-stock.
  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  await page.goto("/kitchen?lane=ingredients");

  // One row titled with the ingredient. Amounts stay on the source lines.
  const merged = page
    .getByTestId("combined-row")
    .filter({ has: page.getByText("tomato", { exact: true }) });
  await expect(merged).toHaveCount(1);
  await expect(merged).toHaveAttribute("data-merged", "true");
  await expect(merged.getByText(/300 g tomato\s*—\s*Pasta al pomodoro/)).toBeVisible();
  await expect(merged.getByText(/300 g tomatos\s*—\s*Tomato soup/)).toBeVisible();
  await expect(merged.getByText("600 g tomato")).toHaveCount(0);
});

test("ingredients tab: re-merges over what's still to cook after a recipe is cooked", async ({
  page,
  flat,
}) => {
  await login(page, flat.user);

  await createRecipeWithIngredient(page, "Pasta al pomodoro", "300", "g", "tomato");
  await createRecipeWithIngredient(page, "Tomato soup", "300", "g", "tomatos");
  const bruschettaUrl = await createRecipeWithIngredient(
    page,
    "Bruschetta",
    "200",
    "g",
    "tomato",
  );

  // Finalise the draft to move all three recipes to in-stock.
  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  // All three tomato lines share one row titled "tomato".
  await page.goto("/kitchen?lane=ingredients");
  const before = page
    .getByTestId("combined-row")
    .filter({ has: page.getByText("tomato", { exact: true }) });
  await expect(before).toHaveCount(1);
  await expect(before.getByText(/Bruschetta/)).toBeVisible();
  await expect(before.getByText(/200 g tomato/)).toBeVisible();

  // Cook Bruschetta — it leaves the in-stock set.
  await page.goto(bruschettaUrl);
  await page.getByRole("button", { name: "Mark as cooked" }).click();
  await page
    .getByRole("button", { name: "Confirm mark Bruschetta as cooked" })
    .click();
  // After cooking, the recipe leaves In stock and the add-to-draft affordance
  // returns — a reliable signal the action completed.
  await expect(page.getByRole("button", { name: "+ Add to draft" })).toBeVisible();

  // The planned-ingredients view re-groups over the two remaining recipes.
  await page.goto("/kitchen?lane=ingredients");
  const merged = page
    .getByTestId("combined-row")
    .filter({ has: page.getByText("tomato", { exact: true }) });
  await expect(merged).toHaveCount(1);
  await expect(merged).toHaveAttribute("data-merged", "true");
  await expect(merged.getByText(/300 g tomato\s*—\s*Pasta al pomodoro/)).toBeVisible();
  await expect(merged.getByText(/300 g tomatos\s*—\s*Tomato soup/)).toBeVisible();
  await expect(merged.getByText(/Bruschetta/)).toHaveCount(0);
  await expect(merged.getByText(/200 g tomato/)).toHaveCount(0);
});

test("ingredients tab: shows recipes from every in-stock finalise batch, not just the latest", async ({
  page,
  flat,
}) => {
  await login(page, flat.user);

  // Batch A: finalise a first recipe. It stays in stock (uncooked).
  await createRecipeWithIngredient(page, "Pasta al limone", "400", "g", "spaghetti");
  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  // Batch B: finalise a second recipe in a new draft while batch A is still
  // uncooked. This creates two coexisting finalise batches — the case that
  // used to make the ingredients tab go empty (it filtered to the latest
  // finalise batch via MAX(finalised_at), hiding batch A entirely).
  await createRecipeWithIngredient(page, "Risotto", "200", "g", "rice");
  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  await page.goto("/kitchen?lane=ingredients");

  // Both batches are in stock, so both ingredients must be listed — the newer
  // batch B must not hide the older-but-still-uncooked batch A.
  await expect(page.getByText("400 g spaghetti")).toBeVisible();
  await expect(page.getByText("Pasta al limone")).toBeVisible();
  await expect(page.getByText("200 g rice")).toBeVisible();
  await expect(page.getByText("Risotto")).toBeVisible();
});

test("ingredients tab: keeps unit-incompatible lines on one ingredient row", async ({
  page,
  flat,
}) => {
  await login(page, flat.user);

  // Same ingredient, units that cannot be added. The shopping list splits
  // these into two buyable rows; planned ingredients keeps one row so you
  // can see flour is spoken for by both recipes.
  await createRecipeWithIngredient(page, "Pancakes", "2", "cups", "flour");
  await createRecipeWithIngredient(page, "Bread", "200", "g", "flour");

  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  await page.goto("/kitchen?lane=ingredients");

  const rows = page.getByTestId("combined-row");
  await expect(rows).toHaveCount(1);
  const flour = rows.filter({
    has: page.getByText("flour", { exact: true }),
  });
  await expect(flour).toHaveCount(1);
  await expect(flour.getByText("200 g + 2 cups")).toHaveCount(0);
  await expect(flour).toHaveAttribute("data-merged", "true");
  await expect(flour.getByText(/200 g flour\s*—\s*Bread/)).toBeVisible();
  await expect(flour.getByText(/2 cups flour\s*—\s*Pancakes/)).toBeVisible();
});

test("ingredients tab: lists rows alphabetically by item name (merges not pinned to top)", async ({
  page,
  flat,
}) => {
  await login(page, flat.user);

  // apple (singleton) should sort before tomato (merged), even though the
  // merged row used to be forced to the top.
  await createRecipeWithIngredient(page, "Tomato pasta", "300", "g", "tomato");
  await createRecipeWithIngredient(page, "Tomato soup", "300", "g", "tomatos");
  await createRecipeWithIngredient(page, "Fruit salad", "2", "", "apple");
  await createRecipeWithIngredient(page, "Side dish", "1", "", "zucchini");

  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  await page.goto("/kitchen?lane=ingredients");
  await expect(page.getByRole("heading", { name: "Planned ingredients" })).toBeVisible();

  const rows = page.getByTestId("combined-row");
  await expect(rows).toHaveCount(3);

  // apple, tomato (merged), zucchini — A–Z; merged tomato is not first.
  await expect(rows.nth(0)).toContainText("apple");
  await expect(rows.nth(1)).toContainText("tomato");
  await expect(rows.nth(1)).toHaveAttribute("data-merged", "true");
  await expect(rows.nth(2)).toContainText("zucchini");
});

test("ingredients tab: filter icon narrows the list and clears back to full", async ({
  page,
  flat,
}) => {
  await login(page, flat.user);

  await createRecipeWithIngredient(page, "Tomato pasta", "300", "g", "tomato");
  await createRecipeWithIngredient(page, "Tomato soup", "300", "g", "tomatos");
  await createRecipeWithIngredient(page, "Fruit salad", "2", "", "apple");

  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  await page.goto("/kitchen?lane=ingredients");
  await expect(page.getByTestId("combined-row")).toHaveCount(2);

  // Filter is tucked behind an icon; input stays mounted (for animation)
  // and autofocuses when expanded.
  const filterBtn = page.getByRole("button", { name: "Filter ingredients" });
  await expect(filterBtn).toHaveAttribute("aria-expanded", "false");
  await filterBtn.click();
  await expect(filterBtn).toHaveAttribute("aria-expanded", "true");
  const filter = page.getByLabel("Filter planned ingredients");
  await expect(filter).toBeFocused();

  await filter.fill("apple");
  await expect(page.getByTestId("combined-row")).toHaveCount(1);
  await expect(page.getByTestId("combined-row")).toContainText("apple");
  await expect(page.getByText("tomato")).toHaveCount(0);

  // Prefix FTS (`:*`) — "spag" matches "spaghetti" once we add that recipe.
  // Covered in the dedicated prefix case below; here "nope" stays empty.
  await filter.fill("nope");
  await expect(page.getByTestId("ingredients-filter-empty")).toBeVisible();
  await expect(page.getByTestId("combined-row")).toHaveCount(0);

  await filter.fill("");
  await expect(page.getByTestId("combined-row")).toHaveCount(2);
});

test("ingredients tab: filter uses FTS prefix match on item text", async ({
  page,
  flat,
}) => {
  await login(page, flat.user);

  await createRecipeWithIngredient(page, "Pasta al limone", "400", "g", "spaghetti");
  await createRecipeWithIngredient(page, "Fruit salad", "2", "", "apple");

  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  await page.goto("/kitchen?lane=ingredients");
  await expect(page.getByTestId("combined-row")).toHaveCount(2);

  await page.getByRole("button", { name: "Filter ingredients" }).click();
  const filter = page.getByLabel("Filter planned ingredients");
  await filter.fill("spag");
  await expect(page.getByTestId("combined-row")).toHaveCount(1);
  await expect(page.getByTestId("combined-row")).toContainText("spaghetti");
  await expect(page.getByText("apple")).toHaveCount(0);
});

test("ingredients tab: empty FTS falls back to embedding synonyms", async ({
  page,
  flat,
}) => {
  await login(page, flat.user);

  await createRecipeWithIngredient(page, "Ofengemüse", "500", "g", "möhren");
  await createRecipeWithIngredient(page, "Fruit salad", "2", "", "apple");

  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  await page.goto("/kitchen?lane=ingredients");
  await expect(page.getByTestId("combined-row")).toHaveCount(2);

  await page.getByRole("button", { name: "Filter ingredients" }).click();
  const filter = page.getByLabel("Filter planned ingredients");
  // No shared letters with "möhren" — text stage misses; meaning/embedding hits.
  await filter.fill("carotten");
  await expect(page.getByTestId("combined-row")).toHaveCount(1);
  await expect(page.getByTestId("combined-row")).toContainText("möhren");
  await expect(page.getByText("apple")).toHaveCount(0);
});

test("desktop modal: search narrows planned ingredients and clears back to full", async ({
  page,
  flat,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page, flat.user);

  await createRecipeWithIngredient(page, "Tomato pasta", "300", "g", "tomato");
  await createRecipeWithIngredient(page, "Tomato soup", "300", "g", "tomatos");
  await createRecipeWithIngredient(page, "Fruit salad", "2", "", "apple");

  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  await page.goto("/");
  await page.getByRole("button", { name: "Ingredients" }).click();
  await expect(
    page.getByRole("heading", { name: "Planned ingredients" }),
  ).toBeVisible();

  const dialog = page.getByRole("dialog", { name: "Planned ingredients" });
  const search = dialog.getByLabel("Search planned ingredients");
  await expect(search).toBeVisible();
  const rows = dialog.getByTestId("combined-row");
  await expect(rows).toHaveCount(2);

  let releaseSearch: () => void = () => {};
  const searchHeld = new Promise<void>((resolve) => {
    releaseSearch = resolve;
  });
  await page.route("**/kitchen/combined/search.data**", async (route) => {
    await searchHeld;
    await route.continue();
  });

  await search.fill("apple");
  await expect(dialog.getByLabel("Searching planned ingredients")).toBeVisible();
  await expect(rows).toHaveCount(2);
  await expect(dialog.getByText("tomato", { exact: true })).toBeVisible();
  releaseSearch();

  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("apple");
  await expect(dialog.getByText("tomato")).toHaveCount(0);

  await search.fill("nope");
  await expect(dialog.getByTestId("ingredients-search-empty")).toBeVisible();
  await expect(rows).toHaveCount(0);

  await search.fill("");
  await expect(rows).toHaveCount(2);
});

test("ingredients tab: trigram fallback catches typos", async ({
  page,
  flat,
}) => {
  await login(page, flat.user);

  await createRecipeWithIngredient(page, "Guacamole", "2", "", "avocado");
  await createRecipeWithIngredient(page, "Fruit salad", "2", "", "apple");

  await page.goto("/kitchen");
  await page.getByRole("button", { name: "Finalise draft" }).click();
  await page.getByRole("button", { name: "Confirm finalise draft" }).click();
  await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);

  await page.goto("/kitchen?lane=ingredients");
  await expect(page.getByTestId("combined-row")).toHaveCount(2);

  await page.getByRole("button", { name: "Filter ingredients" }).click();
  const filter = page.getByLabel("Filter planned ingredients");
  // Not an FTS prefix of "avocado" — text stage still hits via trigram.
  await filter.fill("Avcad");
  await expect(page.getByTestId("combined-row")).toHaveCount(1);
  await expect(page.getByTestId("combined-row")).toContainText("avocado");
  await expect(page.getByText("apple")).toHaveCount(0);
});
