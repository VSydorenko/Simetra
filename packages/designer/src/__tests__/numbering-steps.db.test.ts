import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { EngineScope } from "simetra/schema"
import { afterEach, describe, expect, it } from "vitest"
import { databaseResource } from "../io/database"
import type { ApplyData, PlanData } from "../tools/apply-tools"
import { toolByName } from "../tools/catalog"
import { invoke } from "../tools/invoke"
import type { InvokeOptions, ToolResult } from "../tools/types"
import {
  acceptDebt,
  attribute,
  catalog,
  document,
  metaFiles,
  numerator,
  project as projectFile,
  testDatabaseUrl,
  testProvider,
  uuid,
} from "../../../simetra/test/support"
import { inTarget, query } from "./support/db"

/**
 * Кроки нумерації плану застосування на справжній цілі
 * (`docs/architecture/numbering.md` «План застосування»): наповнення реєстру
 * номерів наявними рядками, засів лічильника, прибирання реєстру зниклого
 * об'єкта й відкіт плану, що об'єднує дублі. Ціль — окрема база від
 * `withDesiredShadow`; кожен кейс має власну.
 */

const SIMETRA = resolve(__dirname, "../../../simetra")
const ENV = "SIMETRA_DATABASE_URL"
const scope: EngineScope = { schemas: ["app"], provider: testProvider() }
const stack = { url: testDatabaseUrl() }
void stack

const EMPTY = "select 1;"

const ORDERS = uuid(9601)
const ALPHA = uuid(9602)
const BETA = uuid(9603)
const CODES = uuid(9604)

const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((d) => d()))
})

async function writeMetadata(
  dir: string,
  entries: Record<string, unknown>
): Promise<void> {
  const files = await acceptDebt(
    metaFiles({
      "project.meta.json": projectFile({
        defaultSchema: "app",
        database: { provider: testProvider() },
      }),
      ...entries,
    })
  )
  await rm(dir, { recursive: true, force: true })
  for (const [path, content] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
}

async function newProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "simetra-numbering-steps-"))
  await mkdir(join(root, "node_modules"))
  await symlink(SIMETRA, join(root, "node_modules", "simetra"), "dir")
  disposers.push(() => rm(root, { recursive: true }))
  return join(root, "metadata")
}

const options = (dir: string, url: string): InvokeOptions => ({
  dir,
  readOnly: false,
  allowDatabaseWrite: true,
  dryRun: false,
  confirmed: true,
  channel: "cli",
  database: databaseResource({ [ENV]: url }, { url: ENV }),
})

const call = (
  name: "plan" | "apply",
  input: unknown,
  o: InvokeOptions
): Promise<ToolResult> => invoke(toolByName(name)!, input, o)

const errors = (r: ToolResult) =>
  r.diagnostics.filter((d) => d.severity === "error").map((d) => d.code)

async function planned(dir: string, url: string): Promise<PlanData> {
  const r = await call("plan", {}, options(dir, url))
  expect(r.refusal).toBeUndefined()
  expect(errors(r), JSON.stringify(r.diagnostics)).toEqual([])
  return r.data as PlanData
}

const apply = (dir: string, url: string, data: PlanData) =>
  call(
    "apply",
    {
      plan: data.file,
      planHash: data.planHash,
      allow: data.requiredPermissions,
    },
    options(dir, url)
  )

async function committed(
  dir: string,
  url: string,
  data: PlanData
): Promise<void> {
  const r = await apply(dir, url, data)
  expect(r.diagnostics, JSON.stringify(r.diagnostics)).toEqual([])
  expect((r.data as ApplyData).status).toBe("committed")
}

const originsOf = (data: PlanData) => data.steps.map((s) => s.origin)

