import Interview from '../models/Interview.js';
import User from '../models/User.js';
import SheetInterview from '../models/QuestionSheetInterview.js';
import GoogleSheetAssignment from '../models/GoogleSheetAssignment.js';
import { readSheet } from '../routes/googleSheet.js';
import { invalidateAnalyticsCache } from '../routes/admin.js';
import { sheetRevision } from './sheetEdits.js';
import { parseInterviewDate } from '../utils/interviewDate.js';

const clean = (value) => String(value ?? '').trim();

function pick(row, ...names) {
  for (const name of names) {
    const key = Object.keys(row).find(
      (header) => header.trim().toLowerCase() === name.toLowerCase(),
    );
    if (key && clean(row[key])) return clean(row[key]);
  }
  return '';
}

export function normalizeSyncTime(value) {
  const text = clean(value).toUpperCase();
  if (!text) return '';
  const match = text.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/);
  if (!match) return text;
  let hour = Number(match[1]);
  const minute = match[2];
  const period = match[3];
  if (period === 'AM' && hour === 12) hour = 0;
  if (period === 'PM' && hour < 12) hour += 12;
  return `${String(hour).padStart(2, '0')}:${minute}`;
}

export function normalizeSyncDateKey(value) {
  const date = value instanceof Date ? value : parseInterviewDate(value);
  if (!date || Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function isValidFormInterviewDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return false;
  const year = date.getFullYear();
  return year >= 1990 && year <= 2100;
}

export function parseSheetRowNumber(updatedRange) {
  const match = String(updatedRange || '').match(/![A-Z]+(\d+)/i);
  return match ? Number(match[1]) : undefined;
}

/**
 * Deterministic key used for duplicate-free sync in both directions
 * (SmartHire App -> Sheet and Google Form -> Sheet -> MongoDB).
 */
export function buildInterviewSyncKey(item = {}) {
  const email = clean(item.candidateEmail).toLowerCase();
  const dateKey = normalizeSyncDateKey(item.interviewDate);
  const timeKey = normalizeSyncTime(item.interviewTime);
  const company = clean(item.companyName).toLowerCase();
  return [email, dateKey, timeKey, company].join('|');
}

export function planSheetSyncAction({ syncKey, existingBySyncKey, legacyByKey }) {
  if (existingBySyncKey.has(syncKey)) {
    // Already present in DB (either active OR soft-deleted). Never duplicate or resurrect.
    return { action: 'skip', reason: 'exists' };
  }
  if (legacyByKey.has(syncKey)) {
    return { action: 'backfill', id: legacyByKey.get(syncKey) };
  }
  return { action: 'insert' };
}

const VALID_STATUSES = ['Scheduled', 'In Progress', 'Selected', 'Placed', 'Rejected', 'On Hold'];
let syncRunning = false;

export async function syncInterviewsFromSheet() {
  if (process.env.GOOGLE_SHEETS_ENABLED === 'false') {
    return { skipped: true, inserted: 0, backfilled: 0, invalid: 0, existing: 0 };
  }
  if (syncRunning) {
    return { skipped: true, busy: true, inserted: 0, backfilled: 0, invalid: 0, existing: 0 };
  }
  syncRunning = true;
  try {
    const { rows, spreadsheetId } = await readSheet();
    if (!rows.length) {
      return { inserted: 0, backfilled: 0, invalid: 0, existing: 0 };
    }

    const candidates = [];
    let invalid = 0;

    for (const row of rows) {
      const candidateName = pick(row, 'Candidate Name');
      const candidateEmail = pick(row, 'Candidate Email ID', 'Candidate Email').toLowerCase();
      const rawDate = pick(row, 'Interview Date');
      const interviewDate = parseInterviewDate(rawDate);
      if (!candidateName || !candidateEmail || !isValidFormInterviewDate(interviewDate)) {
        invalid++;
        continue;
      }
      const interviewTime = pick(row, 'Interview Time') || '00:00';
      const companyName = pick(row, 'Company Name') || 'Not specified';
      const round = pick(row, 'No. of Rounds', 'Interview Round', 'Round');
      const rawStatus = pick(row, 'Interview Status', 'Status');
      const status = VALID_STATUSES.includes(rawStatus) ? rawStatus : 'Scheduled';
      const syncKey = buildInterviewSyncKey({
        candidateEmail,
        interviewDate,
        interviewTime,
        companyName,
      });

      candidates.push({
        syncKey,
        sheetRow: row.__row,
        sheetRevision: sheetRevision(row),
        candidateName,
        candidateEmail,
        candidateMobile: pick(row, 'Candidate Mobile No.', 'Candidate Mobile No', 'Candidate Mobile'),
        interviewDate,
        interviewTime,
        technology: pick(row, 'Technology', 'Domain') || 'Other',
        companyName,
        hrName: pick(row, 'HR Name', 'HR Name ') || 'Not provided',
        hrEmail: pick(row, 'HR Email').toLowerCase(),
        hrMobile: pick(row, 'HR Mobile No', 'HR Mobile No.', 'HR Mobile'),
        rounds: round ? [round] : [],
        status,
        selectedCompanyName: pick(row, 'Selected Company Name', 'Selected Company'),
        remarks: pick(row, 'Remarks'),
      });
    }

    if (!candidates.length) {
      return { inserted: 0, backfilled: 0, invalid, existing: 0 };
    }

    const emails = [...new Set(candidates.map((c) => c.candidateEmail))];
    const existingDocs = await Interview.find({ candidateEmail: { $in: emails } })
      .select('_id syncKey candidateEmail interviewDate interviewTime companyName')
      .lean();

    const existingBySyncKey = new Set();
    const legacyByKey = new Map();
    for (const doc of existingDocs) {
      if (doc.syncKey) {
        existingBySyncKey.add(doc.syncKey);
      } else {
        const legacyKey = buildInterviewSyncKey(doc);
        if (!legacyByKey.has(legacyKey)) legacyByKey.set(legacyKey, doc._id);
      }
    }

    const fallbackAdmin = await User.findOne({ role: 'admin', active: true }).select('_id').lean();
    const matchedUsers = await User.find({ email: { $in: emails } }).select('_id email').lean();
    const ownerByEmail = new Map(matchedUsers.map((u) => [u.email.toLowerCase(), u._id]));
    const defaultOwner = fallbackAdmin?._id || matchedUsers[0]?._id;
    if (!defaultOwner) {
      return { inserted: 0, backfilled: 0, invalid, existing: existingBySyncKey.size, skipped: true };
    }

    const now = new Date();
    const seenInBatch = new Set();
    const operations = [];
    let inserted = 0;
    let backfilled = 0;
    let existing = 0;

    const sheetRows = candidates.map((c) => c.sheetRow);
    const [assignments, questionDocs] = await Promise.all([
      GoogleSheetAssignment.find({ spreadsheetId, sheetRow: { $in: sheetRows } })
        .select('sheetRow assignedStaff')
        .lean(),
      SheetInterview.find({
        $or: [
          { 'questions.0': { $exists: true } },
          { 'sheetQuestions.0': { $exists: true } },
        ],
      })
        .select('spreadsheetId sheetRow candidateEmail interviewDate interviewTime companyName questions sheetQuestions')
        .lean(),
    ]);

    const assignedByRow = new Map(
      assignments.map((a) => [a.sheetRow, a.assignedStaff || []]),
    );
    const questionsByRow = new Map();
    const questionsByKey = new Map();
    for (const qDoc of questionDocs) {
      const entry = {
        questions: (qDoc.questions || []).filter(Boolean),
        sheetQuestions: (qDoc.sheetQuestions || []).filter(Boolean),
      };
      if (qDoc.spreadsheetId === spreadsheetId && qDoc.sheetRow) {
        questionsByRow.set(qDoc.sheetRow, entry);
      }
      const qKey = buildInterviewSyncKey(qDoc);
      if (qKey) {
        const prev = questionsByKey.get(qKey);
        if (prev) {
          questionsByKey.set(qKey, {
            questions: [...new Set([...prev.questions, ...entry.questions])],
            sheetQuestions: [...new Set([...prev.sheetQuestions, ...entry.sheetQuestions])],
          });
        } else {
          questionsByKey.set(qKey, entry);
        }
      }
    }

    const legacyMergeOps = [];

    for (const item of candidates) {
      if (seenInBatch.has(item.syncKey)) {
        existing++;
        continue;
      }
      seenInBatch.add(item.syncKey);

      const assignedStaff = assignedByRow.get(item.sheetRow) || [];
      const rowQ = questionsByRow.get(item.sheetRow);
      const keyQ = questionsByKey.get(item.syncKey);
      const uploadedQuestions = [...new Set([...(rowQ?.questions || []), ...(keyQ?.questions || [])])];
      const sheetQuestions = [...new Set([...(rowQ?.sheetQuestions || []), ...(keyQ?.sheetQuestions || [])])];

      const plan = planSheetSyncAction({
        syncKey: item.syncKey,
        existingBySyncKey,
        legacyByKey,
      });

      if (plan.action === 'skip') {
        existing++;
        if (assignedStaff.length || uploadedQuestions.length || sheetQuestions.length) {
          const addToSet = {};
          if (assignedStaff.length) addToSet.assignedStaff = { $each: assignedStaff };
          if (uploadedQuestions.length) addToSet.questions = { $each: uploadedQuestions };
          if (sheetQuestions.length) addToSet.sheetQuestions = { $each: sheetQuestions };
          legacyMergeOps.push({
            updateOne: {
              filter: { syncKey: item.syncKey },
              update: { $addToSet: addToSet },
            },
          });
        }
        continue;
      }

      if (plan.action === 'backfill') {
        backfilled++;
        existingBySyncKey.add(item.syncKey);
        const addToSet = {};
        if (assignedStaff.length) addToSet.assignedStaff = { $each: assignedStaff };
        if (uploadedQuestions.length) addToSet.questions = { $each: uploadedQuestions };
        if (sheetQuestions.length) addToSet.sheetQuestions = { $each: sheetQuestions };
        operations.push({
          updateOne: {
            filter: { _id: plan.id, syncKey: { $exists: false } },
            update: {
              $set: {
                syncKey: item.syncKey,
                sheetRow: item.sheetRow,
                sheetRevision: item.sheetRevision,
                sheetSyncedAt: now,
              },
              ...(Object.keys(addToSet).length ? { $addToSet: addToSet } : {}),
            },
          },
        });
        continue;
      }

      inserted++;
      existingBySyncKey.add(item.syncKey);
      const owner = ownerByEmail.get(item.candidateEmail) || defaultOwner;
      operations.push({
        updateOne: {
          filter: { syncKey: item.syncKey },
          upsert: true,
          update: {
            $setOnInsert: {
              owner,
              assignedStaff,
              supportRequestStatus: 'None',
              candidateName: item.candidateName,
              candidateEmail: item.candidateEmail,
              candidateMobile: item.candidateMobile,
              interviewDate: item.interviewDate,
              interviewTime: item.interviewTime,
              technology: item.technology,
              companyName: item.companyName,
              hrName: item.hrName,
              hrEmail: item.hrEmail,
              hrMobile: item.hrMobile,
              rounds: item.rounds,
              status: item.status,
              ...(uploadedQuestions.length ? { questions: uploadedQuestions } : {}),
              ...(sheetQuestions.length ? { sheetQuestions } : {}),
              ...(item.selectedCompanyName ? { selectedCompanyName: item.selectedCompanyName } : {}),
              ...(item.remarks ? { remarks: item.remarks } : {}),
              source: 'google-sheet',
              syncKey: item.syncKey,
              sheetRow: item.sheetRow,
              sheetRevision: item.sheetRevision,
              sheetSyncedAt: now,
              deleted: false,
              createdAt: now,
              updatedAt: now,
            },
          },
        },
      });
    }

    const allOps = [...operations, ...legacyMergeOps];
    for (let offset = 0; offset < allOps.length; offset += 500) {
      await Interview.collection.bulkWrite(allOps.slice(offset, offset + 500), { ordered: false });
    }

    if (inserted || backfilled || legacyMergeOps.length) {
      invalidateAnalyticsCache();
    }
    return { inserted, backfilled, existing, invalid, mergedMetadata: legacyMergeOps.length };
  } finally {
    syncRunning = false;
  }
}

export function startInterviewSheetSync() {
  if (process.env.GOOGLE_SHEETS_ENABLED === 'false') return;
  const initialDelayMs = Math.max(0, Number(process.env.INTERVIEW_SYNC_DELAY_MS) || 30000);
  const intervalMs = Math.max(30000, Number(process.env.INTERVIEW_SYNC_INTERVAL_MS) || 180000);
  async function run() {
    try {
      const result = await syncInterviewsFromSheet();
      if (result.inserted || result.backfilled) {
        console.log(
          `✅ Interview Sheet sync: +${result.inserted} new, ${result.backfilled} linked, ${result.invalid} skipped`,
        );
      }
    } catch (error) {
      console.error('Interview sheet sync failed:', error.message);
    } finally {
      setTimeout(run, intervalMs).unref();
    }
  }
  // Stagger initial run so both Sheet sync workers do not spike memory simultaneously at boot.
  setTimeout(run, initialDelayMs).unref();
}
