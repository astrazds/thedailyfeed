import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FeedApiResponse } from '../lib/types';

type ParserModule = typeof import('../lib/feed-stream-parser');
type FeedStorageModule = typeof import('../lib/feed-storage');
type ConstantsModule = typeof import('../lib/constants');
type OfflineCacheModule = typeof import('../lib/offline-feed-cache');

const parserPath = '../lib/feed-stream-parser.ts';
const feedStoragePath = '../lib/feed-storage.ts';
const constantsPath = '../lib/constants.ts';
const offlineCachePath = '../lib/offline-feed-cache.ts';

type ResolveContext = {
  parentURL?: string;
};

type ResolveResult = {
  shortCircuit?: boolean;
  url: string;
};

type RegisterHooksModule = typeof import('node:module') & {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: ResolveContext,
      nextResolve: (specifier: string, context: ResolveContext) => ResolveResult
    ) => ResolveResult;
  }) => void;
};

const { registerHooks } = ((await import('node:module')) as unknown) as RegisterHooksModule;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !specifier.endsWith('.ts') &&
      !specifier.endsWith('.tsx') &&
      !specifier.endsWith('.mts') &&
      !specifier.endsWith('.mjs') &&
      !specifier.endsWith('.js') &&
      !specifier.endsWith('.json')
    ) {
      const candidateUrl = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidateUrl))) {
        return {
          shortCircuit: true,
          url: candidateUrl.href,
        };
      }
    }

    return nextResolve(specifier, context);
  },
});

const {
  deserializeFeedItems,
  feedItemIdentity,
  mergeAndSortFeedItems,
  parseFeedApiResponse,
  parseFeedStreamLine,
} = (await import(parserPath)) as ParserModule;
const { DEFAULT_FEEDS, feedsForReader, peekFeedInventory, runFeedManagerOperation } = (await import(feedStoragePath)) as FeedStorageModule;
const { STORAGE_KEY_FEEDS } = (await import(constantsPath)) as ConstantsModule;
const {
  OFFLINE_FEED_SNAPSHOT_STORAGE_KEY,
  MAX_OFFLINE_SNAPSHOT_BYTES,
  saveOfflineFeedSnapshot,
  loadOfflineFeedSnapshot,
} = (await import(offlineCachePath)) as OfflineCacheModule;

class LocalStorageMock {
  private readonly store = new Map<string, string>();

  throwQuotaOnSet = false;

  quotaBytes = Number.POSITIVE_INFINITY;

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    if (this.throwQuotaOnSet || String(value).length > this.quotaBytes) {
      const error = new Error('Quota exceeded') as Error & { code?: number };
      error.name = 'QuotaExceededError';
      error.code = 22;
      throw error;
    }

    this.store.set(key, String(value));
  }
}

function installBrowserStorage(): LocalStorageMock {
  const storage = new LocalStorageMock();
  Object.defineProperty(globalThis, 'window', {
    value: globalThis,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
  });
  return storage;
}

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function feedItem(
  overrides: Partial<FeedApiResponse['items'][number]> = {}
): FeedApiResponse['items'][number] {
  return {
    title: 'Post',
    link: 'https://example.com/post',
    pubDate: '2026-06-01T00:00:00.000Z',
    source: 'Example',
    ...overrides,
  };
}

beforeEach(() => {
  installBrowserStorage();
});

test('validates item shapes in NDJSON feed results', () => {
  const feedResult = {
    type: 'feed_result',
    requestId: 'request-1',
    cached: false,
    timeZone: 'UTC',
    totalFeeds: 1,
    completedFeeds: 1,
    feedUrl: 'https://example.com/feed.xml',
    status: 'success',
    itemCount: 2,
    items: [
      feedItem({ link: 'https://example.com/valid' }),
      { title: 'invalid', link: 42, pubDate: 'not-a-date', source: 'Example' },
    ],
  };
  const chunk = parseFeedStreamLine(JSON.stringify(feedResult));
  assert.equal(chunk.type, 'feed_result');
  if (chunk.type === 'feed_result') {
    assert.equal(chunk.items.length, 1);
    assert.equal(chunk.items[0].link, 'https://example.com/valid');
  }
});

