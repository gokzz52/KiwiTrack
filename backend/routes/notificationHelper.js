/**
 * notificationHelper.js
 * Lightweight helper to insert a notification row.
 * Never throws — notifications must never break the main request.
 */
const db = require('../db/database')

/**
 * @param {number} userId   - recipient user id
 * @param {string} type     - 'leave_submitted' | 'leave_approved' | 'leave_rejected'
 *                            'permission_submitted' | 'permission_approved' | 'permission_rejected'
 *                            'payslip_uploaded'
 * @param {string} title    - short headline
 * @param {string} body     - detail text
 * @param {string} link     - frontend path to navigate to on click
 */
async function notify(userId, type, title, body, link) {
  try {
    await db.runAsync(
      `INSERT INTO notifications (user_id, type, title, body, link)
       VALUES (?, ?, ?, ?, ?)`,
      [userId, type, title, body || null, link || null]
    )
  } catch (err) {
    console.error('[notify] failed silently:', err.message)
  }
}

module.exports = { notify }
