import test from 'node:test';
import assert from 'node:assert/strict';

const IST_DAY_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

test('IST day key stays on Jan 1 during 12:00 AM - 5:30 AM IST (Dec 31 UTC)', () => {
  // 2026-12-31T20:19:00Z is 2027-01-01 01:49:00 IST
  const utcDate = new Date('2026-12-31T20:19:00.000Z');
  assert.equal(IST_DAY_FMT.format(utcDate), '2027-01-01');
  const start = new Date('2027-01-01T00:00:00.000+05:30');
  const end = new Date('2027-01-01T23:59:59.999+05:30');
  assert.equal(utcDate >= start && utcDate <= end, true);
});
