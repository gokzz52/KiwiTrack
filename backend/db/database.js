const { Pool } = require('pg')

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('supabase.com')
    ? { rejectUnauthorized: false }
    : false,
})

pool.connect((err, client, release) => {
  if (err) { console.error('✗ PostgreSQL connection error:', err.message) }
  else      { console.log('✓ Connected to PostgreSQL (Supabase)'); release() }
})

// ── Convert SQLite ? placeholders to PostgreSQL $1 $2 … ───────────────────────
function convertPlaceholders(sql) {
  let i = 0
  return sql.replace(/\?/g, () => `$${++i}`)
}

// ── Mimic SQLite's db.getAsync — returns single row or undefined ──────────────
async function getAsync(sql, params = []) {
  const { rows } = await pool.query(convertPlaceholders(sql), params)
  return rows[0]
}

// ── Mimic SQLite's db.allAsync — returns array of rows ───────────────────────
async function allAsync(sql, params = []) {
  const { rows } = await pool.query(convertPlaceholders(sql), params)
  return rows
}

// ── Mimic SQLite's db.runAsync — returns { id, changes } ─────────────────────
// Appends RETURNING id automatically when INSERT is detected and no RETURNING clause exists
// Skips RETURNING id for tables known to not have an id column
const NO_ID_TABLES = ['company_settings']

async function runAsync(sql, params = []) {
  let query = convertPlaceholders(sql)

  const isInsert  = /^\s*INSERT/i.test(query)
  const hasReturn = /RETURNING/i.test(query)
  const hasNoId   = NO_ID_TABLES.some(t => query.toLowerCase().includes(t))

  if (isInsert && !hasReturn && !hasNoId) {
    query = query.replace(/;?\s*$/, ' RETURNING id')
  }

  const result = await pool.query(query, params)
  return {
    id:      result.rows?.[0]?.id ?? null,
    changes: result.rowCount ?? 0,
  }
}

// ── exec helper (used by migration script) ───────────────────────────────────
async function exec(sql) {
  await pool.query(sql)
}

module.exports = { getAsync, allAsync, runAsync, exec, pool }
