// Маршрут завантаження файлу (спека профілю postgres §8.2, інваріанти І1–І7,
// І11–І14 плану #128): запити йдуть через `createEntryFetch`, бо виняток межі
// тіла й заголовки ставить entry; сховище — фальшивий `FileStore`, що рахує
// виклики й тримає байти в пам'яті.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const verifySession = vi.hoisted(() => vi.fn())
const checkUpload = vi.hoisted(() => vi.fn())
const attachFile = vi.hoisted(() => vi.fn())
const fileStore = vi.hoisted(() => vi.fn())
const getRuntime = vi.hoisted(() => vi.fn())
vi.mock("@tanstack/react-start/server", () => ({
  createServerEntry: (entry: unknown) => entry,
  createStartHandler: () => () => new Response("unused"),
  defaultStreamHandler: () => undefined,
}))
vi.mock("../src/server/auth", () => ({ verifySession }))
vi.mock("../src/server/runtime", () => ({ getRuntime, serverHash: "hash" }))
vi.mock("../src/server/files", () => ({ fileStore }))

import { CommandFailure } from "simetra/model"
import { FileStoreError } from "simetra/server"
import { useJournalCapture } from "./journal-capture"

const journal = useJournalCapture(
  { SIMETRA_JOURNAL_FULL: "1" },
  { reset: false }
)

const APP = "https://app.test"
const OBJECT = "0b9a2f55-6f7c-4d1e-9a7b-1c2d3e4f5a6b"
const PLAIN = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f"
const MAX = 10
const USER = { sub: "user-1", is_anonymous: false }
const LIMITS = { maxBytes: MAX, mediaTypes: ["text/plain"], instance: "inst" }
// Значення, яких не має бути в жодній події журналу (І12)
const SECRET_NAME = "secret-name-7f3a.txt"
const SECRET_FIELD = "secret-field-91bc"

const catalog = {
  objects: [
    {
      id: OBJECT,
      kind: "Catalog",
      name: "ClientFile",
      storage: { maxBytes: MAX, mediaTypes: ["text/plain"] },
    },
    { id: PLAIN, kind: "Catalog", name: "Client" },
  ],
}
const runtimeView = { catalog, checkUpload, attachFile }

/** Фальшиве сховище: читає потік сам, як `put` адаптера, і рахує виклики. */
function memoryStore() {
  const objects = new Map<string, Uint8Array>()
  const calls = {
    put: [] as { key: string; maxBytes: number }[],
    del: [] as string[],
  }
  const store = {
    objects,
    calls,
    async put(
      key: string,
      body: ReadableStream<Uint8Array>,
      options: { contentType: string; maxBytes: number; instance: string }
    ) {
      calls.put.push({ key, maxBytes: options.maxBytes })
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of body) {
        size += chunk.byteLength
        if (size > options.maxBytes) {
          throw new FileStoreError("too-large", "body exceeds maxBytes")
        }
        chunks.push(chunk)
      }
      objects.set(key, Buffer.concat(chunks))
      return { size }
    },
    async delete(key: string) {
      calls.del.push(key)
      objects.delete(key)
    },
  }
  return store
}
let store: ReturnType<typeof memoryStore>

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url")
const META = encode({ name: SECRET_NAME, fields: { note: SECRET_FIELD } })

/** Тіло, що рахує читання: `highWaterMark: 0` — без читання наперед. */
function countedBody(bytes = 4) {
  const state = { pulls: 0 }
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls += 1
        controller.enqueue(new Uint8Array(bytes))
        controller.close()
      },
    },
    { highWaterMark: 0 }
  )
  return { body, state }
}

function upload(
  options: {
    path?: string
    headers?: Record<string, string>
    body?: ReadableStream<Uint8Array> | Uint8Array | null
    meta?: string | null
  } = {}
) {
  const headers: Record<string, string> = {
    origin: APP,
    "content-type": "text/plain",
    ...options.headers,
  }
  const meta = options.meta === undefined ? META : options.meta
  if (meta !== null) headers["x-simetra-file"] = meta
  return new Request(`${APP}${options.path ?? `/api/files/${OBJECT}`}`, {
    method: "POST",
    headers,
    body: options.body === undefined ? new Uint8Array(4) : options.body,
    duplex: "half",
  } as RequestInit & { duplex: "half" })
}

