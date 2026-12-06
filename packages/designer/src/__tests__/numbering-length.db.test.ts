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
  catalog,
  metaFiles,
  numerator,
  project as projectFile,
  testDatabaseUrl,
  testProvider,
  uuid,
} from "../../../simetra/test/support"
import { inTarget, query } from "./support/db"

/**
 * Зміна довжини номера на живій таблиці (нумерація §5.1, §5.2): колонка
 * номера міняє тип, а тригери реєстру читають її в умові `WHEN`, тож план має
 * скинути їх перед `ALTER … TYPE` (інакше `plan.type-change-dependent`) і
 * створити після. Це DB-кейс: відмову дає лише Postgres і рушій плану.
 */

const SIMETRA = resolve(__dirname, "../../../simetra")
const ENV = "SIMETRA_DATABASE_URL"
const scope: EngineScope = { schemas: ["app"], provider: testProvider() }
const stack = { url: testDatabaseUrl() }
void stack

const EMPTY = "select 1;"

const ALPHA = uuid(9602)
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

const item = (
  name: string,
  id: string,
  extra: Record<string, unknown> = {}
) => ({
  [`catalogs/${name}/${name}.meta.json`]: catalog(name, { id, ...extra }),
})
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
const useShared = { numerator: { kind: "Numerator", name: "Codes" } }

const nums = (numberLength: number, numberType: "String" | "Number") => ({
  "numerators/Codes/Codes.meta.json": numerator("Codes", {
    id: CODES,
    numberType,
    numberLength,
    numberPeriodicity: "None",
  }),
})

describe("a numberLength change on a live numbered table", () => {
  it.each([
    [
      "String 9 -> 11 (varchar widens)",
      "String",
      9,
      11,
      "000000009",
      "00000000010",
    ],
    [
      "Number 9 -> 10 (integer -> bigint)",
      "Number",
      9,
      10,
      "999999999",
      "1000000000",
    ],
  ] as const)(
    "%s: the plan applies, the registry is rebuilt, the next number is on the new width",
    async (_name, type, from, to, last, expected) => {
      await inTarget(EMPTY, scope, async (url) => {
        const dir = await newProject()
        const entries = (length: number) => ({
          ...item("Alpha", ALPHA, useShared),
          ...nums(length, type),
        })
        await writeMetadata(dir, entries(from))
        await committed(dir, url, await planned(dir, url))
        await insertItem(url, "alpha", last)
        expect(await count(url, ALPHA)).toBe(1)

        await writeMetadata(dir, entries(to))
        const data = await planned(dir, url)
        expect(originsOf(data)).toContain("numbering")
        await committed(dir, url, data)

        expect(await count(url, ALPHA)).toBe(1)
        expect(String(await nextCode(url, "alpha"))).toBe(expected)
        expect(await count(url, ALPHA)).toBe(2)
      })
    }
  )
})
