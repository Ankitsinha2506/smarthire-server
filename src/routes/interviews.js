import {questionLines} from '../services/questionText.js';
import {parseInterviewDate, sheetDate} from '../utils/interviewDate.js';
import {compareSchedule} from '../utils/schedule.js';
import {syncSupportNotifications, processSupportNotifications} from '../services/supportNotifications.js';
import {submitStaffBooking} from '../services/bookingRequests.js';
import {pagination, pageMeta} from '../utils/pagination.js';
import express from 'express';
import multer from 'multer';
import path from 'path';
import {Readable} from 'stream';
import ExcelJS from 'exceljs';
import Interview from '../models/Interview.js';
import User from '../models/User.js';
import AuditLog from '../models/AuditLog.js';
import { auth, allow, permit } from '../middleware/auth.js';
import { escapeSearchRegex } from '../middleware/security.js';
import { appendInterviewToSheet, getNormalizedSheetItems } from './googleSheet.js';
import { buildInterviewSyncKey, parseSheetRowNumber, syncInterviewsFromSheet } from '../services/interviewSheetSync.js';
import { invalidateAnalyticsCache } from './admin.js';

const router = express.Router();
const ALLOWED_UPLOAD_EXT = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
};
const storage = multer.diskStorage({
  destination: 'uploads/',
  filename: (_, file, cb) => {
    const ext = ALLOWED_UPLOAD_EXT[file.mimetype] || '.bin';
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_, file, cb) => cb(null, Object.prototype.hasOwnProperty.call(ALLOWED_UPLOAD_EXT, file.mimetype)),
});
const fields = upload.fields([{ name: 'resume', maxCount: 1 }, { name: 'introduction', maxCount: 1 }]);
const spreadsheet = multer({storage:multer.memoryStorage(),limits:{fileSize:10*1024*1024}}).single('file');

