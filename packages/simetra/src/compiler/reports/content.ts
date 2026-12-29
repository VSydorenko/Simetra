import {
  KIND_REGISTRY,
  REPORT_FORMULA_FORMS,
  parseExpression,
  type Attribute,
  type MetadataRef,
  type Report,
  type ReportMeasure,
} from "simetra/model"
import {
  canonicalExpr,
  canonicalize,
  referenceAt,
  referencesByFile,
  targetAt,
  type FileReferences,
} from "../canonical"
import { diagnostic, toPointer, type Diagnostic } from "../diagnostics"
import { readFiles, type FilesStageResult } from "../stages/files"
import { checkIdentity } from "../stages/identity"

// Незмінність змісту під `id` (спека звітів §5.8, ADR-0213): збережений варіант
// людини називає поля й показники за `id`, тож інше число під тим самим `id`
// показалося б під старою назвою. Обидва стани читають стадії 1–2, а не готова
// модель: зламаний сусідній файл не вимикає суду решти звітів.

type Path = (string | number)[]
type Collection = "sources" | "fields" | "measures" | "variants"

/** Елемент звіту на своєму місці; `id` ще немає в щойно доданого. */
interface Item {
  collection: Collection
  at: Path
  id?: string
  name: string
  replaces: readonly string[]
}

interface ReportState {
  id: string
  file: string
  report: Report
  references: FileReferences
  items: Item[]
  /** Що за значення в реквізиті: за `Element:<id>`, як у посиланні. */
  values: ReadonlyMap<string, ValueOf>
}

/** Рід значення: ключ — тип і `id` об'єктів-цілей, текст — для автора. */
interface ValueOf {
  key: string
  text: string
}

function itemsOf(report: Report): Item[] {
  const at = (
    collection: Collection,
    list: readonly { id?: string; name: string; replaces?: string[] }[]
  ) =>
    list.map(({ id, name, replaces }, i): Item => ({
      collection,
      at: [collection, i],
      ...(id === undefined ? {} : { id }),
      name,
      replaces: replaces ?? [],
    }))
  return [
    ...at("sources", report.sources),
    ...at("fields", report.fields),
    ...at("measures", report.measures),
    ...at("variants", report.variants),
  ]
}

function valueOfType(
  type: string,
  isArray: boolean,
  targets: readonly MetadataRef[],
  ids: readonly string[]
): ValueOf {
  const names = targets.map((t) => `${t.kind}.${t.name}`).join(", ")
  return {
    key: canonicalize([type, isArray, [...ids].sort()]),
    text: `${type}${isArray ? "[]" : ""}${names && ` ${names}`}`,
  }
}

/**
 * Значення вимірів і реквізитів, які беруть поля звітів. Реквізит, чия ціль не
 * розв'язалась, пропущено: порівнювати нема з чим.
 */
function valuesOf(
  { objects }: FilesStageResult,
  references: ReadonlyMap<string, FileReferences>
): ReadonlyMap<string, ValueOf> {
  return new Map(
    objects.flatMap(({ kind, file, data }) => {
      // Прийнята таблиця пише посилання інакше й ціллю виміру не буває.
      if (KIND_REGISTRY[kind].declared === true) return []
      const fields = KIND_REGISTRY[kind].columnFields.flatMap((collection) =>
        ((data as Record<string, Attribute[]>)[collection] ?? []).map(
          (attribute, i) => ({ attribute, at: `/${collection}/${i}` })
        )
      )
      return fields.flatMap(({ attribute, at }): [string, ValueOf][] => {
        const { id, type, array, ref, allowedTypes } = attribute
        const targets = [...(ref ? [ref] : []), ...(allowedTypes ?? [])]
        const ids = targets.map((_, n) =>
          targetAt(
            references.get(file) ?? new Map(),
            ref ? `${at}/ref` : `${at}/allowedTypes/${n}`,
            ref ? "attribute.ref" : "attribute.allowedType"
          )
        )
        if (id === undefined || ids.includes(undefined)) return []
        return [
          [
            `Element:${id}`,
            valueOfType(type, array === true, targets, ids as string[]),
          ],
        ]
      })
    })
  )
}