let fetch: (request: Request) => Promise<Response>

// Entry імпортується після шпигуна журналу: при імпорті він перевіряє
// оточення й створює журнал процесу в повному режимі, і його подія старту
// має потрапити в перехоплення, а не у вивід тесту
beforeEach(async () => {
  vi.stubEnv("SIMETRA_APP_ORIGIN", APP)
  if (fetch !== undefined) return
  const { createEntryFetch } = await import("../src/server")
  const { handleFileUpload } = await import("../src/server/file-routes")
  fetch = createEntryFetch((request: Request) =>
    request.method === "POST" &&
    /^\/api\/files\/[^/]+$/.test(new URL(request.url).pathname)
      ? handleFileUpload(request)
      : new Response(null, { status: 404 })
  )
})

/** Сесія за cookie запиту: паралельні завантаження різних користувачів. */
function sessionsByCookie() {
  verifySession.mockImplementation(async (headers: Headers) =>
    headers.get("cookie") === "u=2"
      ? { sub: "user-2", is_anonymous: false }
      : USER
  )
}
const asUser2 = { cookie: "u=2" }

beforeEach(() => {
  vi.stubEnv("SIMETRA_APP_ORIGIN", APP)
  store = memoryStore()
  fileStore.mockReset().mockImplementation(() => store)
  verifySession.mockReset().mockResolvedValue(USER)
  checkUpload.mockReset().mockResolvedValue(LIMITS)
  attachFile.mockReset().mockResolvedValue({ rows: [null], changes: [] })
  getRuntime.mockReset().mockResolvedValue({ withRequest: () => runtimeView })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe("upload: success", () => {
  it("writes the bytes under a server key and creates the row", async () => {
    const response = await fetch(
      upload({ headers: { "content-type": "Text/Plain; charset=utf-8" } })
    )
    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      ok: true
      id: string
      requestId: string
    }
    expect(body).toEqual({
      ok: true,
      id: expect.any(String),
      requestId: response.headers.get("request-id"),
    })
    const key = `o/${OBJECT}/${body.id}`
    expect(store.calls.put).toEqual([{ key, maxBytes: MAX }])
    expect(store.objects.get(key)?.byteLength).toBe(4)
    expect(checkUpload).toHaveBeenCalledWith(USER, {
      object: { kind: "Catalog", name: "ClientFile" },
      scope: undefined,
    })
    expect(attachFile).toHaveBeenCalledWith(USER, {
      object: { kind: "Catalog", name: "ClientFile" },
      scope: undefined,
      id: body.id,
      name: SECRET_NAME,
      fields: { note: SECRET_FIELD },
      size: 4,
      contentType: "text/plain",
    })
  })
})

describe("upload: admission (І1, І2)", () => {
  it.each([
    ["no session", null],
    ["an anonymous session", { sub: "anon", is_anonymous: true }],
  ])("answers 401 for %s, nothing stored", async (_case, claims) => {
    verifySession.mockResolvedValue(claims)
    const { body, state } = countedBody()
    const response = await fetch(upload({ body }))
    expect(response.status).toBe(401)
    expect(store.calls.put).toEqual([])
    expect(checkUpload).not.toHaveBeenCalled()
    expect(state.pulls).toBe(0)
  })

  it("answers 403 for a cross-site POST before the session is read", async () => {
    const response = await fetch(
      upload({ headers: { origin: "https://evil.test" } })
    )
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ reason: "origin" })
    expect(verifySession).not.toHaveBeenCalled()
    expect(store.calls.put).toEqual([])
  })

  it("answers 404 files-not-configured without storage", async () => {
    fileStore.mockReturnValue(undefined)
    const response = await fetch(upload())
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({
      reason: "files-not-configured",
    })
  })
})

