/**
 * backend/routes/activity.js
 *
 * Desktop Agent Activity Monitoring API.
 *
 * Privacy guarantees (enforced server-side):
 *   ✓ Accepts only event COUNTS, never key names, mouse coordinates, or content
 *   ✓ Validates attendance session ownership before accepting data
 *   ✓ Rejects heartbeats for attendance sessions not belonging to the user
 *   ✓ Rejects heartbeats when no active attendance session exists
 *
 * Endpoints:
 *   POST /api/activity/heartbeat    — desktop agent sends 30-second summary
 *   GET  /api/activity/status       — employee's own current status
 *   GET  /api/activity/hr/live      — HR: all employees' live status (real-time)
 *   GET  /api/activity/hr/:userId/today — HR: one employee's full day activity
 */

const router = require('express').Router()
const db     = require('../db/database')
const { auth, requireHR } = require('../middleware/auth')

// ── IST helper (matches attendance.js) ───────────────────────────────────────
function nowIST() {
  const ist  = new Date(Date.now() + 330 * 60 * 1000)
  const date = ist.toISOString().split('T')[0]
  return { date, ist }
}

// Seconds since a timestamp (handles null gracefully)
function secondsSince(ts) {
  if (!ts) return Infinity
  return (Date.now() - new Date(ts).getTime()) / 1000
}

