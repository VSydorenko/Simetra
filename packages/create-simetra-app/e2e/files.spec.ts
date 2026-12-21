// Файлові маршрути (спека профілю `postgres` §8.2) на production-збірці зі
// сховищем: бакет прогону на Garage стека, прив'язаний скриптом `files:bind`
// (фікстура, опція `files`). Права на байти судить лише рядок файлу:
// `ClientFileUploader` (read + create) специфікація сама дає користувачу A,
// B лишається без неї; `markDeletion` — команда адміністратора через `dataFn`,
// бо роль завантажувача цієї дії не має. Стан бакета читає тестовий клієнт S3,
// а не маршрут: оракул не ділить код із тим, що перевіряє.
import http from "node:http"
import { randomBytes, randomUUID } from "node:crypto"
import { fileObjectKey } from "simetra/model"
import { INSTANCE_MARKER_KEY } from "simetra/server"
import runtimeCatalog from "../template/generated/runtime-catalog.json" with { type: "json" }
import clientCatalog from "../template/generated/client-catalog.json" with { type: "json" }
import { grantRole } from "../scripts/lib/seed.mts"
import { send, type Reply } from "./http"
import { decodeResponse, encodePayload } from "./serialization"
import {
  anonymousCookie,
  expect,
  test,
  type App,
  type TestUser,
} from "./fixtures"

test.use({ files: true })

const CLIENT_FILE = runtimeCatalog.objects.find(
  (o) => o.name === "ClientFile"
)!.id
// Контракт ядра з клієнтського каталогу: `run` без нього — `stale-client`
const KERNEL = clientCatalog.objects.find(
  (o) => o.id === CLIENT_FILE
)!.kernelHash
/** `maxBytes` довідника `ClientFile` (`metadata/catalogs/ClientFile`): 5 MiB. */
const MAX_BYTES = 5_242_880
/** Ім'я з не-ASCII і символами, які `filename*` мусить кодувати. */
const NAME = "звіт (1).png"
/** `NAME` за RFC 5987, виписаний руками, а не тим самим кодуванням. */
const NAME_DISPOSITION =
  "attachment; filename*=UTF-8''%D0%B7%D0%B2%D1%96%D1%82%20%281%29.png"

interface Json {
  [key: string]: unknown
}

/** Ключі бакета, які створив поточний тест: їх видаляє `afterEach`. */
const ownKeys = new Set<string>()

const filesOf = (app: App) => {
  if (app.files === undefined)
    throw new Error("the app runs without files: test.use({ files: true })")
  return app.files
}

/** Усі ключі бакета прогону (оракул — S3, а не маршрут). */
async function bucketKeys(app: App): Promise<string[]> {
  const { s3, bucket } = filesOf(app)
  const page = await s3.listObjectsV2({ Bucket: bucket })
  return (page.Contents ?? [])
    .flatMap((o) => (o.Key === undefined ? [] : [o.Key]))
    .sort()
}

const fileHeader = (name: string) =>
  Buffer.from(JSON.stringify({ name }), "utf8").toString("base64url")

/** Завантаження того самого походження, як із сторінки застосунку. */
function upload(
  app: App,
  cookie: string | undefined,
  body: Buffer,
  o: { type?: string; name?: string } = {}
): Promise<Reply> {
  return send(app, {
    method: "POST",
    path: `/api/files/${CLIENT_FILE}`,
    headers: {
      origin: app.origin,
      "sec-fetch-site": "same-origin",
      "content-type": o.type ?? "image/png",
      "content-length": String(body.length),
      "x-simetra-file": fileHeader(o.name ?? NAME),
      ...(cookie === undefined ? {} : { cookie }),
    },
    body,
  })
}

/** Читання прямою адресою: `Sec-Fetch-Site: none`, без `Origin`. */
const read = (app: App, cookie: string | undefined, id: string) =>
  send(app, {
    path: `/api/files/${CLIENT_FILE}/${id}`,
    headers: {
      "sec-fetch-site": "none",
      ...(cookie === undefined ? {} : { cookie }),
    },
  })

/** Відмова маршруту: точна причина й `requestId` у тілі та заголовку. */
function expectRefusal(reply: Reply, status: number, reason: string): void {
  // Байти файлу в повідомленні збою лише засмітили б вивід: тип і розмір
  expect(
    reply.status,
    `${reply.headers["content-type"]}, ${reply.body.length} bytes`
  ).toBe(status)
  const body = JSON.parse(reply.text) as Json
  expect(body.reason).toBe(reason)
  expect(typeof body.requestId).toBe("string")
  expect(reply.headers["request-id"]).toBe(body.requestId)
}

