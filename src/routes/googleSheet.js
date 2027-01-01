import {
  syncSupportNotifications,
  processSupportNotifications,
} from "../services/supportNotifications.js";
import { pagination, pageMeta } from "../utils/pagination.js";
import express from "express";
import { google } from "googleapis";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { auth, allow, permit } from "../middleware/auth.js";
import GoogleSheetAssignment from "../models/GoogleSheetAssignment.js";
import AuditLog from "../models/AuditLog.js";
import User from "../models/User.js";
import Interview from "../models/Interview.js";
import { sheetRevision, editSheetResponse } from "../services/sheetEdits.js";

const router = express.Router();
router.use(auth, allow("admin", "staff"), permit("googleSheet"));

import {
  parseInterviewDate as parseDate,
  sheetDate,
} from "../utils/interviewDate.js";
const IST_DAY_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const istDayKey = (date) => (date instanceof Date && !Number.isNaN(date.getTime()) ? IST_DAY_FMT.format(date) : "");
function isToday(value) {
  const date = parseDate(value);
  return Boolean(date && istDayKey(date) === istDayKey(new Date()));
}
function isTomorrow(value) {
  const date = parseDate(value);
  if (!date) return false;
  const tomorrow = new Date(Date.now() + 86400000);
  return istDayKey(date) === istDayKey(tomorrow);
}
const credentialPath = fileURLToPath(
  new URL("../config/google-service-account.json", import.meta.url),
);

