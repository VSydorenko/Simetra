import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest"
import {
  APPLY_ADVISORY_LOCK,
  checkCopy,
  readPlanTarget,
  readServerFacts,
  type PlanArtifact,
} from "simetra/schema"
import { diagnostic, renderMessage } from "simetra/compiler"
import { PROVIDER_API_ROLES, PROVIDER_OWNER_ROLES } from "simetra/model"
import {
  testDatabaseName,
  testRoleName,
  testSuperuserUrl,
  withSessionOptions,
} from "../../../simetra/test/support"
import { dropTestDatabase } from "../../../simetra/test/db/drop-database"
import { runTool } from "../cli/command"
import { CopyServerRefused } from "../copy/server"
import type { TargetCopy, copyTarget } from "../copy/snapshot"
import {
  containersOf,
  expectGone,
  labelled,
  removeCopies,
  runningCopy,
} from "../copy/__tests__/copy-container.support"
import { databaseResource } from "../io/database"
import {
  EMPTY,
  establish,
  inTarget,
} from "../schema-engine/__tests__/build-plan.support"
import {
  cat,
  col,
  ct,
  fromFile,
  moved,
  planGroup,
} from "../schema-engine/__tests__/move-group.support"
import { createApplyDatabase } from "../schema-engine"
import type { ApplyData } from "../tools/apply-tools"
import { toolByName } from "../tools/catalog"
import { invoke } from "../tools/invoke"
import type { ToolResult } from "../tools/types"
import {
  entries,
  model,
  moveTo,
  old,
  text,
  withCopyOf,
  writeProject,
} from "./group-tool.support"
import { connectMcp } from "./helpers/mcp-client"
import {
  asSuperuser,
  dropRoles,
  ownerLoginOf,
  query,
  withCopy,
} from "./support/db"

/**
 * Репетиція групи на копії цілі (спека промоції §8.4). DB-рівень: чи та сама
 * це база, які в неї факти, права й рядки, каже лише Postgres. Копію робить
 * підстановка; справжній контейнер — один на файл, бо це секунди.
 */
type MakeCopy = typeof copyTarget
const maker = vi.hoisted(() => ({
  make: undefined as MakeCopy | undefined,
  calls: 0,
}))
vi.mock("../copy/snapshot", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../copy/snapshot")>()
  return {
    ...actual,
    copyTarget: (o: Parameters<MakeCopy>[0]) => {
      maker.calls++
      return maker.make!(o)
    },
  }
})

const ENV = "SIMETRA_DATABASE_URL"
const COPY = "TEST_COPY_URL"
const apply = toolByName("apply")!
/** Значення, що не стає числом; є лише там, де його поклав тест. */
const UNFIT = "ONLY-ON-COPY"

let files: Map<string, string>
let target: string
let artifact: PlanArtifact
let release: () => void
let done: Promise<void>

/** Колонка, чий `CHECK` Postgres після `pg_dump` друкує іншою формою (#1795). */
const state = col(8213, "state", "state", { type: "String", length: 10 })

beforeAll(async () => {
  files = await entries({
    [cat("Item")]: moveTo(8201, "Item", [
      col(8212, "price", "price", {
        type: "Numeric",
        precision: 9,
        scale: 2,
      }),
      state,
    ]),
  })
  const before = await model(
    await entries({
      [ct("Item")]: {
        ...old(8201, "Item", [
          col(8211, "title", "title", { ...text, notNull: true }),
          col(8212, "price", "price", text),
          state,
        ]),
        checks: [{ name: "items_state", expression: "state in ('b', 'a')" }],
      },
    })
  )
  const after = await model(files)
  await new Promise<void>((ready, failed) => {
    done = inTarget(EMPTY, async (url) => {
      target = ownerLoginOf(url)
      await establish(target, before)
      // Правило наявної бази: текст автора, а не крок плану, — друк ще не
      // той, якого він набуде на копії
      await query(
        target,
        `alter table app.items drop constraint items_state,
           add constraint items_state check (state in ('b', 'a'))`
      )
      await query(
        target,
        "insert into app.items (id, title, price, state) values (gen_random_uuid(), 't', '1', 'a')"
      )
      await new Promise<void>((resolve) => {
        release = resolve
        ready()
      })
    })
    done.catch(failed)
  })
  artifact = fromFile(
    await planGroup(target, after, [
      moved("items", {
        id: "id",
        description: "title",
        price: "price",
        state: "items.state",
      }),
    ])
  )
}, 90_000)

