// Обробники файлових маршрутів (спека профілю postgres §8.2), виділені з
// файлів маршрутів для тесту без рантайму Start, як `signal-routes.ts`. Це
// межа довіри: права на байти судять лише `checkUpload` і `attachFile` для
// запису й `runtime.read` рядка для читання (Р-ПГ5Б-5), ключ виводить
// сервер, тіло обходить `PAYLOAD_MAX_BYTES` (Р-ПГ5Б-8), тож межу тримає
// `maxBytes` об'єкта, а пам'ять процесу — ліміти host-а (Р-ПГ5Б-12).
import {
  catalogIndex,
  CommandFailure,
  errorToWire,
  fileObjectKey,
  thrownFate,
  wireWriteErrorSchema,
  type CatalogIndex,
  type RuntimeCatalog,
  type RuntimeObject,
  type WireWriteError,
} from "simetra/model"
import { FileStoreError, type FileStore } from "simetra/server"
import { z } from "zod"
import { fileLimits, uploadPeakBytes } from "./config"
import { fileStore } from "./files"
import { journal } from "./journal"
import { guardRequest } from "./request-guard"
import { requestContextOf } from "./request-context"
import { routeRefusal } from "./route-refusal"
import { getRuntime } from "./runtime"

/** Name of the upload metadata header (base64url of JSON). */
export const FILE_HEADER = "x-simetra-file"
/** Longest accepted `X-Simetra-File` value, in base64url characters. */
export const FILE_HEADER_MAX_LENGTH = 8192

// Шлях розбирається з сирого `pathname`, а не з параметра роутера: `%2F` у
// сегменті лишається закодованим і не проходить як UUID
const UPLOAD_PATH = /^\/api\/files\/([^/]+)$/
const READ_PATH = /^\/api\/files\/([^/]+)\/([^/]+)$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BASE64URL = /^[A-Za-z0-9_-]+$/

// Сувора схема: поля `id` немає — id рядка генерує сервер (Р-ПГ5Б-10), а
// зайве поле — відмова, а не мовчазний пропуск
const fileHeaderSchema = z.strictObject({
  name: z.string().min(1),
  scope: z.string().optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
})
type FileHeader = z.infer<typeof fileHeaderSchema>

/**
 * Статус відповіді на `CommandFailure` рантайму — одна таблиця для обох
 * маршрутів (`attachFile` завантаження й `read` читання); тіло завжди
 * `{ ok: false, error, requestId }`, клієнт судить за `error` (і `fate` запису).
 */
const COMMAND_STATUS: Readonly<Record<string, number>> = {
  "command.unauthenticated": 401,
  "command.forbidden": 403,
  "command.invalid": 400,
  "command.rejected": 409,
  "command.unavailable": 503,
}

