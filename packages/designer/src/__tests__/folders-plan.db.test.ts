import { describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import {
  folderStructureChecks,
  parsePlan,
  readBackfillCounts,
  serializePlan,
  type FolderCheck,
} from "simetra/schema"
import { createApplyDatabase } from "../schema-engine"
import { uuid } from "../../../simetra/test/support"
import { applyOn, applyPlanned, inTarget, planOn, query } from "./support/db"
import {
  addRow,
  beforeFolders,
  itemModel,
  own,
  type Hierarchy,
} from "./folders-plan.support"

/**
 * Правило «група має лише стандартні реквізити» на наявній базі: план або
 * проходить, або відмовляє з кроками, а рядків не змінює. База потрібна, бо
 * предмет — порядок дій двигуна, живі рядки й сам `ADD CONSTRAINT`.
 */

const [F1, F2, I1, I2] = [uuid(1), uuid(2), uuid(3), uuid(4)] as const
const EMPTY = "select 1;"
const SCOPE = { schemas: ["app"] }

const note = (extra: Record<string, unknown> = {}) =>
  own(1, "note", { type: "String", length: 20, ...extra })
const rate = (extra: Record<string, unknown> = {}) => own(2, "rate", extra)

const target = <T>(fn: (url: string) => Promise<T>) =>
  inTarget(EMPTY, SCOPE, fn)

async function deploy(url: string, model: CompiledModel): Promise<void> {
  const outcome = await applyOn(url, model)
  expect(outcome.status, JSON.stringify(outcome.diagnostics)).toBe("committed")
}

const errorsOf = (outcome: Awaited<ReturnType<typeof planOn>>) =>
  outcome.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => ({ code: d.code, ...d.params }))

const rows = (url: string, columns = "note") =>
  query(url, `select id, is_folder, ${columns} from app.item order by id`)

const constraints = async (url: string) =>
  (
    await query<{ name: string }>(
      url,
      `select conname as name from pg_constraint
       where conrelid = 'app.item'::regclass and contype = 'c' order by 1`
    )
  ).map((r) => r.name)

const nullable = async (url: string, column: string) =>
  (
    await query<{ attnotnull: boolean }>(
      url,
      `select attnotnull from pg_attribute
       where attrelid = 'app.item'::regclass and attname = $1`,
      [column]
    )
  )[0]!.attnotnull === false

