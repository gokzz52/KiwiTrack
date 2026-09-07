/**
 * migrate_pg_v3.js
 * Adds notifications inbox table to Supabase.
 * Run once: node db/migrate_pg_v3.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') })
const { pool } = require('./database')

const sql = `
CREATE TABLE IF NOT EXISTS notifications (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT    NOT NULL,
  title      TEXT    NOT NULL,
  body       TEXT,
  link       TEXT,
  is_read    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_notif_user_read ON notifications(user_id, is_read);
`

async function run() {
  try {
    await pool.query(sql)
    console.log('✓ notifications table created')
    process.exit(0)
  } catch (err) {
    console.error('✗ Migration failed:', err.message)
    process.exit(1)
  }
}

run()
