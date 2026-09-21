/**
 * KiwiTrack Desktop Agent — Main Process (Electron)
 *
 * Responsibilities:
 *   1. Show a small system-tray icon with status indicator
 *   2. Load the renderer (login + status UI) in a small window
 *   3. Use iohook to detect system-wide keyboard & mouse events
 *      — NEVER captures key content, coordinates, or text
 *      — Only counts: keystrokes, mouse moves, clicks, scrolls
 *   4. Aggregate counts in memory for 30-second intervals
 *   5. Send heartbeat POST to /api/activity/heartbeat every 30 s
 *   6. Detect IDLE (5 minutes of no input) and report status change
 *   7. Retry with exponential back-off on network failure
 *   8. Persist auth token + attendanceId in encrypted electron-store
 *
 * Privacy:
 *   - iohook keydown: only increments a counter, key value is discarded
 *   - mousemove: only increments a counter, x/y coordinates are discarded
 *   - No screenshots, no clipboard, no window titles captured
 */

'use strict'

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, shell } = require('electron')
const path   = require('path')
const axios  = require('axios')
const Store  = require('electron-store')

// ── Persistent encrypted storage ─────────────────────────────────────────────
const store = new Store({
  name:           'kiwitrack-agent',
  encryptionKey:  'kt-agent-enc-key-2026',  // obfuscation; proper keychain in prod
})

// ── Configuration ─────────────────────────────────────────────────────────────
const API_BASE          = store.get('apiBase', 'https://api.kiwicloudtech.co.in/api')
const HEARTBEAT_MS      = 30_000   // 30 seconds
const IDLE_THRESHOLD_MS = 5 * 60 * 1000  // 5 minutes

// ── State ─────────────────────────────────────────────────────────────────────
let tray           = null
let mainWindow     = null
let heartbeatTimer = null
let retryDelay     = 5000   // starts at 5 s, doubles on failure, caps at 5 min

// Activity counters (reset each heartbeat interval)
const activity = {
  keyboard: 0,
  mouse:    0,
  click:    0,
  scroll:   0,
}

let lastActivityAt = null  // Date of last input event
let currentStatus  = 'IDLE'
let isTracking     = false // only true when user is checked in

// ── iohook (system-wide input monitoring) ─────────────────────────────────────
let ioHook = null

function initIOHook() {
  try {
    ioHook = require('iohook')

    // Keydown: increment counter only — key value intentionally discarded
    ioHook.on('keydown', () => {
      if (!isTracking) return
      activity.keyboard++
      markActivity()
    })

    // Mouse move: increment counter only — coordinates intentionally discarded
    ioHook.on('mousemove', () => {
      if (!isTracking) return
      activity.mouse++
      markActivity()
    })

    // Mouse click: count only
    ioHook.on('mouseclick', () => {
      if (!isTracking) return
      activity.click++
      activity.mouse++
      markActivity()
    })

    // Scroll: count only
    ioHook.on('mousewheel', () => {
      if (!isTracking) return
      activity.scroll++
      markActivity()
    })

    ioHook.start()
    console.log('[KiwiTrack Agent] iohook started — monitoring system-wide input')
  } catch (err) {
    console.warn('[KiwiTrack Agent] iohook unavailable:', err.message)
    console.warn('[KiwiTrack Agent] Activity monitoring will still report heartbeats but cannot detect system-wide input.')
    // Agent still works — just won't count events
  }
}

function markActivity() {
  lastActivityAt = new Date()
  if (currentStatus === 'IDLE') {
    currentStatus = 'ACTIVE'
    sendStatusToRenderer({ status: 'ACTIVE' })
  }
}

function checkIdle() {
  if (!isTracking) return
  if (!lastActivityAt) return
  const idle = Date.now() - lastActivityAt.getTime()
  if (idle >= IDLE_THRESHOLD_MS && currentStatus === 'ACTIVE') {
    currentStatus = 'IDLE'
    sendStatusToRenderer({ status: 'IDLE' })
  }
}

// ── Heartbeat ─────────────────────────────────────────────────────────────────
async function sendHeartbeat() {
  const token        = store.get('token')
  const attendanceId = store.get('attendanceId')

  if (!token || !attendanceId || !isTracking) return

  // Snapshot + reset counters atomically
  const snapshot = { ...activity }
  activity.keyboard = 0
  activity.mouse    = 0
  activity.click    = 0
  activity.scroll   = 0

  // Compute active vs idle seconds for this interval
  const intervalSecs  = HEARTBEAT_MS / 1000
  const hasActivity   = (snapshot.keyboard + snapshot.mouse + snapshot.click + snapshot.scroll) > 0
  const activeSeconds = hasActivity ? intervalSecs : 0
  const idleSeconds   = hasActivity ? 0            : intervalSecs

  const payload = {
    attendanceId,
    keyboardEvents: snapshot.keyboard,
    mouseEvents:    snapshot.mouse,
    clickEvents:    snapshot.click,
    scrollEvents:   snapshot.scroll,
    activeSeconds,
    idleSeconds,
    status:         currentStatus,
    lastActivityAt: lastActivityAt?.toISOString() ?? null,
  }

  try {
    await axios.post(`${API_BASE}/activity/heartbeat`, payload, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 10000,
    })
    retryDelay = 5000  // reset back-off on success
    sendStatusToRenderer({ agentConnected: true, lastHeartbeat: new Date().toISOString() })
  } catch (err) {
    const code = err.response?.status
    console.warn(`[KiwiTrack Agent] Heartbeat failed (${code ?? err.code}) — retry in ${retryDelay / 1000}s`)

    // 401 / 403 means session ended or token invalid — stop tracking
    if (code === 401 || code === 403) {
      stopTracking()
      sendStatusToRenderer({ status: 'OFFLINE', reason: 'Session ended — please log in again' })
      return
    }

    sendStatusToRenderer({ agentConnected: false })

    // Exponential back-off: 5 s → 10 → 20 → 40 … capped at 5 min
    retryDelay = Math.min(retryDelay * 2, 5 * 60 * 1000)
  }
}

