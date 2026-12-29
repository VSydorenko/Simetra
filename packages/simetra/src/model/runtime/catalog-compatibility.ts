import {
  runtimeCatalogSchema,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeConstraint,
  type RuntimeObject,
  type RuntimeRegister,
  type RuntimeSection,
} from "./catalog"
import type { RuntimeReport } from "./catalog-report"
import { objectColumns } from "./columns"
import { sameValue } from "./same-value"

/**
 * The verdict of the catalog compatibility judgement
 * (`docs/architecture/server-command.md` «Старт рантайму»): the first
 * incompatibility in the order of the rules table, with the id of the entry
 * where the section has entries.
 */
export type CatalogCompatibility =
  | { status: "compatible" }
  | { status: "incompatible"; section: keyof RuntimeCatalog; id?: string }

/** Where a rule found the host catalog not covered by the applied one. */
interface Mismatch {
  id?: string
}

/** A rule of one top-level field: host value against applied value. */
export type CatalogFieldRule<T> = (host: T, applied: T) => Mismatch | undefined

const equal = <T>(host: T, applied: T): Mismatch | undefined =>
  sameValue(host, applied) ? undefined : {}

const notJudged = (): undefined => undefined

/** Кожен запис хоста є в застосованому з рівним записом; нові записи допустимі. */
const sameById = <E extends { id: string }>(
  host: readonly E[] | undefined,
  applied: readonly E[] | undefined
): Mismatch | undefined => {
  for (const entry of host ?? []) {
    const match = applied?.find((a) => a.id === entry.id)
    if (match === undefined || !sameValue(entry, match)) return { id: entry.id }
  }
  return undefined
}

// Мітка ролі й набору прав у SQL не йде: старий хост лише покаже стару мітку,
// тож її, як мітки об'єкта, суд не бере.
const withoutTitle = <E extends { title?: unknown }>(
  entries: readonly E[] | undefined
) =>
  entries?.map((entry) => {
    const copy = { ...entry }
    delete copy.title
    return copy
  })

// Назва й тон значення — лише показ: на дроті їх немає, тож інший колір не
// робить хост і базу несумісними.
const withoutLook = (values: RuntimeAttribute["enumValues"]) =>
  withoutTitle(values)?.map((value) => {
    const copy = { ...value }
    delete copy.tone
    return copy
  })

/** `sameById` без мітки `title` запису. */
const sameByIdWithoutTitle = <E extends { id: string; title?: unknown }>(
  host: readonly E[] | undefined,
  applied: readonly E[] | undefined
): Mismatch | undefined => sameById(withoutTitle(host), withoutTitle(applied))

const objects = (
  host: readonly RuntimeObject[],
  applied: readonly RuntimeObject[]
): Mismatch | undefined => {
  for (const object of host) {
    const match = applied.find((a) => a.id === object.id)
    if (match === undefined || !objectFits(object, match)) {
      return { id: object.id }
    }
  }
  return undefined
}

/**
 * Контракт регістра (`docs/architecture/registers.md` «Відомі обмеження»):
 * кожен запис хоста є в застосованому за `id`, і запис регістра та його
 * віртуальних таблиць рівні за `REGISTER_COMPATIBILITY_RULES`, крім підписів;
 * нова колонка — несумісно. Нові регістри допустимі.
 */
const registers = (
  host: readonly RuntimeRegister[] | undefined,
  applied: readonly RuntimeRegister[] | undefined
): Mismatch | undefined => {
  for (const register of host ?? []) {
    const match = applied?.find((a) => a.id === register.id)
    if (
      match === undefined ||
      !recordFits(register, match, REGISTER_COMPATIBILITY_RULES)
    ) {
      return { id: register.id }
    }
  }
  return undefined
}

/**
 * Звіти хоста — у застосованому за `id` з тією самою міткою (на ній гранти),
 * скоупом і джерелами. Нові звіти допустимі.
 */
const reports = (
  host: readonly RuntimeReport[] | undefined,
  applied: readonly RuntimeReport[] | undefined
): Mismatch | undefined => {
  for (const report of host ?? []) {
    const match = applied?.find((a) => a.id === report.id)
    if (
      match === undefined ||
      !recordFits(report, match, REPORT_COMPATIBILITY_RULES)
    ) {
      return { id: report.id }
    }
  }
  return undefined
}