/** Файл, байти якого не є UTF-8: порівняння тексту їх би сплутало. */
function fileBytes(): Buffer {
  const bytes = randomBytes(64 * 1024)
  bytes[0] = 0xff
  bytes[1] = 0xfe
  return bytes
}

/** Успішне завантаження: id рядка, ключ — у переліку на прибирання. */
async function uploaded(
  app: App,
  user: TestUser,
  body: Buffer
): Promise<string> {
  const reply = await upload(app, user.cookie, body)
  expect(reply.status, reply.text).toBe(201)
  const answer = JSON.parse(reply.text) as Json
  expect(answer.ok).toBe(true)
  expect(answer.requestId).toBe(reply.headers["request-id"])
  const id = String(answer.id)
  ownKeys.add(fileObjectKey(CLIENT_FILE, id))
  return id
}

/** Команда `run` через Server Function даних від імені `user`. */
async function runAs(app: App, user: TestUser, operation: Json): Promise<Json> {
  const reply = await send(app, {
    method: "POST",
    path: `/_serverFn/${app.functionId("dataFn")}`,
    headers: {
      "content-type": "application/json",
      "x-tsr-serverfn": "true",
      origin: app.origin,
      "sec-fetch-site": "same-origin",
      cookie: user.cookie,
    },
    body: encodePayload({
      subject: user.id,
      request: { type: "run", operation, kernels: { [CLIENT_FILE]: KERNEL } },
    }),
  })
  expect(reply.status, reply.text).toBe(200)
  return (decodeResponse(reply.text) as { result: Json }).result
}

/**
 * Лише заголовки з `Content-Length`, тіло не надсилається: відповідь можлива,
 * тільки якщо сервер відмовив, не читаючи тіла. Без відповіді за таймаут —
 * збій (сервер чекає байтів).
 */
function headersOnly(
  app: App,
  path: string,
  headers: Record<string, string>
): Promise<{
  status: number
  headers: http.IncomingHttpHeaders
  text: string
}> {
  return new Promise((resolve, reject) => {
    let replied = false
    const req = http.request(
      {
        host: "127.0.0.1",
        port: app.port,
        method: "POST",
        path,
        headers,
        agent: false,
      },
      (res) => {
        replied = true
        const parts: Buffer[] = []
        res.on("data", (c: Buffer) => parts.push(c))
        res.on("end", () => {
          req.destroy()
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(parts).toString("utf8"),
          })
        })
        res.on("error", () => undefined)
      }
    )
    req.on("error", (error) => {
      if (!replied) reject(error)
    })
    req.setTimeout(10_000, () =>
      req.destroy(
        new Error("no answer without the body: the server waits for it")
      )
    )
    req.flushHeaders()
  })
}

test.beforeAll(async ({ app }) => {
  const { runtime, claims } = app.runtimeAdmin
  await grantRole(runtime, claims.sub, app.users.a.id, "ClientFileUploader")
})

// Ключі файлів — власність тестів: кожен прибирає свої, і останній тест
// бачить у бакеті лише маркер прив'язки фікстури
test.afterEach(async ({ app }) => {
  const { s3, bucket } = filesOf(app)
  for (const key of ownKeys) await s3.deleteObject({ Bucket: bucket, Key: key })
  ownKeys.clear()
})

