import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFeed } from '../lib/rss';
import { createTestServer } from './helpers/http-test-server.mts';

const PUB_DATE = 'Tue, 02 Jun 2026 09:00:00 GMT';

function rssItem(fields: { title: string; guid?: string; link?: string }): string {
  return `<item>
    <title>${fields.title}</title>
    ${fields.guid ? `<guid isPermaLink="false">${fields.guid}</guid>` : ''}
    ${fields.link ? `<link>${fields.link}</link>` : ''}
    <pubDate>${PUB_DATE}</pubDate>
  </item>`;
}

function rss(items: string[]): string {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Identity Feed</title>${items.join('')}</channel></rss>`;
}

function atom(entryTitle: string): string {
  return `<?xml version="1.0"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <title>Identity Atom</title>
      <entry>
        <id>urn:example:entry-1</id>
        <title>${entryTitle}</title>
        <updated>2026-06-02T09:00:00Z</updated>
      </entry>
    </feed>`;
}

test('Feed items carry a stable feed-scoped opaque entry identity', async () => {
  let revision = 0;
  const server = await createTestServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/xml' });
    if (request.url === '/atom.xml') {
      response.end(atom(`Atom title revision ${revision}`));
      return;
    }
    response.end(rss([
      rssItem({ title: `Guid title revision ${revision}`, guid: 'shared-guid-1', link: 'https://example.com/a' }),
      rssItem({ title: 'Linkless morning note' }),
      rssItem({ title: 'Linkless evening note' }),
    ]));
  });

  try {
    const first = await parseFeed(`${server.url}/a.xml`);
    const otherFeed = await parseFeed(`${server.url}/b.xml`);
    const firstAtom = await parseFeed(`${server.url}/atom.xml`);
    revision += 1;
    const edited = await parseFeed(`${server.url}/a.xml`);
    const editedAtom = await parseFeed(`${server.url}/atom.xml`);

    const ids = first.map((item) => item.entryId);
    assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0));
    assert.equal(new Set(ids).size, 3, 'linkless items at the same time with different titles stay distinct');
    assert.deepEqual(edited.map((item) => item.entryId), ids, 'identity survives a GUID item title edit');
    assert.notEqual(otherFeed[0].entryId, first[0].entryId, 'the same GUID in another feed is a different entry');
    assert.equal(editedAtom[0].entryId, firstAtom[0].entryId, 'Atom identity follows the entry id');
    assert.ok(ids.every((id) => !id?.includes('shared-guid-1') && !id?.includes('127.0.0.1')));
  } finally {
    await server.close();
  }
});
