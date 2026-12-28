import {
  ActionIcon,
  Anchor,
  AppShell,
  Box,
  Group,
  Text,
  Title,
  UnstyledButton,
  VisuallyHidden,
} from "@mantine/core";
import { Link, Outlet, redirect, useLocation, useNavigate } from "react-router";
import type { Route } from "./+types/_app";
import { tryGetAuthedContext } from "../auth/require";
import { UserAvatar } from "../components/user-avatar";
import { SHOPPING_LIST_ENABLED } from "../lib/features";

export async function loader({ request }: Route.LoaderArgs) {
  const ctx = await tryGetAuthedContext(request);
  if (!ctx) {
    const url = new URL(request.url);
    const target = url.pathname + url.search;
    throw redirect(`/login?redirect=${encodeURIComponent(target)}`);
  }
  return {
    user: ctx.user,
    flat: ctx.flat,
  };
}

export function shouldRevalidate({
  nextUrl,
  actionResult,
}: {
  nextUrl: URL;
  defaultShouldRevalidate: boolean;
  actionResult: unknown;
}) {
  // Settings mutations (rename flat, change display name, avatar) change the
  // { user, flat } shown in the always-mounted header. They post to
  // /flat/settings and redirect back to it, so the revalidating navigation is
  // a plain GET with no actionResult — keep _app fresh whenever the nav lands
  // on settings (a cold page, off the recipe-switching hot path).
  if (actionResult !== undefined) return true;
  if (nextUrl.pathname === "/flat/settings") return true;
  // Otherwise skip: this auth layout stays mounted across every authenticated
  // navigation, and its { user, flat } data is independent of which leaf is in
  // the Outlet. Re-running tryGetAuthedContext() on each nav is a redundant
  // Neon round-trip — every authenticated leaf already calls requireFlatMember
  // in its own loader, so a revoked session is still caught (redirected to
  // /login) without _app re-authing here.
  return false;
}

const MOBILE_NAV = [
  { to: "/", label: "Recipes", end: true },
  { to: "/kitchen", label: "Kitchen" },
  ...(SHOPPING_LIST_ENABLED ? [{ to: "/shop", label: "Shop" }] : []),
];

// Top-level destinations reachable from the mobile tab bar. On these there is
// nowhere to go "back" to, so the header back arrow is hidden.
const TOP_LEVEL_ROUTES = new Set([
  "/",
  "/kitchen",
  ...(SHOPPING_LIST_ENABLED ? ["/shop"] : []),
]);

export default function AppLayout({ loaderData }: Route.ComponentProps) {
  const { user, flat } = loaderData;
  const location = useLocation();
  const navigate = useNavigate();

  const showBack = !TOP_LEVEL_ROUTES.has(location.pathname);

  const goBack = () => {
    // location.key is "default" for the first entry in the history stack, i.e.
    // when the app was cold-started on this route (deep link / PWA launch) and
    // there is no in-app page to pop back to. Fall back to the collection.
    if (location.key === "default") {
      navigate("/");
    } else {
      navigate(-1);
    }
  };

  return (
    <AppShell
      header={{ height: 56 }}
      footer={{ height: { base: 60, md: 0 } }}
      padding={0}
    >
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group gap="xs" wrap="nowrap">
            {/* Always mount the back slot (toggling only visibility) so the
                flat name keeps the same x-position across top-level and
                sub-routes — otherwise the heading shifts ~44px when the
                button appears/disappears. */}
            <ActionIcon
              variant="subtle"
              color="gray"
              size="lg"
              aria-label="Back"
              onClick={goBack}
              tabIndex={showBack ? undefined : -1}
              aria-hidden={showBack ? undefined : true}
              style={{ visibility: showBack ? "visible" : "hidden" }}
            >
              <Text component="span" fz={24} lh={1}>
                ←
              </Text>
            </ActionIcon>
            <Anchor
              component={Link}
              to="/"
              prefetch="intent"
              underline="never"
              c="inherit"
              data-testid="flat-name"
            >
              <Title order={3}>{flat.name}</Title>
            </Anchor>
          </Group>
          <Group gap="sm">
            {SHOPPING_LIST_ENABLED ? (
              <Anchor
                component={Link}
                to="/shop"
                prefetch="intent"
                visibleFrom="md"
                fw={location.pathname === "/shop" ? 600 : 400}
                data-testid="desktop-shop-link"
              >
                Shop
              </Anchor>
            ) : null}
            <VisuallyHidden data-testid="current-user">
              {user.displayName}
            </VisuallyHidden>
            <UnstyledButton
              component={Link}
              to="/flat/settings"
              prefetch="intent"
              aria-label="Settings"
              style={{ display: "inline-flex", borderRadius: "50%" }}
            >
              <UserAvatar user={user} size="md" />
            </UnstyledButton>
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Footer hiddenFrom="md">
        <Group h="100%" gap={0} grow preventGrowOverflow={false}>
          {MOBILE_NAV.map((item) => {
            const active = item.end
              ? location.pathname === item.to
              : location.pathname.startsWith(item.to);
            return (
              <Box
                key={item.to}
                component={Link}
                to={item.to}
                prefetch="intent"
                ta="center"
                py="sm"
                style={{
                  textDecoration: "none",
                  color: "inherit",
                  fontWeight: active ? 600 : 400,
                  background: active ? "var(--mantine-color-default-hover)" : undefined,
                }}
                aria-current={active ? "page" : undefined}
              >
                <Text size="sm">{item.label}</Text>
              </Box>
            );
          })}
        </Group>
      </AppShell.Footer>

      <AppShell.Main>
        <Outlet />
      </AppShell.Main>
    </AppShell>
  );
}