test("an upload reads back as the same bytes with the file headers, and markDeletion keeps the bytes", async ({
  app,
}) => {
  const { s3, bucket, admin } = filesOf(app)
  const bytes = fileBytes()
  const id = await uploaded(app, app.users.a, bytes)
  expect(await bucketKeys(app)).toContain(fileObjectKey(CLIENT_FILE, id))

  const reply = await read(app, app.users.a.cookie, id)
  expect(reply.status, reply.text).toBe(200)
  expect(reply.body.equals(bytes)).toBe(true)
  expect(reply.headers["content-type"]).toBe("image/png")
  expect(reply.headers["content-length"]).toBe(String(bytes.length))
  expect(reply.headers["content-disposition"]).toBe(NAME_DISPOSITION)
  // Набір заголовків безпеки на справжньому Start (І9): CSP маршруту лишається,
  // `decorate` додає свою політику, а `cache-control` маршруту не затирає
  expect(reply.headers["x-content-type-options"]).toBe("nosniff")
  expect(reply.headers["cross-origin-resource-policy"]).toBe("same-origin")
  expect(reply.headers["cache-control"]).toBe("private, no-store")
  expect(reply.headers["referrer-policy"]).toBe("same-origin")
  expect(reply.headers["content-security-policy"]).toBe(
    "sandbox; default-src 'none', frame-ancestors 'none'"
  )
  expect(typeof reply.headers["request-id"]).toBe("string")
  // Відповідь читання не ставить cookie (свіжа сесія й так не продовжувалась
  // би: це перевірка форми відповіді, а не правила Р-ПГ5Б-7)
  expect(reply.setCookie).toEqual([])

  // Одиночна операція без версії — відмова «немає ланцюга»: версію дає рядок
  const [created] = await app.query<{ version: string }>(
    "SELECT version FROM app.client_file WHERE id = $1",
    [id]
  )
  const result = await runAs(app, admin, {
    action: "markDeletion",
    object: CLIENT_FILE,
    id,
    expectedVersion: Number(created!.version),
    mark: true,
  })
  expect(result.error).toBeUndefined()
  expect(result.ok).toBe(true)
  const [row] = await app.query<{ deletion_mark: boolean }>(
    "SELECT deletion_mark FROM app.client_file WHERE id = $1",
    [id]
  )
  expect(row?.deletion_mark).toBe(true)
  // Байти позначеного рядка прибирає лише звірка (§8.2), не позначка
  const stored = await s3.getObject({
    Bucket: bucket,
    Key: fileObjectKey(CLIENT_FILE, id),
  })
  expect(
    Buffer.from(await stored.Body!.transformToByteArray()).equals(bytes)
  ).toBe(true)
})

test("a read gives no bytes without a readable row: another user, an anonymous request, bytes without a row", async ({
  app,
}) => {
  const bytes = fileBytes()
  const id = await uploaded(app, app.users.a, bytes)
  const noBytes = (reply: Reply) =>
    expect(reply.body.includes(bytes.subarray(0, 32))).toBe(false)

  // B без права на об'єкт: та сама відповідь, що й для відсутнього рядка
  const other = await read(app, app.users.b.cookie, id)
  expectRefusal(other, 404, "file-not-found")
  noBytes(other)
  const missing = await read(app, app.users.a.cookie, randomUUID())
  expectRefusal(missing, 404, "file-not-found")

  const anonymous = await read(app, await anonymousCookie(app), id)
  expectRefusal(anonymous, 401, "unauthenticated")
  noBytes(anonymous)
  const noSession = await read(app, undefined, id)
  expectRefusal(noSession, 401, "unauthenticated")
  noBytes(noSession)

  // Байти під ключем файлу, а рядка немає: маршрут їх не віддає
  const { s3, bucket } = filesOf(app)
  const orphan = randomUUID()
  const key = fileObjectKey(CLIENT_FILE, orphan)
  ownKeys.add(key)
  await s3.putObject({ Bucket: bucket, Key: key, Body: bytes })
  const withoutRow = await read(app, app.users.a.cookie, orphan)
  expectRefusal(withoutRow, 404, "file-not-found")
  noBytes(withoutRow)
})

test("an anonymous request and a user without the create right leave no bytes in the bucket", async ({
  app,
}) => {
  const before = await bucketKeys(app)
  const bytes = fileBytes()

  expectRefusal(
    await upload(app, await anonymousCookie(app), bytes),
    401,
    "unauthenticated"
  )
  expectRefusal(await upload(app, undefined, bytes), 401, "unauthenticated")
  // Повний дійсний запит: єдина причина відмови — право
  expectRefusal(
    await upload(app, app.users.b.cookie, bytes),
    403,
    "file-forbidden"
  )

  expect(await bucketKeys(app)).toEqual(before)
})

test("a Content-Length above maxBytes is refused with 413 before the body is read", async ({
  app,
}) => {
  const before = await bucketKeys(app)
  const reply = await headersOnly(app, `/api/files/${CLIENT_FILE}`, {
    origin: app.origin,
    "sec-fetch-site": "same-origin",
    cookie: app.users.a.cookie,
    "content-type": "image/png",
    "content-length": String(MAX_BYTES + 1),
    "x-simetra-file": fileHeader(NAME),
  })
  expect(reply.status, reply.text).toBe(413)
  // Відмова маршруту (`file-too-large`), а не межі тіла entry
  expect((JSON.parse(reply.text) as Json).reason).toBe("file-too-large")
  expect(await bucketKeys(app)).toEqual(before)
})

// Останній у файлі: тести вище прибрали свої ключі, тож у бакеті прогону —
// лише маркер прив'язки, який видаляє фікстура
test("the run bucket holds only the binding marker after the tests", async ({
  app,
}) => {
  expect(await bucketKeys(app)).toEqual([INSTANCE_MARKER_KEY])
})
