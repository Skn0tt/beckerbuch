import {
  Button,
  Group,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  Title,
  UnstyledButton,
} from "@mantine/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRevalidator } from "react-router";
import {
  acceptOp,
  applyOp,
  enqueueOp,
  flushOutbox,
  mergeServerIcons,
  postShopOp,
  readOutbox,
  readShopCache,
  snapshotAgrees,
  writeShopCache,
  type ShopAcceptance,
  type ShopItem,
  type ShopOutboxOp,
} from "../lib/shop-offline";

function newOpId(): string {
  return crypto.randomUUID();
}

export function ShoppingList({
  flatId,
  csrfToken,
  initialItems,
}: {
  flatId: string;
  csrfToken: string;
  initialItems: ShopItem[];
}) {
  const revalidator = useRevalidator();
  const [items, setItems] = useState<ShopItem[]>(initialItems);
  const [draft, setDraft] = useState("");
  const [online, setOnline] = useState(true);
  const [pending, setPending] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [seenLoaderItems, setSeenLoaderItems] = useState(initialItems);
  const [accepted, setAccepted] = useState<ShopAcceptance>(() => new Map());
  const itemsRef = useRef(items);
  const itemsStamp = useRef(0);
  const seenStamp = useRef(0);
  const revalidateRef = useRef(revalidator.revalidate);

  if (initialItems !== seenLoaderItems) {
    setSeenLoaderItems(initialItems);
    if (snapshotAgrees(initialItems, accepted)) {
      setItems(initialItems);
    } else {
      setItems((current) => mergeServerIcons(current, initialItems));
    }
  }

  useEffect(() => {
    if (itemsStamp.current === seenStamp.current) itemsRef.current = items;
    seenStamp.current = itemsStamp.current;
  }, [items]);

  useEffect(() => {
    revalidateRef.current = revalidator.revalidate;
  }, [revalidator.revalidate]);

  const openItems = useMemo(
    () => items.filter((item) => !item.checked),
    [items],
  );
  const doneItems = useMemo(
    () => items.filter((item) => item.checked),
    [items],
  );

  useEffect(() => {
    void writeShopCache({ flatId, csrfToken, items });
  }, [flatId, csrfToken, items]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const cached = await readShopCache(flatId);
      const outbox = await readOutbox();
      if (cancelled) return;
      setPending(outbox.length);
      if (!navigator.onLine && cached) {
        let next = cached.items;
        for (const op of outbox) next = applyOp(next, op);
        setItems(next);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [flatId]);

  useEffect(() => {
    let cancelled = false;
    const sync = async () => {
      if (!navigator.onLine) {
        if (!cancelled) setOnline(false);
        return;
      }
      if (!cancelled) setOnline(true);
      const queued = await readOutbox();
      if (cancelled) return;
      if (queued.length === 0) {
        setPending(0);
        return;
      }
      const ok = await flushOutbox(csrfToken);
      if (cancelled) return;
      const left = await readOutbox();
      setPending(left.length);
      if (ok) void revalidateRef.current();
    };
    const onOnline = () => {
      void sync();
    };
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    void sync();
    return () => {
      cancelled = true;
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [csrfToken]);

  async function commit(op: ShopOutboxOp) {
    const before = itemsRef.current;
    const next = applyOp(before, op);
    itemsStamp.current += 1;
    itemsRef.current = next;
    setAccepted((current) => acceptOp(current, op, before));
    setItems(next);
    setError(null);
    await writeShopCache({ flatId, csrfToken, items: next });
    if (navigator.onLine) {
      const ok = await postShopOp(csrfToken, op);
      if (ok) {
        void revalidateRef.current();
        return;
      }
    }
    await enqueueOp(op);
    const left = await readOutbox();
    setPending(left.length);
  }

  async function addItem() {
    const displayText = draft.trim().replace(/\s+/g, " ");
    if (!displayText) {
      setError("Item name is required.");
      return;
    }
    const itemId = crypto.randomUUID();
    const op: ShopOutboxOp = {
      id: newOpId(),
      intent: "add",
      itemId,
      displayText,
    };
    setDraft("");
    await commit(op);
  }

  async function toggle(item: ShopItem) {
    const op: ShopOutboxOp = {
      id: newOpId(),
      intent: "set-checked",
      itemId: item.id,
      checked: !item.checked,
    };
    await commit(op);
  }

  async function remove(item: ShopItem) {
    const op: ShopOutboxOp = {
      id: newOpId(),
      intent: "remove",
      itemId: item.id,
    };
    await commit(op);
  }

  async function clearDone() {
    const op: ShopOutboxOp = { id: newOpId(), intent: "clear-checked" };
    await commit(op);
  }

  return (
    <Stack gap="md" data-testid="shopping-list">
      <Group justify="space-between" align="baseline">
        <Title order={2}>Shopping list</Title>
        <Text size="sm" c="dimmed" data-testid="shopping-list-count">
          {openItems.length} open
        </Text>
      </Group>

      {!online && (
        <Text size="sm" c="orange" data-testid="shopping-offline">
          Offline — you can keep checking items. Changes sync when you are
          back online.
        </Text>
      )}
      {online && pending > 0 && (
        <Text size="sm" c="dimmed" data-testid="shopping-syncing">
          Syncing {pending} change{pending === 1 ? "" : "s"}…
        </Text>
      )}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          void addItem();
        }}
      >
        <Group align="flex-end" wrap="nowrap">
          <TextInput
            label="Add item"
            placeholder="Toilet paper"
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
            style={{ flex: 1 }}
            data-testid="shopping-add-input"
          />
          <Button type="submit" data-testid="shopping-add-button">
            Add
          </Button>
        </Group>
      </form>
      {error && (
        <Text size="sm" c="red">
          {error}
        </Text>
      )}

      {openItems.length === 0 && doneItems.length === 0 ? (
        <Text c="dimmed">
          Nothing on the list yet. Finalise a draft or add a household item.
        </Text>
      ) : (
        <SimpleGrid cols={{ base: 2, sm: 3 }} spacing="sm">
          {openItems.map((item) => (
            <ShopTile
              key={item.id}
              item={item}
              checked={false}
              onToggle={() => {
                void toggle(item);
              }}
              onRemove={() => {
                void remove(item);
              }}
            />
          ))}
        </SimpleGrid>
      )}

      {doneItems.length > 0 && (
        <Stack gap="xs" data-testid="shopping-done">
          <Group justify="space-between">
            <Title order={3} size="h5">
              Done
            </Title>
            <Button
              size="xs"
              variant="light"
              onClick={() => {
                void clearDone();
              }}
            >
              Clear done
            </Button>
          </Group>
          <SimpleGrid cols={{ base: 2, sm: 3 }} spacing="sm">
            {doneItems.map((item) => (
              <ShopTile
                key={item.id}
                item={item}
                checked
                onToggle={() => {
                  void toggle(item);
                }}
                onRemove={() => {
                  void remove(item);
                }}
              />
            ))}
          </SimpleGrid>
        </Stack>
      )}
    </Stack>
  );
}

const LONG_PRESS_MS = 500;

function ShopTile({
  item,
  checked,
  onToggle,
  onRemove,
}: {
  item: ShopItem;
  checked: boolean;
  onToggle: () => void;
  onRemove: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const tileRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);

  function clearTimer() {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }

  function openMenu() {
    suppressClickRef.current = true;
    setMenuOpen(true);
  }

  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: PointerEvent) => {
      if (tileRef.current?.contains(event.target as Node)) return;
      setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  return (
    <div
      ref={tileRef}
      className={checked ? "shop-tile shop-tile-done" : "shop-tile shop-tile-open"}
      data-testid={checked ? "shopping-done-item" : "shopping-open-item"}
      onContextMenu={(event) => {
        event.preventDefault();
        openMenu();
      }}
    >
      <UnstyledButton
        className="shop-tile-hit"
        aria-label={
          checked
            ? `Uncheck ${item.displayText}`
            : `Check off ${item.displayText}`
        }
        aria-haspopup="menu"
        onPointerDown={(event) => {
          suppressClickRef.current = false;
          startRef.current = { x: event.clientX, y: event.clientY };
          clearTimer();
          timerRef.current = window.setTimeout(openMenu, LONG_PRESS_MS);
        }}
        onPointerMove={(event) => {
          if (!startRef.current) return;
          const dx = event.clientX - startRef.current.x;
          const dy = event.clientY - startRef.current.y;
          if (dx * dx + dy * dy > 100) clearTimer();
        }}
        onPointerUp={clearTimer}
        onPointerCancel={clearTimer}
        onPointerLeave={clearTimer}
        onClick={(event) => {
          if (suppressClickRef.current) {
            event.preventDefault();
            suppressClickRef.current = false;
            return;
          }
          onToggle();
        }}
      >
        {item.iconId ? (
          <img
            className="shop-tile-icon"
            src={`/shop-icons/${item.iconId}.svg`}
            alt=""
            loading="lazy"
            data-testid="shopping-item-icon"
          />
        ) : null}
        <span className="shop-tile-label">{item.displayText}</span>
      </UnstyledButton>
      {menuOpen && (
        <div
          className="shop-tile-menu"
          role="menu"
          data-testid="shopping-item-menu"
        >
          <button
            type="button"
            role="menuitem"
            aria-label={`Remove ${item.displayText}`}
            onClick={() => {
              setMenuOpen(false);
              onRemove();
            }}
          >
            Remove
          </button>
        </div>
      )}
    </div>
  );
}
