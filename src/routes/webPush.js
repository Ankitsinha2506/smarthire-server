import express from 'express';
import mongoose from 'mongoose';
import {sendNotification} from 'web-push';
import {auth, allow, permit} from '../middleware/auth.js';
import Interview from '../models/Interview.js';
import {getNormalizedSheetItems} from './googleSheet.js';

const Subscription = mongoose.model('BrowserSubscription', new mongoose.Schema({
  endpoint: {type: String, unique: true}, keys: {p256dh: String, auth: String},
  user: {type: mongoose.Schema.Types.ObjectId, ref: 'User'}, lastInterview: String, lastRow: Number
}));
const router = express.Router();
router.use(auth, allow('admin','staff'), permit('interviews'));
const configured = () => process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT;
router.get('/key', (_, res) => res.json({publicKey: configured() ? process.env.VAPID_PUBLIC_KEY : null}));

function validEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      /^(fcm\.googleapis\.com|(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)*push\.apple\.com|(?:[a-z0-9-]+\.)*notify\.windows\.com)$/.test(url.hostname);
  } catch { return false; }
}
function canReadSheet(user) {
  return process.env.GOOGLE_SHEETS_ENABLED !== 'false' && (user.role === 'admin' || user.permissions?.googleSheet !== false);
}
async function latestRow(user) {
  const sheet = await getNormalizedSheetItems(user);
  return sheet.items.reduce((max,item) => Math.max(max,item.sheetRow),0);
}
router.post('/', async (req,res,next) => {
  try {
    const {endpoint,keys} = req.body;
    if (!configured()) return res.status(503).json({message:'Browser push is not configured.'});
    if (!validEndpoint(endpoint) || !/^[\w-]{87}$/.test(keys?.p256dh) || !/^[\w-]{22}$/.test(keys?.auth)) return res.status(400).json({message:'Unsupported browser subscription.'});
    const last = await Interview.findOne().sort({_id:-1}).select('_id');
    const lastRow = canReadSheet(req.user) ? await latestRow(req.user) : null;
    await Subscription.findOneAndUpdate({endpoint},{endpoint,keys,user:req.user._id,lastInterview:last?.id || '',lastRow},{upsert:true});
    res.sendStatus(204);
  } catch(error) {next(error)}
});

export function startWebPushWorker() {
  if (!configured()) return;
  async function poll() {
    try {
      const subscriptions = await Subscription.find().populate('user','role active permissions');
      // PERF-01: Hoist latest interview query outside the subscriber loop to eliminate N+1 queries.
      const latest = subscriptions.length ? await Interview.findOne().sort({_id:-1}).select('_id') : null;
      const rows = new Map();
      for (const sub of subscriptions) {
        try {
          const user = sub.user;
          if (!user?.active || !['admin','staff'].includes(user.role) || (user.role==='staff' && user.permissions?.interviews===false)) {await sub.deleteOne(); continue;}
          let row = null;
          if (canReadSheet(user)) {
            const scope = user.role==='admin'?'all':user.permissions?.googleSheetScope || 'today';
            try {
              if (!rows.has(scope)) rows.set(scope,await latestRow(user));
              row = rows.get(scope);
            } catch {console.error('Browser alerts could not read the linked sheet.')}
          }
          if ((latest && latest.id > sub.lastInterview) || (row !== null && sub.lastRow != null && row > sub.lastRow)) {
            await sendNotification({endpoint:sub.endpoint,keys:{auth:sub.keys.auth,p256dh:sub.keys.p256dh}},'New interview entries are available.',{
              TTL:3600, timeout:10000, vapidDetails:{subject:process.env.VAPID_SUBJECT,publicKey:process.env.VAPID_PUBLIC_KEY,privateKey:process.env.VAPID_PRIVATE_KEY}
            });
          }
          if (latest) sub.lastInterview = latest.id;
          if (row !== null || !canReadSheet(user)) sub.lastRow = row;
          if (sub.isModified()) await sub.save();
        } catch(error) {
          if ([404,410].includes(error.statusCode)) await sub.deleteOne();
          else console.error('Browser alert delivery failed.',error.statusCode || error.name);
        }
      }
    } catch {console.error('Browser alert subscriptions could not be refreshed.')}
    finally {setTimeout(poll,30000).unref();}
  }
  void poll();
}
export default router;
