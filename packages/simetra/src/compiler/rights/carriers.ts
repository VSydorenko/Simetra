import {
  KIND_REGISTRY,
  isObjectTable,
  publicationCarriers,
  standardElementId,
  type PhysicalSnapshot,
  type PhysicalTable,
  type Project,
  type ReferenceRole,
  type RightsCarrier,
  type ObjectTable,
} from "simetra/model"
import { mainTableOf, type CarrierContract } from "../contracts"
import { compareStrings, diagnostic, type Diagnostic } from "../diagnostics"
import type { ParsedObject } from "../stages/files"
import type { ResolvedReference } from "../stages/identity"
import {
  carrierCopyName,
  elementColumns,
  fieldForeignKey,
} from "../stages/model"
import { scopeKindOf } from "./facts"
import { must } from "./references"

/**
 * Чи носій прав «в межах скоупу» (`docs/architecture/rights.md` «Обсяг:
 * власність, контейнер, вимір»): фізичний FK поля є складеним, тобто несе
 * скоуп-колонку першою парою, а в проєкті без видів скоупу межі немає й
 * підходить будь-який одиночний `Ref`.
 *
 * `foreignKey` — FK поля виду в знімку (`undefined`, коли поле FK не має), як
 * його знаходить `fieldForeignKey`. Лише для полів виду: поле виду дає
 * одноколонковий FK лише простим посиланням, тож більше однієї колонки
 * однозначно означає складений; FK прийнятої таблиці описує файл, і там цей
 * висновок не тримається. Для прийнятої таблиці (`declared`) правило
 * закрите за побудовою: її колонки не мають `origin.scopeKindId`, тож
 * `fieldForeignKey` знаходить лише одноколонковий FK (у проєкті з видами
 * скоупу — не в межах), а складений не знаходить зовсім (не `Ref`).
 */
export function inScopeTarget(
  foreignKey: Pick<PhysicalTable["foreignKeys"][number], "columns"> | undefined,
  project: Pick<Project, "scopeKinds">
): boolean {
  if (project.scopeKinds.length === 0) return true
  return foreignKey !== undefined && foreignKey.columns.length > 1
}

/** Вхід резолву носія: індекс посилань і фізичний знімок стадії 3. */
export interface CarrierContext {
  references: readonly ResolvedReference[]
  physical: PhysicalSnapshot
  project: Pick<Project, "scopeKinds" | "naming">
  byId: ReadonlyMap<string, ParsedObject>
}

/** Кінцеве поле носія: колонка в таблиці свого об'єкта і що вона означає. */
export interface CarrierField {
  /** Логічне ім'я у файлі. */
  name: string
  /** Фізична колонка в основній таблиці об'єкта поля. */
  column: string
  /** Ключ (`ref`) об'єкта поля: значення — сам рядок, а не посилання. */
  key: boolean
  /** Ціль одиночного `Ref`; у ключа немає. */
  target?: ParsedObject
  /** FK поля в межах скоупу (`inScopeTarget`); у ключа — `true`. */
  inScope: boolean
}

export type CarrierResolution =
  | {
      ok: true
      terminal: { object: ParsedObject; field: CarrierField }
      contract: CarrierContract
    }
  | { ok: false; diagnostic: Diagnostic }

/** Об'єкт, на який вказує кінцеве поле носія: сам власник ключа чи ціль `Ref`. */
export function carrierTarget(terminal: {
  object: ParsedObject
  field: CarrierField
}): ParsedObject {
  return terminal.field.key ? terminal.object : terminal.field.target!
}

/**
 * Резолв носія прав (`docs/architecture/rights.md` «Обсяг: власність,
 * контейнер, вимір») у колонку таблиці об'єкта: рядок — власне поле; шлях —
 * перший крок мусить бути одиночним неполіморфним `Ref` у межах скоупу, бо
 * інакше з'єднання в політиці вийшло б за тенант, а другий — реквізит його
 * цілі. Кінцеве поле — `Ref` або ключ; що саме воно має означати, вирішує
 * правило поля (власність, прив'язка, вимір).
 *
 * `at.pointer` — вказівник носія у файлі, `at.field` — ім'я поля для
 * діагностики невідомого реквізиту, `at.role` — роль першого кроку в індексі
 * (типово `rights.carrier`; мапінг `access` має власну).
 */
