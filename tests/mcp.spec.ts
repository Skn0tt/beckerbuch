import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { APIRequestContext, Page } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { test, expect } from "./fixtures";
import { login } from "./login";
import { geminiEmbeddingHandler } from "./mock-handlers";
import type { Proxy } from "./playwright-mocks/src";
import { SHOPPING_LIST_ENABLED } from "../app/lib/features";

// Set per-test from the `baseURL` fixture. Lives at module scope so
// the many helpers below don't all need plumbing — see beforeEach.
let BASE_URL = "";

test.beforeEach(async ({ baseURL, mocks }) => {
  if (!baseURL) throw new Error("baseURL fixture not set");
  BASE_URL = baseURL;
  await mocks.route(
    "https://generativelanguage.googleapis.com/**",
    geminiEmbeddingHandler(),
  );
});

// Smallest possible valid PNG: 1x1 transparent pixel.
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000005000156a4179f0000000049454e44ae426082",
  "hex",
);

function dataUrl(bytes: Buffer, type = "image/png"): string {
  return `data:${type};base64,${bytes.toString("base64")}`;
}

function mockHttpsPhoto(
  mocks: Proxy,
  url: string,
  body: Buffer | string,
  type: string,
) {
  return mocks.route(url, async (route) => {
    await route.fulfill({
      status: 200,
      body,
      headers: { "content-type": type },
    });
  });
}

// 16×16 solid cover, so the home-grid photo is obvious in the browser.
const RED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGPYYqRBEmIY1TCqYfhqAAAXUg4QugFqcwAAAABJRU5ErkJggg==",
  "base64",
);