test('rejects malformed feed stream chunks', () => {
  assert.throws(
    () => parseFeedStreamLine(JSON.stringify({ type: 'feed_result', requestId: 'request-1' })),
    /Invalid feed stream chunk/
  );
});

test('merges feed items by stable identity and sorts newest first', () => {
  const previous = deserializeFeedItems([
    feedItem({
      link: 'https://example.com/older',
      pubDate: '2026-06-01T01:00:00.000Z',
    }),
  ]);
  const next = deserializeFeedItems([
    feedItem({
      link: 'https://example.com/older',
      pubDate: '2026-06-01T01:00:00.000Z',
    }),
    feedItem({
      link: 'https://example.com/newer',
      pubDate: '2026-06-01T02:00:00.000Z',
    }),
  ]);

  const merged = mergeAndSortFeedItems(previous, next);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].link, 'https://example.com/newer');
  assert.equal(merged[1].link, 'https://example.com/older');
});

test('peek shows cleaned feeds and hydrate is what persists them', async () => {
  const storage = installBrowserStorage();
  storage.setItem(
    STORAGE_KEY_FEEDS,
    JSON.stringify([
      {
        id: 'feed-1',
        url: 'https://example.com/feed.xml',
        name: ' Example ',
        enabled: true,
        addedAt: '2026-02-06T00:00:00.000Z',
      },
      {
        id: 'feed-2',
        url: 'ftp://example.com/feed.xml',
        name: 'Invalid',
        enabled: true,
        addedAt: '2026-02-06T00:00:00.000Z',
      },
      {
        id: 'feed-3',
        url: 'https://example.com/feed.xml',
        name: 'Duplicate',
        enabled: true,
        addedAt: '2026-02-06T00:00:00.000Z',
      },
      { id: 'feed-4' },
    ])
  );
  const before = storage.getItem(STORAGE_KEY_FEEDS);

  const preview = feedsForReader(peekFeedInventory());
  assert.equal(preview.length, 1);
  assert.equal(preview[0].url, 'https://example.com/feed.xml');
  assert.equal(preview[0].name, 'Example');
  assert.ok(preview[0].addedAt instanceof Date);
  assert.equal(storage.getItem(STORAGE_KEY_FEEDS), before);

  await runFeedManagerOperation({ type: 'hydrate' });
  const persisted = JSON.parse(storage.getItem(STORAGE_KEY_FEEDS) ?? '[]') as Array<{ name: string; url: string }>;
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].url, preview[0].url);
  assert.equal(persisted[0].name, preview[0].name);
  const afterHydrate = storage.getItem(STORAGE_KEY_FEEDS);
  await runFeedManagerOperation({ type: 'hydrate' });
  assert.equal(storage.getItem(STORAGE_KEY_FEEDS), afterHydrate);
});

test('unreadable inventory shows defaults and hydrate does not persist them', async () => {
  const storage = installBrowserStorage();
  storage.setItem(STORAGE_KEY_FEEDS, JSON.stringify({ feeds: [] }));
  const before = storage.getItem(STORAGE_KEY_FEEDS);

  const feeds = feedsForReader(peekFeedInventory());
  assert.deepEqual(
    feeds.map((feed) => feed.id),
    DEFAULT_FEEDS.map((feed) => feed.id)
  );
  assert.equal(storage.getItem(STORAGE_KEY_FEEDS), before);
  await runFeedManagerOperation({ type: 'hydrate' });
  assert.equal(storage.getItem(STORAGE_KEY_FEEDS), before);
});

