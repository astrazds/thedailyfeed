import test from 'node:test';
import assert from 'node:assert/strict';
import type { FeedItem } from '../lib/types';
import {
  applyFeedSetApiResponse,
  applyFeedSetStreamChunk,
  beginFeedSetLifecycle,
  continueFeedSetLifecycle,
  failFeedSetLifecycle,
  finishFeedSetLifecycle,
  type FeedSetPhase,
} from '../lib/feed-set-lifecycle';
import { activityOf } from '../lib/feed-load-activity';

function shown(phase: FeedSetPhase) {
  const items = phase.kind === 'no-feeds' ? [] : phase.items;
  const feedStatuses = phase.kind === 'no-feeds' ? [] : phase.feedStatuses;
  const requestId = phase.kind === 'no-feeds' ? null : phase.requestId;
  return {
    items,
    loading: phase.kind === 'loading',
    error: phase.kind === 'failed' ? phase.message : phase.kind === 'no-feeds' ? 'no-feeds' : null,
    isCached: phase.kind === 'loading' ? phase.preview === 'snapshot' : phase.kind === 'snapshot-fallback' ? true : 'cached' in phase ? phase.cached : false,
    refreshNotice: phase.kind === 'snapshot-fallback' ? 'snapshot-fallback' as const : null,
    completedFeeds: phase.kind === 'loading' ? phase.completedFeeds : 0,
    totalFeeds: phase.kind === 'loading' ? phase.totalFeeds : 0,
    feedStatuses,
    requestId,
    enabledFeedCount: phase.kind === 'no-feeds' ? 0 : feedStatuses.length,
  };
}

function feedItem(overrides: Partial<FeedItem> = {}): FeedItem {
  return {
    title: 'Post',
    link: 'https://example.com/post',
    pubDate: new Date('2026-06-02T09:00:00.000Z'),
    source: 'Example',
    ...overrides,
  };
}

function serializedFeedItem(overrides: Partial<FeedItem> = {}) {
  const item = feedItem(overrides);
  return {
    ...item,
    pubDate: item.pubDate.toISOString(),
  };
}

test('exposes a user-facing read model without implementation lifecycle bookkeeping', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: {
      timeZone: 'UTC',
      dayKey: '2026-06-02',
      items: [serializedFeedItem({ title: 'Cached' })],
    },
  });

  assert.equal(started.phase.kind, 'loading');
  assert.equal(started.phase.preview, 'snapshot');
  assert.equal(started.phase.items[0].title, 'Cached');
  assert.equal('hasAppliedNetworkResults' in started.phase, false);
  assert.equal(shown(started.phase).loading, true);
  assert.equal(shown(started.phase).isCached, true);
});

test('applies progressive feed results by merging duplicate items and tracking feed status', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    snapshot: null,
  });

  const first = applyFeedSetStreamChunk(started.phase, {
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
      serializedFeedItem(),
      serializedFeedItem({
        title: 'Newer',
        link: 'https://example.com/newer',
        pubDate: new Date('2026-06-02T10:00:00.000Z'),
      }),
    ],
  });

  const second = applyFeedSetStreamChunk(first.phase, {
    type: 'feed_result',
    requestId: 'request-1',
    cached: false,
    timeZone: 'UTC',
    totalFeeds: 1,
    completedFeeds: 1,
    feedUrl: 'https://example.com/feed.xml',
    status: 'success',
    itemCount: 1,
    items: [serializedFeedItem()],
  });

  assert.equal(shown(second.phase).requestId, 'request-1');
  assert.deepEqual(
    shown(second.phase).items.map((item) => item.link),
    ['https://example.com/newer', 'https://example.com/post']
  );
  assert.deepEqual(shown(second.phase).feedStatuses, [
    {
      feedUrl: 'https://example.com/feed.xml',
      feedName: 'Example',
      sourceKey: 'https://example.com/feed.xml',
      status: 'success',
      itemCount: 1,
    },
  ]);
});

