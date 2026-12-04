import { createHash } from 'node:crypto';
import type { FeedItem } from './types';
import Parser from 'rss-parser';
import { parseISO, isValid } from 'date-fns';
import { logger } from './logger';
import { getDayKeyForTimeZone } from './date-utils';
import {
  FEED_RETRY_COUNT,
  FEED_RETRY_DELAY_MS,
  FEED_OVERALL_TIMEOUT_MS,
  FEED_TIMEOUT_MS,
} from './constants';
import {
  FeedFetchError,
  FeedHttpStatusError,
  FeedResponseTooLargeError,
  FeedTimeoutError,
  abortReason,
  fetchFeedXml,
  isDeadlineReason,
  throwIfAborted,
} from './feed-fetcher';
import { FeedSecurityError } from './feed-security';
import { getRedactedFeedId } from './feed-cache';
import { feedUrl as toFeedUrl } from './url-validator';
import { normalizeSafeArticleLink } from './feed-link-policy';

type RssLogger = typeof logger;

interface ParseFeedsOptions {
  overallTimeoutMs?: number;
  attemptTimeoutMs?: number;
  retryCount?: number;
  retryDelayMs?: number;
  signal?: AbortSignal;
  concurrency?: number;
  requestId?: string;
}

interface ParseFeedOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ProgressiveFeedParseResult {
  feedUrl: string;
  items: FeedItem[];
  durationMs: number;
  status: 'success' | 'timeout' | 'error';
}

type FeedFailureKind = 'timeout' | 'http' | 'network' | 'security' | 'too_large' | 'fetch' | 'parse';

interface FeedFailure {
  kind: FeedFailureKind;
  transient: boolean;
  httpStatus?: number;
  errorCode?: string;
}

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
]);

function describeFeedFailure(error: unknown): FeedFailure {
  if (error instanceof FeedTimeoutError) {
    return { kind: 'timeout', transient: true };
  }
  if (error instanceof FeedHttpStatusError) {
    const status = error.status;
    return { kind: 'http', transient: status === 408 || status === 429 || status >= 500, httpStatus: status };
  }
  if (error instanceof FeedResponseTooLargeError) {
    return { kind: 'too_large', transient: false };
  }
  if (error instanceof FeedSecurityError) {
    return { kind: 'security', transient: false };
  }
  if (error instanceof FeedFetchError) {
    return { kind: 'fetch', transient: false };
  }

  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) {
    return { kind: 'network', transient: TRANSIENT_NETWORK_ERROR_CODES.has(code), errorCode: code };
  }

  return { kind: 'parse', transient: false };
}

function failureFacts({ kind, httpStatus, errorCode }: FeedFailure) {
  return { failureKind: kind, httpStatus, errorCode };
}

function logAttemptFailure(
  feedLogger: RssLogger,
  failure: FeedFailure,
  attempt: number,
  maxAttempts: number,
  willRetry: boolean
): void {
  feedLogger.warn('Feed fetch attempt failed', {
    event: 'rss_feed_retry_attempt_failed',
    attempt,
    maxAttempts,
    willRetry,
    ...failureFacts(failure),
  });
}

function decodeHtmlEntities(text: string): string {
  const entities: Record<string, string> = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
    '&#8216;': '\u2018',
    '&#8217;': '\u2019',
    '&#8220;': '\u201C',
    '&#8221;': '\u201D',
    '&#8211;': '\u2013',
    '&#8212;': '\u2014',
  };

  return text.replace(/&[#\w]+;/g, (entity) => entities[entity] || entity);
}

function textValue(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim();
  }

  const text = (value as { _?: unknown } | null)?._;
  return typeof text === 'string' ? text.trim() : '';
}

function entryIdFor(feedUrl: string, item: Parser.Item & Record<string, unknown>, fallback: [string, Date, string]): string {
  const sourceId = textValue(item.guid) || textValue(item.id) || textValue(item['rdf:about']);
  const [link, pubDate, title] = fallback;
  const identity = sourceId ? ['id', sourceId] : ['fallback', link, pubDate.toISOString(), title];
  return createHash('sha256').update(JSON.stringify([feedUrl, ...identity])).digest('hex').slice(0, 32);
}

const parser = new Parser();

