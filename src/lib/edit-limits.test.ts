import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  evaluateEditLimits,
  nextUtcDayStart,
  nextUtcMonthStart,
  parseEditLimits,
  utcDayStart,
  utcMonthStart,
} from './edit-limits';

const now = new Date('2026-12-31T23:30:00.000Z');

test('no limits claim means unlimited', () => {
  assert.deepEqual(evaluateEditLimits({ limits: undefined, used: { day: 999, month: 9999 }, now }), { ok: true });
  assert.deepEqual(evaluateEditLimits({ limits: null, used: { day: 999, month: 9999 }, now }), { ok: true });
});

test('the day cap trips first and reports the next UTC midnight', () => {
  const verdict = evaluateEditLimits({
    limits: { editsPerDay: 15, editsPerMonth: 60 },
    used: { day: 15, month: 60 },
    now,
  });
  assert.deepEqual(verdict, {
    ok: false,
    scope: 'day',
    used: 15,
    limit: 15,
    resetsAt: '2027-01-01T00:00:00.000Z',
  });
  assert.deepEqual(
    evaluateEditLimits({ limits: { editsPerDay: 15, editsPerMonth: 60 }, used: { day: 14, month: 59 }, now }),
    { ok: true }
  );
});

test('the month cap trips with the next UTC month start (Dec → Jan rollover)', () => {
  const verdict = evaluateEditLimits({
    limits: { editsPerDay: 15, editsPerMonth: 60 },
    used: { day: 3, month: 60 },
    now,
  });
  assert.deepEqual(verdict, {
    ok: false,
    scope: 'month',
    used: 60,
    limit: 60,
    resetsAt: '2027-01-01T00:00:00.000Z',
  });
  const march = new Date('2026-03-15T12:00:00.000Z');
  assert.equal(utcMonthStart(march).toISOString(), '2026-03-01T00:00:00.000Z');
  assert.equal(nextUtcMonthStart(march).toISOString(), '2026-04-01T00:00:00.000Z');
  assert.equal(utcDayStart(march).toISOString(), '2026-03-15T00:00:00.000Z');
  assert.equal(nextUtcDayStart(march).toISOString(), '2026-03-16T00:00:00.000Z');
});

test('null in one scope only enforces the other', () => {
  assert.deepEqual(
    evaluateEditLimits({ limits: { editsPerDay: null, editsPerMonth: 60 }, used: { day: 500, month: 59 }, now }),
    { ok: true }
  );
  assert.equal(
    evaluateEditLimits({ limits: { editsPerDay: 15, editsPerMonth: null }, used: { day: 15, month: 5000 }, now }).ok,
    false
  );
});

test('parseEditLimits accepts exactly the hub shape and nothing else', () => {
  assert.deepEqual(parseEditLimits({ editsPerDay: 15, editsPerMonth: 60 }), { editsPerDay: 15, editsPerMonth: 60 });
  assert.deepEqual(parseEditLimits({ editsPerMonth: null, editsPerDay: 0 }), { editsPerDay: 0, editsPerMonth: null });
  for (const bad of [null, undefined, [], 'x', { editsPerDay: 1 }, { editsPerDay: '1', editsPerMonth: 2 }, { editsPerDay: 1, editsPerMonth: 2, x: 3 }]) {
    assert.equal(parseEditLimits(bad), null);
  }
});
