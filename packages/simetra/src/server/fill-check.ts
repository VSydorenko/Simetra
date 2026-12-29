import {
  FILL_REQUIRED,
  FILL_REQUIRED_ON_POST,
  isAttributeEmpty,
  isFilledByDatabase,
  isPlainObject,
  type Draft,
  type LogicalRow,
  type ObjectModule,
  type Problem,
  type RuntimeAttribute,
  type RuntimeObject,
  type RuntimeSection,
} from "simetra/model"
import { isFolder, rowKey, type ObjectState } from "./candidate"
import type { TransactionHandle } from "./db-transaction"
import { callFillCheck, hookError, type HookPhase } from "./hook-context"
import { problemOf, rejection } from "./problems"
import type { RowOperation } from "./values"

/*
 * Крок перед ядром: усе, чого бракує об'єкту, одним переліком — порожні
 * реквізити й причини `fillCheck`. Ядра й `CHECK` судять тією самою умовою
 * порожнього й лишаються сторожем.
 */

type RowAction = "create" | "update" | "post"

/** Що судять у рядку: дія над ним, чи його проводять і чи це група. */
interface Judged {
  action: RowAction
  forPosting: boolean
  folder: boolean
  /** Порожнє вже лежить у базі, і цей запис його не чіпав. */
  kept?: boolean
}

/**
 * Правило, якому не відповідає порожній реквізит; `undefined` — реквізит
 * непорожній, його ніхто не вимагає або заповнить база.
 */
function lackOf(
  attribute: RuntimeAttribute,
  row: LogicalRow,
  { action, forPosting, folder, kept = false }: Judged
): string | undefined {
  const { name, required, requiredForItem, requiredOnPost } = attribute
  const code =
    // Проведення значень не міняє, тож про обов'язкове питають лише запис; а
    // запис відповідає за те, що дав сам: інакше старий рядок із порожнім не
    // зберігся б, хоч міняють у ньому інше. Проведення судить увесь документ.
    action !== "post" &&
    !kept &&
    (required || (requiredForItem === true && !folder))
      ? FILL_REQUIRED
      : forPosting && requiredOnPost === true
        ? FILL_REQUIRED_ON_POST
        : undefined
  return code !== undefined &&
    isAttributeEmpty(attribute, row[name]) &&
    !isFilledByDatabase(attribute, action, Object.hasOwn(row, name))
    ? code
    : undefined
}

/** Реквізити, які може вимагати рядок ТЧ: лише ті, що запис уміє назвати. */
const cellsOf = (section: RuntimeSection, forPosting: boolean) =>
  section.attributes.filter(
    (a) =>
      a.insert &&
      (a.required ||
        a.requiredForItem === true ||
        (forPosting && a.requiredOnPost === true))
  )

/**
 * Реквізити шапки, які судить крок. Носія скоупу немає: без нього право судити
 * ні над чим, тож про нього каже вхід, а після хука — ядро.
 */
const headerOf = (object: RuntimeObject, action: RowAction) =>
  object.attributes.filter(
    (a) => a.column !== object.scopeColumn && (action !== "create" || a.insert)
  )

/**
 * Чи може вхід сам лишити обов'язкове порожнім. Лише тоді фаза без коду
 * застосунку починається із замка чи допуску: під ним відомі збережені клітинки
 * й те, чи рядок — група. Вдалий запис із форми підозри не дає.
 */
export function mayLack(
  object: RuntimeObject,
  op: RowOperation & { action: "create" | "update" },
  forPosting: boolean
): boolean {
  const { action, values = {}, tabularSections = {} } = op
  const folder = isFolder(object, values)
  const lacks = (row: LogicalRow, attributes: readonly RuntimeAttribute[]) =>
    attributes.some(
      (a) =>
        lackOf(a, row, { action: "create", forPosting, folder }) !== undefined
    )
  const header = headerOf(object, action).filter(
    // Чого зміна не назвала, те лишається збереженим.
    ({ name }) => action === "create" || Object.hasOwn(values, name)
  )
  return (
    lacks(values, header) ||
    object.tabularSections.some((section) => {
      const cells = cellsOf(section, forPosting)
      return (
        cells.length > 0 &&
        (tabularSections[section.name] ?? []).some((line) => lacks(line, cells))
      )
    })
  )
}

