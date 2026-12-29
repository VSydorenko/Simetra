import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { afterAll, beforeAll, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { PLATFORM_ROLES } from "simetra/model"
import { folderReference } from "simetra/schema"
import {
  attribute,
  languagesLayer,
  LANGUAGES_TABLE,
  policyDomain,
  profileLayer,
  testRoleName,
  testSuperuserUrl,
  uuid,
  type Layer,
} from "../../../../simetra/test/support"
import { dropRoles, query } from "../../__tests__/support/db"
import { databaseResource } from "../../io/database"
import type { PlanData } from "../../tools/apply-tools"
import { toolByName } from "../../tools/catalog"
import type { DiffData } from "../../tools/database-tools"
import { invoke } from "../../tools/invoke"
import {
  ANON,
  dbs,
  engine,
  establish,
  inModelTarget,
  plan,
  settle,
  USER,
} from "./build-plan.support"

/**
 * Відкладена колонка на справжній базі (спека промоції §5): хто її читає, чи
 * переживає вона звичайний план і чи однаково її бачать план, репетиція, `diff`
 * і `introspect`. Рівень DB, бо гранти знімає й дає двигун, а читання судить
 * Postgres. Стан, який лишив би перехід групи, готує `settle`: колонка є на
 * цілі й у каталозі marker, а в знімку моделі її немає.
 */

const EXTERNAL = testRoleName("deferred_reader")
beforeAll(() => query(testSuperuserUrl(), `create role ${EXTERNAL} nologin`))
afterAll(() => dropRoles(EXTERNAL))

const TABLE = "public.notice"
const GUEST_TABLE = `public.${LANGUAGES_TABLE}`
const ROW = "00000000-0000-4000-8000-000000009801"

/** Довідник, який читають гість і користувач, поруч із «Мовами» з гостем. */
const folder = (extra: unknown[] = []): Map<string, string> => {
  const notice: Layer = {
    "catalogs/Notice/Notice.meta.json": {
      id: uuid(9700),
      kind: "Catalog",
      name: "Notice",
      physicalName: "notice",
      kindLabel: "notice",
      scope: "none",
      publicRead: "anon",
      attributes: [
        attribute("title", { id: uuid(9701), type: "String", length: 100 }),
        ...extra,
      ],
    },
  }
  return policyDomain(profileLayer(), languagesLayer(), notice)
}

async function modelOf(files: Map<string, string>): Promise<CompiledModel> {
  const result = await compile(files)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const ENV = "SIMETRA_DATABASE_URL"

const call = (name: string, dir: string, url: string, input: unknown = {}) =>
  invoke(toolByName(name)!, input, {
    dir,
    readOnly: false,
    allowDatabaseWrite: true,
    dryRun: false,
    confirmed: true,
    channel: "cli",
    database: databaseResource({ [ENV]: url }, { url: ENV }),
  })

async function write(dir: string, files: Map<string, string>): Promise<void> {
  await rm(dir, { recursive: true, force: true })
  for (const [path, text] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), text)
  }
}

async function inProject(fn: (dir: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "simetra-deferred-"))
  try {
    await mkdir(join(root, "node_modules"))
    await symlink(
      resolve(__dirname, "../../../../simetra"),
      join(root, "node_modules", "simetra"),
      "dir"
    )
    await fn(join(root, "metadata"))
  } finally {
    await rm(root, { recursive: true })
  }
}

async function planned(dir: string, url: string): Promise<PlanData> {
  const r = await call("plan", dir, url)
  expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true)
  expect(r.data).not.toHaveProperty("unchanged")
  return r.data as PlanData
}

async function applied(dir: string, url: string, p: PlanData) {
  const input = {
    plan: p.file,
    planHash: p.planHash,
    allow: p.requiredPermissions,
  }
  const rehearsed = await call("apply", dir, url, { ...input, rehearse: true })
  expect(rehearsed.data, JSON.stringify(rehearsed.diagnostics)).toMatchObject({
    status: "rolledBack",
  })
  const done = await call("apply", dir, url, input)
  expect(done.data, JSON.stringify(done.diagnostics)).toMatchObject({
    status: "committed",
  })
}

const reads = async (
  url: string,
  role: string,
  table: string,
  column: string
) =>
  (
    await query<{ table: boolean; column: boolean }>(
      url,
      `select has_table_privilege($1, $2, 'SELECT') as "table",
              has_column_privilege($1, $2, $3, 'SELECT') as "column"`,
      [role, table, column]
    )
  )[0]

const OPEN = { table: true, column: true }
const COLUMN = { table: false, column: true }
const CLOSED = { table: false, column: false }

const DEFERRED = [
  {
    schema: "public",
    table: LANGUAGES_TABLE,
    column: "simetra_old_label",
    type: "text",
  },
  {
    schema: "public",
    table: "notice",
    column: "simetra_old_code",
    type: "text",
  },
  {
    schema: "public",
    table: "notice",
    column: "simetra_old_state",
    type: "public.notice_state",
  },
]

const oldValues = (url: string) =>
  query(
    url,
    `select simetra_old_code, simetra_old_state::text from ${TABLE} where id = $1`,
    [ROW]
  )

