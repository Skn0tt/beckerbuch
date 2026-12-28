import { Container } from "@mantine/core";
import { z } from "zod";
import type { Route } from "./+types/shop";
import { requireFlatMember } from "../auth/require";
import { requireCsrf, csrfTokenForSession } from "../auth/csrf.server";
import { isSameOrigin } from "../auth/origin";
import { ShoppingList } from "../components/shopping-list";
import { SHOPPING_LIST_ENABLED } from "../lib/features";
import { firstMessage, formDataToObject } from "../lib/form";
import { matchShopIcons } from "../lib/shop-icons";
import {
  addShoppingListItem,
  clearCheckedShoppingListItems,
  loadShoppingList,
  removeShoppingListItem,
  setShoppingListItemChecked,
} from "../lib/shopping-list";

function requireShoppingListEnabled() {
  if (!SHOPPING_LIST_ENABLED) {
    throw new Response("Not found.", { status: 404 });
  }
}

const uuid = z.guid("Invalid item.");

const ActionSchema = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal("add"),
    id: uuid,
    displayText: z.string(),
  }),
  z.object({
    intent: z.literal("set-checked"),
    id: uuid,
    checked: z.enum(["true", "false"]),
  }),
  z.object({
    intent: z.literal("remove"),
    id: uuid,
  }),
  z.object({ intent: z.literal("clear-checked") }),
]);

export async function loader({ request }: Route.LoaderArgs) {
  requireShoppingListEnabled();
  const ctx = await requireFlatMember(request);
  const items = await loadShoppingList(ctx.flat.id);
  const icons = await matchShopIcons(items.map((item) => item.displayText));
  return {
    flatId: ctx.flat.id,
    csrfToken: csrfTokenForSession(ctx.session.id),
    items: items.map((item) => ({
      ...item,
      iconId: icons.get(item.displayText) ?? null,
    })),
  };
}

export async function action({ request }: Route.ActionArgs) {
  requireShoppingListEnabled();
  if (!isSameOrigin(request)) {
    throw new Response("Bad origin.", { status: 403 });
  }
  const ctx = await requireFlatMember(request);
  await requireCsrf(request, ctx.session.id);
  const form = await request.formData();
  const parsed = ActionSchema.safeParse(formDataToObject(form));
  if (!parsed.success) {
    return { error: firstMessage(parsed.error) };
  }
  const action = parsed.data;

  if (action.intent === "add") {
    const result = await addShoppingListItem({
      flatId: ctx.flat.id,
      id: action.id,
      displayText: action.displayText,
    });
    if (!result.ok) return { error: result.error };
    return { ok: true };
  }

  if (action.intent === "set-checked") {
    const result = await setShoppingListItemChecked({
      flatId: ctx.flat.id,
      id: action.id,
      checked: action.checked === "true",
    });
    if (!result.ok) return { error: result.error };
    return { ok: true };
  }

  if (action.intent === "remove") {
    await removeShoppingListItem({ flatId: ctx.flat.id, id: action.id });
    return { ok: true };
  }

  await clearCheckedShoppingListItems(ctx.flat.id);
  return { ok: true };
}

export default function Shop({ loaderData }: Route.ComponentProps) {
  return (
    <Container size="sm" py="md">
      <ShoppingList
        flatId={loaderData.flatId}
        csrfToken={loaderData.csrfToken}
        initialItems={loaderData.items}
      />
    </Container>
  );
}