test('previews a fresh offline snapshot but rejects a stale snapshot', () => {
  const fresh = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: {
      timeZone: 'UTC',
      dayKey: '2026-06-02',
      items: [serializedFeedItem({ title: 'Cached' })],
    },
  });

  assert.equal(shown(fresh.phase).isCached, true);
  assert.equal(shown(fresh.phase).items.length, 1);
  assert.equal(shown(fresh.phase).items[0].title, 'Cached');

  const stale = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: {
      timeZone: 'UTC',
      dayKey: '2026-06-01',
      items: [serializedFeedItem({ title: 'Stale' })],
    },
  });

  assert.equal(shown(stale.phase).isCached, false);
  assert.equal(shown(stale.phase).items.length, 0);
});

test('rejects an offline snapshot from a different timezone', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'Australia/Melbourne',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: {
      timeZone: 'UTC',
      dayKey: '2026-06-02',
      items: [serializedFeedItem({ title: 'Wrong timezone' })],
    },
  });

  assert.equal(shown(started.phase).isCached, false);
  assert.equal(shown(started.phase).items.length, 0);
});

test('replaces an offline preview with live progressive results after the network responds', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: {
      timeZone: 'UTC',
      dayKey: '2026-06-02',
      items: [
        serializedFeedItem({
          title: 'Cached only',
          link: 'https://example.com/cached-only',
        }),
      ],
    },
  });

  const next = applyFeedSetStreamChunk(started.phase, {
    type: 'feed_result',
    requestId: 'request-2',
    cached: false,
    timeZone: 'UTC',
    totalFeeds: 1,
    completedFeeds: 1,
    feedUrl: 'https://example.com/feed.xml',
    status: 'success',
    itemCount: 1,
    items: [
      serializedFeedItem({
        title: 'Live',
        link: 'https://example.com/live',
      }),
    ],
  });

  assert.equal(shown(next.phase).isCached, false);
  assert.deepEqual(
    shown(next.phase).items.map((item) => item.link),
    ['https://example.com/live']
  );
});

test('uses a fresh offline snapshot as the terminal fallback for network failure', () => {
  const withSnapshot = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: {
      timeZone: 'UTC',
      dayKey: '2026-06-02',
      items: [serializedFeedItem({ title: 'Fallback' })],
    },
  });
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: null,
  });

  const fallback = failFeedSetLifecycle(withSnapshot.phase);

  assert.equal(shown(fallback.phase).loading, false);
  assert.equal(shown(fallback.phase).error, null);
  assert.equal(shown(fallback.phase).isCached, true);
  assert.equal(shown(fallback.phase).refreshNotice, 'snapshot-fallback');
  assert.equal(shown(fallback.phase).items[0].title, 'Fallback');

  const failed = failFeedSetLifecycle(started.phase);

  assert.equal(shown(failed.phase).loading, false);
  assert.equal(shown(failed.phase).error, 'Failed to load feeds. Please try again.');
  assert.equal(shown(failed.phase).isCached, false);
  assert.equal(shown(failed.phase).refreshNotice, null);
});

test('clears the snapshot fallback notice when network progress resumes', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: {
      timeZone: 'UTC',
      dayKey: '2026-06-02',
      items: [serializedFeedItem({ title: 'Fallback' })],
    },
  });
  const fallback = failFeedSetLifecycle(started.phase);

  const resumed = applyFeedSetStreamChunk(fallback.phase, {
    type: 'feed_result',
    requestId: 'request-resumed',
    cached: false,
    timeZone: 'UTC',
    totalFeeds: 1,
    completedFeeds: 1,
    feedUrl: 'https://example.com/feed.xml',
    status: 'success',
    itemCount: 1,
    items: [serializedFeedItem({ title: 'Live' })],
  });

  assert.equal(shown(resumed.phase).refreshNotice, null);
  assert.equal(shown(resumed.phase).items[0].title, 'Live');
});

test('rejects a stale offline snapshot as the terminal fallback for network failure', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: {
      timeZone: 'UTC',
      dayKey: '2026-06-01',
      items: [serializedFeedItem({ title: 'Stale fallback' })],
    },
  });

  const failed = failFeedSetLifecycle(started.phase);

  assert.equal(shown(failed.phase).loading, false);
  assert.equal(shown(failed.phase).error, 'Failed to load feeds. Please try again.');
  assert.equal(shown(failed.phase).isCached, false);
  assert.equal(shown(failed.phase).items.length, 0);
});