test('an absent key previews defaults and hydrate writes an Expo proof once', async () => {
  const storage = installBrowserStorage();
  storage.setItem(
    'daily-feed-expo.config.v1',
    JSON.stringify({ feeds: [{ name: 'MVP', url: 'https://mvp.example/feed' }] })
  );

  const preview = feedsForReader(peekFeedInventory());
  assert.deepEqual(preview.map((feed) => feed.id), DEFAULT_FEEDS.map((feed) => feed.id));
  assert.equal(storage.getItem(STORAGE_KEY_FEEDS), null);

  await runFeedManagerOperation({ type: 'hydrate' });
  const seeded = JSON.parse(storage.getItem(STORAGE_KEY_FEEDS) ?? '[]') as Array<{ name: string; url: string }>;
  assert.deepEqual(seeded.map((feed) => ({ name: feed.name, url: feed.url })), [
    { name: 'MVP', url: 'https://mvp.example/feed' },
  ]);
  const persisted = feedsForReader(peekFeedInventory());
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].name, 'MVP');

  storage.setItem('daily-feed-expo.config.v1', JSON.stringify({ feeds: [] }));
  const afterSeed = storage.getItem(STORAGE_KEY_FEEDS);
  await runFeedManagerOperation({ type: 'hydrate' });
  assert.equal(storage.getItem(STORAGE_KEY_FEEDS), afterSeed);
});

test('an empty inventory stays empty and does not adopt an Expo proof', async () => {
  const storage = installBrowserStorage();
  storage.setItem(STORAGE_KEY_FEEDS, '[]');
  storage.setItem(
    'daily-feed-expo.config.v1',
    JSON.stringify({ feeds: [{ name: 'MVP', url: 'https://mvp.example/feed' }] })
  );
  assert.deepEqual(feedsForReader(peekFeedInventory()), []);
  await runFeedManagerOperation({ type: 'hydrate' });
  assert.equal(storage.getItem(STORAGE_KEY_FEEDS), '[]');
  assert.equal(peekFeedInventory().kind, 'empty');
});

test('offline snapshots validate items and cap serialized snapshot size', () => {
  const storage = installBrowserStorage();
  const items = Array.from({ length: 80 }, (_, index) =>
    feedItem({
      title: `Post ${index}`,
      link: `https://example.com/post-${index}`,
      contentHtml: 'x'.repeat(10_000),
    })
  );

  saveOfflineFeedSnapshot(['https://example.com/feed.xml'], 'UTC', '2026-06-01', items);

  const stored = JSON.parse(storage.getItem(OFFLINE_FEED_SNAPSHOT_STORAGE_KEY) ?? '[]') as unknown[];
  assert.equal(stored.length, 1);
  assert.ok(byteLength(stored[0]) <= MAX_OFFLINE_SNAPSHOT_BYTES);

  const loaded = loadOfflineFeedSnapshot(['https://example.com/feed.xml'], 'UTC');
  assert.ok(loaded);
  assert.ok(loaded.items.length < items.length);
  assert.ok(loaded.items.length > 0);
});

test('offline snapshot storage loads stale raw snapshots for Feed set lifecycle usability decisions', () => {
  const storage = installBrowserStorage();
  saveOfflineFeedSnapshot(['https://example.com/feed.xml'], 'UTC', '2026-06-01', [feedItem()]);

  const stored = JSON.parse(
    storage.getItem(OFFLINE_FEED_SNAPSHOT_STORAGE_KEY) ?? '[]'
  ) as Array<{ dayKey?: string }>;
  stored[0].dayKey = '1999-01-01';
  storage.setItem(OFFLINE_FEED_SNAPSHOT_STORAGE_KEY, JSON.stringify(stored));

  const loaded = loadOfflineFeedSnapshot(['https://example.com/feed.xml'], 'UTC');

  assert.ok(loaded);
  assert.equal(loaded.dayKey, '1999-01-01');
});

