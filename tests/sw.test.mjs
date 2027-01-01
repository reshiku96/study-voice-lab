import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../sw.js", import.meta.url), "utf8");
const REPO_SCOPE = "https://example.github.io/study-voice-lab/";
const CACHE_VERSION = source.match(/^const CACHE_NAMESPACE = "(study-voice-lab-v[0-9]+)";$/m)?.[1];
assert.ok(CACHE_VERSION, "sw.js must declare a numeric study-voice-lab cache version");
const SHELL_FILES = [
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
];

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function createWorker({
  scope = REPO_SCOPE,
  cacheNames = [],
  addAllGate,
  addAllError,
} = {}) {
  const listeners = new Map();
  const buckets = new Map(cacheNames.map((name) => [name, new Map()]));
  const addAllStarted = deferred();
  const calls = {
    addAll: [], opened: [], deleted: [], matched: [], put: [], fetch: [],
    skipWaiting: 0, claim: 0,
  };
  let offline = false;

  function requestUrl(request) {
    return typeof request === "string" ? request : request.url;
  }

  function cacheFor(name) {
    if (!buckets.has(name)) buckets.set(name, new Map());
    const entries = buckets.get(name);
    return {
      async addAll(requests) {
        const list = Array.from(requests);
        calls.addAll.push(list);
        addAllStarted.resolve();
        if (addAllGate) await addAllGate;
        if (addAllError) throw addAllError;
        // Model addAll atomicity: write only after the whole operation succeeds.
        for (const request of list) {
          const url = requestUrl(request);
          entries.set(url, { url, marker: "cached-shell" });
        }
      },
      async match(request) {
        const url = requestUrl(request);
        calls.matched.push({ name, url });
        return entries.get(url);
      },
      async put(request, response) {
        const url = requestUrl(request);
        calls.put.push({ name, url });
        entries.set(url, response);
      },
    };
  }

  vm.runInNewContext(source, {
    URL, Set, Request, Response,
    self: {
      registration: { scope },
      addEventListener: (name, handler) => listeners.set(name, handler),
      skipWaiting: async () => { calls.skipWaiting++; },
      clients: { claim: async () => { calls.claim++; } },
    },
    caches: {
      async open(name) { calls.opened.push(name); return cacheFor(name); },
      async keys() { return Array.from(buckets.keys()); },
      async delete(name) { calls.deleted.push(name); return buckets.delete(name); },
    },
    async fetch(request) {
      const url = requestUrl(request);
      calls.fetch.push(url);
      if (offline) throw new TypeError("Network is offline");
      return { url, ok: true, type: "basic", clone() { return this; } };
    },
  }, { filename: "sw.js" });

  return {
    calls, buckets,
    addAllStarted: addAllStarted.promise,
    setOffline(value) { offline = value; },
    lifecycle(name) {
      let completion;
      listeners.get(name)({ waitUntil(promise) { completion = promise; } });
      assert.equal(typeof completion?.then, "function", `${name} must extend its lifetime`);
      return completion;
    },
    request(request) {
      let intercepted = false;
      let response;
      listeners.get("fetch")({
        request,
        respondWith(promise) {
          assert.equal(intercepted, false, "respondWith must only be called once");
          intercepted = true;
          response = promise;
        },
      });
      return { intercepted, response };
    },
    message(data, { withPort = true } = {}) {
      let completion;
      const replies = [];
      const returned = listeners.get("message")({
        data,
        ports: withPort ? [{
          postMessage(payload) { replies.push(JSON.parse(JSON.stringify(payload))); },
        }] : [],
        waitUntil(promise) { completion = promise; },
      });
      return { completion: Promise.resolve(completion ?? returned), replies };
    },
  };
}

test("install waits for the complete repository-relative app shell before activation", async () => {
  const gate = deferred();
  const worker = createWorker({ addAllGate: gate.promise });
  const installed = worker.lifecycle("install");
  await worker.addAllStarted;

  assert.equal(worker.calls.skipWaiting, 0, "an incomplete shell must not activate");
  assert.equal(worker.calls.addAll.length, 1);
  const [requests] = worker.calls.addAll;
  assert.deepEqual(requests.map((request) => request.url), SHELL_FILES.map((file) => new URL(file, REPO_SCOPE).href));
  for (const request of requests) {
    assert.ok(request instanceof Request);
    assert.equal(request.cache, "reload", "installation must bypass the HTTP cache");
    assert.equal(request.redirect, "error", "shell redirects must not enter the offline cache");
  }
  gate.resolve();
  await installed;

  assert.equal(worker.calls.skipWaiting, 1);
  assert.equal(worker.buckets.size, 1);
  const [cacheName, entries] = worker.buckets.entries().next().value;
  assert.equal(cacheName, `${CACHE_VERSION}::${REPO_SCOPE}`);
  assert.deepEqual(Array.from(entries.keys()), SHELL_FILES.map((file) => new URL(file, REPO_SCOPE).href));
});

