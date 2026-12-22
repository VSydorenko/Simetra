import { describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  KIND_REGISTRY,
  METADATA_KINDS,
  standardElementId,
  standardLogicalName,
  type MetadataKind,
} from "simetra/model"
import { entityFields, objectEntity } from "../entity-fields"
// Внутрішні шви компілятора: з `simetra/compiler` навмисно не експортуються.
import { readFiles } from "../pipeline"
import { checkIdentity } from "../stages/identity"
import {
  attribute,
  catalog,
  customTable,
  metaFiles,
  organization,
  salesDocument,
  scopedProject,
  uuid,
  withMovements,
} from "./helpers"

/**
 * Оракул ідентичності посилань подання (спека UI-1 §5.1, Р4.4): імена й id
 * бере скомпільована модель (`objectEntity`, `entityFields`) — незалежне від
 * стадії 2 джерело. Кожне ім'я поля, ТЧ і колонки моделі ставиться в кожну
 * позицію подання, а id у індексі посилань мусить дорівнювати id моделі.
 * Поле моделі без id елемента (носій скоупу, колонка без походження в
 * метаданих) і службові колонки, яких сутність не показує, — не ціль:
 * `reference.unresolved`.
 */

type Json = Record<string, unknown>

const PLAIN = "catalogs/Plain/Plain.meta.json"
const OWNED = "catalogs/Owned/Owned.meta.json"
const ROLES = "catalogs/Roles/Roles.meta.json"
const NOTE = "catalogs/Note/Note.meta.json"
const LOG = "custom-tables/Log/Log.meta.json"
const SALE = "documents/Sale/Sale.meta.json"
const STOCK = "accumulation-registers/Stock/Stock.meta.json"
const RATES = "information-registers/Rates/Rates.meta.json"
const HOST = "catalogs/Host/Host.meta.json"
const RATE = "constants/Rate/Rate.meta.json"
const LIMIT = "constants/Limit/Limit.meta.json"
const PANEL = "interface-components/Panel/Panel.meta.json"

/** Варіанти видів з `presentation`: кожен вид реєстру має хоч один. */
const VARIANTS: { file: string; kind: MetadataKind; name: string }[] = [
  { file: PLAIN, kind: "Catalog", name: "Plain" },
  { file: OWNED, kind: "Catalog", name: "Owned" },
  { file: ROLES, kind: "Catalog", name: "Roles" },
  { file: NOTE, kind: "Catalog", name: "Note" },
  { file: SALE, kind: "Document", name: "Sale" },
]

/**
 * Цілі без подання, які називають лише чужі позиції (`relatedList.attribute`,
 * `keyAttribute`): константа без скоупу й скоуплена — ключ-одинак у
 * стандартних колонках виду, але не поле сутності. Документ `Sale` тут без
 * «Користувачів», тож `postedBy` теж не стає полем. Пов'язаним списком називають
 * лише види з поданням, тож константи й прийнята таблиця `Log` — ціль лише
 * `keyAttribute`.
 */
const TARGETS: { file: string; kind: MetadataKind; name: string }[] = [
  ...VARIANTS,
  { file: LOG, kind: "CustomTable", name: "Log" },
  { file: RATE, kind: "Constant", name: "Rate" },
  { file: LIMIT, kind: "Constant", name: "Limit" },
]