test('offline snapshots ignore corrupt saved items and tolerate quota failures', () => {
  const storage = installBrowserStorage();
  saveOfflineFeedSnapshot(
    ['https://example.com/feed.xml'],
    'UTC',
    '2026-06-01',
    [
      feedItem(),
      {
        title: 'Bad item',
        link: 42,
        pubDate: 'not-a-date',
        source: 'Example',
      } as unknown as FeedApiResponse['items'][number],
    ]
  );

  const loaded = loadOfflineFeedSnapshot(['https://example.com/feed.xml'], 'UTC');
  assert.ok(loaded);
  assert.equal(loaded.items.length, 1);

  storage.throwQuotaOnSet = true;
  assert.doesNotThrow(() => {
    saveOfflineFeedSnapshot(['https://example.com/other.xml'], 'UTC', '2026-06-01', [feedItem()]);
  });
});

function feedResultLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'feed_result',
    requestId: 'request-1',
    cached: false,
    timeZone: 'UTC',
    totalFeeds: 1,
    completedFeeds: 1,
    feedUrl: 'https://example.com/feed.xml',
    status: 'success',
    itemCount: 1,
    items: [feedItem()],
    ...overrides,
  });
}

test('network results without an items array are rejected while bad entries are dropped', () => {
  const withoutItems = JSON.parse(feedResultLine()) as Record<string, unknown>;
  delete withoutItems.items;
  assert.throws(() => parseFeedStreamLine(JSON.stringify(withoutItems)), /Invalid feed stream chunk/);
  assert.throws(() => parseFeedStreamLine(feedResultLine({ items: { 0: feedItem() } })), /Invalid feed stream chunk/);
  assert.throws(() => parseFeedStreamLine(feedResultLine({ items: null })), /Invalid feed stream chunk/);

  const cleaned = parseFeedStreamLine(feedResultLine({ items: [feedItem(), { title: 'No link' }] }));
  assert.equal(cleaned.type === 'feed_result' && cleaned.items.length, 1);

  assert.equal(parseFeedApiResponse({ cached: false }), null);
  assert.equal(parseFeedApiResponse({ cached: false, items: 'none' }), null);
  assert.deepEqual(parseFeedApiResponse({ cached: false, items: [feedItem(), 42] })?.items, [feedItem()]);
});

test('JSON responses keep optional per-source results and older bodies stay valid', () => {
  assert.deepEqual(
    parseFeedApiResponse({
      cached: false,
      items: [],
      feedResults: [
        { feedUrl: 'https://example.com/feed.xml', status: 'error', itemCount: 0 },
        { feedUrl: 'https://example.com/bad.xml', status: 'unknown', itemCount: 0 },
      ],
    }),
    {
      cached: false,
      items: [],
      feedResults: [{ feedUrl: 'https://example.com/feed.xml', status: 'error', itemCount: 0 }],
    }
  );
  assert.equal(parseFeedApiResponse({ cached: false, items: [], feedResults: 'all failed' }), null);
  assert.deepEqual(parseFeedApiResponse({ cached: true, items: [] }), { cached: true, items: [] });
});

test('stable entry IDs survive the wire and keep same-link articles distinct', () => {
  const chunk = parseFeedStreamLine(
    feedResultLine({
      items: [
        feedItem({ entryId: 'entry-1' } as Partial<FeedApiResponse['items'][number]>),
        feedItem({ entryId: 'entry-2' } as Partial<FeedApiResponse['items'][number]>),
        { ...feedItem(), entryId: 7 },
      ],
    })
  );
  assert.equal(chunk.type, 'feed_result');
  if (chunk.type !== 'feed_result') return;
  assert.deepEqual(chunk.items.map((item) => item.entryId), ['entry-1', 'entry-2']);

  const merged = mergeAndSortFeedItems(
    deserializeFeedItems(chunk.items),
    deserializeFeedItems([
      { ...feedItem({ pubDate: '2026-06-01T05:00:00.000Z', title: 'Updated' }), entryId: 'entry-1' },
    ])
  );
  assert.deepEqual(
    merged.map((item) => [item.entryId, item.title]),
    [
      ['entry-1', 'Updated'],
      ['entry-2', 'Post'],
    ]
  );
  assert.equal(new Set(merged.map(feedItemIdentity)).size, merged.length);
});