test("failed app-shell caching rejects installation without skipWaiting", async () => {
  const worker = createWorker({ addAllError: new Error("one required shell file is missing") });

  await assert.rejects(worker.lifecycle("install"), /required shell file is missing/);
  assert.equal(worker.calls.skipWaiting, 0);
  assert.equal(worker.buckets.values().next().value.size, 0);
});

test("all reading modules and cover artwork remain available offline", async () => {
  const worker = createWorker();
  await worker.lifecycle("install");
  worker.setOffline(true);

  for (const file of SHELL_FILES) {
    const result = worker.request({ method: "GET", url: new URL(file, REPO_SCOPE).href, mode: "same-origin" });
    assert.equal(result.intercepted, true, `${file} must be handled offline`);
    assert.equal((await result.response).marker, "cached-shell", file);
    const bytes = await readFile(new URL(`../${file}`, import.meta.url));
    assert.ok(bytes.length > 0, `${file} must exist before a release`);
    if (file.endsWith(".png")) {
      assert.deepEqual(Array.from(bytes.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
    }
  }
  assert.deepEqual(worker.calls.fetch, []);
});

test("activate removes only versioned caches belonging to this exact repository scope", async () => {
  const current = `${CACHE_VERSION}::${REPO_SCOPE}`;
  const previousVersion = CACHE_VERSION === "study-voice-lab-v1" ? "study-voice-lab-v0" : "study-voice-lab-v1";
  const previous = `${previousVersion}::${REPO_SCOPE}`;
  const otherRepository = "study-voice-lab-v0::https://example.github.io/another-repo/";
  const otherOrigin = "study-voice-lab-v0::https://elsewhere.test/study-voice-lab/";
  const unrelatedSameScope = `another-app-v0::${REPO_SCOPE}`;
  const unversionedSameScope = `study-voice-lab-not-a-version::${REPO_SCOPE}`;
  const worker = createWorker({ cacheNames: [
    current, previous, otherRepository, otherOrigin, unrelatedSameScope, unversionedSameScope, "unrelated-cache",
  ] });

  await worker.lifecycle("activate");

  assert.deepEqual(worker.calls.deleted, [previous]);
  assert.deepEqual(Array.from(worker.buckets.keys()), [
    current, otherRepository, otherOrigin, unrelatedSameScope, unversionedSameScope, "unrelated-cache",
  ]);
  assert.equal(worker.calls.claim, 1);
});

test("fetch leaves non-GET, cross-origin, out-of-scope and unknown resources alone", () => {
  const worker = createWorker();
  const requests = [
    { method: "POST", url: `${REPO_SCOPE}app.js`, mode: "same-origin" },
    { method: "HEAD", url: `${REPO_SCOPE}index.html`, mode: "same-origin" },
    { method: "GET", url: "https://external.test/study-voice-lab/app.js", mode: "cors" },
    { method: "GET", url: "https://external.test/", mode: "navigate" },
    { method: "GET", url: "https://example.github.io/another-repo/app.js", mode: "same-origin" },
    { method: "GET", url: "https://example.github.io/study-voice-lab-sibling/app.js", mode: "same-origin" },
    { method: "GET", url: `${REPO_SCOPE}private-report.json`, mode: "same-origin" },
    { method: "GET", url: `${REPO_SCOPE}family-library.json`, mode: "same-origin" },
    { method: "GET", url: `${REPO_SCOPE}.family-sync.json`, mode: "same-origin" },
    { method: "GET", url: `${REPO_SCOPE}api/manager/session`, mode: "same-origin" },
    { method: "GET", url: `${REPO_SCOPE}vendor/qrcode-LICENSE.txt`, mode: "same-origin" },
    { method: "GET", url: `${REPO_SCOPE}not-in-shell.js`, mode: "same-origin" },
  ];

  for (const request of requests) {
    const result = worker.request(request);
    assert.equal(result.intercepted, false, `${request.method} ${request.url}`);
    assert.equal(result.response, undefined);
  }
  assert.deepEqual(worker.calls.opened, []);
  assert.deepEqual(worker.calls.fetch, []);
});

test("offline navigation under a GitHub Pages repository uses its cached index", async () => {
  const worker = createWorker();
  await worker.lifecycle("install");
  worker.setOffline(true);

  for (const url of [REPO_SCOPE, `${REPO_SCOPE}index.html`, `${REPO_SCOPE}diagnostic/session`]) {
    const result = worker.request({ method: "GET", url, mode: "navigate" });
    assert.equal(result.intercepted, true);
    const response = await result.response;
    assert.equal(response.url, `${REPO_SCOPE}index.html`);
    assert.equal(response.marker, "cached-shell");
  }
  assert.deepEqual(worker.calls.fetch, [], "cached navigation must not need the network");
  assert.ok(worker.calls.matched.every(({ url }) => url === `${REPO_SCOPE}index.html`));
});

test("navigation recovers an older index cached through a host redirect", async () => {
  const worker = createWorker();
  await worker.lifecycle("install");
  const previous = new Response("offline article shell", { headers: { "Content-Type": "text/html" } });
  Object.defineProperty(previous, "redirected", { value: true });
  worker.buckets.get(`${CACHE_VERSION}::${REPO_SCOPE}`).set(`${REPO_SCOPE}index.html`, previous);
  worker.setOffline(true);
  const result = await worker.request({ method: "GET", url: REPO_SCOPE, mode: "navigate" }).response;
  assert.equal(result.redirected, false);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("Content-Type"), "text/html");
  assert.equal(await result.text(), "offline article shell");
  assert.deepEqual(worker.calls.fetch, []);
});

test("explicit shell resources are cache-first and a successful cache miss is refilled", async () => {
  const worker = createWorker();
  await worker.lifecycle("install");
  const request = { method: "GET", url: `${REPO_SCOPE}app.js`, mode: "same-origin" };

  const cached = await worker.request(request).response;
  assert.equal(cached.marker, "cached-shell");
  assert.deepEqual(worker.calls.fetch, []);

  worker.buckets.values().next().value.delete(request.url);
  const fresh = await worker.request(request).response;
  assert.equal(fresh.url, request.url);
  assert.deepEqual(worker.calls.fetch, [request.url]);
  assert.deepEqual(worker.calls.put, [{ name: `${CACHE_VERSION}::${REPO_SCOPE}`, url: request.url }]);
});

test("external SVG symbol fragments use the complete cached sprite while offline", async () => {
  const worker = createWorker();
  await worker.lifecycle("install");
  worker.setOffline(true);
  const spriteUrl = `${REPO_SCOPE}characters.svg`;
  for (const symbol of ["ss-pebble", "ss-dandy", "ss-astro", "ss-sprout", "ss-shelly", "ss-vee", "ss-bk", "ss-settings"]) {
    const result = worker.request({ method: "GET", url: `${spriteUrl}#${symbol}`, mode: "same-origin" });
    assert.equal(result.intercepted, true, `${symbol} must be handled offline`);
    const response = await result.response;
    assert.equal(response.url, spriteUrl);
    assert.equal(response.marker, "cached-shell");
  }
  assert.deepEqual(worker.calls.fetch, []);
  assert.ok(worker.calls.matched.every(({ url }) => url === spriteUrl));
});

test("SVG fragment cache misses refill the canonical sprite URL for every symbol", async () => {
  const worker = createWorker();
  await worker.lifecycle("install");
  const spriteUrl = `${REPO_SCOPE}characters.svg`;
  worker.buckets.get(`${CACHE_VERSION}::${REPO_SCOPE}`).delete(spriteUrl);
  const result = worker.request({ method: "GET", url: `${spriteUrl}#ss-dandy`, mode: "same-origin" });
  assert.equal(result.intercepted, true);
  await result.response;
  assert.deepEqual(worker.calls.put, [{ name: `${CACHE_VERSION}::${REPO_SCOPE}`, url: spriteUrl }]);
  assert.equal(worker.calls.fetch.length, 1);

  worker.setOffline(true);
  const next = worker.request({ method: "GET", url: `${spriteUrl}#ss-astro`, mode: "same-origin" });
  assert.equal(next.intercepted, true);
  assert.ok(await next.response);
  assert.equal(worker.calls.fetch.length, 1, "a second symbol shares the same cached SVG file");
});

test("OFFLINE_STATUS replies through the supplied port with its own version and complete-shell readiness", async () => {
  const worker = createWorker();
  await worker.lifecycle("install");

  const request = worker.message({ type: "OFFLINE_STATUS" });
  await request.completion;

  assert.deepEqual(request.replies, [{
    type: "OFFLINE_STATUS",
    ready: true,
    version: CACHE_VERSION,
    cacheName: `${CACHE_VERSION}::${REPO_SCOPE}`,
  }]);
  assert.deepEqual(worker.calls.fetch, [], "status must inspect cached resources without requiring network access");
});

test("OFFLINE_STATUS reports not ready when any required shell resource is missing", async () => {
  for (const missingFile of SHELL_FILES) {
    const worker = createWorker();
    await worker.lifecycle("install");
    worker.buckets.get(`${CACHE_VERSION}::${REPO_SCOPE}`).delete(new URL(missingFile, REPO_SCOPE).href);

    const request = worker.message({ type: "OFFLINE_STATUS" });
    await request.completion;

    assert.deepEqual(request.replies, [{
      type: "OFFLINE_STATUS",
      ready: false,
      version: CACHE_VERSION,
      cacheName: `${CACHE_VERSION}::${REPO_SCOPE}`,
    }], `${missingFile} must be required for offline readiness`);
  }
});

test("message requests without a supported type or reply port are ignored safely", async () => {
  const worker = createWorker();
  for (const [data, options] of [
    [{ type: "UNRELATED_MESSAGE" }, {}],
    [null, {}],
    [{ type: "OFFLINE_STATUS" }, { withPort: false }],
  ]) {
    const request = worker.message(data, options);
    await request.completion;
    assert.deepEqual(request.replies, []);
  }
  assert.deepEqual(worker.calls.opened, [], "unrelated messages must not touch this app cache");
});
