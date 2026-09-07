/**
 * backend/routes/notifications.js
 *
 * GET  /api/notifications          — own unread + recent notifications
 * GET  /api/notifications/counts   — unread counts grouped by type category
 * PATCH /api/notifications/read-all — mark all as read
 * PATCH /api/notifications/:id/read — mark one as read
 */
const router = require('express').Router()
const db     = require('../db/database')
const { auth } = require('../middleware/auth')

// GET /api/notifications
// Returns last 50 notifications for the logged-in user
router.get('/', auth, async (req, res) => {
  try {
    const rows = await db.allAsync(
      `SELECT id, type, title, body, link, is_read, created_at
       FROM notifications
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
      [req.user.id]
    )
    res.json(rows)
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// GET /api/notifications/counts
// Returns unread counts per category — used by sidebar badges
// Categories: leave, permission, payslip (employee) + leave_submitted, permission_submitted (HR)
router.get('/counts', auth, async (req, res) => {
  try {
    const rows = await db.allAsync(
      `SELECT type, COUNT(*) AS count
       FROM notifications
       WHERE user_id = ? AND is_read = FALSE
       GROUP BY type`,
      [req.user.id]
    )

    // Aggregate into sidebar-friendly buckets
    const counts = { leave: 0, permission: 0, payslip: 0 }
    for (const row of rows) {
      const c = parseInt(row.count, 10)
      if (['leave_submitted', 'leave_approved', 'leave_rejected'].includes(row.type))
        counts.leave += c
      if (['permission_submitted', 'permission_approved', 'permission_rejected'].includes(row.type))
        counts.permission += c
      if (row.type === 'payslip_uploaded')
        counts.payslip += c
    }

    res.json(counts)
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// PATCH /api/notifications/read-all
// Mark all notifications as read for the logged-in user (optionally filtered by type prefix)
router.patch('/read-all', auth, async (req, res) => {
  try {
    const { category } = req.body  // 'leave' | 'permission' | 'payslip' | undefined (all)

    const typeMap = {
      leave:      ['leave_submitted', 'leave_approved', 'leave_rejected'],
      permission: ['permission_submitted', 'permission_approved', 'permission_rejected'],
      payslip:    ['payslip_uploaded'],
    }

    if (category && typeMap[category]) {
      const types = typeMap[category]
      const placeholders = types.map(() => '?').join(', ')
      await db.runAsync(
        `UPDATE notifications SET is_read = TRUE
         WHERE user_id = ? AND is_read = FALSE AND type IN (${placeholders})`,
        [req.user.id, ...types]
      )
    } else {
      await db.runAsync(
        `UPDATE notifications SET is_read = TRUE WHERE user_id = ? AND is_read = FALSE`,
        [req.user.id]
      )
    }

    res.json({ message: 'Marked as read' })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// PATCH /api/notifications/:id/read
// Mark single notification as read
router.patch('/:id/read', auth, async (req, res) => {
  try {
    await db.runAsync(
      `UPDATE notifications SET is_read = TRUE WHERE id = ? AND user_id = ?`,
      [req.params.id, req.user.id]
    )
    res.json({ message: 'Marked as read' })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

module.exports = router