async function sheetAuth() {
  try {
    const credentials = JSON.parse(await readFile(credentialPath, "utf8"));
    if (!credentials.client_email || !credentials.private_key)
      throw new Error(
        "Service account JSON is missing client_email or private_key",
      );
    return new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (
      !process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ||
      !process.env.GOOGLE_PRIVATE_KEY
    )
      throw Object.assign(
        new Error("Google Sheet service account is not configured"),
        { status: 503 },
      );
    return new google.auth.GoogleAuth({
      credentials: {
        client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        private_key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n"),
      },
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
  }
}

const clean = (value) => String(value ?? "").trim();
function pick(row, ...names) {
  for (const name of names) {
    const key = Object.keys(row).find(
      (header) => header.trim().toLowerCase() === name.toLowerCase(),
    );
    if (key && clean(row[key])) return clean(row[key]);
  }
  return "";
}
function normalizedDate(value) {
  const date = parseDate(value);
  return date && !Number.isNaN(date.getTime()) ? date : null;
}
function normalizedTime(value) {
  const text = clean(value).toUpperCase();
  if (!text) return "";
  const match = text.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/);
  if (!match) return text;
  let hour = Number(match[1]);
  const minute = match[2],
    period = match[3];
  if (period === "AM" && hour === 12) hour = 0;
  if (period === "PM" && hour < 12) hour += 12;
  return `${String(hour).padStart(2, "0")}:${minute}`;
}
function localDateKey(value) {
  const date = value instanceof Date ? value : parseDate(value);
  if (!date || Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
const SHEET_CACHE_TTL_MS = Math.max(0, Number(process.env.GOOGLE_SHEET_CACHE_TTL_MS ?? 60000));
let pendingRead;
let cachedSheet = null;
let cachedSheetAt = 0;
const normalizedBaseCache = new Map();

export function invalidateSheetCache() {
  cachedSheet = null;
  cachedSheetAt = 0;
  pendingRead = undefined;
  normalizedBaseCache.clear();
}

export function readSheet({ force = false } = {}) {
  if (!force && cachedSheet && Date.now() - cachedSheetAt < SHEET_CACHE_TTL_MS) {
    return Promise.resolve(cachedSheet);
  }
  if (!pendingRead) {
    pendingRead = fetchSheet()
      .then((data) => {
        cachedSheet = data;
        cachedSheetAt = Date.now();
        return data;
      })
      .finally(() => {
        pendingRead = null;
      });
  }
  return pendingRead;
}
async function fetchSheet() {
  if (process.env.GOOGLE_SHEETS_ENABLED === "false")
    return {
      spreadsheetId: process.env.GOOGLE_SHEET_ID || "disabled",
      headers: [],
      rows: [],
    };
  const spreadsheetId = process.env.GOOGLE_SHEET_ID,
    range = process.env.GOOGLE_SHEET_RANGE || "'Form Responses 1'!A:ZZ";
  if (!spreadsheetId) {
    throw Object.assign(
      new Error("GOOGLE_SHEET_ID is not configured"),
      { status: 503 },
    );
  }
  const sheets = google.sheets({ version: "v4", auth: await sheetAuth() }),
    result = await sheets.spreadsheets.values.get({ spreadsheetId, range });
  const [headers = [], ...values] = result.data.values || [];
  const rows = values
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row.some((value) => clean(value)))
    .map(({ row, index }) => ({
      __row: index + 2,
      ...Object.fromEntries(
        headers.map((header, column) => [
          clean(header || `Column ${column + 1}`),
          row[column] ?? "",
        ]),
      ),
    }));
  const tab = result.data.range.split("!").slice(0, -1).join("!");
  const deletions = await AuditLog.distinct("details.revision", {
    action: "DELETE",
    resource: "sheet-response",
    "details.spreadsheetId": spreadsheetId,
    "details.tab": tab,
  });
  const removed = new Set(deletions);
  return {
    spreadsheetId,
    headers: headers.map(String),
    rows: removed.size
      ? rows.filter((row) => !removed.has(sheetRevision(row)))
      : rows,
    range,
    resolvedRange: result.data.range,
    tab,
  };
}

const headerValue = (header, item) => {
  const key = clean(header)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  const values = {
    timestamp: () => new Date().toISOString(),
    candidatename: () => item.candidateName,
    candidateemailid: () => item.candidateEmail,
    candidateemail: () => item.candidateEmail,
    candidatemobileno: () => item.candidateMobile,
    candidatemobile: () => item.candidateMobile,
    interviewdate: () => "'" + sheetDate(item.interviewDate),
    interviewtime: () => item.interviewTime,
    technology: () => item.technology,
    companyname: () => item.companyName,
    hrname: () => item.hrName,
    hremail: () => item.hrEmail,
    hrmobileno: () => item.hrMobile,
    hrmobile: () => item.hrMobile,
    noofrounds: () => item.rounds?.[0] || "",
    interviewround: () => item.rounds?.[0] || "",
    interviewstatus: () => item.status,
    status: () => item.status,
    selectedcompanyname: () => item.selectedCompanyName || "",
    selectedcompany: () => item.selectedCompanyName || "",
    remarks: () => item.remarks || "",
    uploadyourresume: () => item.resume?.name || "",
    candidateintroduction: () => item.introduction?.name || "",
  };
  return values[key]?.() ?? "";
};

export async function appendInterviewToSheet(item) {
  if (process.env.GOOGLE_SHEETS_ENABLED === "false") return { skipped: true };
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const range = process.env.GOOGLE_SHEET_RANGE;
  if (!spreadsheetId || !range)
    throw Object.assign(
      new Error(
        "GOOGLE_SHEET_ID and GOOGLE_SHEET_RANGE are required to sync interview submissions",
      ),
      { status: 503 },
    );
  const sheets = google.sheets({ version: "v4", auth: await sheetAuth() });
  const headerResult = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range,
  });
  const headers = headerResult.data.values?.[0]?.map(String) || [];
  if (!headers.length)
    throw Object.assign(
      new Error("The configured Google Sheet must have a header row"),
      { status: 502 },
    );
  const result = await sheets.spreadsheets.values.append({
    spreadsheetId,
    range,
    valueInputOption: "USER_ENTERED",
    insertDataOption: "INSERT_ROWS",
    requestBody: {
      values: [headers.map((header) => headerValue(header, item))],
    },
  });
  invalidateSheetCache();
  return {
    updatedRange: result.data.updates?.updatedRange,
    updatedRows: result.data.updates?.updatedRows || 1,
  };
}

