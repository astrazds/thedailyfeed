import {
  deserializeFeedItems,
  mergeAndSortFeedItems,
  serializeFeedItems,
} from './feed-stream-parser';
import { getDayKeyForTimeZone, normalizeTimeZone } from './date-utils';
import { canonicalFeedUrl } from './url-validator';
import type { FeedItem } from './types';
import type { FeedApiResponse, FeedSourceResult, FeedStreamChunk, FeedStreamStatus } from './types';

export interface FeedSetLifecycleFeed {
  url: string;
  name: string;
}

export interface FeedSetLifecycleSnapshot {
  timeZone?: string;
  dayKey?: string;
  items: FeedApiResponse['items'];
}

export interface FeedStatus {
  feedUrl: string;
  feedName: string;
  sourceKey: string;
  status: 'pending' | FeedStreamStatus;
  itemCount: number;
}

export type FeedSetLifecycleStatusItem = FeedStatus;

declare const phaseBrand: unique symbol;

export type FeedSetPhase = { readonly [phaseBrand]: true } & (
  | {
      kind: 'loading';
      items: readonly FeedItem[];
      preview: 'snapshot' | 'none';
      completedFeeds: number;
      totalFeeds: number;
      feedStatuses: readonly FeedStatus[];
      requestId: string | null;
    }
  | { kind: 'no-feeds' }
  | {
      kind: 'ready' | 'partial' | 'interrupted';
      items: readonly FeedItem[];
      cached: boolean;
      feedStatuses: readonly FeedStatus[];
      requestId: string | null;
    }
  | {
      kind: 'failed';
      items: readonly FeedItem[];
      message: string;
      feedStatuses: readonly FeedStatus[];
      requestId: string | null;
    }
  | {
      kind: 'snapshot-fallback';
      items: readonly FeedItem[];
      feedStatuses: readonly FeedStatus[];
      requestId: string | null;
    }
);

const phaseBrandSymbol = Symbol('FeedSetPhase');

interface Internal {
  items: FeedItem[];
  loading: boolean;
  error: string | null;
  isCached: boolean;
  refreshNotice: 'snapshot-fallback' | null;
  configuredFeedCount: number;
  enabledFeedCount: number;
  completedFeeds: number;
  totalFeeds: number;
  feedStatuses: FeedStatus[];
  feedUrls: string[];
  timeZone: string;
  editionDayKey: string;
  snapshotItems: FeedItem[] | null;
  requestId: string | null;
  hasAppliedNetworkResults: boolean;
}

const internals = new WeakMap<FeedSetPhase, Internal>();

export type FeedSetLifecycleEffect =
  | {
      type: 'persist_offline_snapshot';
      feedUrls: string[];
      timeZone: string;
      dayKey: string;
      items: FeedApiResponse['items'];
    };

export interface FeedSetLifecycleTransition {
  phase: FeedSetPhase;
  effects: FeedSetLifecycleEffect[];
}

function branded(phase: Record<string, unknown>): FeedSetPhase {
  return { [phaseBrandSymbol]: true, ...phase } as unknown as FeedSetPhase;
}

function toPhase(state: Internal): FeedSetPhase {
  if (state.loading) {
    return branded({
      kind: 'loading',
      items: state.items,
      preview: state.isCached ? 'snapshot' : 'none',
      completedFeeds: state.completedFeeds,
      totalFeeds: state.totalFeeds,
      feedStatuses: state.feedStatuses,
      requestId: state.requestId,
    });
  }
  if (state.error === 'no-feeds') {
    return branded({ kind: 'no-feeds' });
  }
  if (state.refreshNotice === 'snapshot-fallback') {
    return branded({
      kind: 'snapshot-fallback',
      items: state.items,
      feedStatuses: state.feedStatuses,
      requestId: state.requestId,
    });
  }
  if (state.error) {
    return branded({
      kind: 'failed',
      items: state.items,
      message: state.error,
      feedStatuses: state.feedStatuses,
      requestId: state.requestId,
    });
  }
  const pending = state.feedStatuses.some((feed) => feed.status === 'pending');
  const failed = state.feedStatuses.some((feed) => feed.status === 'error' || feed.status === 'timeout');
  const kind = pending ? 'interrupted' : failed ? 'partial' : 'ready';
  return branded({
    kind,
    items: state.items,
    cached: state.isCached,
    feedStatuses: state.feedStatuses,
    requestId: state.requestId,
  });
}

