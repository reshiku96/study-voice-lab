"use strict";

// Keep the scope in the cache key: GitHub Pages repositories share an origin.
const CACHE_NAMESPACE = "study-voice-lab-v13919335181627857162";
const SCOPE_URL = new URL(self.registration.scope);
const SCOPE_SUFFIX = `::${SCOPE_URL.href}`;
const CACHE_NAME = `${CACHE_NAMESPACE}${SCOPE_SUFFIX}`;
const INDEX_URL = new URL("index.html", SCOPE_URL).href;
const APP_SHELL = [
  "index.html",
  "app.js",
  "styles.css",
  "speech-utils.js",
  "reader.js",
  "storage.js",
  "family-crypto.js",
  "family-sync.js",
  "cloud-config.js",
  "cloud-sync.js",
  "cloud-crypto.js",
  "text-normalization.js",
  "qr-code.js",
  "vendor/qrcode.mjs",
  "characters.svg",
  "manifest.webmanifest",
  "icon.svg",
  "touch-icon.png",
  "icon-192.png",
  "icon-512.png",
].map((path) => new URL(path, SCOPE_URL).href);
const APP_SHELL_URLS = new Set(APP_SHELL);

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // File names stay the same across releases. Bypass the HTTP cache during
      // installation so old responses cannot populate the new offline cache.
      await cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: "reload", redirect: "error" })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      const oldOwnCaches = names.filter((name) => {
        if (name === CACHE_NAME || !name.endsWith(SCOPE_SUFFIX)) return false;
        const namespace = name.slice(0, -SCOPE_SUFFIX.length);
        return /^study-voice-lab-v\d+$/.test(namespace);
      });
      await Promise.all(oldOwnCaches.map((name) => caches.delete(name)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  // SVG <use> selects symbols with a fragment. All symbols share one file.
  url.hash = "";
  if (url.origin !== SCOPE_URL.origin) return;
  if (!url.pathname.startsWith(SCOPE_URL.pathname)) return;

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        // The reading library has one entry page, also used when offline.
        const cached = await cache.match(INDEX_URL);
        // Older hosts may have cached a followed index.html redirect. A
        // navigation cannot consume that response with redirect mode manual.
        if (cached?.redirected) return new Response(cached.body, {
          status: cached.status, statusText: cached.statusText, headers: cached.headers,
        });
        return cached || fetch(request);
      })(),
    );
    return;
  }

  // Only the explicit app shell belongs in this cache; never cache user data.
  if (!APP_SHELL_URLS.has(url.href)) return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(url.href);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok && response.type === "basic") {
        await cache.put(url.href, response.clone());
      }
      return response;
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type !== "OFFLINE_STATUS" || !event.ports?.[0]) return;
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(CACHE_NAME);
        const resources = await Promise.all(APP_SHELL.map((url) => cache.match(url)));
        event.ports[0].postMessage({
          type: "OFFLINE_STATUS", ready: resources.every(Boolean),
          version: CACHE_NAMESPACE, cacheName: CACHE_NAME,
        });
      } catch {
        event.ports[0].postMessage({ type: "OFFLINE_STATUS", ready: false, version: CACHE_NAMESPACE });
      }
    })(),
  );
});