function base64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function startRedirectCatcher(): Promise<{
  url: string;
  waitForCode: () => Promise<URL>;
  close: () => Promise<void>;
}> {
  let resolveUrl!: (u: URL) => void;
  const captured = new Promise<URL>((r) => {
    resolveUrl = r;
  });
  const server = createServer((req, res) => {
    const full = new URL(req.url ?? "/", "http://placeholder");
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    resolveUrl(full);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no addr");
  const url = `http://127.0.0.1:${addr.port}/cb`;
  return {
    url,
    waitForCode: () => captured,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

type OAuthResult = {
  accessToken: string;
  refreshToken: string;
  clientId: string;
  verifier: string;
};

async function registerClient(
  redirectUri: string,
): Promise<{ clientId: string }> {
  const res = await fetch(`${BASE_URL}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Playwright test client",
      redirect_uris: [redirectUri],
    }),
  });
  if (!res.ok)
    throw new Error(`register failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { client_id: string };
  return { clientId: body.client_id };
}

/**
 * Drive the browser through the full DCR + OAuth + token-exchange flow,
 * returning an access token. Assumes the page is already logged in.
 */
async function runOAuthFlow(
  page: import("@playwright/test").Page,
  opts: { decision: "approve" | "deny" } = { decision: "approve" },
): Promise<
  | { ok: true; tokens: OAuthResult }
  | { ok: false; error: string; state: string }
> {
  const catcher = await startRedirectCatcher();
  try {
    const { clientId } = await registerClient(catcher.url);
    const { verifier, challenge } = pkce();
    const state = base64url(randomBytes(16));

    const authorizeUrl = new URL(`${BASE_URL}/oauth/authorize`);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("redirect_uri", catcher.url);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("scope", "recipes:write");

    await page.goto(authorizeUrl.toString());
    await expect(
      page.getByRole("heading", { name: "Authorize access" }),
    ).toBeVisible();
    const buttonName = opts.decision === "approve" ? "Approve" : "Deny";
    await page.getByRole("button", { name: buttonName }).click();

    const cap = await catcher.waitForCode();
    expect(cap.searchParams.get("state")).toBe(state);

    const error = cap.searchParams.get("error");
    if (error) {
      return { ok: false, error, state: cap.searchParams.get("state") ?? "" };
    }

    const code = cap.searchParams.get("code");
    if (!code) throw new Error("no code in redirect");

    const tokenRes = await fetch(`${BASE_URL}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: catcher.url,
        code_verifier: verifier,
      }).toString(),
    });
    if (!tokenRes.ok)
      throw new Error(
        `token failed: ${tokenRes.status} ${await tokenRes.text()}`,
      );
    const tokenBody = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
    };

    return {
      ok: true,
      tokens: {
        accessToken: tokenBody.access_token,
        refreshToken: tokenBody.refresh_token,
        clientId,
        verifier,
      },
    };
  } finally {
    await catcher.close();
  }
}

async function mcpClient(accessToken: string): Promise<Client> {
  const client = new Client(
    { name: "playwright-test", version: "0.0.0" },
    { capabilities: {} },
  );
  const transport = new StreamableHTTPClientTransport(
    new URL(`${BASE_URL}/mcp`),
    {
      requestInit: {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    },
  );
  await client.connect(transport);
  return client;
}

function textFromToolResult(
  result: Awaited<ReturnType<Client["callTool"]>>,
): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  const text = content.find((part) => part.type === "text")?.text;
  if (!text) throw new Error("tool result did not contain text");
  return text;
}

function jsonFromToolResult<TResult>(
  result: Awaited<ReturnType<Client["callTool"]>>,
): TResult {
  return JSON.parse(textFromToolResult(result)) as TResult;
}

function recipeRefFromToolResult(
  result: Awaited<ReturnType<Client["callTool"]>>,
): { id: string; url: string } {
  const body = jsonFromToolResult<Record<string, unknown>>(result);
  expect(Object.keys(body).sort()).toEqual(["id", "url"]);
  expect(body.id).toEqual(expect.any(String));
  expect(body.url).toEqual(expect.any(String));
  return body as { id: string; url: string };
}

async function addRecipeViaMcp(
  client: Client,
  args: {
    name: string;
    baseQuantity?: number;
    ingredients?: Array<{ amount?: string; unit?: string; item: string }>;
    steps?: string;
    sourceUrl?: string;
    photo?: string;
  },
): Promise<string> {
  const callResult = await client.callTool({
    name: "kochbuch_add_recipe",
    arguments: {
      baseQuantity: 1,
      ingredients: [{ item: "water" }],
      // add_recipe rejects a missing photo. Callers that don't pass one
      // still get a tiny PNG so the rest of the suite can create recipes.
      ...("photo" in args ? {} : { photo: dataUrl(TINY_PNG) }),
      ...args,
    },
  });
  expect(callResult.isError).toBeFalsy();
  const body = recipeRefFromToolResult(callResult);
  const match = body.url.match(/\/recipes\/([0-9a-f-]{36})/);
  if (!match) throw new Error("tool did not return a recipe url");
  return match[1];
}

async function createIsolatedFlatAccessToken(
  page: Page,
  request: APIRequestContext,
): Promise<string> {
  await page.context().clearCookies();
  const adminRes = await request.post("/admin/tenants", {
    data: {},
    headers: { "X-Admin-Token": "test-admin-token" },
  });
  if (!adminRes.ok()) {
    throw new Error(
      `POST /admin/tenants failed (${adminRes.status()}): ${await adminRes.text()}`,
    );
  }
  const { inviteUrl } = (await adminRes.json()) as { inviteUrl: string };
  const slug = base64url(randomBytes(8));
  await page.goto(inviteUrl);
  await page.getByLabel("Email").fill(`other-${slug}@cookbook.test`);
  await page.getByLabel("Display name").fill(`Other Cook ${slug}`);
  await page
    .getByRole("textbox", { name: "Password" })
    .fill("cookbook-other-password");
  await page.getByRole("button", { name: "Create account & join" }).click();
  await page.waitForURL("/");
  const result = await runOAuthFlow(page);
  if (!result.ok) throw new Error("flow failed");
  return result.tokens.accessToken;
}

test.describe("MCP server", () => {
  test("add_recipe stores a photo passed as bytes", async ({ page, flat }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const callResult = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "MCP Pancakes",
        baseQuantity: 4,
        ingredients: [
          { amount: "200", unit: "g", item: "flour" },
          { amount: "300", unit: "ml", item: "milk" },
          { item: "salt" },
        ],
        steps: "Mix and fry.",
        photo: dataUrl(TINY_PNG),
      },
    });
    expect(callResult.isError).toBeFalsy();
    const addBody = recipeRefFromToolResult(callResult);
    expect(addBody.url).toContain(`/recipes/${addBody.id}`);
    await client.close();

    await page.goto("/");
    await expect(page.getByText("MCP Pancakes")).toBeVisible();
    await page.getByText("MCP Pancakes").click();
    await expect(page.getByRole("img", { name: /MCP Pancakes/i })).toBeVisible();
  });

  test("add_recipe with an https photo stores the image", async ({
    page,
    flat,
    mocks,
  }) => {
    await mockHttpsPhoto(
      mocks,
      "https://photos.example/ok.png",
      TINY_PNG,
      "image/png",
    );
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const callResult = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "MCP Photo Recipe",
        baseQuantity: 2,
        ingredients: [{ item: "water" }],
        photo: "https://photos.example/ok.png",
      },
    });
    expect(callResult.isError).toBeFalsy();
    await client.close();

    await page.goto("/");
    await page.getByText("MCP Photo Recipe").click();
    await expect(
      page.getByRole("img", { name: /MCP Photo Recipe/i }),
    ).toBeVisible();
  });

  test("add_recipe accepts photoUrl as an alias for an https photo", async ({
    page,
    flat,
    mocks,
  }) => {
    await mockHttpsPhoto(
      mocks,
      "https://photos.example/alias.png",
      TINY_PNG,
      "image/png",
    );
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const listed = await client.listTools();
    const addTool = listed.tools.find(
      (entry) => entry.name === "kochbuch_add_recipe",
    );
    expect(addTool?.inputSchema.required).toEqual(
      expect.arrayContaining(["photo"]),
    );
    expect(addTool?.inputSchema.properties).toEqual(
      expect.objectContaining({
        photo: expect.anything(),
        photoUrl: expect.anything(),
      }),
    );

    const callResult = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "MCP PhotoUrl Alias",
        baseQuantity: 2,
        ingredients: [{ item: "water" }],
        photoUrl: "https://photos.example/alias.png",
      },
    });
    expect(callResult.isError, textFromToolResult(callResult)).toBeFalsy();
    const id = recipeRefFromToolResult(callResult).id;
    const got = await client.callTool({
      name: "kochbuch_get_recipe",
      arguments: { id },
    });
    expect(
      jsonFromToolResult<{ photoUrl: string | null }>(got).photoUrl,
    ).toContain(`/r/${id}/photo`);
    await client.close();

    await page.goto("/");
    await page.getByText("MCP PhotoUrl Alias").click();
    await expect(
      page.getByRole("img", { name: /MCP PhotoUrl Alias/i }),
    ).toBeVisible();
  });

  test("add_recipe stores a photo passed as a ChatGPT file", async ({
    page,
    flat,
    mocks,
  }) => {
    await mockHttpsPhoto(
      mocks,
      "https://photos.example/openai.png",
      TINY_PNG,
      "image/png",
    );
    await mockHttpsPhoto(
      mocks,
      "https://photos.example/openai-edit.png",
      RED_PNG,
      "image/png",
    );
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const listed = await client.listTools();
    for (const name of ["kochbuch_add_recipe", "kochbuch_edit_recipe"]) {
      const tool = listed.tools.find((entry) => entry.name === name);
      expect(tool?._meta).toEqual({ "openai/fileParams": ["photo"] });
    }

    const callResult = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "OpenAI File",
        baseQuantity: 1,
        ingredients: [{ item: "water" }],
        photo: {
          download_url: "https://photos.example/openai.png",
          file_id: "file_openai",
          mime_type: "image/png",
          file_name: "cover.png",
        },
      },
    });
    expect(callResult.isError, textFromToolResult(callResult)).toBeFalsy();
    const id = recipeRefFromToolResult(callResult).id;

    const missing = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "File Id Only",
        baseQuantity: 1,
        ingredients: [{ item: "water" }],
        photo: { file_id: "file_only" },
      },
    });
    expect(missing.isError).toBe(true);

    const edited = await client.callTool({
      name: "kochbuch_edit_recipe",
      arguments: {
        id,
        photo: {
          download_url: "https://photos.example/openai-edit.png",
          file_id: "file_edit",
        },
      },
    });
    expect(edited.isError, textFromToolResult(edited)).toBeFalsy();

    const got = await client.callTool({
      name: "kochbuch_get_recipe",
      arguments: { id },
    });
    const photoUrl = jsonFromToolResult<{ photoUrl: string | null }>(got)
      .photoUrl;
    expect(photoUrl).toContain(`/r/${id}/photo`);
    const img = await page.request.get(photoUrl!);
    expect(img.headers()["content-type"]).toContain("image/png");
    expect(Buffer.from(await img.body()).equals(RED_PNG)).toBe(true);
    await client.close();

    await page.goto("/");
    await expect(page.getByText("File Id Only")).toHaveCount(0);
    await expect(page.getByText("OpenAI File")).toBeVisible();
  });

  test("add_recipe rejects a non-image https photo", async ({
    page,
    flat,
    mocks,
  }) => {
    await mockHttpsPhoto(
      mocks,
      "https://photos.example/note.txt",
      "not an image",
      "text/plain",
    );
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const callResult = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "Should Not Exist",
        baseQuantity: 1,
        ingredients: [{ item: "x" }],
        photo: "https://photos.example/note.txt",
      },
    });
    expect(callResult.isError).toBe(true);
    expect(textFromToolResult(callResult)).toBe(
      "Photo must be a JPEG, PNG, or WebP image.",
    );
    await client.close();

    await page.goto("/");
    await expect(page.getByText("Should Not Exist")).toHaveCount(0);
  });

  test("add_recipe with photo bytes stores the image", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const callResult = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "MCP Bytes Photo",
        baseQuantity: 2,
        ingredients: [{ item: "water" }],
        photo: dataUrl(RED_PNG),
      },
    });
    expect(callResult.isError).toBeFalsy();
    const { id } = recipeRefFromToolResult(callResult);

    const got = await client.callTool({
      name: "kochbuch_get_recipe",
      arguments: { id },
    });
    expect(got.isError).toBeFalsy();
    const photoUrl = jsonFromToolResult<{ photoUrl: string | null }>(
      got,
    ).photoUrl;
    expect(photoUrl).toContain(`/r/${id}/photo`);
    const img = await page.request.get(photoUrl!);
    expect(img.ok()).toBeTruthy();
    expect(img.headers()["content-type"]).toContain("image/png");
    expect(Buffer.from(await img.body()).equals(RED_PNG)).toBe(true);
    await client.close();

    await page.goto("/");
    const cover = page.getByRole("img", { name: "MCP Bytes Photo" });
    await expect(cover).toBeVisible();
    await expect
      .poll(async () =>
        cover.evaluate((el) => {
          const img = el as HTMLImageElement;
          return img.complete && img.naturalWidth > 0;
        }),
      )
      .toBe(true);
  });

  test("add_recipe rejects a null photo", async ({ page, flat }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const callResult = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "No Cover",
        baseQuantity: 1,
        ingredients: [{ item: "water" }],
        photo: null,
      },
    });
    expect(callResult.isError).toBe(true);
    expect(textFromToolResult(callResult)).toMatch(/photo/i);
    await client.close();

    await page.goto("/");
    await expect(page.getByText("No Cover")).toHaveCount(0);
  });

  test("add_recipe rejects non-image photo bytes", async ({ page, flat }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const callResult = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "Should Not Exist Bytes",
        baseQuantity: 1,
        ingredients: [{ item: "x" }],
        photo: dataUrl(Buffer.from("not an image"), "text/plain"),
      },
    });
    expect(callResult.isError).toBe(true);
    expect(textFromToolResult(callResult)).toBe(
      "Photo must be a JPEG, PNG, or WebP image.",
    );
    await client.close();

    await page.goto("/");
    await expect(page.getByText("Should Not Exist Bytes")).toHaveCount(0);
  });

  test("add_recipe rejects invalid or oversized photo base64", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const invalid = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "Bad Base64",
        baseQuantity: 1,
        ingredients: [{ item: "x" }],
        photo: "data:image/png;base64,not base64!!!",
      },
    });
    expect(invalid.isError).toBe(true);
    expect(textFromToolResult(invalid)).toBe("Photo base64 is not valid.");

    // Just over the 5 MB photo cap once decoded, and still under the MCP
    // request-body limit so the photo validator is what rejects it.
    const oversizedBase64 = "A".repeat(
      Math.ceil((5 * 1024 * 1024) / 3) * 4 + 8,
    );
    const oversized = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "Huge Photo",
        baseQuantity: 1,
        ingredients: [{ item: "x" }],
        photo: `data:image/png;base64,${oversizedBase64}`,
      },
    });
    expect(oversized.isError).toBe(true);
    expect(textFromToolResult(oversized)).toBe(
      "Photo is too large (max 5 MB).",
    );
    await client.close();

    await page.goto("/");
    await expect(page.getByText("Bad Base64")).toHaveCount(0);
    await expect(page.getByText("Huge Photo")).toHaveCount(0);
  });

  test("add_recipe rejects a photo that is not a data URL or https", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    for (const [name, photo] of [
      ["Http Photo", "http://example.com/a.png"],
      ["Plain Photo", "not a photo"],
    ] as const) {
      const callResult = await client.callTool({
        name: "kochbuch_add_recipe",
        arguments: {
          name,
          baseQuantity: 1,
          ingredients: [{ item: "x" }],
          photo,
        },
      });
      expect(callResult.isError).toBe(true);
      expect(textFromToolResult(callResult)).toBe(
        "photo must be a data URL or an https URL.",
      );
    }
    await client.close();

    await page.goto("/");
    await expect(page.getByText("Http Photo")).toHaveCount(0);
    await expect(page.getByText("Plain Photo")).toHaveCount(0);
  });

  test("add_recipe rejects empty ingredients", async ({ page, flat }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    // SDK validates the inputSchema and returns an error result.
    const callResult = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "Empty",
        baseQuantity: 1,
        ingredients: [],
        photo: dataUrl(TINY_PNG),
      },
    });
    expect(callResult.isError).toBe(true);
    await client.close();
  });

  test("add_recipe rejects a call with no photo", async ({ page, flat }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const callResult = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "No Photo",
        baseQuantity: 1,
        ingredients: [{ item: "water" }],
      },
    });
    expect(callResult.isError).toBe(true);
    expect(textFromToolResult(callResult)).toMatch(/photo/i);

    const generated = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "Generated",
        baseQuantity: 1,
        ingredients: [{ item: "water" }],
        photoSource: "generate",
      },
    });
    expect(generated.isError).toBe(true);
    expect(textFromToolResult(generated)).toMatch(/photo/i);
    await client.close();

    await page.goto("/");
    await expect(page.getByText("No Photo")).toHaveCount(0);
    await expect(page.getByText("Generated")).toHaveCount(0);
  });

  test("search_recipes returns matches, empty results, and respects limit", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    await addRecipeViaMcp(client, {
      name: "Pasta al limone",
      ingredients: [{ item: "spaghetti" }],
    });
    await addRecipeViaMcp(client, {
      name: "Chicken curry",
      ingredients: [{ item: "chicken" }],
    });
    await addRecipeViaMcp(client, {
      name: "Sourdough loaf",
      ingredients: [{ item: "flour" }],
      sourceUrl: "https://kingarthur.example.com/loaf",
    });

    const byName = await client.callTool({
      name: "kochbuch_search_recipes",
      arguments: { query: "chick", limit: 1 },
    });
    expect(byName.isError).toBeFalsy();
    const byNameBody = jsonFromToolResult<{
      results: Array<{ name: string; url: string; publicUrl: string }>;
    }>(byName);
    expect(byNameBody.results).toHaveLength(1);
    expect(byNameBody.results[0]?.name).toBe("Chicken curry");
    expect(byNameBody.results[0]?.url).toContain("/recipes/");
    expect(byNameBody.results[0]?.publicUrl).toContain("/r/");

    const bySource = await client.callTool({
      name: "kochbuch_search_recipes",
      arguments: { query: "kingarthur", limit: 5 },
    });
    expect(bySource.isError).toBeFalsy();
    const bySourceBody = jsonFromToolResult<{
      results: Array<{ name: string }>;
    }>(bySource);
    expect(bySourceBody.results.map((recipe) => recipe.name)).toEqual([
      "Sourdough loaf",
    ]);

    const miss = await client.callTool({
      name: "kochbuch_search_recipes",
      arguments: { query: "nothingmatchesthis", limit: 5 },
    });
    expect(miss.isError).toBeFalsy();
    expect(
      jsonFromToolResult<{ results: unknown[] }>(miss).results,
    ).toHaveLength(0);

    const limited = await client.callTool({
      name: "kochbuch_search_recipes",
      arguments: { limit: 2 },
    });
    expect(limited.isError).toBeFalsy();
    expect(
      jsonFromToolResult<{ results: unknown[] }>(limited).results,
    ).toHaveLength(2);

    const deterministicA = await client.callTool({
      name: "kochbuch_search_recipes",
      arguments: { limit: 10 },
    });
    expect(deterministicA.isError).toBeFalsy();
    const deterministicABody = jsonFromToolResult<{
      results: Array<{ id: string; name: string }>;
    }>(deterministicA);

    const deterministicB = await client.callTool({
      name: "kochbuch_search_recipes",
      arguments: { limit: 10 },
    });
    expect(deterministicB.isError).toBeFalsy();
    const deterministicBBody = jsonFromToolResult<{
      results: Array<{ id: string; name: string }>;
    }>(deterministicB);
    expect(deterministicBBody.results.map((recipe) => recipe.id)).toEqual(
      deterministicABody.results.map((recipe) => recipe.id),
    );

    await client.close();
  });

  test("get_recipe returns flat-owned recipes and hides other flats", async ({
    page,
    flat,
    request,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const recipeId = await addRecipeViaMcp(client, {
      name: "MCP Soup",
      baseQuantity: 4,
      ingredients: [
        { amount: "1", unit: "l", item: "water" },
        { item: "salt" },
      ],
      steps: "Boil.",
      sourceUrl: "https://example.com/soup",
    });

    const getResult = await client.callTool({
      name: "kochbuch_get_recipe",
      arguments: { id: recipeId },
    });
    expect(getResult.isError).toBeFalsy();
    const recipe = jsonFromToolResult<{
      id: string;
      name: string;
      baseQuantity: number;
      steps: string;
      sourceHost: string | null;
      photoUrl: string | null;
      ingredients: Array<{
        amount: string | null;
        unit: string | null;
        item: string;
      }>;
    }>(getResult);
    expect(recipe.id).toBe(recipeId);
    expect(recipe.name).toBe("MCP Soup");
    expect(recipe.baseQuantity).toBe(4);
    expect(recipe.steps).toBe("Boil.");
    expect(recipe.sourceHost).toBe("example.com");
    expect(recipe.photoUrl).toContain(`/r/${recipeId}/photo`);
    expect(recipe.ingredients).toEqual([
      { amount: "1", unit: "l", item: "water" },
      { amount: null, unit: null, item: "salt" },
    ]);
    await client.close();

    const otherAccessToken = await createIsolatedFlatAccessToken(page, request);
    const otherClient = await mcpClient(otherAccessToken);
    const otherGet = await otherClient.callTool({
      name: "kochbuch_get_recipe",
      arguments: { id: recipeId },
    });
    expect(otherGet.isError).toBe(true);
    expect(textFromToolResult(otherGet)).toBe("Recipe not found.");
    await otherClient.close();
  });

  test("edit_recipe patches recipe fields and replaces ingredients", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const recipeId = await addRecipeViaMcp(client, {
      name: "Old Name",
      baseQuantity: 2,
      ingredients: [{ amount: "1", unit: "cup", item: "rice" }],
      steps: "Old steps",
    });

    const editName = await client.callTool({
      name: "kochbuch_edit_recipe",
      arguments: { id: recipeId, name: "New Name" },
    });
    expect(editName.isError).toBeFalsy();
    expect(recipeRefFromToolResult(editName)).toEqual({
      id: recipeId,
      url: `${BASE_URL}/recipes/${recipeId}`,
    });

    const editIngredients = await client.callTool({
      name: "kochbuch_edit_recipe",
      arguments: {
        id: recipeId,
        ingredients: [
          { amount: "200", unit: "g", item: "pasta" },
          { item: "pepper" },
        ],
      },
    });
    expect(editIngredients.isError).toBeFalsy();
    expect(recipeRefFromToolResult(editIngredients)).toEqual({
      id: recipeId,
      url: `${BASE_URL}/recipes/${recipeId}`,
    });

    await client.close();

    await page.goto(`/recipes/${recipeId}`);
    await expect(page.getByRole("heading", { name: "New Name" })).toBeVisible();
    await expect(page.getByText("200 g pasta")).toBeVisible();
    await expect(page.getByText("pepper")).toBeVisible();
    await expect(page.getByText("1 cup rice")).toHaveCount(0);
  });

  test("edit_recipe can add and remove a photo", async ({
    page,
    flat,
    mocks,
  }) => {
    await mockHttpsPhoto(
      mocks,
      "https://photos.example/edit.png",
      TINY_PNG,
      "image/png",
    );
    await login(page, flat.user);
      const result = await runOAuthFlow(page);
      if (!result.ok) throw new Error("flow failed");
      const client = await mcpClient(result.tokens.accessToken);

      const recipeId = await addRecipeViaMcp(client, {
        name: "Photo Patch",
        ingredients: [{ item: "water" }],
      });

      const addPhoto = await client.callTool({
        name: "kochbuch_edit_recipe",
        arguments: {
          id: recipeId,
          photoUrl: "https://photos.example/edit.png",
        },
      });
      expect(addPhoto.isError).toBeFalsy();
      expect(recipeRefFromToolResult(addPhoto)).toEqual({
        id: recipeId,
        url: `${BASE_URL}/recipes/${recipeId}`,
      });
      const getAfterAddPhoto = await client.callTool({
        name: "kochbuch_get_recipe",
        arguments: { id: recipeId },
      });
      expect(getAfterAddPhoto.isError).toBeFalsy();
      expect(
        jsonFromToolResult<{ photoUrl: string | null }>(getAfterAddPhoto)
          .photoUrl,
      ).toContain(`/r/${recipeId}/photo`);

      await page.goto(`/recipes/${recipeId}`);
      await expect(
        page.getByRole("img", { name: /Photo Patch/i }),
      ).toBeVisible();

      const removePhoto = await client.callTool({
        name: "kochbuch_edit_recipe",
        arguments: { id: recipeId, removePhoto: true },
      });
      expect(removePhoto.isError).toBeFalsy();
      expect(recipeRefFromToolResult(removePhoto)).toEqual({
        id: recipeId,
        url: `${BASE_URL}/recipes/${recipeId}`,
      });
      const getAfterRemovePhoto = await client.callTool({
        name: "kochbuch_get_recipe",
        arguments: { id: recipeId },
      });
      expect(getAfterRemovePhoto.isError).toBeFalsy();
      expect(
        jsonFromToolResult<{ photoUrl: string | null }>(getAfterRemovePhoto)
          .photoUrl,
      ).toBeNull();
      await client.close();

      await page.goto(`/recipes/${recipeId}`);
      await expect(page.getByRole("img", { name: /Photo Patch/i })).toHaveCount(
        0,
      );
  });

  test("edit_recipe replaces the cover from photo bytes", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const recipeId = await addRecipeViaMcp(client, {
      name: "Bytes Patch",
      ingredients: [{ item: "water" }],
    });

    const addPhoto = await client.callTool({
      name: "kochbuch_edit_recipe",
      arguments: {
        id: recipeId,
        photo: dataUrl(TINY_PNG),
      },
    });
    expect(addPhoto.isError).toBeFalsy();
    expect(recipeRefFromToolResult(addPhoto)).toEqual({
      id: recipeId,
      url: `${BASE_URL}/recipes/${recipeId}`,
    });

    const untouched = await client.callTool({
      name: "kochbuch_edit_recipe",
      arguments: { id: recipeId, name: "Bytes Patch" },
    });
    expect(untouched.isError).toBeFalsy();

    const got = await client.callTool({
      name: "kochbuch_get_recipe",
      arguments: { id: recipeId },
    });
    expect(got.isError).toBeFalsy();
    const photoUrl = jsonFromToolResult<{ photoUrl: string | null }>(
      got,
    ).photoUrl;
    expect(photoUrl).toContain(`/r/${recipeId}/photo`);
    const img = await page.request.get(photoUrl!);
    expect(img.ok()).toBeTruthy();
    expect(Buffer.from(await img.body()).equals(TINY_PNG)).toBe(true);
    await client.close();

    await page.goto(`/recipes/${recipeId}`);
    await expect(page.getByRole("img", { name: /Bytes Patch/i })).toBeVisible();
  });

  test("edit_recipe rejects cross-flat access and conflicting photo options", async ({
    page,
    flat,
    request,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const recipeId = await addRecipeViaMcp(client, {
      name: "Private Recipe",
      ingredients: [{ item: "water" }],
    });

    const conflictingBytes = await client.callTool({
      name: "kochbuch_edit_recipe",
      arguments: {
        id: recipeId,
        photo: dataUrl(TINY_PNG),
        removePhoto: true,
      },
    });
    expect(conflictingBytes.isError).toBe(true);
    expect(textFromToolResult(conflictingBytes)).toBe(
      "photo and removePhoto cannot be used together.",
    );
    await client.close();

    const otherAccessToken = await createIsolatedFlatAccessToken(page, request);
    const otherClient = await mcpClient(otherAccessToken);
    const otherEdit = await otherClient.callTool({
      name: "kochbuch_edit_recipe",
      arguments: { id: recipeId, name: "Should Not Work" },
    });
    expect(otherEdit.isError).toBe(true);
    expect(textFromToolResult(otherEdit)).toBe("Recipe not found.");
    await otherClient.close();
  });

  test("search_recipes works with no arguments at all", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    await addRecipeViaMcp(client, { name: "Only Recipe" });

    // Repro: Copilot was observed calling search with empty arguments.
    // Both `arguments: {}` and a fully omitted arguments field should work
    // and return recent recipes (limit defaults to 20, query defaults to "").
    const empty = await client.callTool({
      name: "kochbuch_search_recipes",
      arguments: {},
    });
    expect(empty.isError).toBeFalsy();
    const emptyBody = jsonFromToolResult<{
      query: string;
      results: Array<{ name: string }>;
    }>(empty);
    expect(emptyBody.query).toBe("");
    expect(emptyBody.results.map((r) => r.name)).toContain("Only Recipe");

    const missing = await client.callTool({
      name: "kochbuch_search_recipes",
    });
    expect(missing.isError).toBeFalsy();
    expect(
      jsonFromToolResult<{ results: Array<{ name: string }> }>(
        missing,
      ).results.map((r) => r.name),
    ).toContain("Only Recipe");

    await client.close();
  });

  test("edit_recipe accepts ingredients and baseQuantity together", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const recipeId = await addRecipeViaMcp(client, {
      name: "Combo Edit",
      baseQuantity: 2,
      ingredients: [{ amount: "1", unit: "cup", item: "rice" }],
    });

    // Repro: Copilot was observed editing a recipe with both ingredients
    // and baseQuantity in the same call.
    const editBoth = await client.callTool({
      name: "kochbuch_edit_recipe",
      arguments: {
        id: recipeId,
        baseQuantity: 6,
        ingredients: [
          { amount: "1", unit: "cup", item: "rice" },
          { amount: "2", unit: "tbsp", item: "soy sauce" },
        ],
      },
    });
    expect(editBoth.isError).toBeFalsy();
    expect(recipeRefFromToolResult(editBoth)).toEqual({
      id: recipeId,
      url: `${BASE_URL}/recipes/${recipeId}`,
    });
    const getEdited = await client.callTool({
      name: "kochbuch_get_recipe",
      arguments: { id: recipeId },
    });
    expect(getEdited.isError).toBeFalsy();
    const body = jsonFromToolResult<{
      baseQuantity: number;
      ingredients: Array<{
        amount: string | null;
        unit: string | null;
        item: string;
      }>;
    }>(getEdited);
    expect(body.baseQuantity).toBe(6);
    expect(body.ingredients).toEqual([
      { amount: "1", unit: "cup", item: "rice" },
      { amount: "2", unit: "tbsp", item: "soy sauce" },
    ]);

    await client.close();
  });

  test("/mcp returns 401 + WWW-Authenticate without a bearer", async () => {
    const res = await fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    // RFC 9728 §3.1: resource_metadata is path-suffixed with the resource path.
    expect(wwwAuth).toContain("/.well-known/oauth-protected-resource/mcp");
  });

  test("oauth-protected-resource metadata is served at both the bare and path-suffixed URLs", async () => {
    // RFC 9728 §3.1 / MCP 2025-06-18: clients construct the metadata URL by
    // appending the resource path to `.well-known/oauth-protected-resource`.
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const res = await fetch(`${BASE_URL}${path}`);
      expect(res.status, `${path} should respond 200`).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain(
        "application/json",
      );
      const body = (await res.json()) as {
        resource: string;
        authorization_servers: string[];
      };
      expect(body.resource).toBe(`${BASE_URL}/mcp`);
      expect(body.authorization_servers).toEqual([BASE_URL]);
    }
  });

  test("authorization-server metadata is served at oauth-authorization-server and openid-configuration", async () => {
    // Some MCP clients (e.g. Claude) probe /.well-known/openid-configuration
    // first before falling back to /.well-known/oauth-authorization-server.
    // Both must return the same AS metadata so DCR can proceed.
    for (const path of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/openid-configuration",
    ]) {
      const res = await fetch(`${BASE_URL}${path}`);
      expect(res.status, `${path} should respond 200`).toBe(200);
      const body = (await res.json()) as {
        issuer: string;
        registration_endpoint: string;
        authorization_endpoint: string;
        token_endpoint: string;
      };
      expect(body.issuer).toBe(BASE_URL);
      expect(body.registration_endpoint).toBe(`${BASE_URL}/oauth/register`);
      expect(body.authorization_endpoint).toBe(`${BASE_URL}/oauth/authorize`);
      expect(body.token_endpoint).toBe(`${BASE_URL}/oauth/token`);
    }
  });

  test("dynamic client registration is reachable at both /oauth/register and /register", async () => {
    // Some MCP clients (e.g. Claude) hardcode a bare /register endpoint as a
    // DCR fallback instead of honoring the advertised registration_endpoint.
    // Both paths must succeed so the OAuth flow can start.
    for (const path of ["/oauth/register", "/register"]) {
      const res = await fetch(`${BASE_URL}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: `probe ${path}`,
          redirect_uris: ["https://example.test/cb"],
        }),
      });
      expect(res.status, `${path} should 201`).toBe(201);
      const body = (await res.json()) as {
        client_id: string;
        client_id_issued_at: number;
        scope: string;
      };
      expect(body.client_id).toMatch(/^mcp_/);
      // RFC 7591 RECOMMENDS client_id_issued_at; some MCP clients (Claude)
      // abort the flow if the field is missing.
      expect(typeof body.client_id_issued_at).toBe("number");
      expect(body.client_id_issued_at).toBeGreaterThan(0);
      expect(body.scope).toBe("recipes:write");
    }
  });

  test("registration echoes a requested scope", async () => {
    const res = await fetch(`${BASE_URL}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "scoped",
        redirect_uris: ["https://example.test/cb"],
        scope: "recipes:write",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { scope: string };
    expect(body.scope).toBe("recipes:write");
  });

  test("registration accepts Cursor's multi-callback redirect_uris set", async () => {
    // Cursor DCR registers all three callbacks in one request. Rejecting the
    // private-use cursor:// URI aborts the whole registration and OAuth never
    // starts ("redirect_uri must be https or localhost").
    const redirectUris = [
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "https://www.cursor.com/agents/mcp/oauth/callback",
      "http://localhost:8787/callback",
    ];
    const res = await fetch(`${BASE_URL}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Cursor",
        redirect_uris: redirectUris,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { redirect_uris: string[] };
    expect(body.redirect_uris).toEqual(redirectUris);
  });

  test("registration accepts loopback http variants and rejects unsafe schemes", async () => {
    for (const uri of [
      "http://127.0.0.1:8787/callback",
      "http://[::1]:8787/callback",
      "vscode://anthropic.claude/oauth/callback",
    ]) {
      const res = await fetch(`${BASE_URL}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: `ok ${uri}`,
          redirect_uris: [uri],
        }),
      });
      expect(res.status, `${uri} should be accepted`).toBe(201);
    }

    for (const uri of [
      "http://example.com/callback",
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///etc/passwd",
    ]) {
      const res = await fetch(`${BASE_URL}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: `bad ${uri}`,
          redirect_uris: [uri],
        }),
      });
      expect(res.status, `${uri} should be rejected`).toBe(400);
      const body = (await res.json()) as {
        error: string;
        error_description: string;
      };
      expect(body.error).toBe("invalid_redirect_uri");
      expect(body.error_description).toMatch(/https|loopback|private-use/i);
    }
  });

  test("refresh token rotates and revokes the old one", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");

    const refresh = async (token: string) =>
      fetch(`${BASE_URL}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: token,
          client_id: result.tokens.clientId,
        }).toString(),
      });

    const r1 = await refresh(result.tokens.refreshToken);
    expect(r1.ok).toBe(true);
    const r1Body = (await r1.json()) as {
      access_token: string;
      refresh_token: string;
    };

    // Old refresh is now revoked.
    const r2 = await refresh(result.tokens.refreshToken);
    expect(r2.status).toBe(400);

    // New access token works.
    const client = await mcpClient(r1Body.access_token);
    const callResult = await client.callTool({
      name: "kochbuch_add_recipe",
      arguments: {
        name: "After Refresh",
        baseQuantity: 1,
        ingredients: [{ item: "tea" }],
        photo: dataUrl(TINY_PNG),
      },
    });
    expect(callResult.isError).toBeFalsy();
    await client.close();
  });

  test("deny on the consent screen returns access_denied", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page, { decision: "deny" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("access_denied");
    }
  });

  test("authorize approve returns an HTTP 302 to the redirect_uri (not a single-fetch 202)", async ({
    page,
    flat,
  }) => {
    // Regression test for the OAuth handoff bug where React Router's
    // <Form> submitted to /oauth/authorize.data and encoded the redirect
    // to the external redirect_uri (e.g. https://claude.ai/...) as a 202
    // single-fetch response that webview-based OAuth clients couldn't
    // follow. The authorize endpoint must respond with a real top-level
    // HTTP 302 so the browser follows it natively.
    await login(page, flat.user);
    const catcher = await startRedirectCatcher();
    try {
      const { clientId } = await registerClient(catcher.url);
      const { challenge } = pkce();
      const state = base64url(randomBytes(16));

      const params = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: catcher.url,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "recipes:write",
      });

      // GET the consent page so we can read the CSRF token out of the form.
      const consentRes = await page.request.get(
        `/oauth/authorize?${params.toString()}`,
      );
      expect(consentRes.status()).toBe(200);
      const html = await consentRes.text();
      const csrfMatch = html.match(/name="_csrf"\s+value="([^"]+)"/);
      if (!csrfMatch)
        throw new Error("could not find csrf token in consent page");
      const csrf = csrfMatch[1];

      // POST the approval and ensure we get a top-level 302 redirect to
      // the redirect_uri carrying the code+state, not a 202 single-fetch
      // response.
      const postRes = await page.request.post(
        `/oauth/authorize?${params.toString()}`,
        {
          form: {
            _csrf: csrf,
            query_string: params.toString(),
            decision: "approve",
          },
          headers: { origin: BASE_URL },
          maxRedirects: 0,
        },
      );
      expect(postRes.status()).toBe(302);
      const location = postRes.headers()["location"] ?? "";
      const locUrl = new URL(location);
      expect(`${locUrl.origin}${locUrl.pathname}`).toBe(catcher.url);
      expect(locUrl.searchParams.get("state")).toBe(state);
      expect(locUrl.searchParams.get("code")).toBeTruthy();
    } finally {
      await catcher.close();
    }
  });

  type AnalysisExportBody = {
    exportedAt: string;
    recipes: Array<{
      id: string;
      name: string;
      baseQuantity: number;
      sourceUrl: string | null;
      sourceHost: string | null;
      createdAt: string;
      updatedAt: string;
    }>;
    ingredients: Array<{
      id: string;
      recipeId: string;
      position: number;
      amount: string | null;
      unit: string | null;
      item: string;
    }>;
    cooked: Array<{
      id: string;
      recipeId: string;
      recipeName: string;
      targetQuantity: number;
      cookedAt: string;
      cookedBy: string | null;
      designatedCook: string | null;
      finalisedAt: string | null;
      note: string | null;
    }>;
  };

  async function finaliseAndMarkCooked(page: Page, recipeNames: string[]) {
    await page.goto("/kitchen");
    await page.getByRole("button", { name: "Finalise draft" }).click();
    await page.getByRole("button", { name: "Confirm finalise draft" }).click();
    await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);
    await page.goto("/kitchen");
    await page
      .getByText(`In stock ${recipeNames.length}`, { exact: true })
      .click();
    for (const name of recipeNames) {
      await page
        .getByRole("button", { name: `Mark ${name} as cooked` })
        .click();
      await page
        .getByRole("button", { name: `Confirm mark ${name} as cooked` })
        .click();
      await expect(
        page.getByRole("button", { name: `Mark ${name} as cooked` }),
      ).toHaveCount(0);
    }
    await expect(page.getByText("In stock 0", { exact: true })).toBeVisible();
  }

  test("export_analysis returns normalized tables for cooked recipes", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const pastaId = await addRecipeViaMcp(client, {
      name: "Export Pasta",
      baseQuantity: 2,
      ingredients: [
        { amount: "200", unit: "g", item: "spaghetti" },
        { amount: "1", item: "lemon" },
      ],
      steps: "Boil and zest.",
    });
    const curryId = await addRecipeViaMcp(client, {
      name: "Export Curry",
      baseQuantity: 4,
      ingredients: [
        { amount: "400", unit: "g", item: "chickpeas" },
        { amount: "1", unit: "tsp", item: "cumin" },
      ],
      steps: "Simmer.",
    });

    await page.goto(`/recipes/${pastaId}`);
    await page.getByRole("button", { name: "+ Add to draft" }).click();
    await expect(
      page.getByRole("button", { name: "✓ In draft" }),
    ).toBeVisible();
    await page.goto(`/recipes/${curryId}`);
    await page.getByRole("button", { name: "+ Add to draft" }).click();
    await expect(
      page.getByRole("button", { name: "✓ In draft" }),
    ).toBeVisible();
    await finaliseAndMarkCooked(page, ["Export Pasta", "Export Curry"]);

    const exportResult = await client.callTool({
      name: "kochbuch_export_analysis",
      arguments: {},
    });
    expect(exportResult.isError).toBeFalsy();
    const body = jsonFromToolResult<AnalysisExportBody>(exportResult);

    expect(body.exportedAt).toEqual(expect.any(String));
    expect(Date.parse(body.exportedAt)).not.toBeNaN();
    expect(Object.keys(body).sort()).toEqual([
      "cooked",
      "exportedAt",
      "ingredients",
      "recipes",
    ]);

    expect(body.recipes.map((r) => r.name).sort()).toEqual([
      "Export Curry",
      "Export Pasta",
    ]);
    const recipeIds = new Set(body.recipes.map((r) => r.id));
    expect(recipeIds.has(pastaId)).toBe(true);
    expect(recipeIds.has(curryId)).toBe(true);

    const items = body.ingredients.map((i) => i.item).sort();
    expect(items).toEqual(["chickpeas", "cumin", "lemon", "spaghetti"]);
    for (const ingredient of body.ingredients) {
      expect(recipeIds.has(ingredient.recipeId)).toBe(true);
    }
    const spaghetti = body.ingredients.find((i) => i.item === "spaghetti");
    expect(spaghetti).toMatchObject({
      recipeId: pastaId,
      amount: "200",
      unit: "g",
      position: 0,
    });

    expect(body.cooked).toHaveLength(2);
    expect(body.cooked.map((c) => c.recipeId).sort()).toEqual(
      [curryId, pastaId].sort(),
    );
    expect(body.cooked.map((c) => c.recipeName).sort()).toEqual([
      "Export Curry",
      "Export Pasta",
    ]);
    for (const row of body.cooked) {
      expect(row.cookedBy).toBe(flat.user.displayName);
      expect(row.designatedCook).toBeNull();
      expect(row.cookedAt).toEqual(expect.any(String));
      expect(Date.parse(row.cookedAt)).not.toBeNaN();
      expect(row.targetQuantity).toBeGreaterThan(0);
      expect(row.finalisedAt).toEqual(expect.any(String));
    }
    // Newest cook first.
    expect(Date.parse(body.cooked[0]!.cookedAt)).toBeGreaterThanOrEqual(
      Date.parse(body.cooked[1]!.cookedAt),
    );

    await client.close();
  });

  test("export_analysis is empty for a fresh flat and omits uncooked instances", async ({
    page,
    flat,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const emptyResult = await client.callTool({
      name: "kochbuch_export_analysis",
    });
    expect(emptyResult.isError).toBeFalsy();
    const empty = jsonFromToolResult<AnalysisExportBody>(emptyResult);
    expect(empty.recipes).toEqual([]);
    expect(empty.ingredients).toEqual([]);
    expect(empty.cooked).toEqual([]);

    const recipeId = await addRecipeViaMcp(client, {
      name: "Still In Draft",
      ingredients: [{ amount: "1", unit: "cup", item: "rice" }],
    });
    await page.goto(`/recipes/${recipeId}`);
    await page.getByRole("button", { name: "+ Add to draft" }).click();
    await expect(
      page.getByRole("button", { name: "✓ In draft" }),
    ).toBeVisible();

    const withDraft = await client.callTool({
      name: "kochbuch_export_analysis",
      arguments: {},
    });
    expect(withDraft.isError).toBeFalsy();
    const draftBody = jsonFromToolResult<AnalysisExportBody>(withDraft);
    expect(draftBody.recipes.map((r) => r.id)).toEqual([recipeId]);
    expect(draftBody.ingredients.map((i) => i.item)).toEqual(["rice"]);
    expect(draftBody.cooked).toEqual([]);

    await client.close();
  });

  test("export_analysis never leaks another flat's tables", async ({
    page,
    flat,
    request,
  }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const secretId = await addRecipeViaMcp(client, {
      name: "Secret Flat Recipe",
      ingredients: [{ item: "secret spice" }],
    });
    await page.goto(`/recipes/${secretId}`);
    await page.getByRole("button", { name: "+ Add to draft" }).click();
    await expect(
      page.getByRole("button", { name: "✓ In draft" }),
    ).toBeVisible();
    await finaliseAndMarkCooked(page, ["Secret Flat Recipe"]);
    await client.close();

    const otherAccessToken = await createIsolatedFlatAccessToken(page, request);
    const otherClient = await mcpClient(otherAccessToken);
    await addRecipeViaMcp(otherClient, {
      name: "Other Flat Only",
      ingredients: [{ item: "other beans" }],
    });

    const otherExport = await otherClient.callTool({
      name: "kochbuch_export_analysis",
      arguments: {},
    });
    expect(otherExport.isError).toBeFalsy();
    const body = jsonFromToolResult<AnalysisExportBody>(otherExport);
    expect(body.recipes.map((r) => r.name)).toEqual(["Other Flat Only"]);
    expect(body.recipes.map((r) => r.id)).not.toContain(secretId);
    expect(body.ingredients.map((i) => i.item)).toEqual(["other beans"]);
    expect(body.cooked).toEqual([]);
    expect(body.cooked.map((c) => c.cookedBy)).not.toContain(
      flat.user.displayName,
    );

    await otherClient.close();
  });

  type PlanEntry = {
    id: string;
    recipeId: string;
    recipeName: string;
    portions: number;
    position: number;
    cook: { id: string; displayName: string | null } | null;
    note: string | null;
  };
  type PlanBody = {
    draft: PlanEntry[];
    stock: PlanEntry[];
    members: Array<{ id: string; displayName: string }>;
  };
  type UpdatePlanBody = {
    ok: true;
    action: string;
    instanceId?: string;
    created?: boolean;
    plan: PlanBody;
  };

  async function finaliseDraftOnly(page: Page, expectedStockCount: number) {
    await page.goto("/kitchen");
    await page.getByRole("button", { name: "Finalise draft" }).click();
    await page.getByRole("button", { name: "Confirm finalise draft" }).click();
    await expect(page).toHaveURL(/\/h\/[0-9a-f-]{36}$/);
    await page.goto("/kitchen");
    await expect(
      page.getByText(`In stock ${expectedStockCount}`, { exact: true }),
    ).toBeVisible();
  }

  test("get_plan empty then add and edit draft", async ({ page, flat }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const emptyResult = await client.callTool({ name: "kochbuch_get_plan" });
    expect(emptyResult.isError).toBeFalsy();
    const empty = jsonFromToolResult<PlanBody>(emptyResult);
    expect(empty.draft).toEqual([]);
    expect(empty.stock).toEqual([]);
    expect(empty.members.map((m) => m.displayName)).toContain(
      flat.user.displayName,
    );
    const memberId = empty.members.find(
      (m) => m.displayName === flat.user.displayName,
    )!.id;

    const pastaId = await addRecipeViaMcp(client, {
      name: "Plan Pasta",
      baseQuantity: 2,
      ingredients: [{ amount: "200", unit: "g", item: "spaghetti" }],
    });
    const curryId = await addRecipeViaMcp(client, {
      name: "Plan Curry",
      baseQuantity: 4,
      ingredients: [{ amount: "400", unit: "g", item: "chickpeas" }],
    });

    const addPasta = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "add_to_draft",
        recipeId: pastaId,
        portions: 4,
        note: "Thu",
        cookId: memberId,
      },
    });
    expect(addPasta.isError).toBeFalsy();
    const pastaBody = jsonFromToolResult<UpdatePlanBody>(addPasta);
    expect(pastaBody.created).toBe(true);
    expect(pastaBody.plan.draft).toHaveLength(1);
    expect(pastaBody.plan.draft[0]).toMatchObject({
      recipeId: pastaId,
      recipeName: "Plan Pasta",
      portions: 4,
      note: "Thu",
      cook: { id: memberId, displayName: flat.user.displayName },
    });

    const addCurry = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: { action: "add_to_draft", recipeId: curryId },
    });
    expect(addCurry.isError).toBeFalsy();
    let plan = jsonFromToolResult<UpdatePlanBody>(addCurry).plan;
    expect(plan.draft.map((e) => e.recipeName)).toEqual([
      "Plan Pasta",
      "Plan Curry",
    ]);
    const curryInstanceId = plan.draft.find((e) => e.recipeId === curryId)!.id;
    const pastaInstanceId = plan.draft.find((e) => e.recipeId === pastaId)!.id;

    const setPortions = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "set_portions",
        instanceId: curryInstanceId,
        portions: 6,
      },
    });
    expect(setPortions.isError).toBeFalsy();

    const setNote = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "set_note",
        instanceId: curryInstanceId,
        note: "spicy",
      },
    });
    expect(setNote.isError).toBeFalsy();

    const setCook = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "set_cook",
        instanceId: curryInstanceId,
        cookId: memberId,
      },
    });
    expect(setCook.isError).toBeFalsy();

    const reorder = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "reorder",
        list: "draft",
        instanceIds: [curryInstanceId, pastaInstanceId],
      },
    });
    expect(reorder.isError).toBeFalsy();
    plan = jsonFromToolResult<UpdatePlanBody>(reorder).plan;
    expect(plan.draft.map((e) => e.recipeId)).toEqual([curryId, pastaId]);
    expect(plan.draft[0]).toMatchObject({
      portions: 6,
      note: "spicy",
      cook: { id: memberId, displayName: flat.user.displayName },
    });

    const remove = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: { action: "remove_from_draft", instanceId: curryInstanceId },
    });
    expect(remove.isError).toBeFalsy();
    plan = jsonFromToolResult<UpdatePlanBody>(remove).plan;
    expect(plan.draft.map((e) => e.recipeId)).toEqual([pastaId]);

    await client.close();
  });

  test("add_to_draft is idempotent but can enrich", async ({ page, flat }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const recipeId = await addRecipeViaMcp(client, {
      name: "Enrich Me",
      ingredients: [{ item: "beans" }],
    });
    const first = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: { action: "add_to_draft", recipeId },
    });
    expect(first.isError).toBeFalsy();
    const firstBody = jsonFromToolResult<UpdatePlanBody>(first);
    expect(firstBody.created).toBe(true);
    const instanceId = firstBody.instanceId!;

    const second = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "add_to_draft",
        recipeId,
        note: "leftovers",
        portions: 3,
      },
    });
    expect(second.isError).toBeFalsy();
    const secondBody = jsonFromToolResult<UpdatePlanBody>(second);
    expect(secondBody.created).toBe(false);
    expect(secondBody.instanceId).toBe(instanceId);
    expect(secondBody.plan.draft).toHaveLength(1);
    expect(secondBody.plan.draft[0]).toMatchObject({
      id: instanceId,
      portions: 3,
      note: "leftovers",
    });

    await client.close();
  });

  test("stock back_to_draft and mark_cooked", async ({ page, flat }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const aId = await addRecipeViaMcp(client, {
      name: "Stock A",
      ingredients: [{ item: "a" }],
    });
    const bId = await addRecipeViaMcp(client, {
      name: "Stock B",
      ingredients: [{ item: "b" }],
    });
    for (const recipeId of [aId, bId]) {
      const add = await client.callTool({
        name: "kochbuch_update_plan",
        arguments: { action: "add_to_draft", recipeId },
      });
      expect(add.isError).toBeFalsy();
    }

    await finaliseDraftOnly(page, 2);

    const afterFinalise = await client.callTool({ name: "kochbuch_get_plan" });
    expect(afterFinalise.isError).toBeFalsy();
    let plan = jsonFromToolResult<PlanBody>(afterFinalise);
    expect(plan.draft).toEqual([]);
    expect(plan.stock.map((e) => e.recipeId).sort()).toEqual([aId, bId].sort());
    const aInstance = plan.stock.find((e) => e.recipeId === aId)!;
    const bInstance = plan.stock.find((e) => e.recipeId === bId)!;

    const back = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: { action: "back_to_draft", instanceId: aInstance.id },
    });
    expect(back.isError).toBeFalsy();
    plan = jsonFromToolResult<UpdatePlanBody>(back).plan;
    expect(plan.draft.map((e) => e.recipeId)).toEqual([aId]);
    expect(plan.stock.map((e) => e.recipeId)).toEqual([bId]);

    const cooked = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: { action: "mark_cooked", instanceId: bInstance.id },
    });
    expect(cooked.isError).toBeFalsy();
    plan = jsonFromToolResult<UpdatePlanBody>(cooked).plan;
    expect(plan.stock).toEqual([]);
    expect(plan.draft.map((e) => e.recipeId)).toEqual([aId]);

    const exportResult = await client.callTool({
      name: "kochbuch_export_analysis",
      arguments: {},
    });
    expect(exportResult.isError).toBeFalsy();
    const exported = jsonFromToolResult<AnalysisExportBody>(exportResult);
    expect(exported.cooked.map((c) => c.recipeId)).toEqual([bId]);

    await client.close();
  });

  test("plan validation and isolation", async ({ page, flat, request }) => {
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const recipeA = await addRecipeViaMcp(client, {
      name: "Validate A",
      ingredients: [{ item: "salt" }],
    });
    const recipeB = await addRecipeViaMcp(client, {
      name: "Validate B",
      ingredients: [{ item: "pepper" }],
    });
    for (const recipeId of [recipeA, recipeB]) {
      const add = await client.callTool({
        name: "kochbuch_update_plan",
        arguments: { action: "add_to_draft", recipeId },
      });
      expect(add.isError).toBeFalsy();
    }

    let plan = jsonFromToolResult<PlanBody>(
      await client.callTool({ name: "kochbuch_get_plan" }),
    );
    const draftA = plan.draft.find((e) => e.recipeId === recipeA)!;
    const draftB = plan.draft.find((e) => e.recipeId === recipeB)!;

    const dupReorder = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "reorder",
        list: "draft",
        instanceIds: [draftA.id, draftA.id],
      },
    });
    expect(dupReorder.isError).toBeTruthy();
    expect(textFromToolResult(dupReorder)).toMatch(/unique/i);

    const incompleteReorder = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "reorder",
        list: "draft",
        instanceIds: [draftA.id],
      },
    });
    expect(incompleteReorder.isError).toBeTruthy();
    expect(textFromToolResult(incompleteReorder)).toMatch(/order/i);

    const omitCook = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: { action: "set_cook", instanceId: draftA.id },
    });
    expect(omitCook.isError).toBeTruthy();
    expect(textFromToolResult(omitCook)).toMatch(/cookId is required/i);

    const omitNote = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: { action: "set_note", instanceId: draftA.id },
    });
    expect(omitNote.isError).toBeTruthy();
    expect(textFromToolResult(omitNote)).toMatch(/note is required/i);

    // Clear note explicitly with null (allowed).
    await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "set_note",
        instanceId: draftA.id,
        note: "temp",
      },
    });
    const clearNote = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "set_note",
        instanceId: draftA.id,
        note: null,
      },
    });
    expect(clearNote.isError).toBeFalsy();
    expect(
      jsonFromToolResult<UpdatePlanBody>(clearNote).plan.draft.find(
        (e) => e.id === draftA.id,
      )!.note,
    ).toBeNull();

    // Keep draftB for stock tests after finalise — remove A first so stock count is 1.
    await client.callTool({
      name: "kochbuch_update_plan",
      arguments: { action: "remove_from_draft", instanceId: draftA.id },
    });
    await finaliseDraftOnly(page, 1);

    plan = jsonFromToolResult<PlanBody>(
      await client.callTool({ name: "kochbuch_get_plan" }),
    );
    const stockId = plan.stock[0]!.id;
    expect(stockId).toBe(draftB.id);

    const portionsOnStock = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: { action: "set_portions", instanceId: stockId, portions: 2 },
    });
    expect(portionsOnStock.isError).toBeTruthy();
    expect(textFromToolResult(portionsOnStock)).toMatch(/draft/i);

    const badCook = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "set_cook",
        instanceId: stockId,
        cookId: "00000000-0000-4000-8000-000000000099",
      },
    });
    expect(badCook.isError).toBeTruthy();
    expect(textFromToolResult(badCook)).toBe("Cook is not in this flat.");

    const stockReorder = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: {
        action: "reorder",
        list: "in_stock",
        instanceIds: [stockId],
      },
    });
    expect(stockReorder.isError).toBeFalsy();

    const otherAccessToken = await createIsolatedFlatAccessToken(page, request);
    const otherClient = await mcpClient(otherAccessToken);
    const otherPlan = jsonFromToolResult<PlanBody>(
      await otherClient.callTool({ name: "kochbuch_get_plan" }),
    );
    expect(otherPlan.draft).toEqual([]);
    expect(otherPlan.stock).toEqual([]);

    const otherMutate = await otherClient.callTool({
      name: "kochbuch_update_plan",
      arguments: { action: "mark_cooked", instanceId: stockId },
    });
    expect(otherMutate.isError).toBeTruthy();

    await otherClient.close();
    await client.close();
  });

  type ShoppingListItem = {
    id: string;
    displayText: string;
    checked: boolean;
    source: "manual" | "finalise";
    updatedAt: string;
  };
  type ShoppingListBody = { items: ShoppingListItem[] };
  type UpdateShoppingListBody = {
    ok: true;
    action: string;
    itemId?: string;
    list: ShoppingListBody;
  };

  test("shopping list tools stay hidden while the list is parked", async ({
    page,
    flat,
  }) => {
    test.skip(SHOPPING_LIST_ENABLED, "shopping list is enabled");
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name);
    expect(names).not.toContain("kochbuch_get_shopping_list");
    expect(names).not.toContain("kochbuch_update_shopping_list");
    expect(names).toContain("kochbuch_get_plan");
    await client.close();
  });

  test("get_shopping_list empty then add, check, and clear", async ({
    page,
    flat,
  }) => {
    test.skip(!SHOPPING_LIST_ENABLED, "shopping list is parked");
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const emptyResult = await client.callTool({
      name: "kochbuch_get_shopping_list",
    });
    expect(emptyResult.isError).toBeFalsy();
    expect(jsonFromToolResult<ShoppingListBody>(emptyResult).items).toEqual([]);

    const add = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "add", displayText: "  Toilet   paper  " },
    });
    expect(add.isError, textFromToolResult(add)).toBeFalsy();
    const added = jsonFromToolResult<UpdateShoppingListBody>(add);
    expect(added.ok).toBe(true);
    expect(added.action).toBe("add");
    expect(added.list.items).toHaveLength(1);
    expect(added.list.items[0]).toMatchObject({
      id: added.itemId,
      displayText: "Toilet paper",
      checked: false,
      source: "manual",
    });
    const itemId = added.itemId!;

    const check = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "set_checked", itemId, checked: true },
    });
    expect(check.isError).toBeFalsy();
    expect(
      jsonFromToolResult<UpdateShoppingListBody>(check).list.items[0],
    ).toMatchObject({ id: itemId, checked: true });

    const uncheck = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "set_checked", itemId, checked: false },
    });
    expect(uncheck.isError).toBeFalsy();
    expect(
      jsonFromToolResult<UpdateShoppingListBody>(uncheck).list.items[0],
    ).toMatchObject({ id: itemId, checked: false });

    await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "set_checked", itemId, checked: true },
    });
    const cleared = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "clear_checked" },
    });
    expect(cleared.isError).toBeFalsy();
    expect(
      jsonFromToolResult<UpdateShoppingListBody>(cleared).list.items,
    ).toEqual([]);

    await page.goto("/shop");
    await expect(
      page.getByText(
        "Nothing on the list yet. Finalise a draft or add a household item.",
      ),
    ).toBeVisible();

    await client.close();
  });

  test("shopping list remove and finalise lines", async ({ page, flat }) => {
    test.skip(!SHOPPING_LIST_ENABLED, "shopping list is parked");
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const recipeId = await addRecipeViaMcp(client, {
      name: "Shop Pasta",
      ingredients: [{ amount: "400", unit: "g", item: "spaghetti" }],
    });
    const addDraft = await client.callTool({
      name: "kochbuch_update_plan",
      arguments: { action: "add_to_draft", recipeId },
    });
    expect(addDraft.isError).toBeFalsy();
    await finaliseDraftOnly(page, 1);

    const afterFinalise = await client.callTool({
      name: "kochbuch_get_shopping_list",
    });
    expect(afterFinalise.isError).toBeFalsy();
    let list = jsonFromToolResult<ShoppingListBody>(afterFinalise);
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({
      displayText: "400 g spaghetti",
      checked: false,
      source: "finalise",
    });

    const addSoap = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "add", displayText: "Soap" },
    });
    expect(addSoap.isError).toBeFalsy();
    const soapId = jsonFromToolResult<UpdateShoppingListBody>(addSoap).itemId!;

    const remove = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "remove", itemId: soapId },
    });
    expect(remove.isError).toBeFalsy();
    list = jsonFromToolResult<UpdateShoppingListBody>(remove).list;
    expect(list.items.map((item) => item.displayText)).toEqual([
      "400 g spaghetti",
    ]);

    await page.goto("/shop");
    await expect(page.getByText("400 g spaghetti")).toBeVisible();
    await expect(page.getByText("Soap")).toHaveCount(0);

    await client.close();
  });

  test("shopping list validation and isolation", async ({
    page,
    flat,
    request,
  }) => {
    test.skip(!SHOPPING_LIST_ENABLED, "shopping list is parked");
    await login(page, flat.user);
    const result = await runOAuthFlow(page);
    if (!result.ok) throw new Error("flow failed");
    const client = await mcpClient(result.tokens.accessToken);

    const add = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "add", displayText: "Milk" },
    });
    expect(add.isError).toBeFalsy();
    const itemId = jsonFromToolResult<UpdateShoppingListBody>(add).itemId!;

    const emptyAdd = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "add", displayText: "   " },
    });
    expect(emptyAdd.isError).toBeTruthy();
    expect(textFromToolResult(emptyAdd)).toMatch(/required/i);

    const omitText = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "add" },
    });
    expect(omitText.isError).toBeTruthy();
    expect(textFromToolResult(omitText)).toMatch(/displayText is required/i);

    const omitChecked = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "set_checked", itemId },
    });
    expect(omitChecked.isError).toBeTruthy();
    expect(textFromToolResult(omitChecked)).toMatch(/checked is required/i);

    const omitId = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "remove" },
    });
    expect(omitId.isError).toBeTruthy();
    expect(textFromToolResult(omitId)).toMatch(/itemId is required/i);

    const missing = await client.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: {
        action: "remove",
        itemId: "00000000-0000-4000-8000-000000000099",
      },
    });
    expect(missing.isError).toBeTruthy();
    expect(textFromToolResult(missing)).toBe("Item not found.");

    const otherAccessToken = await createIsolatedFlatAccessToken(page, request);
    const otherClient = await mcpClient(otherAccessToken);
    const otherList = jsonFromToolResult<ShoppingListBody>(
      await otherClient.callTool({ name: "kochbuch_get_shopping_list" }),
    );
    expect(otherList.items).toEqual([]);

    const otherCheck = await otherClient.callTool({
      name: "kochbuch_update_shopping_list",
      arguments: { action: "set_checked", itemId, checked: true },
    });
    expect(otherCheck.isError).toBeTruthy();
    expect(textFromToolResult(otherCheck)).toBe("Item not found.");

    const stillOpen = jsonFromToolResult<ShoppingListBody>(
      await client.callTool({ name: "kochbuch_get_shopping_list" }),
    );
    expect(stillOpen.items).toEqual([
      expect.objectContaining({ id: itemId, displayText: "Milk", checked: false }),
    ]);

    await otherClient.close();
    await client.close();
  });
});