export async function getNormalizedSheetItems(
  user,
  query = {},
  forQuestionSync = false,
) {
  const scope =
    user.role === "admin"
      ? "all"
      : user.permissions?.googleSheetScope || "today";
  const cacheKey = `${scope}|${forQuestionSync ? "q" : "n"}`;
  let baseEntry = normalizedBaseCache.get(cacheKey);
  if (!baseEntry || Date.now() - baseEntry.at >= SHEET_CACHE_TTL_MS) {
    const { spreadsheetId, tab, rows } = await readSheet();
    const assignments = await GoogleSheetAssignment.find({
      spreadsheetId,
      sheetRow: { $in: rows.map((row) => row.__row) },
    })
      .populate("assignedStaff", "name email phone")
      .lean();
    const assignmentByRow = new Map(
      assignments.map((item) => [item.sheetRow, item.assignedStaff || []]),
    );
    let baseItems = rows
      .map((row) => ({
        ...(forQuestionSync
          ? {
              timestamp: pick(row, "Timestamp"),
              sheetQuestions: pick(
                row,
                "Questions",
                "Interview Questions",
                "Questions Asked",
              ),
            }
          : {}),
        _id: `sheet-${row.__row}`,
        revision: sheetRevision(row),
        source: "google-sheet",
        sheetRow: row.__row,
        candidateName: pick(row, "Candidate Name"),
        candidateEmail: pick(row, "Candidate Email ID", "Candidate Email"),
        candidateMobile: pick(
          row,
          "Candidate Mobile No.",
          "Candidate Mobile No",
          "Candidate Mobile",
        ),
        interviewDate: normalizedDate(pick(row, "Interview Date")),
        interviewDateKey: localDateKey(
          normalizedDate(pick(row, "Interview Date")),
        ),
        interviewTime: pick(row, "Interview Time"),
        technology: pick(row, "Technology"),
        companyName: pick(row, "Company Name"),
        hrName: pick(row, "HR Name", "HR Name "),
        hrEmail: pick(row, "HR Email"),
        hrMobile: pick(row, "HR Mobile No", "HR Mobile No.", "HR Mobile"),
        rounds: [pick(row, "No. of Rounds", "Interview Round")].filter(Boolean),
        status: pick(row, "Interview Status", "Status") || "Scheduled",
        selectedCompanyName: pick(row, "Selected Company Name"),
        remarks: pick(row, "Remarks"),
        resumeUrl: pick(row, "Upload your Resume"),
        introductionUrl: pick(row, "Candidate Introduction"),
        assignedStaff: assignmentByRow.get(row.__row) || [],
      }))
      .filter((item) => item.candidateName);
    const emails = [
      ...new Set(
        baseItems
          .map((item) => clean(item.candidateEmail).toLowerCase())
          .filter(Boolean),
      ),
    ];
    const mirroredQuestions = new Map();
    if (emails.length) {
      const databaseItems = await Interview.find({
        candidateEmail: { $in: emails },
      })
        .select("candidateEmail interviewDate interviewTime companyName syncKey sheetRevision")
        .lean();
      const duplicateKey = (item) =>
        [
          clean(item.candidateEmail).toLowerCase(),
          localDateKey(item.interviewDate),
          normalizedTime(item.interviewTime || "00:00"),
          clean(item.companyName || "Not specified").toLowerCase(),
        ].join("|");
      const databaseKeys = new Set(databaseItems.map(duplicateKey));
      const databaseSyncKeys = new Set(databaseItems.map((d) => d.syncKey).filter(Boolean));
      const databaseRevisions = new Set(databaseItems.map((d) => d.sheetRevision).filter(Boolean));
      if (forQuestionSync) {
        const byKey = new Map();
        for (const record of databaseItems) {
          const key = duplicateKey(record);
          byKey.set(key, byKey.has(key) ? null : String(record._id));
        }
        for (const item of baseItems) {
          const id = byKey.get(duplicateKey(item));
          if (!id || !item.sheetQuestions) continue;
          const questions = mirroredQuestions.get(id) || new Set();
          for (const line of item.sheetQuestions.split(/\r?\n/))
            if (line.trim()) questions.add(line.trim());
          mirroredQuestions.set(id, questions);
        }
      }
      baseItems = baseItems.filter((item) => {
        const key = duplicateKey(item);
        if (databaseKeys.has(key)) return false;
        if (databaseSyncKeys.has(key)) return false;
        if (item.revision && databaseRevisions.has(item.revision)) return false;
        return true;
      });
    }
    baseEntry = { at: Date.now(), items: baseItems, spreadsheetId, tab, mirroredQuestions };
    normalizedBaseCache.set(cacheKey, baseEntry);
  }
  const { spreadsheetId, tab, mirroredQuestions } = baseEntry;
  let items = baseEntry.items;
  if (scope === "today")
    items = items.filter((item) =>
      query.upcoming === "tomorrow"
        ? isTomorrow(item.interviewDate)
        : isToday(item.interviewDate),
    );
  if (query.from) {
    const from = new Date(query.from);
    from.setHours(0, 0, 0, 0);
    items = items.filter(
      (item) => item.interviewDate && item.interviewDate >= from,
    );
  }
  if (query.to) {
    const to = new Date(query.to);
    to.setHours(23, 59, 59, 999);
    items = items.filter(
      (item) => item.interviewDate && item.interviewDate <= to,
    );
  }
  if (query.status)
    items = items.filter((item) => item.status === query.status);
  if (query.technology)
    items = items.filter((item) => item.technology === query.technology);
  if (query.search) {
    const search = clean(query.search).toLowerCase();
    items = items.filter((item) =>
      [
        item.candidateName,
        item.candidateEmail,
        item.candidateMobile,
        item.companyName,
        item.technology,
        item.hrName,
      ].some((value) => clean(value).toLowerCase().includes(search)),
    );
  }
  items.sort(
    (a, b) =>
      (b.interviewDate?.getTime() || 0) - (a.interviewDate?.getTime() || 0),
  );
  return {
    items,
    total: items.length,
    scope,
    ...(forQuestionSync ? { spreadsheetId, tab, mirroredQuestions } : {}),
  };
}

