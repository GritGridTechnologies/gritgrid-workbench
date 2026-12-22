import "server-only"

/**
 * Email via Resend HTTP API, configured only by env:
 *   RESEND_API_KEY, WORKBENCH_EMAIL_FROM (verified sender), WORKBENCH_OWNER_EMAIL,
 *   WORKBENCH_BASE_URL (public origin for approval links).
 * If unconfigured we fail closed: log clearly, return sent:false, never fake-send.
 */
export type EmailResult = { sent: boolean; reason?: string }

export function emailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY?.trim() && process.env.WORKBENCH_EMAIL_FROM?.trim())
}

export async function sendEmail(to: string, subject: string, text: string): Promise<EmailResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim()
  const from = process.env.WORKBENCH_EMAIL_FROM?.trim()
  if (!apiKey || !from) {
    console.error(
      "[workbench-email] NOT CONFIGURED: set RESEND_API_KEY and WORKBENCH_EMAIL_FROM. Email not sent:",
      subject,
    )
    return { sent: false, reason: "email-not-configured" }
  }
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject, text }),
    })
    if (!response.ok) {
      console.error("[workbench-email] provider rejected send:", response.status, subject)
      return { sent: false, reason: `provider-${response.status}` }
    }
    return { sent: true }
  } catch (error) {
    console.error("[workbench-email] send failed:", error instanceof Error ? error.message : "unknown")
    return { sent: false, reason: "provider-unreachable" }
  }
}

export function ownerEmail(): string | null {
  return process.env.WORKBENCH_OWNER_EMAIL?.trim().toLowerCase() || null
}

export function baseUrl(): string {
  return (process.env.WORKBENCH_BASE_URL?.trim() || "https://workbench.gritgrid.in").replace(/\/$/, "")
}
