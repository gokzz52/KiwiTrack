/**
 * migrate_pg_v4.js
 * Adds activity_sessions table to Supabase for desktop agent monitoring.
 * Run once: node db/migrate_pg_v4.js
 *
 * What this creates:
 *   activity_sessions — one row per 30-second heartbeat from the desktop agent.
 *   Each row aggregates keyboard/mouse/click/scroll counts for that interval
 *   and tracks active vs idle time.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') })
const { pool } = require('./database')

const sql = `
CREATE TABLE IF NOT EXISTS activity_sessions (
  id                    SERIAL PRIMARY KEY,
  user_id               INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attendance_id         INTEGER REFERENCES attendance(id) ON DELETE SET NULL,
  status                TEXT    NOT NULL DEFAULT 'ACTIVE'
                        CHECK(status IN ('ACTIVE', 'IDLE', 'OFFLINE')),
  active_seconds        INTEGER NOT NULL DEFAULT 0,
  idle_seconds          INTEGER NOT NULL DEFAULT 0,
  keyboard_event_count  INTEGER NOT NULL DEFAULT 0,
  mouse_event_count     INTEGER NOT NULL DEFAULT 0,
  click_event_count     INTEGER NOT NULL DEFAULT 0,
  scroll_event_count    INTEGER NOT NULL DEFAULT 0,
  last_activity_at      TIMESTAMPTZ,
  last_heartbeat_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  session_date          TEXT    NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_activity_user_date
  ON activity_sessions(user_id, session_date);

CREATE INDEX IF NOT EXISTS idx_activity_heartbeat
  ON activity_sessions(last_heartbeat_at DESC);

-- View: latest status per employee (used by HR dashboard real-time monitor)
CREATE OR REPLACE VIEW employee_activity_status AS
SELECT DISTINCT ON (user_id)
  user_id,
  status,
  active_seconds,
  idle_seconds,
  keyboard_event_count,
  mouse_event_count,
  click_event_count,
  scroll_event_count,
  last_activity_at,
  last_heartbeat_at,
  session_date,
  attendance_id
FROM activity_sessions
ORDER BY user_id, last_heartbeat_at DESC;
`

async function run() {
  try {
    await pool.query(sql)
    console.log('✓ activity_sessions table + employee_activity_status view created')
    process.exit(0)
  } catch (err) {
    console.error('✗ Migration failed:', err.message)
    process.exit(1)
  }
}

run()
