/**
 * migrate_pg.js
 * Runs once to create all tables in Supabase (PostgreSQL).
 * Safe to re-run — uses CREATE TABLE IF NOT EXISTS throughout.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') })
const { pool } = require('./database')

const schema = `
-- Users
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  name          TEXT        NOT NULL,
  email         TEXT        NOT NULL UNIQUE,
  password_hash TEXT        NOT NULL,
  role          TEXT        NOT NULL DEFAULT 'employee' CHECK(role IN ('employee','hr','admin')),
  employee_id   TEXT        UNIQUE,
  department    TEXT,
  designation   TEXT,
  manager_id    INTEGER     REFERENCES users(id),
  join_date     TEXT,
  phone         TEXT,
  personal_email TEXT,
  address       TEXT,
  emergency_contact_name  TEXT,
  emergency_contact_phone TEXT,
  profile_photo_url       TEXT,
  status        TEXT        NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive')),
  reset_token   TEXT,
  reset_expires BIGINT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Leave types
CREATE TABLE IF NOT EXISTS leave_types (
  id           SERIAL PRIMARY KEY,
  name         TEXT    NOT NULL UNIQUE,
  max_per_year INTEGER NOT NULL DEFAULT 12,
  is_paid      INTEGER NOT NULL DEFAULT 1
);

-- Leave balances
CREATE TABLE IF NOT EXISTS leave_balances (
  id            SERIAL PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  leave_type_id INTEGER NOT NULL REFERENCES leave_types(id),
  year          INTEGER NOT NULL,
  allocated     REAL    NOT NULL DEFAULT 0,
  used          REAL    NOT NULL DEFAULT 0,
  remaining     REAL    NOT NULL DEFAULT 0,
  UNIQUE(user_id, leave_type_id, year)
);

-- Attendance
CREATE TABLE IF NOT EXISTS attendance (
  id                    SERIAL PRIMARY KEY,
  user_id               INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date                  TEXT    NOT NULL,
  check_in              TEXT,
  check_out             TEXT,
  first_check_in        TEXT,
  last_check_out        TEXT,
  total_working_minutes INTEGER NOT NULL DEFAULT 0,
  status                TEXT    DEFAULT 'absent' CHECK(status IN ('present','absent','half_day','late','on_leave','holiday','weekend')),
  remarks               TEXT,
  UNIQUE(user_id, date)
);

-- Leave requests
CREATE TABLE IF NOT EXISTS leave_requests (
  id            SERIAL PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  leave_type_id INTEGER NOT NULL REFERENCES leave_types(id),
  start_date    TEXT    NOT NULL,
  end_date      TEXT    NOT NULL,
  days          REAL    NOT NULL DEFAULT 1,
  reason        TEXT    NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  approved_by   INTEGER REFERENCES users(id),
  approved_at   TEXT,
  comment       TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Permission requests
CREATE TABLE IF NOT EXISTS permission_requests (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date        TEXT    NOT NULL,
  from_time   TEXT    NOT NULL,
  to_time     TEXT    NOT NULL,
  hours       REAL    NOT NULL DEFAULT 1,
  reason      TEXT    NOT NULL,
  status      TEXT    NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT,
  comment     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Salary structures
CREATE TABLE IF NOT EXISTS salary_structures (
  id             SERIAL PRIMARY KEY,
  user_id        INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  basic          REAL    NOT NULL DEFAULT 0,
  hra            REAL    NOT NULL DEFAULT 0,
  allowances     REAL    NOT NULL DEFAULT 0,
  deductions     REAL    NOT NULL DEFAULT 0,
  pf             REAL    NOT NULL DEFAULT 0,
  net_pay        REAL    NOT NULL DEFAULT 0,
  effective_from TEXT    NOT NULL DEFAULT CURRENT_DATE::TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Payslips
CREATE TABLE IF NOT EXISTS payslips (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month        INTEGER NOT NULL,
  year         INTEGER NOT NULL,
  file_path    TEXT    NOT NULL,
  net_pay      REAL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  uploaded_by  INTEGER REFERENCES users(id),
  UNIQUE(user_id, month, year)
);

-- Holidays
CREATE TABLE IF NOT EXISTS holidays (
  id          SERIAL PRIMARY KEY,
  date        TEXT    NOT NULL UNIQUE,
  name        TEXT    NOT NULL,
  is_optional INTEGER NOT NULL DEFAULT 0,
  type        TEXT    NOT NULL DEFAULT 'gazetted' CHECK(type IN ('national','gazetted','restricted')),
  category    TEXT    NOT NULL DEFAULT 'General'
);

-- Company settings
CREATE TABLE IF NOT EXISTS company_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Attendance logs
CREATE TABLE IF NOT EXISTS attendance_logs (
  id            SERIAL PRIMARY KEY,
  attendance_id INTEGER NOT NULL REFERENCES attendance(id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL REFERENCES users(id)      ON DELETE CASCADE,
  date          TEXT    NOT NULL,
  action        TEXT    NOT NULL CHECK(action IN ('check_in','check_out')),
  timestamp     TEXT    NOT NULL,
  source        TEXT    NOT NULL DEFAULT 'web',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_logs_user_date ON attendance_logs(user_id, date);

-- Audit logs
CREATE TABLE IF NOT EXISTS audit_logs (
  id           SERIAL PRIMARY KEY,
  actor_id     INTEGER REFERENCES users(id),
  actor_name   TEXT,
  action       TEXT    NOT NULL,
  target_table TEXT,
  target_id    INTEGER,
  details      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Login history
CREATE TABLE IF NOT EXISTS login_history (
  id         SERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip_address TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Verification sessions
CREATE TABLE IF NOT EXISTS verification_sessions (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date         TEXT    NOT NULL,
  scheduled_at TEXT    NOT NULL,
  triggered_at TEXT,
  responded_at TEXT,
  status       TEXT    NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','triggered','responded','missed','cancelled')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- User notification prefs
CREATE TABLE IF NOT EXISTS user_notification_prefs (
  user_id                   INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  leave_status_updates      INTEGER NOT NULL DEFAULT 1,
  permission_status_updates INTEGER NOT NULL DEFAULT 1,
  payslip_available         INTEGER NOT NULL DEFAULT 1,
  verification_reminders    INTEGER NOT NULL DEFAULT 1,
  notification_sound        INTEGER NOT NULL DEFAULT 1
);
`

async function run() {
  try {
    await pool.query(schema)
    console.log('✓ All PostgreSQL tables created successfully')
    process.exit(0)
  } catch (err) {
    console.error('✗ Migration failed:', err.message)
    process.exit(1)
  }
}

run()