const reportsIn = ({ objects }: FilesStageResult) =>
  objects.filter((object) => KIND_REGISTRY[object.kind].report === true)

function statesOf(stage1: FilesStageResult): ReportState[] {
  const references = referencesByFile(
    checkIdentity(
      stage1.objects,
      stage1.brokenNames,
      stage1.project,
      stage1.functionsFiles
    )
  )
  const values = valuesOf(stage1, references)
  return reportsIn(stage1).flatMap(({ id, file, data }) => {
    if (id === undefined) return []
    const report = data as Report
    return [
      {
        id,
        file,
        report,
        references: references.get(file) ?? new Map(),
        items: itemsOf(report),
        values,
      },
    ]
  })
}

/** Одна складова змісту: ключ порівняння й текст, який автор бачить у файлі. */
interface Part {
  property: string
  at: Path
  /** `undefined` — посилання не розв'язалось: порівнювати нема з чим. */
  key?: string
  text: string
}

type Refs = Pick<ReportState, "references">

/** Ціль посилання цілком: вимір і носій скоупу розрізняє й рід. */
function targetKey(
  { references }: Refs,
  at: Path,
  role: Parameters<typeof referenceAt>[2]
): Pick<Part, "key"> {
  const to = referenceAt(references, toPointer(at), role)?.to
  return to === undefined ? {} : { key: `${to.kind}:${to.id}` }
}

/** Показники формули за порядком і її дерево; `undefined` — не розв'язалась. */
function formulaOf({ references }: Refs, at: Path, text: string) {
  const parsed = parseExpression(text, REPORT_FORMULA_FORMS)
  if (!parsed.ok) return undefined
  const names: string[] = []
  let known = true
  const tree = (withIds: boolean) =>
    canonicalize(
      canonicalExpr(parsed.expr, (role, token) => {
        const id = targetAt(references, toPointer(at), role, token)
        if (id === undefined) known = false
        else if (withIds) names.push(id)
        return withIds ? (id ?? "") : ""
      })
    )
  const key = tree(true)
  return known ? { key, shape: tree(false), names } : undefined
}

function partsOf(state: ReportState, { collection, at }: Item): Part[] {
  const { report } = state
  const index = at[1] as number
  const part = (
    property: string,
    text: string,
    role: Parameters<typeof referenceAt>[2]
  ): Part => ({
    property,
    at: [...at, property],
    text,
    ...targetKey(state, [...at, property], role),
  })
  if (collection === "sources") {
    const { object } = report.sources[index]!
    return [part("object", `${object.kind}.${object.name}`, "report.source")]
  }
  if (collection !== "measures") return []
  const measure = report.measures[index]!
  if ("formula" in measure) {
    const place = [...at, "formula"]
    const key = formulaOf(state, place, measure.formula)?.key
    return [
      {
        property: "formula",
        at: place,
        text: measure.formula,
        ...(key === undefined ? {} : { key }),
      },
    ]
  }
  return [
    part("source", measure.source, "report.measureSource"),
    part("resource", measure.resource, "report.resource"),
    {
      property: "value",
      at: [...at, "value"],
      text: measure.value,
      key: measure.value,
    },
  ]
}

/** Ключ шляху — кожен крок: той самий реквізит іншим шляхом — інше поле. */
function pathKey(
  state: ReportState,
  at: Path,
  names: readonly string[]
): Pick<Part, "key"> {
  const steps = names.map(
    (_, i) =>
      targetKey(
        state,
        [...at, i],
        i === 0 ? "report.dimension" : "report.targetAttribute"
      ).key
  )
  return steps.includes(undefined) ? {} : { key: steps.join(" ") }
}