/** Тека без подання: з неї оракул бере імена й id. */
function domain(): Record<string, unknown> {
  const sales = salesDocument(
    {},
    {
      scope: "none",
      attributes: [attribute("comment", { type: "String", length: 50 })],
    }
  )
  const none = (path: string) => ({ ...(sales[path] as Json), scope: "none" })
  return withMovements({
    "project.meta.json": scopedProject(),
    "catalogs/Organization/Organization.meta.json": organization(),
    ...sales,
    "catalogs/Item/Item.meta.json": none("catalogs/Item/Item.meta.json"),
    [STOCK]: none(STOCK),
    [PLAIN]: catalog("Plain", {
      scope: "none",
      attributes: [
        attribute("title", { type: "String", length: 50 }),
        attribute("notes"),
      ],
      search: { fields: ["title"] },
      tabularSections: [
        {
          id: uuid(9001),
          name: "lines",
          physicalName: "lines",
          attributes: [attribute("qty"), attribute("price")],
        },
      ],
    }),
    // Два власники — поліморфна пара `owner`: одне поле моделі, один id.
    [OWNED]: catalog("Owned", {
      scope: "none",
      owners: [
        { kind: "Catalog", name: "Plain" },
        { kind: "Catalog", name: "Host" },
      ],
      attributes: [attribute("label")],
    }),
    // Довідник «Ролі» несе стандартну ТЧ (дельту) — не з файлу.
    [ROLES]: catalog("Roles", { role: "rightsRoles", scope: "none" }),
    // Скоуплений довідник: носій скоупу — поле сутності без id елемента.
    [NOTE]: catalog("Note", { scope: "org", attributes: [attribute("body")] }),
    [LOG]: customTable("Log", {
      scope: "none",
      schema: "public",
      columns: [
        {
          id: uuid(9010),
          name: "id",
          physicalName: "id",
          type: "UUID",
          notNull: true,
        },
        {
          id: uuid(9011),
          name: "message",
          physicalName: "message",
          type: "Text",
        },
      ],
      primaryKey: { name: "log_pkey", columns: ["id"] },
    }),
    // Регістр без вимірів і періоду — ключ-одинак в основній таблиці.
    [RATES]: {
      id: uuid(9020),
      kind: "InformationRegister",
      name: "Rates",
      physicalName: "rates",
      kindLabel: "rates",
      scope: "none",
      resources: [
        attribute("rate", { type: "Numeric", precision: 15, scale: 4 }),
      ],
    },
    [HOST]: catalog("Host", { scope: "none" }),
    [RATE]: {
      id: uuid(9030),
      kind: "Constant",
      name: "Rate",
      physicalName: "rate",
      kindLabel: "rate",
      scope: "none",
      type: "Numeric",
      precision: 9,
      scale: 4,
    },
    [LIMIT]: {
      id: uuid(9031),
      kind: "Constant",
      name: "Limit",
      physicalName: "limit_value",
      kindLabel: "limit_value",
      scope: "org",
      type: "Integer",
    },
  })
}

/**
 * Імена, які вид відкриває за реєстром (стандартні колонки шапки й рядка ТЧ),
 * але модель не показує полем сутності: кожне — `reference.unresolved`.
 */
function exposedNotInModel(
  model: CompiledModel,
  kind: string,
  name: string
): { header: string[]; rows: Map<string, string[]> } {
  const object = model.objects.find((o) => o.kind === kind && o.name === name)!
  const def = KIND_REGISTRY[object.kind]
  const style = model.project.naming.attributeCase
  const names = namesOf(model, kind, name)
  const styled = (columns: readonly { logicalName: string }[]) =>
    columns.map((column) => standardLogicalName(column, style))
  const header = styled(def.standardColumns(object.data, undefined)).filter(
    (n) => !names.header.has(n)
  )
  const rows = new Map<string, string[]>()
  for (const section of names.sections.filter((s) => !s.standard)) {
    rows.set(
      section.name,
      styled(def.tabularSectionColumns?.(object.data) ?? []).filter(
        (n) => !section.columns.has(n)
      )
    )
  }
  return { header, rows }
}

interface Names {
  /** Ім'я → очікуваний id. */
  header: Map<string, string>
  /** Поля сутності без id елемента: носій скоупу, колонка без походження. */
  headerNotElements: string[]
  sections: {
    name: string
    id: string
    standard: boolean
    columns: Map<string, string>
  }[]
  /** Службові колонки основної таблиці, яких сутність не показує. */
  hidden: string[]
}

