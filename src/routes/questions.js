import express from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import ExcelJS from 'exceljs';
import Interview from '../models/Interview.js';
import SheetInterview from '../models/QuestionSheetInterview.js';
import Assignment from '../models/GoogleSheetAssignment.js';
import {auth,allow} from '../middleware/auth.js';
import {questionLines} from '../services/questionText.js';
import {parseInterviewDate,sheetDate} from '../utils/interviewDate.js';
import {pagination,pageMeta} from '../utils/pagination.js';

const router = express.Router();
const upload = multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024}}).single('file');
const fail = (message,status=400) => Object.assign(new Error(message),{status});
const contains = value => new RegExp(String(value).slice(0,200).replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'i');

router.use(auth,(req,res,next)=>{
  if(req.user.role !== 'admin' && req.user.permissions?.questions !== true) return res.status(403).json({message:'Question access is disabled.'});
  next();
});

async function scopes(user) {
  const sheet = {visible:true};
  if(process.env.GOOGLE_SHEETS_ENABLED === 'false') sheet.visible = {$exists:false};
  const notDeleted = {deleted:{$ne:true}};
  if(user.role==='admin') return {database:notDeleted,sheet};
  if(user.role==='user') return {database:{...notDeleted,candidateEmail:user.email},sheet:{...sheet,candidateEmail:user.email}};
  const assignments = await Assignment.find({assignedStaff:user._id}).select('spreadsheetId sheetRow').lean();
  return {database:{...notDeleted,assignedStaff:user._id},sheet:{...sheet,$or:assignments.length
    ? assignments.map(({spreadsheetId,sheetRow})=>({spreadsheetId,sheetRow})) : [{_id:null}]}};
}

function filters(query) {
  const filter = {};
  for(const field of ['companyName','candidateName','candidateEmail']) if(query[field]) filter[field]=String(query[field]);
  if(query.date || query.from || query.to) {
    const start=parseInterviewDate(query.date || query.from);
    const end=parseInterviewDate(query.date || query.to);
    if(((query.date || query.from) && !start) || ((query.date || query.to) && !end) || (start && end && end<start)) throw fail('Choose a valid interview date range.');
    filter.interviewDate = {};
    if(start) filter.interviewDate.$gte=start;
    if(end) filter.interviewDate.$lt=new Date(end.getTime()+86400000);
  }
  if(query.search && ['candidateName','companyName','questions'].includes(query.field)) {
    const regex=contains(query.search);
    if(query.field==='questions') filter.$or=[{questions:regex},{sheetQuestions:regex}];
    else filter[query.field]=regex;
  } else if(query.search) {
    const regex = contains(query.search);
    filter.$or=['companyName','candidateName','candidateEmail','technology','rounds','questions','sheetQuestions','interviewTime'].map(field=>({[field]:regex}));
    const date=parseInterviewDate(query.search);
    if(date) filter.$or.push({interviewDate:{$gte:date,$lt:new Date(date.getTime()+86400000)}});
  }
  return filter;
}

function records(access, query) {
  const filter=filters(query);
  const branch=(scope,source)=>[
    {$match:{$and:[scope,filter]}},
    {$project:{candidateName:1,candidateEmail:1,companyName:1,technology:1,rounds:1,interviewDate:1,interviewTime:1,
      source:{$literal:source},questions:{$setUnion:[{$ifNull:['$questions',[]]},{$ifNull:['$sheetQuestions',[]]}]}}}
  ];
  const parseTimeExpr = {
    $let: {
      vars: {
        m: {
          $regexFind: {
            input: { $trim: { input: { $ifNull: ['$interviewTime', ''] } } },
            regex: '^(\\d{1,2}):(\\d{2})(?::\\d{2})?\\s*(AM|PM)?$',
            options: 'i',
          },
        },
      },
      in: {
        $cond: [
          { $eq: ['$$m', null] },
          9999,
          {
            $let: {
              vars: {
                rawH: { $toInt: { $arrayElemAt: ['$$m.captures', 0] } },
                min: { $toInt: { $arrayElemAt: ['$$m.captures', 1] } },
                ampm: { $toUpper: { $ifNull: [{ $arrayElemAt: ['$$m.captures', 2] }, ''] } },
              },
              in: {
                $add: [
                  {
                    $multiply: [
                      {
                        $switch: {
                          branches: [
                            { case: { $and: [{ $eq: ['$$ampm', 'AM'] }, { $eq: ['$$rawH', 12] }] }, then: 0 },
                            { case: { $and: [{ $eq: ['$$ampm', 'PM'] }, { $lt: ['$$rawH', 12] }] }, then: { $add: ['$$rawH', 12] } },
                          ],
                          default: '$$rawH',
                        },
                      },
                      60,
                    ],
                  },
                  '$$min',
                ],
              },
            },
          },
        ],
      },
    },
  };
  return [...branch(access.database,'database'),{$unionWith:{coll:SheetInterview.collection.name,pipeline:branch(access.sheet,'sheet')}},
    {$addFields:{sortMinutes:parseTimeExpr}},
    {$sort:{interviewDate:-1,sortMinutes:1,candidateName:1,companyName:1,_id:1}},
    {$project:{sortMinutes:0}}];
}
router.get('/',async(req,res,next)=>{
  try {
    const {page,limit}=pagination(req.query);
    const [result]=await Interview.aggregate([...records(await scopes(req.user),req.query),{$facet:{
      items:[{$skip:(page-1)*limit},{$limit:limit}],total:[{$count:'count'}],
      candidates:[{$group:{_id:{$cond:[{$ne:['$candidateEmail','']},'$candidateEmail','$candidateName']}}},{$count:'count'}]
    }}]);
    const total=result.total[0]?.count || 0;
    res.json({...pageMeta(total,page,limit),items:result.items,candidates:result.candidates[0]?.count||0});
  } catch(error){next(error)}
});