/** Чи вимагає проведення бодай одного реквізиту документа. */
export const requiresOnPost = (object: RuntimeObject): boolean =>
  [object, ...object.tabularSections].some(({ attributes }) =>
    attributes.some((a) => a.requiredOnPost === true)
  )

/** Що судить крок: операція, її чернетка після хука й стан під замком. */
export interface FillCheckInput {
  module: ObjectModule<object> | undefined
  phase: HookPhase
  draft: Draft<object>
  candidate: ObjectState
  stored: ObjectState | undefined
  forPosting: boolean
  /** Чи збережені рядки — ті, які бачив клієнт: версія під замком та сама. */
  sameVersion: boolean
  /** `false` — членство творця: його порожні реквізити називає ядро кореня. */
  platform: boolean
}

/** Місце проблеми; `row` — позиція рядка в кандидаті. */
interface Place {
  attribute?: string
  section?: { section: RuntimeSection; row?: number }
}

interface Found {
  problem: Problem
  place?: Place
}

const pathOf = ({ attribute, section }: Place): string =>
  section === undefined
    ? attribute!
    : [section.section.name, section.row, attribute]
        .filter((part) => part !== undefined)
        .join(".")

/**
 * Рядки ТЧ лише для лічби й ключів: позиції ті самі, що в кандидаті, а
 * надіслана ТЧ збереженого не читає.
 */
const positionsOf = async (
  { draft, stored }: FillCheckInput,
  section: RuntimeSection
): Promise<readonly LogicalRow[]> =>
  draft.tabularSections?.[section.name] ?? (await stored?.rows(section)) ?? []

/** Рядки ТЧ кандидата й те, які з них уже є в базі. */
async function linesOf(
  { phase: { op }, draft, candidate, stored }: FillCheckInput,
  section: RuntimeSection,
  cells: readonly RuntimeAttribute[],
  forPosting: boolean
): Promise<{
  lines: readonly LogicalRow[]
  isNew: (l: LogicalRow) => boolean
}> {
  const sent = draft.tabularSections?.[section.name]
  const always = () => true
  if (stored === undefined || op.action === "create")
    return {
      lines: sent === undefined ? [] : await candidate.rows(section),
      isNew: always,
    }
  // Збережене читають, лише коли клітинки, яку судять, рядок не назвав: наявний
  // рядок міг мати її, а новий — ні.
  const unknown = (line: LogicalRow) =>
    cells.some(
      (a) =>
        !Object.hasOwn(line, a.name) &&
        ((forPosting && a.requiredOnPost === true) ||
          !isFilledByDatabase(a, "create", false))
    )
  if (sent !== undefined && !(sent as LogicalRow[]).some(unknown))
    return { lines: sent, isNew: always }
  const known = new Set(
    (await stored.rows(section)).map((line) => rowKey(section, line))
  )
  return {
    lines: await candidate.rows(section),
    isNew: (line) => !known.has(rowKey(section, line)),
  }
}

/**
 * Чи порожнє в шапці лишилось від збереженого рядка. Чернетка хука не доводить,
 * що реквізит змінено: хук повертає з `candidate.values` і те, чого не міняв,
 * тож порожнє поверх порожнього судять, лише коли його назвав сам вхід.
 */
function keptEmpty(
  { phase: { op }, draft, stored }: FillCheckInput,
  attribute: RuntimeAttribute
): boolean {
  if (op.action !== "update" || stored === undefined) return false
  const { name } = attribute
  if (!Object.hasOwn(draft.values ?? {}, name)) return true
  return (
    !Object.hasOwn(op.values ?? {}, name) &&
    isAttributeEmpty(attribute, stored.values[name])
  )
}