describe("upload: rights to write bytes (І3)", () => {
  it("answers 403 when checkUpload refuses, nothing stored", async () => {
    checkUpload.mockResolvedValue(null)
    const { body, state } = countedBody()
    const response = await fetch(upload({ body }))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ reason: "file-forbidden" })
    expect(store.calls.put).toEqual([])
    expect(attachFile).not.toHaveBeenCalled()
    expect(state.pulls).toBe(0)
  })

  it.each([
    ["an object without storage", `/api/files/${PLAIN}`],
    ["an unknown UUID", "/api/files/9f9f9f9f-9f9f-4f9f-8f9f-9f9f9f9f9f9f"],
    ["a logical name", "/api/files/ClientFile"],
    ["an encoded slash", `/api/files/${OBJECT}%2Fx`],
  ])(
    "answers the same 403 for %s, before the body and checkUpload",
    async (_case, path) => {
      const { body, state } = countedBody()
      const response = await fetch(upload({ path, body }))
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ reason: "file-forbidden" })
      expect(checkUpload).not.toHaveBeenCalled()
      expect(store.calls.put).toEqual([])
      expect(state.pulls).toBe(0)
    }
  )
})

describe("upload: body bound (І4)", () => {
  it("answers 413 for a Content-Length over maxBytes before the body", async () => {
    const { body, state } = countedBody(MAX + 1)
    const response = await fetch(
      upload({ body, headers: { "content-length": String(MAX + 1) } })
    )
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({ reason: "file-too-large" })
    expect(store.calls.put).toEqual([])
    expect(state.pulls).toBe(0)
  })

  it("answers 413 for a streamed body over maxBytes, no bytes stored", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX))
        controller.enqueue(new Uint8Array(1))
        controller.close()
      },
    })
    const response = await fetch(upload({ body }))
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({ reason: "file-too-large" })
    // Межа `put` — `maxBytes` об'єкта, а не межа тіла entry
    expect(store.calls.put).toMatchObject([{ maxBytes: MAX }])
    expect(store.objects.size).toBe(0)
    expect(attachFile).not.toHaveBeenCalled()
  })

  it("answers 415 for an encoded body before reading it", async () => {
    const { body, state } = countedBody()
    const response = await fetch(
      upload({ body, headers: { "content-encoding": "gzip" } })
    )
    expect(response.status).toBe(415)
    expect(await response.json()).toMatchObject({
      reason: "file-encoding-not-allowed",
    })
    expect(store.calls.put).toEqual([])
    expect(state.pulls).toBe(0)
  })
})

describe("upload: media type (І6)", () => {
  it.each([
    ["a type outside mediaTypes", { "content-type": "text/html" }],
    ["no Content-Type", { "content-type": "" }],
  ])("answers 415 for %s, nothing stored", async (_case, headers) => {
    const response = await fetch(upload({ headers }))
    expect(response.status).toBe(415)
    expect(await response.json()).toMatchObject({
      reason: "file-type-not-allowed",
    })
    expect(store.calls.put).toEqual([])
  })
})

describe("upload: metadata header (І7)", () => {
  it.each([
    ["an id field", encode({ name: "a", id: OBJECT })],
    ["an extra field", encode({ name: "a", path: "x" })],
    ["no name", encode({ fields: {} })],
    ["a non-object", encode(["a"])],
    ["not JSON", Buffer.from("{name").toString("base64url")],
    ["not base64url", "e30=+/"],
    // Валідний JSON, лише довший за межу: інакше відмову дав би розбір
    ["a value over the length bound", encode({ name: "a".repeat(6134) })],
    ["no header", null],
  ])("answers 400 for %s, nothing stored", async (_case, meta) => {
    const { body, state } = countedBody()
    const response = await fetch(upload({ meta, body }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      reason: "file-header-invalid",
    })
    expect(checkUpload).not.toHaveBeenCalled()
    expect(store.calls.put).toEqual([])
    expect(state.pulls).toBe(0)
  })
})

describe("upload: metadata header bound", () => {
  it("accepts a header of exactly 8192 characters", async () => {
    const meta = encode({ name: "a".repeat(6133) })
    expect(meta).toHaveLength(8192)
    expect((await fetch(upload({ meta }))).status).toBe(201)
  })
})