function publish(state: Internal, effects: FeedSetLifecycleEffect[]): FeedSetLifecycleTransition {
  const phase = toPhase(state);
  internals.set(phase, state);
  return { phase, effects };
}

function internalOf(phase: FeedSetPhase): Internal {
  const state = internals.get(phase);
  if (!state) {
    throw new Error('Unknown feed set phase');
  }
  return state;
}

export function beginFeedSetLifecycle(input: {
  feeds: FeedSetLifecycleFeed[];
  configuredFeedCount?: number;
  timeZone: string;
  now?: Date;
  snapshot: FeedSetLifecycleSnapshot | null;
}): FeedSetLifecycleTransition {
  const feedUrls = input.feeds.map((feed) => feed.url);
  const configuredFeedCount = input.configuredFeedCount ?? input.feeds.length;
  const enabledFeedCount = input.feeds.length;
  const normalizedTimeZone = normalizeTimeZone(input.timeZone);
  const editionDayKey = getDayKeyForTimeZone(input.now ?? new Date(), normalizedTimeZone);

  if (feedUrls.length === 0) {
    return publish(
      {
        items: [],
        loading: false,
        error: 'no-feeds',
        isCached: false,
        refreshNotice: null,
        configuredFeedCount,
        enabledFeedCount,
        completedFeeds: 0,
        totalFeeds: 0,
        feedStatuses: [],
        feedUrls,
        timeZone: normalizedTimeZone,
        editionDayKey,
        snapshotItems: null,
        requestId: null,
        hasAppliedNetworkResults: false,
      },
      []
    );
  }

  const snapshot = getUsableSnapshot(input.snapshot, normalizedTimeZone, editionDayKey);
  const snapshotItems = snapshot ? deserializeFeedItems(snapshot.items) : null;
  const feedStatuses: FeedStatus[] = input.feeds.map((feed) => ({
    feedUrl: feed.url,
    feedName: feed.name,
    sourceKey: sourceKeyOf(feed.url),
    status: 'pending',
    itemCount: 0,
  }));

  return publish(
    {
      items: snapshotItems ?? [],
      loading: true,
      error: null,
      isCached: snapshotItems !== null,
      refreshNotice: null,
      configuredFeedCount,
      enabledFeedCount,
      completedFeeds: 0,
      totalFeeds: sourceCount(feedStatuses),
      feedStatuses,
      feedUrls,
      timeZone: normalizedTimeZone,
      editionDayKey,
      snapshotItems,
      requestId: null,
      hasAppliedNetworkResults: false,
    },
    []
  );
}

export function continueFeedSetLifecycle(phase: FeedSetPhase): FeedSetLifecycleTransition {
  const current = internalOf(phase);
  return publish(
    {
      ...current,
      loading: true,
      error: null,
      refreshNotice: null,
      isCached: current.isCached || current.refreshNotice === 'snapshot-fallback',
      completedFeeds: 0,
      totalFeeds: sourceCount(current.feedStatuses),
    },
    []
  );
}

function sourceKeyOf(feedUrl: string): string {
  return canonicalFeedUrl(feedUrl) ?? feedUrl;
}

function sourceCount(feedStatuses: readonly FeedStatus[]): number {
  return new Set(feedStatuses.map((feed) => feed.sourceKey)).size;
}

function hasSucceeded(status: FeedStatus['status']): boolean {
  return status === 'success' || status === 'cached';
}

function applySourceResult(feedStatuses: FeedStatus[], result: FeedSourceResult): FeedStatus[] {
  const sourceKey = sourceKeyOf(result.feedUrl);
  const outcome = { status: result.status, itemCount: result.itemCount };
  return feedStatuses.some((feed) => feed.sourceKey === sourceKey)
    ? feedStatuses.map((feed) => (feed.sourceKey === sourceKey ? { ...feed, ...outcome } : feed))
    : [...feedStatuses, { feedUrl: result.feedUrl, feedName: result.feedUrl, sourceKey, ...outcome }];
}

