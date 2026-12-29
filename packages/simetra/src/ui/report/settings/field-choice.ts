import {
  attributeGroupable,
  reportFieldRef,
  parseStandardElementId,
  standardElementId,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type MetadataRef,
  type ReportFields,
  type ReportPath,
  type ReportPeriodStep,
  type ReportStandardField,
} from "simetra/model"
import type { ReportOf } from "../report-fields"
import type { StructureField } from "./structure"

/*
 * Поля, з яких людина складає звіт: виміри регістра й далі реквізити того, на що
 * вони посилаються. Усе є в каталозі клієнта, запиту немає; дітей рахують лише
 * для розгорнутого поля, тож кола посилань не шкодять.
 */

const WAY = "/"

/** One line of the choice of a field. */
export interface FieldChoice {
  /** The place in the tree: the ids of the way, or the standard field. */
  readonly key: string
  readonly title: string
  /**
   * The titles of the way with its own at the end: «Client», «Country». A field
   * the report declares starts it anew, as `fieldTitle` does.
   */
  readonly way: readonly string[]
  /** What else the search finds it by: what stands above a declared field. */
  readonly also?: string | undefined
  /** What the report takes; none for the period without a step. */
  readonly field?: StructureField | undefined
  readonly standard?: ReportStandardField | undefined
  /** What stands behind it; none for a standard field. */
  readonly attribute?: CatalogEntryAttribute | undefined
  /** Whether there is something inside; the period opens its steps. */
  readonly isOpenable: boolean
  /** The code of the application works the value out: the choice marks it. */
  readonly isComputed?: true
}

/** Whether the field is an attribute behind a reference, not a dimension itself. */
export const isThrough = ({ key }: Pick<FieldChoice, "key">) =>
  key.includes(WAY)

export interface FieldChoiceOptions extends ReportOf {
  /** `reportColumns` of the report. */
  readonly columns: ReportFields<CatalogEntryAttribute>
  /** The most names in a way, the dimension among them. */
  readonly depth: number
  /** Whether the person may read any record of the object. */
  isReadable(this: void, object: Pick<CatalogEntry, "id">): boolean
  /** Whether a report may name the document. */
  readonly hasRecorder: boolean
  /** `of` — what the attribute belongs to; none — the report declares the field. */
  titleOf(
    this: void,
    element: Pick<CatalogEntryAttribute, "name" | "title">,
    of?: MetadataRef
  ): string
  /** The words for the standard fields and the steps of the period. */
  wordOf(
    this: void,
    standard: ReportStandardField,
    step?: ReportPeriodStep
  ): string
}

export interface FieldChoices {
  readonly roots: readonly FieldChoice[]
  childrenOf(this: void, choice: FieldChoice): readonly FieldChoice[]
  /**
   * The line of a field of the settings. None — a step of its way is not in the
   * catalog or not for this person: nothing about it is said.
   */
  find(this: void, field: StructureField): FieldChoice | undefined
}

// Місяць — найчастіший, день — найрідший: порядок макета.
const STEPS: readonly ReportPeriodStep[] = ["month", "quarter", "year", "day"]
// Чим запис називають — спершу, що про нього веде система, — наприкінці.
const FIRST: readonly string[] = ["code", "number", "date", "description"]
const LAST: readonly string[] = ["deletionMark", "createdAt", "updatedAt"]

