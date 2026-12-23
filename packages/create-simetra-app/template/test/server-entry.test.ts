import { afterEach, describe, expect, it, vi } from "vitest"

// Entry перевіряє оточення при імпорті, а статичні імпорти піднімаються нагору
vi.hoisted(() => {
  vi.stubEnv("SIMETRA_APP_ORIGIN", "https://app.test")
})

vi.mock("@tanstack/react-start/server", () => ({
  createServerEntry: (entry: unknown) => entry,
  createStartHandler: () => () => new Response("unused"),
  defaultStreamHandler: () => undefined,
}))
vi.mock("../src/server/runtime", () => ({ serverHash: "hash" }))

import { PAYLOAD_MAX_BYTES } from "simetra/model"
import { LIMIT_REASONS } from "simetra/model"
import { BodyTooLarge } from "../src/server/body-limit"
import { createEntryFetch } from "../src/server"
import { useJournalCapture } from "./journal-capture"

const journal = useJournalCapture({}, { reset: false })

afterEach(() => vi.unstubAllEnvs())

const html = () =>
  new Response("<html></html>", { headers: { "content-type": "text/html" } })

/** Запит, що дійшов до «Start»: фіксуємо його і повертаємо задану відповідь. */
function entry(
  respond: (request: Request) => Response | Promise<Response> = html
) {
  const seen: Request[] = []
  const fetch = createEntryFetch(async (request: Request) => {
    seen.push(request)
    return respond(request)
  })
  return { fetch, seen }
}

const get = (headers: Record<string, string> = {}, path = "/") =>
  new Request(`https://app.test${path}`, { headers })

function socketRequest(headers: Record<string, string>, ip: string) {
  const request = get(headers)
  Object.defineProperty(request, "ip", { value: ip })
  return request
}

describe("client address", () => {
  it("socket source: overwrites a forged header with the socket address", async () => {
    const { fetch, seen } = entry()
    await fetch(socketRequest({ "x-simetra-client-ip": "6.6.6.6" }, "10.0.0.7"))
    expect(seen[0]!.headers.get("x-simetra-client-ip")).toBe("10.0.0.7")
  })

  it("socket source is the default and is named explicitly", async () => {
    vi.stubEnv("SIMETRA_CLIENT_IP_SOURCE", "socket")
    const { fetch, seen } = entry()
    await fetch(socketRequest({}, "10.0.0.8"))
    expect(seen[0]!.headers.get("x-simetra-client-ip")).toBe("10.0.0.8")
  })

  it("socket source without an address leaves no forged value", async () => {
    const { fetch, seen } = entry()
    await fetch(get({ "x-simetra-client-ip": "6.6.6.6" }))
    expect(seen[0]!.headers.get("x-simetra-client-ip")).toBeNull()
  })

  it("proxy source: takes the proxy header, a forged value never passes", async () => {
    vi.stubEnv("SIMETRA_CLIENT_IP_SOURCE", "x-real-ip")
    const { fetch, seen } = entry()
    await fetch(
      get({ "x-real-ip": "203.0.113.9", "x-simetra-client-ip": "6.6.6.6" })
    )
    expect(seen[0]!.headers.get("x-simetra-client-ip")).toBe("203.0.113.9")
  })

  it("proxy source without the proxy header drops the forged value", async () => {
    vi.stubEnv("SIMETRA_CLIENT_IP_SOURCE", "x-real-ip")
    const { fetch, seen } = entry()
    // Є адреса сокета: у режимі проксі її не можна брати як запасну
    await fetch(socketRequest({ "x-simetra-client-ip": "6.6.6.6" }, "10.0.0.7"))
    expect(seen[0]!.headers.get("x-simetra-client-ip")).toBeNull()
  })
})