router.get("/normalized", async (req, res, next) => {
  try {
    res.json(await getNormalizedSheetItems(req.user, req.query));
  } catch (e) {
    if (e.code === 403 || e.code === 404) e.status = 502;
    next(e);
  }
});

router.delete("/:row", allow("admin"), async (req, res, next) => {
  try {
    const sheetRow = Number(req.params.row);
    if (!Number.isSafeInteger(sheetRow) || sheetRow < 2)
      return res.status(400).json({ message: "Invalid response row." });
    const { rows, spreadsheetId, tab } = await fetchSheet();
    const row = rows.find((item) => item.__row === sheetRow);
    if (!row)
      return res
        .status(404)
        .json({ message: "This response is no longer in the workspace." });
    const revision = sheetRevision(row);
    if (req.body?.revision !== revision)
      return res
        .status(409)
        .json({
          message:
            "The response changed. Refresh and review it before deleting.",
        });
    await AuditLog.create({
      user: req.user._id,
      action: "DELETE",
      resource: "sheet-response",
      ip: req.ip,
      details: {
        spreadsheetId,
        tab,
        sheetRow,
        revision,
        candidate: pick(row, "Candidate Name"),
      },
    });
    invalidateSheetCache();
    res.sendStatus(204);
  } catch (error) {
    next(error);
  }
});