export function fieldChoices(options: FieldChoiceOptions): FieldChoices {
  const { report, catalog, columns, depth, hasRecorder } = options
  const { titleOf, wordOf } = options
  const register = catalog.registerById.get(report.sources[0]!.register)
  /** Оголошене поле, що йде тими самими кроками. */
  const declaredAt = (key: string) => {
    const ref = reportFieldRef(report, key)
    return report.fields.find(({ id }) => id === ref)
  }
  const standard = (logicalName: ReportStandardField) =>
    standardElementId(report.id, { logicalName })
  const targetOf = ({ ref }: CatalogEntryAttribute) =>
    ref === undefined ? undefined : catalog.byId.get(ref.object)

  const choice = (
    ids: readonly string[],
    attribute: CatalogEntryAttribute,
    of: MetadataRef,
    parent?: FieldChoice
  ): FieldChoice => {
    const key = ids.join(WAY)
    const own = declaredAt(key)
    const title = own === undefined ? titleOf(attribute, of) : titleOf(own)
    const { way = [], also } = parent ?? {}
    const target = targetOf(attribute)
    return {
      ...{ key, title, attribute },
      ...(own === undefined
        ? { way: [...way, title], also }
        : { way: [title], also: [also, ...way].join(" ").trim() }),
      // Назване розробником поле пишуть його `id`: перейменування й заміну
      // оголошення звіт тоді знає.
      field: { field: own?.id ?? key },
      // Поле з коду — не крок шляху: під межею глибини воно теж видне.
      isOpenable:
        target !== undefined &&
        options.isReadable(target) &&
        ((ids.length < depth &&
          target.attributes.some((one) => isOffered(one))) ||
          computedAt(key).length > 0),
    }
  }
  /** Реквізит, який можна взяти: групується, не службовий, ціль людина читає. */
  function isOffered(attribute: CatalogEntryAttribute): boolean {
    if (attribute.id === undefined || attribute.service === true) return false
    if (!attributeGroupable(attribute)) return false
    return isTargetReadable(attribute)
  }
  function isTargetReadable(attribute: CatalogEntryAttribute): boolean {
    const target = targetOf(attribute)
    return target === undefined || options.isReadable(target)
  }
  /** Поля, які рахує код для об'єкта на місці `key`, у порядку оголошення. */
  function computedAt(key: string) {
    return report.fields.flatMap((field) => {
      if (!("computed" in field) || field.computed.of !== key) return []
      const attribute = columns.get(field.id)
      return attribute !== undefined && isTargetReadable(attribute)
        ? [{ field, attribute }]
        : []
    })
  }
  const computedIn = (parent: FieldChoice): readonly FieldChoice[] =>
    !parent.isOpenable
      ? []
      : computedAt(parent.key).map(({ field, attribute }) => {
          const title = titleOf(field)
          return {
            // Ключ під об'єктом, як у реквізиту: значення стоїть за посиланням.
            ...{ key: `${parent.key}${WAY}${field.id}`, title, attribute },
            ...{ way: [...parent.way, title], also: parent.also },
            ...{ field: { field: field.id }, isOpenable: false },
            isComputed: true,
          }
        })

  const period: FieldChoice = {
    ...{ key: standard("period"), title: wordOf("period"), isOpenable: true },
    ...{ way: [wordOf("period")], standard: "period" },
  }
  const recorder: FieldChoice = {
    ...{ key: standard("recorder"), title: wordOf("recorder") },
    ...{ way: [wordOf("recorder")], isOpenable: false },
    ...{ field: { field: standard("recorder") }, standard: "recorder" },
  }
  const roots: readonly FieldChoice[] = [
    period,
    // Вимір лишається й тоді, коли його цілі людина не читає: числа вона бачить.
    ...(register?.fields ?? []).flatMap((attribute) =>
      attribute.role !== "dimension" ||
      attribute.id === undefined ||
      attribute.service === true ||
      !attributeGroupable(attribute)
        ? []
        : [choice([attribute.id], attribute, register!)]
    ),
    ...(hasRecorder ? [recorder] : []),
  ]
  /** Кроки періоду чи реквізити за посиланням, і ті, яких вибір не пропонує. */
  const insideOf = (parent: FieldChoice): readonly FieldChoice[] => {
    if (!parent.isOpenable) return []
    if (parent.key === period.key)
      return STEPS.map((step) => {
        const title = wordOf("period", step)
        return {
          ...{ key: `${period.key}:${step}`, title, way: [title] },
          ...{ field: { field: period.key, step }, isOpenable: false },
          ...{ standard: "period" as const, also: period.title },
        }
      })
    const ids = parent.key.split(WAY)
    if (ids.length >= depth) return []
    const target = targetOf(parent.attribute!)!
    return target.attributes.flatMap((attribute) =>
      isOffered(attribute)
        ? [choice([...ids, attribute.id!], attribute, target, parent)]
        : []
    )
  }
  const childrenOf = (parent: FieldChoice): readonly FieldChoice[] => {
    const inside = insideOf(parent)
    if (parent.key === period.key) return inside
    const placed = inside.flatMap((one) => {
      const name = parseStandardElementId(one.attribute!.id!)?.name ?? ""
      // Ім'я наперед визначеного — слово розробника; назване ним поле лишається.
      return name === "predefinedName" && declaredAt(one.key) === undefined
        ? []
        : [{ one, at: FIRST.indexOf(name), last: LAST.indexOf(name) }]
    })
    const rank = ({ at, last }: (typeof placed)[number]) =>
      at >= 0 ? at : FIRST.length + 1 + last
    return [
      ...placed.sort((a, b) => rank(a) - rank(b)).map(({ one }) => one),
      ...computedIn(parent),
    ]
  }
  /** Рядок за кроками шляху, вимір серед них. */
  const walk = (ids: readonly string[], field: string) => {
    let found = roots.find(({ key }) => key === ids[0] || key === field)
    for (let i = 2; found !== undefined && i <= ids.length; i++) {
      const key = ids.slice(0, i).join(WAY)
      found = insideOf(found).find((one) => one.key === key)
    }
    return found
  }
  const idsOf = ({
    root,
    steps,
  }: ReportPath<CatalogEntryAttribute>): string[] => [
    root.id!,
    ...steps.map((one) => one.attribute.id!),
  ]
  return {
    roots,
    childrenOf,
    find({ field, step }) {
      if (step !== undefined)
        return insideOf(period).find((one) => one.field?.step === step)
      const path = columns.path(field)
      if ("of" in path) {
        const owner = walk(idsOf(path.of), field)
        return (
          owner && computedIn(owner).find((one) => one.field!.field === field)
        )
      }
      // Документ шляху не має, а зветься своїм `id`.
      return walk(
        "refused" in path || path.root.id === undefined ? [field] : idsOf(path),
        field
      )
    },
  }
}

