import type { FilesStageResult } from "../../stages/files"
import { uuid } from "../helpers"

/**
 * Прищеплення ратчета «поле без споживача»: кожне поле подання на кожній
 * глибині форми, яку дають шляхи схеми (рекурсія обходиться по разу на
 * предка), на кожному виді з фактом `presentation` з kitchen sink — `Sale` і
 * `Item`. Прищеплюється після читання файлів, тож інші тести kitchen sink і
 * його зафіксовані хеші не змінюються.
 */

const text = (name: string) => ({ uk: `${name} (uk)`, en: `${name} (en)` })
const ref = (kind: string, name: string) => ({ kind, name })

/** Глибина таблиці: її колонки — на рівень глибше, це найдальший шлях схеми. */
const DEPTHS = [0, 1, 2, 3]

type Json = Record<string, unknown>

/** Пласке ім'я кожного вузла дерева умов: `and`, `or`, `not`, лист зі значенням. */
function conditions(attribute: string) {
  const leaf = { attribute, op: "eq", value: 3 }
  return [{ and: [leaf] }, { or: [leaf] }, { not: leaf }, leaf]
}

let next = 0
const id = () => uuid(6000 + ++next)

/** Колонки таблиці: по одній на вузол умови й одна прикріплена. */
const CELLS = [0, 1, 2, 3, 4]

const section = (depth: number) => `ratchetRows${depth}`

function rowSections(owner: string) {
  return DEPTHS.map((depth) => ({
    id: id(),
    name: section(depth),
    physicalName: `${owner}_ratchet_rows_${depth}`,
    indexes: [],
    attributes: [
      ...CELLS.map((column) => ({
        id: id(),
        name: `cell${column}`,
        physicalName: `cell_${column}`,
        type: "Integer",
      })),
      // `filledByCode` рядка читають лише для обов'язкового реквізиту без
      // колонки в таблиці.
      {
        id: id(),
        name: "cellFilled",
        physicalName: "cell_filled",
        type: "Integer",
        required: true,
        filledByCode: true,
      },
    ],
  }))
}

/** Вміст одного рівня вкладеності: кожен тип елемента з кожним його полем. */
function level(
  depth: number,
  names: { fields: readonly string[]; condition: string },
  related: Json,
  report: Json
): Json[] {
  const [and, or, not, leaf] = conditions(names.condition)
  // `pinned` і `visibleWhen` на одному елементі — `form.pinned-conditional`,
  // тож прикріплений елемент на рівні свій.
  const common = (visibleWhen: unknown) => ({ movable: true, visibleWhen })
  const pinned = { movable: true, pinned: true }
  const inner =
    depth + 1 < DEPTHS.length ? level(depth + 1, names, related, report) : []
  return [
    {
      type: "field",
      attribute: names.fields[depth],
      editor: { wide: true },
      readOnly: true,
      ...common(and),
    },
    { type: "relatedList", id: id(), ...related, ...common(or) },
    { type: "report", id: id(), ...report, ...common(not) },
    { type: "report", id: id(), ...report, ...pinned },
    { type: "slot", id: id(), key: `slot${depth}`, ...common(not) },
    {
      type: "component",
      id: id(),
      component: "ItemPanel",
      params: { limit: 5 },
      ...common(leaf),
    },
    { type: "text", id: id(), text: text("note"), ...pinned },
    {
      type: "table",
      section: section(depth),
      ...common(or),
      children: [...conditions(names.condition).map(common), pinned].map(
        (props, column) => ({
          type: "column",
          attribute: `cell${column}`,
          readOnly: true,
          ...props,
        })
      ),
    },
    {
      type: "tabs",
      id: id(),
      ...common(not),
      children: [
        {
          type: "tab",
          id: id(),
          title: text("tab"),
          ...common(leaf),
          children: [],
        },
      ],
    },
    {
      type: "group",
      id: id(),
      title: text("group"),
      collapsible: true,
      ...common(and),
      children: inner,
    },
  ]
}

