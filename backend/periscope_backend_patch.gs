/**
 * ============================================================================
 * PERISCOPE PARENT PORTAL - BACKEND MODULE (Drop-in for Solo Leveling v2.5.4+)
 * Version: 2.6.0 (2026-12-29)
 * ============================================================================
 *
 * Adds secure, privacy-preserving Parent Portal endpoints matching the live
 * Solo Leveling v2.5.4 Attendance, Active-Season Quest, and EGS schemas:
 *
 *   Public / Parent ops:
 *     - GET/POST  op=parentLookupLearner      (returns minimal confirm card only)
 *     - POST      op=submitParentPairRequest  (salted SHA-256 PIN, max 3 learners)
 *     - POST      op=parentLogin              (issues 30-day scoped parentToken)
 *     - GET/POST  op=getParentDashboard       (scoped to authenticated parent's learners)
 *     - POST      op=logoutParent             (revokes parentToken)
 *
 *   Teacher / GM ops (require adminToken):
 *     - POST      op=getParentPairs
 *     - POST      op=approveParentPair
 *     - POST      op=declineParentPair
 *     - POST      op=removeParentPair
 *     - POST      op=resetParentPin
 *
 * NOTE: Reuses existing Solo Leveling backend helpers:
 *   getDatabase(), readSheet(), ensureColumnExists(), ensureAttendanceSheet(),
 *   resolveActiveTerm(), parseTermFromQuarterStr(), parseAttStats(),
 *   getPetDateKey(), getSettingValue(), hashHunterPassword(),
 *   generateSecureToken(), readPropJson(), writePropJson(), pruneTokenMap(),
 *   logAction(), requireAdminAuth(), response().
 *
 * See INTEGRATION_GUIDE.md for the exact 3 hooks in doGet(), doPost(), and GM_OPS.
 */

const PARENT_PAIRS_SHEET_NAME = 'ParentPairs';
const PARENT_PAIRS_HEADERS = [
  'PairID',
  'ParentKey',
  'ParentFirstName',
  'ParentLastName',
  'PinHash',
  'PinSalt',
  'StudentID',
  'StudentFirstName',
  'StudentLastName',
  'StudentSection',
  'Status',
  'CreatedAt',
  'UpdatedAt',
  'ApprovedBy',
  'Note'
];
const PARENT_SESSIONS_KEY = 'PERISCOPE_PARENT_SESSIONS_V1';
const PARENT_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const PARENT_MAX_LEARNERS = 3;

function normalizeParentKey(firstName, lastName) {
  return (
    String(firstName || '').trim().toLowerCase().replace(/\s+/g, ' ') +
    '|' +
    String(lastName || '').trim().toLowerCase().replace(/\s+/g, ' ')
  );
}

function ensureParentPairsSheet(ss) {
  let sheet = ss.getSheetByName(PARENT_PAIRS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(PARENT_PAIRS_SHEET_NAME);
    sheet.appendRow(PARENT_PAIRS_HEADERS);
    return sheet;
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(PARENT_PAIRS_HEADERS);
    return sheet;
  }
  if (sheet.getLastColumn() >= PARENT_PAIRS_HEADERS.length) return sheet;
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  PARENT_PAIRS_HEADERS.forEach(function (h) {
    if (headers.indexOf(h) === -1) {
      sheet.getRange(1, sheet.getLastColumn() + 1).setValue(h);
      headers.push(h);
    }
  });
  return sheet;
}

function buildRowByHeaders(headers, obj) {
  return headers.map(function (h) {
    return Object.prototype.hasOwnProperty.call(obj, h) && obj[h] !== undefined && obj[h] !== null ? obj[h] : '';
  });
}