describe("upload: compensating delete (І11)", () => {
  it("deletes its own bytes when attachFile refuses with not_applied", async () => {
    attachFile.mockRejectedValue(
      new CommandFailure({
        code: "command.rejected",
        reason: "storage.attach-invalid",
        fate: "not_applied",
      })
    )
    const response = await fetch(upload())
    expect(response.status).toBe(409)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toEqual({
      ok: false,
      error: {
        code: "command.rejected",
        reason: "storage.attach-invalid",
        fate: "not_applied",
      },
      requestId: response.headers.get("request-id"),
    })
    expect(store.calls.del).toEqual([store.calls.put[0]!.key])
    expect(store.objects.size).toBe(0)
  })

  it.each([
    [
      "unknown",
      new CommandFailure({ code: "command.internal", fate: "unknown" }),
    ],
    [
      "applied",
      new CommandFailure({ code: "command.internal", fate: "applied" }),
    ],
    [
      "a CommandFailure without fate",
      new CommandFailure({ code: "command.internal" }),
    ],
    ["a foreign exception", new Error("connection reset")],
  ])("keeps the bytes for %s", async (_case, error) => {
    attachFile.mockRejectedValue(error)
    const response = await fetch(upload())
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { fate: expect.stringMatching(/^(unknown|applied)$/) },
    })
    expect(store.calls.del).toEqual([])
    expect(store.objects.size).toBe(1)
  })

  it.each([
    ["command.unauthenticated", 401],
    ["command.forbidden", 403],
    ["command.invalid", 400],
    ["command.rejected", 409],
    ["command.unavailable", 503],
    ["command.conflict", 500],
  ] as const)("maps %s to %i", async (code, status) => {
    attachFile.mockRejectedValue(new CommandFailure({ code, fate: "unknown" }))
    const response = await fetch(upload())
    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code, fate: "unknown" },
    })
  })
})

/**
 * Сховище, чий перший `put` чекає зовнішнього сигналу й до нього не читає
 * потік; наступні проходять одразу, тож мутація ліміту дає чітку відповідь,
 * а не зависання тесту.
 */
function heldStore() {
  const held = memoryStore()
  const gates: (() => void)[] = []
  const started: string[] = []
  return Object.assign(held, {
    gates,
    started,
    put: async (key: string, body: ReadableStream<Uint8Array>) => {
      held.calls.put.push({ key, maxBytes: MAX })
      started.push(key)
      if (started.length === 1)
        await new Promise<void>((resolve) => gates.push(resolve))
      // Обрив потоку маршрутом видно тут: читання кидає
      for await (const chunk of body) void chunk
      held.objects.set(key, new Uint8Array(4))
      return { size: 4 }
    },
  })
}

/** Мікрозадачі маршруту до першого очікування `put`. */
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Promise.resolve()
  if (!check()) await new Promise((resolve) => setImmediate(resolve))
  expect(check()).toBe(true)
}

describe("upload: attach window (І11)", () => {
  it("cuts the stream put reads when the window runs out, deletes, refuses", async () => {
    vi.stubEnv("SIMETRA_FILES_ATTACH_WINDOW_SECONDS", "1")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    // Клієнт надіслав шматок і далі мовчить: без обриву `put` чекав би вічно
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1))
      },
    })
    const put = store.put.bind(store)
    let failure: unknown
    let reading = false
    store.put = async (...args: Parameters<typeof put>) => {
      reading = true
      try {
        return await put(...args)
      } catch (error) {
        failure = error
        throw error
      }
    }
    const pending = fetch(upload({ body }))
    await until(() => reading)
    await vi.advanceTimersByTimeAsync(1000)
    await until(() => failure !== undefined)
    expect(failure).toMatchObject({ name: "WindowExpired" })
    const response = await pending
    expect(response.status).toBe(408)
    expect(await response.json()).toMatchObject({
      reason: "file-window-expired",
    })
    expect(store.calls.del).toEqual([store.calls.put[0]!.key])
    expect(store.objects.size).toBe(0)
    expect(attachFile).not.toHaveBeenCalled()
  })

  it("deletes the bytes when the window ran out after put, before attachFile", async () => {
    vi.stubEnv("SIMETRA_FILES_ATTACH_WINDOW_SECONDS", "1")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const late = memoryStore()
    const gate: (() => void)[] = []
    // `put` прочитав тіло до кінця, але відповів після вікна
    const put = late.put.bind(late)
    fileStore.mockReturnValue(
      Object.assign(late, {
        put: async (...args: Parameters<typeof put>) => {
          const result = await put(...args)
          await new Promise<void>((resolve) => gate.push(resolve))
          return result
        },
      })
    )
    const pending = fetch(upload())
    await until(() => gate.length === 1)
    await vi.advanceTimersByTimeAsync(1000)
    gate[0]!()
    const response = await pending
    expect(response.status).toBe(408)
    expect(late.calls.del).toEqual([late.calls.put[0]!.key])
    expect(late.objects.size).toBe(0)
    expect(attachFile).not.toHaveBeenCalled()
  })
})

