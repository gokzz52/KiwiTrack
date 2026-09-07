import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react'
import api from '../api/axios'
import { useAuth } from './AuthContext'

const NotificationContext = createContext(null)

const POLL_INTERVAL = 60_000 // 60 seconds

export function NotificationProvider({ children }) {
  const { user } = useAuth()
  const [counts, setCounts]   = useState({ leave: 0, permission: 0, payslip: 0 })
  const intervalRef           = useRef(null)

  const fetchCounts = useCallback(async () => {
    if (!user) return
    try {
      const res = await api.get('/notifications/counts')
      setCounts(res.data)
    } catch {
      // silent — never break the app over notifications
    }
  }, [user])

  useEffect(() => {
    if (!user) { setCounts({ leave: 0, permission: 0, payslip: 0 }); return }
    fetchCounts()
    intervalRef.current = setInterval(fetchCounts, POLL_INTERVAL)
    return () => clearInterval(intervalRef.current)
  }, [user, fetchCounts])

  // Call this when user visits a section — marks that category as read
  const markRead = useCallback(async (category) => {
    if (!counts[category]) return   // already zero, skip the request
    try {
      await api.patch('/notifications/read-all', { category })
      setCounts(prev => ({ ...prev, [category]: 0 }))
    } catch {
      // silent
    }
  }, [counts])

  return (
    <NotificationContext.Provider value={{ counts, fetchCounts, markRead }}>
      {children}
    </NotificationContext.Provider>
  )
}

export function useNotifications() {
  const ctx = useContext(NotificationContext)
  if (!ctx) throw new Error('useNotifications must be inside NotificationProvider')
  return ctx
}
