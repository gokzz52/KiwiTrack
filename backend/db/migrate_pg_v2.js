/**
 * migrate_pg_v2.js
 * Adds missing verification_checks table to Supabase.
 * Run once: node db/migrate_pg_v2.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') })
const { pool } = require('./database')

const sql = `
CREATE TABLE IF NOT EXISTS verification_checks (
  id                      SERIAL PRIMARY KEY,
  user_id                 INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date                    TEXT    NOT NULL,
  session                 INTEGER NOT NULL DEFAULT 1,
  scheduled_time          TEXT    NOT NULL,
  actual_checkout_time    TEXT,
  checkin_time            TEXT,
  response_delay_seconds  INTEGER,
  status                  TEXT    NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','triggered','responded','no_response','cancelled')),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vcheck_user_date ON verification_checks(user_id, date);
`

async function run() {
  try {
    await pool.query(sql)
    console.log('✓ verification_checks table created')
    process.exit(0)
  } catch (err) {
    console.error('✗ Migration failed:', err.message)
    process.exit(1)
  }
}

run()