/** Розбір заголовка; виняток розбору не виходить назовні, бо цитує вхід. */
function parseFileHeader(raw: string | null): FileHeader | undefined {
  if (
    raw === null ||
    raw.length > FILE_HEADER_MAX_LENGTH ||
    !BASE64URL.test(raw)
  ) {
    return undefined
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.from(raw, "base64url")
    )
    const parsed = fileHeaderSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** Тип вмісту без параметрів, малими літерами (Р-ПГ5Б-10). */
function contentTypeOf(request: Request): string | undefined {
  const raw = request.headers.get("content-type")
  if (raw === null) return undefined
  const type = raw.split(";", 1)[0]!.trim().toLowerCase()
  return type === "" ? undefined : type
}

/** Об'єкт зі `storage` за UUID сегмента; усе інше — `undefined`. */
function storageObject(
  catalog: RuntimeCatalog,
  segment: string
): RuntimeObject | undefined {
  if (!UUID.test(segment)) return undefined
  const id = segment.toLowerCase()
  const found = catalog.objects.find((object) => object.id === id)
  return found?.storage === undefined ? undefined : found
}

const indexes = new WeakMap<RuntimeCatalog, CatalogIndex>()
function indexOf(catalog: RuntimeCatalog): CatalogIndex {
  let index = indexes.get(catalog)
  if (index === undefined) {
    index = catalogIndex(catalog.objects)
    indexes.set(catalog, index)
  }
  return index
}

// Ліміти host-а на процес (Р-ПГ5Б-12): слоти користувачів і сума піків
// буфера завантажень у польоті
const slots = new Map<string, number>()
let reservedBytes = 0

/** Резерв слота й піку буфера; `undefined` — ліміт вичерпано. */
function reserve(user: string, maxBytes: number): (() => void) | undefined {
  const limits = fileLimits()
  const peak = uploadPeakBytes(maxBytes)
  const used = slots.get(user) ?? 0
  if (used >= limits.concurrentUploadsPerUser) return undefined
  if (reservedBytes + peak > limits.bufferBudgetBytes) return undefined
  slots.set(user, used + 1)
  reservedBytes += peak
  let released = false
  return () => {
    if (released) return
    released = true
    reservedBytes -= peak
    const left = (slots.get(user) ?? 1) - 1
    if (left === 0) slots.delete(user)
    else slots.set(user, left)
  }
}

class WindowExpired extends Error {
  constructor() {
    super("attach window expired")
    this.name = "WindowExpired"
  }
}

/** Компенсація: видаляє байти власної спроби; збій видалення лишає їх звірці. */
async function removeBytes(
  store: FileStore,
  key: string,
  request: Request
): Promise<void> {
  try {
    await store.delete(key)
  } catch (error) {
    journal().host("host.file-delete", "error", undefined, error, request)
  }
}

function attachFailure(
  catalog: RuntimeCatalog,
  error: unknown,
  requestId: string
): Response {
  const fate = thrownFate(error)
  let wire: WireWriteError = { code: "command.internal", fate }
  if (error instanceof CommandFailure) {
    // Та сама функція форми, що й у Server Function даних (`errorToWire`)
    const parsed = wireWriteErrorSchema.safeParse({
      ...errorToWire(indexOf(catalog), error.error),
      fate,
    })
    if (parsed.success) wire = parsed.data
  }
  return Response.json(
    { ok: false, error: wire, requestId },
    {
      status: COMMAND_STATUS[wire.code] ?? 500,
      headers: { "request-id": requestId },
    }
  )
}

/**
 * `POST /api/files/$object`: streams the raw body into the `FileStore` under
 * a server-generated row id and creates the file row (`attachFile`). The
 * object is the UUID of a catalog with `storage`; metadata come in the
 * `X-Simetra-File` header. Answers `{ ok: true, id, requestId }` (201), a
 * route refusal `{ reason, message, requestId }` before the call, or
 * `{ ok: false, error, requestId }` with the write `fate` of `attachFile`.
 */
export async function handleFileUpload(request: Request): Promise<Response> {
  const { requestId } = requestContextOf(request)
  try {
    const store = fileStore()
    if (store === undefined)
      return routeRefusal(request, 404, "files-not-configured")
    const guard = await guardRequest(request)
    if (!guard.ok) return guard.response
    // Стиснене тіло розпакував би хтось після межі: міряємо лише сирі байти
    const encoding = request.headers.get("content-encoding")
    if (encoding !== null && encoding.trim().toLowerCase() !== "identity") {
      return routeRefusal(request, 415, "file-encoding-not-allowed")
    }
    const header = parseFileHeader(request.headers.get(FILE_HEADER))
    if (header === undefined)
      return routeRefusal(request, 400, "file-header-invalid")

    const runtime = (await getRuntime()).withRequest(requestContextOf(request))
    const segment = UPLOAD_PATH.exec(new URL(request.url).pathname)?.[1] ?? ""
    const object = storageObject(runtime.catalog, segment)
    // Невідомий об'єкт і відмова `checkUpload` — та сама відповідь: вона не
    // розкриває, чи об'єкт існує
    if (object === undefined)
      return routeRefusal(request, 403, "file-forbidden")
    const ref = { kind: object.kind, name: object.name }
    const limits = await runtime.checkUpload(guard.claims, {
      object: ref,
      scope: header.scope,
    })
    if (limits === null) return routeRefusal(request, 403, "file-forbidden")

    const contentType = contentTypeOf(request)
    if (contentType === undefined || !limits.mediaTypes.includes(contentType)) {
      return routeRefusal(request, 415, "file-type-not-allowed")
    }
    const length = request.headers.get("content-length")
    if (length !== null && /^\d+$/.test(length)) {
      if (Number(length) > limits.maxBytes)
        return routeRefusal(request, 413, "file-too-large")
    }

    const release = reserve(guard.claims.sub, limits.maxBytes)
    if (release === undefined) {
      // 503 `routeRefusal` не журналює: подію тиску дає сам маршрут
      journal().host("host.files-busy", "warn", undefined, undefined, request)
      return routeRefusal(request, 503, "files-busy")
    }
    // Слот і резерв — лише після завершення `put` (чи всієї спроби), а не за
    // таймером вікна: обірваний потік ще може тримати буфер `put`
    try {
      const id = crypto.randomUUID()
      const key = fileObjectKey(object.id, id)
      let abort: (reason: unknown) => void = () => undefined
      const guarded = new TransformStream<Uint8Array, Uint8Array>({
        start(controller) {
          abort = (reason) => controller.error(reason)
        },
      })
      const source =
        request.body ??
        new ReadableStream<Uint8Array>({ start: (c) => c.close() })
      // Обрив клієнта видно в момент збою читання, до відмови `put`: прапорець
      // ставить сам pull, а не `pipeTo().catch`, що завершується вже після
      let clientGone = false
      const reader = source.getReader()
      const watched = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            let chunk: ReadableStreamReadResult<Uint8Array>
            try {
              chunk = await reader.read()
            } catch (error) {
              clientGone = true
              throw error
            }
            if (chunk.done) controller.close()
            else controller.enqueue(chunk.value)
          },
          cancel: (reason) => reader.cancel(reason),
        },
        { highWaterMark: 0 }
      )
      void watched.pipeTo(guarded.writable).catch(() => undefined)
      let expired = false
      const timer = setTimeout(() => {
        expired = true
        abort(new WindowExpired())
      }, fileLimits().attachWindowMs)
      // Вікно — від початку `put` до `attachFile` (Р-ПГ5Б-12): таймер живе й
      // під час повторної перевірки сесії, а знімається перед `attachFile`, щоб
      // обрив не влучив у вже прочитаний потік посеред запису рядка
      try {
        let size: number
        try {
          ;({ size } = await store.put(key, guarded.readable, {
            contentType,
            maxBytes: limits.maxBytes,
            instance: limits.instance,
          }))
        } catch (error) {
          if (expired) {
            await removeBytes(store, key, request)
            return routeRefusal(request, 408, "file-window-expired")
          }
          // Клієнт обірвав тіло: це відмова запиту, а не збій сервера
          if (clientGone) {
            await removeBytes(store, key, request)
            return routeRefusal(request, 400, "file-upload-aborted")
          }
          if (error instanceof FileStoreError && error.reason === "too-large") {
            return routeRefusal(request, 413, "file-too-large")
          }
          throw error
        }
        // Сесію відкликали за час `put`: рядка під нею не створюємо. Збій
        // перевірки теж лишає байти без рядка, тож вони видаляються
        let again: Awaited<ReturnType<typeof guardRequest>>
        try {
          again = await guardRequest(request)
        } catch (error) {
          await removeBytes(store, key, request)
          throw error
        }
        if (!again.ok || again.claims.sub !== guard.claims.sub) {
          await removeBytes(store, key, request)
          return again.ok
            ? routeRefusal(request, 401, "unauthenticated")
            : again.response
        }
        clearTimeout(timer)
        if (expired) {
          await removeBytes(store, key, request)
          return routeRefusal(request, 408, "file-window-expired")
        }
        try {
          await runtime.attachFile(again.claims, {
            object: ref,
            scope: header.scope,
            id,
            name: header.name,
            ...(header.fields === undefined ? {} : { fields: header.fields }),
            size,
            contentType,
          })
        } catch (error) {
          // Лише `not_applied` доводить, що рядка немає (§8.2 крок 5); за
          // `applied` і `unknown` байти лишаються звірці
          if (thrownFate(error) === "not_applied") {
            await removeBytes(store, key, request)
          }
          return attachFailure(runtime.catalog, error, requestId)
        }
      } finally {
        clearTimeout(timer)
      }
      return Response.json(
        { ok: true, id, requestId },
        { status: 201, headers: { "request-id": requestId } }
      )
    } finally {
      release()
    }
  } catch (error) {
    if (
      error instanceof CommandFailure &&
      error.error.code === "command.unauthenticated"
    ) {
      return routeRefusal(request, 401, "unauthenticated")
    }
    // Ім'я файлу й поля не потрапляють у причину: це виняток сховища чи
    // рантайму, а не розбору заголовка
    journal().host("host.file-upload", "error", undefined, error, request)
    return routeRefusal(request, 500, "internal")
  }
}

