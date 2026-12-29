// Маршрути завантаження й читання файлу (спека профілю postgres §8.2,
// інваріанти І1–І14 плану #128): запити йдуть через `createEntryFetch`, бо виняток межі
// тіла й заголовки ставить entry; сховище — фальшивий `FileStore`, що рахує
// виклики й тримає байти в пам'яті.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const verifySession = vi.hoisted(() => vi.fn())
const checkUpload = vi.hoisted(() => vi.fn())
const attachFile = vi.hoisted(() => vi.fn())
const read = vi.hoisted(() => vi.fn())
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

import {
  CommandFailure,
  STORAGE_MAX_BYTES,
  type RuntimeCatalog,
} from "simetra/model"
import {
  createDataHandler,
  FileStoreError,
  type CommandRuntime,
} from "simetra/server"
import generatedCatalog from "../generated/runtime-catalog.json"
import { useJournalCapture } from "./journal-capture"

const journal = useJournalCapture(
  { SIMETRA_JOURNAL_FULL: "1" },
  { reset: false }
)

const APP = "https://app.test"
const OBJECT = "0b9a2f55-6f7c-4d1e-9a7b-1c2d3e4f5a6b"
const PLAIN = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f"
const OTHER_STORAGE = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a"
const MAX = 10
const USER = { sub: "user-1", is_anonymous: false }
const LIMITS = { maxBytes: MAX, mediaTypes: ["text/plain"], instance: "inst" }
// Значення, яких не має бути в жодній події журналу (І12)
const SECRET_NAME = "secret-name-7f3a.txt"
const SECRET_FIELD = "secret-field-91bc"

// Реквізити файлу — як у скомпільованому каталозі `camelCase`: ключ рядка —
// логічне ім'я, а маршрут знаходить його за колонкою
const NAME_MAX = 1024
const FILE_ATTRIBUTES = [
  { name: "fileName", column: "file_name", type: "Text", maxBytes: NAME_MAX },
  { name: "fileContentType", column: "file_content_type" },
]
const catalog = {
  objects: [
    {
      id: OBJECT,
      kind: "Catalog",
      name: "ClientFile",
      storage: { maxBytes: MAX, mediaTypes: ["text/plain"] },
      attributes: FILE_ATTRIBUTES,
    },
    { id: PLAIN, kind: "Catalog", name: "Client" },
    {
      id: OTHER_STORAGE,
      kind: "Catalog",
      name: "Contract",
      storage: { maxBytes: MAX, mediaTypes: ["application/pdf"] },
      attributes: FILE_ATTRIBUTES,
    },
  ],
}
const runtimeView = { catalog, checkUpload, attachFile, read }

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

/** Фальшиве сховище: читає потік сам, як `put` адаптера, і рахує виклики. */
function memoryStore() {
  const objects = new Map<string, Uint8Array>()
  const calls = {
    put: [] as { key: string; maxBytes: number }[],
    del: [] as string[],
    get: [] as string[],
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
      // Контракт справжнього `put`: межа поза 0..STORAGE_MAX_BYTES — відмова
      // до читання
      if (
        !Number.isInteger(options.maxBytes) ||
        options.maxBytes < 0 ||
        options.maxBytes > STORAGE_MAX_BYTES
      ) {
        throw new FileStoreError("bad-limit", "maxBytes out of range")
      }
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
    async get(key: string) {
      calls.get.push(key)
      order.push("get")
      const bytes = objects.get(key)
      if (bytes === undefined) return null
      return {
        body: streamOf(bytes),
        size: bytes.byteLength,
        contentType: "application/x-from-store",
      }
    },
    async delete(key: string) {
      calls.del.push(key)
      objects.delete(key)
    },
  }
  return store
}
let store: ReturnType<typeof memoryStore>
// Порядок звернень читання: байти — лише після рядка (І8)
let order: string[] = []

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
  const { handleFileRead } = await import("../src/server/file-routes")
  fetch = createEntryFetch((request: Request) => {
    const { pathname } = new URL(request.url)
    if (request.method === "POST" && /^\/api\/files\/[^/]+$/.test(pathname))
      return handleFileUpload(request)
    if (
      request.method === "GET" &&
      /^\/api\/files\/[^/]+\/[^/]+$/.test(pathname)
    )
      return handleFileRead(request)
    return new Response(null, { status: 404 })
  })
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
  order = []
  store = memoryStore()
  fileStore.mockReset().mockImplementation(() => store)
  verifySession.mockReset().mockResolvedValue(USER)
  checkUpload.mockReset().mockResolvedValue(LIMITS)
  attachFile.mockReset().mockResolvedValue({
    operations: [{ row: null, previousVersion: null, writtenVersion: 1 }],
    changes: [],
    epoch: "e",
  })
  read.mockReset().mockImplementation(readRows)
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

