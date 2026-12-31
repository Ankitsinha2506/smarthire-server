import test from 'node:test';
import assert from 'node:assert/strict';
import {
  securityHeaders,
  sanitizeNoSql,
  createRateLimiter,
  escapeSearchRegex,
} from './security.js';

test('escapeSearchRegex escapes metacharacters and caps length', () => {
  assert.equal(escapeSearchRegex('(a+)+$'), '\\(a\\+\\)\\+\\$');
  assert.equal(escapeSearchRegex('x'.repeat(200), 120).length, 120);
  assert.equal(escapeSearchRegex('  React  '), 'React');
});

test('sanitizeNoSql strips $, dotted, and prototype keys recursively', () => {
  const req = {
    body: { email: 'user@example.com', $gt: '', nested: { 'a.b': 1, ok: 2 } },
    query: { $where: '1==1', search: 'java' },
    params: { id: 'abc' },
  };
  sanitizeNoSql(req, {}, () => {});
  assert.deepEqual(req.body, { email: 'user@example.com', nested: { ok: 2 } });
  assert.deepEqual(req.query, { search: 'java' });
  assert.deepEqual(req.params, { id: 'abc' });
});

test('securityHeaders sets baseline hardening headers', () => {
  const headers = {};
  const res = { setHeader: (k, v) => { headers[k] = v; } };
  securityHeaders({ secure: true, headers: {} }, res, () => {});
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['X-Frame-Options'], 'DENY');
  assert.ok(headers['Strict-Transport-Security']);
});

test('createRateLimiter allows within cap and blocks excess with 429', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, message: 'limited' });
  const req = { ip: '127.0.0.1' };
  const results = [];
  const res = {
    setHeader() {},
    status(code) {
      results.push(code);
      return { json() {} };
    },
  };
  limiter(req, res, () => results.push(200));
  limiter(req, res, () => results.push(200));
  limiter(req, res, () => results.push(200));
  assert.deepEqual(results, [200, 200, 429]);
});
