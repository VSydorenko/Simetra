import fc from "fast-check"
import {
  catalogIndex,
  dataRequestSchema,
  judgeCatalogCompatibility,
  objectColumns,
  runtimeCatalogSchema,
  wireReadPartSchema,
  type CatalogEntryAttribute,
  type CatalogIndex,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeSection,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  runtimeCatalog,
  runtimeObject,
} from "../../model/runtime/__tests__/entries"
import { checkCompatibility } from "../compatibility"
import { budgetFor, propertyRun, searching } from "../../../test/property-run"

/*
 * Еквівалентність судді каталогу (T0) і звірки запиту (T3) на контракті
 * об'єкта: суддя пропускає пару «каталог хоста — застосований каталог» тоді й
 * лише тоді, коли кожен максимальний запит старого хоста проходить звірку
 * проти індексу застосованого. Пари різняться лише контрактом об'єкта, і
 * змін у парі мало: у суміші багатьох змін мутація одного правила ховалася б
 * за іншою несумісністю.
 */

type Checked = Parameters<typeof checkCompatibility>[1]

const ROW_ID = "11111111-1111-4111-8111-111111111111"
const NEW_SECTION_ID = "00000000-0000-4000-8000-000000000201"

/** Одна зміна контракту об'єкта між старим і новим каталогом. */
type Edit =
  | { kind: "kernelHash"; hash: string }
  | { kind: "header"; flag: "insert" | "update" | "load"; index: number }
  | { kind: "section"; flag: "insert" | "update"; index: number }
  | { kind: "newHeaderAttribute"; insert: boolean; update: boolean }
  | { kind: "newSectionAttribute"; insert: boolean }
  | { kind: "newSection"; required: boolean }

const base = runtimeObject()
const HEADER_COUNT = base.attributes.length
const SECTION_COUNT = base.tabularSections[0]!.attributes.length

const editArb: fc.Arbitrary<Edit> = fc.oneof(
  fc
    .stringMatching(/^[0-9a-f]{64}$/)
    .map((hash): Edit => ({ kind: "kernelHash", hash })),
  fc.record({
    kind: fc.constant("header" as const),
    flag: fc.constantFrom(
      "insert" as const,
      "update" as const,
      "load" as const
    ),
    index: fc.nat({ max: HEADER_COUNT - 1 }),
  }),
  fc.record({
    kind: fc.constant("section" as const),
    flag: fc.constantFrom("insert" as const, "update" as const),
    index: fc.nat({ max: SECTION_COUNT - 1 }),
  }),
  fc.record({
    kind: fc.constant("newHeaderAttribute" as const),
    insert: fc.boolean(),
    update: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("newSectionAttribute" as const),
    insert: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("newSection" as const),
    required: fc.boolean(),
  })
)

// Новий реквізит — необов'язковий: обов'язковий новий реквізит суддя
// відхиляє (старий хост його не шле), а звірка запиту його не бачить — це
// правило судді поза контрактом переліків, його тримає тест судді.
const extra = (
  name: string,
  insert: boolean,
  update: boolean
): RuntimeAttribute => ({
  name,
  column: `${name}_col`,
  pgType: "text",
  castType: "text",
  type: "String",
  required: false,
  insert,
  update,
})

const newSection = (required: boolean): RuntimeSection => ({
  id: NEW_SECTION_ID,
  name: "extraLines",
  table: { schema: "public", name: "task_extra_lines" },
  key: "id",
  keyName: "ref",
  parent: "parent_id",
  parentName: "parent",
  lineNumber: "line_number",
  lineNumberName: "lineNumber",
  parentConstraint: "task_extra_lines_parent_fkey",
  attributes: [{ ...extra("amount", true, true), required }],
  constraints: [
    {
      name: "task_extra_lines_parent_fkey",
      kind: "foreignKey",
      columns: ["parent_id"],
      references: ["id"],
    },
  ],
})

const flip = (
  attribute: RuntimeAttribute,
  flag: "insert" | "update" | "load"
): RuntimeAttribute => {
  if (flag !== "load") return { ...attribute, [flag]: !attribute[flag] }
  const { load, ...rest } = attribute
  return load === "lazy" ? rest : { ...rest, load: "lazy" }
}

const at = <T>(items: readonly T[], index: number, change: (item: T) => T) =>
  items.map((item, i) => (i === index ? change(item) : item))

function applyEdit(object: RuntimeObject, edit: Edit): RuntimeObject {
  const [section, ...rest] = object.tabularSections
  const withSection = (s: RuntimeSection): RuntimeObject => ({
    ...object,
    tabularSections: [s, ...rest],
  })
  switch (edit.kind) {
    case "kernelHash":
      return { ...object, kernelHash: edit.hash }
    case "header":
      return {
        ...object,
        attributes: at(object.attributes, edit.index, (a) =>
          flip(a, edit.flag)
        ),
      }
    case "section":
      return withSection({
        ...section!,
        attributes: at(section!.attributes, edit.index, (a) =>
          flip(a, edit.flag)
        ),
      })
    case "newHeaderAttribute":
      return {
        ...object,
        attributes: [
          ...object.attributes,
          extra(`extra${object.attributes.length}`, edit.insert, edit.update),
        ],
      }
    case "newSectionAttribute":
      return withSection({
        ...section!,
        attributes: [
          ...section!.attributes,
          extra(`extra${section!.attributes.length}`, edit.insert, true),
        ],
      })
    case "newSection":
      return object.tabularSections.some((s) => s.id === NEW_SECTION_ID)
        ? object
        : {
            ...object,
            tabularSections: [
              ...object.tabularSections,
              newSection(edit.required),
            ],
          }
  }
}

