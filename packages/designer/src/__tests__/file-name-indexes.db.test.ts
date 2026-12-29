import {
  canonicalize,
  canonicalSnapshot,
  compile,
  sha256Hex,
  type CompiledModel,
} from "simetra/compiler"
import { PLATFORM_ROLES, type PhysicalTable } from "simetra/model"
import pg from "pg"
import { describe, expect, it } from "vitest"
import {
  policyDomain,
  profileLayer,
  uuid,
  type Layer,
} from "../../../simetra/test/support"
import { restoreOwnerRole } from "../../../simetra/test/db/connection"
import { applyPlanned, planOn, query, withModelTarget } from "./support/db"

/**
 * База, у якій файли впорядковані й знаходяться за найменуванням: оновлення
 * платформи переводить індекси на ім'я файлу. База потрібна, бо предмет — план
 * двигуна над живими рядками, порядок його кроків і повторний план.
 */

const FILE = "catalogs/Paper/Paper.meta.json"
const PAPER_ID = uuid(9821)

const paper = (extra: Record<string, unknown> = {}): Layer => ({
  [FILE]: {
    id: PAPER_ID,
    kind: "Catalog",
    name: "Paper",
    physicalName: "paper",
    kindLabel: "paper",
    scope: "none",
    ...extra,
  },
})

async function modelOf(...layers: Layer[]): Promise<CompiledModel> {
  const result = await compile(policyDomain(profileLayer(), ...layers))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const isPaper = (t: PhysicalTable) => t.name === "paper"

/** Індекс порядку чи початку над полем: ключ — його колонка або похідна від неї. */
const over = (index: PhysicalTable["indexes"][number], field: string) =>
  index.keys.some(
    (k) =>
      "column" in k && (k.column === field || k.column === `${field}_search`)
  )

/**
 * Модель попередньої версії платформи: порядок і пошук файлів — над
 * найменуванням. Колонку й індекси дає сам компілятор — з того самого
 * довідника без `storage`.
 */
async function previousForm(model: CompiledModel): Promise<CompiledModel> {
  const plain = (await modelOf(paper())).physical.tables.find(isPaper)!
  const tables = model.physical.tables.map((table) =>
    isPaper(table)
      ? {
          ...table,
          columns: [
            ...table.columns.filter((c) => c.origin.searchOf === undefined),
            ...plain.columns.filter((c) => c.origin.searchOf !== undefined),
          ],
          indexes: [
            ...table.indexes.filter((i) => !over(i, "file_name")),
            ...plain.indexes.filter((i) => over(i, "description")),
          ],
        }
      : table
  )
  const old: CompiledModel = {
    ...model,
    physical: { ...model.physical, tables },
  }
  return {
    ...old,
    hash: await sha256Hex(canonicalize(canonicalSnapshot(old))),
  }
}

/** Колонки ключів індексів таблиці, що стоять над назвою рядка. */
const nameIndexes = async (url: string) =>
  (
    await query<{ keys: string }>(
      url,
      `select string_agg(a.attname, ',' order by k.n) as keys
       from pg_index i
       cross join lateral unnest(i.indkey::int2[]) with ordinality as k(attnum, n)
       join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
       where i.indrelid = 'public.paper'::regclass
       group by i.indexrelid
       having bool_or(a.attname like 'description%' or a.attname like 'file_name%')
       order by 1`
    )
  ).map((r) => r.keys)

const NAMES = ["Договір.pdf", "a.png", "z".repeat(900)]

/** Рядки файлів, як їх вставляє платформа: запис вкладення в тій самій транзакції. */
async function addFiles(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    for (const [n, name] of NAMES.entries()) {
      const id = uuid(9830 + n)
      await client.query("BEGIN")
      await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.files}`)
      await client.query(
        "SELECT simetra.file_attach($1, $2, 5, 'text/plain')",
        [PAPER_ID, id]
      )
      await restoreOwnerRole(client)
      await client.query(
        "INSERT INTO public.paper (id, description, file_name) VALUES ($1, 'named', $2)",
        [id, name]
      )
      await client.query("COMMIT")
    }
  } finally {
    await client.end()
  }
}

const files = (url: string) =>
  query<{ file_name: string; description: string }>(
    url,
    "select file_name, description from public.paper order by id"
  )

describe("a base whose files are ordered by the description", () => {
  it("moves to the file name without a permission and keeps the names", async () => {
    const wanted = await modelOf(
      paper({ storage: { maxBytes: 100, mediaTypes: ["text/plain"] } })
    )
    await withModelTarget(await previousForm(wanted), async (url) => {
      // Опора: база справді в попередній формі
      expect(await nameIndexes(url)).toEqual([
        "description,id",
        "description_search",
      ])
      await addFiles(url)
      const before = await files(url)
      expect(before.map((r) => r.file_name)).toEqual(NAMES)

      const outcome = await planOn(url, wanted)
      if (outcome.status !== "planned")
        throw new Error(`${outcome.status}: ${JSON.stringify(outcome)}`)
      expect(outcome.artifact.requiredPermissions).toEqual([])
      const applied = await applyPlanned(url, wanted, outcome.artifact)
      expect(applied.status, JSON.stringify(applied.diagnostics)).toBe(
        "committed"
      )

      expect(await nameIndexes(url)).toEqual([
        "file_name,id",
        "file_name_search",
      ])
      expect(await files(url)).toEqual(before)
      expect(await planOn(url, wanted)).toMatchObject({ status: "unchanged" })
    })
  })
})
