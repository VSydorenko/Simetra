import {
  operationFactsOf,
  runtimeCatalogSchema,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
} from "simetra/model"
import { kernelHashOf } from "simetra/compiler"
import { catalog, commandObject } from "./fixtures"

/**
 * Каталог читання регістра (`docs/architecture/registers.md` «Серверне
 * читання»): залишковий регістр `Stock` зі скоупом, рухами (ключ —
 * реєстратор-пара й номер рядка), `balance` (момент, реєстратор, `inclusive`),
 * `turnovers` (діапазон) і віртуальною таблицею без ключа `balanceAndTurnovers`
 * (регістр без скоупу й вимірів — одна колонка). Документ `Doc` пише рухи в
 * `Stock`; `Other` — документ каталогу, що в нього не пише.
 */

export const REGISTER_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"
export const STOCK = { kind: "AccumulationRegister" as const, name: "Stock" }
export const DOC = { kind: "Document" as const, name: "Doc" }
export const OTHER_DOC = { kind: "Document" as const, name: "Other" }

const column = (
  name: string,
  physical: string,
  type: RuntimeAttribute["type"],
  pgType: string,
  extra: Partial<RuntimeAttribute> = {}
): RuntimeAttribute => ({
  name,
  column: physical,
  type,
  pgType,
  castType: pgType.replace(/\(.*\)/, ""),
  required: false,
  insert: false,
  update: false,
  ...extra,
})

export const ORG = column("org", "org_id", "UUID", "uuid")
export const ITEM = column("item", "item_id", "UUID", "uuid")
export const QTY = column("quantity", "qty", "Numeric", "numeric(18,4)")
export const RECORDER = column("recorder", "recorder_id", "Ref", "uuid", {
  pair: {
    typeColumn: "recorder_type",
    targets: [{ object: DOC, label: "doc" }],
  },
})
export const LINE = column("lineNumber", "line_number", "Integer", "integer")
// Сума залишку — тип міри (`numeric` без точності): текстом у рядку.
const SUM = column("quantity", "qty", "Numeric", "numeric")

export const stock: RuntimeRegister = {
  id: REGISTER_ID,
  kind: "AccumulationRegister",
  name: "Stock",
  kindLabel: "stock",
  registerType: "Balance",
  fields: [
    { ...ITEM, role: "dimension" },
    { ...QTY, role: "resource" },
  ],
  movements: {
    table: { schema: "public", name: "stock" },
    columns: [ORG, RECORDER, LINE, ITEM, QTY],
    key: ["recorder_type", "recorder_id", "line_number"],
  },
  virtualTables: [
    {
      kind: "balance",
      function: { schema: "public", name: "stock_balance" },
      rows: { schema: "public", name: "stock_balance_rows" },
      parameters: ["at", "recorder", "inclusive"],
      columns: [ORG, ITEM, SUM],
      key: ["org_id", "item_id"],
    },
    {
      kind: "turnovers",
      function: { schema: "public", name: "stock_turnovers" },
      rows: { schema: "public", name: "stock_turnovers_rows" },
      parameters: ["from", "to"],
      columns: [ORG, ITEM, SUM],
      key: ["org_id", "item_id"],
    },
    {
      kind: "balanceAndTurnovers",
      function: { schema: "public", name: "stock_balance_and_turnovers" },
      parameters: ["from", "to"],
      columns: [SUM],
      key: [],
    },
  ],
  readHash: "0".repeat(64),
  signal: true,
}

const REGION = column("region", "region_id", "UUID", "uuid")
const RATE = column("rate", "rate", "Numeric", "numeric(18,4)")

export const RATES_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5e"
export const RATES = { kind: "InformationRegister" as const, name: "Rates" }

/** Незалежний регістр відомостей: джерело `records` з ключем запису. */
export const rates: RuntimeRegister = {
  id: RATES_ID,
  kind: "InformationRegister",
  name: "Rates",
  kindLabel: "rates",
  fields: [
    { ...REGION, role: "dimension" },
    { ...RATE, role: "resource" },
  ],
  records: {
    table: { schema: "public", name: "rates" },
    columns: [ORG, REGION, RATE],
    key: ["org_id", "region_id"],
  },
  virtualTables: [],
  readHash: "2".repeat(64),
  signal: true,
}

/** Регістр-одинак без скоупу: ключ запису порожній. */
export const banner: RuntimeRegister = {
  ...rates,
  id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5f",
  name: "Banner",
  kindLabel: "banner",
  fields: [{ ...RATE, role: "resource" }],
  records: {
    table: { schema: "public", name: "banner" },
    columns: [RATE],
    key: [],
  },
}

const postOf = (name: string, registers: readonly string[]) => ({
  function: { schema: "public", name: `${name}_post` },
  context: "post" as const,
  recorderForeignKeys: registers.map((registerId) => ({
    registerId,
    table: { schema: "public", name: "stock" },
    name: "stock_recorder_fkey",
  })),
  registers: [],
})

const documentOf = (name: string, registers: readonly string[]) => {
  const table = name.toLowerCase()
  const base = commandObject({ name, table })
  const operations: RuntimeObject["operations"] = {
    ...base.operations,
    post: postOf(table, registers),
  }
  return {
    ...base,
    kind: "Document",
    kindLabel: table,
    operations,
    operationFacts: operationFactsOf(operations),
  } as RuntimeObject
}