// Ключ рядка — логічне ім'я реквізиту в стилі проєкту (`attributeCase`), тож
// шукаємо його за колонкою, як `prepareAttach` у T3, а не літералом
const FILE_NAME_COLUMN = "file_name"
const FILE_CONTENT_TYPE_COLUMN = "file_content_type"

function attributeName(object: RuntimeObject, column: string): string {
  return object.attributes.find((a) => a.column === column)?.name ?? column
}

/** Fallback name of a file whose name has nothing left after cleaning. */
const FALLBACK_NAME = "file"

/**
 * `filename*` за RFC 5987: без керівних символів і розділювачів шляху, а
 * `'()*` кодуються теж, бо `encodeURIComponent` їх лишає, а `attr-char` — ні.
 * Ім'я з рядка бази — текст UTF-8, але функцію бере й D6 #444: самотній
 * сурогат замінюється, а не кидає `URIError`.
 */
function dispositionOf(name: string): string {
  const clean = name.replace(/[\p{Cc}/\\]/gu, "").replace(/\p{Cs}/gu, "\uFFFD")
  const encoded = encodeURIComponent(
    clean === "" ? FALLBACK_NAME : clean
  ).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename*=UTF-8''${encoded}`
}

/**
 * The response of a file read (Р-ПГ5Б-14): the bytes as an `attachment`
 * under its own `filename*`, `Content-Type` only from the object's allowed
 * `mediaTypes` (else `application/octet-stream`), `nosniff`,
 * `Cross-Origin-Resource-Policy: same-origin`, CSP
 * `sandbox; default-src 'none'` and `Cache-Control: private, no-store`. The
 * one builder of a file response; a public file route adds its own cache
 * policy on top.
 */
export function fileResponse(
  file: {
    body: ReadableStream<Uint8Array>
    size: number
    name: string
    contentType: unknown
  },
  mediaTypes: readonly string[],
  requestId: string
): Response {
  const type =
    typeof file.contentType === "string" &&
    mediaTypes.includes(file.contentType)
      ? file.contentType
      : "application/octet-stream"
  return new Response(file.body, {
    status: 200,
    headers: {
      "content-type": type,
      "content-length": String(file.size),
      "content-disposition": dispositionOf(file.name),
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
      "content-security-policy": "sandbox; default-src 'none'",
      "cache-control": "private, no-store",
      "request-id": requestId,
    },
  })
}

/**
 * Відмова `runtime.read` — та сама таблиця статусів, що й у запису. Чужий
 * виняток — `command.internal` без причини в журналі хоста: його текст може
 * цитувати рядок (ім'я файлу), а збій читання журналює подія виклику T3.
 */
function readFailure(
  catalog: RuntimeCatalog,
  error: unknown,
  requestId: string
): Response {
  const wire =
    error instanceof CommandFailure
      ? errorToWire(indexOf(catalog), error.error)
      : { code: "command.internal" as const }
  return Response.json(
    { ok: false, error: wire, requestId },
    {
      status: COMMAND_STATUS[wire.code] ?? 500,
      headers: { "request-id": requestId },
    }
  )
}

/**
 * `GET /api/files/$object/$id`: streams the bytes of a file row only after
 * `runtime.read` returned that row under the request role. A missing row,
 * a row the user cannot see, a row of another object, a malformed id and an
 * object without `storage` all answer the same 404 `file-not-found`. The
 * session is checked without the origin rule (a direct address arrives with
 * `Sec-Fetch-Site: none`) and is not refreshed.
 */
export async function handleFileRead(request: Request): Promise<Response> {
  const { requestId } = requestContextOf(request)
  try {
    const store = fileStore()
    if (store === undefined)
      return routeRefusal(request, 404, "files-not-configured")
    const guard = await guardRequest(request, { mode: "read" })
    if (!guard.ok) return guard.response

    const runtime = (await getRuntime()).withRequest(requestContextOf(request))
    const [, segment = "", rawId = ""] =
      READ_PATH.exec(new URL(request.url).pathname) ?? []
    const object = storageObject(runtime.catalog, segment)
    // Id перевіряється до читання: `z.guid()` картки дав би `command.invalid`
    // (400) і відрізнив би хибний id від відсутнього рядка
    if (object === undefined || !UUID.test(rawId))
      return routeRefusal(request, 404, "file-not-found")
    // Ключі сховища — малими літерами, як id рядка в базі
    const id = rawId.toLowerCase()
    let row: Record<string, unknown> | undefined
    try {
      const read = await runtime.read(guard.claims, {
        object: { kind: object.kind, name: object.name },
        id,
      })
      row = read.rows[0]
    } catch (error) {
      if (
        error instanceof CommandFailure &&
        error.error.code === "command.unauthenticated"
      ) {
        return routeRefusal(request, 401, "unauthenticated")
      }
      // Без права на об'єкт — та сама відповідь, що й для невидимого рядка
      // (§8.2 «той самий для "немає" й "не можна"»): 403 відрізнив би їх
      if (
        error instanceof CommandFailure &&
        error.error.code === "command.forbidden"
      ) {
        return routeRefusal(request, 404, "file-not-found")
      }
      return readFailure(runtime.catalog, error, requestId)
    }
    // «Немає» й «не можна» — одна відповідь: рядок під RLS просто не видно
    if (row === undefined) return routeRefusal(request, 404, "file-not-found")

    // Байти — лише після рядка: `get` до `read` віддав би їх без прав
    const stored = await store.get(fileObjectKey(object.id, id))
    if (stored === null) {
      // Рядок без байтів — вада сервера (звірка видаляє байти лише без
      // рядка), а не «немає файлу»: подія без імені, лише ідентифікатори
      journal().host(
        "host.file-missing",
        "error",
        { attributes: { object: object.id, row: id } },
        undefined,
        request
      )
      return routeRefusal(request, 500, "internal")
    }
    const name = row[attributeName(object, FILE_NAME_COLUMN)]
    return fileResponse(
      {
        body: stored.body,
        size: stored.size,
        name: typeof name === "string" ? name : "",
        contentType: row[attributeName(object, FILE_CONTENT_TYPE_COLUMN)],
      },
      object.storage?.mediaTypes ?? [],
      requestId
    )
  } catch (error) {
    // Причина — виняток сховища чи вартового: ключ сховища — лише UUID, ім'я
    // файлу з рядка сюди не потрапляє
    journal().host("host.file-read", "error", undefined, error, request)
    return routeRefusal(request, 500, "internal")
  }
}