afterAll(async () => {
  release?.()
  await done
  await removeCopies()
}, 60_000)

beforeEach(() => {
  maker.calls = 0
  maker.make = () => Promise.reject(new Error("no temporary copy expected"))
})

/** `copy` — адреса власної копії; без неї копію робить інструмент. */
async function rehearse(copy?: string) {
  const p = await writeProject(artifact, files)
  const result = (await invoke(
    apply,
    {
      plan: p.plan,
      planHash: artifact.planHash,
      allow: artifact.requiredPermissions,
      rehearse: true,
      ...(copy === undefined ? {} : { copyUrlEnv: COPY }),
    },
    {
      dir: p.dir,
      readOnly: false,
      allowDatabaseWrite: true,
      dryRun: false,
      confirmed: true,
      channel: "cli",
      database: databaseResource({ [ENV]: target }, { url: ENV }),
      env: { [ENV]: target, ...(copy === undefined ? {} : { [COPY]: copy }) },
    }
  )) as ToolResult<ApplyData>
  // Ні адреси, ні пароля; порт один на всіх, бо сервер той самий
  const { host, password } = new URL(target)
  expect(password).not.toBe("")
  for (const secret of [host, password])
    expect(JSON.stringify(result)).not.toContain(secret)
  return result
}
const found = (r: ToolResult) =>
  r.diagnostics.map((d) => [
    d.code,
    d.params?.facts ??
      d.params?.fact ??
      d.params?.extension ??
      d.params?.schema ??
      d.params?.sections ??
      d.params?.part ??
      d.params?.current,
  ])
const shownOf = (r: ToolResult) =>
  apply.present!.text!(r.data as never, {
    channel: "cli",
    ok: r.ok,
    written: r.written,
    diagnostics: r.diagnostics,
    report: "",
  })!
const copyOf = <T>(fn: (copy: string, su: string) => Promise<T>) =>
  withCopyOf(target, (url) => fn(ownerLoginOf(url), asSuperuser(url)))

const serverOf = (url: string) =>
  createApplyDatabase({ readOnly: true }).transaction(
    { url },
    "rollback",
    readServerFacts
  )
/** Команда з поради дослівно: нова база мусить мати факти цілі, і з першого разу. */
async function expectCreatesTarget(found: ToolResult["diagnostics"][number]) {
  expect(found.code).toBe("apply.copy-database-differs")
  const name = testDatabaseName("made")
  const command = /`(CREATE DATABASE [^`]+;)`/.exec(found.hint!)![1]!
  try {
    await query(testSuperuserUrl(), command.replace("<copy>", `"${name}"`))
    const made = new URL(testSuperuserUrl())
    made.pathname = `/${name}`
    expect(await serverOf(made.toString())).toEqual(await serverOf(target))
  } finally {
    await dropTestDatabase(
      { query: (sql) => query(testSuperuserUrl(), sql) },
      name
    )
  }
}

it("names a missing extension, another collation and a missing right in one answer, each with its command", async () => {
  await copyOf(async (copy, su) => {
    // Колація `C` лишає решту каталогу тією самою: базу створено з шаблону
    await query(
      su,
      `drop extension plpgsql_check;
       revoke usage on schema extensions from public, ${PROVIDER_OWNER_ROLES};
       update pg_database set datcollate = case datcollate when 'C' then 'C.UTF-8' else 'C' end
        where datname = current_database()`
    )
    const r = await rehearse(copy)
    expect(found(r)).toEqual([
      ["apply.copy-database-differs", "collate"],
      ["apply.copy-extension-missing", "plpgsql_check"],
      ["apply.copy-schema-usage", "extensions"],
    ])
    await expectCreatesTarget(r.diagnostics[0]!)
    // Команди з порад дослівно: лишається тільки те, що ставить створення бази
    for (const { hint } of r.diagnostics.slice(1))
      await query(su, /`([^`]+;)`/.exec(hint!)![1]!)
    expect(found(await rehearse(copy))).toEqual([
      ["apply.copy-database-differs", "collate"],
    ])
  })
  expect(maker.calls).toBe(0)
}, 60_000)

