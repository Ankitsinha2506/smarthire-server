import SupportNotice from '../models/SupportNotification.js';
import express from 'express';
import Interview from '../models/Interview.js';
import State from '../models/InterviewNotificationState.js';
import {auth, allow} from '../middleware/auth.js';
import {getNormalizedSheetItems} from './googleSheet.js';
import {reconcileNotifications} from '../services/interviewNotifications.js';

const router = express.Router();
router.use(auth, allow('admin', 'staff'));
const permitted = user => user.role === 'admin' || user.permissions?.interviews !== false;

async function refresh(user, source, items, scope) {
  const keys = items.map(item => String(item._id));
  // Optimistic concurrency prevents another tab's refresh or read action from
  // being overwritten. The unique index also protects first-time initialization.
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await State.findOne({user: user._id, source});
    const next = reconcileNotifications(state, keys, scope);
    try {
      if (state) {
        if (state.scope !== next.scope || state.known.length !== next.known.length || state.unread.length !== next.unread.length) {
          Object.assign(state, next); await state.save();
        }
      }
      else await State.create({user: user._id, source, ...next});
      const unread = new Set(next.unread);
      return items.filter(item => unread.has(String(item._id))).map(item => ({
        _id: String(item._id), source, candidateName: item.candidateName,
        interviewDate: item.interviewDate, interviewTime: item.interviewTime,
        technology: item.technology, companyName: item.companyName
      })).reverse();
    } catch (error) {
      if (error.name !== 'VersionError' && error.code !== 11000) throw error;
    }
  }
  throw Object.assign(new Error('Notifications are busy. Please retry.'), {status: 409});
}

const NOTIF_CACHE_TTL_MS = 30000;
const notifCache = new Map();

router.get('/', async (req, res, next) => {
  try {
    if (!permitted(req.user)) return res.json({count: 0, items: []});
    const cacheKey = `${req.user._id}:${req.user.role}:${req.user.permissions?.googleSheetScope || 'today'}`;
    const cached = notifCache.get(cacheKey);
    if (cached && Date.now() - cached.at < NOTIF_CACHE_TTL_MS) return res.json(cached.payload);
    const records = await Interview.find({deleted:{$ne:true}}).select('candidateName interviewDate interviewTime technology companyName').sort({_id: 1}).lean();
    let items = await refresh(req.user, 'database', records, 'all');
    let warning;
    const sheetEnabled = process.env.GOOGLE_SHEETS_ENABLED !== 'false';
    if (sheetEnabled && (req.user.role === 'admin' || req.user.permissions?.googleSheet !== false)) {
      try {
        const sheet = await getNormalizedSheetItems(req.user);
        sheet.items.sort((a, b) => a.sheetRow - b.sheetRow);
        items = [...items, ...await refresh(req.user, 'google-sheet', sheet.items, `${process.env.GOOGLE_SHEET_ID}:${process.env.GOOGLE_SHEET_RANGE}:${sheet.scope}`)];
      } catch {warning = 'Google Sheet notifications could not be refreshed.'}
    }
    const support = await SupportNotice.find({staff:req.user._id, cancelled:false, readAt:null, dueAt:{$lte:new Date()}, 'details.start':{$gt:new Date()}}).sort({dueAt:-1}).limit(50).lean();
    items = [...support.map(item => ({_id:String(item._id),source:'support',kind:item.kind,...item.details,interviewDate:item.details.start,interviewTime:new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false}).format(item.details.start)})), ...items];
    const payload = {count: items.length, items: items.slice(0, 50), warning};
    if (notifCache.size >= 50) notifCache.delete(notifCache.keys().next().value);
    notifCache.set(cacheKey, {at: Date.now(), payload});
    res.json(payload);
  } catch (error) {next(error)}
});

router.patch('/read-all', async (req, res, next) => {
  try {
    await Promise.all([
      State.updateMany(
        {user: req.user._id, source: {$in: ['database', 'google-sheet']}},
        {$set: {unread: []}, $inc: {__v: 1}},
      ),
      SupportNotice.updateMany(
        {staff: req.user._id, cancelled: false, readAt: null},
        {$set: {readAt: new Date()}},
      ),
    ]);
    notifCache.clear();
    res.json({ok: true});
  } catch (error) {next(error)}
});

router.patch('/read', async (req, res, next) => {
  try {
    const {source, ids} = req.body;
    if (!['database', 'google-sheet', 'support'].includes(source) || !Array.isArray(ids) || ids.length > 50 || ids.some(id => typeof id !== 'string')) {
      return res.status(400).json({message: 'Invalid notification selection'});
    }
    if(source === 'support') {
      if(ids.some(id => !/^[a-f0-9]{24}$/i.test(id))) return res.status(400).json({message:'Invalid notification selection'});
      await SupportNotice.updateMany({_id:{$in:ids},staff:req.user._id},{$set:{readAt:new Date()}});
      notifCache.clear();
      return res.json({ok:true});
    }
    // Only acknowledge displayed IDs, so arrivals during this request stay unread.
    await State.updateOne({user: req.user._id, source}, {$pull: {unread: {$in: ids}}, $inc: {__v: 1}});
    notifCache.clear();
    res.json({ok: true});
  } catch (error) {next(error)}
});
export default router;
