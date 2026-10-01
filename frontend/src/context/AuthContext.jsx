import { createContext, useContext, useState, useEffect, useCallback } from 'react'
import api from '../api/axios'

const AuthContext = createContext(null)

// ── Decode JWT payload without verifying signature (client-side only) ─────────
// Used to get id/role/email/exp immediately from localStorage without a
// network call. The signature is always verified server-side on every request.
function decodeJWT(token) {
  try {
    const payload = token.split('.')[1]
    return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))
  } catch {
    return null
  }
}

function isTokenExpired(decoded) {
  if (!decoded?.exp) return true
  // exp is in seconds; give 60s buffer so we don't use a token about to expire
  return Date.now() / 1000 > decoded.exp - 60
}

export function AuthProvider({ children }) {
  // Seed user from localStorage immediately so the app can render without
  // waiting for a network round-trip on every page load.
  // We still verify with /auth/me in the background — if it fails (revoked,
  // role changed, account deactivated), we clear the session then.
  const [user,    setUser]    = useState(() => {
    try {
      const token = localStorage.getItem('token')
      const stored = localStorage.getItem('user')
      if (!token || !stored) return null
      const decoded = decodeJWT(token)
      if (isTokenExpired(decoded)) {
        localStorage.removeItem('token')
        localStorage.removeItem('user')
        return null
      }
      return JSON.parse(stored)
    } catch {
      return null
    }
  })
  // loading is false immediately if we have a cached valid user;
  // true only when we have a token but no cached user (or fresh page with token)
  const [loading, setLoading] = useState(() => {
    const token = localStorage.getItem('token')
    if (!token) return false
    try {
      const decoded = decodeJWT(token)
      if (isTokenExpired(decoded)) return false
      // If we have a cached user we can render immediately (loading=false)
      // but still fire a background verify
      return !localStorage.getItem('user')
    } catch {
      return false
    }
  })

  // Background token verification — runs once on mount.
  // If we already have a cached user, this is non-blocking (loading stays false).
  // If we have a token but no cached user, loading is true until this resolves.
  useEffect(() => {
    const token = localStorage.getItem('token')
    if (!token) { setLoading(false); return }

    const decoded = decodeJWT(token)
    if (isTokenExpired(decoded)) {
      localStorage.removeItem('token')
      localStorage.removeItem('user')
      setUser(null)
      setLoading(false)
      return
    }

    // Verify with server in background — this catches deactivated accounts,
    // role changes, and revoked tokens without blocking the initial render.
    api.get('/auth/me')
      .then(res => {
        setUser(res.data)
        localStorage.setItem('user', JSON.stringify(res.data))
      })
      .catch(() => {
        localStorage.removeItem('token')
        localStorage.removeItem('user')
        setUser(null)
      })
      .finally(() => setLoading(false))
  }, [])

  const login = useCallback(async (email, password) => {
    const res = await api.post('/auth/login', { email, password })
    const { token, user } = res.data
    localStorage.setItem('token', token)
    localStorage.setItem('user', JSON.stringify(user))
    setUser(user)
    return user
  }, [])

  const logout = useCallback(() => {
    localStorage.removeItem('token')
    localStorage.removeItem('user')
    setUser(null)
  }, [])

  const updateUser = useCallback((updates) => {
    const updated = { ...user, ...updates }
    localStorage.setItem('user', JSON.stringify(updated))
    setUser(updated)
  }, [user])

  // Called by GoogleCallback after OAuth redirect — stores user same as login()
  const setGoogleAuth = useCallback((googleUser) => {
    localStorage.setItem('user', JSON.stringify(googleUser))
    setUser(googleUser)
  }, [])

  return (
    <AuthContext.Provider value={{ user, loading, login, logout, updateUser, setGoogleAuth }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider')
  return ctx
}
