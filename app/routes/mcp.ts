import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Route } from "./+types/mcp";
import { tryGetMcpContext } from "../auth/oauth-token";
import {
  createRecipe,
  editRecipe,
  getRecipeForFlat,
  resolvePhoto,
  searchRecipes,
  type FlatRecipe,
  type PhotoInput,
  type RecipeListItem,
} from "../lib/recipes";
import { importRecipe } from "../lib/recipe-import";
import { exportAnalysisTables } from "../lib/analysis-export";
import { getPlanForMcp } from "../lib/kitchen-data";
import {
  PLAN_NOTE_MAX,
  addToDraft,
  backToDraft,
  markCooked,
  removeFromDraft,
  reorderLane,
  setCook,
  setNote,
  setPortions,
} from "../lib/kitchen";
import {
  SHOPPING_ITEM_MAX,
  addShoppingListItem,
  clearCheckedShoppingListItems,
  loadShoppingList,
  removeShoppingListItem,
  setShoppingListItemChecked,
  type ShoppingListItemView,
} from "../lib/shopping-list";
import { SHOPPING_LIST_ENABLED } from "../lib/features";

const UUID_SCHEMA = z.guid("Recipe id must be a UUID.");
const INSTANCE_UUID = z.guid("Instance id must be a UUID.");
const ITEM_UUID = z.guid("Item id must be a UUID.");

const ingredientSchema = z.object({
  amount: z.string().optional(),
  unit: z.string().optional(),
  item: z.string().trim().min(1).max(200),
});

const photoString = z
  .string()
  .trim()
  .min(1)
  .describe("An https URL, or a data URL (data:image/jpeg;base64,...).");

const chatGptPhotoFile = z
  .object({
    download_url: z.string().trim().min(1),
    file_id: z.string().trim().min(1),
    mime_type: z.string().optional(),
    file_name: z.string().optional(),
  })
  .strict()
  .describe(
    "A file ChatGPT attached. ChatGPT fills download_url and file_id.",
  );

const photoParam = z
  .union([photoString, chatGptPhotoFile])
  .describe(
    "Required. Pass fetch_recipe's https URL through unchanged, a data URL, or a ChatGPT file {download_url, file_id}.",
  );

/** Older clients and kochbuch_get_recipe still use photoUrl for a public cover URL. */
const photoUrlAlias = z
  .string()
  .url()
  .optional()
  .describe(
    "Alias for photo when the cover is a public https URL. Prefer photo.",
  );

/** ChatGPT fills `photo` from an attached file instead of the model copying bytes. */
const photoFileMeta = {
  "openai/fileParams": ["photo"],
};

const addRecipeInput = {
  name: z.string().trim().min(1).max(200).describe("Recipe name"),
  baseQuantity: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .describe("How many portions the listed amounts make"),
  ingredients: z
    .array(ingredientSchema)
    .min(1)
    .describe(
      "Ingredient lines, in order. Do not list kitchen staples like salt, pepper, sugar, or oil here — assume the cook already has them. Mention their amounts inline in the steps instead.",
    ),
  steps: z
    .string()
    .default("")
    .describe(
      "Free-text cooking steps. Give the amounts of kitchen staples (salt, pepper, sugar, oil) inline here rather than listing them as ingredients.",
    ),
  sourceUrl: z.string().url().optional().describe("Where the recipe came from"),
  photo: photoParam,
  photoUrl: photoUrlAlias,
};

const recipeIdSchema = UUID_SCHEMA.describe("Recipe id");