const orders = (numbering: Record<string, unknown> = {}) => ({
  "documents/Orders/Orders.meta.json": document("Orders", {
    id: ORDERS,
    numbering,
  }),
})
const item = (
  name: string,
  id: string,
  extra: Record<string, unknown> = {}
) => ({
  [`catalogs/${name}/${name}.meta.json`]: catalog(name, { id, ...extra }),
})
const shared = {
  "numerators/Codes/Codes.meta.json": numerator("Codes", {
    id: CODES,
    numberType: "String",
    numberLength: 9,
    numberPeriodicity: "None",
  }),
}
const useShared = { numerator: { kind: "Numerator", name: "Codes" } }

const count = async (url: string, object: string) =>
  Number(
    (
      await query<{ n: string }>(
        url,
        "select count(*)::text as n from simetra.numbers where object = $1",
        [object]
      )
    )[0]!.n
  )
const counterOf = async (url: string, numerator: string) =>
  (
    await query<{ prefix: string; last: string }>(
      url,
      "select prefix, last_value::text as last from simetra.number_counters where numerator = $1 order by prefix",
      [numerator]
    )
  ).map((r) => [r.prefix, r.last])
const markerHash = async (url: string) =>
  (
    await query<{ snapshot_hash: string }>(
      url,
      "select snapshot_hash from simetra.marker"
    )
  )[0]?.snapshot_hash
const insertOrder = (url: string, number: string | null, date: string) =>
  query(
    url,
    "insert into app.orders (id, date, number) values (gen_random_uuid(), $1, $2)",
    [date, number]
  )
const insertItem = (url: string, table: string, code: string | null) =>
  query(
    url,
    `insert into app.${table} (id, code, description) values (gen_random_uuid(), $1, 'row')`,
    [code]
  )
const nextCode = async (url: string, table: string) =>
  (
    await query<{ code: string }>(
      url,
      `insert into app.${table} (id, description) values (gen_random_uuid(), 'row') returning code`
    )
  )[0]!.code
const refusalOf = async (run: Promise<unknown>) =>
  run.then(
    () => "ok" as const,
    (e: { code?: string; constraint?: string }) => ({
      code: e.code,
      constraint: e.constraint,
    })
  )