/** Порожні реквізити: шапка, далі ТЧ, за порядком каталогу. */
async function emptyOnes(input: FillCheckInput): Promise<Found[]> {
  const { phase, draft, candidate, forPosting } = input
  const { object, op } = phase
  const action = op.action as RowAction
  const { values } = candidate
  const folder = isFolder(object, values)
  const found: Found[] = []
  for (const attribute of headerOf(object, action)) {
    const code = lackOf(attribute, values, {
      action,
      forPosting,
      folder,
      kept: keptEmpty(input, attribute),
    })
    if (code !== undefined)
      found.push({ problem: { code }, place: { attribute: attribute.name } })
  }
  // Рядків група не має: про надіслані каже ядро.
  if (folder) return found
  for (const section of object.tabularSections) {
    const cells = cellsOf(section, forPosting)
    const sent = draft.tabularSections?.[section.name]
    // Збережені рядки цікавлять лише проведення: решту судив запис.
    const asked =
      sent === undefined
        ? forPosting &&
          action !== "create" &&
          cells.some((a) => a.requiredOnPost === true)
        : sent.length > 0
    if (cells.length === 0 || !asked) continue
    const { lines, isNew } = await linesOf(input, section, cells, forPosting)
    for (const [row, line] of lines.entries()) {
      const fresh = action !== "post" && isNew(line)
      for (const attribute of cells) {
        const code = lackOf(attribute, line, {
          action: fresh ? "create" : action,
          forPosting,
          folder,
        })
        if (code !== undefined)
          found.push({
            problem: { code },
            place: { attribute: attribute.name, section: { section, row } },
          })
      }
    }
  }
  return found
}

const ROW = /^(?:0|[1-9]\d*)$/

/** Місце за шляхом застосунку; `undefined` — в об'єкті такого немає. */
function placeAt(object: RuntimeObject, path: string): Place | undefined {
  const [head, row, name, ...rest] = path.split(".")
  if (row === undefined) {
    if (object.attributes.some((a) => a.name === head))
      return { attribute: head! }
    const section = object.tabularSections.find((s) => s.name === head)
    return section === undefined ? undefined : { section: { section } }
  }
  const section = object.tabularSections.find((s) => s.name === head)
  if (
    section === undefined ||
    rest.length > 0 ||
    !ROW.test(row) ||
    !section.attributes.some((a) => a.name === name)
  )
    return undefined
  return { attribute: name!, section: { section, row: Number(row) } }
}

/**
 * Перелік `fillCheck`, кожна причина — перевірена копія. Хибна відповідь — дефект
 * хука, а не «проблем немає»: інакше документ провели б повз правило.
 */
