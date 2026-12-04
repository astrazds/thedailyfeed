import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchFeedXml,
  FeedHttpStatusError,
  FeedResponseTooLargeError,
  FeedTimeoutError,
  type OutboundFeedXmlOptions,
} from '../lib/feed-fetcher';
import { feedUrl, type FeedUrl } from '../lib/url-validator';
import { parseFeed, parseFeedsProgressively } from '../lib/rss';
import { createTestServer, waitFor } from './helpers/http-test-server.mts';

function outbound(value: string): FeedUrl {
  const branded = feedUrl(value);
  assert.ok(branded);
  return branded;
}

function fetchXml(value: string, options?: OutboundFeedXmlOptions) {
  return fetchFeedXml(outbound(value), options);
}

test('fetchFeedXml accepts only a feed URL', () => {
  assert.equal(feedUrl('ftp://example.com/feed.xml'), null);
  assert.equal(feedUrl('https://feeds.example.com/feed.xml'), 'https://feeds.example.com/feed.xml');
});

test('fetchFeedXml enforces max response size', async () => {
  const server = await createTestServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/xml' });
    response.end('<rss>' + 'x'.repeat(128) + '</rss>');
  });

  try {
    await assert.rejects(
      () => fetchXml(`${server.url}/feed.xml`, { maxBytes: 32 }),
      FeedResponseTooLargeError
    );
  } finally {
    await server.close();
  }
});

test('fetchFeedXml aborts the underlying request when its signal aborts', async () => {
  let connectionClosed = false;
  const server = await createTestServer((request) => {
    request.socket.on('close', () => {
      connectionClosed = true;
    });
  });
  const abortController = new AbortController();

  try {
    const pendingFetch = fetchXml(`${server.url}/feed.xml`, {
      signal: abortController.signal,
      timeoutMs: 10_000,
    });

    setTimeout(() => abortController.abort(), 20);

    await assert.rejects(pendingFetch, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'AbortError');
      return true;
    });
    await waitFor(() => connectionClosed, 1_000);
  } finally {
    abortController.abort();
    await server.close();
  }
});

test('fetchFeedXml timeout includes DNS resolution', async () => {
  await assert.rejects(
    () => fetchXml('https://feeds.example.com/feed.xml', {
      resolveHostname: () => new Promise(() => {}),
      timeoutMs: 20,
    }),
    FeedTimeoutError
  );
});

test('fetchFeedXml can be aborted during DNS resolution', async () => {
  const abortController = new AbortController();
  const pendingFetch = fetchXml('https://feeds.example.com/feed.xml', {
    resolveHostname: () => new Promise(() => {}),
    signal: abortController.signal,
    timeoutMs: 10_000,
  });

  abortController.abort();

  await assert.rejects(pendingFetch, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'AbortError');
    return true;
  });
});

test('fetchFeedXml timeout includes redirect validation', async () => {
  const server = await createTestServer((_request, response) => {
    response.writeHead(302, { Location: 'https://redirect.example.com/feed.xml' });
    response.end();
  });
  let resolutionCount = 0;

  try {
    await assert.rejects(
      () => fetchXml(`${server.url}/feed.xml`, {
        resolveHostname: async () => {
          resolutionCount += 1;
          if (resolutionCount > 2) {
            return new Promise(() => {});
          }
          return [{ address: '127.0.0.1', family: 4 }];
        },
        timeoutMs: 30,
      }),
      FeedTimeoutError
    );
  } finally {
    await server.close();
  }
});

test('fetchFeedXml timeout aborts response-body streaming', async () => {
  let connectionClosed = false;
  const server = await createTestServer((request, response) => {
    request.socket.on('close', () => {
      connectionClosed = true;
    });
    response.writeHead(200, { 'Content-Type': 'application/xml' });
    response.write('<rss>');
  });

  try {
    await assert.rejects(
      () => fetchXml(`${server.url}/feed.xml`, { timeoutMs: 30 }),
      FeedTimeoutError
    );
    await waitFor(() => connectionClosed, 1_000);
  } finally {
    await server.close();
  }
});

