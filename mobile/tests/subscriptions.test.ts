import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  applySubscription,
  readSubscriptions,
  subscribeToSubscriptions,
} from "../src/subscriptions";
import { loadSnapshot, saveSnapshot } from "../src/snapshots";
import {
  FeedDuplicateError,
  FeedValidationError,
  type FeedValidationFailure,
} from "../../lib/feed-storage";
import { beginFeedSetLifecycle } from "../../lib/feed-set-lifecycle";
import { OFFLINE_FEED_SNAPSHOT_STORAGE_KEY } from "../../lib/offline-feed-cache";
import { getDayKeyForTimeZone } from "../../lib/date-utils";
import type { ReaderConfig } from "../src/contracts";

const canonicalKey = "rss-feeds";
const mvpKey = "daily-feed-expo.config.v1";
const feed = {
  id: "stable",
  name: "Saved name",
  url: "https://news.example/feed",
  enabled: false,
  addedAt: "2026-01-02T03:04:05.000Z",
};
const config: ReaderConfig = {
  feeds: [{ name: "News", url: feed.url }],
  configuredFeedCount: 1,
  timeZone: "UTC",
};
const originalFetch = globalThis.fetch;
let storage: Map<string, string>;
let failWrite: boolean;
let events: EventTarget;

beforeEach(() => {
  storage = new Map();
  failWrite = false;
  events = new EventTarget();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: events,
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (failWrite)
          throw new DOMException("Storage full", "QuotaExceededError");
        storage.set(key, value);
      },
    },
  });
  globalThis.fetch = async () => new Response("{}", { status: 200 });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "localStorage");
});

function seedMvp() {
  storage.set(
    mvpKey,
    JSON.stringify({
      apiOrigin: "https://foreign.example",
      feeds: [{ name: "MVP", url: "https://mvp.example/feed" }],
      timeZone: "UTC",
    }),
  );
}

test("canonical records and intentional empty inventory win over MVP settings", () => {
  seedMvp();
  storage.set(canonicalKey, JSON.stringify([feed]));
  assert.deepEqual(readSubscriptions(), [
    { ...feed, addedAt: new Date(feed.addedAt) },
  ]);
  assert.equal(storage.get(canonicalKey), JSON.stringify([feed]));
  storage.set(canonicalKey, "[]");
  assert.deepEqual(readSubscriptions(), []);
  assert.equal(storage.get(canonicalKey), "[]");
});

test("MVP imports subscriptions once without promoting a foreign article snapshot", async () => {
  seedMvp();
  storage.set(
    "daily-feed-expo.snapshot.v1",
    JSON.stringify({ items: [{ title: "Foreign article" }] }),
  );
  const imported = readSubscriptions();
  assert.deepEqual(
    imported.map((item) => item.id),
    (await import("../../lib/feed-storage")).DEFAULT_FEEDS.map((item) => item.id),
  );
  assert.equal(storage.has(canonicalKey), false);
  await applySubscription({ type: "hydrate" });
  const seeded = readSubscriptions();
  assert.equal(seeded.length, 1);
  assert.equal(seeded[0].name, "MVP");
  assert.equal(seeded[0].enabled, true);
  assert.ok(seeded[0].id);
  assert.ok(!Number.isNaN(seeded[0].addedAt.getTime()));
  storage.set(mvpKey, JSON.stringify({ feeds: [] }));
  await applySubscription({ type: "hydrate" });
  assert.deepEqual(readSubscriptions(), seeded);
  assert.equal(await loadSnapshot(config), null);
});

test("corrupt canonical arrays preserve valid records without importing MVP", async () => {
  seedMvp();
  storage.set(
    canonicalKey,
    JSON.stringify([feed, { ...feed, id: "duplicate" }, { url: "bad" }]),
  );
  assert.deepEqual(readSubscriptions(), [
    { ...feed, addedAt: new Date(feed.addedAt) },
  ]);
  assert.notEqual(storage.get(canonicalKey), JSON.stringify([feed]));
  await applySubscription({ type: "hydrate" });
  assert.deepEqual(JSON.parse(storage.get(canonicalKey)!), [feed]);
});

test("an add rereads inventory after validation without discarding a concurrent edit", async () => {
  storage.set(canonicalKey, JSON.stringify([feed]));
  let resolveValidation!: (response: Response) => void;
  globalThis.fetch = (async (input, init) => {
    assert.equal(input, "/api/feeds/validate");
    assert.equal(init?.method, "POST");
    assert.deepEqual(JSON.parse(init?.body as string), {
      url: "https://new.example/rss",
    });
    return new Promise<Response>((resolve) => {
      resolveValidation = resolve;
    });
  }) as typeof fetch;
  const pending = applySubscription({
    type: "add",
    name: "New",
    url: "https://new.example/rss",
  });
  await applySubscription({ type: "toggle", id: feed.id });
  resolveValidation(new Response("{}"));
  const result = await pending;
  assert.deepEqual(
    result.feeds.map(({ name, enabled }) => ({ name, enabled })),
    [
      { name: "Saved name", enabled: true },
      { name: "New", enabled: true },
    ],
  );
  assert.deepEqual(readSubscriptions(), result.feeds);
});

test("failed writes and rejected validation leave durable subscriptions unchanged", async () => {
  storage.set(canonicalKey, JSON.stringify([feed]));
  failWrite = true;
  await assert.rejects(
    applySubscription({ type: "toggle", id: feed.id }),
    /Unable to save feeds/,
  );
  assert.deepEqual(readSubscriptions(), [
    { ...feed, addedAt: new Date(feed.addedAt) },
  ]);
  failWrite = false;
  globalThis.fetch = async () => new Response("{}", { status: 400 });
  await assert.rejects(
    applySubscription({
      type: "add",
      name: "New",
      url: "https://new.example/rss",
    }),
    /did not return a valid RSS or Atom feed/,
  );
  assert.deepEqual(JSON.parse(storage.get(canonicalKey)!), [feed]);
});

