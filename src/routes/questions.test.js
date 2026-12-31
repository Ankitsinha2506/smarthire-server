import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import router from './questions.js';
import Interview from '../models/Interview.js';
import Assignment from '../models/GoogleSheetAssignment.js';
import SheetInterview from '../models/QuestionSheetInterview.js';

const handler=(path,method)=>router.stack.find(layer=>layer.route?.path===path && layer.route.methods[method]).route.stack.at(-1).handle;
const denied=()=>({status(code){this.code=code;return this},json(value){this.value=value}});
const id='000000000000000000000001';

test('question access requires an explicit admin grant for staff and candidates',()=>{
  const guard=router.stack[1].handle;
  for(const role of ['staff','user']){
    const res=denied();guard({user:{role,permissions:{}}},res,()=>assert.fail());
    assert.equal(res.code,403);
  }
});

test('candidate search restricts both database and sheet records to account email',async t=>{
  t.mock.method(Interview,'aggregate',async pipeline=>{
    assert.deepEqual(pipeline[0].$match.$and[0],{candidateEmail:'person@example.test',deleted:{$ne:true}});
    const sheet=pipeline.find(stage=>stage.$unionWith).$unionWith.pipeline;
    assert.equal(sheet[0].$match.$and[0].candidateEmail,'person@example.test');
    assert.equal(pipeline[0].$match.$and[1].companyName.test('AcmeX'),false);
    assert.equal(pipeline[0].$match.$and[1].companyName.test('Acme.'),true);
    return [{items:[],total:[],candidates:[]}];
  });
  await handler('/','get')({user:{role:'user',email:'person@example.test'},query:{field:'companyName',search:'Acme.'}}, {json:r=>assert.equal(r.total,0)},assert.fail);
});

test('candidate cannot submit questions or upload Excel',()=>{
  for(const path of ['/:key','/import']){
    const guard=router.stack.find(layer=>layer.route?.path===path).route.stack[0].handle;
    const res=denied();guard({user:{role:'user'}},res,()=>assert.fail());assert.equal(res.code,403);
  }
});

test('uploading Excel applies assignment scope to each row and supports safe repeated questions',async t=>{
  t.mock.method(Assignment,'find',()=>({select:()=>({lean:async()=>[{spreadsheetId:'book',sheetRow:8}]})}));
  t.mock.method(Interview,'updateOne',async(filter,update)=>{
    assert.deepEqual(filter.$and[0],{assignedStaff:'staff-id',deleted:{$ne:true}});
    assert.deepEqual(update.$addToSet.questions.$each,['Question one?']);
    return {matchedCount:1};
  });
  t.mock.method(SheetInterview,'updateOne',async(filter)=>{
    assert.deepEqual(filter.$and[0].$or,[{spreadsheetId:'book',sheetRow:8}]);
    return {matchedCount:0};
  });
  const book=new ExcelJS.Workbook(),sheet=book.addWorksheet('Questions');
  sheet.addRows([['Interview ID','Question'],['database-'+id,'Question one?\nQuestion one?'],['sheet-'+id,'Another question?']]);
  await handler('/import','post')({user:{role:'staff',_id:'staff-id'},file:{buffer:await book.xlsx.writeBuffer()}},{
    json(result){assert.equal(result.saved,1);assert.equal(result.errors[0].row,3)}
  },assert.fail);
});

test('staff export permission is enforced before querying interview records',async()=>{
  let status;
  await handler('/download','get')({user:{role:'staff',permissions:{exportInterviews:false}}},{},error=>{status=error.status});
  assert.equal(status,403);
});
