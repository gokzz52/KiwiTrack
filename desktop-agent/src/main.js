'use strict'

/**
 * KiwiTrack Desktop Agent — Main Process
 *
 * Root causes fixed in this version:
 *   1. sendStatusToRenderer was firing before the window finished loading —
 *      messages were dropped. Fix: renderer always calls getStatus() on load
 *      to get the authoritative current state. Main never relies on pushed
 *      messages for initial state.
 *   2. Two competing polling loops (one from app startup via /auth/me,
 *      one from renderer calling start-polling). Fix: ONE polling loop,
 *      started ONCE from main process on startup. Renderer never starts
 *      a second loop — it only calls getStatus().
 *   3. stopTracking was deleting attendanceId from store, causing the
 *      restart path to lose the session reference. Fix: don't delete
 *      attendanceId on stopTracking — it gets refreshed on next pollAttendance.
 *
 * Privacy: only event COUNTS are collected — never key values, coordinates,
 * screenshots, clipboard, or content of any kind.
 */

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, shell } = require('electron')
const path  = require('path')
const axios = require('axios')
const Store = require('electron-store')

// ── Persistent store ──────────────────────────────────────────────────────────
const store = new Store({
  name:          'kiwitrack-agent',
  encryptionKey: 'kt-agent-enc-key-2026',
})

// ── Constants ─────────────────────────────────────────────────────────────────
const API_BASE          = 'https://api.kiwicloudtech.co.in/api'
const HEARTBEAT_MS      = 60_000       // 1 minute
const IDLE_THRESHOLD_MS = 5 * 60_000  // 5 minutes
const POLL_MS           = 60_000       // attendance poll interval

// ── Runtime state ─────────────────────────────────────────────────────────────
let tray            = null
let mainWindow      = null
let heartbeatTimer  = null
let pollTimer       = null
let windowReady     = false  // true once renderer has fully loaded

// Activity counters — reset each heartbeat
const counts = { keyboard: 0, mouse: 0, click: 0, scroll: 0 }

let lastActivityAt = null
let currentStatus  = 'IDLE'
let isTracking     = false
let retryDelay     = 5_000   // exponential back-off for heartbeat failures

// ── uiohook-napi — system-wide keyboard/mouse (counts only) ──────────────────
let uioHook = null

function initIOHook() {
  try {
    const { uIOhook } = require('uiohook-napi')
    uioHook = uIOhook

    uioHook.on('keydown', () => {
      if (!isTracking) return
      counts.keyboard++
      onActivity()
    })
    uioHook.on('mousemove', () => {
      if (!isTracking) return
      counts.mouse++
      onActivity()
    })
    uioHook.on('mousedown', () => {
      if (!isTracking) return
      counts.click++
      counts.mouse++
      onActivity()
    })
    uioHook.on('wheel', () => {
      if (!isTracking) return
      counts.scroll++
      onActivity()
    })

    uioHook.start()
    console.log('[KiwiTrack] uiohook-napi started — system-wide input monitoring active')
  } catch (err) {
    console.warn('[KiwiTrack] uiohook-napi failed to start:', err.message)
    console.warn('[KiwiTrack] Heartbeats will still be sent but input events will not be counted')
  }
}

function onActivity() {
  lastActivityAt = new Date()
  if (currentStatus === 'IDLE') {
    currentStatus = 'ACTIVE'
    console.log('[KiwiTrack] Status → ACTIVE (input detected)')
    push({ status: 'ACTIVE' })
  }
}

function checkIdle() {
  if (!isTracking || !lastActivityAt) return
  const idleMs = Date.now() - lastActivityAt.getTime()
  if (idleMs >= IDLE_THRESHOLD_MS && currentStatus === 'ACTIVE') {
    currentStatus = 'IDLE'
    console.log('[KiwiTrack] Status → IDLE (no input for 5 minutes)')
    push({ status: 'IDLE' })
  }
}

// ── Tracking start/stop ───────────────────────────────────────────────────────
function startTracking(attendanceId) {
  if (isTracking) {
    console.log('[KiwiTrack] startTracking called but already tracking — ignored')
    return
  }

  isTracking     = true
  currentStatus  = 'ACTIVE'
  lastActivityAt = new Date()
  retryDelay     = 5_000

  // Store attendanceId so heartbeat can use it
  if (attendanceId) store.set('attendanceId', attendanceId)

  // Clear any existing timer before creating a new one
  clearInterval(heartbeatTimer)
  heartbeatTimer = setInterval(() => {
    checkIdle()
    sendHeartbeat()
  }, HEARTBEAT_MS)

  updateTray()
  console.log('[KiwiTrack] Tracking STARTED — attendanceId:', store.get('attendanceId'))

  // Push state to renderer — window may or may not be ready,
  // renderer will always call getStatus() on load to get authoritative state
  push({ isTracking: true, status: 'ACTIVE' })
}

