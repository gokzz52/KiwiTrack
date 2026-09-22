'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('ktAgent', {
  // Called once after login — stores token + starts polling
  login:       (token, user) => ipcRenderer.invoke('login', { token, user }),

  // Called on sign-out
  logout:      ()            => ipcRenderer.invoke('logout'),

  // Called by renderer when DOM is ready — main process can now safely push messages
  ready:       ()            => ipcRenderer.invoke('window-ready'),

  // Get authoritative current state from main process
  getStatus:   ()            => ipcRenderer.invoke('get-status'),

  // Persistent storage
  get:         (key)         => ipcRenderer.invoke('get-stored', key),
  set:         (key, val)    => ipcRenderer.invoke('set-stored', key, val),

  // Open external URL
  openBrowser: (url)         => ipcRenderer.invoke('open-browser', url),

  // Push updates from main → renderer
  onStatusUpdate: (cb) => {
    const handler = (_e, data) => cb(data)
    ipcRenderer.on('status-update', handler)
    // Return a cleanup function
    return () => ipcRenderer.removeListener('status-update', handler)
  },
})