router.patch("/:row", allow("admin"), async (req, res, next) => {
  try {
    const result = await editSheetResponse({
      sheetRow: Number(req.params.row),
      revision: req.body.revision,
      changes: req.body.changes,
      read: fetchSheet,
      write: async (payload) => {
        const sheets = google.sheets({
          version: "v4",
          auth: await sheetAuth(),
        });
        await sheets.spreadsheets.values.batchUpdate(payload);
        invalidateSheetCache();
      },
      audit: (details) =>
        AuditLog.create({
          user: req.user._id,
          action: "UPDATE",
          details: { ...details, source: "google-sheet" },
          ip: req.ip,
        }),
    });
    res.json(result);
  } catch (e) {
    if (e.code === 403 || e.code === 404) {
      e.status = 502;
      e.message =
        "Could not update the Google Sheet. Check that the connected service account has Editor access.";
    }
    next(e);
  }
});

router.patch("/:row/assignment", async (req, res, next) => {
  try {
    const sheetRow = Number(req.params.row);
    if (!Number.isInteger(sheetRow) || sheetRow < 2)
      return res.status(400).json({ message: "Invalid Google Sheet row" });
    const { spreadsheetId, rows } = await readSheet();
    const sourceRow = rows.find((row) => row.__row === sheetRow);
    if (!sourceRow)
      return res.status(404).json({ message: "Google response was not found" });
    let assignment = await GoogleSheetAssignment.findOne({
      spreadsheetId,
      sheetRow,
    });
    if (!assignment)
      assignment = new GoogleSheetAssignment({
        spreadsheetId,
        sheetRow,
        assignedStaff: [],
      });
    if (req.user.role === "admin") {
      const requested = Array.isArray(req.body.assignedStaff)
        ? req.body.assignedStaff
        : [];
      const validStaff = await User.find({
        _id: { $in: requested },
        role: "staff",
        active: true,
      })
        .select("_id")
        .lean();
      assignment.assignedStaff = validStaff.map((member) => member._id);
    } else {
      if (req.user.permissions?.selfAssign === false)
        return res
          .status(403)
          .json({ message: "Your staff account cannot self-assign support" });
      const ownId = String(req.user._id),
        already = assignment.assignedStaff.some((id) => String(id) === ownId);
      if (req.body.assigned === false && already)
        assignment.assignedStaff = assignment.assignedStaff.filter(
          (id) => String(id) !== ownId,
        );
      if (req.body.assigned !== false && !already)
        assignment.assignedStaff.push(req.user._id);
    }
    assignment.updatedBy = req.user._id;
    await assignment.save();
    await AuditLog.create({
      user: req.user._id,
      action: "UPDATE",
      details: {
        candidate: pick(sourceRow, "Candidate Name"),
        googleSheetRow: sheetRow,
        fields: ["assignedStaff"],
      },
      ip: req.ip,
    });
    await assignment.populate("assignedStaff", "name email phone");
    const normalized = await getNormalizedSheetItems({ role: "admin" });
    const item = normalized.items.find((item) => item.sheetRow === sheetRow);
    if (item)
      await syncSupportNotifications(
        item,
        `sheet:${spreadsheetId}:${sheetRow}`,
      );
    void processSupportNotifications().catch((error) =>
      console.error("Support notifications:", error.message),
    );
    res.json({ sheetRow, assignedStaff: assignment.assignedStaff });
  } catch (e) {
    next(e);
  }
});

