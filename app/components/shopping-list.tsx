import {
  ActionIcon,
  Button,
  Group,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  Title,
  UnstyledButton,
} from "@mantine/core";
import { useEffect, useMemo, useState } from "react";
import { useRevalidator } from "react-router";
import {
  applyOp,
  enqueueOp,
  flushOutbox,
  postShopOp,
  readOutbox,
  readShopCache,
  writeShopCache,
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

  if (initialItems !== seenLoaderItems) {
    setSeenLoaderItems(initialItems);
    setItems(initialItems);
  }

  const openItems = useMemo(
    () => items.filter((item) => !item.checked),
    [items],
  );
  const doneItems = useMemo(
    () => items.filter((item) => item.checked),
    [items],
  );

  useEffect(() => {
    void writeShopCache({ flatId, csrfToken, items: initialItems });
  }, [flatId, csrfToken, initialItems]);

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
    const sync = async () => {
      setOnline(navigator.onLine);
      if (!navigator.onLine) return;
      const ok = await flushOutbox(csrfToken);
      const left = await readOutbox();
      setPending(left.length);
      if (ok) revalidator.revalidate();
    };
    const onOnline = () => {
      void sync();
    };
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    void sync();
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [csrfToken, revalidator]);

  async function commit(op: ShopOutboxOp, next: ShopItem[]) {
    setItems(next);
    setError(null);
    await writeShopCache({ flatId, csrfToken, items: next });
    if (navigator.onLine) {
      const ok = await postShopOp(csrfToken, op);
      if (ok) {
        revalidator.revalidate();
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
    await commit(op, applyOp(items, op));
  }

  async function toggle(item: ShopItem) {
    const op: ShopOutboxOp = {
      id: newOpId(),
      intent: "set-checked",
      itemId: item.id,
      checked: !item.checked,
    };
    await commit(op, applyOp(items, op));
  }

  async function remove(item: ShopItem) {
    const op: ShopOutboxOp = {
      id: newOpId(),
      intent: "remove",
      itemId: item.id,
    };
    await commit(op, applyOp(items, op));
  }

  async function clearDone() {
    const op: ShopOutboxOp = { id: newOpId(), intent: "clear-checked" };
    await commit(op, applyOp(items, op));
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
              />
            ))}
          </SimpleGrid>
        </Stack>
      )}
    </Stack>
  );
}

function ShopTile({
  item,
  checked,
  onToggle,
  onRemove,
}: {
  item: ShopItem;
  checked: boolean;
  onToggle: () => void;
  onRemove?: () => void;
}) {
  return (
    <div
      className={checked ? "shop-tile shop-tile-done" : "shop-tile shop-tile-open"}
      data-testid={checked ? "shopping-done-item" : "shopping-open-item"}
    >
      <UnstyledButton
        className="shop-tile-hit"
        aria-label={
          checked
            ? `Uncheck ${item.displayText}`
            : `Check off ${item.displayText}`
        }
        onClick={onToggle}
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
      {onRemove && (
        <ActionIcon
          className="shop-tile-remove"
          variant="transparent"
          color="white"
          aria-label={`Remove ${item.displayText}`}
          onClick={onRemove}
        >
          ×
        </ActionIcon>
      )}
    </div>
  );
}