function getUsableSnapshot(
  snapshot: FeedSetLifecycleSnapshot | null,
  timeZone: string,
  editionDayKey: string
): FeedSetLifecycleSnapshot | null {
  if (!snapshot) {
    return null;
  }

  if (snapshot.timeZone !== undefined && normalizeTimeZone(snapshot.timeZone) !== timeZone) {
    return null;
  }

  if (snapshot.dayKey !== undefined && snapshot.dayKey !== editionDayKey) {
    return null;
  }

  return snapshot;
}

function formatFeedSetFailureMessage(requestId: string | null): string {
  const message = 'Failed to load feeds. Please try again.';
  return requestId ? `${message} Request ID: ${requestId}.` : message;
}

function publishFailure(state: Internal): FeedSetLifecycleTransition {
  const settled = { ...state, loading: false, completedFeeds: 0, totalFeeds: 0 };
  if (state.snapshotItems) {
    return publish(
      {
        ...settled,
        items: state.snapshotItems,
        error: null,
        isCached: true,
        refreshNotice: 'snapshot-fallback',
      },
      []
    );
  }

  return publish(
    {
      ...settled,
      error: formatFeedSetFailureMessage(state.requestId),
      isCached: false,
      refreshNotice: null,
    },
    []
  );
}

function settleRetrieval(state: Internal, persist: boolean): FeedSetLifecycleTransition {
  if (!state.feedStatuses.some((feed) => hasSucceeded(feed.status))) {
    return publishFailure(state);
  }

  const settled: Internal = {
    ...state,
    loading: false,
    refreshNotice: null,
    completedFeeds: 0,
    totalFeeds: 0,
  };
  return publish(
    settled,
    persist
      ? [
          {
            type: 'persist_offline_snapshot',
            feedUrls: settled.feedUrls,
            timeZone: settled.timeZone,
            dayKey: settled.editionDayKey,
            items: serializeFeedItems(settled.items),
          },
        ]
      : []
  );
}

export function applyFeedSetStreamChunk(
  phase: FeedSetPhase,
  chunk: FeedStreamChunk
): FeedSetLifecycleTransition {
  const currentState = internalOf(phase);

  if (chunk.type === 'meta') {
    return publish(
      {
        ...currentState,
        requestId: chunk.requestId,
        isCached: chunk.cached,
        refreshNotice: null,
        completedFeeds: chunk.completedFeeds,
        totalFeeds: chunk.totalFeeds,
      },
      []
    );
  }

  if (chunk.type === 'feed_result') {
    const appliesNetworkResults =
      currentState.hasAppliedNetworkResults || hasSucceeded(chunk.status);
    const previousItems = currentState.hasAppliedNetworkResults ? currentState.items : [];

    return publish(
      {
        ...currentState,
        requestId: chunk.requestId,
        items: appliesNetworkResults
          ? mergeAndSortFeedItems(previousItems, deserializeFeedItems(chunk.items))
          : currentState.items,
        isCached: chunk.cached,
        refreshNotice: null,
        completedFeeds: chunk.completedFeeds,
        totalFeeds: chunk.totalFeeds,
        hasAppliedNetworkResults: appliesNetworkResults,
        feedStatuses: applySourceResult(currentState.feedStatuses, chunk),
      },
      []
    );
  }

  if (chunk.type === 'done') {
    return settleRetrieval(
      { ...currentState, requestId: chunk.requestId, isCached: chunk.cached },
      true
    );
  }

  throw new Error(chunk.error || 'Failed to fetch feeds');
}

export function applyFeedSetApiResponse(
  phase: FeedSetPhase,
  response: FeedApiResponse
): FeedSetLifecycleTransition {
  const currentState = internalOf(phase);
  const items = deserializeFeedItems(response.items);
  const status: FeedStreamStatus = response.cached ? 'cached' : 'success';
  const feedStatuses = response.feedResults
    ? response.feedResults.reduce(applySourceResult, currentState.feedStatuses)
    : currentState.feedStatuses.map((item) => ({ ...item, status, itemCount: items.length }));

  return settleRetrieval(
    {
      ...currentState,
      items,
      error: null,
      isCached: response.cached,
      hasAppliedNetworkResults: true,
      feedStatuses,
    },
    true
  );
}

export function failFeedSetLifecycle(phase: FeedSetPhase): FeedSetLifecycleTransition {
  return publishFailure(internalOf(phase));
}

export function finishFeedSetLifecycle(phase: FeedSetPhase): FeedSetLifecycleTransition {
  return settleRetrieval(internalOf(phase), false);
}
