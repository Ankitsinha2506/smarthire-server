import mongoose from 'mongoose';
import User from '../models/User.js';
import Interview from '../models/Interview.js';
import AuditLog from '../models/AuditLog.js';

export async function deleteCandidate({id,adminId,ip}) {
  if (!mongoose.isObjectIdOrHexString(id)) throw Object.assign(new Error('Invalid candidate ID.'),{status:400});
  return mongoose.connection.transaction(async session => {
    const candidate = await User.findOneAndDelete({_id:id,role:'user'},{session});
    if (!candidate) throw Object.assign(new Error('Candidate account not found.'),{status:404});
    await Interview.updateMany({owner:candidate._id},{$set:{owner:adminId}},{session});
    await AuditLog.create([{user:adminId,action:'DELETE',resource:'candidate',details:{candidateId:candidate._id},ip}],{session});
    return {message:'Candidate account permanently deleted.'};
  });
}
