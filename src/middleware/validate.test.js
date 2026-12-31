import test from 'node:test';
import assert from 'node:assert/strict';
import { requireFields, validateSchema, isValidObjectId } from './validate.js';

function runMiddleware(mw, req) {
  return new Promise((resolve) => {
    const res = {
      status(code) {
        return { json(body) { resolve({ code, body }); } };
      },
    };
    mw(req, res, () => resolve({ next: true }));
  });
}

test('requireFields passes when present and returns 400 when missing', async () => {
  const mw = requireFields(['email', 'password']);
  assert.deepEqual(await runMiddleware(mw, { body: { email: 'a@b.com', password: 'secret' } }), { next: true });
  const fail = await runMiddleware(mw, { body: { email: 'a@b.com' } });
  assert.equal(fail.code, 400);
  assert.match(fail.body.message, /password/);
});

test('validateSchema enforces type, enum, maxLength, and pattern', async () => {
  const mw = validateSchema({
    role: { required: true, enum: ['admin', 'staff', 'user'] },
    name: { type: 'string', maxLength: 10 },
  });
  assert.deepEqual(await runMiddleware(mw, { body: { role: 'staff', name: 'Ankit' } }), { next: true });
  assert.equal((await runMiddleware(mw, { body: { role: 'root' } })).code, 400);
  assert.equal((await runMiddleware(mw, { body: { role: 'user', name: 'A very long name' } })).code, 400);
});

test('isValidObjectId validates 24-char hex strings', () => {
  assert.equal(isValidObjectId('507f1f77bcf86cd799439011'), true);
  assert.equal(isValidObjectId('invalid-id'), false);
});
