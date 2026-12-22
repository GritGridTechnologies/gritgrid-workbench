"use client"

import * as React from "react"
import type { AuthUser } from "./auth-types"

interface AuthContextValue {
  user: AuthUser | null
  loading: boolean
  login: (email: string, password: string) => Promise<{ otpRequired: true; challenge: string }>
  verifyOtp: (challenge: string, code: string) => Promise<{ user: AuthUser } | { passwordChangeRequired: true; resetChallenge: string }>
  changePassword: (resetChallenge: string, newPassword: string) => Promise<void>
  resendOtp: (challenge: string) => Promise<void>
  logout: () => Promise<void>
  refresh: () => Promise<void>
}

const AuthContext = React.createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = React.useState<AuthUser | null>(null)
  const [loading, setLoading] = React.useState(true)

  const refresh = React.useCallback(async () => {
    try {
      const response = await fetch("/api/auth/session", { cache: "no-store" })
      if (!response.ok) throw new Error(`Session request failed with ${response.status}`)
      const session = (await response.json()) as { user?: AuthUser | null }
      setUser(session.user ?? null)
    } catch {
      // Keep an existing session during transient auth-service failures.
    } finally {
      setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  const login = React.useCallback(async (email: string, password: string) => {
    const response = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    })
    const payload = (await response.json().catch(() => null)) as
      | { otpRequired?: boolean; challenge?: string; detail?: string }
      | null
    if (!response.ok || !payload?.otpRequired || !payload.challenge) {
      throw Object.assign(new Error("Unable to sign in"), { status: response.status })
    }
    return { otpRequired: true as const, challenge: payload.challenge }
  }, [])

  const verifyOtp = React.useCallback(async (challenge: string, code: string) => {
    const response = await fetch("/api/auth/login/otp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ challenge, code }),
    })
    const payload = (await response.json().catch(() => null)) as
      | { user?: AuthUser; passwordChangeRequired?: boolean; resetChallenge?: string; detail?: string }
      | null
    if (response.ok && payload?.passwordChangeRequired && payload.resetChallenge)
      return { passwordChangeRequired: true as const, resetChallenge: payload.resetChallenge }
    if (!response.ok || !payload?.user) throw Object.assign(new Error("Unable to verify code"), { status: response.status })
    setUser(payload.user)
    return { user: payload.user }
  }, [])

  const resendOtp = React.useCallback(async (challenge: string) => {
    const response = await fetch("/api/auth/login/otp/resend", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ challenge }),
    })
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as { detail?: string } | null
      throw Object.assign(new Error("Unable to resend code"), { status: response.status })
    }
  }, [])

  const changePassword = React.useCallback(async (resetChallenge: string, newPassword: string) => {
    const response = await fetch("/api/auth/change-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resetChallenge, newPassword, purpose: "FORCED_FIRST_LOGIN" }),
    })
    if (!response.ok) throw Object.assign(new Error("Unable to change password"), { status: response.status })
  }, [])

  const logout = React.useCallback(async () => {
    const response = await fetch("/api/auth/logout", { method: "POST" })
    if (!response.ok) {
      // Keep client state consistent with the still-valid server session.
      throw new Error("Unable to sign out. Please try again.")
    }
    setUser(null)
  }, [])

  const value = React.useMemo(
    () => ({ user, loading, login, verifyOtp, resendOtp, changePassword, logout, refresh }),
    [user, loading, login, verifyOtp, resendOtp, changePassword, logout, refresh],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = React.useContext(AuthContext)
  if (!ctx) throw new Error("useAuth must be used within AuthProvider")
  return ctx
}