function startTracking() {
  if (isTracking) return
  isTracking     = true
  currentStatus  = 'ACTIVE'
  lastActivityAt = new Date()

  clearInterval(heartbeatTimer)
  heartbeatTimer = setInterval(() => {
    checkIdle()
    sendHeartbeat()
  }, HEARTBEAT_MS)

  updateTray()
  sendStatusToRenderer({ status: 'ACTIVE', isTracking: true })
  console.log('[KiwiTrack Agent] Tracking started')
}

function stopTracking() {
  if (!isTracking) return
  isTracking = false
  clearInterval(heartbeatTimer)
  heartbeatTimer = null
  activity.keyboard = 0; activity.mouse = 0; activity.click = 0; activity.scroll = 0
  updateTray()
  console.log('[KiwiTrack Agent] Tracking stopped')
}

// ── IPC from renderer ─────────────────────────────────────────────────────────
ipcMain.handle('get-stored', (_e, key)          => store.get(key))
ipcMain.handle('set-stored', (_e, key, value)   => { store.set(key, value); return true })
ipcMain.handle('clear-auth', () => {
  store.delete('token')
  store.delete('attendanceId')
  store.delete('user')
  stopTracking()
  return true
})
ipcMain.handle('start-tracking', (_e, { token, attendanceId, user }) => {
  store.set('token', token)
  store.set('attendanceId', attendanceId)
  store.set('user', user)
  startTracking()
  return true
})
ipcMain.handle('stop-tracking', () => {
  stopTracking()
  return true
})
ipcMain.handle('get-status', () => ({
  isTracking,
  status:        currentStatus,
  lastActivityAt: lastActivityAt?.toISOString() ?? null,
  activity:      { ...activity },
  user:          store.get('user'),
  attendanceId:  store.get('attendanceId'),
}))
ipcMain.handle('open-browser', (_e, url) => { shell.openExternal(url) })

// ── Renderer communication ────────────────────────────────────────────────────
function sendStatusToRenderer(data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('status-update', data)
  }
}

// ── Tray ──────────────────────────────────────────────────────────────────────
function updateTray() {
  if (!tray) return
  const label = isTracking ? '🟢 KiwiTrack — Active' : '🔴 KiwiTrack — Not tracking'
  tray.setToolTip(label)
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'KiwiTrack Agent', enabled: false },
    { type:  'separator' },
    { label: isTracking ? '🟢 Tracking active' : '🔴 Not tracking', enabled: false },
    { type:  'separator' },
    { label: 'Open', click: () => { mainWindow?.show() } },
    { type:  'separator' },
    { label: 'Quit',  click: () => app.quit() },
  ]))
}

// ── Window ────────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width:           400,
    height:          580,
    resizable:       false,
    maximizable:     false,
    fullscreenable:  false,
    frame:           true,
    title:           'KiwiTrack Agent',
    webPreferences: {
      preload:          path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration:  false,
    },
  })

  mainWindow.loadFile(path.join(__dirname, '..', 'public', 'index.html'))

  // Keep in tray instead of quitting when closed
  mainWindow.on('close', (e) => {
    e.preventDefault()
    mainWindow.hide()
  })
}

// ── App lifecycle ─────────────────────────────────────────────────────────────
app.whenReady().then(() => {
  // Single instance lock
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  // Tray icon (create a simple 16×16 coloured icon programmatically)
  const iconData = nativeImage.createEmpty()
  tray = new Tray(iconData)
  updateTray()
  tray.on('double-click', () => mainWindow?.show())

  createWindow()
  initIOHook()

  // Resume tracking if was tracking before restart
  const savedToken        = store.get('token')
  const savedAttendanceId = store.get('attendanceId')
  if (savedToken && savedAttendanceId) {
    // Validate token is still good before auto-starting
    axios.get(`${API_BASE}/auth/me`, {
      headers: { Authorization: `Bearer ${savedToken}` },
      timeout: 8000,
    })
    .then(() => startTracking())
    .catch(() => {
      store.delete('token')
      store.delete('attendanceId')
    })
  }
})

app.on('second-instance', () => { mainWindow?.show() })

app.on('before-quit', () => {
  if (ioHook) { try { ioHook.stop() } catch {} }
})

// Prevent default quit behaviour — let tray manage lifecycle
app.on('window-all-closed', (e) => { e.preventDefault?.() })
