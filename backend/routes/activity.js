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

    // Get all employees who have checked in today, plus the timestamp of their
    // most recent check_in log (needed for accurate live session duration when
    // the employee has had multiple check-in/check-out cycles today).
    const employees = await db.allAsync(
      `SELECT u.id, u.name, u.employee_id, u.department,
              a.id AS attendance_id,
              a.first_check_in, a.last_check_out, a.status AS attendance_status,
              a.total_working_minutes,
              (SELECT al.timestamp
               FROM attendance_logs al
               WHERE al.attendance_id = a.id AND al.action = 'check_in'
               ORDER BY al.timestamp DESC, al.id DESC
               LIMIT 1
              ) AS last_check_in_ts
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

    // ── IST "minutes since midnight" for the current moment ──────────────────
    // Used to compute the live elapsed minutes of any open check-in session.
    // Mirrors the same calculation used by the employee dashboard live ticker.
    const { ist: istNow } = nowIST()
    const nowISTMins = istNow.getUTCHours() * 60 + istNow.getUTCMinutes()

    // Convert a timestamp (HH:MM, HH:MM:SS, or full ISO UTC string) to IST
    // minutes since midnight.  Returns null if absent or unparseable.
    // Handles both plain time strings (already IST) and ISO timestamps (UTC).
    function tsToISTMins(ts) {
      if (!ts) return null
      if (ts.includes('T') || ts.includes('Z')) {
        // Full ISO UTC timestamp — convert to IST
        const d = new Date(ts)
        if (isNaN(d.getTime())) return null
        return (d.getUTCHours() * 60 + d.getUTCMinutes() + 330) % (24 * 60)
      }
      // Plain HH:MM or HH:MM:SS string already stored in IST
      const parts = ts.split(':').map(Number)
      if (parts.length < 2 || isNaN(parts[0]) || isNaN(parts[1])) return null
      return parts[0] * 60 + parts[1]
    }

    const result = employees.map(emp => {
      const act = activityMap[emp.id]
      const agentConnected = act ? secondsSince(act.last_heartbeat_at) < 180 : false
      const status = act
        ? (agentConnected ? act.status : 'OFFLINE')
        : 'OFFLINE'

      // ── Live session duration ─────────────────────────────────────────────
      // attendance.total_working_minutes only includes COMPLETED sessions
      // (check_in → check_out pairs).  If the employee is currently checked in
      // (no last_check_out for today), we add the elapsed minutes of the open
      // session so the HR SESSION column shows real-time worked time, exactly
      // as the employee dashboard does with its own live ticker.
      //
      // We use last_check_in_ts (the most recent check_in log entry) rather
      // than first_check_in so that multi-session days (check-in → check-out
      // → check-in again) are computed correctly from the start of the current
      // open session, not the start of the first session of the day.
      const base = emp.total_working_minutes || 0
      let liveWorkingMins = base
      if (!emp.last_check_out && emp.last_check_in_ts) {
        const checkInMins = tsToISTMins(emp.last_check_in_ts)
        if (checkInMins !== null) {
          const elapsed = Math.max(0, nowISTMins - checkInMins)
          liveWorkingMins = base + elapsed
        }
      }

      // ── Cap active/idle seconds to live session duration ─────────────────
      // The offline-recovery buffer in the desktop agent can replay multiple
      // accumulated heartbeats in a single send, causing active_seconds in the
      // DB to exceed the actual session duration. Cap both values so they
      // never exceed the total live session time (in seconds), which is the
      // true upper bound for any activity measurement.
      const liveSessionSecs = liveWorkingMins * 60
      const rawActiveSeconds = act?.active_seconds ?? 0
      const rawIdleSeconds   = act?.idle_seconds   ?? 0
      const totalRaw = rawActiveSeconds + rawIdleSeconds
      // Scale down proportionally if total exceeds session; otherwise keep as-is
      let cappedActiveSeconds, cappedIdleSeconds
      if (totalRaw > 0 && liveSessionSecs > 0 && totalRaw > liveSessionSecs) {
        const scale = liveSessionSecs / totalRaw
        cappedActiveSeconds = Math.round(rawActiveSeconds * scale)
        cappedIdleSeconds   = liveSessionSecs - cappedActiveSeconds
      } else {
        cappedActiveSeconds = rawActiveSeconds
        cappedIdleSeconds   = rawIdleSeconds
      }

      return {
        userId:             emp.id,
        name:               emp.name,
        employeeId:         emp.employee_id,
        department:         emp.department,
        attendanceId:       emp.attendance_id,
        checkIn:            emp.first_check_in,
        checkOut:           emp.last_check_out,
        attendanceStatus:   emp.attendance_status,
        totalWorkingMins:   liveWorkingMins,
        // Activity
        agentStatus:        agentConnected ? 'Connected' : 'Disconnected',
        status,
        activeSeconds:      cappedActiveSeconds,
        idleSeconds:        cappedIdleSeconds,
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