describe("a base of the previous platform version", () => {
  it("required: the plan refuses with the steps, the steps work to the end", async () => {
    const wanted = await itemModel([note({ required: true })])
    const relaxed = await beforeFolders(await itemModel([note()]))
    await target(async (url) => {
      await deploy(url, await beforeFolders(wanted))
      expect(await nullable(url, "note")).toBe(false)
      expect(await constraints(url)).toEqual(["item_note_nonempty"])
      await addRow(url, F1, true, { note: "'-'" })
      await addRow(url, I1, false, { note: "'one'" }, F1)
      const before = await rows(url)

      const clear = `UPDATE app.item SET note = NULL WHERE is_folder`
      expect(errorsOf(await planOn(url, wanted))).toEqual([
        {
          code: "plan.folder-values",
          table: "app.item",
          column: "note",
          rows: 1,
          keys: F1,
          folder: "is_folder",
          detail: "notNull",
          clear,
        },
      ])
      expect(await rows(url)).toEqual(before)

      // Кроки відмови по черзі. Зняти `required` на попередній версії
      const relax = await planOn(url, relaxed)
      expect(relax).toMatchObject({ status: "planned" })
      await deploy(url, relaxed)
      // Очистити групи SQL з відмови
      await query(url, clear)
      // Повернути `required` і оновити платформу
      await deploy(url, wanted)

      expect(await rows(url)).toEqual([
        { id: F1, is_folder: true, note: null },
        { id: I1, is_folder: false, note: "one" },
      ])
      expect(await constraints(url)).toEqual([
        "item_note_folder",
        "item_note_required",
      ])
      await addRow(url, F2, true)
      await expect(addRow(url, I2, false)).rejects.toMatchObject({
        code: "23514",
        constraint: "item_note_required",
      })
      expect(await planOn(url, wanted)).toMatchObject({ status: "unchanged" })
    })
  })

  it("optional: the plan refuses, clearing the folders is enough", async () => {
    const wanted = await itemModel([note()])
    await target(async (url) => {
      await deploy(url, await beforeFolders(wanted))
      await addRow(url, F1, true, { note: "'x'" })
      await addRow(url, F2, true)
      await addRow(url, I1, false)
      const [refusal, ...rest] = errorsOf(await planOn(url, wanted))
      expect(rest).toEqual([])
      expect(refusal).toMatchObject({
        code: "plan.folder-values",
        rows: 1,
        keys: F1,
        detail: "nullable",
      })
      await query(url, String((refusal as { clear?: unknown }).clear))
      await deploy(url, wanted)
      expect(await constraints(url)).toEqual(["item_note_folder"])
    })
  })

  it("DROP NOT NULL asks for the relaxation permission without folders too", async () => {
    const wanted = await itemModel([rate({ required: true })])
    await target(async (url) => {
      await deploy(url, await beforeFolders(wanted))
      await addRow(url, I1, false, { rate: "1" })
      const outcome = await planOn(url, wanted)
      if (outcome.status !== "planned") throw new Error(outcome.status)
      const { steps, requiredPermissions } = outcome.artifact
      expect(
        steps
          .filter((s) => requiredPermissions.includes(s.id))
          .map((s) => [s.class, /DROP NOT NULL/.test(s.sql)])
      ).toEqual([["relaxation", true]])
      await deploy(url, wanted)
      expect(await rows(url, "rate")).toEqual([
        { id: I1, is_folder: false, rate: 1 },
      ])
    })
  })

  it("ItemsOnly becomes folders: item parents and lines of folders are counted", async () => {
    const attributes = [note({ required: true })]
    const wanted = await itemModel(attributes)
    const count = async (url: string, hierarchy: Hierarchy) => {
      const live = await itemModel(attributes, hierarchy)
      const checks = folderStructureChecks(wanted.folders[0]!, live.physical)
      const read = await createApplyDatabase({ readOnly: true }).transaction(
        { url },
        "rollback",
        (tx) => readBackfillCounts(tx, checks)
      )
      if ("refusal" in read) throw new Error(read.refusal.message)
      const values = [...read.counts.rows.values()]
      const keys = [...read.counts.keys.values()]
      return checks.map((c: FolderCheck, i) => [c.count, values[i], keys[i]])
    }
    await target(async (url) => {
      await deploy(url, await itemModel(attributes, "ItemsOnly"))
      await query(
        url,
        `insert into app.item (id, parent_id, note)
         values ('${I1}', null, 'a'), ('${I2}', '${I1}', 'b')`
      )
      expect(await count(url, "ItemsOnly")).toEqual([["itemParent", 1, [I2]]])

      // Вихід: прибрати батьків, оновити, створити групу, перенести
      await query(url, "UPDATE app.item SET parent_id = NULL")
      await deploy(url, wanted)
      await addRow(url, F1, true)
      await query(
        url,
        `update app.item set parent_id = '${F1}' where id = '${I2}'`
      )
      expect(await count(url, "FoldersAndItems")).toEqual([
        ["itemParent", 0, []],
        ["folderLines", 0, []],
      ])

      await query(
        url,
        `update app.item set parent_id = '${I2}' where id = '${I1}';
         insert into app.item_lines (id, parent_id, line_number, qty) values
           ('${uuid(11)}', '${F1}', 1, 1), ('${uuid(12)}', '${F1}', 2, 1),
           ('${uuid(13)}', '${I1}', 1, 1);`
      )
      expect(await count(url, "FoldersAndItems")).toEqual([
        ["itemParent", 1, [I1]],
        ["folderLines", 2, [F1]],
      ])
    })
  })
})