/** Що поле бере з кожного джерела, за `id` джерела. */
function fromOf(state: ReportState, { at }: Item) {
  const bySource = new Map<string, Part>()
  let known = true
  const { from } = state.report.fields[at[1] as number]!
  for (const [source, name] of Object.entries(from ?? {})) {
    const place = [...at, "from", source]
    const id = targetAt(
      state.references,
      toPointer(place),
      "report.fieldSource"
    )
    if (id === undefined) {
      known = false
      continue
    }
    bySource.set(id, {
      property: "from",
      at: place,
      ...(Array.isArray(name)
        ? { text: name.join("."), ...pathKey(state, place, name) }
        : { text: name, ...targetKey(state, place, "report.dimension") }),
    })
  }
  return { bySource, known }
}

const computedOf = (state: ReportState, { at }: Item) =>
  state.report.fields[at[1] as number]!.computed

/** Значення, яке рахує код: рід — як у реквізиту того самого типу. */
function computedValue(
  state: ReportState,
  { at }: Item,
  { type, ref }: NonNullable<ReturnType<typeof computedOf>>["type"]
): ValueOf | undefined {
  const target =
    ref &&
    targetAt(
      state.references,
      toPointer([...at, "computed", "type", "ref"]),
      "report.computedRef"
    )
  return ref !== undefined && target === undefined
    ? undefined
    : valueOfType(type, false, ref ? [ref] : [], target ? [target] : [])
}

/** Об'єкт і рід значення поля з коду; самого коду компілятор не читає. */
function computedParts(state: ReportState, item: Item): Part[] {
  const computed = computedOf(state, item)!
  const of = [...item.at, "computed", "of"]
  const value = computedValue(state, item, computed.type)
  return [
    {
      property: "computed.of",
      at: of,
      text: computed.of.join("."),
      ...pathKey(state, of, computed.of),
    },
    {
      property: "computed.type",
      at: [...item.at, "computed", "type"],
      text: value?.text ?? computed.type.type,
      ...(value === undefined ? {} : { key: value.key }),
    },
  ]
}

/** Значення поля; носій скоупу — сам свій рід. */
function fieldValue(state: ReportState, item: Item): ValueOf | undefined {
  const computed = computedOf(state, item)
  if (computed !== undefined) return computedValue(state, item, computed.type)
  // Джерело у звіту одне, тож і значення поля одне.
  const [part] = fromOf(state, item).bySource.values()
  if (part?.key === undefined) return undefined
  return part.key.startsWith("ScopeKind:")
    ? { key: part.key, text: `scope ${part.text}` }
    : (state.values.get(part.key.split(" ").at(-1)!) ??
        // Стандартного реквізиту файл не описує: рівний він лише собі.
        (part.key.includes(" ")
          ? { key: part.key.split(" ").at(-1)!, text: part.text }
          : undefined))
}

/**
 * Чому `after` не може стати на місце `old`: інший рід елемента або поле з
 * іншими значеннями. Друге лишило б відбір людини з `id` чужого об'єкта: він
 * нічого не відбирає, і числа мовчки ширші.
 */
function mismatch(
  was: ReportState,
  old: Item,
  now: ReportState,
  after: Item
): { reason: string; was: string; now: string } | undefined {
  if (old.collection !== after.collection) {
    return { reason: "collection", was: old.collection, now: after.collection }
  }
  if (old.collection !== "fields") return undefined
  const before = fieldValue(was, old)
  const current = fieldValue(now, after)
  return before === undefined ||
    current === undefined ||
    before.key === current.key
    ? undefined
    : { reason: "value", was: before.text, now: current.text }
}

const measureKind = (measure: ReportMeasure) =>
  "formula" in measure ? "computed" : "aggregate"

/**
 * Що записати в `replaces` нового елемента: сам старий `id` і все, що він уже
 * замінив. Живе, вже замінене іншим або те, чого `after` замінити не може
 * (`mismatch`), сюди не йде — таку пораду відхилила б перевірка `replaces`. Порожньо — для джерела: воно `replaces` не
 * має.
 */
