/**
 * preload.js — Context bridge between renderer and main process.
 * Exposes a minimal, typed API — never exposes raw ipcRenderer.
 */
'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('ktAgent', {
  // Storage
  get:          (key)         => ipcRenderer.invoke('get-stored', key),
  set:          (key, value)  => ipcRenderer.invoke('set-stored', key, value),
  clearAuth:    ()            => ipcRenderer.invoke('clear-auth'),

  // Tracking control
  startPolling:  (token, user) => ipcRenderer.invoke('start-polling', { token, user }),
  startTracking: (data)        => ipcRenderer.invoke('start-tracking', data),
  stopTracking:  ()            => ipcRenderer.invoke('stop-tracking'),
  getStatus:     ()            => ipcRenderer.invoke('get-status'),

  // Misc
  openBrowser:  (url)         => ipcRenderer.invoke('open-browser', url),

  // Status updates pushed from main
  onStatusUpdate: (cb) => {
    ipcRenderer.on('status-update', (_e, data) => cb(data))
    return () => ipcRenderer.removeAllListeners('status-update')
  },
})