describe("upload: a runtime refusal of checkUpload", () => {
  it.each([
    ["command.unavailable", 503],
    ["command.invalid", 400],
  ] as const)(
    "answers %s by the shared code table, before the body",
    async (code, status) => {
      checkUpload.mockRejectedValue(new CommandFailure({ code }))
      const { body, state } = countedBody()
      const response = await fetch(upload({ body }))
      expect(response.status).toBe(status)
      expect(await response.json()).toEqual({
        ok: false,
        error: { code },
        requestId: response.headers.get("request-id"),
      })
      expect(state.pulls).toBe(0)
      expect(store.calls.put).toEqual([])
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
    // Довжину дають поля: саме ім'я обмежує межа його реквізиту
    const meta = encode({ name: "a", fields: { n: "a".repeat(6114) } })
    expect(meta).toHaveLength(8192)
    expect((await fetch(upload({ meta }))).status).toBe(201)
  })
})

describe("upload: file name bound", () => {
  // Дві лапки форми передачі теж у межі
  const longest = "a".repeat(NAME_MAX - 2)

  it("refuses a longer name before the body, no bytes stored", async () => {
    const { body, state } = countedBody()
    const response = await fetch(
      upload({ meta: encode({ name: `${longest}a` }), body })
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: "command.invalid",
        reason: "too-large",
        path: "name",
        pathKind: "structural",
        object: OBJECT,
      },
      requestId: response.headers.get("request-id"),
    })
    expect(store.calls.put).toEqual([])
    expect(attachFile).not.toHaveBeenCalled()
    expect(state.pulls).toBe(0)
  })

  it("does not tell a forbidden user about the name", async () => {
    checkUpload.mockResolvedValue(null)
    const response = await fetch(
      upload({ meta: encode({ name: `${longest}a` }) })
    )
    expect(response.status).toBe(403)
  })

  it("stores a name of exactly the limit", async () => {
    const response = await fetch(upload({ meta: encode({ name: longest }) }))
    expect(response.status).toBe(201)
    expect(attachFile).toHaveBeenCalledWith(
      USER,
      expect.objectContaining({ name: longest })
    )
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

  it("reserves twice maxBytes of the buffer budget for an upload without Content-Length", async () => {
    // Два піки по 2 × MAX не вміщаються в 3 × MAX; два по 1 × MAX вмістилися б
    vi.stubEnv("SIMETRA_FILES_BUFFER_BUDGET_BYTES", String(3 * MAX))
    sessionsByCookie()
    const held = heldStore()
    fileStore.mockReturnValue(held)
    const request = upload()
    // Передумова: тіло-масив не дає `Request` заголовка довжини
    expect(request.headers.get("content-length")).toBeNull()
    const first = fetch(request)
    await until(() => held.gates.length === 1)
    const second = await fetch(upload({ headers: asUser2 }))
    expect(second.status).toBe(503)
    held.gates[0]!()
    expect((await first).status).toBe(201)
  })

  it("reserves twice the declared Content-Length, not maxBytes (Ф2)", async () => {
    // Бюджет 30: два піки по 2 × 4 = 8 вміщаються, два по 2 × MAX = 20 — ні
    vi.stubEnv("SIMETRA_FILES_BUFFER_BUDGET_BYTES", "30")
    sessionsByCookie()
    const held = heldStore()
    fileStore.mockReturnValue(held)
    const first = fetch(upload({ headers: { "content-length": "4" } }))
    await until(() => held.gates.length === 1)
    const second = await fetch(
      upload({ headers: { ...asUser2, "content-length": "4" } })
    )
    // Ворота — до перевірок: червоний кейс не тримає слот для наступних
    held.gates[0]!()
    expect(second.status).toBe(201)
    expect((await first).status).toBe(201)
  })

  it("bounds put by the declared Content-Length: a longer body is 413, no bytes (Ф2)", async () => {
    // Тіло 8 байтів ≤ maxBytes 10, але довше за заявлені 4
    const response = await fetch(
      upload({
        body: new Uint8Array(8),
        headers: { "content-length": "4" },
      })
    )
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({ reason: "file-too-large" })
    expect(store.calls.put).toMatchObject([{ maxBytes: 4 }])
    expect(store.objects.size).toBe(0)
    expect(attachFile).not.toHaveBeenCalled()
  })

  it("stores an empty body declared as Content-Length 0 (Ф2)", async () => {
    const response = await fetch(
      upload({ body: new Uint8Array(0), headers: { "content-length": "0" } })
    )
    expect(response.status).toBe(201)
    expect(attachFile).toHaveBeenCalledWith(
      USER,
      expect.objectContaining({ size: 0 })
    )
    expect([...store.objects.values()].map((b) => b.byteLength)).toEqual([0])
  })

  it("answers 413 for a body longer than a declared Content-Length 0, no bytes (Ф2)", async () => {
    const response = await fetch(
      upload({ body: new Uint8Array(1), headers: { "content-length": "0" } })
    )
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({ reason: "file-too-large" })
    // Відмову дає сам `put` до запису: видаляти нічого
    expect(store.calls.put).toMatchObject([{ maxBytes: 0 }])
    expect(store.calls.del).toEqual([])
    expect(store.objects.size).toBe(0)
    expect(attachFile).not.toHaveBeenCalled()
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
      attachFile.mockReset().mockResolvedValue({
        operations: [{ row: null, previousVersion: null, writtenVersion: 1 }],
        changes: [],
        epoch: "e",
      })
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

// Читання (І8–І10, І12): рядок видно лише власникові, як під RLS; ім'я файлу
// живе в рядку, тож І12 перевіряється на ньому, а не на заголовку
const ROW = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6a7b"
const ABSENT = "4f5a6b7c-8d9e-4f0a-9b1c-2d3e4f5a6b7c"
const BYTES = new TextEncoder().encode("hello")
const files = new Map<
  string,
  { object: string; owner: string; fileName: string; fileContentType: unknown }
>()

async function readRows(
  claims: { sub: string },
  query: { object: { name: string }; id: string }
) {
  order.push("read")
  // Як схема картки T3 (`z.guid()`): хибний id — `command.invalid`, а не 404
  if (!/^[0-9a-f-]{36}$/i.test(query.id))
    throw new CommandFailure({ code: "command.invalid" })
  const row = files.get(query.id)
  return row !== undefined &&
    row.object === query.object.name &&
    row.owner === claims.sub
    ? {
        rows: [
          {
            ref: query.id,
            version: "1",
            fileName: row.fileName,
            fileSize: String(BYTES.byteLength),
            fileContentType: row.fileContentType,
          },
        ],
      }
    : { rows: [] }
}

function putFile(
  fields: Partial<{ fileName: string; fileContentType: unknown }> = {}
) {
  files.set(ROW, {
    object: "ClientFile",
    owner: USER.sub,
    fileName: SECRET_NAME,
    fileContentType: "text/plain",
    ...fields,
  })
  store.objects.set(`o/${OBJECT}/${ROW}`, BYTES)
}

function download(
  path = `/api/files/${OBJECT}/${ROW}`,
  headers: Record<string, string> = { "sec-fetch-site": "none" }
) {
  return new Request(`${APP}${path}`, { method: "GET", headers })
}

/** Відповідь без `requestId`: його значення своє в кожного запиту. */
async function shapeOf(response: Response) {
  const requestId = response.headers.get("request-id")
  const body = (await response.json()) as { requestId: string }
  expect(body.requestId).toBe(requestId)
  const headers = [...response.headers].filter(
    ([name]) => name !== "request-id"
  )
  return { status: response.status, body: { ...body, requestId: "-" }, headers }
}

// Рядок і байти — лише для читання: сховище завантаження лишається порожнім
describe("read", () => {
  beforeEach(() => {
    files.clear()
    putFile()
  })

  describe("read: success through the entry (І9)", () => {
    it("streams the bytes with the file response headers kept by decorate", async () => {
      const response = await fetch(download())
      expect(response.status).toBe(200)
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(BYTES)
      const h = response.headers
      expect(h.get("content-disposition")).toBe(
        "attachment; filename*=UTF-8''secret-name-7f3a.txt"
      )
      expect(h.get("content-type")).toBe("text/plain")
      expect(h.get("content-length")).toBe("5")
      expect(h.get("x-content-type-options")).toBe("nosniff")
      expect(h.get("cross-origin-resource-policy")).toBe("same-origin")
      expect(h.get("cache-control")).toBe("private, no-store")
      const csp = h.get("content-security-policy") ?? ""
      expect(csp).toContain("sandbox")
      expect(csp).toContain("default-src 'none'")
      expect(csp).toContain("frame-ancestors 'none'")
      expect(read).toHaveBeenCalledWith(USER, {
        object: { kind: "Catalog", name: "ClientFile" },
        id: ROW,
      })
      expect(store.calls.get).toEqual([`o/${OBJECT}/${ROW}`])
    })

    it("reads an upper-case row id under the lower-case key", async () => {
      const response = await fetch(
        download(`/api/files/${OBJECT}/${ROW.toUpperCase()}`)
      )
      expect(response.status).toBe(200)
      expect(store.calls.get).toEqual([`o/${OBJECT}/${ROW}`])
    })

    it.each([
      ["a type of the object", "text/plain", "text/plain"],
      [
        "a type outside the object's list",
        "text/html",
        "application/octet-stream",
      ],
      ["no type", null, "application/octet-stream"],
    ])(
      "takes Content-Type from the row only for %s",
      async (_case, type, expected) => {
        putFile({ fileContentType: type })
        const response = await fetch(download())
        expect(response.headers.get("content-type")).toBe(expected)
      }
    )
  })

  describe("read: fileResponse (Р-ПГ5Б-14)", () => {
    it("builds every header itself, without the entry", async () => {
      const { fileResponse } = await import("../src/server/file-routes")
      const response = fileResponse(
        {
          body: streamOf(BYTES),
          size: 5,
          name: "a.txt",
          contentType: "text/plain",
        },
        ["text/plain"],
        "req-1"
      )
      expect(Object.fromEntries(response.headers)).toEqual({
        "content-type": "text/plain",
        "content-length": "5",
        "content-disposition": "attachment; filename*=UTF-8''a.txt",
        "x-content-type-options": "nosniff",
        "cross-origin-resource-policy": "same-origin",
        "content-security-policy": "sandbox; default-src 'none'",
        "cache-control": "private, no-store",
        "request-id": "req-1",
      })
    })
  })

  describe("read: one 404 for no row and no right (І8)", () => {
    it.each([
      ["no row", () => files.clear(), undefined, undefined],
      ["a row of another user", () => undefined, undefined, asUser2],
      [
        "a row of another object",
        () => undefined,
        `/api/files/${OTHER_STORAGE}/${ROW}`,
        undefined,
      ],
      [
        "a malformed row id",
        () => undefined,
        `/api/files/${OBJECT}/row-1`,
        undefined,
      ],
      [
        "an encoded slash in the row id",
        () => undefined,
        `/api/files/${OBJECT}/${ROW}%2Fx`,
        undefined,
      ],
      [
        "an object without storage",
        () => undefined,
        `/api/files/${PLAIN}/${ROW}`,
        undefined,
      ],
      [
        "an unknown object",
        () => undefined,
        `/api/files/9f9f9f9f-9f9f-4f9f-8f9f-9f9f9f9f9f9f/${ROW}`,
        undefined,
      ],
      [
        "a logical name",
        () => undefined,
        `/api/files/ClientFile/${ROW}`,
        undefined,
      ],
      [
        "no right to the object",
        () =>
          read.mockRejectedValue(
            new CommandFailure({ code: "command.forbidden", reason: "rls" })
          ),
        undefined,
        undefined,
      ],
    ])(
      "answers the same 404 as a missing row for %s, bytes never read",
      async (_case, arrange, path, cookie) => {
        sessionsByCookie()
        // Опорна відповідь — рядок, якого ніколи не було
        const missing = await shapeOf(
          await fetch(download(`/api/files/${OBJECT}/${ABSENT}`))
        )
        expect(missing.status).toBe(404)
        expect(missing.body).toMatchObject({ reason: "file-not-found" })
        arrange()
        const response = await fetch(
          download(path, { "sec-fetch-site": "none", ...cookie })
        )
        expect(await shapeOf(response)).toEqual(missing)
        expect(store.calls.get).toEqual([])
      }
    )

    it("reads the bytes only after the row came back", async () => {
      await fetch(download())
      expect(order).toEqual(["read", "get"])
    })
  })

  describe("read: admission (Р-ПГ5Б-7)", () => {
    it("serves a direct address without Origin and does not refresh the session", async () => {
      const response = await fetch(download())
      expect(response.status).toBe(200)
      expect(verifySession).toHaveBeenCalledWith(expect.any(Headers), {
        disableRefresh: true,
      })
    })

    it.each([
      ["no session", null],
      ["an anonymous session", { sub: "anon", is_anonymous: true }],
    ])("answers 401 for %s before the row is read", async (_case, claims) => {
      verifySession.mockResolvedValue(claims)
      const response = await fetch(download())
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ reason: "unauthenticated" })
      expect(read).not.toHaveBeenCalled()
      expect(store.calls.get).toEqual([])
    })

    it("answers 404 files-not-configured without storage", async () => {
      fileStore.mockReturnValue(undefined)
      const response = await fetch(download())
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({
        reason: "files-not-configured",
      })
      expect(read).not.toHaveBeenCalled()
    })
  })

  describe("read: failures", () => {
    it("answers a read refusal by the shared code table, no bytes", async () => {
      read.mockRejectedValue(new CommandFailure({ code: "command.rejected" }))
      const response = await fetch(download())
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({
        ok: false,
        error: { code: "command.rejected" },
        requestId: response.headers.get("request-id"),
      })
      expect(store.calls.get).toEqual([])
    })

    it("answers 503 to command.unavailable of the read", async () => {
      read.mockRejectedValue(
        new CommandFailure({ code: "command.unavailable" })
      )
      const response = await fetch(download())
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({
        ok: false,
        error: { code: "command.unavailable" },
        requestId: response.headers.get("request-id"),
      })
      expect(store.calls.get).toEqual([])
    })

    it("answers 401 when the runtime finds no session", async () => {
      read.mockRejectedValue(
        new CommandFailure({ code: "command.unauthenticated" })
      )
      const response = await fetch(download())
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ reason: "unauthenticated" })
    })

    it("answers 500 and journals a row whose bytes are missing", async () => {
      store.objects.clear()
      const response = await fetch(download())
      expect(response.status).toBe(500)
      expect(await response.json()).toMatchObject({ reason: "internal" })
      expect(journal.named("host.file-missing")).toMatchObject([
        {
          SeverityText: "ERROR",
          Attributes: {
            "attributes.object": OBJECT,
            "attributes.row": ROW,
          },
        },
      ])
    })

    it("journals a store failure with its cause in full mode", async () => {
      store.get = async (): Promise<never> => {
        throw new Error("s3 read down")
      }
      expect((await fetch(download())).status).toBe(500)
      expect(journal.named("host.file-read")).toMatchObject([
        {
          SeverityText: "ERROR",
          Attributes: { "cause.message": "s3 read down" },
        },
      ])
    })
  })

  describe("read: a project with attributeCase snake_case", () => {
    it("takes the name and type from the row keys of the file attributes", async () => {
      const snake = {
        objects: catalog.objects.map((object) =>
          object.id === OBJECT
            ? {
                ...object,
                attributes: [
                  { name: "file_name", column: "file_name" },
                  { name: "file_content_type", column: "file_content_type" },
                ],
              }
            : object
        ),
      }
      getRuntime.mockResolvedValue({
        withRequest: () => ({ ...runtimeView, catalog: snake }),
      })
      read.mockResolvedValue({
        rows: [
          {
            ref: ROW,
            version: "1",
            file_name: "snake.txt",
            file_size: "5",
            file_content_type: "text/plain",
          },
        ],
      })
      const response = await fetch(download())
      expect(response.status).toBe(200)
      expect(response.headers.get("content-disposition")).toBe(
        "attachment; filename*=UTF-8''snake.txt"
      )
      expect(response.headers.get("content-type")).toBe("text/plain")
    })
  })

  describe("read: file name in the header (І10)", () => {
    it.each([
      ["CR/LF", "a\r\nSet-Cookie: x=1.txt", "aSet-Cookie%3A%20x%3D1.txt"],
      ["path separators", "../..\\etc/passwd", "....etcpasswd"],
      ["quotes", 'say "hi".txt', "say%20%22hi%22.txt"],
      ["RFC 5987 specials", "a'(1)*.txt", "a%27%281%29%2A.txt"],
      ["non-ASCII", "звіт.pdf", "%D0%B7%D0%B2%D1%96%D1%82.pdf"],
      ["only control characters", "\r\n\t", "file"],
      ["a lone surrogate", "a\uD800b", "a%EF%BF%BDb"],
    ])(
      "encodes a name with %s into one filename*",
      async (_case, name, encoded) => {
        putFile({ fileName: name })
        const response = await fetch(download())
        expect(response.status).toBe(200)
        expect(response.headers.get("content-disposition")).toBe(
          `attachment; filename*=UTF-8''${encoded}`
        )
        expect(response.headers.get("set-cookie")).toBeNull()
      }
    )
  })

  describe("read: journal (І12)", () => {
    const leaks = () =>
      [SECRET_NAME].filter((s) => JSON.stringify(journal.lines).includes(s))

    it.each([
      ["success", () => undefined],
      ["missing bytes", () => store.objects.clear()],
      [
        "a store failure",
        () => {
          store.get = async (): Promise<never> => {
            throw new Error("s3 read down")
          }
        },
      ],
      [
        "a read refusal",
        () =>
          read.mockRejectedValue(
            new CommandFailure({ code: "command.forbidden" })
          ),
      ],
      [
        "a foreign read exception",
        () => read.mockRejectedValue(new Error(`row ${SECRET_NAME}`)),
      ],
    ])("no host event carries the file name: %s", async (_case, arrange) => {
      arrange()
      await fetch(download())
      expect(leaks()).toEqual([])
    })
  })
})