router.get('/download',async(req,res,next)=>{
  try {
    if(req.user.role==='staff' && req.user.permissions?.exportInterviews===false) throw fail('Excel downloads are disabled.',403);
    const workbook=new ExcelJS.Workbook(),sheet=workbook.addWorksheet('Questions');
    sheet.addRow(['Interview ID','Candidate Name','Candidate Email','Company','Interview Date','Interview Time','Round','Question']);
    const cursor=Interview.aggregate(records(await scopes(req.user),req.query)).cursor();
    for await(const item of cursor) {
      const values=[item.source+'-'+item._id,item.candidateName,item.candidateEmail,item.companyName,sheetDate(item.interviewDate),item.interviewTime,item.rounds?.join(', ')];
      for(const question of item.questions.length?item.questions:['']) sheet.addRow([...values,question]);
    }
    sheet.columns.forEach((column,index)=>{column.width=[35,26,32,28,18,18,20,75][index]});
    sheet.getRow(1).font={bold:true};
    res.attachment('interview-questions.xlsx');
    await workbook.xlsx.write(res);res.end();
  } catch(error){next(error)}
});

async function append(access,key,text) {
  const match=/^(database|sheet)-([a-f\d]{24})$/i.exec(key);
  if(!match) throw fail('Use the Interview ID from the questions download.');
  const questions=questionLines(text);
  if(!questions.length) throw fail('Enter at least one question.');
  const database=match[1]==='database';
  const model=database?Interview:SheetInterview;
  const result=await model.updateOne({$and:[database?access.database:access.sheet,{_id:new mongoose.Types.ObjectId(match[2])}]},{$addToSet:{questions:{$each:questions}}});
  if(!result.matchedCount) throw fail('Interview is unavailable or outside your assignments.',404);
}
router.post('/import',allow('admin','staff'),upload,async(req,res,next)=>{
  try {
    if(!req.file) throw fail('Choose an .xlsx file.');
    const book=new ExcelJS.Workbook();
    try {await book.xlsx.load(req.file.buffer)} catch {throw fail('Choose a valid .xlsx workbook.')}
    const sheet=book.worksheets[0];
    if(!sheet || sheet.rowCount>5001) throw fail('Upload one worksheet with at most 5,000 data rows.');
    const headers=sheet.getRow(1).values.map(value=>String(value).trim().toLowerCase());
    const id=headers.indexOf('interview id'),question=headers.indexOf('question');
    if(id<1 || question<1) throw fail('Use the downloaded workbook with Interview ID and Question columns.');
    const access=await scopes(req.user),errors=[];let saved=0;
    for(let row=2;row<=sheet.rowCount;row++){
      const cells=sheet.getRow(row),text=cells.getCell(question).text.trim();
      if(!text) continue;
      try {await append(access,cells.getCell(id).text.trim(),text);saved++}
      catch(error){if(!error.status) throw error;errors.push({row,message:error.message})}
    }
    res.json({saved,errors});
  } catch(error){next(error)}
});
router.post('/:key',allow('admin','staff'),async(req,res,next)=>{
  try {await append(await scopes(req.user),req.params.key,req.body.questions);res.sendStatus(204)} catch(error){next(error)}
});
export default router;