function getParentPairsRows(ss) {
  const sheet = ensureParentPairsSheet(ss);
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0];
  const pairIdIdx = headers.indexOf('PairID');
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const obj = { _row1: i + 1 };
    headers.forEach(function (h, idx) {
      obj[h] = row[idx];
    });
    // Auto-repair rows that were written positionally into a legacy-ordered ParentPairs sheet
    if (
      pairIdIdx > 0 &&
      /^PP-[A-F0-9]{10}$/.test(String(row[0] || '').trim()) &&
      String(row[1] || '').indexOf('|') !== -1 &&
      !/^PP-[A-F0-9]{10}$/.test(String(obj.PairID || '').trim())
    ) {
      const repaired = {};
      PARENT_PAIRS_HEADERS.forEach(function (h, idx) {
        repaired[h] = idx < row.length ? row[idx] : '';
      });
      // Write repaired row back into the sheet's actual header column order (self-healing)
      try {
        sheet.getRange(i + 1, 1, 1, headers.length).setValues([buildRowByHeaders(headers, repaired)]);
      } catch (e) {}
      repaired._row1 = i + 1;
      out.push(repaired);
      continue;
    }
    // Derive ParentKey for legacy rows that only have ParentFirstName/ParentLastName
    if (!String(obj.ParentKey || '').trim() && (String(obj.ParentFirstName || '').trim() || String(obj.ParentLastName || '').trim())) {
      obj.ParentKey = normalizeParentKey(obj.ParentFirstName, obj.ParentLastName);
    }
    out.push(obj);
  }
  return out;
}

function createParentSession(parentKey, firstName, lastName) {
  const lock = LockService.getScriptLock();
  const locked = lock.tryLock(5000);
  try {
    const nowMs = Date.now();
    const map = pruneTokenMap(readPropJson(PARENT_SESSIONS_KEY, {}), nowMs, 400);
    const token = generateSecureToken('pr_');
    map[token] = {
      parentKey: parentKey,
      firstName: String(firstName || '').trim(),
      lastName: String(lastName || '').trim(),
      exp: nowMs + PARENT_TOKEN_TTL_MS
    };
    writePropJson(PARENT_SESSIONS_KEY, map);
    return token;
  } finally {
    if (locked) lock.releaseLock();
  }
}

function verifyParentSession(token) {
  const tk = String(token || '').trim();
  if (!tk) return null;
  const map = readPropJson(PARENT_SESSIONS_KEY, {});
  const rec = map[tk];
  if (!rec || Number(rec.exp) <= Date.now()) return null;
  return rec;
}

function logoutParent(data) {
  const tk = String((data && data.parentToken) || '').trim();
  if (!tk) return { status: 'success' };
  const lock = LockService.getScriptLock();
  const locked = lock.tryLock(5000);
  try {
    const map = readPropJson(PARENT_SESSIONS_KEY, {});
    delete map[tk];
    writePropJson(PARENT_SESSIONS_KEY, map);
  } finally {
    if (locked) lock.releaseLock();
  }
  return { status: 'success' };
}

function tokenizeNameForParent(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[,.\-_]/g, ' ')
    .split(/\s+/)
    .filter(function (t) { return t.length > 0; });
}

function scoreLearnerMatch(dbName, queryName) {
  const dbTokens = tokenizeNameForParent(dbName);
  const qTokens = tokenizeNameForParent(queryName);
  if (!dbTokens.length || !qTokens.length) return 0;
  let score = 0;
  qTokens.forEach(function (qt) {
    if (dbTokens.indexOf(qt) !== -1) score += 1.0;
    else if (dbTokens.some(function (dt) { return dt.indexOf(qt) !== -1 || qt.indexOf(dt) !== -1; })) score += 0.5;
  });
  return score / qTokens.length;
}

function findLearnerForParent(ss, firstName, lastName, section) {
  const cleanSec = String(section || '').trim().toLowerCase();
  const query = String(firstName || '').trim() + ' ' + String(lastName || '').trim();
  if (!cleanSec || !query.trim()) return null;

  const hunters = readSheet(ss, 'Hunters');
  let best = null;
  let bestScore = 0;

  hunters.forEach(function (h) {
    if (String(h.IsAdmin || '').toLowerCase() === 'true') return;
    const hSec = String(h.Section || '').trim().toLowerCase();
    if (hSec !== cleanSec) return;
    const s = scoreLearnerMatch(h.Name || '', query);
    if (s > bestScore) {
      bestScore = s;
      best = h;
    }
  });

  return bestScore >= 0.5 ? best : null;
}

/**
 * PUBLIC (rate-light): Returns ONLY the minimal confirmation card for a matched learner.
 * Never exposes the full roster, grades, attendance, or other families.
 */