router.get("/", async (req, res, next) => {
  try {
    const data = await readSheet(),
      spreadsheetId = data.spreadsheetId;
    // Staff access to question text is resolved by assignment in the questions API.
    const headers =
      req.user.role === "admin"
        ? data.headers
        : data.headers.filter(
            (header) =>
              !["questions", "interview questions", "questions asked"].includes(
                clean(header).toLowerCase(),
              ),
          );
    const rows =
      req.user.role === "admin"
        ? data.rows
        : data.rows.map((row) =>
            Object.fromEntries(
              ["__row", ...headers.map(clean)].map((key) => [key, row[key]]),
            ),
          );

    const dateHeader =
      headers.find((header) =>
        /^\s*interview\s*date\s*$/i.test(String(header)),
      ) || headers.find((header) => header.trim().toLowerCase() === "date");
    const scope =
      req.user.role === "admin"
        ? "all"
        : req.user.permissions?.googleSheetScope || "today";
    const scoped =
      scope === "today" ? rows.filter((row) => isToday(row[dateHeader])) : rows;
    const visible = scoped.map((row) =>
      dateHeader
        ? {
            ...row,
            [dateHeader]: sheetDate(row[dateHeader]) || row[dateHeader],
          }
        : row,
    );
    const search = clean(req.query.search).toLowerCase();
    const techFilter = clean(req.query.technology).toLowerCase();
    const statusFilter = clean(req.query.status).toLowerCase();
    const roundFilter = clean(req.query.round).toLowerCase();
    const fromDate = req.query.from ? new Date(req.query.from) : null;
    if (fromDate && !Number.isNaN(fromDate.getTime())) fromDate.setHours(0, 0, 0, 0);
    const toDate = req.query.to ? new Date(req.query.to) : null;
    if (toDate && !Number.isNaN(toDate.getTime())) toDate.setHours(23, 59, 59, 999);

    const uniqueSorted = (vals) =>
      [...new Set(vals.map(clean).filter(Boolean))].sort((a, b) => a.localeCompare(b));

    const filterOptions = {
      technologies: uniqueSorted(scoped.map((r) => pick(r, "Technology", "Domain"))),
      statuses: uniqueSorted(scoped.map((r) => pick(r, "Interview Status", "Status"))),
      rounds: uniqueSorted(scoped.map((r) => pick(r, "No. of Rounds", "Interview Round", "Round"))),
    };

    const filtered = visible.filter((row, idx) => {
      const rawRow = scoped[idx];
      if (techFilter && pick(rawRow, "Technology", "Domain").toLowerCase() !== techFilter) return false;
      if (statusFilter && pick(rawRow, "Interview Status", "Status").toLowerCase() !== statusFilter) return false;
      if (roundFilter && pick(rawRow, "No. of Rounds", "Interview Round", "Round").toLowerCase() !== roundFilter) return false;
      if (dateHeader && ((fromDate && !Number.isNaN(fromDate.getTime())) || (toDate && !Number.isNaN(toDate.getTime())))) {
        const d = parseDate(rawRow[dateHeader]);
        if (!d || Number.isNaN(d.getTime())) return false;
        if (fromDate && !Number.isNaN(fromDate.getTime()) && d < fromDate) return false;
        if (toDate && !Number.isNaN(toDate.getTime()) && d > toDate) return false;
      }
      if (search && !Object.values(row).join(" ").toLowerCase().includes(search)) return false;
      return true;
    });
    if (req.query.page !== undefined) {
      if (String(req.query.limit).toLowerCase() === "all") {
        return res.json({
          total: filtered.length,
          page: 1,
          pages: 1,
          limit: "all",
          headers: headers.map(String),
          rows: filtered,
          scope,
          dateHeader,
          spreadsheetId,
          responseTotal: visible.length,
          filterOptions,
        });
      }
      const { page, limit } = pagination(req.query);
      const { offset, ...meta } = pageMeta(filtered.length, page, limit);
      return res.json({
        ...meta,
        headers: headers.map(String),
        rows: filtered.slice(offset, offset + limit),
        scope,
        dateHeader,
        spreadsheetId,
        responseTotal: visible.length,
        filterOptions,
      });
    }
    res.json({
      headers: headers.map(String),
      rows: visible,
      total: visible.length,
      scope,
      dateHeader,
      spreadsheetId,
      filterOptions,
    });
  } catch (e) {
    if (e.code === 403 || e.code === 404) e.status = 502;
    next(e);
  }
});

export default router;