export function resolveCarrier(
  object: ParsedObject,
  carrier: RightsCarrier,
  at: { pointer: string; field: string; role?: ReferenceRole },
  ctx: CarrierContext
): CarrierResolution {
  const headRole = at.role ?? "rights.carrier"
  if (typeof carrier === "string") {
    const step = resolveStep(object, object, carrier, at, headRole, ctx)
    if (!step.ok) return step
    return {
      ok: true,
      terminal: { object, field: step.field },
      contract: { column: step.field.column, value: step.field.column },
    }
  }
  const [first, second] = carrier
  const head = resolveStep(
    object,
    object,
    first,
    { pointer: `${at.pointer}/0`, field: at.field },
    headRole,
    ctx
  )
  if (!head.ok) return head
  const firstPointer = `${at.pointer}/0`
  if (head.field.target === undefined) {
    return fail("rights.carrier-not-ref", object, firstPointer, first)
  }
  // Ціль кроку — об'єкт виду: копію шляху поширює тригер на таблиці цілі, а
  // прийнята таблиця платформних тригерів не несе.
  if (KIND_REGISTRY[head.field.target.kind].declared) {
    return fail("rights.carrier-path-adopted", object, firstPointer, first)
  }
  if (!head.field.inScope) {
    return {
      ok: false,
      diagnostic: crossTenant(object, firstPointer, first, ctx.references),
    }
  }
  const target = head.field.target
  const tail = resolveStep(
    object,
    target,
    second,
    { pointer: `${at.pointer}/1`, field: at.field },
    "rights.carrierPath",
    ctx
  )
  if (!tail.ok) return tail
  const table = must(mainTableOf(ctx.physical, must(target.id)))
  return {
    ok: true,
    terminal: { object: target, field: tail.field },
    contract: {
      column: head.field.column,
      value: carrierCopyName(head.field.column, tail.field.column),
      via: {
        objectId: must(target.id),
        table: { schema: table.schema, name: table.name },
        column: tail.field.column,
      },
    },
  }
}

type StepResult =
  { ok: true; field: CarrierField } | { ok: false; diagnostic: Diagnostic }

/**
 * Один крок: ім'я резолвить індекс посилань (роль кроку на його вказівнику),
 * а що це за поле — каже фізичний знімок: одна колонка з FK — одиночний
 * `Ref` (і реквізит, і стандартний, як `createdBy`), ключ — колонка
 * первинного ключа без FK. Поліморфна пара FK не має й двох колонок.
 */
function resolveStep(
  owner: ParsedObject,
  object: ParsedObject,
  name: string,
  at: { pointer: string; field: string },
  role: ReferenceRole,
  ctx: CarrierContext
): StepResult {
  const reference = ctx.references.find(
    (r) =>
      r.from.file === owner.file &&
      r.from.pointer === at.pointer &&
      r.role === role
  )
  if (reference === undefined || object.id === undefined) {
    return {
      ok: false,
      diagnostic: diagnostic(
        "rights.attribute-unknown",
        owner.file,
        at.pointer,
        {
          attribute: name,
          field: at.field,
          // Другий крок шляху називає реквізит цілі, тож і текст — про неї.
          ...(object === owner ? {} : { target: object.name }),
        }
      ),
    }
  }
  // Носій публікації (Р-D1-9) — не посилання, а булева колонка V шапки:
  // приймається лише для поля `publication` і лише як саме ця стандартна
  // колонка, тож власність чи вимір на `published` лишаються `carrier-not-ref`.
  const field =
    at.field === "publication"
      ? publicationField(object, reference.to.id, name, ctx)
      : elementField(object, reference.to.id, name, ctx)
  return field === undefined
    ? fail("rights.carrier-not-ref", owner, at.pointer, name)
    : { ok: true, field }
}

/**
 * Що за поле — елемент `elementId` в основній таблиці об'єкта, за фізичним
 * знімком: одна колонка з FK — одиночний `Ref` (і реквізит, і стандартний, як
 * `createdBy`), ключ — колонка первинного ключа без FK. Поліморфна пара FK не
 * має й двох колонок, тож, як і не-посилання, дає `undefined`.
 *
 * `inScope` виводиться лише для полів виду (`inScopeTarget`): на прийнятій
 * таблиці складений FK з файлу не розпізнається, і поле лишається поза
 * межею скоупу чи не-`Ref` — відмова, а не хибний дозвіл.
 */
