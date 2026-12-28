// Сценарій спеки тестового входу §5 у сторонній теці: вхід
// `@simetrajs/designer/testing` — лише з tarball-ів, як у споживача. Тест
// монорепо дає адресу адміна стека, тег прогону й шлях звіту змінними (паролі
// ролей — `SIMETRA_*_DEV_PASSWORD`, без опції `logins`), а звіт звіряє сам:
// тут лише кроки й факти, без суджень.
import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import pg from "pg"
import {
  addMember,
  createRunDatabase,
  createTestMailbox,
  createTestRuntime,
  createTestSession,
  createTestUser,
  prepareRunTemplate,
  startSignalStand,
} from "@simetrajs/designer/testing"
import {
  APP_ORIGIN,
  appAuth,
  appFactory,
  endForeignPools,
  foreignPoolFactory,
} from "./auth.mjs"
// Справжній файловий транспорт шаблону: скринька читає те, що він пише
import { appMailTransport } from "./mail-file.ts"

function env(name) {
  const value = process.env[name]
  if (value === undefined || value === "") throw new Error(`${name} is not set`)
  return value
}

const adminUrl = env("SCENARIO_ADMIN_URL")
const unflaggedAdminUrl = env("SCENARIO_UNFLAGGED_ADMIN_URL")
const tag = env("SCENARIO_TAG")
const labels = JSON.parse(env("SCENARIO_LABELS"))
const project = resolve("metadata")
const catalog = JSON.parse(
  await readFile("generated/runtime-catalog.json", "utf8")
)
const ORGANIZATION = { kind: "Catalog", name: "Organization" }

/** Запит суперкористувача до бази `database` — повз ролі й ознаку. */
async function asAdmin(database, sql, params = []) {
  const url = new URL(adminUrl)
  url.pathname = `/${database}`
  const client = new pg.Client({ connectionString: url.toString() })
  await client.connect()
  try {
    return (await client.query(sql, params)).rows
  } finally {
    await client.end()
  }
}

const usersWith = async (db, email) =>
  (
    await asAdmin(
      db.name,
      'SELECT count(*)::int AS n FROM better_auth."user" WHERE email = $1',
      [email]
    )
  )[0].n

/**
 * Код відмови виклику; `"resolved"` — виклик пройшов. Що він встиг створити
 * (стенд, рантайм, базу), прибираємо одразу: інакше лишок пережив би прогін.
 */
async function refusalOf(call) {
  let value
  try {
    value = await call()
  } catch (error) {
    return error?.code ?? String(error)
  }
  await value?.stop?.()
  await value?.close?.()
  await value?.drop?.()
  return "resolved"
}

const report = {}
const template = await prepareRunTemplate({
  adminUrl,
  project,
  auth: appFactory,
  tag,
})
try {
  const db = await createRunDatabase({
    adminUrl,
    template: template.name,
    tag,
  })
  try {
    const a = await createTestUser(db, {
      auth: appFactory,
      email: "a@example.test",
    })
    const b = await createTestUser(db, {
      auth: appFactory,
      email: "b@example.test",
    })
    report.users = { a: a.id, b: b.id }

    const rt = await createTestRuntime({ db, catalog })
    let org
    try {
      const created = await rt.as(a).run({
        action: "create",
        object: ORGANIZATION,
        values: { description: "Consumer org" },
        creatorMember: {},
      })
      org = created.operations[0].row.ref
      report.org = org
      const before = await rt.as(b).read({ object: ORGANIZATION, id: org })
      report.readBefore = before.rows.map((r) => r.ref)
      report.member = await addMember(db, {
        project,
        scopeKind: "org",
        scope: org,
        user: b,
        roles: ["TenantReader"],
      })
      const after = await rt.as(b).read({ object: ORGANIZATION, id: org })
      report.readAfter = after.rows.map((r) => r.ref)
      report.workspaces = (await rt.as(b).workspaces()).map((w) => ({
        scope: w.scope,
        member: w.member,
      }))
    } finally {
      await rt.close()
    }

    // Сесію приймає інстанс застосунку на пулі ідентичності бази прогону
    const session = await createTestSession(db, { auth: appFactory, user: b })
    const pool = new pg.Pool({
      connectionString: db.urls.auth,
      options: "-c search_path=better_auth",
    })
    try {
      const got = await appAuth(pool).api.getSession({
        headers: new Headers({ cookie: session.cookieHeader }),
      })
      report.sessionUser = got?.user.id ?? null
    } finally {
      await pool.end()
    }

    const file = resolve("mailbox.jsonl")
    process.env.SIMETRA_TEST_MAIL_FILE = file
    await appMailTransport().send({
      to: "B@Example.Test",
      subject: "Sign-in code",
      text: "123456",
    })
    const mailbox = createTestMailbox({ file })
    report.mail = (await mailbox.lastMailTo("b@example.test")) ?? null
    await mailbox.clear()
    report.mailAfterClear = (await mailbox.lastMailTo("b@example.test")) ?? null

    // Фабрика, чий інстанс тримає не переданий пул, — відмова до запису
    try {
      report.authPool = {
        code: await refusalOf(() =>
          createTestUser(db, {
            auth: foreignPoolFactory,
            email: "foreign@example.test",
          })
        ),
        users: await usersWith(db, "foreign@example.test"),
      }
    } finally {
      await endForeignPools()
    }

    const c = await createTestUser(db, {
      auth: appFactory,
      email: "c@example.test",
    })
    // Кожна функція спеки §3 на базі без ознаки
    await asAdmin(
      "postgres",
      `ALTER DATABASE "${db.name}" RESET simetra.environment`
    )
    // Рядки сесії користувача, на якого цілить відмовлений `createTestSession`
    const sessionsOfA = async () =>
      (
        await asAdmin(
          db.name,
          'SELECT count(*)::int AS n FROM better_auth.session WHERE "userId" = $1',
          [a.id]
        )
      )[0].n
    const sessionsBefore = await sessionsOfA()
    report.refusals = {
      createTestUser: await refusalOf(() =>
        createTestUser(db, { auth: appFactory, email: "d@example.test" })
      ),
      createTestSession: await refusalOf(() =>
        createTestSession(db, { auth: appFactory, user: a })
      ),
      createTestRuntime: await refusalOf(() =>
        createTestRuntime({ db, catalog })
      ),
      addMember: await refusalOf(() =>
        addMember(db, {
          project,
          scopeKind: "org",
          scope: org,
          user: c,
          roles: ["TenantReader"],
        })
      ),
      startSignalStand: await refusalOf(() =>
        startSignalStand({ db, project, origin: APP_ORIGIN, labels })
      ),
      // База обслуговування без ознаки: шаблон з ознакою не рятує
      prepareRunTemplate: await refusalOf(() =>
        prepareRunTemplate({
          adminUrl: unflaggedAdminUrl,
          project,
          auth: appFactory,
          tag,
        })
      ),
      createRunDatabase: await refusalOf(() =>
        createRunDatabase({
          adminUrl: unflaggedAdminUrl,
          template: template.name,
          tag,
        })
      ),
    }
    report.refusedWrites = {
      users: await usersWith(db, "d@example.test"),
      sessions: { before: sessionsBefore, after: await sessionsOfA() },
      members: (
        await asAdmin(
          db.name,
          "SELECT count(*)::int AS n FROM public.org_member WHERE user_id = $1",
          [c.id]
        )
      )[0].n,
    }
  } finally {
    await db.drop()
  }
} finally {
  await template.drop()
}

await writeFile(env("SCENARIO_REPORT"), JSON.stringify(report))