function adviceOf(
  was: ReportState,
  before: Item,
  now: ReportState,
  after: Item
): string[] {
  if (after.collection !== "fields" && after.collection !== "measures") {
    return []
  }
  const taken = [
    ...now.items.filter((item) => item !== after),
    ...was.items.filter((item) => mismatch(was, item, now, after)),
  ]
  return [
    ...new Set([after.id!, ...before.replaces, ...after.replaces]),
  ].filter(
    (id) => !taken.some((item) => item.id === id || item.replaces.includes(id))
  )
}

/** Зміни змісту одного елемента, що живе в обох станах. */
function contentChanges(
  was: ReportState,
  before: Item,
  now: ReportState,
  after: Item
): Diagnostic[] {
  const advice = adviceOf(was, before, now, after)
  const changed = (
    at: Path,
    params: {
      property: string
      before: string
      after?: string
      component?: string
    }
  ) =>
    diagnostic("report.content-changed", now.file, toPointer(at), {
      name: after.name,
      ...params,
      ...(advice.length === 0 ? {} : { replaces: JSON.stringify(advice) }),
    })
  if (before.collection !== after.collection) {
    return [
      changed(after.at, {
        property: "collection",
        before: before.collection,
        after: after.collection,
      }),
    ]
  }
  if (after.collection === "fields") {
    const isComputed = [
      computedOf(was, before) !== undefined,
      computedOf(now, after) !== undefined,
    ]
    if (isComputed[0] !== isComputed[1]) {
      const kindOf = (one: boolean | undefined) => (one ? "computed" : "from")
      return [
        changed(after.at, {
          property: "kind",
          before: kindOf(isComputed[0]),
          after: kindOf(isComputed[1]),
        }),
      ]
    }
    if (isComputed[1]) {
      const next = computedParts(now, after)
      return computedParts(was, before).flatMap((part, i) =>
        differs(part, next[i]!)
          ? [
              changed(next[i]!.at, {
                property: part.property,
                before: part.text,
                after: next[i]!.text,
              }),
            ]
          : []
      )
    }
    const old = fromOf(was, before)
    const current = fromOf(now, after)
    return [...old.bySource].flatMap(([source, part]) => {
      const next = current.bySource.get(source)
      if (next === undefined) {
        const component = renewed(was, [source], now, [
          ...current.bySource.keys(),
        ])
        return current.known
          ? [
              changed([...after.at, "from"], {
                property: "from",
                before: part.text,
                ...(component === undefined ? {} : { component }),
              }),
            ]
          : []
      }
      return differs(part, next)
        ? [
            changed(next.at, {
              property: "from",
              before: part.text,
              after: next.text,
            }),
          ]
        : []
    })
  }
  if (after.collection === "measures") {
    const kinds = [
      measureKind(was.report.measures[before.at[1] as number]!),
      measureKind(now.report.measures[after.at[1] as number]!),
    ] as const
    if (kinds[0] !== kinds[1]) {
      return [
        changed(after.at, {
          property: "kind",
          before: kinds[0],
          after: kinds[1],
        }),
      ]
    }
  }
  // Рід той самий, тож складові йдуть в однаковому порядку.
  const next = partsOf(now, after)
  return partsOf(was, before).flatMap((part, i) => {
    const current = next[i]!
    if (!differs(part, current)) return []
    const component = renewedIn(was, part, now, current)
    return [
      changed(current.at, {
        property: part.property,
        before: part.text,
        after: current.text,
        ...(component === undefined ? {} : { component }),
      }),
    ]
  })
}

const differs = (was: Part, now: Part) =>
  was.key !== undefined && now.key !== undefined && was.key !== now.key

const has = (state: ReportState, id: string) =>
  state.items.some((item) => item.id === id)

/**
 * Елемент, що дістав новий `id` замість прибраного: `was` і `now` — `id`, які
 * називають два стани одного місця. Лише коли кожна відмінність така; інакше
 * автор назвав інший елемент, і змінився сам зміст.
 */
