import type { Role } from "./types"
import type { AccountStatus } from "./auth-flow"

export interface AuthUser {
  id: string
  name: string
  email: string
  role: Role
  status: AccountStatus
}

export interface AuthSession {
  user: AuthUser
  expiresAt: string
}