function parentLookupLearner(ss, params) {
  const firstName = String((params && params.studentFirstName) || '').trim();
  const lastName = String((params && params.studentLastName) || '').trim();
  const section = String((params && params.studentSection) || '').trim();

  if (!firstName || !lastName || !section) {
    return { status: 'error', message: 'Enter the learner first name, last name, and section.' };
  }

  // Soft rate-limit per section+query hash via CacheService
  try {
    const cache = CacheService.getScriptCache();
    const rk = 'plookup_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, section.toLowerCase())).slice(0, 12);
    const hits = Number(cache.get(rk) || '0');
    if (hits > 60) {
      return { status: 'error', message: 'Too many lookup attempts. Please wait a minute and try again.' };
    }
    cache.put(rk, String(hits + 1), 60);
  } catch (e) {}

  const h = findLearnerForParent(ss, firstName, lastName, section);
  if (!h) {
    return {
      status: 'error',
      message: 'No learner matching "' + firstName + ' ' + lastName + '" was found in section "' + section + '".'
    };
  }

  return {
    status: 'success',
    learner: {
      ID: String(h.ID || '').trim(),
      Name: String(h.Name || '').trim(),
      Section: String(h.Section || '').trim(),
      PhotoURL: String(h.PhotoURL || '').trim()
    }
  };
}

/**
 * PUBLIC: Creates a PENDING pairing request with salted SHA-256 PIN.
 * Existing parents must match their stored PIN when adding a 2nd or 3rd learner.
 */
