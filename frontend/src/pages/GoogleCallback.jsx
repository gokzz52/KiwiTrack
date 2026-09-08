/**
 * GoogleCallback.jsx
 * Handles the redirect from backend after Google OAuth.
 * Parses ?token=&user= from the URL, stores them exactly like
 * the existing email/password login does, then navigates.
 */
import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import LoadingSpinner from '../components/LoadingSpinner'

export default function GoogleCallback() {
  const navigate = useNavigate()
  const { setGoogleAuth } = useAuth()

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const token  = params.get('token')
    const userB64 = params.get('user')
    const error  = params.get('error')

    if (error || !token || !userB64) {
      navigate('/login?error=google_failed', { replace: true })
      return
    }

    try {
      const user = JSON.parse(atob(userB64.replace(/-/g, '+').replace(/_/g, '/')))
      localStorage.setItem('token', token)
      localStorage.setItem('user', JSON.stringify(user))
      setGoogleAuth(user)
      navigate(user.role === 'employee' ? '/employee/dashboard' : '/hr/dashboard', { replace: true })
    } catch {
      navigate('/login?error=google_failed', { replace: true })
    }
  }, []) // eslint-disable-line

  return (
    <div className="min-h-screen flex items-center justify-center">
      <LoadingSpinner />
    </div>
  )
}