describe("requestId of the boundary", () => {
  const UUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

  it("I-Ж3-3: a client value neither reaches the route nor the response", async () => {
    const { fetch, seen } = entry()
    const response = await fetch(
      get({ "x-simetra-request-id": "client-id", "request-id": "client-id" })
    )
    const routeSees = seen[0]!.headers.get("x-simetra-request-id")
    expect(routeSees).toMatch(UUID)
    expect(routeSees).not.toBe("client-id")
    expect(response.headers.get("request-id")).toBe(routeSees)
  })

  it("every request gets its own id, equal in route and response", async () => {
    const { fetch, seen } = entry()
    const a = await fetch(get())
    const b = await fetch(get())
    expect(a.headers.get("request-id")).toBe(
      seen[0]!.headers.get("x-simetra-request-id")
    )
    expect(a.headers.get("request-id")).not.toBe(b.headers.get("request-id"))
  })

  it("the id is the entry's even when the route answers with its own Request-Id", async () => {
    const { fetch, seen } = entry(
      () => new Response("x", { headers: { "request-id": "route-id" } })
    )
    const response = await fetch(get({}, "/_serverFn/x"))
    expect(response.headers.get("request-id")).toBe(
      seen[0]!.headers.get("x-simetra-request-id")
    )
  })

  it.each(["/api/auth/sign-in/email", "/assets/app.js"])(
    "413 on %s carries the same id in the body and the header",
    async (path) => {
      const { fetch } = entry()
      const response = await fetch(
        new Request(`https://app.test${path}`, {
          method: "POST",
          body: "x",
          headers: {
            "content-length": String(PAYLOAD_MAX_BYTES + 1),
            "x-simetra-request-id": "client-id",
          },
        })
      )
      expect(response.status).toBe(413)
      const body = (await response.json()) as { requestId: string }
      expect(body.requestId).toMatch(UUID)
      expect(response.headers.get("request-id")).toBe(body.requestId)
    }
  )

  it("a chunked overflow caught after Start carries the id of the request", async () => {
    const { fetch, seen } = entry(async (request) => {
      await request.text().catch(() => undefined)
      return html()
    })
    const chunk = new Uint8Array(PAYLOAD_MAX_BYTES / 2 + 1)
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(chunk)
        c.enqueue(chunk)
        c.close()
      },
    })
    const response = await fetch(
      new Request("https://app.test/api/auth/sign-in/email", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit & { duplex: "half" })
    )
    const json = (await response.json()) as { requestId: string }
    expect(json.requestId).toBe(seen[0]!.headers.get("x-simetra-request-id"))
    expect(response.headers.get("request-id")).toBe(json.requestId)
  })

  it("an asset response gets no Request-Id", async () => {
    const response = await entry().fetch(get({}, "/assets/app.js"))
    expect(response.headers.get("request-id")).toBeNull()
  })
})

// Р-Ж4-7: кожна відмова межі тіла — подія `info` з тим самим `requestId`, що у відповіді
describe("host.data-refusal of the body limit", () => {
  const refused = (requestId: string) => ({
    SeverityText: "INFO",
    Attributes: {
      requestId,
      code: "command.invalid",
      "http.status": 413,
      "attributes.reason": LIMIT_REASONS.payloadTooLarge,
    },
  })
  const oversized = () =>
    new Request("https://app.test/api/auth/sign-in/email", {
      method: "POST",
      body: "x",
      headers: { "content-length": String(PAYLOAD_MAX_BYTES + 1) },
    })

  it("is emitted for an oversized Content-Length", async () => {
    const response = await entry().fetch(oversized())
    const { requestId } = (await response.json()) as { requestId: string }
    expect(journal.named("host.data-refusal")).toMatchObject([
      refused(requestId),
    ])
  })

  // Форма входу до гідратації надсилається рідним POST (#492): введене — у тілі
  it("carries nothing typed into the refused form", async () => {
    const typed = "MadeUpPassword492"
    const response = await entry().fetch(
      new Request("https://app.test/login", {
        method: "POST",
        body: new URLSearchParams({ password: typed }),
        headers: { "content-length": String(PAYLOAD_MAX_BYTES + 1) },
      })
    )
    const text = await response.text()
    const { requestId } = JSON.parse(text) as { requestId: string }
    expect(journal.named("host.data-refusal")).toMatchObject([
      refused(requestId),
    ])
    expect(JSON.stringify(journal.lines)).not.toContain(typed)
    expect(text).not.toContain(typed)
  })

  it("carries traceId and spanId of a valid traceparent", async () => {
    const request = oversized()
    request.headers.set(
      "traceparent",
      "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    )
    await entry().fetch(request)
    expect(journal.named("host.data-refusal")).toMatchObject([
      {
        TraceId: "0af7651916cd43dd8448eb211c80319c",
        SpanId: "b7ad6b7169203331",
      },
    ])
  })

  it("is emitted when Start throws BodyTooLarge", async () => {
    const { fetch } = entry(() => {
      throw new BodyTooLarge()
    })
    const response = await fetch(get())
    const { requestId } = (await response.json()) as { requestId: string }
    expect(response.status).toBe(413)
    expect(journal.named("host.data-refusal")).toMatchObject([
      refused(requestId),
    ])
  })

  it("is emitted for a chunked overflow that Start swallows", async () => {
    const { fetch } = entry(async (request) => {
      await request.text().catch(() => undefined)
      return html()
    })
    const chunk = new Uint8Array(PAYLOAD_MAX_BYTES / 2 + 1)
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(chunk)
        c.enqueue(chunk)
        c.close()
      },
    })
    const response = await fetch(
      new Request("https://app.test/api/auth/sign-in/email", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit & { duplex: "half" })
    )
    const { requestId } = (await response.json()) as { requestId: string }
    expect(journal.named("host.data-refusal")).toMatchObject([
      refused(requestId),
    ])
  })

  it("is not emitted for a request within the limit", async () => {
    await entry().fetch(get())
    expect(journal.named("host.data-refusal")).toEqual([])
  })
})