/** Імена й id з моделі — не зі стадії 2. */
function namesOf(model: CompiledModel, kind: string, name: string): Names {
  const object = model.objects.find((o) => o.kind === kind && o.name === name)!
  const entity = objectEntity(model, object)!
  const objectId = object.id!
  const header = new Map<string, string>()
  const headerNotElements: string[] = []
  for (const field of entityFields(model, entity.main, entity)) {
    if (field.element?.id !== undefined)
      header.set(field.name, field.element.id)
    else if (field.standard !== undefined) {
      header.set(field.name, standardElementId(objectId, field.standard))
    } else headerNotElements.push(field.name)
  }
  const shown = new Set(
    entityFields(model, entity.main, entity).flatMap((f) => f.columns)
  )
  // Ключ-одинак пропускає `entityFields`; його логічне ім'я — з контексту.
  const singletons = [...entity.standard]
    .filter(([, def]) => def.singleton === true)
    .map(([logical]) => logical)
  const hidden = [
    ...entity.main.columns
      .map((c) => c.name)
      .filter((c) => !shown.has(c) && !singletons.includes(c)),
    ...singletons,
  ]
  const sections = entity.sections.map((section) => {
    const columns = new Map<string, string>()
    const table = model.physical.tables.find(
      (t) =>
        "objectId" in t.origin &&
        (t.origin as { tabularSectionId?: string }).tabularSectionId ===
          section.id
    )
    if (table !== undefined) {
      for (const field of entityFields(model, table, {
        standard: section.standard,
        elements: entity.elements,
      })) {
        if (field.element?.id !== undefined) {
          columns.set(field.name, field.element.id)
        } else if (field.standard !== undefined) {
          columns.set(field.name, standardElementId(section.id, field.standard))
        }
      }
    }
    return {
      name: section.name,
      id: section.id,
      standard: section.id.includes("#"),
      columns,
    }
  })
  return { header, headerNotElements, sections, hidden }
}

// Варіант списку несе власний id, унікальний у всій моделі.
let variantId = 10000

/**
 * Кожне ім'я — у кожну позицію подання: `field` з `visibleWhen` на собі,
 * `table` з усіма колонками (ТЧ з файлу), колонки, сортування, поля фільтра
 * списку й `groupBy` у власному варіанті.
 */
function presentationOf(names: Names): {
  presentation: Json
  expected: [string, string][]
} {
  const expected: [string, string][] = []
  const elements: Json[] = []
  const header = [...names.header]
  header.forEach(([name, id], i) => {
    elements.push({
      type: "field",
      attribute: name,
      visibleWhen: { attribute: name, op: "isNull" },
    })
    expected.push([`/presentation/form/elements/${i}/attribute`, id])
    expected.push([
      `/presentation/form/elements/${i}/visibleWhen/attribute`,
      id,
    ])
  })
  for (const section of names.sections) {
    const at = `/presentation/form/elements/${elements.length}`
    const columns = section.standard ? [] : [...section.columns]
    elements.push({
      type: "table",
      section: section.name,
      children: columns.map(([name]) => ({ type: "column", attribute: name })),
    })
    expected.push([`${at}/section`, section.id])
    columns.forEach(([, id], j) => {
      expected.push([`${at}/children/${j}/attribute`, id])
    })
  }
  const list = {
    columns: header.map(([name]) => name),
    sort: header.map(([name]) => ({ attribute: name, direction: "asc" })),
    filterFields: header.map(([name]) => name),
    variants: header.map(([name]) => ({
      id: uuid(++variantId),
      title: { uk: name },
      groupBy: name,
    })),
  }
  header.forEach(([, id], i) => {
    expected.push([`/presentation/list/columns/${i}`, id])
    expected.push([`/presentation/list/sort/${i}/attribute`, id])
    expected.push([`/presentation/list/filterFields/${i}`, id])
    expected.push([`/presentation/list/variants/${i}/groupBy`, id])
  })
  return { presentation: { form: { elements }, list }, expected }
}

const errors = (result: { diagnostics: { severity: string }[] }) =>
  (
    result.diagnostics as {
      severity: string
      code: string
      file: string
      pointer: string
    }[]
  )
    .filter((d) => d.severity === "error")
    .map((d) => `${d.code} ${d.file} ${d.pointer}`)

