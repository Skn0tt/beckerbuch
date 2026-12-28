/**
 * Client-only IndexedDB cache + mutation outbox for the shopping list.
 * The server stays source of truth when online; this keeps check-off
 * working in a supermarket with no signal.
 */

export type ShopItem = {
  id: string;
  displayText: string;
  checked: boolean;
  source: "manual" | "finalise";
  updatedAt: string;
  iconId?: string | null;
};

export type ShopOutboxOp =
  | {
      id: string;
      intent: "add";
      itemId: string;
      displayText: string;
    }
  | {
      id: string;
      intent: "set-checked";
      itemId: string;
      checked: boolean;
    }
  | {
      id: string;
      intent: "remove";
      itemId: string;
    }
  | {
      id: string;
      intent: "clear-checked";
    };

type ShopCache = {
  flatId: string;
  csrfToken: string;
  items: ShopItem[];
};

const DB_NAME = "beckerbuch-shop";
const DB_VERSION = 1;
const CACHE_STORE = "cache";
const OUTBOX_STORE = "outbox";
const CURRENT_KEY = "current";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CACHE_STORE)) {
        db.createObjectStore(CACHE_STORE);
      }
      if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
        db.createObjectStore(OUTBOX_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function readShopCache(
  flatId: string,
): Promise<ShopCache | null> {
  const db = await openDb();
  const cache = await new Promise<ShopCache | null>((resolve, reject) => {
    const tx = db.transaction(CACHE_STORE, "readonly");
    const req = tx.objectStore(CACHE_STORE).get(flatId);
    req.onsuccess = () => resolve((req.result as ShopCache | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return cache;
}

export async function writeShopCache(cache: ShopCache): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(CACHE_STORE, "readwrite");
  tx.objectStore(CACHE_STORE).put(cache, cache.flatId);
  tx.objectStore(CACHE_STORE).put(cache, CURRENT_KEY);
  await txDone(tx);
  db.close();
}

export async function readOutbox(): Promise<ShopOutboxOp[]> {
  const db = await openDb();
  const ops = await new Promise<ShopOutboxOp[]>((resolve, reject) => {
    const tx = db.transaction(OUTBOX_STORE, "readonly");
    const req = tx.objectStore(OUTBOX_STORE).getAll();
    req.onsuccess = () => resolve((req.result as ShopOutboxOp[]) ?? []);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return ops;
}

export async function enqueueOp(op: ShopOutboxOp): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(OUTBOX_STORE, "readwrite");
  tx.objectStore(OUTBOX_STORE).put(op);
  await txDone(tx);
  db.close();
}

export async function deleteOp(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(OUTBOX_STORE, "readwrite");
  tx.objectStore(OUTBOX_STORE).delete(id);
  await txDone(tx);
  db.close();
}

export async function clearShopOfflineState(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

/**
 * What this screen has already shown the shopper. A later server
 * snapshot must not undo it: `null` means the item was removed.
 */
export type ShopAcceptance = Map<string, boolean | null>;

export function acceptOp(
  accepted: ShopAcceptance,
  op: ShopOutboxOp,
  items: ShopItem[],
): ShopAcceptance {
  const next = new Map(accepted);
  if (op.intent === "add") next.set(op.itemId, false);
  else if (op.intent === "set-checked") next.set(op.itemId, op.checked);
  else if (op.intent === "remove") next.set(op.itemId, null);
  else {
    for (const item of items) {
      if (item.checked) next.set(item.id, null);
    }
  }
  return next;
}

/** True when `server` still contains every change this screen applied. */
export function snapshotAgrees(
  server: ShopItem[],
  accepted: ShopAcceptance,
): boolean {
  const byId = new Map(server.map((item) => [item.id, item]));
  for (const [id, expected] of accepted) {
    const row = byId.get(id);
    if (expected === null) {
      if (row) return false;
    } else if (!row || row.checked !== expected) {
      return false;
    }
  }
  return true;
}

/** Copy icons onto the local list without touching check-off. */
export function mergeServerIcons(
  local: ShopItem[],
  server: ShopItem[],
): ShopItem[] {
  const icons = new Map(server.map((item) => [item.id, item.iconId]));
  let changed = false;
  const next = local.map((item) => {
    const iconId = icons.get(item.id);
    if (!iconId || iconId === item.iconId) return item;
    changed = true;
    return { ...item, iconId };
  });
  return changed ? next : local;
}

export function applyOp(items: ShopItem[], op: ShopOutboxOp): ShopItem[] {
  if (op.intent === "add") {
    if (items.some((item) => item.id === op.itemId)) return items;
    return [
      ...items,
      {
        id: op.itemId,
        displayText: op.displayText,
        checked: false,
        source: "manual",
        updatedAt: new Date().toISOString(),
      },
    ];
  }
  if (op.intent === "set-checked") {
    return items.map((item) =>
      item.id === op.itemId
        ? {
            ...item,
            checked: op.checked,
            updatedAt: new Date().toISOString(),
          }
        : item,
    );
  }
  if (op.intent === "remove") {
    return items.filter((item) => item.id !== op.itemId);
  }
  return items.filter((item) => !item.checked);
}

export async function postShopOp(
  csrfToken: string,
  op: ShopOutboxOp,
): Promise<boolean> {
  const body = new FormData();
  body.set("_csrf", csrfToken);
  body.set("intent", op.intent);
  if (op.intent === "add") {
    body.set("id", op.itemId);
    body.set("displayText", op.displayText);
  } else if (op.intent === "set-checked") {
    body.set("id", op.itemId);
    body.set("checked", op.checked ? "true" : "false");
  } else if (op.intent === "remove") {
    body.set("id", op.itemId);
  }
  try {
    const res = await fetch("/shop", {
      method: "POST",
      body,
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function flushOutbox(csrfToken: string): Promise<boolean> {
  const ops = await readOutbox();
  for (const op of ops) {
    const ok = await postShopOp(csrfToken, op);
    if (!ok) return false;
    await deleteOp(op.id);
  }
  return true;
}