/** A rule for every top-level catalog field, typed by that field. */
// `Required` дає обов'язковий рядок і опційному полю, а тип правила бере поле
// з `undefined`: відсутність прапорця — теж значення, яке правило судить.
type CatalogRules = {
  [K in keyof Required<RuntimeCatalog>]: CatalogFieldRule<RuntimeCatalog[K]>
}

/**
 * The rules of the top-level catalog fields
 * (`docs/architecture/server-command.md` «Старт рантайму»), in the order of the
 * rows below: the judge reports the first incompatible row. The direction is
 * one: what the host knows must be in the applied catalog.
 */
// Таблиця — Record за ключами каталогу: нове поле каталогу без правила —
// помилка typecheck, а не мовчазна «рівність» чи пропуск.
export const CATALOG_COMPATIBILITY_RULES = {
  format: equal,
  // Хеш знімка рухає будь-яка зміна моделі, зокрема поза каталогом рантайму.
  snapshotHash: notJudged,
  platformVersion: equal,
  sortLanguage: equal,
  timezone: equal,
  rightsSnapshot: equal,
  selfSignUp: equal,
  invitations: equal,
  scopeKinds: equal,
  adoptedFacts: equal,
  roles: sameByIdWithoutTitle,
  rightsSets: sameByIdWithoutTitle,
  // Лише назва об'єкта у відмові: у SQL не йде, а відмовляє тригер бази.
  agentGuards: notJudged,
  registers,
  reports,
  objects,
} satisfies CatalogRules

function judgeField<K extends keyof RuntimeCatalog>(
  key: K,
  host: RuntimeCatalog,
  applied: RuntimeCatalog
): Mismatch | undefined {
  const rules: CatalogRules = CATALOG_COMPATIBILITY_RULES
  const rule: CatalogFieldRule<RuntimeCatalog[K]> = rules[key]
  return rule(host[key], applied[key])
}

/**
 * The rule of a nested field of an object, section, attribute, register or
 * virtual table record: `equal` is the default; `notJudged` — labels T3
 * never puts into SQL; `contract` — the object contract (`kernelHash` and
 * the `objectColumns` lists); `columnLists` — judged only through those
 * lists; `attributes`, `tabularSections`, `constraints`, `virtualTables` —
 * matched by identity; `registerTable` — the records or the movements of a
 * register, which both sides must have;
 * `registerColumns` — register columns matched by identity as `attributes`
 * (labels not judged), with no new column allowed on either side.
 */
export type NestedFieldRule =
  | "equal"
  | "notJudged"
  | "contract"
  | "columnLists"
  | "attributes"
  | "enumValues"
  | "tabularSections"
  | "constraints"
  | "virtualTables"
  | "registerTable"
  | "registerColumns"

/** The rules of the fields of a runtime catalog object. */
export const OBJECT_COMPATIBILITY_RULES = {
  id: "equal",
  name: "equal",
  kind: "equal",
  role: "equal",
  kindLabel: "equal",
  table: "equal",
  key: "equal",
  keyName: "equal",
  versionColumn: "equal",
  versionName: "equal",
  scopeKindId: "equal",
  // Ім'я виду — лише ключ на вході інтерфейсу: у SQL T3 його не кладе.
  scopeKindName: "notJudged",
  scopeColumn: "equal",
  creatorMembership: "equal",
  rootCreate: "equal",
  // Похідна `operations`: їх судить `equal` і `kernelHash`.
  operationFacts: "notJudged",
  kernelHash: "contract",
  signal: "equal",
  publicRead: "equal",
  publicReadPublished: "equal",
  storage: "equal",
  rights: "equal",
  presentation: "notJudged",
  // Умову складає клієнт із реквізитів, яких і так суд вимагає рівними.
  search: "notJudged",
  // T3 режим у SQL не кладе: старий хост лише покаже старий режим картки,
  // а повторне відкриття судить `operations`.
  saveMode: "notJudged",
  // Хост виконує власний код, тож зміна складу хуків не потребує `apply`.
  filling: "notJudged",
  // Старий хост відмовить новому джерелу, а в SQL оголошення не йде.
  basedOn: "notJudged",
  // Факт про код хоста, а не про базу: звіряє його старт хоста.
  hasModule: "notJudged",
  membership: "equal",
  numbering: "equal",
  documentBody: "equal",
  title: "notJudged",
  description: "notJudged",
  operations: "equal",
  admit: "equal",
  lock: "equal",
  // База без гілки замка відмовила б операції, яку новий хост починає з нього.
  lockActions: "equal",
  attributes: "attributes",
  tabularSections: "tabularSections",
  constraints: "constraints",
} as const satisfies Record<keyof RuntimeObject, NestedFieldRule>

