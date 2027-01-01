import {deleteCandidate} from '../services/deleteCandidate.js';
import {deleteStaff} from '../services/deleteStaff.js';
import {pagination, pageMeta} from '../utils/pagination.js';
import express from 'express';
import {createStaff} from '../services/createStaff.js';
import User from '../models/User.js';
import AuditLog from '../models/AuditLog.js';
import Interview from '../models/Interview.js';
import { auth, allow } from '../middleware/auth.js';
import { escapeSearchRegex } from '../middleware/security.js';

const IST_DAY_FMT=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'});
const istDayKey=(date=new Date())=>IST_DAY_FMT.format(date);
const istStart=(dayKey)=>new Date(`${dayKey}T00:00:00.000+05:30`);
const istEnd=(dayKey)=>new Date(`${dayKey}T23:59:59.999+05:30`);

const ANALYTICS_CACHE_TTL_MS=Math.max(0,Number(process.env.ANALYTICS_CACHE_TTL_MS??30000));
const ANALYTICS_CACHE_MAX=25;
const analyticsCache=new Map();
export function invalidateAnalyticsCache(){analyticsCache.clear();}

const router=express.Router(); router.use(auth,allow('admin'));
router.get('/analytics',async(req,res,next)=>{try{
  const cacheKey=`${istDayKey()}|${req.query.from||''}|${req.query.to||''}`;
  const cached=analyticsCache.get(cacheKey);
  if(cached&&Date.now()-cached.at<ANALYTICS_CACHE_TTL_MS)return res.json(cached.payload);
  const match={deleted:{$ne:true}};
  if(req.query.from||req.query.to){
    match.interviewDate={};
    if(req.query.from){const s=String(req.query.from);match.interviewDate.$gte=/^\d{4}-\d{2}-\d{2}$/.test(s)?istStart(s):new Date(s);}
    if(req.query.to){const s=String(req.query.to);const end=/^\d{4}-\d{2}-\d{2}$/.test(s)?istEnd(s):new Date(s);if(!/^\d{4}-\d{2}-\d{2}$/.test(s))end.setHours(23,59,59,999);match.interviewDate.$lte=end;}
  }
  const todayKey=istDayKey();
  const todayStart=istStart(todayKey),todayEnd=istEnd(todayKey);
  const weekStart=new Date(todayStart.getTime()-6*86400000);
  const monthStart=new Date(todayStart.getTime()-29*86400000);
  const group=field=>Interview.aggregate([{$match:match},{$group:{_id:`$${field}`,count:{$sum:1}}},{$sort:{count:-1}},{$limit:10}]);
  const trendMatch={...match,interviewDate:match.interviewDate?{...match.interviewDate,$type:'date'}:{$type:'date',$gte:new Date('2020-01-01')}};
  const [total,status,technology,company,trend,today,workloadItems,allAssignedItems,registered,placedCandidates,activeStaff,staffUsers,upcoming,unassigned]=await Promise.all([
    Interview.countDocuments(match),group('status'),group('technology'),group('companyName'),
    Interview.aggregate([{$match:trendMatch},{$group:{_id:{$dateToString:{format:'%Y-%m-%d',date:'$interviewDate',timezone:'Asia/Kolkata'}},count:{$sum:1}}},{$sort:{_id:1}}]),
    Interview.find({deleted:{$ne:true},interviewDate:{$gte:todayStart,$lte:todayEnd}}).populate('assignedStaff','name phone').select('candidateName candidateEmail candidateMobile rounds interviewTime technology companyName hrName hrMobile hrEmail status assignedStaff').sort({interviewTime:1}),
    Interview.find(match).populate('assignedStaff','name').select('candidateName interviewDate assignedStaff').lean(),
    Interview.find({deleted:{$ne:true},interviewDate:{$gte:monthStart,$lte:todayEnd},'assignedStaff.0':{$exists:true}}).select('interviewDate assignedStaff').lean(),
    User.countDocuments({role:'user'}),User.countDocuments({role:'user',placed:true}),User.countDocuments({role:'staff',active:true}),User.find({role:'staff',active:true}).select('name email').lean(),
    Interview.countDocuments({deleted:{$ne:true},interviewDate:{$gt:todayEnd}}),Interview.countDocuments({...match,$or:[{assignedStaff:{$exists:false}},{assignedStaff:{$size:0}}]})
  ]);
  const selected=status.filter(x=>['Selected','Placed'].includes(x._id)).reduce((sum,x)=>sum+x.count,0);
  const inProgress=status.find(x=>x._id==='In Progress')?.count||0;
  const placed=status.find(x=>x._id==='Placed')?.count||0,rejected=status.find(x=>x._id==='Rejected')?.count||0;
  const staffWorkload=staffUsers.map(member=>{
    const id=String(member._id);
    const assigned=workloadItems.filter(item=>item.assignedStaff.some(person=>String(person._id)===id));
    const recent=allAssignedItems.filter(item=>item.assignedStaff.some(person=>String(person)===id));
    const todayCount=recent.filter(item=>{const d=new Date(item.interviewDate);return d>=todayStart&&d<=todayEnd}).length;
    const weekCount=recent.filter(item=>{const d=new Date(item.interviewDate);return d>=weekStart&&d<=todayEnd}).length;
    const monthCount=recent.filter(item=>{const d=new Date(item.interviewDate);return d>=monthStart&&d<=todayEnd}).length;
    return {...member,count:assigned.length,todayCount,weekCount,monthCount,candidates:assigned.map(item=>item.candidateName)};
  }).sort((a,b)=>b.count-a.count);
  const busiestTechnology=technology[0]?{name:technology[0]._id,count:technology[0].count}:null,busiestCompany=company[0]?{name:company[0]._id,count:company[0].count}:null;
  const placementRate=registered?Math.round(placedCandidates/registered*100):0;
  const payload={kpis:{total,today:today.length,upcoming,unassigned,registered,placedCandidates,placementRate,activeStaff,inProgress,selected,placed,rejected,conversion:total?Math.round(selected/total*100):0},status,technology,company,trend,today,staffWorkload,insights:{busiestTechnology,busiestCompany,averagePerCandidate:registered?Number((total/registered).toFixed(1)):0}};
  if(analyticsCache.size>=ANALYTICS_CACHE_MAX)analyticsCache.delete(analyticsCache.keys().next().value);
  analyticsCache.set(cacheKey,{at:Date.now(),payload});
  res.json(payload);
}catch(e){next(e);}});
router.get('/candidate-summary',async(_,res,next)=>{try{
  const candidates=await User.aggregate([
    {$match:{role:'user'}},
    {$lookup:{from:'interviews',localField:'_id',foreignField:'owner',pipeline:[{$match:{deleted:{$ne:true}}},{$project:{status:1,interviewDate:1}}],as:'interviews'}},
    {$project:{name:1,email:1,phone:1,active:1,isPlaced:{$ifNull:['$placed',false]},placedAt:1,permissions:1,createdAt:1,lastLogin:1,totalInterviews:{$size:'$interviews'},selected:{$size:{$filter:{input:'$interviews',as:'i',cond:{$in:['$$i.status',['Selected','Placed']]}}}},placed:{$size:{$filter:{input:'$interviews',as:'i',cond:{$eq:['$$i.status','Placed']}}}},inProgress:{$size:{$filter:{input:'$interviews',as:'i',cond:{$eq:['$$i.status','In Progress']}}}},scheduled:{$size:{$filter:{input:'$interviews',as:'i',cond:{$eq:['$$i.status','Scheduled']}}}},lastInterview:{$max:'$interviews.interviewDate'}}},
    {$sort:{totalInterviews:-1,name:1}}
  ]);
  res.json(candidates);
}catch(e){next(e);}});
router.get('/users',async(req,res,next)=>{try{res.json(await User.find(req.query.internal==='true'?{role:{$in:['admin','staff']}}:{}).select('-password').sort({createdAt:-1}).lean());}catch(e){next(e);}});
router.post('/staff',async(req,res,next)=>{try{res.status(201).json(await createStaff(req.body));}catch(e){e.code===11000?res.status(409).json({message:'Email already exists'}):next(e);}});
router.patch('/users/:id',async(req,res,next)=>{try{const target=await User.findById(req.params.id);if(!target)return res.status(404).json({message:'User not found'});if(String(target._id)===String(req.user._id)&&req.body.active===false)return res.status(400).json({message:'You cannot deactivate your own admin account.'});if(typeof req.body.active==='boolean')target.active=req.body.active;let placementChanged=false;if(target.role==='user'&&typeof req.body.placed==='boolean'&&Boolean(target.placed)!==req.body.placed){target.placed=req.body.placed;target.placedAt=req.body.placed?new Date():undefined;placementChanged=true;}if(target.role!=='admin' && typeof req.body.permissions?.questions==='boolean')target.permissions.questions=req.body.permissions.questions;if(target.role==='staff'&&req.body.permissions){for(const key of ['dashboard','interviews','createInterview','exportInterviews','selfAssign','googleSheet'])if(typeof req.body.permissions[key]==='boolean')target.permissions[key]=req.body.permissions[key];if(['today','all'].includes(req.body.permissions.googleSheetScope))target.permissions.googleSheetScope=req.body.permissions.googleSheetScope;}await target.save();invalidateAnalyticsCache();if(placementChanged){await AuditLog.create({user:req.user._id,action:'UPDATE',resource:'placement',details:{candidateId:target._id,candidateName:target.name,placed:target.placed},ip:req.ip});}const user=target.toObject();delete user.password;res.json(user);}catch(e){next(e);}});
router.delete('/candidates/:id',async(req,res,next)=>{
  try {res.json(await deleteCandidate({id:req.params.id,adminId:req.user._id,ip:req.ip}))}
  catch(error){next(error)}
});
router.delete('/staff/:id',async(req,res,next)=>{try{res.json(await deleteStaff({id:req.params.id,adminId:req.user._id,ip:req.ip}));}catch(error){next(error)}});
router.get('/audit',async(req,res,next)=>{try{
  const filter={};
  const action=String(req.query.action||'').toUpperCase();
  if(['EXPORT','IMPORT','CREATE','UPDATE','DELETE'].includes(action))filter.action=action;
  const search=String(req.query.search||'').trim();
  if(search){
    const regex=new RegExp(escapeSearchRegex(search),'i');
    const matchedUsers=await User.find({$or:[{name:regex},{email:regex}]}).select('_id').lean();
    const userIds=matchedUsers.map(u=>u._id);
    filter.$or=[
      ...(userIds.length?[{user:{$in:userIds}}]:[]),
      {'details.candidate':regex},
      {'details.candidateName':regex},
      {'details.file':regex},
      {'details.event':regex},
      {resource:regex},
      {action:regex},
      {ip:regex},
    ];
  }
  if(req.query.page===undefined)return res.json(await AuditLog.find(filter).populate('user','name email role').sort({createdAt:-1,_id:-1}).limit(100).lean());
  const {page,limit}=pagination(req.query);
  const {offset,...meta}=pageMeta(await AuditLog.countDocuments(filter),page,limit);
  const items=await AuditLog.find(filter).populate('user','name email role').sort({createdAt:-1,_id:-1}).skip(offset).limit(limit).lean();
  res.json({...meta,items});
}catch(e){next(e);}});
export default router;
