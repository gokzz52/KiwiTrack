require('dotenv').config()
const express  = require('express')
const cors     = require('cors')
const path     = require('path')
const session  = require('express-session')
const passport = require('passport')

const app = express()

// Middleware
const allowedOrigins = [
  'http://localhost:5173',
  'https://kiwi-track-gy9d.vercel.app',
  process.env.FRONTEND_URL,
].filter(Boolean)

app.use(cors({
  origin: (origin, cb) => {
    // Allow requests with no origin (mobile apps, curl, Postman)
    if (!origin) return cb(null, true)
    if (allowedOrigins.includes(origin)) return cb(null, true)
    console.warn(`CORS blocked origin: ${origin}`)
    cb(null, true) // Temporarily allow all for debugging
  },
  credentials: true,
}))
app.use(express.json())
app.use(express.urlencoded({ extended: true }))

// ── Session (only used during the Google OAuth redirect round-trip) ───────────
app.use(session({
  secret:            process.env.JWT_SECRET,
  resave:            false,
  saveUninitialized: false,
  cookie:            { secure: process.env.NODE_ENV === 'production', maxAge: 5 * 60 * 1000 },
}))
app.use(passport.initialize())
app.use(passport.session())
passport.serializeUser((user, done) => done(null, user))
passport.deserializeUser((user, done) => done(null, user))

// Routes
app.use('/api/auth',          require('./routes/auth'))
app.use('/api/attendance',    require('./routes/attendance'))
app.use('/api/verification',  require('./routes/verification'))
app.use('/api/leave',         require('./routes/leave'))
app.use('/api/permission',    require('./routes/permission'))
app.use('/api/payslip',       require('./routes/payslip'))
app.use('/api/hr',            require('./routes/hr'))
app.use('/api/settings',      require('./routes/settings'))
app.use('/api/notifications', require('./routes/notifications'))
app.use('/api/activity',     require('./routes/activity'))

// Health
app.get('/health', (req, res) => res.json({ status: 'ok', service: 'Attendance System API' }))

// 404
app.use((req, res) => res.status(404).json({ message: 'Route not found' }))

// Error handler
app.use((err, req, res, next) => {
  console.error(err.stack)
  res.status(500).json({ message: err.message || 'Internal server error' })
})

const PORT = process.env.PORT || 5000
app.listen(PORT, () => {
  console.log(`\n🚀 Attendance System API running on http://localhost:${PORT}`)
  console.log(`   Health: http://localhost:${PORT}/health\n`)
})