describe("body limit", () => {
  it("refuses an oversized Content-Length without calling Start", async () => {
    const { fetch, seen } = entry()
    const response = await fetch(
      new Request("https://app.test/api/auth/sign-in/email", {
        method: "POST",
        body: "x",
        headers: { "content-length": String(PAYLOAD_MAX_BYTES + 1) },
      })
    )
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "command.invalid", reason: "payload-too-large" },
    })
    expect(seen).toHaveLength(0)
  })

  it("refuses a chunked body over the limit even when Start swallows the error", async () => {
    const { fetch } = entry(async (request) => {
      await request.text().catch(() => undefined)
      return html()
    })
    const chunk = new Uint8Array(PAYLOAD_MAX_BYTES / 2 + 1)
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(chunk)
        c.enqueue(chunk)
        c.close()
      },
    })
    const response = await fetch(
      new Request("https://app.test/api/auth/sign-in/email", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit & { duplex: "half" })
    )
    expect(response.status).toBe(413)
  })

  it("passes a body within the limit to Start", async () => {
    const { fetch, seen } = entry(
      async (request) => new Response(await request.text())
    )
    const response = await fetch(
      new Request("https://app.test/_serverFn/a", {
        method: "POST",
        body: "ok",
      })
    )
    expect(await response.text()).toBe("ok")
    expect(seen).toHaveLength(1)
  })
})

// Р-ПГ5Б-8, І5: межу тіла завантаження тримає маршрут файлу (`maxBytes`
// об'єкта), тож entry не застосовує `PAYLOAD_MAX_BYTES` лише до точного
// `POST /api/files/<сегмент>`
describe("body limit bypass of the upload route", () => {
  const oversized = (path: string, method = "POST") =>
    new Request(`https://app.test${path}`, {
      method,
      body: "x",
      headers: { "content-length": String(PAYLOAD_MAX_BYTES + 1) },
    })

  it("passes an oversized Content-Length of POST /api/files/<object> to the route", async () => {
    const { fetch, seen } = entry(() => Response.json({ ok: true }))
    const response = await fetch(oversized("/api/files/ClientFile"))
    expect(response.status).toBe(200)
    expect(seen).toHaveLength(1)
  })

  it("passes a chunked body over the payload limit to the route whole", async () => {
    const chunk = new Uint8Array(PAYLOAD_MAX_BYTES / 2 + 1)
    const { fetch } = entry(
      async (request) =>
        new Response(String((await request.arrayBuffer()).byteLength))
    )
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(chunk)
        c.enqueue(chunk)
        c.close()
      },
    })
    const response = await fetch(
      new Request("https://app.test/api/files/ClientFile", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit & { duplex: "half" })
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(String(2 * chunk.byteLength))
  })

  it.each([
    ["POST", "/api/files/ClientFile/extra"],
    ["POST", "/api/files/ClientFile/"],
    ["POST", "/api/files/"],
    ["POST", "/api/filesx"],
    ["POST", "/api/filesx/ClientFile"],
    ["PUT", "/api/files/ClientFile"],
    ["PATCH", "/api/files/ClientFile"],
  ])("keeps the limit on %s %s", async (method, path) => {
    const { fetch, seen } = entry()
    const response = await fetch(oversized(path, method))
    expect(response.status).toBe(413)
    expect(seen).toHaveLength(0)
  })
})