function submitParentPairRequest(ss, data) {
  const parentFn = String((data && data.parentFirstName) || '').trim();
  const parentLn = String((data && data.parentLastName) || '').trim();
  const pin = String((data && data.pin) || '').trim();
  const studentIdReq = String((data && data.studentId) || '').trim();
  const studentFn = String((data && data.studentFirstName) || '').trim();
  const studentLn = String((data && data.studentLastName) || '').trim();
  const studentSec = String((data && data.studentSection) || '').trim();

  if (!parentFn || !parentLn) {
    return { status: 'error', message: 'Parent first and last name are required.' };
  }
  if (pin.length < 4 || pin.length > 32) {
    return { status: 'error', message: 'Passcode/PIN must be 4 to 32 characters.' };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(8000);
  try {
    const hunters = readSheet(ss, 'Hunters');
    let matched = null;
    if (studentIdReq) {
      matched = hunters.find(function (h) {
        return String(h.ID || '').trim() === studentIdReq && String(h.IsAdmin || '').toLowerCase() !== 'true';
      });
    }
    if (!matched) {
      matched = findLearnerForParent(ss, studentFn, studentLn, studentSec);
    }
    if (!matched) {
      return { status: 'error', message: 'Learner not found. Please check spelling and section.' };
    }

    const parentKey = normalizeParentKey(parentFn, parentLn);
    const sheet = ensureParentPairsSheet(ss);
    const rows = getParentPairsRows(ss);
    const myRows = rows.filter(function (r) {
      return String(r.ParentKey || '').trim() === parentKey;
    });

    // Enforce consistent PIN for existing parent accounts
    const existingCredRow = myRows.find(function (r) {
      return String(r.PinHash || '').trim() && String(r.PinSalt || '').trim();
    });
    let pinHash = '';
    let pinSalt = '';
    if (existingCredRow) {
      const checkHash = hashHunterPassword(pin, String(existingCredRow.PinSalt));
      if (checkHash !== String(existingCredRow.PinHash)) {
        return {
          status: 'error',
          message: 'A parent account with this name already exists. Enter the same passcode/PIN to link another learner.'
        };
      }
      pinHash = String(existingCredRow.PinHash);
      pinSalt = String(existingCredRow.PinSalt);
    } else {
      pinSalt = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
      pinHash = hashHunterPassword(pin, pinSalt);
    }

    const targetId = String(matched.ID || '').trim();
    const activeRows = myRows.filter(function (r) {
      return String(r.Status || '').toUpperCase() !== 'DECLINED';
    });

    const dup = activeRows.find(function (r) {
      return String(r.StudentID || '').trim() === targetId;
    });
    if (dup) {
      const st = String(dup.Status || 'PENDING').toUpperCase();
      return {
        status: 'error',
        message: st === 'APPROVED'
          ? 'This learner is already linked to your account.'
          : 'A pairing request for this learner is already pending teacher approval.'
      };
    }

    if (activeRows.length >= PARENT_MAX_LEARNERS) {
      return {
        status: 'error',
        message: 'Maximum of ' + PARENT_MAX_LEARNERS + ' learners per parent account reached.'
      };
    }

    const parts = String(matched.Name || '').trim().split(/\s+/);
    const mLast = parts.length > 1 ? parts[parts.length - 1] : parts[0];
    const mFirst = parts.length > 1 ? parts.slice(0, -1).join(' ') : '';
    const pairId = 'PP-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10).toUpperCase();
    const nowIso = new Date().toISOString();

    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const newRowObj = {
      PairID: pairId,
      ParentKey: parentKey,
      ParentFirstName: parentFn,
      ParentLastName: parentLn,
      PinHash: pinHash,
      PinSalt: pinSalt,
      StudentID: targetId,
      StudentFirstName: mFirst,
      StudentLastName: mLast,
      StudentSection: String(matched.Section || '').trim(),
      Status: 'PENDING',
      CreatedAt: nowIso,
      UpdatedAt: nowIso,
      ApprovedBy: '',
      Note: ''
    };
    sheet.appendRow(buildRowByHeaders(headers, newRowObj));

    logAction(ss, targetId, 'Parent Pair Request', parentFn + ' ' + parentLn + ' (' + pairId + ')');
    const token = createParentSession(parentKey, parentFn, parentLn);

    return {
      status: 'success',
      pairId: pairId,
      pairStatus: 'PENDING',
      parentToken: token,
      message: 'Pairing request submitted for teacher approval.'
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * PUBLIC: Authenticates parent by name + passcode/PIN and returns a scoped parentToken.
 * Includes basic per-account rate limiting (6 attempts / 5 minutes).
 */
function parentLogin(ss, data) {
  const parentFn = String((data && data.parentFirstName) || '').trim();
  const parentLn = String((data && data.parentLastName) || '').trim();
  const pin = String((data && data.pin) || '').trim();

  if (!parentFn || !parentLn || !pin) {
    return { status: 'error', message: 'Enter your first name, last name, and passcode/PIN.' };
  }

  const parentKey = normalizeParentKey(parentFn, parentLn);
  const cache = CacheService.getScriptCache();
  const rlKey = 'plogin_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, parentKey)).slice(0, 14);
  const fails = Number(cache.get(rlKey) || '0');
  if (fails >= 6) {
    return { status: 'error', message: 'Too many failed attempts. Please wait 5 minutes and try again.' };
  }

  const rows = getParentPairsRows(ss).filter(function (r) {
    return String(r.ParentKey || '').trim() === parentKey;
  });

  if (rows.length === 0) {
    cache.put(rlKey, String(fails + 1), 300);
    return { status: 'error', message: 'No parent account found for that name. Register first to request a learner link.' };
  }

  const credRow = rows.find(function (r) {
    return String(r.PinHash || '').trim() && String(r.PinSalt || '').trim();
  });

  if (!credRow) {
    return { status: 'error', message: 'Your account needs a PIN reset from the teacher before signing in.' };
  }

  const expected = String(credRow.PinHash || '');
  const actual = hashHunterPassword(pin, String(credRow.PinSalt || ''));
  if (actual !== expected) {
    cache.put(rlKey, String(fails + 1), 300);
    return { status: 'error', message: 'Incorrect passcode/PIN. Try again or ask the teacher for a reset.' };
  }

  cache.remove(rlKey);
  const token = createParentSession(parentKey, credRow.ParentFirstName || parentFn, credRow.ParentLastName || parentLn);
  return {
    status: 'success',
    parentToken: token,
    parent: {
      firstName: String(credRow.ParentFirstName || parentFn),
      lastName: String(credRow.ParentLastName || parentLn)
    }
  };
}

function getParentEgsWeights(settings) {
  let ww = 0.2, pt = 0.5, ex = 0.3;
  try {
    const cfg = JSON.parse(settings.egs_config || '{}');
    if (cfg.weights) {
      if (Number(cfg.weights.ww) > 0) ww = Number(cfg.weights.ww);
      if (Number(cfg.weights.pt) > 0) pt = Number(cfg.weights.pt);
      if (Number(cfg.weights.ex) > 0) ex = Number(cfg.weights.ex);
    }
  } catch (e) {}
  // Normalize if stored as 20/50/30 instead of 0.2/0.5/0.3
  const sum = ww + pt + ex;
  if (sum > 2) {
    ww = ww / sum;
    pt = pt / sum;
    ex = ex / sum;
  }
  return { ww: ww, pt: pt, ex: ex };
}

/**
 * AUTHENTICATED (parentToken): Returns ONLY the linked learners' data,
 * full Attendance sheet history, active-season + ongoing quests, and settings.
 */
function getParentDashboard(ss, params) {
  const session = verifyParentSession(params && params.parentToken);
  if (!session) {
    return { status: 'auth_required', message: 'Your session expired. Please sign in again.' };
  }

  const allPairs = getParentPairsRows(ss).filter(function (r) {
    return String(r.ParentKey || '').trim() === session.parentKey;
  });

  if (allPairs.length === 0) {
    return { status: 'no_pairs', message: 'No learner links found for this account.' };
  }

  // Settings (public non-sensitive subset only)
  const settingsRaw = readSheet(ss, 'Settings');
  const settingsMap = {};
  settingsRaw.forEach(function (s) {
    if (s.Key) settingsMap[s.Key] = s.Value;
  });
  const activeTerm = String(resolveActiveTerm(ss)).trim();
  const seasonLabel = String(settingsMap.current_quarter || ('Term ' + activeTerm)).trim();
  const weights = getParentEgsWeights(settingsMap);
  const consecThreshold = Math.max(2, Number(settingsMap.attendance_consec_abs_threshold || 3) || 3);
  const holidaysRaw = String(settingsMap.attendance_holidays || '');
  const holidays = holidaysRaw.split(/[\s,;]+/).filter(function (d) { return /^\d{4}-\d{2}-\d{2}$/.test(d); });

  const pairList = allPairs.map(function (r) {
    return {
      pairId: String(r.PairID || ''),
      studentId: String(r.StudentID || ''),
      studentName: (String(r.StudentFirstName || '') + ' ' + String(r.StudentLastName || '')).trim(),
      studentSection: String(r.StudentSection || ''),
      status: String(r.Status || 'PENDING').toUpperCase(),
      createdAt: String(r.CreatedAt || ''),
      updatedAt: String(r.UpdatedAt || ''),
      note: String(r.Note || '')
    };
  });

  const approvedIds = {};
  pairList.forEach(function (p) {
    if (p.status === 'APPROVED' && p.studentId) approvedIds[p.studentId] = true;
  });

  const hunters = readSheet(ss, 'Hunters');
  const questsRaw = readSheet(ss, 'Quests');

  // Active-season quests PLUS ongoing Repeatable quests (matching v2.5.2 / v2.6.1)
  const quests = questsRaw.filter(function (q) {
    const qTerm = String(q.Term || '1').trim();
    const isRep = q.Repeatable === true || String(q.Repeatable || '').toLowerCase() === 'true';
    return qTerm === activeTerm || isRep;
  }).map(function (q) {
    let rubrics = [];
    try { rubrics = JSON.parse(q.Rubrics || '[]'); } catch (e) { rubrics = []; }
    const criteria = Array.isArray(rubrics)
      ? rubrics.map(function (r) { return String(r.criterion || r.Criterion || r.description || r.Description || '').trim(); }).filter(Boolean)
      : [];
    return {
      ID: String(q.ID || ''),
      Title: String(q.Title || ''),
      Category: String(q.Category || 'SKILLS').toUpperCase(),
      Term: String(q.Term || '1').trim(),
      TotalXP: Number(q.TotalXP || 0),
      AssignedGuild: String(q.AssignedGuild || 'ALL').trim(),
      Repeatable: q.Repeatable === true || String(q.Repeatable || '').toLowerCase() === 'true',
      criteria: criteria
    };
  });

  // Read FULL Attendance sheet rows for approved linked learners only
  const attByStudent = {};
  const attSheet = ensureAttendanceSheet(ss);
  const attValues = attSheet.getDataRange().getValues();
  if (attValues.length >= 2) {
    const ah = attValues[0];
    const idx = {};
    ATTENDANCE_HEADERS.forEach(function (k) { idx[k] = ah.indexOf(k); });
    for (let i = 1; i < attValues.length; i++) {
      const row = attValues[i];
      const hid = String(row[idx.HunterID] || '').trim();
      if (!approvedIds[hid]) continue;
      const rDateRaw = row[idx.Date];
      const rDate = (rDateRaw instanceof Date) ? getPetDateKey(rDateRaw) : String(rDateRaw || '').trim().slice(0, 10);
      if (!attByStudent[hid]) attByStudent[hid] = [];
      attByStudent[hid].push({
        date: rDate,
        term: String(row[idx.Term] || '1').trim(),
        status: String(row[idx.Status] || 'P').trim().toUpperCase(),
        note: String(row[idx.Note] || '').trim(),
        updatedAt: String(row[idx.UpdatedAt] || '').trim()
      });
    }
  }

  const learners = [];
  hunters.forEach(function (h) {
    const hid = String(h.ID || '').trim();
    if (!approvedIds[hid]) return;

    let completed = [];
    try { completed = JSON.parse(h.CompletedQuests || '[]'); } catch (e) { completed = []; }
    if (!Array.isArray(completed)) completed = [];

    const attStats = parseAttStats(h.AttStats);
    const records = (attByStudent[hid] || []).sort(function (a, b) {
      return String(b.date).localeCompare(String(a.date));
    });

    // Summarize active-term attendance (and fallback to all if active term empty)
    const termRecords = records.filter(function (r) { return r.term === activeTerm; });
    const summary = { P: 0, A: 0, L: 0, E: 0, total: 0 };
    termRecords.forEach(function (r) {
      if (summary[r.status] !== undefined) summary[r.status]++;
      summary.total++;
    });

    // Completed quest IDs and pure raw_score records (game buffs excluded)
    const doneMap = {};
    completed.forEach(function (cq) {
      if (cq.term && String(cq.term).trim() !== activeTerm) return;
      const raw = cq.raw_score !== undefined ? Number(cq.raw_score) : (cq.total_xp !== undefined ? Number(cq.total_xp) : Number(cq.xp_awarded || 0));
      doneMap[String(cq.quest_id)] = {
        quest_id: String(cq.quest_id),
        raw_score: isNaN(raw) ? 0 : raw,
        completed_at: String(cq.timestamp || cq.date || cq.completed_at || '')
      };
    });

    learners.push({
      ID: hid,
      Name: String(h.Name || '').trim(),
      Section: String(h.Section || '').trim(),
      PhotoURL: String(h.PhotoURL || '').trim(),
      TeacherComment: String(h.ArchitectComment || '').trim(),
      absStreak: Number(attStats.absStreak || 0),
      bestAbsStreak: Number(attStats.bestAbsStreak || 0),
      attendance: records,
      attendanceSummary: summary,
      completedQuests: Object.keys(doneMap).map(function (k) { return doneMap[k]; })
    });
  });

  return {
    status: 'success',
    syncedAt: new Date().toISOString(),
    todayKey: getPetDateKey(new Date()),
    parent: {
      firstName: session.firstName,
      lastName: session.lastName
    },
    settings: {
      activeTerm: activeTerm,
      seasonLabel: seasonLabel,
      weights: weights,
      consecAbsThreshold: consecThreshold,
      holidays: holidays
    },
    pairs: pairList,
    learners: learners,
    quests: quests
  };
}

// ============================================================================
// TEACHER / GM ADMIN OPS (Require adminToken via GM_OPS)
// ============================================================================

function getParentPairsGM(ss) {
  const rows = getParentPairsRows(ss).map(function (r) {
    return {
      pairId: String(r.PairID || ''),
      parentFirstName: String(r.ParentFirstName || ''),
      parentLastName: String(r.ParentLastName || ''),
      studentId: String(r.StudentID || ''),
      studentName: (String(r.StudentFirstName || '') + ' ' + String(r.StudentLastName || '')).trim(),
      studentSection: String(r.StudentSection || ''),
      status: String(r.Status || 'PENDING').toUpperCase(),
      createdAt: String(r.CreatedAt || ''),
      updatedAt: String(r.UpdatedAt || ''),
      approvedBy: String(r.ApprovedBy || ''),
      note: String(r.Note || '')
    };
  });
  return { status: 'success', pairs: rows };
}

function updateParentPairStatusGM(ss, data, newStatus) {
  const pairId = String((data && data.pairId) || '').trim();
  const note = String((data && data.note) || '').trim();
  if (!pairId) return { status: 'error', message: 'Missing pairId.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(8000);
  try {
    const sheet = ensureParentPairsSheet(ss);
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const idIdx = headers.indexOf('PairID');
    const stIdx = headers.indexOf('Status');
    const updIdx = headers.indexOf('UpdatedAt');
    const appIdx = headers.indexOf('ApprovedBy');
    const noteIdx = headers.indexOf('Note');
    const vals = sheet.getDataRange().getValues();
    for (let i = 1; i < vals.length; i++) {
      if (String(vals[i][idIdx] || '').trim() === pairId) {
        sheet.getRange(i + 1, stIdx + 1).setValue(newStatus);
        sheet.getRange(i + 1, updIdx + 1).setValue(new Date().toISOString());
        if (appIdx > -1) sheet.getRange(i + 1, appIdx + 1).setValue('Teacher');
        if (noteIdx > -1 && note) sheet.getRange(i + 1, noteIdx + 1).setValue(note);
        logAction(ss, pairId, 'Parent Pair ' + newStatus, note || newStatus);
        return { status: 'success', pairId: pairId, newStatus: newStatus };
      }
    }
    return { status: 'error', message: 'Pairing request not found.' };
  } finally {
    lock.releaseLock();
  }
}

function removeParentPairGM(ss, data) {
  const pairId = String((data && data.pairId) || '').trim();
  if (!pairId) return { status: 'error', message: 'Missing pairId.' };
  const lock = LockService.getScriptLock();
  lock.waitLock(8000);
  try {
    const sheet = ensureParentPairsSheet(ss);
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const idIdx = headers.indexOf('PairID');
    const vals = sheet.getDataRange().getValues();
    for (let i = 1; i < vals.length; i++) {
      if (String(vals[i][idIdx] || '').trim() === pairId) {
        sheet.deleteRow(i + 1);
        logAction(ss, pairId, 'Parent Pair Removed', pairId);
        return { status: 'success', pairId: pairId };
      }
    }
    return { status: 'error', message: 'Pairing request not found.' };
  } finally {
    lock.releaseLock();
  }
}

function resetParentPinGM(ss, data) {
  const parentFn = String((data && data.parentFirstName) || '').trim();
  const parentLn = String((data && data.parentLastName) || '').trim();
  const newPin = String((data && data.newPin) || '').trim();
  if (!parentFn || !parentLn || newPin.length < 4 || newPin.length > 32) {
    return { status: 'error', message: 'Provide parent name and a 4-32 character new PIN.' };
  }
  const parentKey = normalizeParentKey(parentFn, parentLn);
  const lock = LockService.getScriptLock();
  lock.waitLock(8000);
  try {
    const sheet = ensureParentPairsSheet(ss);
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const keyIdx = headers.indexOf('ParentKey');
    const hashIdx = headers.indexOf('PinHash');
    const saltIdx = headers.indexOf('PinSalt');
    const updIdx = headers.indexOf('UpdatedAt');
    const vals = sheet.getDataRange().getValues();
    const salt = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
    const hash = hashHunterPassword(newPin, salt);
    let updated = 0;
    for (let i = 1; i < vals.length; i++) {
      if (String(vals[i][keyIdx] || '').trim() === parentKey) {
        sheet.getRange(i + 1, hashIdx + 1).setValue(hash);
        sheet.getRange(i + 1, saltIdx + 1).setValue(salt);
        sheet.getRange(i + 1, updIdx + 1).setValue(new Date().toISOString());
        updated++;
      }
    }
    if (updated === 0) return { status: 'error', message: 'No parent account found with that name.' };
    logAction(ss, parentKey, 'Parent PIN Reset', updated + ' link(s) updated');
    return { status: 'success', updated: updated };
  } finally {
    lock.releaseLock();
  }
}
