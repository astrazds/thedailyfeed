import assert from 'node:assert/strict';
import test from 'node:test';
import { getDayKeyForTimeZone, normalizeTimeZone } from '../lib/date-utils';

test('timezone spellings select the same edition across local midnight', () => {
  const instant = new Date('2026-12-03T14:00:00Z');
  assert.equal(normalizeTimeZone('australia/melbourne'), 'Australia/Melbourne');
  assert.equal(getDayKeyForTimeZone(instant, 'australia/melbourne'), '2026-12-04');
  assert.equal(getDayKeyForTimeZone(instant, 'invalid-zone'), '2026-12-03');
  assert.equal(normalizeTimeZone('invalid-zone'), 'UTC');
});