const searchRecipesInput = {
  query: z
    .string()
    .default("")
    .describe("Free-text search. Leave empty to list recent recipes."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Maximum number of results to return (1-50)."),
};

const getRecipeInput = {
  id: recipeIdSchema,
};

const editRecipeInput = {
  id: recipeIdSchema,
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Replace the recipe name"),
  baseQuantity: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe("Replace the base quantity"),
  ingredients: z
    .array(ingredientSchema)
    .min(1)
    .optional()
    .describe(
      "Replace the full ingredient list. Do not list kitchen staples like salt, pepper, sugar, or oil here — assume the cook already has them. Mention their amounts inline in the steps instead.",
    ),
  steps: z
    .string()
    .optional()
    .describe(
      "Replace the steps text; use an empty string to clear it. Give the amounts of kitchen staples (salt, pepper, sugar, oil) inline here rather than listing them as ingredients.",
    ),
  sourceUrl: z
    .string()
    .url()
    .nullable()
    .optional()
    .describe("Replace the source URL; pass null to clear it"),
  photo: photoParam
    .optional()
    .describe(
      "Replace the cover. Omit to leave the current cover. Same value as kochbuch_add_recipe's photo.",
    ),
  photoUrl: photoUrlAlias.describe(
    "Alias for photo when replacing the cover with a public https URL. Prefer photo.",
  ),
  removePhoto: z
    .boolean()
    .default(false)
    .optional()
    .describe("Remove the current recipe photo"),
};

const PLAN_SHAPE_DOC =
  "Returns JSON: { draft: PlanEntry[], stock: PlanEntry[], members: { id, displayName }[] }. " +
  "PlanEntry: { id (instance id), recipeId, recipeName, portions, position, cook: { id, displayName } | null, note }. " +
  "cook.displayName is null if that member left the flat. " +
  "Use members[].id as cookId for set_cook / add_to_draft. Use entry id as instanceId for mutations. " +
  "Promoting draft → in stock (finalise / shopping handoff) is UI-only and not available here.";

const updatePlanInput = {
  action: z
    .enum([
      "add_to_draft",
      "remove_from_draft",
      "set_portions",
      "set_cook",
      "set_note",
      "reorder",
      "back_to_draft",
      "mark_cooked",
    ])
    .describe(
      "Mutation to apply. Finalise (draft → in stock) is not available via MCP — use the Cookbook UI.",
    ),
  recipeId: UUID_SCHEMA.optional().describe("Required for add_to_draft"),
  instanceId: INSTANCE_UUID.optional().describe(
    "Required for remove_from_draft, set_portions, set_cook, set_note, back_to_draft, mark_cooked",
  ),
  portions: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe(
      "Portions (1–1000). For add_to_draft / set_portions (draft only)",
    ),
  cookId: UUID_SCHEMA.nullable()
    .optional()
    .describe(
      `Flat member id from plan.members, or null to unassign. Required for set_cook (omit only on add_to_draft).`,
    ),
  note: z
    .string()
    .max(PLAN_NOTE_MAX)
    .nullable()
    .optional()
    .describe(
      `Free-text note (max ${PLAN_NOTE_MAX} chars). Required for set_note — pass null/empty to clear. Optional on add_to_draft.`,
    ),
  list: z
    .enum(["draft", "in_stock"])
    .optional()
    .describe("Lane for reorder: draft or in_stock"),
  instanceIds: z
    .array(INSTANCE_UUID)
    .optional()
    .describe("Full ordered list of instance ids in that lane (reorder)"),
};

const SHOPPING_LIST_SHAPE_DOC =
  "Returns JSON: { items: ShoppingListItem[] }. " +
  "ShoppingListItem: { id, displayText, checked, source, updatedAt }. " +
  "source is manual (added by hand) or finalise (copied from a Finalise). " +
  "Use items[].id as itemId for set_checked and remove.";

const updateShoppingListInput = {
  action: z
    .enum(["add", "set_checked", "remove", "clear_checked"])
    .describe(
      "Mutation to apply: add a household item, check or uncheck a line, remove a line, or clear every checked line.",
    ),
  displayText: z
    .string()
    .optional()
    .describe(
      `Required for add. Item text, at most ${SHOPPING_ITEM_MAX} characters.`,
    ),
  itemId: ITEM_UUID.optional().describe(
    "Required for set_checked and remove. Shopping list item id from get_shopping_list.",
  ),
  checked: z
    .boolean()
    .optional()
    .describe(
      "Required for set_checked. true marks the item bought; false reopens it.",
    ),
};

type UpdateShoppingListArgs = {
  action: "add" | "set_checked" | "remove" | "clear_checked";
  displayText?: string;
  itemId?: string;
  checked?: boolean;
};

function shoppingListPayload(items: ShoppingListItemView[]) {
  return {
    items: items.map((item) => ({
      id: item.id,
      displayText: item.displayText,
      checked: item.checked,
      source: item.source,
      updatedAt: item.updatedAt,
    })),
  };
}

async function applyShoppingListUpdate(
  flatId: string,
  args: UpdateShoppingListArgs,
): Promise<
  | { ok: true; action: string; itemId?: string }
  | { ok: false; error: string }
> {
  switch (args.action) {
    case "add": {
      if (args.displayText === undefined) {
        return { ok: false, error: "displayText is required." };
      }
      const result = await addShoppingListItem({
        flatId,
        id: crypto.randomUUID(),
        displayText: args.displayText,
      });
      if (!result.ok) return result;
      return { ok: true, action: args.action, itemId: result.item.id };
    }
    case "set_checked": {
      if (!args.itemId || !ITEM_UUID.safeParse(args.itemId).success) {
        return { ok: false, error: "itemId is required and must be a UUID." };
      }
      if (args.checked === undefined) {
        return { ok: false, error: "checked is required." };
      }
      const result = await setShoppingListItemChecked({
        flatId,
        id: args.itemId,
        checked: args.checked,
      });
      if (!result.ok) return result;
      return { ok: true, action: args.action, itemId: args.itemId };
    }
    case "remove": {
      if (!args.itemId || !ITEM_UUID.safeParse(args.itemId).success) {
        return { ok: false, error: "itemId is required and must be a UUID." };
      }
      const result = await removeShoppingListItem({
        flatId,
        id: args.itemId,
      });
      if (!result.ok) return result;
      return { ok: true, action: args.action, itemId: args.itemId };
    }
    case "clear_checked": {
      const result = await clearCheckedShoppingListItems(flatId);
      if (!result.ok) return result;
      return { ok: true, action: args.action };
    }
    default:
      return { ok: false, error: "Unknown action." };
  }
}

type UpdatePlanArgs = {
  action:
    | "add_to_draft"
    | "remove_from_draft"
    | "set_portions"
    | "set_cook"
    | "set_note"
    | "reorder"
    | "back_to_draft"
    | "mark_cooked";
  recipeId?: string;
  instanceId?: string;
  portions?: number;
  cookId?: string | null;
  note?: string | null;
  list?: "draft" | "in_stock";
  instanceIds?: string[];
};

async function applyPlanUpdate(
  flatId: string,
  userId: string,
  args: UpdatePlanArgs,
): Promise<
  | { ok: true; action: string; instanceId?: string; created?: boolean }
  | { ok: false; error: string }
> {
  switch (args.action) {
    case "add_to_draft": {
      if (!args.recipeId || !UUID_SCHEMA.safeParse(args.recipeId).success) {
        return { ok: false, error: "recipeId is required and must be a UUID." };
      }
      const result = await addToDraft({
        flatId,
        recipeId: args.recipeId,
        portions: args.portions,
        note: args.note,
        cookId: args.cookId,
      });
      if (!result.ok) return result;
      return {
        ok: true,
        action: args.action,
        instanceId: result.instanceId,
        created: result.created,
      };
    }
    case "remove_from_draft": {
      if (
        !args.instanceId ||
        !INSTANCE_UUID.safeParse(args.instanceId).success
      ) {
        return {
          ok: false,
          error: "instanceId is required and must be a UUID.",
        };
      }
      const result = await removeFromDraft({
        flatId,
        instanceId: args.instanceId,
      });
      if (!result.ok) return result;
      return { ok: true, action: args.action, instanceId: args.instanceId };
    }
    case "set_portions": {
      if (
        !args.instanceId ||
        !INSTANCE_UUID.safeParse(args.instanceId).success
      ) {
        return {
          ok: false,
          error: "instanceId is required and must be a UUID.",
        };
      }
      if (args.portions === undefined) {
        return { ok: false, error: "portions is required." };
      }
      const result = await setPortions({
        flatId,
        instanceId: args.instanceId,
        portions: args.portions,
      });
      if (!result.ok) return result;
      return { ok: true, action: args.action, instanceId: args.instanceId };
    }
    case "set_cook": {
      if (
        !args.instanceId ||
        !INSTANCE_UUID.safeParse(args.instanceId).success
      ) {
        return {
          ok: false,
          error: "instanceId is required and must be a UUID.",
        };
      }
      if (args.cookId === undefined) {
        return {
          ok: false,
          error: "cookId is required (pass null to unassign).",
        };
      }
      if (args.cookId !== null && !UUID_SCHEMA.safeParse(args.cookId).success) {
        return { ok: false, error: "cookId must be a UUID or null." };
      }
      const result = await setCook({
        flatId,
        instanceId: args.instanceId,
        cookId: args.cookId,
      });
      if (!result.ok) return result;
      return { ok: true, action: args.action, instanceId: args.instanceId };
    }
    case "set_note": {
      if (
        !args.instanceId ||
        !INSTANCE_UUID.safeParse(args.instanceId).success
      ) {
        return {
          ok: false,
          error: "instanceId is required and must be a UUID.",
        };
      }
      if (args.note === undefined) {
        return {
          ok: false,
          error: "note is required (pass null or empty to clear).",
        };
      }
      const result = await setNote({
        flatId,
        instanceId: args.instanceId,
        note: args.note,
      });
      if (!result.ok) return result;
      return { ok: true, action: args.action, instanceId: args.instanceId };
    }
    case "reorder": {
      if (args.list !== "draft" && args.list !== "in_stock") {
        return { ok: false, error: "list must be draft or in_stock." };
      }
      if (!args.instanceIds || args.instanceIds.length === 0) {
        return { ok: false, error: "instanceIds is required." };
      }
      if (new Set(args.instanceIds).size !== args.instanceIds.length) {
        return { ok: false, error: "instanceIds must be unique." };
      }
      for (const id of args.instanceIds) {
        if (!INSTANCE_UUID.safeParse(id).success) {
          return { ok: false, error: "instanceIds must be UUIDs." };
        }
      }
      const result = await reorderLane({
        flatId,
        lane: args.list === "in_stock" ? "stock" : "draft",
        instanceIds: args.instanceIds,
      });
      if (!result.ok) return result;
      return { ok: true, action: args.action };
    }
    case "back_to_draft": {
      if (
        !args.instanceId ||
        !INSTANCE_UUID.safeParse(args.instanceId).success
      ) {
        return {
          ok: false,
          error: "instanceId is required and must be a UUID.",
        };
      }
      const result = await backToDraft({
        flatId,
        instanceId: args.instanceId,
      });
      if (!result.ok) return result;
      return { ok: true, action: args.action, instanceId: args.instanceId };
    }
    case "mark_cooked": {
      if (
        !args.instanceId ||
        !INSTANCE_UUID.safeParse(args.instanceId).success
      ) {
        return {
          ok: false,
          error: "instanceId is required and must be a UUID.",
        };
      }
      const result = await markCooked({
        flatId,
        userId,
        instanceId: args.instanceId,
      });
      if (!result.ok) return result;
      return { ok: true, action: args.action, instanceId: args.instanceId };
    }
    default:
      return { ok: false, error: "Unknown action." };
  }
}

/**
 * Edit may replace the cover or clear it, not both. Omitting `photo`
 * leaves the current cover alone.
 */
async function resolveEditPhoto(args: {
  photo?: PhotoInput;
  removePhoto?: boolean;
}): Promise<
  | {
      ok: true;
      photo?: { bytes: Uint8Array; contentType: string };
      removePhoto: boolean;
    }
  | { ok: false; error: string }
> {
  const hasPhoto = args.photo !== undefined;
  const remove = args.removePhoto === true;
  if (hasPhoto && remove) {
    return {
      ok: false,
      error: "photo and removePhoto cannot be used together.",
    };
  }
  if (hasPhoto && args.photo) {
    const decoded = await resolvePhoto(args.photo);
    if (!decoded.ok) return decoded;
    return {
      ok: true,
      photo: { bytes: decoded.bytes, contentType: decoded.contentType },
      removePhoto: false,
    };
  }
  return { ok: true, removePhoto: remove };
}

async function handle(request: Request): Promise<Response> {
  const ctx = await tryGetMcpContext(request);
  if (!ctx) {
    return unauthorized(request);
  }

  const server = new McpServer(
    { name: "kochbuch", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.registerTool(
    "kochbuch_add_recipe",
    {
      title: "Add a recipe",
      description:
        "Add a new recipe to the authenticated user's flat. photo is required: pass fetch_recipe's https URL through unchanged, a data URL, or a ChatGPT file {download_url, file_id}. photoUrl is accepted as an alias when the cover is a public https URL. A call without a photo is rejected and nothing is saved. Returns the recipe id and a URL to view it.",
      inputSchema: addRecipeInput,
      _meta: photoFileMeta,
    },
    async (args) => {
      let sourceHost: string | null = null;
      if (args.sourceUrl) {
        try {
          sourceHost = new URL(args.sourceUrl).host;
        } catch {
          return toolError("sourceUrl is not a valid URL.");
        }
      }

      const photo = await resolvePhoto(args.photo);
      if (!photo.ok) return toolError(photo.error);

      const { id } = await createRecipe({
        flatId: ctx.flat.id,
        name: args.name,
        baseQuantity: args.baseQuantity,
        sourceUrl: args.sourceUrl ?? null,
        sourceHost,
        steps: args.steps ?? "",
        ingredients: normalizeIngredients(args.ingredients),
        photo,
      });

      return jsonResult(recipeRefPayload(id, request));
    },
  );

  server.registerTool(
    "kochbuch_search_recipes",
    {
      title: "Search recipes",
      description:
        "Search the authenticated user's recipes by name, ingredients, or source host.",
      inputSchema: searchRecipesInput,
    },
    async (args) => {
      const recipes = await searchRecipes({
        flatId: ctx.flat.id,
        query: args.query ?? "",
        limit: args.limit ?? 20,
      });
      return jsonResult({
        query: args.query ?? "",
        results: recipes.map((recipe) => recipeListPayload(recipe, request)),
      });
    },
  );

  server.registerTool(
    "kochbuch_get_recipe",
    {
      title: "Get a recipe",
      description: "Fetch one recipe from the authenticated user's flat.",
      inputSchema: getRecipeInput,
    },
    async (args) => {
      if (!UUID_SCHEMA.safeParse(args.id).success)
        return toolError("Recipe id must be a UUID.");
      const recipe = await getRecipeForFlat({
        flatId: ctx.flat.id,
        id: args.id,
      });
      if (!recipe) return toolError("Recipe not found.");
      return jsonResult(recipePayload(recipe, request));
    },
  );

  server.registerTool(
    "kochbuch_edit_recipe",
    {
      title: "Edit a recipe",
      description:
        "Patch fields on an existing recipe in the authenticated user's flat. Returns the recipe id and a URL to view it. Replace the cover with photo (an https URL, a data URL, or a ChatGPT file {download_url, file_id}). Pass removePhoto to clear it. Use only one of those.",
      inputSchema: editRecipeInput,
      _meta: photoFileMeta,
    },
    async (args) => {
      if (!UUID_SCHEMA.safeParse(args.id).success)
        return toolError("Recipe id must be a UUID.");

      const resolved = await resolveEditPhoto(args);
      if (!resolved.ok) return toolError(resolved.error);
      const photo = resolved.photo;

      const recipe = await editRecipe({
        flatId: ctx.flat.id,
        id: args.id,
        patch: {
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.baseQuantity !== undefined
            ? { baseQuantity: args.baseQuantity }
            : {}),
          ...(args.steps !== undefined ? { steps: args.steps } : {}),
          ...(args.sourceUrl !== undefined
            ? { sourceUrl: args.sourceUrl }
            : {}),
          ...(args.ingredients
            ? { ingredients: normalizeIngredients(args.ingredients) }
            : {}),
          ...(photo ? { photo } : {}),
          ...(resolved.removePhoto ? { removePhoto: true } : {}),
        },
      });
      if (!recipe) return toolError("Recipe not found.");
      return jsonResult(recipeRefPayload(recipe.id, request));
    },
  );

  server.registerTool(
    "fetch_recipe",
    {
      title: "Fetch a recipe from a URL",
      description:
        "Resolve a recipe into a normalized payload that can be passed to kochbuch_add_recipe. Accepts any recipe page URL that exposes schema.org JSON-LD metadata (most recipe sites and food blogs), as well as kptncook share URLs, uids (7-8 chars), or oids (24 hex chars). Does not store anything — the agent should review and call kochbuch_add_recipe to actually save it. When photo is an https URL, pass that string unchanged as kochbuch_add_recipe's photo. If photo is null, add still requires a photo. kptncook imports require KPTNCOOK_API_KEY to be configured server-side.",
      inputSchema: {
        input: z
          .string()
          .trim()
          .min(1)
          .describe(
            "A recipe page URL (e.g. https://example.com/recipes/banana-bread), a kptncook share URL (e.g. https://share.kptncook.com/abc123), uid, or oid",
          ),
        includePhoto: z
          .boolean()
          .default(true)
          .describe(
            "Include the cover. When present, photo is the cover's https URL.",
          ),
      },
    },
    async (args) => {
      const result = await importRecipe(args.input, {
        includePhoto: args.includePhoto !== false,
      });
      if (!result.ok) return toolError(result.error);
      const r = result.recipe;
      return jsonResult({
        name: r.name,
        baseQuantity: r.baseQuantity,
        sourceUrl: r.sourceUrl,
        steps: r.steps,
        ingredients: r.ingredients,
        photo: r.photoUrl ?? null,
        note: r.photoUrl
          ? "Pass these fields to kochbuch_add_recipe. Pass photo through unchanged as the photo argument so the cover is stored."
          : "No cover was found. kochbuch_add_recipe still requires a photo: a data URL or an https URL.",
      });
    },
  );

  server.registerTool(
    "kochbuch_export_analysis",
    {
      title: "Export analysis tables",
      description:
        "Export the flat's cooking data as normalized JSON tables (recipes, ingredients, cooked) for local analysis. Save each array and load into DuckDB / pandas / SQLite — join ingredients.recipeId → recipes.id (and cooked.recipeId). Cook and recipe names are already on each cooked row. Does not include passwords, photos, steps, or draft/in-stock instances. For the live Draft / In stock plan, use kochbuch_get_plan / kochbuch_update_plan.",
      inputSchema: {},
    },
    async () => {
      const payload = await exportAnalysisTables(ctx.flat.id);
      return jsonResult(payload);
    },
  );

  server.registerTool(
    "kochbuch_get_plan",
    {
      title: "Get the meal plan",
      description:
        "Return the flat's current Draft and In stock plan entries plus household members. " +
        PLAN_SHAPE_DOC,
      inputSchema: {},
    },
    async () => {
      const plan = await getPlanForMcp(ctx.flat.id);
      return jsonResult(plan);
    },
  );

  server.registerTool(
    "kochbuch_update_plan",
    {
      title: "Update the meal plan",
      description:
        "Mutate Draft / In stock. Actions: add_to_draft (recipeId; optional portions, note, cookId), " +
        "remove_from_draft, set_portions (draft only), set_cook (requires cookId; null unassigns), " +
        "set_note (requires note; null/empty clears), reorder (list + unique instanceIds), " +
        "back_to_draft, mark_cooked. Does not finalise draft → in stock (UI-only). " +
        "On success returns { ok, plan, ... } where plan matches kochbuch_get_plan. " +
        PLAN_SHAPE_DOC,
      inputSchema: updatePlanInput,
    },
    async (args) => {
      const result = await applyPlanUpdate(ctx.flat.id, ctx.user.id, args);
      if (!result.ok) return toolError(result.error);
      const plan = await getPlanForMcp(ctx.flat.id);
      return jsonResult({ ...result, plan });
    },
  );

  if (SHOPPING_LIST_ENABLED) {
    server.registerTool(
      "kochbuch_get_shopping_list",
      {
        title: "Get the shopping list",
        description:
          "Return the flat's running shopping list: recipe lines from Finalise plus household items. " +
          SHOPPING_LIST_SHAPE_DOC,
        inputSchema: {},
      },
      async () => {
        const items = await loadShoppingList(ctx.flat.id);
        return jsonResult(shoppingListPayload(items));
      },
    );

    server.registerTool(
      "kochbuch_update_shopping_list",
      {
        title: "Update the shopping list",
        description:
          "Mutate the running shopping list. Actions: add (displayText), " +
          "set_checked (itemId + checked), remove (itemId), clear_checked. " +
          "On success returns { ok, list, ... } where list matches kochbuch_get_shopping_list. " +
          SHOPPING_LIST_SHAPE_DOC,
        inputSchema: updateShoppingListInput,
      },
      async (args) => {
        const result = await applyShoppingListUpdate(ctx.flat.id, args);
        if (!result.ok) return toolError(result.error);
        const items = await loadShoppingList(ctx.flat.id);
        return jsonResult({ ...result, list: shoppingListPayload(items) });
      },
    );
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    // Default is 4 MiB. A cover at the 5 MB photo cap is ~6.7 MB of base64,
    // so the bytes from fetch_recipe would be refused before validation.
    maxRequestBodySize: 8 * 1024 * 1024,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(await normalizeToolCallArgs(request));
  } finally {
    await server.close().catch(() => {});
  }
}

/**
 * Some MCP clients (observed in the wild) send `tools/call` without an
 * `arguments` field when the tool's inputSchema only contains optional /
 * defaulted fields. The SDK's zod validator rejects `undefined` against a
 * `z.object(...)` shape and the call fails with "Invalid arguments".
 * Default missing `arguments` to `{}` so defaults apply as intended.
 */
async function normalizeToolCallArgs(request: Request): Promise<Request> {
  if (request.method !== "POST") return request;
  const ct = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!ct.includes("application/json")) return request;
  const text = await request.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new Request(request, { body: text });
  }
  const messages = Array.isArray(body) ? body : [body];
  let changed = false;
  for (const message of messages) {
    if (
      message &&
      typeof message === "object" &&
      (message as { method?: unknown }).method === "tools/call"
    ) {
      const params = (message as { params?: Record<string, unknown> }).params;
      if (params && params.arguments === undefined) {
        params.arguments = {};
        changed = true;
      }
      if (params && aliasPhotoUrlArgument(params)) {
        changed = true;
      }
    }
  }
  const nextBody = changed ? JSON.stringify(body) : text;
  return new Request(request, { body: nextBody });
}