/**
 * The rules of the fields of a runtime report. The database holds only the
 * grants of a report and its registers (judged in their own section): the
 * host computes the rest from its own catalog, so a changed formula, field or
 * variant does not stop an older host (ADR-0159).
 */
export const REPORT_COMPATIBILITY_RULES = {
  id: "equal",
  name: "equal",
  kindLabel: "equal",
  scopeKind: "equal",
  // Тут і ознака публічного читання: хост із нею не питає права на регістр.
  sources: "equal",
  quickSettings: "notJudged",
  readHash: "notJudged",
  fields: "notJudged",
  measures: "notJudged",
  variants: "notJudged",
  title: "notJudged",
  description: "notJudged",
} as const satisfies Record<keyof RuntimeReport, NestedFieldRule>

/** The rules of the fields of a runtime tabular section. */
export const SECTION_COMPATIBILITY_RULES = {
  id: "equal",
  name: "equal",
  table: "equal",
  key: "equal",
  keyName: "equal",
  parent: "equal",
  parentName: "equal",
  lineNumber: "equal",
  lineNumberName: "equal",
  parentConstraint: "equal",
  title: "notJudged",
  attributes: "attributes",
  constraints: "constraints",
} as const satisfies Record<keyof RuntimeSection, NestedFieldRule>

/** The rules of the fields of a runtime attribute (header and section line). */
export const ATTRIBUTE_COMPATIBILITY_RULES = {
  // Id читає лише інтерфейс: T3 пише й читає за колонкою, її судить `column`.
  id: "notJudged",
  name: "equal",
  column: "equal",
  type: "equal",
  array: "equal",
  required: "equal",
  notNull: "equal",
  maxLength: "equal",
  precision: "equal",
  scale: "equal",
  insert: "columnLists",
  update: "columnLists",
  generated: "equal",
  copy: "equal",
  // Позначку читає лише інтерфейс: T3 її в SQL не кладе.
  service: "notJudged",
  enumValues: "enumValues",
  // Ознаку читає лише показ числа.
  identifier: "notJudged",
  pair: "equal",
  ref: "equal",
  // Умову вибору судить ядро бази, а T3 її з каталогу не читає.
  choice: "notJudged",
  load: "columnLists",
  maxBytes: "equal",
  defaultValue: "equal",
  title: "notJudged",
  description: "notJudged",
  requiredOnPost: "equal",
  requiredForItem: "equal",
  notNullForItem: "equal",
  // Підказки вводу: правило тримають CHECK і тригер нумерації.
  positive: "notJudged",
  nonNegative: "notJudged",
  minValue: "notJudged",
  maxValue: "notJudged",
  autonumber: "notJudged",
  // На відміну від номера, T3 її читає: за нею приймає день без часу й
  // залишає дату базі, а база без тригера моменту такий рядок відхилила б.
  autotime: "equal",
  // Суму під рядками рахує екран: T3 ознаки не читає, на дроті її немає.
  total: "notJudged",
  pgType: "equal",
  castType: "equal",
  search: "equal",
  // Хибний факт лише міняє, хто першим назве порожнє: обидва мають лише
  // реквізити, чиє порожнє відкине база.
  filledByHandler: "notJudged",
  filledByDefault: "notJudged",
  // Тут сторожа в базі немає: судить лише T3.
  blankIsEmpty: "equal",
} as const satisfies Record<keyof RuntimeAttribute, NestedFieldRule>

type VirtualTable = RuntimeRegister["virtualTables"][number]

type RegisterTable = NonNullable<
  RuntimeRegister["records"] | RuntimeRegister["movements"]
>

/**
 * The rules of the fields of a runtime register
 * (`docs/architecture/registers.md` «Відомі обмеження»): equality of the record
 * and of each virtual table, except the labels of its columns; virtual tables
 * matched by kind.
 */
