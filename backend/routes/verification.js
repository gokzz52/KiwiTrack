/**
 * backend/routes/verification.js
 *
 * Random Verification Checkout — fixed schedule, no admin configuration.
 *
 * Fixed schedule (IST, every working day):
 *   Session 1: 10:00–13:00  →  2 random checks
 *   Session 2: 14:30–18:30  →  2 random checks
 *
 * Flow:
 *   1. Employee checks in → scheduleVerification() inserts trigger rows for all
 *      future windows of the day (called from attendance.js, fire-and-forget).
 *   2. GET /poll — client polls every ~30 s. Returns the earliest pending trigger
 *      whose scheduled_time has passed. Side-effect: auto check-out + updates attendance.
 *   3. POST /respond — employee clicks "Check In". Records response, re-checks-in.
 *   4. /poll also expires checks that exceeded the 5-minute grace period → no_response.
 *
 * HR endpoints (unchanged):
 *   GET /hr/:userId/:date       — per-day detail
 *   GET /hr/:userId/summary     — monthly aggregates
 *   GET /hr/grid                — badge flags for attendance grid
 */

const router = require('express').Router()
const db     = require('../db/database')
const { auth, requireHR }         = require('../middleware/auth')
const { getVerificationSettings } = require('./verificationHelper')

// ── Pure helpers ──────────────────────────────────────────────────────────────
function hhmmToMins(t) {
  if (!t) return 0
  const [h, m] = t.slice(0, 5).split(':').map(Number)
  return h * 60 + m
}

// IST now (Railway runs UTC; offset +330 min)
function nowIST() {
  const ist      = new Date(Date.now() + 330 * 60 * 1000)
  const date     = ist.toISOString().split('T')[0]
  const timeHHMM = ist.toISOString().split('T')[1].slice(0, 5)
  return { date, timeHHMM }
}

// ── Expire grace-period-exceeded pending checks ───────────────────────────────
async function expireOverdueChecks(userId, date, gracePeriodMinutes) {
  const pending = await db.allAsync(
    `SELECT id, actual_checkout_time
     FROM verification_checks
     WHERE user_id=$1 AND date=$2 AND status='pending' AND actual_checkout_time IS NOT NULL`,
    [userId, date]
  )
  const { timeHHMM } = nowIST()
  const nowMins = hhmmToMins(timeHHMM)
  for (const row of pending) {
    const elapsed = nowMins - hhmmToMins(row.actual_checkout_time)
    if (elapsed >= gracePeriodMinutes) {
      await db.runAsync(
        `UPDATE verification_checks SET status='no_response' WHERE id=$1`,
        [row.id]
      )
    }
  }
}

// ── Ensure attendance row ─────────────────────────────────────────────────────
async function ensureAttendanceRow(userId, date) {
  let row = await db.getAsync(
    'SELECT * FROM attendance WHERE user_id=$1 AND date=$2',
    [userId, date]
  )
  if (!row) {
    const result = await db.runAsync(
      `INSERT INTO attendance (user_id, date, status, total_working_minutes)
       VALUES ($1, $2, 'absent', 0)`,
      [userId, date]
    )
    row = await db.getAsync('SELECT * FROM attendance WHERE id=$1', [result.id])
  }
  return row
}

