import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {deleteCandidate} from './deleteCandidate.js';
import User from '../models/User.js';
import Interview from '../models/Interview.js';
import AuditLog from '../models/AuditLog.js';

const id='507f1f77bcf86cd799439011',adminId='507f1f77bcf86cd799439012';
test('candidate deletion only targets user accounts and preserves interviews in the same transaction',async t=>{
  const session={};
  t.mock.method(mongoose.connection,'transaction',callback=>callback(session));
  t.mock.method(User,'findOneAndDelete',async(filter,options)=>{
    assert.deepEqual(filter,{_id:id,role:'user'});assert.equal(options.session,session);return {_id:id};
  });
  const transfer=t.mock.method(Interview,'updateMany',async()=>({}));
  const audit=t.mock.method(AuditLog,'create',async()=>[]);
  await deleteCandidate({id,adminId});
  assert.deepEqual(transfer.mock.calls[0].arguments,[{owner:id},{$set:{owner:adminId}},{session}]);
  assert.equal(audit.mock.calls[0].arguments[1].session,session);
});
test('invalid and missing candidate accounts cannot be deleted',async t=>{
  await assert.rejects(deleteCandidate({id:'invalid',adminId}),e=>e.status===400);
  t.mock.method(mongoose.connection,'transaction',callback=>callback({}));
  t.mock.method(User,'findOneAndDelete',async()=>null);
  await assert.rejects(deleteCandidate({id,adminId}),e=>e.status===404);
});