// ── POST /api/activity/heartbeat ─────────────────────────────────────────────
// Called by the desktop agent every 30 seconds while attendance is active.
// Body (all numeric counts — never actual key/mouse data):
//   attendanceId        INTEGER   — must belong to this user
//   keyboardEvents      INTEGER
//   mouseEvents         INTEGER
//   clickEvents         INTEGER
//   scrollEvents        INTEGER
//   activeSeconds       INTEGER   — seconds of activity in this interval
//   idleSeconds         INTEGER   — seconds of idle in this interval
//   status              'ACTIVE' | 'IDLE'
//   lastActivityAt      ISO timestamp (UTC) — when last input was detected
router.post('/heartbeat', auth, async (req, res) => {
  try {
    const {
      attendanceId,
      keyboardEvents  = 0,
      mouseEvents     = 0,
      clickEvents     = 0,
      scrollEvents    = 0,
      activeSeconds   = 0,
      idleSeconds     = 0,
      status          = 'ACTIVE',
      lastActivityAt,
    } = req.body

    // ── Validate ──────────────────────────────────────────────────────────
    if (!attendanceId) {
      return res.status(400).json({ message: 'attendanceId required' })
    }

    // Verify the attendance row belongs to this user and is for today
    const { date } = nowIST()
    const attendance = await db.getAsync(
      `SELECT id, user_id, date FROM attendance
       WHERE id=$1 AND user_id=$2 AND date=$3`,
      [attendanceId, req.user.id, date]
    )
    if (!attendance) {
      return res.status(403).json({ message: 'Invalid or inactive attendance session' })
    }

    // Verify the user is currently checked in (has an open session)
    const lastLog = await db.getAsync(
      `SELECT action FROM attendance_logs
       WHERE user_id=$1 AND date=$2
       ORDER BY timestamp DESC, id DESC LIMIT 1`,
      [req.user.id, date]
    )
    if (!lastLog || lastLog.action !== 'check_in') {
      return res.status(400).json({ message: 'No active check-in session' })
    }

    // ── Sanitise numeric inputs (prevent injection via large numbers) ─────
    const clamp = (v, max = 100000) => Math.min(Math.max(0, parseInt(v, 10) || 0), max)
    const safeStatus = ['ACTIVE', 'IDLE'].includes(status) ? status : 'ACTIVE'

    // ── Upsert: one aggregated row per (user, date, attendance) ──────────
    // We keep running totals so the HR view shows cumulative counts for the day.
    const existing = await db.getAsync(
      `SELECT id, active_seconds, idle_seconds,
              keyboard_event_count, mouse_event_count,
              click_event_count, scroll_event_count
       FROM activity_sessions
       WHERE user_id=$1 AND attendance_id=$2 AND session_date=$3`,
      [req.user.id, attendanceId, date]
    )

    const now = new Date().toISOString()

    if (existing) {
      await db.runAsync(
        `UPDATE activity_sessions SET
          status               = $1,
          active_seconds       = active_seconds + $2,
          idle_seconds         = idle_seconds   + $3,
          keyboard_event_count = keyboard_event_count + $4,
          mouse_event_count    = mouse_event_count    + $5,
          click_event_count    = click_event_count    + $6,
          scroll_event_count   = scroll_event_count   + $7,
          last_activity_at     = $8,
          last_heartbeat_at    = $9,
          updated_at           = $9
         WHERE id=$10`,
        [
          safeStatus,
          clamp(activeSeconds),
          clamp(idleSeconds),
          clamp(keyboardEvents),
          clamp(mouseEvents),
          clamp(clickEvents),
          clamp(scrollEvents),
          lastActivityAt ? new Date(lastActivityAt).toISOString() : now,
          now,
          existing.id,
        ]
      )
    } else {
      await db.runAsync(
        `INSERT INTO activity_sessions
          (user_id, attendance_id, session_date, status,
           active_seconds, idle_seconds,
           keyboard_event_count, mouse_event_count,
           click_event_count, scroll_event_count,
           last_activity_at, last_heartbeat_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)`,
        [
          req.user.id,
          attendanceId,
          date,
          safeStatus,
          clamp(activeSeconds),
          clamp(idleSeconds),
          clamp(keyboardEvents),
          clamp(mouseEvents),
          clamp(clickEvents),
          clamp(scrollEvents),
          lastActivityAt ? new Date(lastActivityAt).toISOString() : now,
          now,
        ]
      )
    }

    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// ── GET /api/activity/status ──────────────────────────────────────────────────
// Employee's own current activity status for today.
router.get('/status', auth, async (req, res) => {
  try {
    const { date } = nowIST()
    const row = await db.getAsync(
      `SELECT status, active_seconds, idle_seconds, last_activity_at, last_heartbeat_at
       FROM activity_sessions
       WHERE user_id=$1 AND session_date=$2
       ORDER BY last_heartbeat_at DESC LIMIT 1`,
      [req.user.id, date]
    )

    if (!row) return res.json({ status: 'OFFLINE', agentConnected: false })

    // If no heartbeat in last 90 seconds, agent is offline
    const agentConnected = secondsSince(row.last_heartbeat_at) < 180  // 3x heartbeat interval
    const effectiveStatus = agentConnected ? row.status : 'OFFLINE'

    res.json({ ...row, status: effectiveStatus, agentConnected })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// ── GET /api/activity/hr/live ─────────────────────────────────────────────────
// HR: live status for all active employees today.
// Polled by the HR dashboard every 30 seconds.
router.get('/hr/live', auth, requireHR, async (req, res) => {
  try {
    const { date } = nowIST()

    // Get all employees who have checked in today
    const employees = await db.allAsync(
      `SELECT u.id, u.name, u.employee_id, u.department,
              a.id AS attendance_id,
              a.first_check_in, a.last_check_out, a.status AS attendance_status,
              a.total_working_minutes
       FROM users u
       JOIN attendance a ON a.user_id = u.id AND a.date = $1
       WHERE u.role = 'employee' AND u.status = 'active'
         AND a.status NOT IN ('absent', 'on_leave', 'holiday', 'weekend')
       ORDER BY u.name ASC`,
      [date]
    )

    // Get today's latest activity row per employee
    const activityRows = await db.allAsync(
      `SELECT DISTINCT ON (user_id)
         user_id, status, active_seconds, idle_seconds,
         keyboard_event_count, mouse_event_count,
         click_event_count, scroll_event_count,
         last_activity_at, last_heartbeat_at
       FROM activity_sessions
       WHERE session_date = $1
       ORDER BY user_id, last_heartbeat_at DESC`,
      [date]
    )

    const activityMap = {}
    for (const r of activityRows) activityMap[r.user_id] = r

    const now = Date.now()
    const result = employees.map(emp => {
      const act = activityMap[emp.id]
      const agentConnected = act ? secondsSince(act.last_heartbeat_at) < 180 : false
      const status = act
        ? (agentConnected ? act.status : 'OFFLINE')
        : 'OFFLINE'

      return {
        userId:             emp.id,
        name:               emp.name,
        employeeId:         emp.employee_id,
        department:         emp.department,
        attendanceId:       emp.attendance_id,
        checkIn:            emp.first_check_in,
        checkOut:           emp.last_check_out,
        attendanceStatus:   emp.attendance_status,
        totalWorkingMins:   emp.total_working_minutes,
        // Activity
        agentStatus:        agentConnected ? 'Connected' : 'Disconnected',
        status,
        activeSeconds:      act?.active_seconds      ?? 0,
        idleSeconds:        act?.idle_seconds        ?? 0,
        keyboardEvents:     act?.keyboard_event_count ?? 0,
        mouseEvents:        act?.mouse_event_count    ?? 0,
        clickEvents:        act?.click_event_count    ?? 0,
        scrollEvents:       act?.scroll_event_count   ?? 0,
        lastActivityAt:     act?.last_activity_at     ?? null,
        lastHeartbeatAt:    act?.last_heartbeat_at    ?? null,
      }
    })

    res.json(result)
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// ── GET /api/activity/hr/:userId/today ────────────────────────────────────────
// HR: one employee's full activity history for today (all heartbeat rows).
router.get('/hr/:userId/today', auth, requireHR, async (req, res) => {
  try {
    const { date } = nowIST()
    const rows = await db.allAsync(
      `SELECT * FROM activity_sessions
       WHERE user_id=$1 AND session_date=$2
       ORDER BY last_heartbeat_at ASC`,
      [req.params.userId, date]
    )
    res.json(rows)
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

module.exports = router