test('surfaces the Request ID in the client-facing error after stream metadata arrives', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: null,
  });
  const withRequestId = applyFeedSetStreamChunk(started.phase, {
    type: 'meta',
    requestId: 'request-visible',
    cached: false,
    timeZone: 'UTC',
    totalFeeds: 1,
    completedFeeds: 0,
  });

  const failed = failFeedSetLifecycle(withRequestId.phase);

  assert.equal(
    shown(failed.phase).error,
    'Failed to load feeds. Please try again. Request ID: request-visible.'
  );
});

test('persists the accumulated live items and clears progress on done', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: null,
  });
  const withItems = applyFeedSetStreamChunk(started.phase, {
    type: 'feed_result',
    requestId: 'request-3',
    cached: false,
    timeZone: 'UTC',
    totalFeeds: 1,
    completedFeeds: 1,
    feedUrl: 'https://example.com/feed.xml',
    status: 'success',
    itemCount: 1,
    items: [serializedFeedItem({ title: 'Live' })],
  });

  const done = applyFeedSetStreamChunk(withItems.phase, {
    type: 'done',
    requestId: 'request-3',
    cached: false,
    timeZone: 'UTC',
    totalFeeds: 1,
    completedFeeds: 1,
    totalItemCount: 1,
  });

  assert.equal(shown(done.phase).loading, false);
  assert.equal(shown(done.phase).completedFeeds, 0);
  assert.equal(shown(done.phase).totalFeeds, 0);
  assert.deepEqual(done.effects, [
    {
      type: 'persist_offline_snapshot',
      feedUrls: ['https://example.com/feed.xml'],
      timeZone: 'UTC',
      dayKey: '2026-06-02',
      items: [serializedFeedItem({ title: 'Live' })],
    },
  ]);
});

test('applies a terminal non-stream API response and records snapshot persistence', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: null,
  });

  const next = applyFeedSetApiResponse(started.phase, {
    cached: true,
    items: [serializedFeedItem({ title: 'Cached response' })],
    timeZone: 'UTC',
  });

  assert.equal(shown(next.phase).loading, false);
  assert.equal(shown(next.phase).isCached, true);
  assert.equal(shown(next.phase).completedFeeds, 0);
  assert.equal(shown(next.phase).totalFeeds, 0);
  assert.deepEqual(shown(next.phase).feedStatuses, [
    {
      feedUrl: 'https://example.com/feed.xml',
      feedName: 'Example',
      sourceKey: 'https://example.com/feed.xml',
      status: 'cached',
      itemCount: 1,
    },
  ]);
  assert.deepEqual(next.effects, [
    {
      type: 'persist_offline_snapshot',
      feedUrls: ['https://example.com/feed.xml'],
      timeZone: 'UTC',
      dayKey: '2026-06-02',
      items: [serializedFeedItem({ title: 'Cached response' })],
    },
  ]);
});

test('starts without loading when there are no enabled feeds', () => {
  const started = beginFeedSetLifecycle({
    feeds: [],
    configuredFeedCount: 2,
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: null,
  });

  assert.deepEqual(shown(started.phase).items, []);
  assert.equal(shown(started.phase).loading, false);
  assert.equal(shown(started.phase).error, 'no-feeds');
  assert.equal(shown(started.phase).isCached, false);
  assert.equal(started.phase.kind, 'no-feeds');
  assert.equal(activityOf(started.phase, 2).title, 'No feeds enabled');
  assert.equal(activityOf(started.phase, 0).title, 'No feeds yet');
  assert.equal(shown(started.phase).enabledFeedCount, 0);
  assert.deepEqual(shown(started.phase).feedStatuses, []);
  assert.deepEqual(started.effects, []);
});

test('keeps configured and enabled feed counts through loading, completion, and failure', () => {
  const started = beginFeedSetLifecycle({
    feeds: [
      { url: 'https://example.com/one.xml', name: 'One' },
      { url: 'https://example.com/two.xml', name: 'Two' },
    ],
    configuredFeedCount: 3,
    timeZone: 'UTC',
    snapshot: null,
  });

  assert.equal(started.phase.kind, 'loading');
  assert.equal(shown(started.phase).enabledFeedCount, 2);
  assert.equal(activityOf(started.phase, 3).type, 'loading');

  const completed = applyFeedSetApiResponse(started.phase, {
    cached: false,
    items: [],
    timeZone: 'UTC',
  });
  assert.equal(completed.phase.kind, 'ready');
  assert.equal(shown(completed.phase).enabledFeedCount, 2);
  assert.equal(activityOf(completed.phase, 3).title, 'All feeds checked');

  const failed = failFeedSetLifecycle(started.phase);
  assert.equal(failed.phase.kind, 'failed');
  assert.equal(shown(failed.phase).enabledFeedCount, 2);
  assert.equal(activityOf(failed.phase, 3).title, 'Unable to load feeds');
});