it("a deferred column survives an ordinary plan, stays closed to every reader and is one state for plan, rehearsal, diff and introspect", async () => {
  const files = folder()
  const model = await modelOf(files)
  await inModelTarget(model, async (url) => {
    await establish(url, model)
    // Ціль без перенесених таблиць відкладених не має, тож гранти ті самі
    expect(await plan(url, model)).toMatchObject({
      status: "unchanged",
      deferred: [],
    })

    await query(
      url,
      `create type public.notice_state as enum ('new', 'done');
       alter table ${TABLE} add column simetra_old_code text,
         add column simetra_old_state public.notice_state;
       comment on column ${TABLE}.simetra_old_code is 'Legacy code';
       alter table ${GUEST_TABLE} add column simetra_old_label text;
       insert into ${TABLE} (id, simetra_old_code, simetra_old_state) values ('${ROW}', 'A-1', 'done');
       grant select (simetra_old_code) on ${TABLE} to ${EXTERNAL};`
    )
    await settle(url)
    for (const role of [USER, ANON])
      expect(await reads(url, role, TABLE, "simetra_old_code")).toEqual(OPEN)
    expect(await reads(url, EXTERNAL, TABLE, "simetra_old_code")).toEqual(
      COLUMN
    )
    expect(await reads(url, USER, GUEST_TABLE, "simetra_old_label")).toEqual(
      OPEN
    )

    await inProject(async (dir) => {
      await write(dir, files)
      const first = await planned(dir, url)
      expect(first.drift).toBeNull()
      expect(first.deferredColumns).toEqual(DEFERRED)
      expect(first.steps.filter((x) => /DROP COLUMN/i.test(x.sql))).toEqual([])
      // Звуження прав і зняття гранту зовнішньої ролі дозволу не просять
      expect(first.requiredPermissions).toEqual([])
      await applied(dir, url, first)

      for (const role of [USER, ANON]) {
        expect(await reads(url, role, TABLE, "simetra_old_code")).toEqual(
          CLOSED
        )
        expect(await reads(url, role, TABLE, "simetra_old_state")).toEqual(
          CLOSED
        )
        expect(await reads(url, role, TABLE, "title")).toEqual(COLUMN)
      }
      expect(await reads(url, EXTERNAL, TABLE, "simetra_old_code")).toEqual(
        CLOSED
      )
      // «Мови»: користувач читає перелік, гість — лише свої колонки
      expect(await reads(url, USER, GUEST_TABLE, "is_primary")).toEqual(COLUMN)
      expect(await reads(url, ANON, GUEST_TABLE, "code")).toEqual(COLUMN)
      expect(await reads(url, ANON, GUEST_TABLE, "is_primary")).toEqual(CLOSED)
      for (const role of [USER, ANON])
        expect(
          await reads(url, role, GUEST_TABLE, "simetra_old_label")
        ).toEqual(CLOSED)
      // Ядра команд беруть рядок цілим
      expect(
        await reads(url, PLATFORM_ROLES.command, TABLE, "simetra_old_code")
      ).toEqual(OPEN)

      // Чотири читачі бажаного стану бачать одне
      const settled = async () => {
        const again = await call("plan", dir, url)
        expect(again.data, JSON.stringify(again.diagnostics)).toMatchObject({
          unchanged: true,
          deferredColumns: DEFERRED,
        })
        expect((await call("diff", dir, url)).data).toMatchObject({
          plan: [],
          differences: [],
          empty: true,
        })
      }
      await settled()
      const reference = await folderReference(
        engine,
        dbs.reader,
        { target: { url } },
        files
      )
      expect(
        reference.catalog?.tables
          .find((t) => t.name === "notice")
          ?.columns.map((c) => c.name)
          .filter((c) => c.startsWith("simetra_old"))
      ).toEqual(["simetra_old_code", "simetra_old_state"])

      // Звичайна зміна моделі відкладеного не чіпає
      await write(
        dir,
        folder([
          attribute("body", { id: uuid(9702), type: "String", length: 100 }),
        ])
      )
      const second = await planned(dir, url)
      expect(second.steps.filter((s) => s.sql.includes("simetra_old"))).toEqual(
        []
      )
      await applied(dir, url, second)
      expect(await oldValues(url)).toEqual([
        { simetra_old_code: "A-1", simetra_old_state: "done" },
      ])
      for (const role of [USER, ANON]) {
        expect(await reads(url, role, TABLE, "body")).toEqual(COLUMN)
        expect(await reads(url, role, TABLE, "simetra_old_code")).toEqual(
          CLOSED
        )
      }
      await settled()

      const adopted = await call("introspect", dir, url)
      expect(adopted.diagnostics.filter((d) => d.severity === "error")).toEqual(
        []
      )
      for (const entry of await readdir(dir, {
        recursive: true,
        withFileTypes: true,
      }))
        if (entry.isFile())
          expect(
            await readFile(join(entry.parentPath, entry.name), "utf8")
          ).not.toMatch(/simetra_old|notice_state/)

      // Зміна форми повз платформу — дрейф, а не нова форма відкладеного
      await query(
        url,
        `alter table ${TABLE} alter column simetra_old_code type varchar(40)`
      )
      const drifted = await planned(dir, url)
      expect(drifted.drift?.paths).toContain(
        "tables.public.notice.columns.simetra_old_code"
      )
      expect(
        ((await call("diff", dir, url)).data as DiffData).differences.map(
          (d) => d.path
        )
      ).toContain("tables.public.notice.columns.simetra_old_code")
    })
  })
}, 600_000)