/**
 * `photo` is required on add, but older clients and `kochbuch_get_recipe`
 * still speak `photoUrl`. Copy a lone https `photoUrl` onto `photo` before
 * Zod validation so those calls are not rejected as a missing cover.
 */
function aliasPhotoUrlArgument(params: Record<string, unknown>): boolean {
  const name = params.name;
  if (name !== "kochbuch_add_recipe" && name !== "kochbuch_edit_recipe") {
    return false;
  }
  const args = params.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const rec = args as Record<string, unknown>;
  if (rec.photo !== undefined) return false;
  if (typeof rec.photoUrl !== "string") return false;
  const photoUrl = rec.photoUrl.trim();
  if (!photoUrl) return false;
  rec.photo = photoUrl;
  return true;
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

function jsonResult(payload: unknown) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(payload, null, 2) },
    ],
  };
}

function normalizeIngredients(
  ingredients: Array<{ amount?: string; unit?: string; item: string }>,
) {
  return ingredients.map((ingredient, position) => ({
    position,
    amount: ingredient.amount?.trim() ? ingredient.amount.trim() : null,
    unit: ingredient.unit?.trim() ? ingredient.unit.trim() : null,
    item: ingredient.item,
  }));
}

function recipeListPayload(recipe: RecipeListItem, request: Request) {
  const origin = new URL(request.url).origin;
  return {
    id: recipe.id,
    name: recipe.name,
    baseQuantity: recipe.baseQuantity,
    updatedAt: recipe.updatedAt.toISOString(),
    url: `${origin}/recipes/${recipe.id}`,
    publicUrl: `${origin}/r/${recipe.id}`,
  };
}