describe("response headers", () => {
  it("HTML: private no-store, Vary Cookie and the security headers", async () => {
    const response = await entry().fetch(get())
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    expect(response.headers.get("vary")).toContain("Cookie")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("referrer-policy")).toBe("same-origin")
    expect(response.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'none'"
    )
  })

  it("non-asset non-HTML response: no-store", async () => {
    const { fetch } = entry(() => Response.json({ a: 1 }))
    const response = await fetch(get({}, "/_serverFn/x"))
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
  })

  it("asset response is left untouched", async () => {
    const { fetch } = entry(
      () => new Response("js", { headers: { "cache-control": "immutable" } })
    )
    const response = await fetch(get({}, "/assets/app.js"))
    expect(response.headers.get("cache-control")).toBe("immutable")
  })

  // Р-ПГ5Б-9, І9: заголовки маршруту зливаються, а не затираються — на
  // заглушці відповіді читання файлу з власними CSP і кешем
  it("keeps the CSP and the cache policy a route sets, adding frame-ancestors", async () => {
    const { fetch } = entry(
      () =>
        new Response("bytes", {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": "attachment; filename*=UTF-8''a.bin",
            "x-content-type-options": "nosniff",
            "cross-origin-resource-policy": "same-origin",
            "content-security-policy": "sandbox; default-src 'none'",
            "cache-control": "private, no-store",
          },
        })
    )
    const response = await fetch(get({}, "/api/files/ClientFile/1"))
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''a.bin"
    )
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("cross-origin-resource-policy")).toBe(
      "same-origin"
    )
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none', frame-ancestors 'none'"
    )
    expect(response.headers.get("cache-control")).toBe("private, no-store")
  })

  // Політики CSP діють незалежно: `frame-ancestors` маршруту — у тій самій
  // політиці чи в другій через кому — не послаблює окремої політики entry
  it.each(["frame-ancestors *", "default-src 'none', frame-ancestors *"])(
    "keeps the entry's frame-ancestors a separate policy next to %s",
    async (policy) => {
      const { fetch } = entry(
        () =>
          new Response("x", { headers: { "content-security-policy": policy } })
      )
      const response = await fetch(get({}, "/x"))
      expect(response.headers.get("content-security-policy")).toBe(
        `${policy}, frame-ancestors 'none'`
      )
    }
  )

  // Addendum п. 1: свій кеш маршруту лишається лише з `no-store`; SSE MCP SDK
  // відповідає `no-cache, no-transform`, а `no-cache` дозволяє зберегти
  // приватну відповідь агента
  it("replaces a route cache policy without no-store", async () => {
    const { fetch } = entry(
      () =>
        new Response("event: message\n\n", {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-cache, no-transform",
          },
        })
    )
    const response = await fetch(
      new Request("https://app.test/mcp", { method: "POST", body: "{}" })
    )
    expect(response.headers.get("cache-control")).toBe("no-store")
  })

  it("sign-out response clears the client cache", async () => {
    const { fetch } = entry(() => Response.json({ success: true }))
    const response = await fetch(
      new Request("https://app.test/api/auth/sign-out", { method: "POST" })
    )
    expect(response.headers.get("clear-site-data")).toBe('"cache"')
  })

  it("other responses do not clear the client cache", async () => {
    const response = await entry().fetch(get())
    expect(response.headers.get("clear-site-data")).toBeNull()
  })
})