test('parseFeed strips unsafe article links from RSS items', async () => {
  const server = await createTestServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/xml' });
    response.end(`<?xml version="1.0"?>
      <rss version="2.0">
        <channel>
          <title>Example Feed</title>
          <item>
            <title>Unsafe Item</title>
            <link>javascript:alert(1)</link>
            <pubDate>Mon, 01 Jun 2026 10:00:00 GMT</pubDate>
          </item>
        </channel>
      </rss>`);
  });

  try {
    const items = await parseFeed(`${server.url}/feed.xml`);
    assert.equal(items.length, 1);
    assert.equal(items[0].link, '');
  } finally {
    await server.close();
  }
});

test('parseFeedsProgressively timeout aborts the active feed fetch', async () => {
  let connectionClosed = false;
  const server = await createTestServer((request) => {
    request.socket.on('close', () => {
      connectionClosed = true;
    });
  });

  try {
    const results = [];

    for await (const result of parseFeedsProgressively([`${server.url}/feed.xml`], {
      concurrency: 1,
      overallTimeoutMs: 30,
    })) {
      results.push(result);
    }

    assert.equal(results.length, 1);
    assert.equal(results[0].status, 'timeout');
    await waitFor(() => connectionClosed, 1_000);
  } finally {
    await server.close();
  }
});

for (const status of [302, 503]) {
  test(`fetchFeedXml closes a discarded HTTP ${status} response without draining its body`, async () => {
    let discardedSocketClosed = false;
    const server = await createTestServer((request, response) => {
      if (request.url === '/feed.xml') {
        response.writeHead(200, { 'Content-Type': 'application/rss+xml' });
        response.end('<rss version="2.0"><channel><title>Target</title></channel></rss>');
        return;
      }

      request.socket.on('close', () => {
        discardedSocketClosed = true;
      });
      response.writeHead(status, { Location: '/feed.xml' });
      response.write('x'.repeat(1024));
    });

    try {
      const pendingFetch = fetchXml(`${server.url}/discarded.xml`, { timeoutMs: 1_000 });
      if (status === 302) {
        assert.ok((await pendingFetch).includes('<title>Target</title>'));
      } else {
        await assert.rejects(pendingFetch, FeedHttpStatusError);
      }
      await waitFor(() => discardedSocketClosed, 200);
    } finally {
      await server.close();
    }
  });
}

const DECODING_CASES: Array<{ name: string; contentType: string; body: Buffer }> = [
  {
    name: 'a Content-Type charset',
    contentType: 'application/rss+xml; charset=windows-1252',
    body: Buffer.from('<?xml version="1.0"?><rss version="2.0"><channel><title>Café naïve</title></channel></rss>', 'latin1'),
  },
  {
    name: 'the XML declaration',
    contentType: 'application/xml',
    body: Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><rss version="2.0"><channel><title>Café naïve</title></channel></rss>', 'latin1'),
  },
  {
    name: 'a UTF-16LE byte order mark',
    contentType: 'application/xml',
    body: Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('<?xml version="1.0" encoding="UTF-16"?><rss version="2.0"><channel><title>Café naïve</title></channel></rss>', 'utf16le'),
    ]),
  },
  {
    name: 'a UTF-8 byte order mark over a conflicting header charset',
    contentType: 'text/xml; charset=iso-8859-1',
    body: Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('<?xml version="1.0"?><rss version="2.0"><channel><title>Café naïve</title></channel></rss>', 'utf8'),
    ]),
  },
];

for (const { name, contentType, body } of DECODING_CASES) {
  test(`fetchFeedXml decodes feed bytes using ${name}`, async () => {
    const server = await createTestServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': contentType });
      response.end(body);
    });

    try {
      const xml = await fetchXml(`${server.url}/feed.xml`);
      assert.ok(xml.includes('<title>Café naïve</title>'), xml.slice(0, 120));
    } finally {
      await server.close();
    }
  });
}