export const REGISTER_COMPATIBILITY_RULES = {
  id: "equal",
  kind: "equal",
  name: "equal",
  kindLabel: "equal",
  title: "notJudged",
  registerType: "equal",
  // T3 періодичність у SQL не кладе: момент обрізають функції бази.
  periodicity: "notJudged",
  scopeKind: "equal",
  fields: "registerColumns",
  records: "registerTable",
  movements: "registerTable",
  virtualTables: "virtualTables",
  readHash: "equal",
  signal: "equal",
  publicRead: "equal",
  rights: "equal",
  operations: "equal",
  // Не `contract`: переліків колонок об'єкта регістр не має, а нову колонку
  // записів уже судить `registerColumns`.
  kernelHash: "equal",
  constraints: "constraints",
} as const satisfies Record<keyof RuntimeRegister, NestedFieldRule>

/** The rules of the records and of the movements of a register. */
export const REGISTER_TABLE_COMPATIBILITY_RULES = {
  table: "equal",
  columns: "registerColumns",
  key: "equal",
} as const satisfies Record<keyof RegisterTable, NestedFieldRule>

/** The rules of the fields of a virtual table of a register. */
export const VIRTUAL_TABLE_COMPATIBILITY_RULES = {
  kind: "equal",
  function: "equal",
  rows: "equal",
  parameters: "equal",
  columns: "registerColumns",
  key: "equal",
} as const satisfies Record<keyof VirtualTable, NestedFieldRule>

// Перелік хоста — підмножина переліку застосованого.
const within = (host: readonly string[], applied: readonly string[]) =>
  host.every((column) => applied.includes(column))

/**
 * Контракт об'єкта (те саме правило, що `checkCompatibility`):
 * `kernelHash` рівний, і переліки `objectColumns` хоста — підмножини переліків
 * застосованого; читання — об'єднання звичайного й лінивого, бо зміна `load`
 * — подання, не контракт.
 */
function contractFits(host: RuntimeObject, applied: RuntimeObject): boolean {
  if (host.kernelHash !== applied.kernelHash) return false
  const h = objectColumns(host)
  const a = objectColumns(applied)
  if (!within(h.insert, a.insert) || !within(h.update, a.update)) return false
  if (!within([...h.read, ...h.lazy], [...a.read, ...a.lazy])) return false
  for (const [id, section] of h.tabularSections) {
    const match = a.tabularSections.get(id)
    if (match === undefined) return false
    if (!within(section.insert, match.insert)) return false
    if (!within(section.read, match.read)) return false
  }
  return true
}

// Новий реквізит застосованого без значення в старому хості: `required` —
// `create` старого хоста впав би `23502`, `requiredOnPost` — `post`, а
// `requiredForItem` — `create` елемента довідника з групами.
const optionalForOldHost = (attribute: RuntimeAttribute): boolean =>
  !attribute.required &&
  attribute.requiredOnPost !== true &&
  attribute.requiredForItem !== true

/**
 * Реквізити (чи колонки джерела) хоста — у застосованому за іменем з рівним
 * записом; новий у застосованому допустимий, коли `newFits`.
 */
function attributesFit(
  host: readonly RuntimeAttribute[],
  applied: readonly RuntimeAttribute[],
  newFits: (attribute: RuntimeAttribute) => boolean = optionalForOldHost
): boolean {
  for (const attribute of host) {
    const match = applied.find((a) => a.name === attribute.name)
    if (
      match === undefined ||
      !recordFits(attribute, match, ATTRIBUTE_COMPATIBILITY_RULES)
    ) {
      return false
    }
  }
  return applied.every(
    (attribute) =>
      host.some((h) => h.name === attribute.name) || newFits(attribute)
  )
}

// Колонки регістра — рівність переліку, крім підписів: нова колонка
// застосованого несумісна, бо дріт запиту регістра не несе переліків колонок
// (як `version` об'єкта), і ⊆ тут нічого б не захистило.
const noNewColumn = (): boolean => false

function virtualTablesFit(
  host: readonly VirtualTable[],
  applied: readonly VirtualTable[]
): boolean {
  if (host.length !== applied.length) return false
  return host.every((table) => {
    const match = applied.find((a) => a.kind === table.kind)
    return (
      match !== undefined &&
      recordFits(table, match, VIRTUAL_TABLE_COMPATIBILITY_RULES)
    )
  })
}