function stopTracking() {
  if (!isTracking) return

  isTracking = false
  clearInterval(heartbeatTimer)
  heartbeatTimer = null
  counts.keyboard = 0; counts.mouse = 0; counts.click = 0; counts.scroll = 0

  // NOTE: intentionally NOT deleting attendanceId from store here.
  // pollAttendance will set it correctly on next check-in.
  // Deleting it caused a bug where restart couldn't find the session.

  updateTray()
  console.log('[KiwiTrack] Tracking STOPPED')
  push({ isTracking: false, status: 'OFFLINE' })
}

// ── Heartbeat ─────────────────────────────────────────────────────────────────
async function sendHeartbeat() {
  const token        = store.get('token')
  const attendanceId = store.get('attendanceId')

  if (!token || !attendanceId || !isTracking) return

  // Snapshot and reset counts atomically
  const snap = { ...counts }
  counts.keyboard = 0; counts.mouse = 0; counts.click = 0; counts.scroll = 0

  const hasActivity   = (snap.keyboard + snap.mouse + snap.click + snap.scroll) > 0
  const intervalSecs  = HEARTBEAT_MS / 1000
  const activeSeconds = hasActivity ? intervalSecs : 0
  const idleSeconds   = hasActivity ? 0 : intervalSecs

  const payload = {
    attendanceId,
    keyboardEvents: snap.keyboard,
    mouseEvents:    snap.mouse,
    clickEvents:    snap.click,
    scrollEvents:   snap.scroll,
    activeSeconds,
    idleSeconds,
    status:         currentStatus,
    lastActivityAt: lastActivityAt?.toISOString() ?? null,
  }

  try {
    await axios.post(`${API_BASE}/activity/heartbeat`, payload, {
      headers:  { Authorization: `Bearer ${token}` },
      timeout:  12000,
    })
    retryDelay = 5_000
    console.log(`[KiwiTrack] Heartbeat sent — status:${currentStatus} keys:${snap.keyboard} mouse:${snap.mouse}`)
    push({ agentConnected: true, lastHeartbeat: new Date().toISOString() })
  } catch (err) {
    const code = err.response?.status
    console.warn(`[KiwiTrack] Heartbeat failed (${code ?? err.code})`)

    if (code === 401 || code === 403) {
      // Token invalid — clear credentials and stop
      console.warn('[KiwiTrack] Token invalid — clearing auth, stopping tracking')
      store.delete('token')
      stopTracking()
      stopPoll()
      push({ isTracking: false, status: 'OFFLINE', reason: 'Session expired — please sign in again' })
      return
    }

    // Transient network error — do NOT stop tracking, just note it
    // Counts are already reset; lost interval is acceptable
    console.warn(`[KiwiTrack] Transient heartbeat failure — will retry next interval (${retryDelay / 1000}s back-off reset)`)
    retryDelay = Math.min(retryDelay * 2, 5 * 60_000)
    push({ agentConnected: false })
  }
}

// ── Attendance polling ────────────────────────────────────────────────────────
// Single polling loop — only ever started ONCE from app.whenReady().
// Renderer never creates its own polling loop.
async function pollAttendance() {
  const token = store.get('token')
  if (!token) return

  try {
    const res = await axios.get(`${API_BASE}/attendance/today`, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 10000,
    })

    const today     = res.data
    const checkedIn = today?.last_action === 'check_in' && !!today?.id

    if (checkedIn && !isTracking) {
      console.log('[KiwiTrack] Check-in detected → starting tracking (attendanceId:', today.id, ')')
      store.set('attendanceId', today.id)
      startTracking(today.id)
    } else if (!checkedIn && isTracking) {
      console.log('[KiwiTrack] Check-out detected → stopping tracking')
      stopTracking()
    } else if (checkedIn && isTracking) {
      // Already tracking correct session — just keep attendanceId in sync
      store.set('attendanceId', today.id)
    }
  } catch (err) {
    const code = err.response?.status
    if (code === 401) {
      console.warn('[KiwiTrack] Poll: token expired — clearing auth')
      store.delete('token')
      stopTracking()
      stopPoll()
      push({ isTracking: false, status: 'OFFLINE', reason: 'Session expired — please sign in again' })
    } else {
      // Network hiccup — log and continue polling next interval
      console.warn('[KiwiTrack] Poll failed (', code ?? err.code, ') — will retry next interval')
    }
  }
}

function startPoll() {
  // Guard: never create two polling loops
  if (pollTimer) return
  console.log('[KiwiTrack] Attendance polling started')
  pollAttendance()  // immediate first check
  pollTimer = setInterval(pollAttendance, POLL_MS)
}

function stopPoll() {
  clearInterval(pollTimer)
  pollTimer = null
  console.log('[KiwiTrack] Attendance polling stopped')
}