const validationCases: {
  name: string;
  respond: () => Promise<Response>;
  failure: FeedValidationFailure;
  message: RegExp;
}[] = [
  {
    name: "an unreachable service",
    respond: async () => {
      throw new TypeError("Failed to fetch");
    },
    failure: { reason: "unavailable" },
    message: /Check your connection/,
  },
  {
    name: "a service failure",
    respond: async () => new Response("{}", { status: 503 }),
    failure: { reason: "unavailable" },
    message: /Check your connection/,
  },
  {
    name: "a rate limit with a retry delay",
    respond: async () =>
      new Response("{}", { status: 429, headers: { "Retry-After": "30" } }),
    failure: { reason: "rate-limited", retryAfterSeconds: 30 },
    message: /Wait 30 seconds/,
  },
  {
    name: "a rate limit without a usable retry delay",
    respond: async () =>
      new Response("{}", { status: 429, headers: { "Retry-After": "soon" } }),
    failure: { reason: "rate-limited", retryAfterSeconds: undefined },
    message: /Wait a moment/,
  },
  {
    name: "an inaccessible validation service",
    respond: async () => new Response("{}", { status: 403 }),
    failure: { reason: "unavailable" },
    message: /Unable to check/,
  },
  {
    name: "an invalid feed",
    respond: async () => new Response("{}", { status: 400 }),
    failure: { reason: "invalid" },
    message: /valid RSS or Atom feed/,
  },
];

for (const { name, respond, failure, message } of validationCases) {
  test(`validation reports ${name} distinctly without saving`, async () => {
    storage.set(canonicalKey, JSON.stringify([feed]));
    globalThis.fetch = respond as typeof fetch;
    const error = await applySubscription({
      type: "add",
      name: "New",
      url: "https://new.example/rss",
    }).then(() => null, (reason: unknown) => reason);
    assert.ok(error instanceof FeedValidationError);
    assert.deepEqual(error.failure, failure);
    assert.match(error.message, message);
    assert.deepEqual(JSON.parse(storage.get(canonicalKey)!), [feed]);
  });
}

test("duplicate add and edit fail before contacting the validation service", async () => {
  const other = { ...feed, id: "other", name: "Other", url: "https://other.example/feed" };
  storage.set(canonicalKey, JSON.stringify([feed, other]));
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return new Response("{}");
  };
  await assert.rejects(
    applySubscription({ type: "add", name: "Again", url: feed.url }),
    FeedDuplicateError,
  );
  await assert.rejects(
    applySubscription({ type: "edit", id: other.id, name: "Other", url: feed.url }),
    /already saved as “Saved name”/,
  );
  assert.equal(requests, 0);
});

test("cross-tab listeners ignore snapshot and install writes and detach on cleanup", () => {
  let calls = 0;
  const stop = subscribeToSubscriptions(() => {
    calls += 1;
  });
  const emit = (key: string | null) => {
    const event = new Event("storage");
    Object.defineProperty(event, "key", { value: key });
    events.dispatchEvent(event);
  };
  emit(OFFLINE_FEED_SNAPSHOT_STORAGE_KEY);
  emit("pwa-install-dismissed");
  assert.equal(calls, 0);
  emit(canonicalKey);
  emit(null);
  events.dispatchEvent(new Event("feedsUpdated"));
  assert.equal(calls, 3);
  stop();
  emit(canonicalKey);
  events.dispatchEvent(new Event("feedsUpdated"));
  assert.equal(calls, 3);
});

test("canonical snapshots preserve multiple feed sets and enforce same-day timezone fallback", async () => {
  const item = {
    title: "Today",
    source: "News",
    link: "https://news.example/story",
    pubDate: new Date().toISOString(),
  };
  const today = getDayKeyForTimeZone(new Date(), config.timeZone);
  assert.equal(await saveSnapshot(config, today, [item]), true);
  const other = {
    ...config,
    feeds: [{ name: "Other", url: "https://other.example/feed" }],
  };
  assert.equal(await saveSnapshot(other, today, []), true);
  const snapshot = await loadSnapshot(config);
  assert.deepEqual(snapshot?.items, [item]);
  assert.deepEqual((await loadSnapshot(other))?.items, []);
  assert.equal(
    await loadSnapshot({ ...config, timeZone: "Pacific/Auckland" }),
    null,
  );
  const stale = beginFeedSetLifecycle({
    ...config,
    snapshot,
    now: new Date(Date.now() + 86_400_000),
  });
  assert.equal(stale.phase.kind, "loading");
  if (stale.phase.kind === "loading") {
    assert.equal(stale.phase.preview, "none");
    assert.equal(stale.phase.items.length, 0);
  }
  assert.equal(
    JSON.parse(storage.get(OFFLINE_FEED_SNAPSHOT_STORAGE_KEY)!).length,
    2,
  );
  failWrite = true;
  assert.equal(await saveSnapshot(config, today, [item]), false);
  assert.deepEqual((await loadSnapshot(config))?.items, [item]);
});

test("snapshot byte limits trim articles while retaining usable saved reading", async () => {
  const item = {
    title: "Today",
    source: "News",
    link: "https://news.example/story",
    pubDate: new Date().toISOString(),
    contentHtml: "x".repeat(130_000),
  };
  assert.equal(
    await saveSnapshot(config, getDayKeyForTimeZone(new Date(), config.timeZone), [
      item,
      { ...item, link: "https://news.example/second" },
    ]),
    true,
  );
  assert.deepEqual((await loadSnapshot(config))?.items, [item]);
});
