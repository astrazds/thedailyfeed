import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getRedactedFeedId } from '../lib/feed-cache';
import { FeedTimeoutError } from '../lib/feed-fetcher';
import { parseFeedWithRetry, parseFeedsProgressively, type ProgressiveFeedParseResult } from '../lib/rss';
import { createTestServer, waitFor } from './helpers/http-test-server.mts';

function rssFeed(title: string, items: Array<{ title: string; pubDate: string }> = []): string {
  return `<?xml version="1.0"?>
    <rss version="2.0">
      <channel>
        <title>${title}</title>
        ${items.map((item) => `<item><title>${item.title}</title><pubDate>${item.pubDate}</pubDate></item>`).join('')}
      </channel>
    </rss>`;
}

function serveFeed(response: ServerResponse, title = 'Synthetic Feed'): void {
  response.writeHead(200, { 'Content-Type': 'application/rss+xml' });
  response.end(rssFeed(title));
}

function stall(request: IncomingMessage, closedPaths: string[]): void {
  request.socket.on('close', () => closedPaths.push(request.url ?? ''));
}

function deadlineSignal(timeoutMs: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(new FeedTimeoutError(timeoutMs)), timeoutMs);
  return controller.signal;
}

async function collect(
  results: AsyncGenerator<ProgressiveFeedParseResult>
): Promise<Array<ProgressiveFeedParseResult & { path: string; atMs: number }>> {
  const startedAt = Date.now();
  const collected = [];
  for await (const result of results) {
    collected.push({ ...result, path: new URL(result.feedUrl).pathname, atMs: Date.now() - startedAt });
  }
  return collected;
}

test('a fast feed queued behind four stalled feeds loads once their attempts time out', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const server = await createTestServer((request, response) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        inFlight -= 1;
      }
    };
    response.once('finish', release);
    request.socket.once('close', release);
    if (request.url === '/fast.xml') {
      serveFeed(response, 'Fast Feed');
    }
  });
  const urls = [0, 1, 2, 3].map((index) => `${server.url}/stalled-${index}.xml`).concat(`${server.url}/fast.xml`);

  try {
    const results = await collect(parseFeedsProgressively(urls, {
      concurrency: 4,
      attemptTimeoutMs: 50,
      overallTimeoutMs: 1_000,
      retryDelayMs: 2_000,
      signal: deadlineSignal(1_000),
    }));

    const fast = results.find((result) => result.path === '/fast.xml');
    assert.equal(fast?.status, 'success');
    assert.ok(fast.atMs < 500, `fast feed finished after ${fast.atMs}ms`);
    assert.deepEqual(
      results.filter((result) => result.path.startsWith('/stalled-')).map((result) => result.status),
      ['timeout', 'timeout', 'timeout', 'timeout']
    );
    assert.ok(maxInFlight <= 4, `saw ${maxInFlight} concurrent outbound requests`);
  } finally {
    await server.close();
  }
});

test('a retry waits behind feeds that have not started yet', async () => {
  const requestOrder: string[] = [];
  const server = await createTestServer((request, response) => {
    requestOrder.push(request.url ?? '');
    if (request.url === '/flaky.xml' && requestOrder.length === 1) {
      response.writeHead(503);
      response.end();
      return;
    }
    serveFeed(response);
  });

  try {
    const results = await collect(parseFeedsProgressively(
      [`${server.url}/flaky.xml`, `${server.url}/fresh.xml`],
      { concurrency: 1, retryDelayMs: 0 }
    ));

    assert.deepEqual(requestOrder, ['/flaky.xml', '/fresh.xml', '/flaky.xml']);
    assert.deepEqual(results.map((result) => [result.path, result.status]), [
      ['/fresh.xml', 'success'],
      ['/flaky.xml', 'success'],
    ]);
  } finally {
    await server.close();
  }
});

test('the aggregate deadline reports attempted feeds and leaves unstarted feeds unchecked', async () => {
  const closedPaths: string[] = [];
  const server = await createTestServer((request, response) => {
    if (request.url === '/unavailable.xml') {
      response.writeHead(503);
      response.end();
      return;
    }
    stall(request, closedPaths);
  });
  const urls = ['/unavailable.xml', '/stalled-0.xml', '/stalled-1.xml', '/unstarted.xml'].map((path) => `${server.url}${path}`);

  try {
    const results = await collect(parseFeedsProgressively(urls, {
      concurrency: 2,
      attemptTimeoutMs: 10_000,
      overallTimeoutMs: 10_000,
      retryDelayMs: 5_000,
      signal: deadlineSignal(100),
    }));

    assert.deepEqual(
      results.map((result) => [result.path, result.status]).sort(),
      [
        ['/stalled-0.xml', 'timeout'],
        ['/stalled-1.xml', 'timeout'],
        ['/unavailable.xml', 'error'],
      ]
    );
    assert.ok(results.every((result) => result.atMs < 1_000));
    await waitFor(() => closedPaths.length === 2, 1_000);
  } finally {
    await server.close();
  }
});