async function modelOf(entries: Record<string, unknown>) {
  const result = await compile(metaFiles(entries))
  expect(errors(result)).toEqual([])
  return result.model!
}

/** Стадія 2 над файлами: індекс посилань і її діагностики. */
function indexOf(entries: Record<string, unknown>) {
  const stage1 = readFiles(metaFiles(entries))
  expect(stage1.diagnostics).toEqual([])
  return checkIdentity(
    stage1.objects,
    stage1.brokenNames,
    stage1.project,
    stage1.functionsFiles
  )
}

const indexed = (
  model: Pick<CompiledModel, "references">,
  files: readonly string[]
) =>
  model.references
    .filter(
      (r) =>
        files.includes(r.from.file) &&
        r.to.kind === "Element" &&
        (r.from.pointer.startsWith("/presentation/") ||
          r.from.pointer.startsWith("/readQueries/"))
    )
    .map((r) => `${r.from.file} ${r.from.pointer} → ${r.to.id}`)
    .sort()

describe("presentation references resolve to the model's element ids (Р4.4)", () => {
  it("every kind with presentation has a variant here", () => {
    const covered = new Set(VARIANTS.map((v) => v.kind))
    for (const kind of METADATA_KINDS) {
      if (KIND_REGISTRY[kind].presentation === true) {
        expect(covered.has(kind), kind).toBe(true)
      }
    }
  })

  it("form, list, related list and key attribute name every model element", async () => {
    const base = domain()
    const model = await modelOf(base)
    const entries: Record<string, unknown> = { ...base }
    const expected: string[] = []
    const related: Json[] = []
    const queries: Json[] = []
    for (const variant of TARGETS) {
      const names = namesOf(model, variant.kind, variant.name)
      // Перевірка самої фікстури: варіант несе те, заради чого він тут.
      expect(names.header.size, variant.name).toBeGreaterThan(0)
      if (KIND_REGISTRY[variant.kind].presentation === true) {
        const built = presentationOf(names)
        entries[variant.file] = {
          ...(base[variant.file] as Json),
          presentation: built.presentation,
        }
        for (const [pointer, id] of built.expected) {
          expected.push(`${variant.file} ${pointer} → ${id}`)
        }
      }
      // Реквізит пов'язаного списку й ключ запиту читання — у чужому об'єкті.
      for (const [name, id] of names.header) {
        const object = { kind: variant.kind, name: variant.name }
        if (KIND_REGISTRY[variant.kind].presentation === true) {
          expected.push(
            `${HOST} /presentation/form/elements/${related.length}/attribute → ${id}`
          )
          related.push({
            type: "relatedList",
            id: uuid(9600 + related.length),
            object,
            attribute: name,
          })
        }
        expected.push(
          `${PANEL} /readQueries/${queries.length}/keyAttribute → ${id}`
        )
        queries.push({ object, keyAttribute: name })
      }
    }
    entries[HOST] = {
      ...(base[HOST] as Json),
      presentation: { form: { elements: related } },
    }
    entries[PANEL] = {
      id: uuid(9700),
      kind: "InterfaceComponent",
      name: "Panel",
      readQueries: queries,
    }
    // Варіанти, заради яких оракул існує, справді є в моделі.
    const roles = namesOf(model, "Catalog", "Roles")
    expect(roles.sections.some((s) => s.standard)).toBe(true)
    expect(namesOf(model, "Catalog", "Owned").header.has("owner")).toBe(true)

    // Індекс — зі стадії 2: ключем запиту приймають лише поле, що несе ключ
    // запису, але ім'я кожного поля мусить розв'язатися.
    const stage2 = indexOf(entries)
    expect(stage2.diagnostics).toEqual([])
    expect(
      indexed(stage2, [...TARGETS.map((v) => v.file), HOST, PANEL])
    ).toEqual(expected.sort())
    const result = await compile(metaFiles(entries))
    expect(
      errors(result).filter(
        (e) => !e.startsWith("interface.query-key-attribute ")
      )
    ).toEqual([])
  })

  it("names that are not model elements stay unresolved (Р4.1, Р4.3)", async () => {
    const base = domain()
    const model = await modelOf(base)
    const note = namesOf(model, "Catalog", "Note")
    const plain = namesOf(model, "Catalog", "Plain")
    const stock = namesOf(model, "AccumulationRegister", "Stock")
    const rates = namesOf(model, "InformationRegister", "Rates")
    // Носій скоупу, колонка пошуку, колонки інваріанта реєстратора, ключ-одинак.
    const carrier = note.headerNotElements
    const search = plain.hidden
    const guard = stock.hidden
    const singleton = rates.hidden
    expect(carrier).toEqual(["org"])
    expect(search).toEqual(["title_search"])
    expect(guard.length).toBeGreaterThan(0)
    expect(singleton).toEqual(["singleton"])

    const field = (name: string) => ({ type: "field", attribute: name })
    const targets = [
      ...guard.map((name) => ({
        kind: "AccumulationRegister",
        name,
        of: "Stock",
      })),
      ...singleton.map((name) => ({
        kind: "InformationRegister",
        name,
        of: "Rates",
      })),
    ]
    const result = await compile(
      metaFiles({
        ...base,
        [NOTE]: {
          ...(base[NOTE] as Json),
          presentation: { form: { elements: carrier.map(field) } },
        },
        // Кастомна дія ділить простір імен, але не є ні полем, ні ТЧ (Р4.1).
        [PLAIN]: {
          ...(base[PLAIN] as Json),
          customActions: [
            { id: uuid(9850), name: "approve", requires: ["update"] },
          ],
          presentation: {
            form: {
              elements: [
                field("approve"),
                { type: "table", section: "approve", children: [] },
              ],
            },
            list: { columns: search },
          },
        },
        [HOST]: {
          ...(base[HOST] as Json),
          presentation: {
            form: {
              elements: targets.map((t, i) => ({
                type: "relatedList",
                id: uuid(9800 + i),
                object: { kind: t.kind, name: t.of },
                attribute: t.name,
              })),
            },
          },
        },
        [PANEL]: {
          id: uuid(9700),
          kind: "InterfaceComponent",
          name: "Panel",
          readQueries: targets.map((t) => ({
            object: { kind: t.kind, name: t.of },
            keyAttribute: t.name,
          })),
        },
      })
    )
    expect(errors(result).sort()).toEqual(
      [
        `reference.unresolved ${NOTE} /presentation/form/elements/0/attribute`,
        `reference.unresolved ${PLAIN} /presentation/form/elements/0/attribute`,
        `reference.unresolved ${PLAIN} /presentation/form/elements/1/section`,
        `reference.unresolved ${PLAIN} /presentation/list/columns/0`,
        ...targets.flatMap((_, i) => [
          `reference.unresolved ${HOST} /presentation/form/elements/${i}/attribute`,
          `reference.unresolved ${PANEL} /readQueries/${i}/keyAttribute`,
        ]),
      ].sort()
    )
  })

  it("a name the kind exposes but the model does not show stays unresolved", async () => {
    const base = domain()
    const model = await modelOf(base)
    const entries: Record<string, unknown> = { ...base }
    const unresolved: string[] = []
    const related: Json[] = []
    const queries: Json[] = []
    const found = new Map<string, number>()
    for (const variant of TARGETS) {
      const hidden = exposedNotInModel(model, variant.kind, variant.name)
      found.set(variant.name, hidden.header.length)
      const object = { kind: variant.kind, name: variant.name }
      for (const name of hidden.header) {
        unresolved.push(
          `reference.unresolved ${HOST} /presentation/form/elements/${related.length}/attribute`,
          `reference.unresolved ${PANEL} /readQueries/${queries.length}/keyAttribute`
        )
        related.push({
          type: "relatedList",
          id: uuid(9600 + related.length),
          object,
          attribute: name,
        })
        queries.push({ object, keyAttribute: name })
      }
      if (KIND_REGISTRY[variant.kind].presentation !== true) continue
      const elements: Json[] = hidden.header.map((name) => ({
        type: "field",
        attribute: name,
      }))
      hidden.header.forEach((_, i) => {
        unresolved.push(
          `reference.unresolved ${variant.file} /presentation/form/elements/${i}/attribute`
        )
      })
      for (const [section, columns] of hidden.rows) {
        if (columns.length === 0) continue
        const at = elements.length
        elements.push({
          type: "table",
          section,
          children: columns.map((name) => ({
            type: "column",
            attribute: name,
          })),
        })
        columns.forEach((_, j) => {
          unresolved.push(
            `reference.unresolved ${variant.file} /presentation/form/elements/${at}/children/${j}/attribute`
          )
        })
      }
      if (elements.length > 0) {
        entries[variant.file] = {
          ...(base[variant.file] as Json),
          presentation: { form: { elements } },
        }
      }
    }
    // Перевірка самої фікстури: варіанти, заради яких тест існує.
    expect(found.get("Sale")).toBeGreaterThan(0)
    expect(found.get("Rate")).toBeGreaterThan(0)
    expect(found.get("Limit")).toBeGreaterThan(0)
    entries[HOST] = {
      ...(base[HOST] as Json),
      presentation: { form: { elements: related } },
    }
    entries[PANEL] = {
      id: uuid(9700),
      kind: "InterfaceComponent",
      name: "Panel",
      readQueries: queries,
    }
    const result = await compile(metaFiles(entries))
    expect(errors(result).sort()).toEqual(unresolved.sort())
  })

  it("a column under a standard tabular section is refused with its own code (Р4.2)", async () => {
    const base = domain()
    const model = await modelOf(base)
    const delta = namesOf(model, "Catalog", "Roles").sections.find(
      (s) => s.standard
    )!
    const column = [...delta.columns.keys()][0]!
    const result = await compile(
      metaFiles({
        ...base,
        [ROLES]: {
          ...(base[ROLES] as Json),
          presentation: {
            form: {
              elements: [
                {
                  type: "table",
                  section: delta.name,
                  children: [{ type: "column", attribute: column }],
                },
              ],
            },
          },
        },
      })
    )
    expect(errors(result)).toEqual([
      `form.standard-section-column ${ROLES} /presentation/form/elements/0/children/0/attribute`,
    ])
  })
})