function presentationFor(
  prefix: string,
  related: Json,
  /** Поле звіту, що називає запис форми. */
  reportField: string,
  root: readonly Json[],
  base: Json
): Json {
  // Реквізити з поля кожного рівня й внеску: один реквізит — одне `field`.
  const fields = ["Sku", "Amount", "Active", "Rating"].map(
    (n) => `${prefix}${n}`
  )
  const names = { fields, condition: `${prefix}Rating` }
  const [and, or, not, leaf] = conditions(names.condition)
  const report = {
    ...{ title: text("report"), report: ref("Report", "StockFlow") },
    ...{ field: reportField, variant: "main" },
  }
  const list = (base.list ?? {}) as Json
  const form = (base.form ?? {}) as { elements?: Json[] }
  return {
    ...base,
    icon: "check",
    singularTitle: text("one record"),
    form: {
      arrangement: "tabs",
      threshold: 5,
      customizable: false,
      elements: [
        ...(form.elements ?? []),
        ...root,
        ...level(0, names, related, report),
      ],
    },
    contributions: [
      {
        type: "field",
        attribute: `${prefix}Seen`,
        editor: { wide: true },
        readOnly: true,
        visibleWhen: and,
      },
      { type: "relatedList", id: id(), ...related, visibleWhen: or },
      { type: "report", id: id(), ...report, visibleWhen: or },
      { type: "report", id: id(), ...report, pinned: true },
      {
        type: "component",
        id: id(),
        component: "ItemPanel",
        params: { limit: 1 },
        visibleWhen: not,
      },
      { type: "text", id: id(), text: text("leaf"), visibleWhen: leaf },
      { type: "text", id: id(), text: text("pinned"), pinned: true },
    ].map((element) => ({
      slot: "slot0",
      element: { movable: true, ...element },
    })),
    list: {
      ...list,
      groupBy: `${prefix}Rating`,
      views: ["board"],
      variants: conditions(names.condition).map((filter) => ({
        id: id(),
        title: text("filtered"),
        columns: [`${prefix}Rating`],
        sort: [{ attribute: `${prefix}Rating`, direction: "asc" }],
        groupBy: `${prefix}Rating`,
        filter,
        view: "board",
      })),
    },
    commands: [
      ...((base.commands ?? []) as Json[]),
      {
        standard: "update",
        placement: "bar",
        title: text("update"),
        icon: "check",
        shortcut: "Ctrl+S",
        confirm: text("sure"),
      },
      {
        standard: "markDeletion",
        mark: false,
        removed: { reason: text("support only") },
      },
      {
        id: id(),
        handler: "openCard",
        requires: "archive",
        writes: true,
        placement: "menu",
        title: text("open"),
      },
    ],
    openMode: "window",
    changeHandler: true,
  }
}

/**
 * Кожне входження — свій об'єкт: запис читань кешує обгортку за об'єктом, і
 * вузол, спільний для двох місць, записав би читання лише під першим.
 */
const unshared = (value: Json): Json =>
  JSON.parse(JSON.stringify(value)) as Json

