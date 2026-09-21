/**
 * verificationHelper.js
 *
 * Fixed Random Verification Schedule — server-side, no admin configuration.
 *
 * Schedule (IST, every working day):
 *   Morning  : 10:00 – 13:00  →  exactly 2 random checks
 *   Afternoon: 14:30 – 18:30  →  exactly 2 random checks
 *
 * Rules:
 *   • Exactly 2 checks per window (4 total per day)
 *   • Minimum 30-minute gap between any two checks in the same window
 *   • Times are randomised per (userId, date, session) — different every day
 *   • Schedule is generated once per session; idempotent (safe to call on every check-in)
 *   • Only fires when the employee has an active attendance session
 *   • Grace period to respond: 5 minutes
 */

const db = require('../db/database')

// ── Fixed configuration (not configurable by admin) ───────────────────────────
const FIXED_CONFIG = {
  checksPerSession:   2,
  minGapMinutes:      30,
  gracePeriodMinutes: 5,
  sessionWindows: [
    { session: 1, startMins: 10 * 60,           endMins: 13 * 60 },        // 10:00–13:00
    { session: 2, startMins: 14 * 60 + 30,      endMins: 18 * 60 + 30 },   // 14:30–18:30
  ],
}

// ── Pure helpers ──────────────────────────────────────────────────────────────
function hhmmToMins(t) {
  if (!t) return 0
  const [h, m] = t.slice(0, 5).split(':').map(Number)
  return h * 60 + m
}

function minsToHHMM(m) {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

/** Deterministic PRNG (mulberry32) seeded by a string. */
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
}

/**
 * generateTriggerTimes(window, userId, dateStr, sessionNum)
 *
 * Returns exactly FIXED_CONFIG.checksPerSession times (as HH:MM strings)
 * distributed randomly within the window, with at least minGapMinutes between them.
 * Uses a deterministic PRNG so the same (userId, date, session) always yields
 * the same two times — guarantees they are persisted only once.
 */
function generateTriggerTimes(window, userId, dateStr, sessionNum) {
  const { checksPerSession, minGapMinutes } = FIXED_CONFIG
  const lo = window.startMins + 15   // 15-min buffer at session start
  const hi = window.endMins   - 15   // 15-min buffer at session end

  // Seed unique per employee + date + session
  const seedStr = `${userId}-${dateStr}-${sessionNum}`
  let   seedNum = 0
  for (let i = 0; i < seedStr.length; i++) {
    seedNum = (Math.imul(31, seedNum) + seedStr.charCodeAt(i)) | 0
  }
  const rand = mulberry32(Math.abs(seedNum))

  const times    = []
  let   attempts = 0
  while (times.length < checksPerSession && attempts < 2000) {
    attempts++
    const candidate = lo + Math.floor(rand() * (hi - lo + 1))
    const tooClose  = times.some(t => Math.abs(t - candidate) < minGapMinutes)
    if (!tooClose) times.push(candidate)
  }

  // Fallback: if random placement failed (very narrow window), space evenly
  if (times.length < checksPerSession) {
    times.length = 0
    const step = Math.floor((hi - lo) / (checksPerSession + 1))
    for (let i = 1; i <= checksPerSession; i++) times.push(lo + step * i)
  }

  return times.sort((a, b) => a - b).map(minsToHHMM)
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * getVerificationSettings()
 *
 * Returns the fixed config. Kept for backward compatibility with verification.js
 * which imports this to get gracePeriodMinutes.
 */
function getVerificationSettings() {
  return Promise.resolve({
    enabled:            true,
    checksPerSession:   FIXED_CONFIG.checksPerSession,
    minGapMinutes:      FIXED_CONFIG.minGapMinutes,
    gracePeriodMinutes: FIXED_CONFIG.gracePeriodMinutes,
    sessionWindows:     FIXED_CONFIG.sessionWindows,
  })
}

/**
 * scheduleVerification(userId, date, currentTimeHHMM)
 *
 * Called on every employee check-in from attendance.js.
 * Finds which window the check-in falls inside (or schedules BOTH windows if
 * the check-in happens before the first window starts), inserts trigger rows.
 * Idempotent — safe to call on every check-in.
 *
 * Also schedules any future windows for the day so that an early check-in
 * still gets afternoon verification.
 */
async function scheduleVerification(userId, date, currentTimeHHMM) {
  const nowMins = hhmmToMins(currentTimeHHMM)

  for (const window of FIXED_CONFIG.sessionWindows) {
    // Only schedule windows that haven't ended yet
    if (nowMins >= window.endMins) continue

    // Idempotent: already scheduled for this window today?
    const existing = await db.getAsync(
      `SELECT id FROM verification_checks WHERE user_id=$1 AND date=$2 AND session=$3`,
      [userId, date, window.session]
    )
    if (existing) continue

    const times = generateTriggerTimes(window, userId, date, window.session)

    for (const t of times) {
      await db.runAsync(
        `INSERT INTO verification_checks (user_id, date, session, scheduled_time, status)
         VALUES ($1, $2, $3, $4, 'pending')`,
        [userId, date, window.session, t]
      )
    }
  }
}

module.exports = { scheduleVerification, getVerificationSettings, FIXED_CONFIG }
