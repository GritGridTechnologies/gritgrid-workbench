"use client"

import * as React from "react"
import type { AuthUser } from "./auth-types"

interface AuthContextValue {
  user: AuthUser | null
  loading: boolean
  login: (email: string, password: string) => Promise<AuthUser>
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
      | { user?: AuthUser; detail?: string }
      | null
    if (!response.ok || !payload?.user) {
      // Carry only the HTTP status; the login page maps it to a safe
      // user-facing message and never echoes raw server detail.
      throw Object.assign(new Error("Unable to sign in"), { status: response.status })
    }
    setUser(payload.user)
    return payload.user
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
    () => ({ user, loading, login, logout, refresh }),
    [user, loading, login, logout, refresh],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = React.useContext(AuthContext)
  if (!ctx) throw new Error("useAuth must be used within AuthProvider")
  return ctx
}