export interface FieldSearch {
  readonly found: readonly FieldChoice[]
  /**
   * `found` — there are more than shown; `depth` — not every level was looked
   * through, and this many were; none — everything a report takes was.
   */
  readonly stop?:
    { readonly by: "found" } | { readonly by: "depth"; readonly levels: number }
}

const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .split(/[\s.]+/)
    .filter((word) => word !== "")

/**
 * The fields whose way has every word of the text, the shortest ways first.
 * `visits` bounds the walk: the ways of a catalog with circles of references are
 * countless.
 */
export function searchFields(
  { roots, childrenOf }: FieldChoices,
  text: string,
  { limit = 60, visits = 20_000 } = {}
): FieldSearch {
  const words = wordsOf(text)
  const found: FieldChoice[] = []
  if (words.length === 0) return { found }
  let level: readonly FieldChoice[] = roots
  let left = visits
  // Рівень за рівнем: коротший шлях — перший, а межа каже про цілі рівні.
  for (let levels = 0; level.length > 0; levels++) {
    if (level.length > left) return { found, stop: { by: "depth", levels } }
    left -= level.length
    for (const one of level) {
      if (one.field === undefined) continue
      const way = [one.also, ...one.way].join(" ").toLowerCase()
      if (!words.every((word) => way.includes(word))) continue
      if (found.length === limit) return { found, stop: { by: "found" } }
      found.push(one)
    }
    const next: FieldChoice[] = []
    for (const one of level) {
      for (const child of childrenOf(one)) next.push(child)
      // Наступний рівень уже не обійти: далі будувати його марно.
      if (next.length > left) break
    }
    level = next
  }
  return { found }
}
