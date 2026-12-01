import test from 'node:test';
import assert from 'node:assert/strict';
import {parseInterviewDate,sheetDate} from './interviewDate.js';

test('legacy ISO and day-first sheet cells use the same calendar date', () => {
  for (const value of ['2026-12-01','01/12/2026','1/12/26',new Date('2026-12-01')]) {
    assert.equal(sheetDate(value),'01/12/2026');
    assert.equal(parseInterviewDate(value).toISOString(),'2026-12-01T00:00:00.000Z');
  }
  assert.equal(sheetDate('23/04/2026'),'23/04/2026');
  assert.equal(parseInterviewDate('31/04/2026'),null);
});
