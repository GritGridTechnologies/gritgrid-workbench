/** Minimal next/server stand-in for route-level unit tests. */
export class NextResponse extends Response {
  static json(body: unknown, init: ResponseInit = {}): NextResponse {
    const headers = new Headers(init.headers)
    headers.set("Content-Type", "application/json")
    return new NextResponse(JSON.stringify(body), { ...init, headers })
  }
}

export class NextRequest extends Request {
  nextUrl: URL
  constructor(url: string, init: RequestInit = {}) {
    super(url, init)
    this.nextUrl = new URL(url)
  }
}
