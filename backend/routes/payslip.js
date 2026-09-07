const router     = require('express').Router()
const multer     = require('multer')
const cloudinary = require('cloudinary').v2
const { CloudinaryStorage } = require('multer-storage-cloudinary')
const db         = require('../db/database')
const { auth, requireHR } = require('../middleware/auth')
const { notify } = require('./notificationHelper')

// ── Cloudinary config ─────────────────────────────────────────────────────────
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key:    process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
})

// ── Multer + Cloudinary storage ───────────────────────────────────────────────
const storage = new CloudinaryStorage({
  cloudinary,
  params: (req) => ({
    folder:        `kiwitrack/payslips/${req.params.userId}`,
    resource_type: 'raw',          // PDFs are raw (not image)
    format:        'pdf',
    public_id:     `payslip-${req.body.year}-${String(req.body.month).padStart(2, '0')}`,
    overwrite:     true,
  }),
})

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true)
    else cb(new Error('Only PDF files allowed'))
  },
})

// POST /api/payslip/upload/:userId — HR uploads payslip for an employee
router.post('/upload/:userId', auth, requireHR, upload.single('payslip'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'PDF file required' })

    const { month, year, net_pay } = req.body
    if (!month || !year) return res.status(400).json({ message: 'Month and year required' })

    const employee = await db.getAsync('SELECT id, name FROM users WHERE id = ?', [req.params.userId])
    if (!employee) return res.status(404).json({ message: 'Employee not found' })

    // Cloudinary returns the secure URL in req.file.path
    const fileUrl = req.file.path

    await db.runAsync(
      `INSERT INTO payslips (user_id, month, year, file_path, net_pay, uploaded_by)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(user_id,month,year) DO UPDATE SET
         file_path   = EXCLUDED.file_path,
         net_pay     = EXCLUDED.net_pay,
         generated_at = NOW(),
         uploaded_by = EXCLUDED.uploaded_by`,
      [req.params.userId, month, year, fileUrl, net_pay || null, req.user.id]
    )

    await db.runAsync(
      `INSERT INTO audit_logs (actor_id, actor_name, action, target_table, details)
       VALUES (?,?,?,?,?)`,
      [req.user.id, req.user.name, 'UPLOADED_PAYSLIP', 'payslips',
       `Uploaded ${month}/${year} payslip for ${employee.name}`]
    )

    res.json({ message: 'Payslip uploaded successfully', url: fileUrl })

    // Notify employee
    const monthName = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][month - 1]
    await notify(parseInt(req.params.userId), 'payslip_uploaded',
      'New Payslip Available',
      `Your payslip for ${monthName} ${year} has been uploaded`,
      '/employee/payslips')
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// GET /api/payslip/my — employee's own payslip list
router.get('/my', auth, async (req, res) => {
  try {
    const rows = await db.allAsync(
      `SELECT id, month, year, net_pay, generated_at FROM payslips
       WHERE user_id = ? ORDER BY year DESC, month DESC`,
      [req.user.id]
    )
    res.json(rows)
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// GET /api/payslip/download/:id — return Cloudinary URL as JSON
router.get('/download/:id', auth, async (req, res) => {
  try {
    const slip = await db.getAsync('SELECT * FROM payslips WHERE id = ?', [req.params.id])
    if (!slip) return res.status(404).json({ message: 'Payslip not found' })

    if (req.user.role === 'employee' && slip.user_id !== req.user.id)
      return res.status(403).json({ message: 'Access denied' })

    // Return the Cloudinary URL so frontend can open it directly
    res.json({ url: slip.file_path })
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

// GET /api/payslip/employee/:userId — HR gets list for one employee
router.get('/employee/:userId', auth, requireHR, async (req, res) => {
  try {
    const rows = await db.allAsync(
      `SELECT p.*, u.name AS employee_name FROM payslips p
       JOIN users u ON u.id = p.user_id
       WHERE p.user_id = ? ORDER BY p.year DESC, p.month DESC`,
      [req.params.userId]
    )
    res.json(rows)
  } catch (err) {
    res.status(500).json({ message: 'Server error', error: err.message })
  }
})

module.exports = router