describe("upload: attach window through the session re-check (І11)", () => {
  it("deletes the bytes when the window runs out during the re-check", async () => {
    vi.stubEnv("SIMETRA_FILES_ATTACH_WINDOW_SECONDS", "1")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const gate: (() => void)[] = []
    // Друга перевірка сесії відповідає вже після вікна
    verifySession
      .mockResolvedValueOnce(USER)
      .mockImplementationOnce(
        () => new Promise((resolve) => gate.push(() => resolve(USER)))
      )
    const pending = fetch(upload())
    await until(() => gate.length === 1)
    await vi.advanceTimersByTimeAsync(1000)
    gate[0]!()
    const response = await pending
    expect(response.status).toBe(408)
    expect(store.calls.del).toEqual([store.calls.put[0]!.key])
    expect(store.objects.size).toBe(0)
    expect(attachFile).not.toHaveBeenCalled()
  })
})

describe("upload: client abort", () => {
  it("refuses a body that errors mid-way: no bytes, no error event", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1))
      },
      pull(controller) {
        controller.error(new Error("connection reset by client"))
      },
    })
    const response = await fetch(upload({ body }))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      reason: "file-upload-aborted",
    })
    expect(store.calls.del).toEqual([store.calls.put[0]!.key])
    expect(store.objects.size).toBe(0)
    expect(attachFile).not.toHaveBeenCalled()
    // Обрив клієнта — відмова: жодної події рівня error, лише info відмови
    expect(journal.lines.filter((l) => l.SeverityText === "ERROR")).toEqual([])
    expect(journal.named("host.route-refusal")).toMatchObject([
      { SeverityText: "INFO" },
    ])
  })
})

describe("upload: host limits (І13)", () => {
  it("answers 503 to the N+1-th upload of a user before its body", async () => {
    vi.stubEnv("SIMETRA_FILES_CONCURRENT_UPLOADS", "1")
    sessionsByCookie()
    const held = heldStore()
    fileStore.mockReturnValue(held)
    const first = fetch(upload())
    await until(() => held.gates.length === 1)
    const { body, state } = countedBody()
    const second = await fetch(upload({ body }))
    expect(second.status).toBe(503)
    expect(await second.json()).toMatchObject({ reason: "files-busy" })
    expect(state.pulls).toBe(0)
    expect(journal.named("host.files-busy")).toHaveLength(1)
    // Інший користувач має свій слот
    expect((await fetch(upload({ headers: asUser2 }))).status).toBe(201)
    held.gates[0]!()
    expect((await first).status).toBe(201)
  })

  it("reserves twice maxBytes of the buffer budget per upload", async () => {
    // Два піки по 2 × MAX не вміщаються в 3 × MAX; два по 1 × MAX вмістилися б
    vi.stubEnv("SIMETRA_FILES_BUFFER_BUDGET_BYTES", String(3 * MAX))
    sessionsByCookie()
    const held = heldStore()
    fileStore.mockReturnValue(held)
    const first = fetch(upload())
    await until(() => held.gates.length === 1)
    const second = await fetch(upload({ headers: asUser2 }))
    expect(second.status).toBe(503)
    held.gates[0]!()
    expect((await first).status).toBe(201)
  })

  it("keeps the slot until put settles, not until the window timer", async () => {
    vi.stubEnv("SIMETRA_FILES_CONCURRENT_UPLOADS", "1")
    vi.stubEnv("SIMETRA_FILES_ATTACH_WINDOW_SECONDS", "1")
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const held = heldStore()
    fileStore.mockReturnValue(held)
    const first = fetch(upload())
    await until(() => held.gates.length === 1)
    await vi.advanceTimersByTimeAsync(5000)
    expect((await fetch(upload())).status).toBe(503)
    held.gates[0]!()
    expect((await first).status).toBe(408)
    expect((await fetch(upload())).status).toBe(201)
  })

  it.each([
    [
      "a too-large body",
      (): void => {
        store.put = async (): Promise<never> => {
          throw new FileStoreError("too-large", "body exceeds maxBytes")
        }
      },
      413,
    ],
    [
      "a store failure",
      (): void => {
        store.put = async (): Promise<never> => {
          throw new Error("s3 down")
        }
      },
      500,
    ],
    [
      "an attach refusal",
      (): void => {
        attachFile.mockRejectedValue(
          new CommandFailure({ code: "command.invalid", fate: "not_applied" })
        )
      },
      400,
    ],
    [
      "a revoked session",
      (): void => {
        verifySession.mockResolvedValueOnce(USER).mockResolvedValueOnce(null)
      },
      401,
    ],
    ["success", (): void => undefined, 201],
  ] as const)(
    "frees the slot after %s",
    async (_case, arrange, status): Promise<void> => {
      vi.stubEnv("SIMETRA_FILES_CONCURRENT_UPLOADS", "1")
      arrange()
      expect((await fetch(upload())).status).toBe(status)
      store.put = memoryStore().put
      attachFile.mockReset().mockResolvedValue({ rows: [null], changes: [] })
      verifySession.mockReset().mockResolvedValue(USER)
      expect((await fetch(upload())).status).toBe(201)
    }
  )
})

