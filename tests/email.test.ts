import assert from "node:assert/strict"
import test from "node:test"
import { emailConfigured, emailMessages, sendEmail } from "../lib/email-core.ts"

const FAKE_KEY = "re_test_fake_key_not_real"
process.env.RESEND_API_KEY = FAKE_KEY
process.env.WORKBENCH_EMAIL_FROM = "GritGrid Workbench <no-reply@example.test>"

function mockFetch(statuses: number[], calls: Array<{ url: string; init: any }>) {
  let i = 0
  return async (url: string, init: any) => {
    calls.push({ url, init })
    const status = statuses[Math.min(i++, statuses.length - 1)]
    return { ok: status >= 200 && status < 300, status } as Response
  }
}
const noSleep = async () => {}

test("all five email kinds deliver via Resend with correct payload", async () => {
  const cases = [
    ["approval-request", emailMessages.approvalRequest("A User", "a@example.test", "Approve: https://example.test/approve?token=x")],
    ["acceptance", emailMessages.acceptance("A User")],
    ["rejection", emailMessages.rejection("A User")],
    ["otp", emailMessages.otp("123456")],
    ["login-notification", emailMessages.loginNotification("2026-12-22T00:00:00.000Z")],
  ] as const
  for (const [kind, msg] of cases) {
    const calls: any[] = []
    const result = await sendEmail(kind, "user@example.test", msg.subject, msg.text, {
      fetchFn: mockFetch([200], calls) as any, sleep: noSleep,
    })
    assert.equal(result.sent, true, kind)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, "https://api.resend.com/emails")
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${FAKE_KEY}`)
    const payload = JSON.parse(calls[0].init.body)
    assert.deepEqual(payload.to, ["user@example.test"])
    assert.equal(payload.subject, msg.subject)
    assert.ok(payload.from.includes("no-reply@example.test"))
  }
  assert.match(emailMessages.otp("123456").text, /123456/)
})

test("provider 5xx retries once then succeeds; 4xx does not retry", async () => {
  const calls: any[] = []
  const ok = await sendEmail("otp", "u@example.test", "s", "code 654321", {
    fetchFn: mockFetch([500, 200], calls) as any, sleep: noSleep,
  })
  assert.equal(ok.sent, true)
  assert.equal(calls.length, 2)

  const calls4: any[] = []
  const bad = await sendEmail("otp", "u@example.test", "s", "code 654321", {
    fetchFn: mockFetch([422], calls4) as any, sleep: noSleep,
  })
  assert.equal(bad.sent, false)
  assert.equal(bad.reason, "provider-422")
  assert.equal(calls4.length, 1)
})

test("network failure surfaces sent:false after retry, logs contain no secrets", async () => {
  const logs: string[] = []
  const orig = console.error
  console.error = (...args: any[]) => logs.push(args.join(" "))
  try {
    const result = await sendEmail("otp", "u@example.test", "s", "Your code is 999888", {
      fetchFn: (async () => { throw new Error("boom") }) as any, sleep: noSleep,
    })
    assert.equal(result.sent, false)
    assert.equal(result.reason, "provider-unreachable")
  } finally {
    console.error = orig
  }
  const joined = logs.join("\n")
  assert.match(joined, /workbench-email-failed/)
  assert.doesNotMatch(joined, /999888/)
  assert.doesNotMatch(joined, new RegExp(FAKE_KEY))
  assert.doesNotMatch(joined, /u@example\.test/)
})

test("unconfigured email fails closed and never calls the provider", async () => {
  const savedKey = process.env.RESEND_API_KEY
  const savedFrom = process.env.WORKBENCH_EMAIL_FROM
  delete process.env.RESEND_API_KEY
  delete process.env.WORKBENCH_EMAIL_FROM
  const logs: string[] = []
  const orig = console.error
  console.error = (...args: any[]) => logs.push(args.join(" "))
  try {
    assert.equal(emailConfigured(), false)
    let called = false
    const result = await sendEmail("approval-request", "owner@example.test", "s", "body", {
      fetchFn: (async () => { called = true; return { ok: true, status: 200 } }) as any, sleep: noSleep,
    })
    assert.equal(result.sent, false)
    assert.equal(result.reason, "email-not-configured")
    assert.equal(called, false)
  } finally {
    console.error = orig
    process.env.RESEND_API_KEY = savedKey
    process.env.WORKBENCH_EMAIL_FROM = savedFrom
  }
  assert.doesNotMatch(logs.join("\n"), /owner@example\.test/)
})
