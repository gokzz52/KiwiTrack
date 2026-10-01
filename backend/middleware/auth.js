const jwt = require('jsonwebtoken')
const db  = require('../db/database')

// ── Routes that MUST have a fresh DB lookup (account status / role changes) ───
// All other authenticated routes trust the verified JWT payload, which is
// already signed by the server and expires in 8h — this avoids a Supabase
// round-trip on every single request while keeping security intact.
const REQUIRES_DB_LOOKUP = new Set([
  '/auth/me',
  '/auth/change-password',
])

const auth = async (req, res, next) => {
  const header = req.headers.authorization
  if (!header || !header.startsWith('Bearer '))
    return res.status(401).json({ message: 'No token provided' })

  const token = header.split(' ')[1]
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET)

    // For most routes: populate req.user directly from the JWT payload.
    // This is safe — the JWT was signed by us and has not expired.
    // status='active' was already checked at login time.
    req.user = {
      id:    decoded.id,
      role:  decoded.role,
      email: decoded.email,
      name:  decoded.name || '',
    }

    // For sensitive routes: do a fresh DB lookup to catch deactivated accounts
    // and role changes without waiting for the token to expire.
    const path = req.path
    if (REQUIRES_DB_LOOKUP.has(path)) {
      const user = await db.getAsync(
        'SELECT * FROM users WHERE id = ? AND status = ?',
        [decoded.id, 'active']
      )
      if (!user) return res.status(401).json({ message: 'User not found or inactive' })
      req.user = user
    }

    next()
  } catch {
    return res.status(401).json({ message: 'Invalid or expired token' })
  }
}

const requireHR = (req, res, next) => {
  if (req.user.role !== 'hr' && req.user.role !== 'admin')
    return res.status(403).json({ message: 'HR access required' })
  next()
}

const requireEmployee = (req, res, next) => {
  if (req.user.role !== 'employee')
    return res.status(403).json({ message: 'Employee access required' })
  next()
}

module.exports = { auth, requireHR, requireEmployee }