export function elementField(
  object: ParsedObject,
  elementId: string,
  name: string,
  ctx: CarrierContext
): CarrierField | undefined {
  const table = must(mainTableOf(ctx.physical, must(object.id)))
  const columns =
    elementColumns(object, table, ctx.project.naming.attributeCase).get(
      elementId
    ) ?? []
  if (columns.length !== 1) return undefined
  const column = columns[0]!
  if (
    table.primaryKey?.columns.length === 1 &&
    table.primaryKey.columns[0] === column
  ) {
    return { name, column, key: true, inScope: true }
  }
  const foreignKey = fieldForeignKey(table, column)
  const target =
    foreignKey === undefined
      ? undefined
      : objectOfTable(foreignKey.references, ctx)
  if (target === undefined) return undefined
  return {
    name,
    column,
    key: false,
    target,
    inScope: inScopeTarget(foreignKey, ctx.project),
  }
}

/**
 * Колонка V шапки як носій публікації: елемент мусить бути стандартною
 * колонкою умови публікації самого об'єкта. Ні ключем, ні `Ref` вона не є, а
 * межа скоупу її не стосується: значення — ознака рядка, не посилання.
 */
function publicationField(
  object: ParsedObject,
  elementId: string,
  name: string,
  ctx: CarrierContext
): CarrierField | undefined {
  const objectId = must(object.id)
  const known = publicationCarriers().some(
    ({ column }) => standardElementId(objectId, column) === elementId
  )
  if (!known) return undefined
  const table = must(mainTableOf(ctx.physical, objectId))
  const columns =
    elementColumns(object, table, ctx.project.naming.attributeCase).get(
      elementId
    ) ?? []
  if (columns.length !== 1) return undefined
  return { name, column: columns[0]!, key: false, inScope: true }
}

/** Об'єкт, чия основна таблиця — ціль FK. */
function objectOfTable(
  references: { schema: string; table: string },
  ctx: CarrierContext
): ParsedObject | undefined {
  const table = ctx.physical.tables.find(
    (t): t is ObjectTable =>
      t.schema === references.schema &&
      t.name === references.table &&
      isObjectTable(t) &&
      t.origin.tabularSectionId === undefined &&
      t.origin.part === undefined
  )
  return table === undefined ? undefined : ctx.byId.get(table.origin.objectId)
}

// --- Граф прив'язок до контейнера (спека прав контейнера §2) ---------------------------------

/** Крок прив'язки: колонка реквізиту `containerBinding` об'єкта та його ціль. */
export interface BindingHop<O> {
  object: O
  column: string
  target: O
}

/**
 * Ланцюжок прив'язки від об'єкта до першого контейнера (спека прав
 * контейнера §2): `hops` — від самого об'єкта до прямо прив'язаного. Невдача
 * — `cycle`, коли об'єкт сам лежить на циклі графа видів; ланцюжок, що лише
 * впирається в цикл чи в неприв'язану ціль нижче, копій не дає, а звітує
 * той, на чиєму кроці помилка, — тож кожна діагностика одна.
 */
export type BindingChain<O> =
  | { ok: true; hops: readonly BindingHop<O>[]; container: O }
  | { ok: false; cycle: boolean }

/**
 * Обхід графа прив'язок (спека прав контейнера §2). Цикл судиться в графі видів, крізь
 * контейнери теж: два контейнери, прив'язані один до одного, — коло, хоч
 * ланцюжок кожного й кінчається на першому контейнері. Сам ланцюжок
 * зупиняється на першому контейнері: роль зовнішнього контейнера не сягає
 * об'єктів, прив'язаних до внутрішнього (§3).
 */
export function bindingChain<O>(
  start: O,
  hopOf: (object: O) => BindingHop<O> | undefined,
  isContainer: (object: O) => boolean
): BindingChain<O> {
  const seen = new Set<O>([start])
  for (let hop = hopOf(start); hop !== undefined; hop = hopOf(hop.target)) {
    if (hop.target === start) return { ok: false, cycle: true }
    // Цикл нижче — не цей вид: його звітують види на ньому.
    if (seen.has(hop.target)) break
    seen.add(hop.target)
  }
  const hops: BindingHop<O>[] = []
  for (let current = start; ;) {
    const hop = hopOf(current)
    if (hop === undefined) return { ok: false, cycle: false }
    hops.push(hop)
    const { target } = hop
    if (isContainer(target)) return { ok: true, hops, container: target }
    if (hops.some((h) => h.object === target)) {
      return { ok: false, cycle: false }
    }
    current = target
  }
}