describe("a base with folders", () => {
  it("a new attribute with a default reaches the items only", async () => {
    const wanted = await itemModel([
      note(),
      rate({ defaultValue: 5 }),
      own(3, "size", { required: true, defaultValue: 7 }),
    ])
    await target(async (url) => {
      await deploy(url, await itemModel([note()]))
      await addRow(url, F1, true)
      await addRow(url, I1, false, { note: "'one'" })
      const outcome = await planOn(url, wanted)
      if (outcome.status !== "planned")
        throw new Error(JSON.stringify(errorsOf(outcome)))
      expect(
        outcome.artifact.steps
          .filter((s) => s.origin === "backfill")
          .map((s) => [s.sql, s.backfill!.rowsAtPlan])
      ).toEqual([
        ["UPDATE app.item SET rate = NULL WHERE is_folder", 1],
        ["UPDATE app.item SET size = NULL WHERE is_folder", 1],
      ])
      expect(outcome.artifact.requiredPermissions).toEqual([])
      // Файл плану несе обидві форми кроку й сторожі
      const parsed = await parsePlan(serializePlan(outcome.artifact))
      expect(parsed).toMatchObject({
        ok: true,
        artifact: { steps: outcome.artifact.steps },
      })
      await deploy(url, wanted)
      expect(await rows(url, "note, rate, size")).toEqual([
        { id: F1, is_folder: true, note: null, rate: null, size: null },
        { id: I1, is_folder: false, note: "one", rate: 5, size: 7 },
      ])
    })
  })

  it("a new required attribute without a default is refused by the items, and its steps work", async () => {
    const wanted = await itemModel([note(), rate({ required: true })])
    await target(async (url) => {
      await deploy(url, await itemModel([note()]))
      await addRow(url, F1, true)
      // Лише групи: порушників немає
      expect(await planOn(url, wanted)).toMatchObject({ status: "planned" })
      await addRow(url, I1, false)
      await addRow(url, I2, false)
      expect(errorsOf(await planOn(url, wanted))).toEqual([
        {
          code: "plan.folder-item-empty",
          table: "app.item",
          column: "rate",
          rows: 2,
          keys: `${I1}, ${I2}`,
          folder: "is_folder",
          detail: "added",
        },
      ])
      await deploy(url, await itemModel([note(), rate()]))
      await query(url, "update app.item set rate = 1 where not is_folder")
      await deploy(url, wanted)
      expect(await rows(url, "rate")).toEqual([
        { id: F1, is_folder: true, rate: null },
        { id: I1, is_folder: false, rate: 1 },
        { id: I2, is_folder: false, rate: 1 },
      ])
    })
  })

  it("an attribute becomes required: the default fills the empty items only, a blank text is refused", async () => {
    const required = await itemModel([
      note({ required: true, defaultValue: "none" }),
    ])
    await target(async (url) => {
      await deploy(url, await itemModel([note()]))
      await addRow(url, F1, true)
      await addRow(url, I1, false)
      await addRow(url, I2, false, { note: "'  '" })
      expect(
        errorsOf(await planOn(url, await itemModel([note({ required: true })])))
      ).toMatchObject([{ code: "plan.folder-item-empty", rows: 2 }])
      expect(errorsOf(await planOn(url, required))).toMatchObject([
        {
          code: "plan.folder-item-empty",
          rows: 1,
          keys: I2,
          detail: "nullable",
        },
      ])
      await query(url, `update app.item set note = 'two' where id = '${I2}'`)
      const outcome = await planOn(url, required)
      if (outcome.status !== "planned")
        throw new Error(JSON.stringify(errorsOf(outcome)))
      expect(
        outcome.artifact.steps
          .filter((s) => s.origin === "backfill")
          .map((s) => s.sql)
      ).toEqual([
        "UPDATE app.item SET note = DEFAULT WHERE NOT is_folder AND note IS NOT DISTINCT FROM NULL",
      ])
      // Посилення додає лише свою умову: дозволу на послаблення не просить, а
      // умову групи не перебудовує й групи вдруге не рахує
      expect(
        outcome.artifact.steps
          .filter((s) => /CONSTRAINT/.test(s.sql))
          .map((s) => [
            s.class,
            /^ALTER TABLE \S+ ADD CONSTRAINT "?item_note_required"? /.test(
              s.sql
            ),
            s.folders?.map((g) => g.check.count),
          ])
      ).toEqual([["validationScan", true, ["itemEmpty"]]])
      expect(outcome.artifact.requiredPermissions).toEqual([])
      await deploy(url, required)
      expect(await rows(url)).toEqual([
        { id: F1, is_folder: true, note: null },
        { id: I1, is_folder: false, note: "none" },
        { id: I2, is_folder: false, note: "two" },
      ])

      // Зняття `required` знімає гарантію: план просить дозволу
      const relax = await planOn(url, await itemModel([note()]))
      if (relax.status !== "planned") throw new Error(relax.status)
      const { steps, requiredPermissions } = relax.artifact
      expect(
        steps
          .filter((s) => requiredPermissions.includes(s.id))
          .map((s) => [
            s.class,
            /DROP CONSTRAINT "?item_note_required/.test(s.sql),
          ])
      ).toEqual([["relaxation", true]])
    })
  })

  it("a row that appears between the plan and the apply stops the apply", async () => {
    const old = await itemModel([note()])
    const wanted = await itemModel([note(), rate({ defaultValue: 5 })])
    const required = await itemModel([note({ required: true })])
    const failure = async (url: string, model: CompiledModel, sql: string) => {
      const outcome = await planOn(url, model)
      if (outcome.status !== "planned") throw new Error(outcome.status)
      await query(url, sql)
      const applied = await applyPlanned(url, model, outcome.artifact)
      return [
        applied.status,
        ...applied.diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => ({ code: d.code, ...d.params })),
      ]
    }
    await target(async (url) => {
      await deploy(url, await beforeFolders(old))
      // Група зі значенням: база попередньої версії ще приймає її
      expect(
        await failure(
          url,
          old,
          `insert into app.item (id, is_folder, note) values ('${F1}', true, 'x')`
        )
      ).toMatchObject([
        "failed",
        {
          code: "apply.folder-violation",
          detail: "folderValues",
          rows: 1,
          keys: F1,
        },
      ])
      expect(await constraints(url)).toEqual([])
      await query(url, "delete from app.item")
      await deploy(url, old)
      // Група, яка дістане default нової колонки
      expect(
        await failure(
          url,
          wanted,
          `insert into app.item (id, is_folder) values ('${F1}', true)`
        )
      ).toMatchObject([
        "failed",
        { code: "apply.folder-violation", detail: "folderValues", keys: F1 },
      ])
      // Елемент без обов'язкового
      expect(
        await failure(
          url,
          required,
          `insert into app.item (id, is_folder) values ('${I1}', false)`
        )
      ).toMatchObject([
        "failed",
        { code: "apply.folder-violation", detail: "itemEmpty", keys: I1 },
      ])
      expect(await constraints(url)).toEqual(["item_note_folder"])
    })
  })
})