export function graftPresentation(stage1: FilesStageResult): void {
  next = 0
  const find = (kind: string, name: string) =>
    stage1.objects.find((o) => o.kind === kind && o.name === name)!.data as Json
  const sale = find("Document", "Sale")
  const item = find("Catalog", "Item")
  // `changeHandler` вимагає файл коду форми й явне збереження.
  item.saveMode = "explicit"
  for (const { file, data } of stage1.objects) {
    if (data !== sale && data !== item) continue
    stage1.formFiles.push({
      file: file.replace(".meta.json", ".form.ts"),
      ownerFile: file,
    })
    // Подію `filling` оголошує лише об'єкт із модулем, а джерела — лише з нею.
    if (!stage1.moduleFiles.some(({ ownerFile }) => ownerFile === file))
      stage1.moduleFiles.push({
        file: file.replace(".meta.json", ".module.ts"),
        ownerFile: file,
      })
    const declares = data as Json
    declares.events = [
      {
        event: "filling",
        whenChanged: [data === sale ? "saleOrg" : "itemOrg"],
      },
    ]
    declares.basedOn = [ref("Catalog", "Item")]
  }
  for (const [data, prefix] of [
    [sale, "sale"],
    [item, "item"],
  ] as const) {
    data.tabularSections = [
      ...(data.tabularSections as Json[]),
      ...rowSections(prefix),
    ]
    // `filledByCode` читають лише для обов'язкового реквізиту без поля у
    // формі й без типового значення.
    const flags = (data.attributes as Json[]).find(
      (a) => a.name === `${prefix}Org`
    )!
    Object.assign(flags, {
      required: true,
      offerToUser: true,
      filledByCode: true,
    })
  }

  // Пов'язаний список мусить посилатися на об'єкт форми, а на `Sale` у
  // kitchen sink не посилається ніхто.
  const saleAttributes = sale.attributes as Json[]
  saleAttributes.push({
    ...unshared(saleAttributes.find((a) => a.name === "saleItem")!),
    id: id(),
    name: "saleBase",
    physicalName: "sale_base_id",
    ref: ref("Document", "Sale"),
    // Скопійована умова називає реквізит товару, а ціль тут інша.
    choice: { saleOrg: "saleOrg" },
  })
  // Звіт форми закріплює її запис: виміру й поля на `Sale` у kitchen sink немає.
  const dimensions = find("AccumulationRegister", "Stock").dimensions as Json[]
  dimensions.push({
    ...unshared(dimensions.find((d) => d.name === "item")!),
    ...{ id: id(), name: "stockSale", physicalName: "stock_sale_id" },
    ref: ref("Document", "Sale"),
  })
  const { fields, measures, variants } = find("Report", "StockFlow") as {
    fields: Json[]
    measures: Json[]
    variants: Json[]
  }
  fields.push({
    ...{ id: id(), name: "sale", from: { stock: "stockSale" } },
    replaces: [id()],
  })
  // Поле з коду: тип кожної форми, яку читає компілятор. Без модуля поруч такий
  // звіт — помилка.
  const computed = [
    { type: "String", length: 20 },
    { type: "Numeric", precision: 10, scale: 2 },
    { type: "Ref", ref: ref("Catalog", "Item") },
  ]
  computed.forEach((type, i) =>
    fields.push({
      ...{ id: id(), name: `computed${i}` },
      computed: { of: ["item"], type },
    })
  )
  stage1.moduleFiles.push({
    file: "reports/StockFlow/StockFlow.module.ts",
    ownerFile: "reports/StockFlow/StockFlow.meta.json",
  })
  for (const measure of measures) measure.replaces = [id()]
  // Своє в поля кожного боку й оформлення частини. Умова кожної форми — на
  // верхньому рівні: ратчет читає шлях даних.
  const own = {
    filters: [
      {
        where: {
          attribute: "company",
          op: "in",
          value: ["00000000-0000-4000-8000-000000000001"],
        },
      },
      { where: { and: [{ attribute: "item", op: "isNull" }] } },
      { where: { or: [{ attribute: "item", op: "isNull" }] } },
      { where: { not: { attribute: "company", op: "isNull" } } },
    ],
    format: [
      { when: { attribute: "growth", op: "lt", value: "0" }, style: "red" },
    ],
  }
  const ordered = (by: string) => [{ by, direction: "asc" }]
  ;(variants[0]!.parts as Json[]).push(
    unshared({
      rows: [
        {
          ...{ field: "item", with: [{ field: "sale" }], ...own },
          order: ordered("closing"),
        },
      ],
      cols: [
        {
          ...{ field: "company", with: [{ field: "computed0" }], ...own },
          order: ordered("company"),
        },
      ],
      format: own.format,
    })
  )
  sale.presentation = unshared(
    presentationFor(
      "sale",
      { object: ref("Document", "Sale"), attribute: "saleBase" },
      "sale",
      [],
      sale.presentation as Json
    )
  )
  // `Item` власного подання в kitchen sink не має: команда дії — та сама
  // форма, що в `Sale`.
  item.presentation = unshared(
    presentationFor(
      "item",
      { object: ref("Document", "Sale"), attribute: "saleItem" },
      "item",
      [
        { type: "field", attribute: "code", movable: true },
        { type: "field", attribute: "description", movable: true },
      ],
      {
        commands: [
          {
            id: id(),
            action: "approve",
            placement: "bar",
            title: text("approve"),
          },
        ],
        list: {
          columns: ["code"],
          filterFields: ["itemRating"],
          sort: [{ attribute: "itemRating", direction: "desc" }],
        },
      }
    )
  )

  // Параметри з межами: у kitchen sink їх немає.
  const panel = find("InterfaceComponent", "ItemPanel")
  Object.assign(panel.parameters as Json, {
    label: { type: "String", length: 20, required: false },
    total: { type: "Numeric", precision: 10, scale: 2, required: false },
  })
}