export const doc = documentOf("Doc", [REGISTER_ID])
export const otherDoc = documentOf("Other", [])

export const registerCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [...catalog.objects, doc, otherDoc],
  registers: [stock],
})

/** Той самий каталог із регістрами відомостей `Rates` і `Banner`. */
export const recordsCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...registerCatalog,
  registers: [stock, rates, banner],
})

// --- запис набору (`operations.write`) ---------------------------------------

export const PRICES_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c60"
export const PRICES = { kind: "InformationRegister" as const, name: "Prices" }

const key = { insert: true }
const field = { insert: true, update: true }
const SUBJECT = column("subject", "subject_id", "Ref", "uuid", {
  ...key,
  pair: {
    typeColumn: "subject_type",
    targets: [
      { object: { kind: "Catalog", name: "Client" }, label: "client" },
      { object: { kind: "Catalog", name: "Region" }, label: "region" },
    ],
  },
})
const CHANNEL = column("channel", "channel_code", "String", "text", {
  ...key,
  maxLength: 5,
  required: true,
  notNull: true,
})
const PRICE = column("price", "price_value", "Numeric", "numeric(18,2)", {
  ...field,
  precision: 18,
  scale: 2,
  required: true,
  notNull: true,
})
const NOTE = column("note", "note_text", "String", "text", {
  ...field,
  maxLength: 5,
})
const SOURCE = column("source", "source_id", "Ref", "uuid", {
  ...field,
  pair: { typeColumn: "source_type", targets: SUBJECT.pair!.targets },
})
const BODY = column("body", "body_doc", "RichText", "jsonb", {
  ...field,
  maxBytes: 60,
})
const PERIOD = column(
  "period",
  "period_at",
  "DateTime",
  "timestamp with time zone",
  {
    ...key,
    required: true,
    notNull: true,
  }
)

const writeOf = (table: string, columns: readonly string[]) => {
  const operations = {
    write: {
      function: { schema: "public", name: `${table}_write` },
      key: [...columns],
    },
  }
  return { operations, kernelHash: kernelHashOf(operations) }
}

/**
 * Незалежний регістр із записом: скоуп, вимір-пара, що буває порожнім,
 * обов'язковий вимір, період; серед полів — обов'язкове, пара й документ. Жодне
 * логічне ім'я не дорівнює колонці.
 */
export const prices: RuntimeRegister = {
  id: PRICES_ID,
  kind: "InformationRegister",
  name: "Prices",
  kindLabel: "prices",
  periodicity: "Day",
  scopeKind: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4cff",
  fields: [
    { ...SUBJECT, role: "dimension" },
    { ...CHANNEL, role: "dimension" },
    { ...PRICE, role: "resource" },
    { ...NOTE, role: "attribute" },
    { ...SOURCE, role: "attribute" },
    { ...BODY, role: "attribute" },
  ],
  records: {
    table: { schema: "public", name: "prices" },
    columns: [
      { ...ORG, ...key, required: true, notNull: true },
      SUBJECT,
      CHANNEL,
      PERIOD,
      PRICE,
      NOTE,
      SOURCE,
      BODY,
    ],
    key: ["org_id", "subject_type", "subject_id", "channel_code", "period_at"],
  },
  virtualTables: [],
  readHash: "3".repeat(64),
  signal: true,
  ...writeOf("prices", [
    "org_id",
    "subject_type",
    "subject_id",
    "channel_code",
    "period_at",
  ]),
  constraints: [
    { name: "prices_price_check", kind: "check", columns: ["price_value"] },
    {
      name: "prices_source_fkey",
      kind: "foreignKey",
      columns: ["source_type", "source_id"],
      references: ["type", "id"],
    },
  ],
}

/** Одинак без скоупу: ключ порожній, тож заміна виміру назвати не може. */
export const notice: RuntimeRegister = {
  id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c61",
  kind: "InformationRegister",
  name: "Notice",
  kindLabel: "notice",
  fields: [{ ...NOTE, role: "resource" }],
  records: {
    table: { schema: "public", name: "notice" },
    columns: [NOTE],
    key: [],
  },
  virtualTables: [],
  readHash: "4".repeat(64),
  signal: true,
  ...writeOf("notice", []),
  constraints: [],
}

export const TAGS_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c62"
export const TAGS = { kind: "InformationRegister" as const, name: "Tags" }

/** Лише ключ: ні ресурсів, ні реквізитів, тож запис з ключем у `filter` порожній. */
export const tags: RuntimeRegister = {
  id: TAGS_ID,
  kind: "InformationRegister",
  name: "Tags",
  kindLabel: "tags",
  scopeKind: prices.scopeKind,
  fields: [{ ...CHANNEL, role: "dimension" }],
  records: {
    table: { schema: "public", name: "tags" },
    columns: [{ ...ORG, ...key, required: true, notNull: true }, CHANNEL],
    key: ["org_id", "channel_code"],
  },
  virtualTables: [],
  readHash: "5".repeat(64),
  signal: true,
  ...writeOf("tags", ["org_id", "channel_code"]),
  constraints: [],
}

/** Каталог команд із регістрами, які пише `write`, і одним без запису. */
export const writeCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...registerCatalog,
  registers: [stock, rates, prices, notice, tags],
})