describe("numbering steps of the apply plan", () => {
  // Стан попереднього блоку: `UNIQUE (number_period, number)` на шапці й
  // збережена колонка періоду, рядки з ручними номерами поза реєстром. Контракт
  // нумерації не змінився, тож перебудова за самою зміною контракту реєстру не
  // наповнила б: її вмикає зняття `UNIQUE` і `number_period` цим планом.
  it("a base in the state of the header UNIQUE with manual numbers: the plan fills the registry and seeds the counter, a duplicate is refused, the autonumber goes after the maximum", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const dir = await newProject()
      await writeMetadata(dir, orders())
      await committed(dir, url, await planned(dir, url))

      await query(
        url,
        `alter table app.orders add column number_period date generated always as ((date_trunc('year', (date at time zone 'UTC')))::date) stored not null;
         alter table app.orders add constraint orders_number_period_number_key unique (number_period, number);`
      )
      await insertOrder(url, "00000000005", "2026-03-01T10:00:00Z")
      await insertOrder(url, "00000000009", "2026-04-01T10:00:00Z")
      await query(
        url,
        `delete from simetra.numbers; delete from simetra.number_counters`
      )
      expect(await count(url, ORDERS)).toBe(0)

      const data = await planned(dir, url)
      expect(originsOf(data)).toContain("numbering")
      await committed(dir, url, data)

      // Знято `UNIQUE` номера шапки й колонку періоду; лишився лише
      // `UNIQUE (id, posted)` — ціль FK реєстратора
      // (`docs/architecture/posting.md` «Інваріант реєстратора»). Реєстр і
      // лічильник наповнено
      expect(
        await query(
          url,
          "select conname from pg_constraint where conrelid = 'app.orders'::regclass and contype = 'u'"
        )
      ).toEqual([{ conname: "orders_id_posted_key" }])
      expect(
        await query(
          url,
          "select 1 from information_schema.columns where table_schema = 'app' and table_name = 'orders' and column_name = 'number_period'"
        )
      ).toEqual([])
      expect(await count(url, ORDERS)).toBe(2)
      expect(await counterOf(url, ORDERS)).toEqual([["", "9"]])
      // Дубль того самого періоду відхиляє реєстр, автонумерація йде після максимуму
      expect(
        await refusalOf(insertOrder(url, "00000000005", "2026-05-01T10:00:00Z"))
      ).toEqual({ code: "23505", constraint: "orders_number_unique" })
      expect(
        (
          await query<{ number: string }>(
            url,
            "insert into app.orders (id, date) values (gen_random_uuid(), '2026-06-01T10:00:00Z') returning number"
          )
        )[0]!.number
      ).toBe("00000000010")
    })
  })

  // Кейс 11: дубль, який об'єднує зміна нумератора чи періодичності, валить
  // крок наповнення самим індексом реєстру, і застосування відкочується цілком
  it("case 11: a plan that merges duplicates into a numerator fails on the registry index and rolls back whole", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const dir = await newProject()
      await writeMetadata(dir, {
        ...orders({ unique: false }),
        ...item("Alpha", ALPHA),
        ...item("Beta", BETA),
      })
      await committed(dir, url, await planned(dir, url))
      // Власні нумератори: той самий код у двох таблицях — не дубль
      await insertItem(url, "alpha", "000000007")
      await insertItem(url, "beta", "000000007")
      // Без `unique` номер у двох періодах і двічі в одному — не дубль
      await insertOrder(url, "00000000001", "2025-03-01T10:00:00Z")
      await insertOrder(url, "00000000001", "2026-03-01T10:00:00Z")
      const marker = await markerHash(url)
      const rows = await count(url, ALPHA)
      expect(rows).toBe(1)

      for (const [name, entries] of [
        [
          "a shared numerator",
          {
            ...orders({ unique: false }),
            ...item("Alpha", ALPHA, useShared),
            ...item("Beta", BETA, useShared),
            ...shared,
          },
        ],
        [
          "unique on and the period off",
          {
            ...orders({ unique: true, numberPeriodicity: "None" }),
            ...item("Alpha", ALPHA),
            ...item("Beta", BETA),
          },
        ],
      ] as const) {
        await writeMetadata(dir, entries)
        const data = await planned(dir, url)
        expect(originsOf(data), name).toContain("numbering")
        const r = await apply(dir, url, data)
        expect(r.ok, JSON.stringify(r.diagnostics)).toBe(false)
        expect(JSON.stringify(r.diagnostics), name).toContain("23505")
        // Застосування відкотилося: marker, реєстр і схема ті самі
        expect(await markerHash(url), name).toBe(marker)
        expect(await count(url, ALPHA), name).toBe(1)
        expect(await count(url, BETA), name).toBe(1)
        expect(await count(url, ORDERS), name).toBe(2)
        expect(
          await query(
            url,
            "select 1 from pg_class where relname = 'codes' and relnamespace = 'app'::regnamespace"
          ),
          name
        ).toEqual([])
      }
    })
  })

  // Кейс 20: призначення об'єкта з рядками спільному нумератору засіває
  // лічильник найбільшим наявним числом
  it("case 20: assigning objects with rows to a shared numerator seeds the counter: the next automatic number follows the maximum", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const dir = await newProject()
      await writeMetadata(dir, {
        ...item("Alpha", ALPHA),
        ...item("Beta", BETA),
      })
      await committed(dir, url, await planned(dir, url))
      await insertItem(url, "alpha", null)
      await insertItem(url, "alpha", null)
      await insertItem(url, "beta", "000000007")

      await writeMetadata(dir, {
        ...item("Alpha", ALPHA, useShared),
        ...item("Beta", BETA, useShared),
        ...shared,
      })
      await committed(dir, url, await planned(dir, url))
      expect(await count(url, ALPHA)).toBe(2)
      expect(await count(url, BETA)).toBe(1)
      expect(await counterOf(url, CODES)).toEqual([["", "7"]])
      // Номери всіх членів — один ряд: наступний після найбільшого наявного
      expect(await nextCode(url, "alpha")).toBe("000000008")
      expect(await nextCode(url, "beta")).toBe("000000009")
    })
  })

  // Прибирання реєстру зниклого об'єкта; лічильник переживає зникнення
  // останнього об'єкта з нумерацією, тож повернення нумерації не повторює номерів
  it("removing the last numbered object clears its registry rows, and bringing it back does not repeat the numbers", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const dir = await newProject()
      await writeMetadata(dir, item("Alpha", ALPHA))
      await committed(dir, url, await planned(dir, url))
      expect(await nextCode(url, "alpha")).toBe("000000001")
      expect(await nextCode(url, "alpha")).toBe("000000002")
      expect(await count(url, ALPHA)).toBe(2)

      await writeMetadata(dir, {})
      const gone = await planned(dir, url)
      expect(originsOf(gone)).toContain("numbering")
      await committed(dir, url, gone)
      // Рядки реєстру зниклої таблиці не тримають номерів; службові таблиці лишились
      expect(await count(url, ALPHA)).toBe(0)
      expect(await counterOf(url, ALPHA)).toEqual([["", "2"]])

      await writeMetadata(dir, item("Alpha", ALPHA))
      await committed(dir, url, await planned(dir, url))
      expect(await nextCode(url, "alpha")).toBe("000000003")
    })
  })

  // Крок заповнення двигуна (платформна спека §6.6) іде з увімкненими
  // тригерами платформи й узяв би номери з не засіяного лічильника: відмова
  // охоплює й незмінну таблицю, чий спільний нумератор отримує нового члена
  it("the plan refuses the fill of a NULL column on the unchanged table of a shared numerator that gets a new member", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const dir = await newProject()
      const note = (extra: Record<string, unknown> = {}) => ({
        attributes: [
          attribute("note", {
            id: uuid(9610),
            type: "String",
            length: 20,
            ...extra,
          }),
        ],
      })
      await writeMetadata(dir, {
        ...item("Alpha", ALPHA, { ...useShared, ...note() }),
        ...item("Beta", BETA),
        ...shared,
      })
      await committed(dir, url, await planned(dir, url))
      await insertItem(url, "alpha", null)

      await writeMetadata(dir, {
        ...item("Alpha", ALPHA, {
          ...useShared,
          ...note({ required: true, defaultValue: "n/a" }),
        }),
        ...item("Beta", BETA, useShared),
        ...shared,
      })
      const r = await call("plan", {}, options(dir, url))
      expect(r.ok).toBe(false)
      expect(errors(r)).toEqual(["plan.numbering-backfill"])
      expect(
        r.diagnostics.find((d) => d.code === "plan.numbering-backfill")?.params
      ).toMatchObject({ table: "app.alpha", column: "note" })
      expect(r.written).toBe(false)

      // Окремо: спершу нумерація, потім `NOT NULL` — план є
      await writeMetadata(dir, {
        ...item("Alpha", ALPHA, { ...useShared, ...note() }),
        ...item("Beta", BETA, useShared),
        ...shared,
      })
      await committed(dir, url, await planned(dir, url))
      await writeMetadata(dir, {
        ...item("Alpha", ALPHA, {
          ...useShared,
          ...note({ required: true, defaultValue: "n/a" }),
        }),
        ...item("Beta", BETA, useShared),
        ...shared,
      })
      await committed(dir, url, await planned(dir, url))
    })
  })

  it("an unchanged contract and an unchanged base give a plan without numbering steps", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const dir = await newProject()
      await writeMetadata(dir, { ...orders(), ...item("Alpha", ALPHA) })
      const first = await planned(dir, url)
      expect(originsOf(first)).toContain("numbering")
      await committed(dir, url, first)
      // Той самий стан: плану немає зовсім
      const again = await call("plan", {}, options(dir, url))
      expect(again.data).toMatchObject({ unchanged: true })
      // Інша зміна моделі нумерації не зачіпає
      await writeMetadata(dir, {
        ...orders(),
        ...item("Alpha", ALPHA, { descriptionLength: 50 }),
      })
      const other = await planned(dir, url)
      expect(originsOf(other)).not.toContain("numbering")
    })
  })
})