it.each([
  ["an older version in another schema", "schema elsewhere version '1.6'"],
  ["a newer version with no way back", "schema extensions version '1.8'"],
])(
  "names an extension of %s, and its commands make it the one of the target",
  async (_, made) => {
    // Версія не типова: до неї є шлях від старішої й немає від новішої
    await query(
      asSuperuser(target),
      "create extension hstore schema extensions version '1.7'"
    )
    try {
      await copyOf(async (copy, su) => {
        await query(
          su,
          `create schema elsewhere; drop extension hstore; create extension hstore ${made}`
        )
        const r = await rehearse(copy)
        expect(found(r)).toEqual([["apply.copy-extension-differs", "hstore"]])
        const [, schema, version] = /^schema (\w+) version '(.+)'$/.exec(made)!
        const { message, hint } = r.diagnostics[0]!
        expect(message).toContain(
          `${version} in the schema ${schema} on the copy`
        )
        expect(message).toContain("1.7 in the schema extensions on the target")
        await query(su, /`([^`]+;)`/.exec(hint!)![1]!)
        // Далі переліку спиняє вже доказ двигуна: план цього розширення не знає
        expect(found(await rehearse(copy)).map(([code]) => code)).toEqual([
          "apply.rehearsal-proof-failed",
        ])
      })
    } finally {
      await query(asSuperuser(target), "drop extension hstore")
    }
  },
  60_000
)

it("gives a command that makes the database of the target when only the locale differs", async () => {
  const { encoding, collate, ctype, localeProvider, locale } = artifact.server
  expect(localeProvider).toBe("i")
  const other = locale === "de" ? "fr" : "de"
  await withCopy(
    `template template0 encoding '${encoding}' lc_collate '${collate}' lc_ctype '${ctype}' locale_provider icu icu_locale '${other}'`,
    async (url) => {
      const [found] = (await rehearse(ownerLoginOf(url))).diagnostics
      await expectCreatesTarget(found!)
      expect(found!.message).toContain(`locale is ${other}`)
    }
  )
}, 60_000)

it("tells a superuser from the role of the target, and the command makes them equal", async () => {
  // Роль стека спільна, тож повноваження має роль із тегом прогону
  const role = testRoleName("copy_superuser")
  await query(testSuperuserUrl(), `create role ${role} superuser`)
  try {
    const reader = createApplyDatabase({ readOnly: true })
    const plan = { ...artifact, role }
    const read = await reader.transaction({ url: target }, "rollback", (tx) =>
      readPlanTarget(tx, artifact)
    )
    if (!read.ok) throw new Error("the target has changed")
    const judge = () =>
      reader.transaction({ url: target }, "rollback", async (tx) =>
        (
          await checkCopy(tx, plan, read.facts, { key: "1", temporary: false })
        ).filter((d) => d.code === "apply.copy-role-attributes")
      )
    const [found] = await judge()
    const { hint } = renderMessage(found!)
    await query(testSuperuserUrl(), /`(ALTER ROLE [^`]+;)`/.exec(hint!)![1]!)
    expect(await judge()).toEqual([])
  } finally {
    await dropRoles(role)
  }
}, 60_000)

it("names another role, another ledger head and another catalog in one answer", async () => {
  await copyOf(async (_copy, su) => {
    await query(
      su,
      `update simetra.ledger set apply_id = gen_random_uuid();
       create table app.stray (id int)`
    )
    const superuser = new URL(su).username
    expect(found(await rehearse(su))).toEqual([
      ["apply.copy-role", superuser],
      ["apply.copy-stale", "ledger"],
      ["apply.copy-stale", expect.stringContaining("relations")],
    ])
    // Роль без прав на ledger не обриває переліку
    const other = withSessionOptions(su, `-c role=${PROVIDER_API_ROLES.user}`)
    const limited = await rehearse(other)
    expect(limited.refusal).toBeUndefined()
    expect(found(limited)[0]).toEqual([
      "apply.copy-role",
      PROVIDER_API_ROLES.user,
    ])
  })
}, 60_000)

it("refuses an unset variable of the copy and makes no copy instead", async () => {
  expect((await rehearse("")).refusal?.message).toContain(
    `variable ${COPY} is not set`
  )
  expect(maker.calls).toBe(0)
})

it("refuses the target itself under another host name", async () => {
  const alias = new URL(target)
  alias.hostname = alias.hostname === "localhost" ? "127.0.0.1" : "localhost"
  const r = await rehearse(alias.toString())
  expect(r.diagnostics.map((d) => d.code)).toEqual(["apply.copy-is-target"])
}, 60_000)

it("refuses a target that is no longer the one of the plan before any copy", async () => {
  await query(target, "create table app.late (id int)")
  try {
    const r = await rehearse()
    expect(r.diagnostics.map((d) => d.code)).toEqual(["apply.target-changed"])
    expect(maker.calls).toBe(0)
  } finally {
    await query(target, "drop table app.late")
  }
}, 60_000)

/** Тимчасова копія без контейнера: база того самого сервера. */
function temporary(url: string, rest: Partial<TargetCopy> = {}) {
  const close = vi.fn(() => Promise.resolve())
  maker.make = () =>
    Promise.resolve({
      url,
      omittedSettings: [],
      warnings: [],
      close,
      ...rest,
    })
  return close
}

it("rehearses on the copy, not on the target, and closes it after a refusal", async () => {
  await copyOf(async (copy, su) => {
    await query(su, `update app.items set price = '${UNFIT}'`)
    const close = temporary(copy, {
      omittedSettings: [
        { role: null, name: "app.key" },
        { role: "someone", name: "app.token" },
      ],
      warnings: [
        diagnostic("apply.copy-view-not-refreshed", "", "", {
          view: "app.totals",
          sqlstate: "42501",
        }),
      ],
    })
    const r = await rehearse()
    expect(close).toHaveBeenCalledOnce()
    expect(r.diagnostics.map((d) => d.code)).toEqual([
      "apply.copy-view-not-refreshed",
      "apply.promotion-rows",
    ])
    expect(JSON.stringify(r.data!.rows)).toContain(UNFIT)
    const shown = shownOf(r)
    expect(shown).toMatch(/^copy: temporary, made in \d+\.\d s and removed/m)
    expect(shown).toContain('"app.key", "app.token of role someone"')
  })
}, 60_000)

it("tells about the copy also when the rehearsal stops before the row checks", async () => {
  await copyOf(async (copy, su) => {
    // Чужий замок: до звірки рядків раннер не дійде
    const close = temporary(copy, {
      omittedSettings: [{ role: null, name: "app.key" }],
    })
    const held = new pg.Client({ connectionString: su })
    await held.connect()
    try {
      await held.query(
        `begin; select pg_advisory_xact_lock(${APPLY_ADVISORY_LOCK})`
      )
      const r = await rehearse()
      expect(r.diagnostics.map((d) => d.code)).toEqual(["apply.busy"])
      expect(r.data).toMatchObject({
        status: "refused",
        copy: { omittedSettings: [{ role: null, name: "app.key" }] },
      })
      expect(shownOf(r)).toMatch(/^rehearse: refused; /)
    } finally {
      await held.end()
    }
    expect(close).toHaveBeenCalledOnce()
  })
}, 60_000)

it("passes on the refusal of a copy that could not be made", async () => {
  maker.make = () =>
    Promise.reject(new CopyServerRefused("apply.copy-docker-unavailable"))
  const r = await rehearse()
  expect(r.diagnostics.map((d) => d.code)).toEqual([
    "apply.copy-docker-unavailable",
  ])
}, 60_000)

it("closes the temporary copy when its check finds a difference or fails", async () => {
  await copyOf(async (copy, su) => {
    await query(su, "create table app.stray (id int)")
    const differs = temporary(copy)
    const r = await rehearse()
    expect(r.diagnostics.map((d) => d.code)).toEqual(["apply.copy-stale"])
    expect(r.diagnostics[0]!.hint).toContain("the temporary copy is removed")
    expect(differs).toHaveBeenCalledOnce()
  })
  const gone = new URL(target)
  gone.pathname = "/simetra_no_such_copy"
  const failed = temporary(gone.toString())
  expect((await rehearse()).refusal?.message).toContain(
    "The database at the temporary copy does not exist."
  )
  expect(failed).toHaveBeenCalledOnce()
}, 60_000)

it.each(["is being made", "is ready"])(
  "a cancelled MCP call ends at once and leaves no container when the copy %s",
  async (when) => {
    const { copyTarget: real } =
      await vi.importActual<typeof import("../copy/snapshot")>(
        "../copy/snapshot"
      )
    const { attempt, labels } = labelled()
    const cancel = new AbortController()
    let volume = ""
    maker.make = async (o) => {
      const making = real({ ...o, labels })
      if (when === "is being made") {
        // Відхилення ловить інструмент; тут — лише мить, коли контейнер уже є
        making.catch(() => undefined)
        while ((await containersOf(attempt)).length === 0) await delay(50)
        volume = (await runningCopy(attempt)).volume
        cancel.abort()
        return making
      }
      const copy = await making
      volume = (await runningCopy(attempt)).volume
      // Після повернення копії: скасування застає вже перевірку чи репетицію
      setImmediate(() => cancel.abort())
      return copy
    }
    const p = await writeProject(artifact, files)
    const env = { [ENV]: target }
    const client = await connectMcp({
      dir: p.dir,
      readOnly: false,
      allowDatabaseWrite: true,
      database: databaseResource(env, { url: ENV }),
      env,
    })
    onTestFinished(() => client.close())
    await expect(
      client.callTool(
        {
          name: "apply",
          arguments: {
            plan: p.plan,
            planHash: artifact.planHash,
            allow: artifact.requiredPermissions,
            rehearse: true,
            confirm: true,
          },
        },
        { signal: cancel.signal }
      )
    ).rejects.toThrow()
    // Виклики теки йдуть чергою: ця відповідь — уже після скасованого. Звіт
    // мав би лише виклик, що дійшов до кінця попри скасування
    await client.callTool({ name: "compile", arguments: {} })
    expect(await readdir(join(p.root, "plans"))).toEqual(["group.plan.json"])
    await expectGone(attempt, volume)
  },
  60_000
)

it("makes the copy itself, removes it, and the target accepts its report", async () => {
  const { copyTarget: real } =
    await vi.importActual<typeof import("../copy/snapshot")>("../copy/snapshot")
  const { attempt, labels } = labelled()
  let volume = ""
  const rule = (url: string) =>
    query<{ print: string }>(
      url,
      "select pg_get_constraintdef(oid) as print from pg_constraint where conname = 'items_state'"
    )
  const prints: string[] = []
  maker.make = async (o) => {
    const copy = await real({ ...o, labels })
    volume = (await runningCopy(attempt)).volume
    for (const url of [target, copy.url])
      prints.push((await rule(url))[0]!.print)
    return copy
  }
  const p = await writeProject(artifact, files)
  const cli = (...flags: Record<string, unknown>[]) =>
    runTool(
      apply,
      Object.assign(
        {
          _: [p.plan, p.dir],
          "plan-hash": artifact.planHash,
          allow: artifact.requiredPermissions.join(","),
          yes: true,
        },
        ...flags
      ) as Parameters<typeof runTool>[1],
      () => Promise.resolve(""),
      process.cwd(),
      { [ENV]: target }
    )
  const rehearsed = await cli({ rehearse: true })
  expect(rehearsed.exitCode, rehearsed.stdout + rehearsed.stderr).toBe(0)
  expect(rehearsed.stdout).toContain("copy: temporary, made in ")
  // Копія друкує те саме правило інакше, і це не розбіжність з ціллю
  expect(prints).toHaveLength(2)
  expect(prints[1]).not.toBe(prints[0])
  await expectGone(attempt, volume)
  expect(
    await query(target, "select to_regclass('app.items') is null as moved")
  ).toEqual([{ moved: false }])

  const applied = await cli()
  expect(applied.exitCode, applied.stdout + applied.stderr).toBe(0)
  expect(applied.stdout).toContain("apply: committed")
}, 120_000)
