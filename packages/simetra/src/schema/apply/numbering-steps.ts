import { z } from "zod"
import {
  NUMBER_COUNTERS,
  NUMBERS,
  canonicalize,
  numberedTables,
  numeratorSeed,
  registryDelete,
  registryInsert,
  registrySourceOf,
  type CompiledModel,
  type NumberingTable,
} from "simetra/compiler"
import type { CatalogModel } from "simetra/model"
import { stepId, type PlanStep } from "./steps"
import { tableKey } from "./table-key"

/**
 * Кроки плану застосування для нумерації (`docs/architecture/numbering.md`
 * «План застосування»): наповнення реєстру номерів наявними рядками й засів
 * лічильника. Без них об'єкт, що отримав нумерацію чи змінив її контракт, мав
 * би рядки поза реєстром: унікальність не діяла б, а лічильник, нижчий за
 * наявні номери, віддавав би зайняті. SQL — ті самі фрагменти T1, що в разовому
 * SQL обслуговування (`schema/numbering-maintenance.ts`): другої копії вибірки
 * реєстру немає.
 */

/** Стара колонка періоду номера: знімається цим планом разом з `UNIQUE` шапки. */
const LEGACY_PERIOD_COLUMN = "number_period"

// Знімок marker пише платформа (`canonicalSnapshot`): читаємо лише контракти
// нумерації й пояс проєкту; решта знімка тут не потрібна. Запис контракту
// без `numeratorId` — знімок стану без нумерації: «запису немає».
const appliedSchema = z.object({
  project: z.looseObject({ timezone: z.string().optional() }).optional(),
  contracts: z
    .looseObject({
      numbering: z.array(z.looseObject({ objectId: z.string() })).optional(),
    })
    .optional(),
})

/** Нумерація зі знімка marker: контракти за id об'єкта й пояс, яким рахували період. */
export interface AppliedNumbering {
  contracts: ReadonlyMap<string, Record<string, unknown>>
  timezone: string | undefined
}

/** Знімок marker у форму для кроків нумерації; не канонічна форма — помилка платформи. */
export function appliedNumbering(snapshot: unknown): AppliedNumbering {
  const parsed = appliedSchema.safeParse(snapshot)
  if (!parsed.success)
    throw new Error(
      `marker snapshot does not have the canonical form: ${parsed.error.message}`
    )
  const contracts = new Map<string, Record<string, unknown>>()
  for (const entry of parsed.data.contracts?.numbering ?? [])
    if (typeof entry.numeratorId === "string")
      contracts.set(entry.objectId, entry)
  return { contracts, timezone: parsed.data.project?.timezone }
}

const findTable = (catalog: Pick<CatalogModel, "tables">, key: string) =>
  catalog.tables.find((t) => tableKey(t.schema, t.name) === key)

/**
 * Об'єкти з нумерацією, чия основна таблиця втрачає в цьому плані `UNIQUE`
 * шапки за номером чи колонку `number_period`: різниця живої цілі й бажаної
 * моделі, тобто саме те, що знімає блок двигуна. Реєстр таких об'єктів
 * перебудовується безумовно (нумерація «План застосування»): база зі стану до
 * цього блоку має рядки поза реєстром, а контракт міг не змінитися.
 */
export function legacyNumberingDrops(
  model: Pick<CompiledModel, "physical" | "contracts" | "objects">,
  source: Pick<CatalogModel, "tables">,
  desired: Pick<CatalogModel, "tables">
): Set<string> {
  const dropped = new Set<string>()
  for (const entry of numberedTables(
    model.physical,
    model.contracts.numbering,
    model.objects
  )) {
    const key = tableKey(entry.table.schema, entry.table.name)
    const was = findTable(source, key)
    const will = findTable(desired, key)
    if (was === undefined) continue
    const number = entry.columns.number
    const hasUnique = (t: Pick<CatalogModel["tables"][number], "uniques">) =>
      t.uniques.some((u) => u.columns.includes(number))
    const hasPeriod = (t: Pick<CatalogModel["tables"][number], "columns">) =>
      t.columns.some((c) => c.name === LEGACY_PERIOD_COLUMN)
    if (
      (hasUnique(was) && (will === undefined || !hasUnique(will))) ||
      (hasPeriod(was) && (will === undefined || !hasPeriod(will)))
    )
      dropped.add(entry.contract.objectId)
  }
  return dropped
}

/**
 * Таблиці (`tableKey`) з тригером призначення номера: він є лише за
 * `autonumber`.
 */
