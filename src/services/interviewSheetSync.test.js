import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInterviewSyncKey,
  isValidFormInterviewDate,
  normalizeSyncTime,
  parseSheetRowNumber,
  planSheetSyncAction,
} from './interviewSheetSync.js';

test('normalizeSyncTime normalizes 12h and 24h formats consistently', () => {
  assert.equal(normalizeSyncTime('2:30 PM'), '14:30');
  assert.equal(normalizeSyncTime('14:30:00'), '14:30');
  assert.equal(normalizeSyncTime('12:00 AM'), '00:00');
  assert.equal(normalizeSyncTime('12:15 pm'), '12:15');
  assert.equal(normalizeSyncTime('09:05'), '09:05');
});

test('buildInterviewSyncKey produces identical keys for app and sheet formats', () => {
  const appKey = buildInterviewSyncKey({
    candidateEmail: '  Alice@Example.COM ',
    interviewDate: new Date(2026, 11, 31),
    interviewTime: '14:30',
    companyName: '  Capgemini ',
  });
  const formKey = buildInterviewSyncKey({
    candidateEmail: 'alice@example.com',
    interviewDate: '31/12/2026',
    interviewTime: '2:30 PM',
    companyName: 'capgemini',
  });
  assert.equal(appKey, formKey);
  assert.equal(appKey, 'alice@example.com|2026-12-31|14:30|capgemini');
});

test('isValidFormInterviewDate rejects typo years like 0025', () => {
  assert.equal(isValidFormInterviewDate(new Date(25, 10, 12)), false);
  assert.equal(isValidFormInterviewDate(new Date(2026, 11, 31)), true);
  assert.equal(isValidFormInterviewDate(new Date('invalid')), false);
});

test('parseSheetRowNumber extracts appended row index', () => {
  assert.equal(parseSheetRowNumber("'Form Responses 1'!A5415:R5415"), 5415);
  assert.equal(parseSheetRowNumber('Sheet1!B2:Z2'), 2);
  assert.equal(parseSheetRowNumber(''), undefined);
});

test('planSheetSyncAction skips existing/deleted, backfills legacy, inserts new', () => {
  const existingBySyncKey = new Set(['k-exists', 'k-soft-deleted']);
  const legacyByKey = new Map([['k-legacy', 'legacy-id-1']]);

  assert.deepEqual(
    planSheetSyncAction({ syncKey: 'k-exists', existingBySyncKey, legacyByKey }),
    { action: 'skip', reason: 'exists' },
  );
  assert.deepEqual(
    planSheetSyncAction({ syncKey: 'k-soft-deleted', existingBySyncKey, legacyByKey }),
    { action: 'skip', reason: 'exists' },
  );
  assert.deepEqual(
    planSheetSyncAction({ syncKey: 'k-legacy', existingBySyncKey, legacyByKey }),
    { action: 'backfill', id: 'legacy-id-1' },
  );
  assert.deepEqual(
    planSheetSyncAction({ syncKey: 'k-new', existingBySyncKey, legacyByKey }),
    { action: 'insert' },
  );
});
