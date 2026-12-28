import { and, asc, eq } from "drizzle-orm";
import { db } from "../db/client";
import {
  flats,
  shoppingListItems,
  type ShoppingListItem,
} from "../db/schema";
import { buildDedupInput } from "./dedup-snapshot";
import { formatIngredient } from "./scale";

export const SHOPPING_ITEM_MAX = 200;

export type ShoppingListItemView = {
  id: string;
  displayText: string;
  checked: boolean;
  source: "manual" | "finalise";
  updatedAt: string;
  iconId: string | null;
};

export type ShoppingListOk<T = object> = { ok: true } & T;
export type ShoppingListErr = { ok: false; error: string };
export type ShoppingListResult<T = object> =
  | ShoppingListOk<T>
  | ShoppingListErr;

function toView(row: ShoppingListItem): ShoppingListItemView {
  return {
    id: row.id,
    displayText: row.displayText,
    checked: row.checked,
    source: row.source === "finalise" ? "finalise" : "manual",
    updatedAt: row.updatedAt.toISOString(),
    iconId: null,
  };
}

function normalizeDisplayText(
  raw: string,
): ShoppingListResult<{ value: string }> {
  const value = raw.trim().replace(/\s+/g, " ");
  if (value.length === 0) {
    return { ok: false, error: "Item name is required." };
  }
  if (value.length > SHOPPING_ITEM_MAX) {
    return {
      ok: false,
      error: `Item must be at most ${SHOPPING_ITEM_MAX} characters.`,
    };
  }
  return { ok: true, value };
}

export async function loadShoppingList(
  flatId: string,
): Promise<ShoppingListItemView[]> {
  const rows = await db()
    .select()
    .from(shoppingListItems)
    .where(eq(shoppingListItems.flatId, flatId))
    .orderBy(
      asc(shoppingListItems.checked),
      asc(shoppingListItems.createdAt),
      asc(shoppingListItems.id),
    );
  return rows.map(toView);
}

export async function addShoppingListItem(opts: {
  flatId: string;
  id: string;
  displayText: string;
  source?: "manual" | "finalise";
}): Promise<ShoppingListResult<{ item: ShoppingListItemView }>> {
  const normalized = normalizeDisplayText(opts.displayText);
  if (!normalized.ok) return normalized;

  const now = new Date();
  try {
    const [row] = await db()
      .insert(shoppingListItems)
      .values({
        id: opts.id,
        flatId: opts.flatId,
        displayText: normalized.value,
        checked: false,
        source: opts.source ?? "manual",
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return { ok: true, item: toView(row) };
  } catch (err) {
    const [existing] = await db()
      .select()
      .from(shoppingListItems)
      .where(
        and(
          eq(shoppingListItems.id, opts.id),
          eq(shoppingListItems.flatId, opts.flatId),
        ),
      )
      .limit(1);
    if (existing) return { ok: true, item: toView(existing) };
    throw err;
  }
}

export async function setShoppingListItemChecked(opts: {
  flatId: string;
  id: string;
  checked: boolean;
}): Promise<ShoppingListResult<{ item: ShoppingListItemView }>> {
  const now = new Date();
  const [row] = await db()
    .update(shoppingListItems)
    .set({
      checked: opts.checked,
      checkedAt: opts.checked ? now : null,
      updatedAt: now,
    })
    .where(
      and(
        eq(shoppingListItems.id, opts.id),
        eq(shoppingListItems.flatId, opts.flatId),
      ),
    )
    .returning();
  if (!row) return { ok: false, error: "Item not found." };
  return { ok: true, item: toView(row) };
}

export async function removeShoppingListItem(opts: {
  flatId: string;
  id: string;
}): Promise<ShoppingListResult> {
  const deleted = await db()
    .delete(shoppingListItems)
    .where(
      and(
        eq(shoppingListItems.id, opts.id),
        eq(shoppingListItems.flatId, opts.flatId),
      ),
    )
    .returning({ id: shoppingListItems.id });
  if (deleted.length === 0) return { ok: false, error: "Item not found." };
  return { ok: true };
}

export async function clearCheckedShoppingListItems(
  flatId: string,
): Promise<ShoppingListResult> {
  await db()
    .delete(shoppingListItems)
    .where(
      and(
        eq(shoppingListItems.flatId, flatId),
        eq(shoppingListItems.checked, true),
      ),
    );
  return { ok: true };
}

async function uncheckedDisplayTexts(flatId: string): Promise<Set<string>> {
  const rows = await db()
    .select({ displayText: shoppingListItems.displayText })
    .from(shoppingListItems)
    .where(
      and(
        eq(shoppingListItems.flatId, flatId),
        eq(shoppingListItems.checked, false),
      ),
    );
  return new Set(rows.map((r) => r.displayText.toLocaleLowerCase()));
}

async function finaliseDisplayTexts(flatId: string): Promise<string[]> {
  const [flat] = await db()
    .select({ dedupGroups: flats.dedupGroups })
    .from(flats)
    .where(eq(flats.id, flatId))
    .limit(1);
  const groups = flat?.dedupGroups ?? [];
  if (groups.length > 0) {
    return groups.map((g) => g.displayText);
  }
  const input = await buildDedupInput(flatId);
  return input.items.map((it) =>
    formatIngredient({ amount: it.amount, unit: it.unit, item: it.item }, 1),
  );
}

/**
 * After Finalise, copy the combined buyable lines onto the running
 * shopping list. Unchecked duplicates (same display text) are skipped
 * so a second Finalise does not pile the same open line twice.
 */
export async function appendFinalisedItemsToShoppingList(
  flatId: string,
): Promise<void> {
  const texts = await finaliseDisplayTexts(flatId);
  if (texts.length === 0) return;
  const existing = await uncheckedDisplayTexts(flatId);
  for (const text of texts) {
    const normalized = normalizeDisplayText(text);
    if (!normalized.ok) continue;
    const key = normalized.value.toLocaleLowerCase();
    if (existing.has(key)) continue;
    existing.add(key);
    await addShoppingListItem({
      flatId,
      id: crypto.randomUUID(),
      displayText: normalized.value,
      source: "finalise",
    });
  }
}