export const autonumberedTables = (
  model: Pick<CompiledModel, "physical" | "contracts" | "objects">
): ReadonlySet<string> =>
  new Set(
    numberedTables(model.physical, model.contracts.numbering, model.objects)
      .filter((e) => e.contract.autonumber)
      .map((e) => tableKey(e.table.schema, e.table.name))
  )

export interface NumberingInput {
  model: Pick<CompiledModel, "physical" | "contracts" | "objects" | "project">
  applied: AppliedNumbering | undefined
  promoted: ReadonlySet<string>
  legacyDropped: ReadonlySet<string>
}

/**
 * Об'єкти, чий реєстр план перебудовує: видалити рядки — вибрати з таблиці.
 * Так є, коли запису
 * про нього немає, інше **будь-яке** поле контракту (зокрема `type`: `ALTER
 * TYPE` колонки міняє канонічний текст), об'єкт промотовано, при періодичності
 * не `None` змінився пояс проєкту (період реєстру обчислено за поясом) чи
 * блок двигуна знімає `UNIQUE` шапки або `number_period`. Той самий перелік
 * бере звірка рядків групи: старий рядок реєстру такого об'єкта вже не діє.
 */
export function rebuiltNumbering({
  model,
  applied,
  promoted,
  legacyDropped,
}: NumberingInput): NumberingTable[] {
  const timezoneMoved =
    applied !== undefined && applied.timezone !== model.project.timezone
  return numberedTables(
    model.physical,
    model.contracts.numbering,
    model.objects
  ).filter(({ contract }) => {
    const was = applied?.contracts.get(contract.objectId)
    return (
      was === undefined ||
      canonicalize(was) !== canonicalize(contract) ||
      promoted.has(contract.objectId) ||
      legacyDropped.has(contract.objectId) ||
      (timezoneMoved && contract.periodicity !== "None")
    )
  })
}

/**
 * Кроки нумерації з порівняння бажаних контрактів із marker цілі: реєстр
 * об'єктів `rebuiltNumbering` перебудовується. Об'єкт, що мав
 * нумерацію в marker і не має її тепер, — лише видалення його рядків: таблиці
 * реєстру й лічильника лишаються, тож номери не повторяться. Порядок: усі
 * видалення, усі наповнення, засів кожного зачепленого нумератора — вставка
 * до видалення сусіда дала б хибну відмову індексу, коли номери переходять
 * між об'єктами.
 */
export function numberingSteps(
  input: NumberingInput & { offset: number }
): PlanStep[] {
  const { model, applied } = input
  const rebuilt = rebuiltNumbering(input)
  const current = new Set(model.contracts.numbering.map((c) => c.objectId))
  const removed = [...(applied?.contracts.keys() ?? [])]
    .filter((id) => !current.has(id))
    .sort()

  const numerators = new Map<
    string,
    CompiledModel["contracts"]["numbering"][number]["type"]
  >()
  for (const { contract } of rebuilt)
    numerators.set(contract.numeratorId, contract.type)
  const registry = [
    { schema: NUMBERS.schema, name: NUMBERS.name },
    { schema: NUMBER_COUNTERS.schema, name: NUMBER_COUNTERS.name },
  ]
  const sql: { sql: string; tables: { schema: string; name: string }[] }[] = [
    ...removed.map((id) => ({ sql: registryDelete(id), tables: registry })),
    ...rebuilt.map(({ contract, table }) => ({
      sql: registryDelete(contract.objectId),
      tables: [{ schema: table.schema, name: table.name }, ...registry],
    })),
    ...rebuilt.map((entry) => ({
      sql: registryInsert(registrySourceOf(entry, model.project.timezone)),
      tables: [
        { schema: entry.table.schema, name: entry.table.name },
        ...registry,
      ],
    })),
    ...[...numerators]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, type]) => ({
        sql: numeratorSeed(id, type),
        tables: registry,
      })),
  ]
  return sql.map((s, i): PlanStep => ({
    id: stepId(input.offset + i),
    origin: "numbering",
    sql: s.sql,
    verb: "alter",
    class: "dataStep",
    lockClass: "shareRowExclusive",
    transactionality: "transactional",
    newSegmentBefore: false,
    lockedTables: s.tables,
    produces: [],
    consumes: [],
    destroys: [],
    produced: [],
    destroyed: [],
    consumed: [],
    dataLoss: false,
    rewriteRisk: false,
    guards: [],
  }))
}