// Ф1: одна форма відмови рантайму — тіло `error` маршрутів файлів дорівнює
// тілу обробника даних на тій самій `CommandFailure`. Каталог — згенерований
// шаблону з доданим регістром: так видно і мапінг шляху реквізиту, і індекс
// регістрів (копія host-а будувала його лише з об'єктів)
describe("routes and the data handler share the wire error (Ф1)", () => {
  const REGISTER = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d"
  const real = {
    ...generatedCatalog,
    registers: [{ id: REGISTER, kind: "AccumulationRegister", name: "Stock" }],
  } as unknown as RuntimeCatalog
  const clientFile = real.objects.find((o) => o.name === "ClientFile")!

  // `make(fate)`: доля — лише відмові запису; на читанні поле `fate` поза схемою
  const cases: [string, (fate?: "not_applied") => unknown, unknown][] = [
    [
      "an attribute path of the object",
      (fate) =>
        new CommandFailure({
          code: "command.rejected",
          object: { kind: "Catalog", name: "ClientFile" },
          path: "fileName",
          pathKind: "attribute",
          ...(fate === undefined ? {} : { fate }),
        }),
      {
        code: "command.rejected",
        object: clientFile.id,
        path: "file_name",
        pathKind: "attribute",
      },
    ],
    [
      "a register refusal",
      () =>
        new CommandFailure({
          code: "command.unavailable",
          object: { kind: "AccumulationRegister", name: "Stock" },
        }),
      { code: "command.unavailable", object: REGISTER },
    ],
    [
      "a field outside the wire error",
      () =>
        new CommandFailure({
          code: "command.rejected",
          text: SECRET_NAME,
        } as never),
      { code: "command.internal" },
    ],
    [
      "a foreign exception",
      () => new Error(SECRET_NAME),
      { code: "command.internal" },
    ],
  ]

  async function handlerError(
    kind: "run" | "read",
    failure: unknown
  ): Promise<unknown> {
    const reject = () => Promise.reject(failure)
    const runtime = {
      catalog: real,
      withRequest: () => runtime,
      run: reject,
      readParts: reject,
    } as unknown as CommandRuntime
    const request =
      kind === "run"
        ? {
            type: "run",
            operation: {
              action: "markDeletion",
              object: clientFile.id,
              id: ROW,
              expectedVersion: 1,
              mark: true,
            },
            kernels: { [clientFile.id]: clientFile.kernelHash },
          }
        : {
            type: "read",
            items: [
              { type: "query", query: { object: clientFile.id, limit: 1 } },
            ],
          }
    const response = await createDataHandler(runtime, {
      diagnostics: () => undefined,
    })(
      USER,
      { subject: USER.sub, request },
      { secFetchSite: "same-origin", origin: APP, expectedOrigin: APP }
    )
    return (response as { error?: unknown }).error
  }

  function onRealCatalog(): void {
    getRuntime.mockResolvedValue({
      withRequest: () => ({ ...runtimeView, catalog: real }),
    })
  }

  it.each(cases)(
    "upload — the write error of the data handler: %s",
    async (_case, make, expected) => {
      onRealCatalog()
      const failure = make("not_applied")
      attachFile.mockRejectedValue(failure)
      const response = await fetch(
        upload({ path: `/api/files/${clientFile.id}` })
      )
      const body = (await response.json()) as { error: { fate?: string } }
      const fate =
        failure instanceof CommandFailure && failure.error.fate !== undefined
          ? failure.error.fate
          : "unknown"
      expect(body.error).toEqual({ ...(expected as object), fate })
      expect(body.error).toEqual(await handlerError("run", failure))
    }
  )

  it.each(cases)(
    "read — the read error of the data handler: %s",
    async (_case, make, expected) => {
      onRealCatalog()
      const failure = make()
      read.mockRejectedValue(failure)
      const response = await fetch(
        download(`/api/files/${clientFile.id}/${ROW}`)
      )
      const body = (await response.json()) as { error: unknown }
      expect(body.error).toEqual(expected)
      expect(body.error).toEqual(await handlerError("read", failure))
    }
  )
})
