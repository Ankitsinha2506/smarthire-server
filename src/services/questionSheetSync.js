import {createHash} from 'node:crypto';
import Interview from '../models/Interview.js';
import SheetInterview from '../models/QuestionSheetInterview.js';
import {getNormalizedSheetItems} from '../routes/googleSheet.js';

async function sync() {
  if(process.env.GOOGLE_SHEETS_ENABLED === 'false') return;
  const {items,spreadsheetId,tab,mirroredQuestions} = await getNormalizedSheetItems({role:'admin'}, {}, true);
  for(const [id,lines] of mirroredQuestions) {
    const questions=[...lines];
    await Interview.updateOne({_id:id,sheetQuestions:{$ne:questions}},{$set:{sheetQuestions:questions}});
  }
  await Interview.updateMany({sheetQuestions:{$exists:true},_id:{$nin:[...mirroredQuestions.keys()]}},{$unset:{sheetQuestions:1}});
  const stored=await SheetInterview.find({spreadsheetId,tab}).select('identity fingerprint visible').lean();
  const existing=new Map(stored.map(record=>[record.identity,record]));
  const identities = [], occurrences = new Map(), operations = [];
  for (const item of items.sort((a,b)=>a.sheetRow-b.sheetRow)) {
    const candidateEmail = item.candidateEmail.trim().toLowerCase();
    const base = JSON.stringify([spreadsheetId,tab,item.timestamp || item.sheetRow,candidateEmail || item.candidateName]);
    const sequence = occurrences.get(base) || 0;
    occurrences.set(base,sequence+1);
    const identity = createHash('sha256').update(base + ':' + sequence).digest('hex');
    identities.push(identity);
    const {candidateName,companyName,interviewDate,interviewTime,technology,rounds,sheetRow} = item;
    const fields={
      spreadsheetId,tab,sheetRow,candidateName,candidateEmail,companyName,interviewDate,interviewTime,technology,rounds,
      visible:true,sheetQuestions:item.sheetQuestions.split(/\r?\n/).map(line=>line.trim()).filter(Boolean)
    };
    const fingerprint=createHash('sha256').update(JSON.stringify(fields)).digest('hex');
    const old=existing.get(identity);
    if(!old?.visible || old.fingerprint!==fingerprint) operations.push({updateOne:{filter:{identity},upsert:true,update:{$set:{...fields,fingerprint}}}});
  }
  for(let offset=0;offset<operations.length;offset+=500) await SheetInterview.bulkWrite(operations.slice(offset,offset+500));
  await SheetInterview.updateMany({visible:true,identity:{$nin:identities}},{$set:{visible:false}});
}

export function startQuestionSheetSync() {
  if(process.env.GOOGLE_SHEETS_ENABLED === 'false') return;
  async function run() {
    try {await sync()} catch(error) {console.error('Question sheet sync failed:', error.message)}
    finally {setTimeout(run,60000).unref()}
  }
  void run();
}