function sectionsFit(
  host: readonly RuntimeSection[],
  applied: readonly RuntimeSection[]
): boolean {
  return host.every((section) => {
    const match = applied.find((a) => a.id === section.id)
    return (
      match !== undefined &&
      recordFits(section, match, SECTION_COMPATIBILITY_RULES)
    )
  })
}

function constraintsFit(
  host: readonly RuntimeConstraint[],
  applied: readonly RuntimeConstraint[]
): boolean {
  return host.every((constraint) => {
    const match = applied.find((a) => a.name === constraint.name)
    return match !== undefined && sameValue(constraint, match)
  })
}

// Запис судиться за ключами обох боків: поле, яке має лише один бік, теж
// підпадає під своє правило (типове — рівність).
function recordFits<T extends object>(
  host: T,
  applied: T,
  rules: Readonly<Record<string, NestedFieldRule>>
): boolean {
  const h = host as Record<string, unknown>
  const a = applied as Record<string, unknown>
  const keys = new Set([...Object.keys(h), ...Object.keys(a)])
  for (const key of keys) {
    const rule = rules[key] ?? "equal"
    switch (rule) {
      case "notJudged":
      case "columnLists":
        break
      case "equal":
        if (!sameValue(h[key], a[key])) return false
        break
      case "enumValues":
        if (
          !sameValue(
            withoutLook(h[key] as RuntimeAttribute["enumValues"]),
            withoutLook(a[key] as RuntimeAttribute["enumValues"])
          )
        )
          return false
        break
      case "contract":
        if (!contractFits(host as RuntimeObject, applied as RuntimeObject)) {
          return false
        }
        break
      case "attributes":
        if (
          !attributesFit(
            h[key] as RuntimeAttribute[],
            a[key] as RuntimeAttribute[]
          )
        ) {
          return false
        }
        break
      case "tabularSections":
        if (
          !sectionsFit(h[key] as RuntimeSection[], a[key] as RuntimeSection[])
        ) {
          return false
        }
        break
      case "constraints":
        if (
          !constraintsFit(
            // Регістр без запису обмежень не має.
            (h[key] ?? []) as RuntimeConstraint[],
            (a[key] ?? []) as RuntimeConstraint[]
          )
        ) {
          return false
        }
        break
      case "virtualTables":
        if (
          !virtualTablesFit(h[key] as VirtualTable[], a[key] as VirtualTable[])
        ) {
          return false
        }
        break
      case "registerTable": {
        // Поле є лише з одного боку — джерела різні: запит хоста назвав би
        // таблицю, якої застосований регістр не має.
        const host = h[key] as RegisterTable | undefined
        const applied = a[key] as RegisterTable | undefined
        if (host === undefined && applied === undefined) break
        if (
          host === undefined ||
          applied === undefined ||
          !recordFits(host, applied, REGISTER_TABLE_COMPATIBILITY_RULES)
        ) {
          return false
        }
        break
      }
      case "registerColumns":
        if (
          !attributesFit(
            h[key] as RuntimeAttribute[],
            a[key] as RuntimeAttribute[],
            noNewColumn
          )
        ) {
          return false
        }
        break
    }
  }
  return true
}

const objectFits = (host: RuntimeObject, applied: RuntimeObject): boolean =>
  recordFits(host, applied, OBJECT_COMPATIBILITY_RULES)

/**
 * Judges whether a host built with the `host` runtime catalog may run against
 * a database whose applied runtime catalog is `applied`
 * (`docs/architecture/server-command.md` «Старт рантайму»): every fact the host
 * relies on must hold in the applied catalog; the applied one may have more.
 * Both sides are parsed with `runtimeCatalogSchema`: a side it does not parse
 * is incompatible in the `format` section.
 */
export function judgeCatalogCompatibility(
  host: unknown,
  applied: unknown
): CatalogCompatibility {
  const h = runtimeCatalogSchema.safeParse(host)
  const a = runtimeCatalogSchema.safeParse(applied)
  if (!h.success || !a.success) {
    return { status: "incompatible", section: "format" }
  }
  for (const key of Object.keys(
    CATALOG_COMPATIBILITY_RULES
  ) as (keyof CatalogRules)[]) {
    const mismatch = judgeField(key, h.data, a.data)
    if (mismatch !== undefined) {
      return mismatch.id === undefined
        ? { status: "incompatible", section: key }
        : { status: "incompatible", section: key, id: mismatch.id }
    }
  }
  return { status: "compatible" }
}