describe("upload: session re-check (І14)", () => {
  it("refuses and deletes the bytes when the session is revoked during put", async () => {
    verifySession.mockResolvedValueOnce(USER).mockResolvedValueOnce(null)
    const response = await fetch(upload())
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ reason: "unauthenticated" })
    expect(attachFile).not.toHaveBeenCalled()
    expect(store.calls.del).toEqual([store.calls.put[0]!.key])
    expect(store.objects.size).toBe(0)
  })

  it("refuses and deletes the bytes when the session is now another user", async () => {
    verifySession
      .mockResolvedValueOnce(USER)
      .mockResolvedValueOnce({ sub: "user-2", is_anonymous: false })
    const response = await fetch(upload())
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ reason: "unauthenticated" })
    expect(attachFile).not.toHaveBeenCalled()
    expect(store.calls.del).toEqual([store.calls.put[0]!.key])
    expect(store.objects.size).toBe(0)
  })
})

describe("upload: journal (І12)", () => {
  const leaks = () => {
    const text = JSON.stringify(journal.lines)
    return [SECRET_NAME, SECRET_FIELD, META].filter((s) => text.includes(s))
  }

  it.each([
    ["success", () => undefined],
    ["a forbidden upload", () => checkUpload.mockResolvedValue(null)],
    [
      "a store failure",
      () => {
        store.put = async (): Promise<never> => {
          throw new Error("s3 down")
        }
      },
    ],
    [
      "an attach refusal",
      () =>
        attachFile.mockRejectedValue(
          new CommandFailure({ code: "command.rejected", fate: "not_applied" })
        ),
    ],
    [
      "a foreign attach exception",
      () => attachFile.mockRejectedValue(new Error(`row ${SECRET_NAME}`)),
    ],
    [
      "a failed delete",
      () => {
        attachFile.mockRejectedValue(
          new CommandFailure({ code: "command.invalid", fate: "not_applied" })
        )
        store.delete = async (): Promise<never> => {
          throw new Error("s3 delete failed")
        }
      },
    ],
  ])(
    "no host event carries the name, fields or header: %s",
    async (_case, arrange) => {
      arrange()
      await fetch(upload())
      expect(leaks()).toEqual([])
    }
  )

  it("an invalid header leaves no cause quoting it", async () => {
    const meta = encode({ name: SECRET_NAME, id: SECRET_FIELD })
    const broken = Buffer.from(`{"name":"${SECRET_NAME}"`).toString("base64url")
    await fetch(upload({ meta }))
    await fetch(upload({ meta: broken }))
    expect(leaks()).toEqual([])
    const text = JSON.stringify(journal.lines)
    expect(text).not.toContain(meta)
    expect(text).not.toContain(broken)
    expect(text).not.toContain("cause.")
  })

  it("journals a store failure with its cause in full mode", async () => {
    store.put = async (): Promise<never> => {
      throw new Error("s3 down")
    }
    expect((await fetch(upload())).status).toBe(500)
    expect(journal.named("host.file-upload")).toMatchObject([
      { SeverityText: "ERROR", Attributes: { "cause.message": "s3 down" } },
    ])
  })
})
