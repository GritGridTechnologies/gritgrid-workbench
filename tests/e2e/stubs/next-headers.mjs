// E2E harness stub for next/headers cookies(): an in-process cookie jar
// shared with the test through globalThis so the test can assert that a
// session cookie was (or was not) issued.
const jar = (globalThis.__e2eCookieJar ??= new Map())

export async function cookies() {
  return {
    get(name) {
      const value = jar.get(name)
      return value === undefined ? undefined : { name, value }
    },
    set(name, value) {
      jar.set(name, value)
    },
    delete(name) {
      jar.delete(name)
    },
  }
}