function queryFrom(req) {
  const q = { deleted: { $ne: true } };
  if (req.user.role === 'user') q.owner = req.user._id;
  if (req.query.status) q.status = req.query.status;
  if (req.query.technology) q.technology = req.query.technology;
  if (req.query.from || req.query.to) {
    q.interviewDate = {};
    if (req.query.from) {
      const s = String(req.query.from);
      q.interviewDate.$gte = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00.000+05:30`) : new Date(s);
    }
    if (req.query.to) {
      const s = String(req.query.to);
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        q.interviewDate.$lte = new Date(`${s}T23:59:59.999+05:30`);
      } else {
        const d = new Date(s);
        d.setHours(23, 59, 59, 999);
        q.interviewDate.$lte = d;
      }
    }
  }
  if (req.query.search) {
    const safeSearch = escapeSearchRegex(req.query.search);
    if (safeSearch) {
      q.$or = ['candidateName','candidateEmail','companyName','technology'].map(k => ({ [k]: { $regex: safeSearch, $options: 'i' } }));
    }
  }
  return q;
}

router.use(auth);
// Public-safe list of active support staff (name & id only) for student/admin support requests.
router.get('/support-staff-options', async (_req, res, next) => {
  try {
    const staff = await User.find({ role: 'staff', active: true })
      .select('name')
      .sort({ name: 1 })
      .lean();
    res.json(staff);
  } catch (e) { next(e); }
});

router.get('/pending-support-requests', allow('admin', 'staff'), async (req, res, next) => {
  try {
    const filter = {
      deleted: { $ne: true },
      requestedStaff: { $exists: true, $ne: null },
      supportRequestStatus: 'Pending',
    };
    if (req.user.role === 'staff') {
      filter.requestedStaff = req.user._id;
    }
    const items = await Interview.find(filter)
      .populate('requestedStaff', 'name')
      .select('candidateName interviewDate interviewTime companyName technology requestedStaff supportRequestStatus')
      .sort({ interviewDate: 1, interviewTime: 1 })
      .limit(20)
      .lean();
    res.json(items);
  } catch (e) { next(e); }
});

router.get('/calendar', permit('interviews'), async (req, res, next) => {
  try {
    const query = queryFrom(req);
    const items = await Interview.find(query)
      .select('candidateName interviewDate interviewTime technology companyName status source assignedStaff')
      .sort({ interviewDate: 1, interviewTime: 1 })
      .limit(2000)
      .lean();
    res.json({ items, total: items.length });
  } catch (e) { next(e); }
});

router.get('/',permit('interviews'), async (req, res, next) => {
  try {
    const {page, limit} = pagination(req.query);
    const query = queryFrom(req);
    const includeSheet = req.query.includeSheet === 'true' && (req.user.role === 'admin' || (req.user.role === 'staff' && req.user.permissions?.googleSheet !== false));
    if (!includeSheet) {
      const total = await Interview.countDocuments(query);
      const {offset, ...meta} = pageMeta(total, page, limit);
      const items = await Interview.find(query)
        .sort({interviewDate: -1, interviewTime: 1, _id: -1})
        .skip(offset)
        .limit(limit)
        .populate('owner','name email')
        .populate('assignedStaff','name email phone')
        .populate('requestedStaff','name email phone')
        .lean();
      return res.json({...meta, items});
    }
    const [databaseSlots, sheet] = await Promise.all([
      Interview.find(query).select('interviewDate interviewTime').lean(),
      includeSheet ? getNormalizedSheetItems(req.user, req.query) : Promise.resolve({items: []})
    ]);
    const slots = [...databaseSlots, ...sheet.items].sort(compareSchedule);
    const {offset, ...meta} = pageMeta(slots.length, page, limit);
    const window = slots.slice(offset, offset + limit);
    const ids = window.filter(slot => slot.source !== 'google-sheet').map(slot => slot._id);
    const records = ids.length ? await Interview.find({...query, _id: {$in: ids}})
      .populate('owner','name email').populate('assignedStaff','name email phone').populate('requestedStaff','name email phone').lean() : [];
    const byId = new Map(records.map(record => [String(record._id), record]));
    const items = window.map(slot => slot.source === 'google-sheet' ? slot : byId.get(String(slot._id))).filter(Boolean);
    res.json({...meta, items});
  } catch (e) { next(e); }
});

router.post('/sync-sheet', allow('admin'), async (req, res, next) => {
  try {
    const result = await syncInterviewsFromSheet();
    await AuditLog.create({
      user: req.user._id,
      action: 'IMPORT',
      resource: 'sheet-sync',
      details: result,
      ip: req.ip,
    });
    res.json(result);
  } catch (e) { next(e); }
});

router.get('/stats',permit('dashboard'), async (req, res, next) => {
  try {
    const base = {
      deleted: { $ne: true },
      ...(req.user.role === 'user' ? { owner: req.user._id } : req.user.role==='staff'?{assignedStaff:req.user._id}:{}),
    };
    if(req.query.from||req.query.to){base.interviewDate={};if(req.query.from)base.interviewDate.$gte=new Date(req.query.from);if(req.query.to){const end=new Date(req.query.to);end.setHours(23,59,59,999);base.interviewDate.$lte=end;}}
    const [total, scheduled, selected, inProgress, tech] = await Promise.all([
      Interview.countDocuments(base), Interview.countDocuments({...base,status:'Scheduled'}), Interview.countDocuments({...base,status:{$in:['Selected','Placed']}}),
      Interview.countDocuments({...base,status:'In Progress'}), Interview.aggregate([{ $match: base }, { $group: { _id:'$technology', count:{ $sum:1 } } }, { $sort:{count:-1} }, { $limit:6 }])
    ]);
    res.json({ total, scheduled, selected, inProgress, technology: tech });
  } catch(e) { next(e); }
});

router.get('/staff-workload',allow('admin','staff'),permit('dashboard'),async(req,res,next)=>{try{
  const range={};if(req.query.from)range.$gte=new Date(req.query.from);if(req.query.to){const end=new Date(req.query.to);end.setHours(23,59,59,999);range.$lte=end;}
  const match={ deleted: { $ne: true }, ...(Object.keys(range).length?{interviewDate:range}:{}) };
  if(req.user.role==='staff')match.assignedStaff=req.user._id;
  const items=await Interview.find(match).populate('assignedStaff','name email phone').select('candidateName candidateEmail companyName technology interviewDate interviewTime status assignedStaff').sort({interviewTime:1});
  if(req.user.role==='staff')return res.json({total:items.length,interviews:items});
  const staff=await User.find({role:'staff',active:true}).select('name email phone').lean();
  res.json(staff.map(member=>{const interviews=items.filter(item=>item.assignedStaff.some(person=>String(person._id)===String(member._id)));return {...member,total:interviews.length,interviews};}).sort((a,b)=>b.total-a.total));
}catch(e){next(e);}});

router.get('/export', allow('admin','staff'),permit('exportInterviews'), async (req, res, next) => {
  try {
    const databaseItems = await Interview.find(queryFrom(req)).populate('owner','name email').sort({ interviewDate:-1 });
    const includeGoogle=req.user.role==='admin'||req.user.permissions?.googleSheet!==false;
    const googleItems=includeGoogle?(await getNormalizedSheetItems(req.user,req.query)).items:[];
    const items=[...databaseItems,...googleItems].sort((a,b)=>(b.interviewDate?.getTime?.()||0)-(a.interviewDate?.getTime?.()||0));
    const exportColumns={
      candidateName:['Candidate Name',i=>i.candidateName],candidateEmail:['Candidate Email',i=>i.candidateEmail],candidateMobile:['Candidate Mobile',i=>i.candidateMobile],
      interviewDate:['Interview Date',i=>sheetDate(i.interviewDate)],interviewTime:['Interview Time',i=>i.interviewTime],technology:['Technology',i=>i.technology],
      companyName:['Company Name',i=>i.companyName],hrName:['HR Name',i=>i.hrName],hrEmail:['HR Email',i=>i.hrEmail],hrMobile:['HR Mobile',i=>i.hrMobile],
      interviewRound:['Interview Round',i=>i.rounds?.[0]||''],status:['Status',i=>i.status],selectedCompany:['Selected Company',i=>i.selectedCompanyName||''],remarks:['Remarks',i=>i.remarks||''],submittedBy:['Submitted By',i=>i.source==='google-sheet'?'Google Form':i.owner?.email||'']
    };
    const requested=String(req.query.fields||'').split(',').filter(key=>exportColumns[key]);
    const selected=requested.length?requested:Object.keys(exportColumns);
    const rows=items.map(item=>Object.fromEntries(selected.map(key=>[exportColumns[key][0],exportColumns[key][1](item)])));
    const book=new ExcelJS.Workbook(),sheet=book.addWorksheet('Interviews');
    const headers=selected.map(key=>exportColumns[key][0]);sheet.columns=headers.map(key=>({header:key,key,width:Math.max(16,key.length+3)}));rows.forEach(row=>sheet.addRow(row));sheet.getRow(1).font={bold:true};sheet.views=[{state:'frozen',ySplit:1}];
    const buffer=await book.xlsx.writeBuffer();
    const filters={...req.query};delete filters.fields;
    await AuditLog.create({ user:req.user._id, action:'EXPORT', details:{ filters, fields:selected, rowCount:items.length, databaseRows:databaseItems.length, googleSheetRows:googleItems.length, format:'xlsx' }, ip:req.ip });
    res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); res.setHeader('Content-Disposition',`attachment; filename="interviews-${Date.now()}.xlsx"`); res.send(buffer);
  } catch(e) { next(e); }
});

router.get('/import-template',allow('admin'),async(req,res,next)=>{try{
  const sample=[{'Candidate Name':'Ankit Sinha','Candidate Email':'ankit@example.com','Candidate Mobile':'9876543210','Interview Date':'15/08/2026','Interview Time':'10:30','Technology':'Java Developer','Company Name':'Example Technologies','HR Name':'Priya Sharma','HR Email':'priya@example.com','HR Mobile':'9876500000','Interview Round':'Round 1','Status':'Scheduled','Selected Company':'','Remarks':'','Questions':''}];
  const book=new ExcelJS.Workbook(),sheet=book.addWorksheet('Import Template'),headers=Object.keys(sample[0]);sheet.columns=headers.map(key=>({header:key,key,width:Math.max(18,key.length+3)}));sheet.addRow(sample[0]);sheet.getRow(1).font={bold:true,color:{argb:'FFFFFFFF'}};sheet.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF6D54DE'}};sheet.views=[{state:'frozen',ySplit:1}];const buffer=await book.xlsx.writeBuffer();
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.setHeader('Content-Disposition','attachment; filename="interview-import-template.xlsx"');res.send(buffer);
}catch(e){next(e);}});

router.post('/import',allow('admin'),spreadsheet,async(req,res,next)=>{try{
  if(!req.file)return res.status(400).json({message:'Choose an Excel or CSV file'});
  const book=new ExcelJS.Workbook();
  if(req.file.originalname.toLowerCase().endsWith('.csv'))await book.csv.read(Readable.from(req.file.buffer));else await book.xlsx.load(req.file.buffer);
  const sheet=book.worksheets[0],headers=[];sheet.getRow(1).eachCell((cell,column)=>{headers[column]=String(cell.value||'').trim()});const rows=[];sheet.eachRow((row,rowNumber)=>{if(rowNumber===1)return;const item={};headers.forEach((header,column)=>{let value=row.getCell(column).value;if(value&&typeof value==='object'&&'text'in value)value=value.text;if(value&&typeof value==='object'&&'result'in value)value=value.result;item[header]=value??''});rows.push(item)});
  if(!rows.length)return res.status(400).json({message:'The spreadsheet has no data rows'});
  let imported=0;const errors=[];
  for(let index=0;index<rows.length;index++){
    const r=rows[index],email=String(r['Candidate Email']||'').trim().toLowerCase();
    try{
      const owner=await User.findOne({email,role:'user'}).select('_id');
      const date=parseInterviewDate(r['Interview Date']);
      if(!r['Candidate Name']||!email||!date||!r['Company Name']||!r['HR Email'])throw new Error('Missing candidate, date, company or HR email');
      await Interview.create({questions:questionLines(String(r.Questions || '')),owner:owner?._id||req.user._id,candidateName:r['Candidate Name'],candidateEmail:email,candidateMobile:String(r['Candidate Mobile']),interviewDate:date,interviewTime:String(r['Interview Time']||'09:00'),technology:r.Technology||'Other',companyName:r['Company Name'],hrName:r['HR Name']||'Not provided',hrEmail:r['HR Email'],hrMobile:String(r['HR Mobile']||'Not provided'),rounds:r['Interview Round']?[String(r['Interview Round'])]:[],status:['Scheduled','In Progress','Selected','Placed','Rejected','On Hold'].includes(r.Status)?r.Status:'Scheduled',selectedCompanyName:r['Selected Company'],remarks:r.Remarks});
      imported++;
    }catch(e){errors.push({row:index+2,message:e.message});}
  }
  await AuditLog.create({user:req.user._id,action:'IMPORT',details:{file:req.file.originalname,rowCount:imported,errorCount:errors.length},ip:req.ip});
  invalidateAnalyticsCache();
  res.status(201).json({imported,failed:errors.length,errors:errors.slice(0,20)});
}catch(e){next(e);}});

router.patch('/:id/placement',allow('user'),async(req,res,next)=>{try{
  const item=await Interview.findOne({_id:req.params.id,owner:req.user._id,deleted:{$ne:true},status:{$in:['Selected','Placed']}});
  if(!item)return res.status(404).json({message:'Only your selected interview can be marked as placed'});
  item.status=req.body.placed===false?'Selected':'Placed';item.placedAt=req.body.placed===false?undefined:new Date();await item.save({validateModifiedOnly:true});invalidateAnalyticsCache();
  await AuditLog.create({user:req.user._id,action:'UPDATE',details:{interviewId:item._id,candidate:item.candidateName,status:item.status},ip:req.ip});res.json(item);
}catch(e){next(e);}});

router.patch('/:id/staff-self',allow('staff'),permit('selfAssign'),async(req,res,next)=>{try{
  const item=await Interview.findOne({_id:req.params.id,deleted:{$ne:true}});
  if(!item)return res.status(404).json({message:'Interview not found'});
  const staffId=String(req.user._id),assigned=item.assignedStaff.some(id=>String(id)===staffId);
  if(req.body.assigned===false&&assigned)item.assignedStaff=item.assignedStaff.filter(id=>String(id)!==staffId);
  if(req.body.assigned!==false&&!assigned)item.assignedStaff.push(req.user._id);
  await item.save({validateModifiedOnly:true});
  invalidateAnalyticsCache();
  await AuditLog.create({user:req.user._id,action:'UPDATE',details:{interviewId:item._id,candidate:item.candidateName,fields:['assignedStaff'],staffSelfAssigned:req.body.assigned!==false},ip:req.ip});
  await syncSupportNotifications(item);
  void processSupportNotifications().catch(error => console.error('Support notifications:', error.message));
  await item.populate('assignedStaff','name email phone');res.json(item);
}catch(e){next(e);}});

const sendInterviewFile = (field) => async (req, res, next) => {
  try {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(400).json({ message: 'Invalid interview' });
    const item = await Interview.findOne({ _id: req.params.id, deleted: { $ne: true } }).select(`owner ${field}`).lean();
    if (!item || (req.user.role === 'user' && String(item.owner) !== String(req.user._id))) {
      return res.status(404).json({ message: 'Interview not found' });
    }
    const file = item[field];
    if (!file?.path) return res.status(404).json({ message: 'File not found' });
    const uploadsDir = path.resolve('uploads');
    const resolved = path.resolve(uploadsDir, path.basename(file.path));
    if (!resolved.startsWith(uploadsDir + path.sep)) return res.status(400).json({ message: 'Invalid file path' });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.download(resolved, path.basename(file.name || resolved), (err) => {
      if (err && !res.headersSent) res.status(404).json({ message: 'File not available on server' });
    });
  } catch (e) { next(e); }
};
router.get('/:id/resume', permit('interviews'), sendInterviewFile('resume'));
router.get('/:id/introduction', permit('interviews'), sendInterviewFile('introduction'));

router.patch('/:id/support-request', allow('admin','staff'), async (req, res, next) => {
  try {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(400).json({ message: 'Invalid interview' });
    const decision = req.body.decision;
    if (!['Accepted', 'Declined'].includes(decision)) {
      return res.status(400).json({ message: 'Decision must be Accepted or Declined' });
    }
    const item = await Interview.findOne({ _id: req.params.id, deleted: { $ne: true } });
    if (!item || !item.requestedStaff) {
      return res.status(404).json({ message: 'Support request not found' });
    }
    if (req.user.role === 'staff' && String(item.requestedStaff) !== String(req.user._id)) {
      return res.status(403).json({ message: 'Only the requested staff member or an admin can respond.' });
    }
    item.supportRequestStatus = decision;
    if (decision === 'Accepted') {
      const targetId = String(item.requestedStaff);
      if (!item.assignedStaff.some(id => String(id) === targetId)) {
        item.assignedStaff.push(item.requestedStaff);
      }
    }
    await item.save({ validateModifiedOnly: true });
    invalidateAnalyticsCache();
    await AuditLog.create({
      user: req.user._id,
      action: 'UPDATE',
      resource: 'support-request',
      details: { interviewId: item._id, candidate: item.candidateName, decision, requestedStaff: item.requestedStaff },
      ip: req.ip,
    });
    if (decision === 'Accepted') {
      await syncSupportNotifications(item);
      void processSupportNotifications().catch(error => console.error('Support notifications:', error.message));
    }
    await item.populate('assignedStaff','name email phone');
    await item.populate('requestedStaff','name email phone');
    res.json(item);
  } catch (e) { next(e); }
});

router.get('/:id',permit('interviews'), async (req, res, next) => {
  try {
    if (/^sheet-\d+$/.test(req.params.id)) {
      if (!(req.user.role === 'admin' || (req.user.role === 'staff' && req.user.permissions?.googleSheet !== false))) return res.status(403).json({message:'Google Sheet access is not permitted'});
      const sheet = await getNormalizedSheetItems(req.user);
      const item = sheet.items.find(item => item._id === req.params.id);
      return item ? res.json(item) : res.status(404).json({message:'Interview not found'});
    }
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(400).json({message:'Invalid interview'});
    const item = await Interview.findOne({ _id: req.params.id, deleted: { $ne: true } }).populate('owner','name email').populate('assignedStaff','name email phone').populate('requestedStaff','name email phone'); if (!item || (req.user.role==='user' && String(item.owner._id)!==String(req.user._id))) return res.status(404).json({message:'Interview not found'}); res.json(item); } catch(e){next(e);}
});

router.post('/',permit('createInterview'), fields, async (req, res, next) => {
  try {
    let rounds = [];
    try {
      rounds = JSON.parse(req.body.rounds || '[]');
    } catch {
      return res.status(400).json({ message: 'Invalid rounds JSON array' });
    }
    if (!Array.isArray(rounds)) return res.status(400).json({ message: 'rounds must be an array' });
    const body = { ...req.body, owner:req.user._id, rounds };
    // Candidate accounts always submit against their verified registration profile.
    if (req.user.role === 'user') {
      body.candidateName = req.user.name;
      body.candidateEmail = req.user.email;
      body.candidateMobile = req.user.phone;
    }
    delete body.questions;
    delete body.sheetQuestions;
    if (body.requestedStaff && /^[a-f0-9]{24}$/i.test(String(body.requestedStaff))) {
      const targetStaff = await User.findOne({ _id: body.requestedStaff, role: 'staff', active: true }).select('_id').lean();
      if (targetStaff) {
        body.requestedStaff = targetStaff._id;
        body.supportRequestStatus = 'Pending';
      } else {
        delete body.requestedStaff;
        body.supportRequestStatus = 'None';
      }
    } else {
      delete body.requestedStaff;
      body.supportRequestStatus = 'None';
    }
    if (req.files?.resume) body.resume = { name:req.files.resume[0].originalname,path:req.files.resume[0].filename,mimetype:req.files.resume[0].mimetype };
    if (req.files?.introduction) body.introduction = { name:req.files.introduction[0].originalname,path:req.files.introduction[0].filename,mimetype:req.files.introduction[0].mimetype };
    if (req.user.role === 'staff') {
      const request = await submitStaffBooking(body, req.user._id);
      return res.status(201).json({request, pendingApproval: true, message: 'Request sent to admin. Your slot is not booked until approved.'});
    }
    body.source = 'app';
    body.syncKey = buildInterviewSyncKey(body);
    const item = await Interview.create(body);
    invalidateAnalyticsCache();
    let sheetSync;
    let warning;
    try {
      sheetSync = await appendInterviewToSheet(item);
      if (sheetSync && !sheetSync.skipped) {
        const sheetRow = parseSheetRowNumber(sheetSync.updatedRange);
        await Interview.updateOne(
          { _id: item._id },
          { $set: { sheetSyncedAt: new Date(), ...(sheetRow ? { sheetRow } : {}) } },
        );
      }
    } catch (error) {
      sheetSync = { synced: false, error: error.message };
      warning = `Interview was saved, but Google Sheet sync failed: ${error.message}`;
    }
    await AuditLog.create({user:req.user._id,action:'CREATE',details:{interviewId:item._id,candidate:item.candidateName,googleSheet:sheetSync},ip:req.ip});
    res.status(201).json({...item.toObject(), sheetSync, ...(warning ? { warning } : {})});
  } catch(e){next(e);}
});

router.put('/:id', allow('admin','user'), async (req, res, next) => {
  try {
    const existing=await Interview.findById(req.params.id);
    if(!existing||existing.deleted||(req.user.role==='user'&&String(existing.owner)!==String(req.user._id)))return res.status(404).json({message:'Interview not found'});
    // SEC-06: Only admins can mutate workflow status, selectedCompanyName, or assignedStaff via PUT.
    // Candidates use PATCH /:id/placement to toggle Selected <-> Placed.
    const allowed=['interviewDate','interviewTime','technology','companyName','hrName','hrEmail','hrMobile','rounds','remarks','requestedStaff'];
    if(req.user.role==='admin')allowed.push('status','selectedCompanyName','assignedStaff');
    const updates=Object.fromEntries(Object.entries(req.body).filter(([key])=>allowed.includes(key)));
    if ('requestedStaff' in updates) {
      if (updates.requestedStaff && /^[a-f0-9]{24}$/i.test(String(updates.requestedStaff))) {
        const targetStaff = await User.findOne({ _id: updates.requestedStaff, role: 'staff', active: true }).select('_id').lean();
        if (!targetStaff) return res.status(400).json({ message: 'Selected support staff is not available.' });
        if (String(existing.requestedStaff || '') !== String(targetStaff._id)) {
          updates.supportRequestStatus = 'Pending';
        }
        updates.requestedStaff = targetStaff._id;
      } else {
        updates.requestedStaff = null;
        updates.supportRequestStatus = 'None';
      }
    }
    if (Array.isArray(updates.assignedStaff) && (updates.requestedStaff || existing.requestedStaff)) {
      const reqId = String(updates.requestedStaff || existing.requestedStaff);
      if (updates.assignedStaff.some(id => String(id) === reqId)) {
        updates.supportRequestStatus = 'Accepted';
      }
    }
    if(req.user.role==='user'){
      // Candidate identity and ownership can never be changed from an interview update.
      updates.candidateName=req.user.name;updates.candidateEmail=req.user.email;updates.candidateMobile=req.user.phone;
    }
    if(updates.status==='Placed'&&existing.status!=='Placed')updates.placedAt=new Date();
    if(updates.status&&updates.status!=='Placed')updates.placedAt=undefined;
    const item=await Interview.findByIdAndUpdate(req.params.id,{$set:updates},{new:true,runValidators:true});
    invalidateAnalyticsCache();
    if(['assignedStaff','interviewDate','interviewTime','status','companyName','technology'].some(key => key in updates)) {
      await syncSupportNotifications(item);
      void processSupportNotifications().catch(error => console.error('Support notifications:', error.message));
    }
    await AuditLog.create({user:req.user._id,action:'UPDATE',details:{interviewId:item._id,candidate:item.candidateName,status:item.status,fields:Object.keys(updates)},ip:req.ip});res.json(item);
  } catch(e){next(e);}
});
router.delete('/:id', allow('admin'), async (req,res,next)=>{try{const item=await Interview.findOneAndUpdate({_id:req.params.id,deleted:{$ne:true}},{$set:{deleted:true,deletedAt:new Date(),deletedBy:req.user._id}},{new:true});if(!item)return res.status(404).json({message:'Interview not found'});invalidateAnalyticsCache();await AuditLog.create({user:req.user._id,action:'DELETE',details:{interviewId:item._id,candidate:item.candidateName,softDelete:true,keptInSheet:true},ip:req.ip});res.status(204).end();}catch(e){next(e);}});
export default router;