export async function parseFeed(
  feedUrl: string,
  requestLogger: RssLogger = logger,
  options: ParseFeedOptions = {}
): Promise<FeedItem[]> {
  const brandedFeedUrl = toFeedUrl(feedUrl);
  if (!brandedFeedUrl) {
    throw new FeedSecurityError('Invalid feed URL. Only HTTP and HTTPS URLs are allowed.');
  }
  const feedXml = await fetchFeedXml(brandedFeedUrl, {
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
  const feed = await parser.parseString(feedXml);
  const sourceName = feed.title || new URL(feedUrl).hostname;

  const items: FeedItem[] = [];
  let invalidDateCount = 0;

  for (const item of feed.items || []) {
    const itemDate = item.isoDate || item.pubDate;
    if (!itemDate) continue;

    const pubDate = item.isoDate ? parseISO(item.isoDate) : new Date(itemDate);
    if (!isValid(pubDate)) {
      invalidDateCount += 1;
      continue;
    }

    const title = decodeHtmlEntities(item.title || 'Untitled');
    const link = normalizeSafeArticleLink(item.link || '');
    items.push({
      entryId: entryIdFor(feedUrl, item, [link, pubDate, title]),
      title,
      link,
      pubDate,
      description: item.contentSnippet,
      contentHtml: item.content || item['content:encoded'],
      source: sourceName,
    });
  }

  if (invalidDateCount > 0) {
    requestLogger.warn('Skipped feed items with invalid dates', {
      event: 'rss_item_invalid_date',
      feedId: getRedactedFeedId(feedUrl),
      skippedItemCount: invalidDateCount,
    });
  }

  return items;
}

export async function parseFeedWithRetry(
  feedUrl: string,
  maxRetries: number = FEED_RETRY_COUNT,
  retryDelay: number = FEED_RETRY_DELAY_MS,
  requestLogger: RssLogger = logger,
  options: ParseFeedOptions = {}
): Promise<FeedItem[]> {
  const feedLogger = requestLogger.child({ feedId: getRedactedFeedId(feedUrl) });
  const maxAttempts = maxRetries + 1;

  for (let attempt = 1; ; attempt += 1) {
    throwIfAborted(options.signal);

    try {
      const items = await parseFeed(feedUrl, feedLogger, options);
      if (attempt > 1) {
        feedLogger.info('Feed recovered after retry', {
          event: 'rss_feed_recovered_after_retry',
          attemptsUsed: attempt,
          maxAttempts,
          itemCount: items.length,
        });
      }

      return items;
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }

      const failure = describeFeedFailure(error);
      const willRetry = failure.transient && attempt < maxAttempts;
      logAttemptFailure(feedLogger, failure, attempt, maxAttempts, willRetry);

      if (!willRetry) {
        feedLogger.error('Feed fetch failed', undefined, {
          event: 'rss_feed_retry_exhausted',
          attemptsUsed: attempt,
          maxAttempts,
          ...failureFacts(failure),
        });
        throw error;
      }

      await abortableDelay(retryDelay * attempt, options.signal);
    }
  }
}

interface FeedJob {
  url: string;
  logger: RssLogger;
  attempts: number;
  startedAt: number;
  deadline: number;
  readyAt: number;
  lastFailure: FeedFailure | null;
}

type AttemptSettlement =
  | { job: FeedJob; items: FeedItem[] }
  | { job: FeedJob; error: unknown };

export async function* parseFeedsProgressively(
  feedUrls: string[],
  options: ParseFeedsOptions = {}
): AsyncGenerator<ProgressiveFeedParseResult> {
  const {
    overallTimeoutMs = FEED_OVERALL_TIMEOUT_MS,
    attemptTimeoutMs = FEED_TIMEOUT_MS,
    retryCount = FEED_RETRY_COUNT,
    retryDelayMs = FEED_RETRY_DELAY_MS,
    concurrency = 4,
    signal,
    requestId,
  } = options;
  const parseStartedAt = Date.now();
  const parseLogger = logger.child(requestId ? { requestId, subsystem: 'rss' } : { subsystem: 'rss' });
  const slots = Math.max(1, concurrency);
  const maxAttempts = retryCount + 1;
  const attemptsController = new AbortController();
  const attemptSignal = signal
    ? AbortSignal.any([signal, attemptsController.signal])
    : attemptsController.signal;

  const fresh: FeedJob[] = feedUrls.map((url) => ({
    url,
    logger: parseLogger.child({ feedId: getRedactedFeedId(url) }),
    attempts: 0,
    startedAt: 0,
    deadline: 0,
    readyAt: 0,
    lastFailure: null,
  }));
  const waiting: FeedJob[] = [];
  const running = new Map<FeedJob, Promise<AttemptSettlement>>();
  const finished: ProgressiveFeedParseResult[] = [];
  let completedFeedCount = 0;

  parseLogger.info('Progressive RSS parsing started', {
    event: 'rss_progressive_parse_start',
    feedCount: feedUrls.length,
    overallTimeoutMs,
    concurrency: slots,
  });

  const finish = (job: FeedJob, status: ProgressiveFeedParseResult['status'], items: FeedItem[] = []) => {
    const durationMs = Date.now() - job.startedAt;
    const facts = { durationMs, attemptsUsed: job.attempts };

    if (status === 'success') {
      if (job.attempts > 1) {
        job.logger.info('Feed recovered after retry', {
          event: 'rss_feed_recovered_after_retry',
          maxAttempts,
          itemCount: items.length,
          ...facts,
        });
      }
      job.logger.info('RSS feed parsed', { event: 'rss_feed_parse_complete', itemCount: items.length, ...facts });
    } else if (status === 'timeout') {
      job.logger.warn('Feed timed out, skipping source', { event: 'rss_feed_timeout', overallTimeoutMs, ...facts });
    } else {
      job.logger.error('Feed parsing failed', undefined, {
        event: 'rss_feed_parse_failed',
        ...facts,
        ...(job.lastFailure ? failureFacts(job.lastFailure) : {}),
      });
    }

    finished.push({ feedUrl: job.url, items, durationMs, status });
  };

  const finishFailed = (job: FeedJob) => finish(job, job.lastFailure?.kind === 'timeout' ? 'timeout' : 'error');

  const startAttempt = (job: FeedJob, now: number) => {
    if (job.attempts === 0) {
      job.startedAt = now;
      job.deadline = now + overallTimeoutMs;
    }
    job.attempts += 1;

    const timeoutMs = Math.max(1, Math.min(attemptTimeoutMs, job.deadline - now));
    running.set(
      job,
      parseFeed(job.url, job.logger, { signal: attemptSignal, timeoutMs }).then(
        (items) => ({ job, items }),
        (error: unknown) => ({ job, error })
      )
    );
  };

  const settleFailure = (job: FeedJob, error: unknown, now: number) => {
    const failure = describeFeedFailure(error);
    const retryAt = now + retryDelayMs * job.attempts;
    const willRetry = failure.transient && job.attempts < maxAttempts && retryAt < job.deadline;
    job.lastFailure = failure;
    logAttemptFailure(job.logger, failure, job.attempts, maxAttempts, willRetry);

    if (willRetry) {
      job.readyAt = retryAt;
      waiting.push(job);
    } else {
      finishFailed(job);
    }
  };

  const takeReadyRetry = (now: number): FeedJob | undefined => {
    const index = waiting.findIndex((job) => job.readyAt <= now);
    return index === -1 ? undefined : waiting.splice(index, 1)[0];
  };

  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<'abort'>((resolve) => {
    onAbort = () => resolve('abort');
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  try {
    while (!signal?.aborted) {
      const now = Date.now();

      for (const job of waiting.filter((candidate) => candidate.deadline <= now)) {
        waiting.splice(waiting.indexOf(job), 1);
        finishFailed(job);
      }

      while (running.size < slots) {
        const job = fresh.shift() ?? takeReadyRetry(now);
        if (!job) break;
        startAttempt(job, now);
      }

      while (finished.length > 0) {
        completedFeedCount += 1;
        yield finished.shift()!;
      }

      if (running.size === 0 && waiting.length === 0 && fresh.length === 0) {
        parseLogger.info('Progressive RSS parsing completed', {
          event: 'rss_progressive_parse_complete',
          durationMs: Date.now() - parseStartedAt,
          feedCount: feedUrls.length,
        });
        return;
      }

      const slotFree = running.size < slots;
      const wakeAt = Math.min(...waiting.map((job) => (slotFree ? Math.min(job.readyAt, job.deadline) : job.deadline)));
      const tick = Number.isFinite(wakeAt)
        ? new Promise<'tick'>((resolve) => {
            wakeTimer = setTimeout(() => resolve('tick'), Math.max(0, wakeAt - Date.now()));
          })
        : null;

      const wake = await Promise.race([aborted, ...running.values(), ...(tick ? [tick] : [])]);
      clearTimeout(wakeTimer);

      if (wake === 'abort' || wake === 'tick') {
        continue;
      }

      if ('items' in wake) {
        running.delete(wake.job);
        finish(wake.job, 'success', wake.items);
      } else if (!signal?.aborted) {
        running.delete(wake.job);
        settleFailure(wake.job, wake.error, Date.now());
      }
    }

    const reachedDeadline = isDeadlineReason(signal?.reason);
    const attemptedFeedCount = running.size + waiting.length;
    if (reachedDeadline) {
      for (const job of running.keys()) {
        finish(job, 'timeout');
      }
      waiting.forEach(finishFailed);
    }

    parseLogger.info('Progressive RSS parsing stopped due to abort signal', {
      event: 'rss_progressive_parse_aborted',
      reason: reachedDeadline ? 'deadline' : 'cancelled',
      completedFeedCount: completedFeedCount + (reachedDeadline ? finished.length : 0),
      attemptedFeedCount,
      uncheckedFeedCount: fresh.length,
      totalFeedCount: feedUrls.length,
    });

    if (reachedDeadline) {
      yield* finished.splice(0);
    }
  } finally {
    clearTimeout(wakeTimer);
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
    }
    attemptsController.abort();
  }
}

function abortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }

    const onAbort = () => {
      clearTimeout(timeoutId);
      reject(abortReason(signal!));
    };
    const timeoutId = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function filterTodayItems(
  items: FeedItem[],
  timeZone: string = 'UTC',
  referenceDate: Date = new Date()
): FeedItem[] {
  const todayKey = getDayKeyForTimeZone(referenceDate, timeZone);
  return items.filter((item) => getDayKeyForTimeZone(item.pubDate, timeZone) === todayKey);
}

export function sortByDate(items: FeedItem[]): FeedItem[] {
  return [...items].sort((a, b) => b.pubDate.getTime() - a.pubDate.getTime());
}