describe("physical roles keep their own column table (Р4.5, #906)", () => {
  it("a composite index names a multi-owner owner by its own name table", async () => {
    const base = domain()
    const owned: Json = {
      ...(base[OWNED] as Json),
      indexes: [{ attributes: ["owner", "label"] }],
    }
    const result = await compile(metaFiles({ ...base, [OWNED]: owned }))
    expect(errors(result)).toEqual([])
    const label = String((owned.attributes as Json[])[0]!.id)
    expect(
      result
        .model!.references.filter(
          (r) => r.from.file === OWNED && r.role === "index.attribute"
        )
        .map((r) => `${r.from.pointer} → ${r.to.id}`)
        .sort()
    ).toEqual([
      `/indexes/0/attributes/0 → ${String(owned.id)}#owner`,
      `/indexes/0/attributes/1 → ${label}`,
    ])
  })

  it("a custom action header still does not resolve a multi-owner owner", () => {
    // Таблиця колонок (`columnTable`) поліморфної пари не має: стадія 2 не
    // пише запису й не звітує ім'я — його звітує правило поля на стадії 4.
    // Таблиця імен подання дала б тут запис на `<id>#owner`.
    const base = domain()
    const owned: Json = {
      ...(base[OWNED] as Json),
      customActions: [
        {
          id: uuid(9900),
          name: "touch",
          requires: ["update"],
          effects: { header: ["owner", "label"] },
        },
      ],
    }
    const stage2 = indexOf({ ...base, [OWNED]: owned })
    expect(stage2.diagnostics).toEqual([])
    const label = String((owned.attributes as Json[])[0]!.id)
    expect(
      stage2.references
        .filter((r) => r.role === "customAction.header")
        .map((r) => `${r.from.pointer} → ${r.to.id}`)
    ).toEqual([`/customActions/0/effects/header/1 → ${label}`])
  })
})