test('caller cancellation stops promptly without reporting unfinished feeds', async () => {
  const closedPaths: string[] = [];
  const server = await createTestServer((request) => stall(request, closedPaths));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  const startedAt = Date.now();

  try {
    const results = await collect(parseFeedsProgressively(
      [0, 1, 2].map((index) => `${server.url}/stalled-${index}.xml`),
      { concurrency: 2, attemptTimeoutMs: 10_000, overallTimeoutMs: 10_000, signal: controller.signal }
    ));

    assert.deepEqual(results, []);
    assert.ok(Date.now() - startedAt < 500);
    await waitFor(() => closedPaths.length === 2, 1_000);
  } finally {
    await server.close();
  }
});

test('transient faults are retried and permanent faults are not', async () => {
  const requestCounts = new Map<string, number>();
  const server = await createTestServer((request, response) => {
    const count = (requestCounts.get(request.url ?? '') ?? 0) + 1;
    requestCounts.set(request.url ?? '', count);
    if (request.url === '/missing.xml') {
      response.writeHead(404);
      response.end();
    } else if (request.url === '/flaky.xml' && count === 1) {
      response.writeHead(503);
      response.end();
    } else if (request.url === '/malformed.xml') {
      response.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      response.end('<rss><channel><title>Broken</channel>');
    } else {
      serveFeed(response);
    }
  });

  try {
    const results = await collect(parseFeedsProgressively(
      ['/flaky.xml', '/missing.xml', '/malformed.xml'].map((path) => `${server.url}${path}`),
      { concurrency: 3, retryCount: 3, retryDelayMs: 5 }
    ));

    assert.deepEqual(Object.fromEntries(results.map((result) => [result.path, result.status])), {
      '/flaky.xml': 'success',
      '/missing.xml': 'error',
      '/malformed.xml': 'error',
    });
    assert.deepEqual(Object.fromEntries(requestCounts), {
      '/flaky.xml': 2,
      '/missing.xml': 1,
      '/malformed.xml': 1,
    });
  } finally {
    await server.close();
  }
});

test('a retry never starts after the per-feed budget', async () => {
  let requestCount = 0;
  const server = await createTestServer((_request, response) => {
    requestCount += 1;
    response.writeHead(503);
    response.end();
  });

  try {
    const results = await collect(parseFeedsProgressively([`${server.url}/unavailable.xml`], {
      overallTimeoutMs: 100,
      retryDelayMs: 200,
    }));

    assert.deepEqual(results.map((result) => result.status), ['error']);
    assert.ok(results[0].atMs < 100);
    assert.equal(requestCount, 1);
  } finally {
    await server.close();
  }
});

test('feed validation retries do not repeat a permanent HTTP failure', async () => {
  let requestCount = 0;
  const server = await createTestServer((_request, response) => {
    requestCount += 1;
    response.writeHead(404);
    response.end();
  });

  try {
    await assert.rejects(() => parseFeedWithRetry(`${server.url}/missing.xml`, 1, 0));
    assert.equal(requestCount, 1);
  } finally {
    await server.close();
  }
});

test('RSS logs identify feeds by redacted ID without path secrets, article text, or error text', async () => {
  const server = await createTestServer((request, response) => {
    if (request.url?.startsWith('/private/')) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/rss+xml' });
    response.end(rssFeed('Synthetic Feed', [{ title: 'Private article title', pubDate: 'not a date' }]));
  });
  const privateUrl = `${server.url}/private/path-secret-token/feed.xml`;
  const publicUrl = `${server.url}/public.xml`;
  const lines: string[] = [];
  const originals = { debug: console.debug, info: console.info, warn: console.warn, error: console.error };
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    console[level] = (...args: unknown[]) => {
      lines.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    };
  }

  try {
    await collect(parseFeedsProgressively([privateUrl, publicUrl], { requestId: 'request-logs-1' }));
  } finally {
    Object.assign(console, originals);
    await server.close();
  }

  const logs = lines.join('\n');
  assert.equal(logs.includes('path-secret-token'), false);
  assert.equal(logs.includes('Private article title'), false);
  assert.equal(logs.includes('not a date'), false);
  assert.equal(logs.includes('Feed request failed with HTTP'), false);
  assert.ok(logs.includes(getRedactedFeedId(privateUrl)));
  assert.ok(logs.includes(getRedactedFeedId(publicUrl)));
  assert.match(logs, /rss_feed_parse_failed.*"httpStatus":404/);
  assert.match(logs, /rss_item_invalid_date.*"skippedItemCount":1/);
});
