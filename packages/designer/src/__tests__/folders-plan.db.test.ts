import { describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { parsePlan, serializePlan } from "simetra/schema"
import { uuid } from "../../../simetra/test/support"
import { applyOn, applyPlanned, inTarget, planOn, query } from "./support/db"
import { addRow, beforeFolders, itemModel, own } from "./folders-plan.support"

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

/** Рядки ТЧ: власник і номер. */
const lines = (...rows: [string, number][]) =>
  `insert into app.item_lines (id, parent_id, line_number, qty) values ${rows
    .map(([owner, n]) => `(gen_random_uuid(), '${owner}', ${n}, 1)`)
    .join(", ")}`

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
    const relaxed = await beforeFolders([note()])
    await target(async (url) => {
      await deploy(url, await beforeFolders([note({ required: true })]))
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
          show: "SELECT id, note FROM app.item WHERE is_folder",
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
      await deploy(url, await beforeFolders([note()]))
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
      await deploy(url, await beforeFolders([rate({ required: true })]))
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

  // Без власних реквізитів план не ставить жодного CHECK: порушення рахує
  // запобіжник, а не обмеження.
  it("ItemsOnly becomes folders: item parents are refused, and the steps work", async () => {
    const wanted = await itemModel([])
    await target(async (url) => {
      await deploy(url, await itemModel([], "ItemsOnly"))
      await query(
        url,
        `insert into app.item (id, parent_id)
         values ('${I1}', null), ('${I2}', '${I1}')`
      )
      expect(errorsOf(await planOn(url, wanted))).toEqual([
        {
          code: "plan.folder-item-parent",
          table: "app.item",
          column: "parent_id",
          rows: 1,
          keys: I2,
          show: "SELECT t.* FROM app.item AS t JOIN app.item AS o ON o.id = t.parent_id WHERE NOT false",
        },
      ])

      // Вихід: прибрати батьків, оновити, створити групу, перенести
      await query(url, "UPDATE app.item SET parent_id = NULL")
      await deploy(url, wanted)
      await addRow(url, F1, true)
      await query(
        url,
        `update app.item set parent_id = '${F1}' where id = '${I2}'`
      )
      expect(await planOn(url, wanted)).toMatchObject({ status: "unchanged" })
    })
  })

  // Зворотний напрям: колишні групи порожні, а `CHECK` групи ще живий, тож
  // заповнити їх до переходу не можна — кроки відмови мусять це знати.
  it("folders become ItemsOnly: a required attribute refuses with steps that work", async () => {
    const wanted = await itemModel([note({ required: true })], "ItemsOnly")
    await target(async (url) => {
      await deploy(url, await itemModel([note({ required: true })]))
      await addRow(url, F1, true)
      await addRow(url, I1, false, { note: "'one'" }, F1)
      expect(errorsOf(await planOn(url, wanted))).toEqual([
        {
          code: "plan.not-null-violation",
          table: "app.item",
          column: "note",
          rows: 1,
          detail: "formerFolders",
        },
      ])
      await expect(
        query(url, "update app.item set note = 'x'")
      ).rejects.toMatchObject({ code: "23514" })

      await deploy(url, await itemModel([note()], "ItemsOnly"))
      await query(url, "update app.item set note = 'x' where note is null")
      await deploy(url, wanted)
      expect(await query(url, "select note from app.item order by id")).toEqual(
        [{ note: "x" }, { note: "one" }]
      )
    })
  })

  it("folders become ItemsOnly: the default fills the former folders", async () => {
    await target(async (url) => {
      await deploy(url, await itemModel([rate({ required: true })]))
      await addRow(url, F1, true)
      await addRow(url, I1, false, { rate: "1" }, F1)
      await deploy(
        url,
        await itemModel(
          [rate({ required: true, defaultValue: 7 })],
          "ItemsOnly"
        )
      )
      expect(await query(url, "select rate from app.item order by id")).toEqual(
        [{ rate: 7 }, { rate: 1 }]
      )
    })
  })

  it("a folder value is refused together with a change of the type, and clearing is enough", async () => {
    await target(async (url) => {
      await deploy(url, await beforeFolders([note()]))
      await addRow(url, F1, true, { note: "'x'" })
      const wanted = await itemModel([note({ length: 50 })])
      const [refusal] = errorsOf(await planOn(url, wanted))
      expect(refusal).toMatchObject({ code: "plan.folder-values", rows: 1 })
      await query(url, String((refusal as { clear?: unknown }).clear))
      await deploy(url, wanted)
    })
  })

  it("item parents and lines of folders are refused together, and the steps work", async () => {
    const wanted = await itemModel([])
    await target(async (url) => {
      await deploy(url, await beforeFolders([]))
      await addRow(url, F1, true)
      await addRow(url, I1, false, {}, F1)
      await addRow(url, I2, false, {}, I1)
      await query(url, lines([F1, 1], [F1, 2], [I1, 1]))
      const refused = errorsOf(await planOn(url, wanted))
      expect(refused).toMatchObject([
        {
          code: "plan.folder-item-parent",
          rows: 1,
          keys: I2,
          folder: "is_folder",
        },
        {
          code: "plan.folder-lines",
          table: "app.item_lines",
          column: "parent_id",
          rows: 2,
          keys: F1,
        },
      ])
      // Запит із відмови показує рівно ті рядки, які вона рахує
      const shown = refused.map((r) => String((r as { show?: unknown }).show))
      expect(await query(url, shown[0]!)).toMatchObject([{ id: I2 }])
      expect(await query(url, shown[1]!)).toMatchObject([
        { parent_id: F1 },
        { parent_id: F1 },
      ])
      await query(
        url,
        `update app.item set parent_id = '${F1}' where id = '${I2}';
         delete from app.item_lines where parent_id = '${F1}'`
      )
      await deploy(url, wanted)
      await expect(query(url, lines([F1, 1]))).rejects.toMatchObject({
        message: "folder.lines",
      })
    })
  })

  // Запобіжник наявних рядків не судить, тож їх рахує сторож після нього.
  it.each([
    [
      "itemParent",
      I2,
      `insert into app.item (id, parent_id) values ('${I2}', '${I1}')`,
    ],
    ["folderLines", F1, lines([F1, 1])],
  ])(
    "%s that appears between the plan and the apply rolls the apply back",
    async (detail, keys, sql) => {
      const wanted = await itemModel([])
      await target(async (url) => {
        await deploy(url, await beforeFolders([]))
        await addRow(url, F1, true)
        await addRow(url, I1, false)
        const outcome = await planOn(url, wanted)
        if (outcome.status !== "planned")
          throw new Error(JSON.stringify(errorsOf(outcome)))
        const parsed = await parsePlan(serializePlan(outcome.artifact))
        expect(parsed).toMatchObject({
          ok: true,
          artifact: { steps: outcome.artifact.steps },
        })
        await query(url, sql)
        const applied = await applyPlanned(url, wanted, outcome.artifact)
        expect(applied.status).toBe("failed")
        expect(errorsOf(applied as never)).toMatchObject([
          { code: "apply.folder-violation", detail, rows: 1, keys },
        ])
        // Відкочено разом із запобіжником: зміна групи знову проходить
        await query(
          url,
          `update app.item set is_folder = true where id = '${I1}'`
        )
      })
    }
  )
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
      await deploy(url, await beforeFolders([note()]))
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