/**
 * Колонка зі значенням прив'язки об'єкта кроку `index` (спека прав контейнера §2): у прямо
 * прив'язаного — колонка реквізиту, вище — копія, названа колонкою реквізиту
 * й кінцевою колонкою прямої прив'язки, тож ім'я не залежить від глибини.
 */
export function bindingValue(
  hops: readonly BindingHop<unknown>[],
  index: number
): string {
  const direct = hops[hops.length - 1]!
  return index === hops.length - 1
    ? direct.column
    : carrierCopyName(hops[index]!.column, direct.column)
}

/**
 * Ланцюжок прив'язки об'єкта в id — один на компіляцію: його будує стадія 3
 * (`ModelStageResult.bindings`) з індексу посилань і FK своїх таблиць, а
 * стадія 4 й контракт лише читають (спека прав контейнера §2). Друге виведення того самого
 * правила розійшлося б із копіями, які стадія 3 вже поклала.
 */
export type ObjectBinding = BindingChain<string>

/**
 * Ланцюжкові нащадки кожного виду за id (спека прав контейнера §2): вид лежить на ланцюжку
 * нащадка вище за його перший крок. Транзитивне замикання вже записане в
 * кроках ланцюжків стадії 3 — другого обходу графа немає. Контейнер нащадків
 * не має: ланцюжок кінчається на ньому, тож він лише ціль кроку. Нащадки — у
 * порядку id: генератор впорядковує їх за міткою сам.
 */
export function bindingDescendants(
  bindings: ReadonlyMap<string, ObjectBinding>
): Map<string, string[]> {
  const descendants = new Map<string, string[]>()
  for (const [id, binding] of [...bindings].sort(([a], [b]) =>
    compareStrings(a, b)
  )) {
    if (!binding.ok) continue
    for (const hop of binding.hops.slice(1)) {
      descendants.set(hop.object, [...(descendants.get(hop.object) ?? []), id])
    }
  }
  return descendants
}

/**
 * Прив'язка об'єкта в контракті: контейнер — кінцевий, носій — колонка
 * реквізиту, а в ланцюжку — копія зі значенням прив'язки цілі (`via`); з
 * фізичного знімка — лише ім'я основної таблиці цілі. `undefined` — ланцюжок
 * не дійшов до контейнера; це звітує стадія 4.
 */
export function bindingContract(
  binding: ObjectBinding | undefined,
  physical: PhysicalSnapshot
): { containerId: string; carrier: CarrierContract } | undefined {
  if (binding === undefined || !binding.ok) return undefined
  const { hops } = binding
  const [first] = hops
  const carrier: CarrierContract = {
    column: first!.column,
    value: bindingValue(hops, 0),
  }
  if (hops.length > 1) {
    const table = must(mainTableOf(physical, first!.target))
    carrier.via = {
      objectId: first!.target,
      table: { schema: table.schema, name: table.name },
      column: bindingValue(hops, 1),
    }
  }
  return { containerId: binding.container, carrier }
}

/**
 * Носій виходить за межі скоупу. Нескоуплений об'єкт тенанта не має, тож
 * текст тоді називає не «вихід за тенант», а те, що посилання не тримається
 * межі скоупу: виправлення інше — скоупити об'єкт.
 */
export function crossTenant(
  object: ParsedObject,
  pointer: string,
  attribute: string,
  references: readonly ResolvedReference[]
): Diagnostic {
  return diagnostic("rights.carrier-cross-tenant", object.file, pointer, {
    attribute,
    ...(scopeKindOf(object, references) === undefined
      ? { host: "unscoped" }
      : {}),
  })
}

function fail(
  code: "rights.carrier-not-ref" | "rights.carrier-path-adopted",
  object: ParsedObject,
  pointer: string,
  attribute: string
): { ok: false; diagnostic: Diagnostic } {
  return {
    ok: false,
    diagnostic: diagnostic(code, object.file, pointer, { attribute }),
  }
}