// ── Renderer communication ────────────────────────────────────────────────────
// push() sends a status update to the renderer IF the window is ready.
// If the window isn't ready yet, the message is dropped — that's intentional
// because the renderer calls getStatus() on load to get authoritative state.
function push(data) {
  if (mainWindow && !mainWindow.isDestroyed() && windowReady) {
    mainWindow.webContents.send('status-update', data)
  }
}

// ── IPC handlers ─────────────────────────────────────────────────────────────
ipcMain.handle('get-stored', (_e, key) => store.get(key))
ipcMain.handle('set-stored', (_e, key, val) => { store.set(key, val); return true })

// get-status: renderer calls this on load to get authoritative current state
ipcMain.handle('get-status', () => ({
  isTracking,
  status:        currentStatus,
  lastActivityAt: lastActivityAt?.toISOString() ?? null,
  user:          store.get('user'),
  attendanceId:  store.get('attendanceId'),
}))

// login: renderer calls this after successful login
ipcMain.handle('login', (_e, { token, user }) => {
  store.set('token', token)
  store.set('user', user)
  console.log('[KiwiTrack] User authenticated:', user.name)
  // Start polling if not already running
  startPoll()
  return true
})

// logout: clear everything
ipcMain.handle('logout', () => {
  store.delete('token')
  store.delete('user')
  store.delete('attendanceId')
  stopTracking()
  stopPoll()
  console.log('[KiwiTrack] User logged out')
  return true
})

// window-ready: renderer signals it has fully loaded — safe to push messages now
ipcMain.handle('window-ready', () => {
  windowReady = true
  console.log('[KiwiTrack] Window ready — current state: isTracking=' + isTracking + ' pollTimer=' + !!pollTimer)

  // If poll hasn't started yet (token validated but startPoll not called),
  // start it now. This covers the race where token validation completes
  // before or after the window loads.
  if (!pollTimer && store.get('token')) {
    console.log('[KiwiTrack] Window ready — starting poll (was not yet running)')
    startPoll()
  }

  // Push current state immediately to renderer
  push({ isTracking, status: currentStatus })
  return true
})

ipcMain.handle('open-browser', (_e, url) => { shell.openExternal(url) })

// ── Tray ──────────────────────────────────────────────────────────────────────
function updateTray() {
  if (!tray) return
  tray.setToolTip(isTracking ? '🟢 KiwiTrack — Monitoring active' : '⚫ KiwiTrack — Not monitoring')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'KiwiTrack Agent', enabled: false },
    { type: 'separator' },
    { label: isTracking ? '🟢 Monitoring active' : '⚫ Not monitoring', enabled: false },
    { type: 'separator' },
    { label: 'Open', click: () => mainWindow?.show() },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]))
}

// ── Window ────────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width:          400,
    height:         560,
    resizable:      false,
    maximizable:    false,
    fullscreenable: false,
    title:          'KiwiTrack Agent',
    webPreferences: {
      preload:          path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration:  false,
    },
  })

  mainWindow.loadFile(path.join(__dirname, '..', 'public', 'index.html'))

  // Reset windowReady flag when window reloads
  mainWindow.webContents.on('did-start-loading', () => { windowReady = false })

  // Minimize to tray instead of closing
  mainWindow.on('close', (e) => {
    e.preventDefault()
    mainWindow.hide()
  })
}

// ── App lifecycle ─────────────────────────────────────────────────────────────
app.whenReady().then(() => {
  // Single instance — second instance just focuses the window
  if (!app.requestSingleInstanceLock()) {
    console.log('[KiwiTrack] Another instance is already running — exiting')
    app.quit()
    return
  }

  tray = new Tray(nativeImage.createEmpty())
  updateTray()
  tray.on('double-click', () => mainWindow?.show())

  createWindow()
  initIOHook()

  // Start polling if a valid token is stored from a previous session
  const savedToken = store.get('token')
  if (savedToken) {
    console.log('[KiwiTrack] Saved token found — validating with /auth/me')
    axios.get(`${API_BASE}/auth/me`, {
      headers: { Authorization: `Bearer ${savedToken}` },
      timeout: 10000,
    })
    .then(res => {
      console.log('[KiwiTrack] Token valid — user:', res.data.name, '— starting poll')
      store.set('user', res.data)
      startPoll()
    })
    .catch(err => {
      console.warn('[KiwiTrack] Saved token invalid (' + (err.response?.status ?? err.code) + ') — clearing')
      store.delete('token')
      store.delete('attendanceId')
    })
  } else {
    console.log('[KiwiTrack] No saved token — waiting for login')
  }
})

app.on('second-instance', () => mainWindow?.show())

app.on('before-quit', () => {
  if (uioHook) { try { uioHook.stop() } catch {} }
})

// Keep alive in tray
app.on('window-all-closed', (e) => { if (e?.preventDefault) e.preventDefault() })