function renewed(
  before: ReportState,
  was: readonly string[],
  now: ReportState,
  is: readonly string[]
): string | undefined {
  const fresh = is.filter((id, i) => id !== was[i])
  const gone = was.filter((id, i) => id !== is[i])
  return fresh.every((id) => !has(before, id)) &&
    gone.every((id) => !has(now, id))
    ? now.items.find((item) => item.id === fresh[0])?.name
    : undefined
}

/** Складник формули чи джерело показника з новим `id`: зміст, а не назва. */
function renewedIn(
  was: ReportState,
  before: Part,
  now: ReportState,
  after: Part
): string | undefined {
  if (before.property === "formula") {
    const old = formulaOf(was, before.at, before.text)!
    const current = formulaOf(now, after.at, after.text)!
    return old.shape === current.shape
      ? renewed(was, old.names, now, current.names)
      : undefined
  }
  if (before.property !== "source") return undefined
  const sourceOf = (state: ReportState, { at }: Part) =>
    targetAt(state.references, toPointer(at), "report.measureSource")!
  return renewed(was, [sourceOf(was, before)], now, [sourceOf(now, after)])
}

/**
 * `replaces` проти базового стану: заміна того самого роду, а раз названий
 * старий `id` не губиться, доки живе елемент, що його замінив, чи наступник
 * цього елемента. Інакше варіант, збережений двома змінами раніше, втратив би
 * показник. `id`, якого в базі немає, прибрано ще раніше — це не помилка.
 */
function replacesChanges(was: ReportState, now: ReportState): Diagnostic[] {
  const refused = (at: Path, params: Record<string, string>) =>
    diagnostic("report.replaces", now.file, toPointer(at), params)
  const wrong = now.items.flatMap((item) =>
    item.replaces.flatMap((id, n) => {
      // Прибраний раніше за базу `id` судить елемент, що його замінив.
      const old =
        was.items.find((i) => i.id === id) ??
        was.items.find((i) => i.replaces.includes(id))
      const why = old && mismatch(was, old, now, item)
      return why === undefined
        ? []
        : [
            refused([...item.at, "replaces", n], {
              id,
              name: old!.name,
              ...why,
            }),
          ]
    })
  )
  const lost = was.items.flatMap((old) => {
    // Хто стати на це місце не може, той і старих `id` не переймає: його
    // `replaces` відхилено вище, а порада додати їх сюди вела б по колу.
    const fit = now.items.filter(
      (item) => mismatch(was, old, now, item) === undefined
    )
    const heir =
      fit.find((item) => item.id === old.id) ??
      fit.find((item) => item.replaces.includes(old.id!))
    if (heir === undefined) return []
    return old.replaces
      .filter(
        (id) => !has(now, id) && !fit.some((item) => item.replaces.includes(id))
      )
      .map((id) =>
        refused(
          heir.replaces.length === 0 ? heir.at : [...heir.at, "replaces"],
          {
            reason: "lost",
            id,
            name: heir.name,
          }
        )
      )
  })
  return [...wrong, ...lost]
}

/**
 * Зміст джерел, полів і показників та їхні `replaces` проти базового стану.
 * Звіт і елемент знаходить `id`: перейменування файлу їх не ховає.
 */
export function reportContentDiagnostics(
  baseline: ReadonlyMap<string, string>,
  current: FilesStageResult
): Diagnostic[] {
  if (reportsIn(current).length === 0) return []
  const before = new Map(statesOf(readFiles(baseline)).map((s) => [s.id, s]))
  return statesOf(current).flatMap((now) => {
    const was = before.get(now.id)
    if (was === undefined) return []
    const changes = now.items.flatMap((after) => {
      // Повтор `id` (скопійований елемент) називає стадія 2: котрий із двох
      // старий, звідси не видно.
      if (now.items.some((i) => i !== after && i.id === after.id)) return []
      const old = was.items.find((item) => item.id === after.id)
      return old?.id === undefined ? [] : contentChanges(was, old, now, after)
    })
    return [...changes, ...replacesChanges(was, now)]
  })
}