async function givenOnes(
  tx: TransactionHandle,
  input: FillCheckInput
): Promise<Found[]> {
  const { module, phase, candidate, stored, forPosting } = input
  if (module?.fillCheck === undefined) return []
  const hook = module.fillCheck.bind(module)
  const { object } = phase
  const returned: unknown = await callFillCheck(
    tx,
    phase,
    { candidate, ...(stored === undefined ? {} : { stored }) },
    (args) => hook({ ...args, forPosting })
  )
  const refuse = (error: unknown): never => {
    throw tx.close({ code: "command.internal" }, hookError(phase, error))
  }
  const defect = (what: string): never =>
    refuse(
      new Error(
        `fill-check-result: fillCheck of ${object.kind}.${object.name} ${what}`
      )
    )
  let raw: { code: unknown; path: unknown; message: unknown; extra: string[] }[]
  try {
    if (!Array.isArray(returned))
      return defect(
        "returned no array. The result is the list of problems. Return [] when nothing is missing."
      )
    // Одне читання: геттер, що відповів би вдруге інакше, перевірки не обійде.
    raw = Array.from(returned as unknown[], (one) => {
      if (!isPlainObject(one))
        return {
          code: undefined,
          path: undefined,
          message: undefined,
          extra: [],
        }
      const { code, path, message, ...rest } = one
      return { code, path, message, extra: Object.keys(rest) }
    })
  } catch (error) {
    if (tx.terminal !== undefined) throw error
    // Геттер чи `Proxy` у відповіді хука.
    return refuse(error)
  }
  const found: Found[] = []
  for (const [i, { extra, ...one }] of raw.entries()) {
    if (extra.length > 0)
      defect(
        `returned the key ${extra[0]} in problem ${i}. A problem is { code, path?, message? }. Remove ${extra[0]}.`
      )
    let problem: ReturnType<typeof problemOf>
    try {
      problem = problemOf(one)
    } catch (error) {
      return refuse(error)
    }
    if ("defect" in problem)
      return defect(`${problem.text} It is problem ${i}.`)
    const { path } = problem
    if (path === undefined) {
      found.push({ problem })
      continue
    }
    const place = placeAt(object, path)
    if (place === undefined)
      return defect(
        `returned the path ${path} in problem ${i}, which the object does not have. ` +
          "A path is an attribute, a tabular section or a cell: <section>.<position from zero>.<attribute>. " +
          "Correct the path, or omit it when the problem is about the whole object."
      )
    const { section, row } = place.section ?? {}
    if (
      section !== undefined &&
      row !== undefined &&
      row >= (await positionsOf(input, section)).length
    )
      return defect(
        `returned the row ${row} of ${section.name} in problem ${i}, which the candidate does not have. ` +
          `The number is the position from zero in candidate.rows("${section.name}"). ` +
          "Take it from the array you check."
      )
    found.push({ problem, place })
  }
  return found
}

/**
 * Номери рядків для людини: за ключем серед надісланих, бо `beforeWrite` міг
 * переставити чи додати рядки. ТЧ не надіслано — серед збережених, і лише тієї
 * версії, яку бачив клієнт: інакше номер вказав би на чужий рядок. Рядка там
 * немає — проблема всієї ТЧ.
 */
function rowFinder(input: FillCheckInput) {
  const { phase, stored, sameVersion } = input
  const { op } = phase
  const seen = new Map<string, Promise<ReadonlyMap<string, number>>>()
  const shownOf = async (section: RuntimeSection) => {
    const sent =
      op.action === "create" || op.action === "update"
        ? op.tabularSections?.[section.name]
        : undefined
    const lines = sent ?? (sameVersion ? await stored?.rows(section) : [])
    return new Map(lines?.map((line, i) => [rowKey(section, line), i]))
  }
  return async (section: RuntimeSection, row: number) => {
    const shown = seen.get(section.name) ?? shownOf(section)
    seen.set(section.name, shown)
    const line = (await positionsOf(input, section))[row]!
    return (await shown).get(rowKey(section, line))
  }
}

/** Відмовляє, коли об'єктові чогось бракує; інакше фаза йде в ядро. */
export async function checkFilled(
  tx: TransactionHandle,
  input: FillCheckInput
): Promise<void> {
  const { phase, platform } = input
  const empty = platform ? await emptyOnes(input) : []
  const given = await givenOnes(tx, input)
  // Слова застосунку про те саме місце точніші за «обов'язкове».
  const worded = new Set(
    given.flatMap(({ problem, place }) =>
      problem.message === undefined || place === undefined ? [] : pathOf(place)
    )
  )
  const found = [
    ...empty.filter(({ place }) => !worded.has(pathOf(place!))),
    ...given,
  ]
  if (found.length === 0) return
  const rowOf = rowFinder(input)
  const problems: Problem[] = []
  for (const { problem, place } of found) {
    const { section, row } = place?.section ?? {}
    if (section === undefined || row === undefined) {
      problems.push(
        place === undefined ? problem : { ...problem, path: pathOf(place) }
      )
      continue
    }
    const shown = await rowOf(section, row)
    problems.push({
      ...problem,
      path:
        shown === undefined
          ? section.name
          : pathOf({ ...place, section: { section, row: shown } }),
    })
  }
  tx.abort(rejection(phase.object, phase.op.action, problems))
}
