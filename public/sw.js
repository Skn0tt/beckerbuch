/* Shopping-list offline shell. Do not cache authenticated HTML: Cache
   keys ignore cookies, so one session could otherwise see another's
   /shop document. Offline navigations to /shop get a static IndexedDB
   page instead. Keep SHOPPING_LIST_ENABLED in sync with app/lib/features.ts. */
const CACHE = "beckerbuch-shell-v4";
const OFFLINE_SHOP = "/offline-shop.html";
const SHOPPING_LIST_ENABLED = false;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.add(OFFLINE_SHOP);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

function isStaticAsset(url) {
  return (
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/shop-icons/") ||
    url.pathname === "/sw.js" ||
    url.pathname === OFFLINE_SHOP ||
    url.pathname === "/manifest.webmanifest" ||
    url.pathname === "/favicon.svg" ||
    url.pathname === "/apple-touch-icon.png" ||
    url.pathname.endsWith(".css")
  );
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Leave data/API requests alone so they stay on the normal browser
  // path (and so Playwright route mocks still see them).
  if (
    SHOPPING_LIST_ENABLED &&
    req.mode === "navigate" &&
    url.pathname === "/shop"
  ) {
    event.respondWith(
      (async () => {
        try {
          return await fetch(req);
        } catch {
          const cache = await caches.open(CACHE);
          const offline = await cache.match(OFFLINE_SHOP);
          if (offline) return offline;
          throw new Error("offline shop unavailable");
        }
      })(),
    );
    return;
  }

  if (!isStaticAsset(url)) return;

  event.respondWith(
    (async () => {
      try {
        const res = await fetch(req);
        if (res.ok) {
          const cache = await caches.open(CACHE);
          cache.put(req, res.clone());
        }
        return res;
      } catch (err) {
        const cached = await caches.match(req);
        if (cached) return cached;
        throw err;
      }
    })(),
  );
});