test('finishes an ended stream without persisting when no done chunk arrived', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: null,
  });
  const withProgress = applyFeedSetStreamChunk(started.phase, {
    type: 'meta',
    requestId: 'request-4',
    cached: false,
    timeZone: 'UTC',
    totalFeeds: 1,
    completedFeeds: 0,
  });

  const finished = finishFeedSetLifecycle(withProgress.phase);

  assert.equal(shown(finished.phase).loading, false);
  assert.equal(shown(finished.phase).completedFeeds, 0);
  assert.equal(shown(finished.phase).totalFeeds, 0);
  assert.deepEqual(finished.effects, []);
});

test('same-feed refresh keeps the current items and clears a fallback', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: {
      timeZone: 'UTC',
      dayKey: '2026-06-02',
      items: [serializedFeedItem({ title: 'Fallback' })],
    },
  });
  const fallback = failFeedSetLifecycle(started.phase);
  assert.equal(fallback.phase.kind, 'snapshot-fallback');
  const continued = continueFeedSetLifecycle(fallback.phase);
  assert.equal(continued.phase.kind, 'loading');
  if (continued.phase.kind !== 'loading') return;
  assert.equal(continued.phase.preview, 'snapshot');
  assert.equal(continued.phase.items[0].title, 'Fallback');
  assert.equal(activityOf(continued.phase, 1).title, 'Refreshing feeds');
});

function feedResult(
  feedUrl: string,
  status: 'success' | 'cached' | 'error' | 'timeout',
  items: ReturnType<typeof serializedFeedItem>[] = [],
  progress: { totalFeeds: number; completedFeeds: number } = { totalFeeds: 1, completedFeeds: 1 }
) {
  return {
    type: 'feed_result' as const,
    requestId: 'request-terminal',
    cached: false,
    timeZone: 'UTC',
    ...progress,
    feedUrl,
    status,
    itemCount: items.length,
    items,
  };
}

function doneChunk(totalFeeds: number, completedFeeds: number, totalItemCount = 0) {
  return {
    type: 'done' as const,
    requestId: 'request-terminal',
    cached: false,
    timeZone: 'UTC',
    totalFeeds,
    completedFeeds,
    totalItemCount,
  };
}

const sameDaySnapshot = {
  timeZone: 'UTC',
  dayKey: '2026-06-02',
  items: [serializedFeedItem({ title: 'Saved this morning' })],
};

test('reflects one canonical source result onto every saved spelling of that source', () => {
  const started = beginFeedSetLifecycle({
    feeds: [
      { url: 'HTTPS://Example.com/feed.xml#top', name: 'Example (old spelling)' },
      { url: 'https://example.com/feed.xml', name: 'Example' },
      { url: 'https://example.com/other.xml', name: 'Other' },
    ],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: null,
  });
  assert.equal(started.phase.kind === 'loading' && started.phase.totalFeeds, 2);

  const first = applyFeedSetStreamChunk(
    started.phase,
    feedResult('https://example.com/feed.xml', 'success', [serializedFeedItem({ title: 'Shared' })], {
      totalFeeds: 2,
      completedFeeds: 1,
    })
  );
  const second = applyFeedSetStreamChunk(
    first.phase,
    feedResult('https://example.com/other.xml', 'timeout', [], { totalFeeds: 2, completedFeeds: 2 })
  );
  const done = applyFeedSetStreamChunk(second.phase, doneChunk(2, 2, 1));

  assert.equal(done.phase.kind, 'partial');
  assert.deepEqual(
    shown(done.phase).feedStatuses.map(({ feedUrl, feedName, status }) => ({ feedUrl, feedName, status })),
    [
      { feedUrl: 'HTTPS://Example.com/feed.xml#top', feedName: 'Example (old spelling)', status: 'success' },
      { feedUrl: 'https://example.com/feed.xml', feedName: 'Example', status: 'success' },
      { feedUrl: 'https://example.com/other.xml', feedName: 'Other', status: 'timeout' },
    ]
  );
  assert.equal(activityOf(done.phase, 3).detail, '1 feed did not load. Try again to check these sources.');
  assert.deepEqual(
    done.effects.map((effect) => effect.feedUrls),
    [['HTTPS://Example.com/feed.xml#top', 'https://example.com/feed.xml', 'https://example.com/other.xml']]
  );
});