function recipeRefPayload(recipeId: string, request: Request) {
  const origin = new URL(request.url).origin;
  return {
    id: recipeId,
    url: `${origin}/recipes/${recipeId}`,
  };
}

function recipePayload(recipe: FlatRecipe, request: Request) {
  const origin = new URL(request.url).origin;
  return {
    id: recipe.id,
    name: recipe.name,
    baseQuantity: recipe.baseQuantity,
    steps: recipe.steps,
    sourceUrl: recipe.sourceUrl,
    sourceHost: recipe.sourceHost,
    photoUrl: recipe.photoBlobKey
      ? `${origin}/r/${recipe.id}/photo?v=${encodeURIComponent(recipe.photoBlobKey)}`
      : null,
    createdAt: recipe.createdAt.toISOString(),
    updatedAt: recipe.updatedAt.toISOString(),
    url: `${origin}/recipes/${recipe.id}`,
    publicUrl: `${origin}/r/${recipe.id}`,
    ingredients: recipe.ingredients.map((ingredient) => ({
      amount: ingredient.amount,
      unit: ingredient.unit,
      item: ingredient.item,
    })),
  };
}

function unauthorized(request: Request): Response {
  const origin = new URL(request.url).origin;
  // RFC 9728 §3.1 / §5.3: the resource_metadata URL is path-suffixed with
  // the resource path. Our resource is at /mcp.
  return new Response(
    JSON.stringify({
      error: "unauthorized",
      error_description: "Bearer token required",
    }),
    {
      status: 401,
      headers: {
        "content-type": "application/json",
        "www-authenticate": `Bearer realm="kochbuch", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      },
    },
  );
}

export async function loader({ request }: Route.LoaderArgs) {
  return handle(request);
}

export async function action({ request }: Route.ActionArgs) {
  return handle(request);
}