test('articles saved before entry IDs keep their legacy identity', () => {
  const [legacy] = deserializeFeedItems([feedItem()]);
  const [identified] = deserializeFeedItems([{ ...feedItem(), entryId: 'entry-1' }]);
  assert.equal(feedItemIdentity(legacy), feedItemIdentity(deserializeFeedItems([feedItem()])[0]));
  assert.notEqual(feedItemIdentity(legacy), feedItemIdentity(identified));
  assert.equal(mergeAndSortFeedItems([legacy], deserializeFeedItems([feedItem()])).length, 1);
});

test('offline snapshots record the edition day they were given and keep entry IDs', () => {
  const storage = installBrowserStorage();
  const before = Date.now();
  assert.equal(
    saveOfflineFeedSnapshot(['https://example.com/feed.xml'], 'UTC', '1999-12-31', [
      { ...feedItem(), entryId: 'entry-1' },
    ]),
    true
  );

  const [stored] = JSON.parse(storage.getItem(OFFLINE_FEED_SNAPSHOT_STORAGE_KEY) ?? '[]') as Array<{
    dayKey: string;
    savedAt: string;
  }>;
  assert.equal(stored.dayKey, '1999-12-31');
  assert.ok(Date.parse(stored.savedAt) >= before - 1000);
  assert.equal(loadOfflineFeedSnapshot(['https://example.com/feed.xml'], 'UTC')?.items[0].entryId, 'entry-1');
});

test('a quota failure for a new snapshot keeps every readable saved snapshot', () => {
  const storage = installBrowserStorage();
  saveOfflineFeedSnapshot(['https://example.com/feed.xml'], 'UTC', '2026-06-01', [feedItem({ title: 'Morning' })]);
  saveOfflineFeedSnapshot(['https://example.com/other.xml'], 'UTC', '2026-06-01', [feedItem({ title: 'Other set' })]);
  const before = storage.getItem(OFFLINE_FEED_SNAPSHOT_STORAGE_KEY);

  storage.quotaBytes = 20_000;
  assert.equal(
    saveOfflineFeedSnapshot(['https://example.com/feed.xml'], 'UTC', '2026-06-01', [
      feedItem({ title: 'Evening', contentHtml: 'x'.repeat(40_000) }),
    ]),
    false
  );
  storage.quotaBytes = Number.POSITIVE_INFINITY;

  assert.equal(storage.getItem(OFFLINE_FEED_SNAPSHOT_STORAGE_KEY), before);
  assert.equal(loadOfflineFeedSnapshot(['https://example.com/feed.xml'], 'UTC')?.items[0].title, 'Morning');
  assert.equal(loadOfflineFeedSnapshot(['https://example.com/other.xml'], 'UTC')?.items[0].title, 'Other set');
});

test('older stored snapshots without an items array stay readable as empty editions', () => {
  const storage = installBrowserStorage();
  storage.setItem(
    OFFLINE_FEED_SNAPSHOT_STORAGE_KEY,
    JSON.stringify([
      {
        cacheKey: 'https://example.com/feed.xml::UTC',
        timeZone: 'UTC',
        dayKey: '2026-06-01',
        savedAt: '2026-06-01T08:00:00.000Z',
      },
    ])
  );

  assert.deepEqual(loadOfflineFeedSnapshot(['https://example.com/feed.xml'], 'UTC')?.items, []);
});

test('loads an older snapshot whose timezone spelling was preserved in the cache key', () => {
  const storage = installBrowserStorage();
  const feedUrl = 'https://example.com/feed.xml';
  const timeZone = 'america/new_york';
  storage.setItem(OFFLINE_FEED_SNAPSHOT_STORAGE_KEY, JSON.stringify([{
    cacheKey: `${feedUrl}::${timeZone}`,
    timeZone,
    dayKey: '2026-06-01',
    savedAt: '2026-06-01T12:00:00.000Z',
    items: [feedItem()],
  }]));

  const snapshot = loadOfflineFeedSnapshot([feedUrl], 'America/New_York');
  assert.equal(snapshot?.timeZone, 'America/New_York');
  assert.deepEqual(snapshot.items, [feedItem()]);
});