// ── POST /api/verification/schedule ──────────────────────────────────────────
// Thin HTTP wrapper — triggers scheduling for all future windows today.
router.post('/schedule', auth, async (req, res) => {
  try {
    const { scheduleVerification } = require('./verificationHelper')
    const { date, timeHHMM } = nowIST()
    await scheduleVerification(req.user.id, date, timeHHMM)
    const count = await db.getAsync(
      `SELECT COUNT(*) AS n FROM verification_checks WHERE user_id=$1 AND date=$2`,
      [req.user.id, date]
    )
    res.json({ scheduled: true, count: Number(count?.n ?? 0) })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// ── GET /api/verification/poll ────────────────────────────────────────────────
router.get('/poll', auth, async (req, res) => {
  try {
    const { date, timeHHMM } = nowIST()
    const settings = await getVerificationSettings()

    // Expire any overdue pending checks first
    await expireOverdueChecks(req.user.id, date, settings.gracePeriodMinutes)

    // Find the earliest pending check whose time has passed and not yet triggered
    const due = await db.getAsync(
      `SELECT * FROM verification_checks
       WHERE user_id=$1 AND date=$2 AND status='pending' AND actual_checkout_time IS NULL
         AND scheduled_time <= $3
       ORDER BY scheduled_time ASC LIMIT 1`,
      [req.user.id, date, timeHHMM]
    )

    if (!due) return res.json({ triggered: false })

    // Only trigger if employee is currently checked in
    const lastLog = await db.getAsync(
      `SELECT action FROM attendance_logs
       WHERE user_id=$1 AND date=$2
       ORDER BY timestamp DESC, id DESC LIMIT 1`,
      [req.user.id, date]
    )

    if (!lastLog || lastLog.action !== 'check_in') {
      // Not checked in — silently skip (mark no_response)
      await db.runAsync(
        `UPDATE verification_checks SET actual_checkout_time=$1, status='no_response' WHERE id=$2`,
        [due.scheduled_time, due.id]
      )
      return res.json({ triggered: false })
    }

    // Auto check-out
    const attendance = await ensureAttendanceRow(req.user.id, date)
    await db.runAsync(
      `INSERT INTO attendance_logs (attendance_id, user_id, date, action, timestamp, source)
       VALUES ($1, $2, $3, 'check_out', $4, 'verification')`,
      [attendance.id, req.user.id, date, due.scheduled_time]
    )

    // Recompute total working minutes
    const logs = await db.allAsync(
      `SELECT action, timestamp FROM attendance_logs
       WHERE user_id=$1 AND date=$2 ORDER BY timestamp ASC, id ASC`,
      [req.user.id, date]
    )
    let total = 0, openIn = null
    for (const l of logs) {
      if (l.action === 'check_in')  { openIn = hhmmToMins(l.timestamp) }
      if (l.action === 'check_out' && openIn !== null) {
        total += Math.max(0, hhmmToMins(l.timestamp) - openIn); openIn = null
      }
    }
    const lastOut = [...logs].reverse().find(l => l.action === 'check_out')?.timestamp

    await db.runAsync(
      `UPDATE attendance SET last_check_out=$1, check_out=$2, total_working_minutes=$3 WHERE id=$4`,
      [lastOut?.slice(0,5) ?? null, lastOut?.slice(0,5) ?? null, total, attendance.id]
    )

    await db.runAsync(
      `UPDATE verification_checks SET actual_checkout_time=$1 WHERE id=$2`,
      [due.scheduled_time, due.id]
    )

    res.json({
      triggered:          true,
      verificationId:     due.id,
      session:            due.session,
      scheduledTime:      due.scheduled_time,
      gracePeriodMinutes: settings.gracePeriodMinutes,
    })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// ── POST /api/verification/respond ───────────────────────────────────────────
router.post('/respond', auth, async (req, res) => {
  try {
    const { verificationId } = req.body
    if (!verificationId) return res.status(400).json({ message: 'verificationId required' })

    const check = await db.getAsync(
      `SELECT * FROM verification_checks WHERE id=$1 AND user_id=$2`,
      [verificationId, req.user.id]
    )
    if (!check)                       return res.status(404).json({ message: 'Verification check not found' })
    if (check.status !== 'pending')   return res.status(400).json({ message: `Check already ${check.status}` })
    if (!check.actual_checkout_time)  return res.status(400).json({ message: 'Checkout not yet triggered' })

    const { date, timeHHMM } = nowIST()
    const checkinTime = new Date(Date.now() + 330 * 60 * 1000).toISOString().split('T')[1].slice(0, 8)
    const checkinHHMM = checkinTime.slice(0, 5)

    const delaySeconds = Math.max(
      0,
      (hhmmToMins(checkinHHMM) - hhmmToMins(check.actual_checkout_time)) * 60
    )

    await db.runAsync(
      `UPDATE verification_checks
       SET checkin_time=$1, response_delay_seconds=$2, status='responded'
       WHERE id=$3`,
      [checkinHHMM, delaySeconds, verificationId]
    )

    const attendance = await ensureAttendanceRow(req.user.id, date)

    // Guard: don't double-insert if already checked in
    const lastLog = await db.getAsync(
      `SELECT action FROM attendance_logs
       WHERE user_id=$1 AND date=$2
       ORDER BY timestamp DESC, id DESC LIMIT 1`,
      [req.user.id, date]
    )
    if (lastLog && lastLog.action === 'check_in') {
      return res.json({ message: 'Already checked in', checkinTime: checkinHHMM, responseDelaySeconds: delaySeconds })
    }

    await db.runAsync(
      `INSERT INTO attendance_logs (attendance_id, user_id, date, action, timestamp, source)
       VALUES ($1, $2, $3, 'check_in', $4, 'verification')`,
      [attendance.id, req.user.id, date, checkinTime]
    )

    // Recompute totals
    const logs = await db.allAsync(
      `SELECT action, timestamp FROM attendance_logs
       WHERE user_id=$1 AND date=$2 ORDER BY timestamp ASC, id ASC`,
      [req.user.id, date]
    )
    let total = 0, openIn = null
    for (const l of logs) {
      if (l.action === 'check_in')  { openIn = hhmmToMins(l.timestamp) }
      if (l.action === 'check_out' && openIn !== null) {
        total += Math.max(0, hhmmToMins(l.timestamp) - openIn); openIn = null
      }
    }
    await db.runAsync(
      `UPDATE attendance SET total_working_minutes=$1 WHERE id=$2`,
      [total, attendance.id]
    )

    res.json({ message: `Checked back in at ${checkinHHMM}`, checkinTime: checkinHHMM, responseDelaySeconds: delaySeconds })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// ── GET /api/verification/today ───────────────────────────────────────────────
router.get('/today', auth, async (req, res) => {
  try {
    const { date } = nowIST()
    const rows = await db.allAsync(
      `SELECT * FROM verification_checks
       WHERE user_id=$1 AND date=$2
       ORDER BY session ASC, scheduled_time ASC`,
      [req.user.id, date]
    )
    res.json(rows)
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// ── GET /api/verification/hr/:userId/:date ────────────────────────────────────
router.get('/hr/:userId/:date', auth, requireHR, async (req, res) => {
  try {
    const rows = await db.allAsync(
      `SELECT * FROM verification_checks
       WHERE user_id=$1 AND date=$2
       ORDER BY session ASC, scheduled_time ASC`,
      [req.params.userId, req.params.date]
    )
    res.json(rows)
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// ── GET /api/verification/hr/:userId/summary?year=&month= ────────────────────
router.get('/hr/:userId/summary', auth, requireHR, async (req, res) => {
  try {
    const year  = req.query.year  || new Date().getFullYear()
    const month = req.query.month || (new Date().getMonth() + 1)
    const pad   = String(month).padStart(2, '0')

    const rows = await db.allAsync(
      `SELECT status, response_delay_seconds
       FROM verification_checks
       WHERE user_id=$1 AND date LIKE $2`,
      [req.params.userId, `${year}-${pad}-%`]
    )

    const responded  = rows.filter(r => r.status === 'responded')
    const noResponse = rows.filter(r => r.status === 'no_response')
    const slow       = responded.filter(r => r.response_delay_seconds > 5 * 60)
    const avgDelaySec = responded.length
      ? Math.round(responded.reduce((s, r) => s + r.response_delay_seconds, 0) / responded.length)
      : null

    res.json({
      total: rows.length, respondedCount: responded.length,
      noResponseCount: noResponse.length, slowCount: slow.length,
      avgDelaySeconds: avgDelaySec,
    })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// ── GET /api/verification/hr/grid?year=&month= ───────────────────────────────
router.get('/hr/grid', auth, requireHR, async (req, res) => {
  try {
    const year  = req.query.year  || new Date().getFullYear()
    const month = req.query.month || (new Date().getMonth() + 1)
    const pad   = String(month).padStart(2, '0')

    const rows = await db.allAsync(
      `SELECT user_id, date, status, response_delay_seconds
       FROM verification_checks WHERE date LIKE $1`,
      [`${year}-${pad}-%`]
    )

    const map = {}
    for (const r of rows) {
      const key = `${r.user_id}:${r.date}`
      if (!map[key]) map[key] = { user_id: r.user_id, date: r.date, hasNoResponse: false, hasSlow: false }
      if (r.status === 'no_response') map[key].hasNoResponse = true
      if (r.status === 'responded' && r.response_delay_seconds > 5 * 60) map[key].hasSlow = true
    }
    res.json(Object.values(map).filter(c => c.hasNoResponse || c.hasSlow))
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

module.exports = router