test('counts an interrupted source once when several saved spellings point at it', () => {
  const started = beginFeedSetLifecycle({
    feeds: [
      { url: 'https://example.com/feed.xml#a', name: 'A' },
      { url: 'https://example.com/feed.xml#b', name: 'B' },
      { url: 'https://example.com/other.xml', name: 'Other' },
    ],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: null,
  });
  const other = applyFeedSetStreamChunk(
    started.phase,
    feedResult('https://example.com/other.xml', 'success', [serializedFeedItem()], {
      totalFeeds: 2,
      completedFeeds: 1,
    })
  );
  const finished = finishFeedSetLifecycle(other.phase);

  assert.equal(finished.phase.kind, 'interrupted');
  assert.equal(activityOf(finished.phase, 3).detail, '1 feed was not checked. Try again to finish loading.');
});

test('a completed retrieval where every source failed keeps the same-day snapshot instead of saving an empty edition', () => {
  const started = beginFeedSetLifecycle({
    feeds: [
      { url: 'https://example.com/one.xml', name: 'One' },
      { url: 'https://example.com/two.xml', name: 'Two' },
    ],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: sameDaySnapshot,
  });
  const firstFailure = applyFeedSetStreamChunk(
    started.phase,
    feedResult('https://example.com/one.xml', 'error', [], { totalFeeds: 2, completedFeeds: 1 })
  );
  assert.deepEqual(shown(firstFailure.phase).items.map((item) => item.title), ['Saved this morning']);

  const secondFailure = applyFeedSetStreamChunk(
    firstFailure.phase,
    feedResult('https://example.com/two.xml', 'timeout', [], { totalFeeds: 2, completedFeeds: 2 })
  );
  const done = applyFeedSetStreamChunk(secondFailure.phase, doneChunk(2, 2));

  assert.deepEqual(done.effects, []);
  assert.equal(done.phase.kind, 'snapshot-fallback');
  assert.deepEqual(shown(done.phase).items.map((item) => item.title), ['Saved this morning']);
  assert.deepEqual(
    shown(done.phase).feedStatuses.map((feed) => feed.status),
    ['error', 'timeout']
  );
});

test('an incomplete done with no successful source fails without persisting', () => {
  const started = beginFeedSetLifecycle({
    feeds: [
      { url: 'https://example.com/one.xml', name: 'One' },
      { url: 'https://example.com/two.xml', name: 'Two' },
    ],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: null,
  });
  const failure = applyFeedSetStreamChunk(
    started.phase,
    feedResult('https://example.com/one.xml', 'error', [], { totalFeeds: 2, completedFeeds: 1 })
  );
  const done = applyFeedSetStreamChunk(failure.phase, doneChunk(2, 1));

  assert.deepEqual(done.effects, []);
  assert.equal(done.phase.kind, 'failed');
  assert.equal(
    shown(done.phase).error,
    'Failed to load feeds. Please try again. Request ID: request-terminal.'
  );
  assert.deepEqual(
    shown(done.phase).feedStatuses.map((feed) => feed.status),
    ['error', 'pending']
  );
});

test('a successful retrieval with no articles today still saves its empty edition', () => {
  const started = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: sameDaySnapshot,
  });
  const empty = applyFeedSetStreamChunk(started.phase, feedResult('https://example.com/feed.xml', 'success'));
  const done = applyFeedSetStreamChunk(empty.phase, doneChunk(1, 1));

  assert.equal(done.phase.kind, 'ready');
  assert.deepEqual(shown(done.phase).items, []);
  assert.deepEqual(done.effects, [
    {
      type: 'persist_offline_snapshot',
      feedUrls: ['https://example.com/feed.xml'],
      timeZone: 'UTC',
      dayKey: '2026-06-02',
      items: [],
    },
  ]);
});