// Старий каталог теж варіюється тими самими правками: переліки старого хоста —
// не лише фікстура, а будь-яка комбінація прапорців.
const pairArb = fc
  .record({
    old: fc.array(editArb, { maxLength: 4 }),
    change: fc.array(editArb, { minLength: 0, maxLength: 2 }),
  })
  .map(({ old, change }) => {
    const host = old.reduce(applyEdit, runtimeObject())
    const applied = change.reduce(applyEdit, host)
    return {
      host: runtimeCatalogSchema.parse(runtimeCatalog({ objects: [host] })),
      applied: runtimeCatalogSchema.parse(
        runtimeCatalog({ objects: [applied] })
      ),
    }
  })

// ----------------------------------------------------- домен запитів

// Вхід — через схеми конверта й частини читання, як в обробнику: звірка бачить
// розібраний запит.
const run = (operation: object, kernels: object): Checked =>
  dataRequestSchema.parse({
    subject: "user-1",
    request: { type: "run", operation, kernels },
  }).request as Checked

const read = (query: object): Checked =>
  wireReadPartSchema.parse({ type: "query", query })

const record = (columns: readonly string[]) =>
  Object.fromEntries(columns.map((column) => [column, null]))

// Колонка мітки пари є в переліку читання, але запит читання її не називає
// (мапінг адресує пару її `column`), тож і максимальний запит її не несе.
const addressable = (
  columns: readonly string[],
  attributes: readonly CatalogEntryAttribute[]
) => {
  const typeColumns = new Set(
    attributes.flatMap((a) => (a.pair === undefined ? [] : [a.pair.typeColumn]))
  )
  return columns.filter((column) => !typeColumns.has(column))
}

/**
 * Максимальні запити старого хоста до кожного об'єкта: `run` з кожною дією
 * `operations` усіма колонками вставки (зміни) і рядками ТЧ усіма колонками
 * рядка; читання — запит на кожну колонку (фільтр, сортування, `include`),
 * бо межі `orderBy` і `include` не вмістили б усі колонки в один.
 */
function requests(catalog: RuntimeCatalog): Checked[] {
  return catalog.objects.flatMap((object) => {
    const columns = objectColumns(object)
    const kernels = { [object.id]: object.kernelHash }
    const sections = Object.fromEntries(
      [...columns.tabularSections].map(([id, lists]) => [
        id,
        [record(lists.insert)],
      ])
    )
    const runs: Checked[] = []
    if (object.operations?.create !== undefined) {
      runs.push(
        run(
          {
            action: "create",
            object: object.id,
            values: record(columns.insert),
            tabularSections: sections,
          },
          kernels
        )
      )
    }
    if (object.operations?.update !== undefined) {
      runs.push(
        run(
          {
            action: "update",
            object: object.id,
            id: ROW_ID,
            expectedVersion: 1,
            values: record(columns.update),
            expectedValues: record(columns.update),
            tabularSections: sections,
          },
          kernels
        )
      )
    }
    const header = addressable(
      [...columns.read, ...columns.lazy],
      object.attributes
    ).map((column) =>
      read({
        object: object.id,
        limit: 10,
        where: { attribute: column, op: "isNull" },
        orderBy: [{ attribute: column, direction: "asc" }],
        include: [column],
      })
    )
    const lines = object.tabularSections.flatMap((section) =>
      addressable(
        columns.tabularSections.get(section.id)!.read,
        section.attributes
      ).map((column) =>
        read({
          object: object.id,
          tabularSection: section.id,
          limit: 10,
          where: { attribute: column, op: "isNull" },
          orderBy: [{ attribute: column, direction: "asc" }],
        })
      )
    )
    const card = read({
      object: object.id,
      id: ROW_ID,
      tabularSections: object.tabularSections.map((s) => s.id),
    })
    return [...runs, ...header, ...lines, card]
  })
}

const passes = (index: CatalogIndex, all: readonly Checked[]) =>
  all.every((request) => checkCompatibility(index, request) === undefined)

describe("judgeCatalogCompatibility ⇔ checkCompatibility of the host's requests", () => {
  it(
    "the judge passes a pair exactly when every maximal request of the host passes",
    () => {
      const seen = { compatible: 0, incompatible: 0 }
      fc.assert(
        fc.property(pairArb, ({ host, applied }) => {
          const all = requests(host)
          expect(all.length, "no request for the pair").toBeGreaterThan(0)
          // Запити зібрано правильно: проти власного каталогу проходить кожен.
          expect(passes(catalogIndex(host.objects), all)).toBe(true)
          const verdict = judgeCatalogCompatibility(host, applied)
          seen[verdict.status] += 1
          expect(verdict.status === "compatible").toBe(
            passes(catalogIndex(applied.objects), all)
          )
        }),
        propertyRun("catalog-compatibility", { seed: 1, runs: 300 })
      )
      if (searching) return
      expect(seen.compatible, "no compatible pair generated").toBeGreaterThan(0)
      expect(
        seen.incompatible,
        "no incompatible pair generated"
      ).toBeGreaterThan(0)
    },
    budgetFor(20_000, 300)
  )
})