test('a JSON response with per-source results distinguishes all-failed from an empty success', () => {
  const begin = () =>
    beginFeedSetLifecycle({
      feeds: [
        { url: 'https://example.com/feed.xml#saved', name: 'Example' },
        { url: 'https://example.com/other.xml', name: 'Other' },
      ],
      timeZone: 'UTC',
      now: new Date('2026-06-02T12:00:00.000Z'),
      snapshot: sameDaySnapshot,
    });

  const allFailed = applyFeedSetApiResponse(begin().phase, {
    cached: false,
    items: [],
    timeZone: 'UTC',
    feedResults: [
      { feedUrl: 'https://example.com/feed.xml', status: 'error', itemCount: 0 },
      { feedUrl: 'https://example.com/other.xml', status: 'timeout', itemCount: 0 },
    ],
  });
  assert.deepEqual(allFailed.effects, []);
  assert.equal(allFailed.phase.kind, 'snapshot-fallback');
  assert.deepEqual(shown(allFailed.phase).items.map((item) => item.title), ['Saved this morning']);
  assert.deepEqual(shown(allFailed.phase).feedStatuses.map((feed) => feed.status), ['error', 'timeout']);

  const emptySuccess = applyFeedSetApiResponse(begin().phase, {
    cached: false,
    items: [],
    timeZone: 'UTC',
    feedResults: [
      { feedUrl: 'https://example.com/feed.xml', status: 'success', itemCount: 0 },
      { feedUrl: 'https://example.com/other.xml', status: 'error', itemCount: 0 },
    ],
  });
  assert.equal(emptySuccess.phase.kind, 'partial');
  assert.deepEqual(shown(emptySuccess.phase).feedStatuses.map((feed) => feed.status), ['success', 'error']);
  assert.deepEqual(emptySuccess.effects.map((effect) => effect.items), [[]]);
});

test('persists and falls back by the edition day the retrieval started in, not the day it finished', () => {
  const lateEvening = new Date('2026-06-02T23:59:30.000Z');
  const live = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: lateEvening,
    snapshot: null,
  });
  const withItems = applyFeedSetStreamChunk(
    live.phase,
    feedResult('https://example.com/feed.xml', 'success', [serializedFeedItem({ title: 'Before midnight' })])
  );
  const done = applyFeedSetStreamChunk(withItems.phase, doneChunk(1, 1, 1));
  assert.deepEqual(done.effects.map((effect) => effect.dayKey), ['2026-06-02']);

  const offline = beginFeedSetLifecycle({
    feeds: [{ url: 'https://example.com/feed.xml', name: 'Example' }],
    timeZone: 'UTC',
    now: lateEvening,
    snapshot: sameDaySnapshot,
  });
  const fallback = failFeedSetLifecycle(offline.phase);
  assert.equal(fallback.phase.kind, 'snapshot-fallback');
  assert.deepEqual(shown(fallback.phase).items.map((item) => item.title), ['Saved this morning']);
});

test('a terminal failure after live progress keeps the loaded articles in the failed state', () => {
  const started = beginFeedSetLifecycle({
    feeds: [
      { url: 'https://example.com/one.xml', name: 'One' },
      { url: 'https://example.com/two.xml', name: 'Two' },
    ],
    timeZone: 'UTC',
    now: new Date('2026-06-02T12:00:00.000Z'),
    snapshot: null,
  });
  const progress = applyFeedSetStreamChunk(
    started.phase,
    feedResult('https://example.com/one.xml', 'success', [serializedFeedItem({ title: 'Loaded first' })], {
      totalFeeds: 2,
      completedFeeds: 1,
    })
  );
  assert.throws(
    () => applyFeedSetStreamChunk(progress.phase, { type: 'error', requestId: 'request-terminal', error: 'Failed to fetch feeds' }),
    /Failed to fetch feeds/
  );
  const failed = failFeedSetLifecycle(progress.phase);

  assert.equal(failed.phase.kind, 'failed');
  assert.deepEqual(failed.effects, []);
  assert.deepEqual(shown(failed.phase).items.map((item) => item.title), ['Loaded first']);
  assert.equal(activityOf(failed.phase, 2).type, 'failed');
});
