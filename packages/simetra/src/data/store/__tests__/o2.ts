import { readResultFromWire, type ReadQuery } from "simetra/model"
import type { AttemptEvent } from "../attempts"
import type { SyncState, SyncTarget } from "../core"
import type { ViewSpec } from "../types"
import type { RequirementKind } from "../sync/vocabulary"
import type { FakeReadLog, FakeSource } from "../testing/fake-source"
import type { StampedEvent } from "./oracles"

/*
 * Оракул О2 (`docs/architecture/client-data.md` «Діагностика й оракули»).
 * `sync()` каже, що ядро обіцяє; дотримання обіцянки судять незалежні
 * спостереження: події `watchReads`/`watchAttempts` і журнал фейкового
 * джерела. Поля `Subset` і `ReaderTarget` оракул не бачить.
 *  (а) у спокої кожна вимога має обіцянку (політ, чергу, строк) чи названу
 *      умову, і обіцянку дотримано;
 *  (б) вимога зникає лише разом з ціллю або з доказом свого виду.
 */

type Log = readonly FakeReadLog[]

/** Усе, що О2 бачить на мить кроку моделі. */
export interface O2Input {
  /** Час моделі. */
  readonly now: number
  readonly states: readonly SyncState[]
  readonly events: readonly StampedEvent[]
  readonly attempts: readonly AttemptEvent[]
  readonly fake: Pick<
    FakeSource,
    "log" | "pending" | "inFlight" | "index" | "rightsLog"
  >
  /**
   * Чи живий рядок цілі: рядок, якого немає в сховищі, зникає разом із
   * вимогою, а не з доказом. Без нього рядок вважається живим.
   */
  readonly rowAlive?: (object: string, key: string) => boolean
  /**
   * Що сховище тримало за ключем, коли спроба осіла застосованою: версія рядка, `"removed"` — прийнята відповідь
   * «рядка немає», `undefined` — ні того, ні того (і схований рядок).
   */
  readonly storedVersion: (
    attempt: number,
    object: string,
    key: string
  ) => number | "removed" | undefined
  /** Скільки кроків `suspend` зробила модель (лічильник, не мить). */
  readonly suspends?: number
  /**
   * Знімки нехолостих кроків: рядки, чий ключ стоїть у черзі приймача за
   * польотом, що тримає single-flight (з `sync()` на кроці, не вгадані).
   */
  readonly waitingAt?: readonly {
    readonly at: number
    readonly rows: readonly string[]
  }[]
  /** Мить моделі останнього кроку `suspend`. */
  readonly hiddenSince?: number
  /** Вкладка прихована на мить кроку. */
  readonly tabHidden?: boolean
  /** Мить, коли модель востаннє показала вкладку (`resume`). */
  readonly shownAt?: number
  /**
   * Скільки разів ключ вилучали зі сховища (`purge`): рядок, що вийшов і
   * повернувся між двома оцінками (кроки з читаннями в польоті О2 не судить),
   * — вже не той рядок, і його вимога зникла разом з ним.
   */
  readonly rowLife?: (object: string, key: string) => number
  /**
   * Чи має вигляд видимого тримача на видимій вкладці — за кроками самої
   * моделі, не за `sync()` (його умови судить сам оракул).
   */
  readonly holderVisible?: (target: SyncTarget) => boolean
  /** Затримка звільнення вигляду моделі: межа часу, поки ціль без власника йде з `sync()`. */
  readonly releaseDelayMs?: number
  /**
   * Скільки подій читання було в мить останнього кроку `join` моделі: читання,
   * що знімає вимогу, яка виросла з приєднання, стартує не раніше.
   */
  readonly lastJoin?: () => number | undefined
  /** Модель вилучила ключ власника (`purge`): картка чи ТЧ іде разом із ним. */
  readonly ownerPurged?: (object: string, key: string) => boolean
  /** Вигляд у стані `purged` за публічним знімком моделі: умова «вигляд знищено purge». */
  readonly purgedView?: (target: SyncTarget) => boolean
  /** Чи тримає ціль будь-яке утримання (підписник чи `preload`): без нього вона йде зі звільненням. */
  readonly targetHeld?: (target: SyncTarget) => boolean
  /**
   * Чи тримає вигляд підписник (видимість не питаємо). `preload` без підписника
   * тримачем не є: перевірку шапки після `commit` ядро ставить лише виглядам зі
   * слухачами (`subsets.ts::afterCommit`), тож картка під одним `preload` не
   * перечитується (рядок 17 §5.14 спеки ядра).
   */
  readonly holderPresent?: (target: SyncTarget) => boolean
  /** Мить, коли пішов останній підписник вигляду; `undefined` — підписник є. */
  readonly leftAt?: (target: SyncTarget) => number | undefined
  /** Чи стоїть рядок у публічному знімку вигляду. */
  readonly viewShows?: (target: SyncTarget, key: string) => boolean
  /** Інтервал збіжності й межа паузи збоїв моделі: строк винятків з межею. */
  readonly revalidateMs?: number
  /** Сховище не тримає жодного рядка (виняток рядка 6: строк знімка прав). */
  readonly storeEmpty?: boolean
}

/** Вхід кроку з тим, що оракул веде сам: вигляди, що вже застосували читання. */
export type O2Context = O2Input & {
  readonly applied: ReadonlySet<number>
  /** Вигляди, чия остання спроба завантаження збоїла: стан помилки першого завантаження. */
  readonly firstLoadFailed: ReadonlySet<number>
}

/**
 * Винятки О2: лише «Відомі прогалини `main`» спеки ядра §5.13, кожна названа станом,
 * що її тримає, а не умовою §5.3. З цим станом зникає й виняток:
 * тоді `main` сам читає, і обіцянку судить звичайне правило.
 */
export interface O2Exception {
  /** Рядок §5.14 спеки ядра, що виняток закриває. */
  readonly rows: readonly number[]
  readonly kinds: readonly RequirementKind[]
  /**
   * Стан, що тримає виняток: `true` — доки стан є; `"bounded"` — виняток діє
   * не довше за `boundMs` від першого разу (з умовою, за якої `main` сам читає:
   * строк того шляху); `false` — виняток не діє.
   */
  readonly holds: (state: SyncState, input: O2Context) => boolean | "bounded"
  /** Межа часу моделі для `"bounded"`. */
  readonly boundMs?: (input: O2Context) => number | undefined
}

/**
 * Чи може вигляд тримати рядок ключа. Вигляд за ключами, картка й ТЧ називають
 * свої ключі самі; що тримають `full` і вікно, форма не каже, а каже їхній
 * публічний знімок ({@link O2Input.viewShows}).
 */
const mayHold = (
  target: SyncTarget & { readonly spec: ViewSpec },
  key: string,
  input: O2Input
): boolean => {
  const spec = target.spec
  switch (spec.kind) {
    case "keys":
      return spec.keys.includes(key)
    case "card":
      return spec.key === key
    case "section":
      return spec.owner === key
    default:
      return input.viewShows?.(target, key) ?? true
  }
}

export const O2_EXCEPTIONS: readonly O2Exception[] = [
  // Рядок 6: строк знімка прав вимагає рядків у сховищі.
  {
    rows: [6],
    kinds: ["rights-unconfirmed"],
    holds: (_, input) => input.storeEmpty === true,
  },
  // Рядки 2, 4, 12, 19: вимога рядка (мінімальна версія, недочитано, значення
  // сховано, епоха версій) без строку. Рядок читають вигляди-тримачі його
  // об'єкта: без видимого тримача на видимій вкладці `main` не читає (названий
  // стан), з ним читання йде за строком шляху.
  {
    rows: [2, 4, 12, 19],
    kinds: [
      "min-version",
      "row-unfinished",
      "value-hidden",
      "version-epoch-switched",
    ],
    holds: (state, input) => {
      const target = state.target
      if (target.kind !== "row" || input.holderVisible === undefined)
        return false
      const visible = input.states.filter(
        (s) =>
          s.target.kind === "view" &&
          s.target.object === target.object &&
          mayHold(s.target, target.key, input) &&
          input.holderVisible!(s.target)
      )
      return visible.length > 0 ? "bounded" : true
    },
    boundMs: (input) =>
      input.revalidateMs === undefined ? undefined : 2 * input.revalidateMs,
  },
  // Рядок 17: «ціль відстала від шапки» картки чи ТЧ читає лише ціль, яку
  // утримує підписник чи `preload`; без тримача читання немає (названий стан),
  // з тримачем — одразу, у межах інтервалу. Вимоги складу тієї ж цілі без
  // тримача теж не читає ніхто.
  {
    rows: [17],
    kinds: [
      "target-behind-header",
      // Лише стан цього рядка (ТЧ без тримача); його прибирає SK-4 (Р-SK4-16).
      "owner-header",
      "channel-rejoin",
      "composition-unconfirmed",
    ],
    holds: (state, input) =>
      state.target.kind !== "view" ||
      input.holderPresent === undefined ||
      (state.target.spec.kind !== "card" &&
        state.target.spec.kind !== "section")
        ? false
        : input.holderPresent(state.target)
          ? "bounded"
          : true,
    boundMs: (input) => input.revalidateMs,
  },
  // Рядок 18: вигляд, що жодного разу не застосував читання (перше завантаження
  // збоїло чи не закінчилось), планувальник не читає: його читає лише
  // `refresh()`. Без видимого тримача на видимій вкладці — названий стан; з
  // ним перше застосоване читання стартує не пізніше інтервалу плюс паузи
  // збоїв (межа О3 для видимих виглядів), інакше це дефект `main`.
  {
    rows: [18],
    kinds: [
      "composition-unconfirmed",
      "channel-rejoin",
      "target-behind-header",
      // Лише стан цього рядка (вигляд без застосованого читання); його прибирає SK-4 (Р-SK4-16).
      "owner-header",
    ],
    holds: (state, input) => {
      const target = state.target
      if (target.kind !== "view" || input.applied.has(target.id)) return false
      // Стан помилки першого завантаження: меж у часі немає, стан кінчається
      // першим застосованим читанням чи `refresh()`.
      if (input.firstLoadFailed.has(target.id)) return true
      if (input.holderVisible === undefined) return false
      return input.holderVisible(target) ? "bounded" : true
    },
    boundMs: (input) =>
      input.revalidateMs === undefined ? undefined : 2 * input.revalidateMs,
  },
]

/** Скільки разів спрацював кожен виняток (звіт про вжиті винятки). */
export const exceptionsUsed = new Map<number, number>()

/**
 * Названа умова, за якої вимогу не читає ніхто й боргу немає. `promised` —
 * обіцянка, а не умова; `paused` має кінець, тож і в паузі вимога мусить мати
 * строк, а строк — читання.
 */
const excusedByCondition = (state: SyncState): boolean =>
  state.deferral !== undefined &&
  state.deferral !== "promised" &&
  state.deferral !== "paused"

/** Лічильник нуль — О2 порожній, а не зелений. */
export function assertEvaluated(count: number, where: string): void {
  if (count <= 0)
    throw new Error(`O2 evaluated no idle state with a requirement (${where})`)
}

export const targetKey = (target: SyncTarget): string =>
  "id" in target
    ? `view:${target.id}`
    : target.kind === "row"
      ? `row:${target.object}\u0000${target.key}`
      : `service:${target.service}`

const describe = (target: SyncTarget): string =>
  "id" in target
    ? `view ${target.id} of ${target.object}`
    : target.kind === "row"
      ? `row ${target.key} of ${target.object}`
      : `service ${target.service}`

/** Подія читання називає ціль: вигляд і сторінка — за ідентифікатором. */
export function eventNames(event: StampedEvent, target: SyncTarget): boolean {
  const named = event.target
  if ("id" in target)
    return (
      (named.kind === "view" || named.kind === "page") && named.id === target.id
    )
  if (target.kind === "service")
    return named.kind === "service" && named.service === target.service
  // Рядок читає читання ключів його об'єкта чи читання вигляду, що на старті
  // тримає саме цей рядок; вигляд того ж об'єкта, що рядка не тримає, — ні.
  return (
    (named.kind === "keys" && named.object === target.object) ||
    (named.kind === "view" &&
      event.held?.includes(`${target.object}\u0000${target.key}`) === true)
  )
}

/**
 * Читання вигляду, що тримає рядок ціллю `include`, закриває борг рядка, лише
 * коли його запит цю ціль справді просив, полем `include` чи частиною за ключем
 * (так просить перечитування): строк у `sync()` — обіцянка ядра, а
 * запит — доказ, що її виконано.
 */
function asksIncluded(
  event: StampedEvent,
  target: SyncTarget,
  log: Log
): boolean {
  if (target.kind !== "row" || event.target.kind !== "view") return false
  const at = `${target.object}\u0000${target.key}`
  if (event.heldIncluded?.includes(at) !== true) return false
  return log.some(
    (part) =>
      part.request === event.journal &&
      part.query !== undefined &&
      (objectName(part.query) === target.object
        ? queryNames(part.query, target.key)
        : event.target.kind === "view" &&
          objectName(part.query) === event.target.object &&
          "include" in part.query &&
          (part.query.include?.length ?? 0) > 0)
  )
}

const objectName = (query: ReadQuery) =>
  `${query.object.kind}.${query.object.name}`

/** Версії рядків, які несуть відповіді записів журналу (рядок, `included`, маркер `known`). */
function deliveredRows(
  entries: Log,
  index: FakeSource["index"]
): Map<string, number> {
  const out = new Map<string, number>()
  const put = (object: string, key: string, version: number) => {
    const at = `${object}\u0000${key}`
    out.set(at, Math.max(out.get(at) ?? -1, version))
  }
  for (const entry of entries) {
    if (entry.response === undefined || entry.query === undefined) continue
    if ("tabularSection" in entry.query) continue
    let result: ReturnType<typeof readResultFromWire>
    try {
      result = readResultFromWire(index, entry.query, entry.response)
    } catch {
      continue
    }
    if (!("rows" in result)) continue
    const object = objectName(entry.query)
    for (const row of result.rows) {
      if ("ref" in row) put(object, row.ref as string, row.version as number)
      else {
        const marked = entry.known?.keys[(row as { known: number }).known]
        // Маркер підтверджує ключ у версії, яку несе `known`.
        if (marked !== undefined) put(object, marked as string, Infinity)
      }
    }
    for (const [name, targets] of Object.entries(result.included ?? {}))
      for (const row of targets)
        put(name, row.ref as string, row.version as number)
  }
  return out
}

/** Вікно між двома станами спокою: те, що сталося, поки вимога стояла. */
interface Window {
  readonly events: readonly StampedEvent[]
  readonly attempts: readonly AttemptEvent[]
  readonly log: Log
  readonly input: O2Input
  readonly rows: Map<string, number>
  readonly epochBefore: string | null
}

/** Застосоване завантаження чи системне перечитування вигляду у вікні. */
const viewRead = (w: Window, target: SyncTarget): boolean =>
  target.kind === "view" &&
  w.attempts.some(
    (a) =>
      a.phase === "settled" &&
      a.outcome === "applied" &&
      a.kind !== "page" &&
      a.target.id === target.id
  )

/**
 * Застосоване завантаження чи перечитування вигляду, що стартувало у вікні: у
 * стані спокою нічого не летить, тож старт у вікні — не раніше постановки
 * вимоги, яка стояла вже на попередньому спокої.
 */
const startedInWindow = (w: Window, target: SyncTarget): boolean =>
  target.kind === "view" &&
  w.attempts.some(
    (a) =>
      a.phase === "settled" &&
      a.outcome === "applied" &&
      a.kind !== "page" &&
      a.target.id === target.id &&
      w.attempts.some((b) => b.phase === "started" && b.attempt === a.attempt)
  )

/** Запит називає ключ: за `id` чи за `ref in […]`. */
const queryNames = (
  query: NonNullable<Log[number]["query"]>,
  key: string
): boolean => {
  if ("id" in query) return query.id === key
  const where = "where" in query ? query.where : undefined
  return (
    where !== undefined &&
    "op" in where &&
    where.attribute === "ref" &&
    where.op === "in" &&
    Array.isArray(where.value) &&
    where.value.includes(key)
  )
}

/**
 * Відповідь `entry` про рядок `key` об'єкта, яку сховище прийняло
 * (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»,
 * «Відсутній рядок»). Рядок прийшов: сховище тримає саме ту версію (маркер
 * `known` версії не несе — досить рядка). «Рядка немає»: успішна відповідь на
 * запит, що називав ключ, і слот `removed`; список без ключа відсутності не
 * доводить, бо його могла обрізати межа. Самого тексту запиту не досить:
 * читання за ключем могло рядка не принести, а сторінка — принести.
 */
const answerStored = (
  w: Window,
  attempt: number,
  entry: Log[number],
  object: string,
  key: string
): boolean => {
  if (entry.query === undefined || entry.error !== undefined) return false
  if (objectName(entry.query) !== object) return false
  const got = deliveredRows([entry], w.input.fake.index).get(
    `${object}\u0000${key}`
  )
  const stored = w.input.storedVersion(attempt, object, key)
  if (got === undefined)
    return (
      entry.response !== undefined &&
      stored === "removed" &&
      queryNames(entry.query, key)
    )
  return typeof stored === "number" && (got === Infinity || got === stored)
}

/**
 * Доказ (б) рядка 20 (`settleFlight` — `coversHeader`): застосоване
 * читання ІНШОГО польоту, і сторінка теж, стартувало у вікні, його відповідь
 * принесла шапку власника, і сховище її прийняло. Те, що після нього ціль повна
 * за предикатом, оракул не бачить — це частина переходу, яку судять його
 * unit-тести; тут лише спостережуване.
 */
const headerCovered = (w: Window, target: SyncTarget): boolean => {
  if (target.kind !== "view") return false
  const header = ownerKeys(target)[0]
  if (header === undefined) return false
  const started = (attempt: number) =>
    w.attempts.some((b) => b.phase === "started" && b.attempt === attempt)
  return w.attempts.some(
    (a) =>
      a.phase === "settled" &&
      a.outcome === "applied" &&
      a.target.id !== target.id &&
      started(a.attempt) &&
      w.events.some(
        (e) =>
          e.attempt === a.attempt &&
          w.log.some(
            (p) =>
              p.request === e.journal &&
              answerStored(w, a.attempt, p, target.object, header)
          )
      )
  )
}

/** Відповідь частини службового читання, надісланої у вікні. */
const serviceAnswered = (w: Window, target: SyncTarget): boolean => {
  if (target.kind !== "service") return false
  const sent = w.events.filter((e) => eventNames(e, target))
  if (target.service === "version") return sent.length > 0
  return sent.some((e) =>
    w.input.fake.rightsLog.some(
      (r) => r.request === e.journal && r.response !== undefined
    )
  )
}

/** Епоха версій останньої відповіді, що її несла; `null` — такої не було. */
const lastEpoch = (log: Log): string | null => {
  let last:
    { readonly epoch: string | null; readonly order: number } | undefined
  for (const { answered } of log)
    if (answered?.epoch != null && answered.order > (last?.order ?? -1))
      last = answered
  return last?.epoch ?? null
}

/** Відповідь у журналі несе рядок у версії не нижчій за `version`. */
const carriesRow = (
  w: Window,
  target: SyncTarget,
  version: number | undefined
): boolean => {
  if (target.kind !== "row") return false
  const got = w.rows.get(`${target.object}\u0000${target.key}`)
  return got !== undefined && got >= (version ?? -1)
}

/**
 * Рядок принесла відповідь іншої епохи версій, ніж остання до вікна: версії
 * різних епох не порівнюються, тож мінімальна версія старої епохи відпала.
 */
const carriesRowOfNewEpoch = (w: Window, target: SyncTarget): boolean =>
  target.kind === "row" &&
  w.log.some(
    (entry) =>
      entry.answered?.epoch != null &&
      w.epochBefore != null &&
      entry.answered.epoch !== w.epochBefore &&
      deliveredRows([entry], w.input.fake.index).has(
        `${target.object}\u0000${target.key}`
      )
  )

/**
 * Таблиця доказів: по рядку на вид вимоги §5.2 спеки ядра, що `main` має. Доказ — те, що
 * ядро не може вигадати: застосована спроба вигляду, відповідь у журналі
 * фейкового джерела. Сторінка доказом не є: вона підтверджує лише себе.
 */
export const PROOFS: Readonly<
  Record<
    RequirementKind,
    (
      w: Window,
      target: SyncTarget,
      requirement: { version?: number }
    ) => boolean
  >
> = {
  // Склад вигляду: осіло завантаження чи перечитування цього вигляду.
  "composition-unconfirmed": (w, t) => viewRead(w, t),
  "channel-rejoin": (w, t) => viewRead(w, t),
  "hydration-trust": (w, t) => viewRead(w, t),
  // «Ціль відстала від шапки» (рядок 20): (а) застосоване завантаження
  // цілі (бар'єр — перечитування) зі стартом у вікні, тобто не раніше постановки;
  // (б) застосоване читання іншого польоту, що покриває ключ шапки, зі стартом у
  // вікні. Збій, відкинуте, звільнення й `purge` доказом не є.
  "target-behind-header": (w, t) =>
    startedInWindow(w, t) || headerCovered(w, t),
  // Шапка власника (рядок 22): застосоване завантаження ТЧ з
  // частиною шапки, що стартувало у вікні; доказом є й перечитування ТЧ, що
  // несе ту саму частину.
  "owner-header": (w, t) => startedInWindow(w, t),
  // Позначка рядка: будь-яка відповідь, що несе рядок.
  "min-version": (w, t, r) =>
    carriesRow(w, t, r.version) || carriesRowOfNewEpoch(w, t),
  "value-hidden": (w, t) => carriesRow(w, t, undefined),
  "row-unfinished": (w, t) => carriesRow(w, t, undefined),
  "version-epoch-switched": (w, t) => carriesRow(w, t, undefined),
  "rights-unconfirmed": (w, t) => serviceAnswered(w, t),
  "version-unconfirmed": (w, t) => serviceAnswered(w, t),
}

/** Ключі рядків, які вигляд читає за власником: власник ТЧ, ключ картки, ключі `keys`. */
/**
 * Вигляд читає шапку власника `owner`: вигляд ключів, що містить власника, чи
 * картка власника. Секція шапки не читає (вона перечитує рядки ТЧ), тож не є ні
 * доказом зникнення шапки в О2, ні її тримачем в О3.
 */
export const readsHeader = (spec: ViewSpec, owner: string): boolean =>
  (spec.kind === "keys" && spec.keys.includes(owner)) ||
  (spec.kind === "card" && spec.key === owner)

function ownerKeys(target: SyncTarget): readonly string[] {
  if (target.kind !== "view") return []
  const spec = target.spec
  return spec.kind === "section"
    ? [spec.owner]
    : spec.kind === "card"
      ? [spec.key]
      : spec.kind === "keys"
        ? spec.keys
        : []
}

/**
 * `hide` власника замінює вимогу вигляду на «значення сховано» його рядка: нова
 * вимога стоїть на ключі власника й у попередньому знімку її не було.
 */
function hiddenOwner(
  target: SyncTarget,
  states: readonly SyncState[],
  previous: Snapshot | undefined
): boolean {
  if (target.kind !== "view") return false
  const keys = ownerKeys(target)
  return states.some((s) => {
    if (
      s.target.kind !== "row" ||
      s.target.object !== target.object ||
      !keys.includes(s.target.key) ||
      !s.requirements.some((r) => r.kind === "value-hidden")
    )
      return false
    const was = previous?.targets.get(targetKey(s.target))
    return !was?.requirements.some((r) => r.kind === "value-hidden")
  })
}

/**
 * Вимога, що на `main` змінює вид: перемикання епохи версій замінює «мінімальну
 * версію» вимогою свого виду (`object-store.ts`, `onSwitch`); `hide` власника
 * замінює похідну вимогу на «значення сховано» рядків об'єкта.
 */
const REPLACED_BY: Partial<Record<RequirementKind, RequirementKind[]>> = {
  "min-version": ["version-epoch-switched"],
  "target-behind-header": ["value-hidden"],
  "hydration-trust": ["value-hidden"],
}

interface Obligation {
  readonly kind: "queue" | "due"
  readonly since: number
  due: number
  /** Лічильник кроків `suspend` на мить запису обов'язку. */
  readonly suspends?: number
  /** Видимі вигляди-тримачі об'єкта рядка на мить запису строку (рядок 19). */
  readonly holders?: readonly number[]
}

interface Snapshot {
  readonly targets: ReadonlyMap<
    string,
    {
      readonly target: SyncTarget
      readonly requirements: SyncState["requirements"]
    }
  >
  readonly events: number
  readonly attempts: number
  readonly log: number
  readonly epoch: string | null
  readonly purged: ReadonlySet<string>
  readonly lives: ReadonlyMap<string, number>
}

export interface O2 {
  /** Крок моделі: порушення О2 чи `undefined`. */
  step(input: O2Input): string | undefined
  /** Станів спокою з ≥ 1 вимогою, які О2 справді оцінив. */
  evaluated(): number
}

/**
 * Що ядро ще винне цілі, вимога якої зникла без доказу за винятком таблиці:
 * `leave` — ціль мусить піти з `sync()` до кінця затримки звільнення; `read` —
 * читання цілі, межа якого — інтервал плюс пауза збоїв від появи видимого
 * тримача; `shown` — читання після показу вкладки. Вимоги шапки (рядки 20, 22)
 * збій і відкинуте не знімають — тут їх немає.
 */
interface FollowUp {
  readonly kind: "leave" | "read" | "shown"
  readonly sinceEvent: number
  sinceTime: number | undefined
  holderSince: number | undefined
  /** `shown`: мить, коли вкладку показано після відкладення прихованою вкладкою. */
  shownSince?: number
}

export function createO2(): O2 {
  const followUps = new Map<string, FollowUp>()
  // Вигляд → мітка `join` моделі, з якої виросла вимога складу після приєднання.
  const rejoined = new Map<string, number>()
  let count = 0
  let previous: Snapshot | undefined
  const obligations = new Map<string, Obligation>()

  /** Політ без запиту без відповіді, чия подія називає ціль. */
  const flightProblems = (input: O2Input): string[] => {
    const { fake, events, states } = input
    // Польотів немає — нічого судити (вибірка журналу дорога на кожному кроці).
    if (!states.some((s) => s.flights.length > 0)) return []
    const open = new Set(
      fake.log
        .filter((p) => p.response === undefined && p.error === undefined)
        .map((p) => p.request)
    )
    const problems: string[] = []
    // Спроби вигляду, що розпочато й не осіли: політ вигляду — така спроба.
    const settled = new Set(
      input.attempts.flatMap((a) => (a.phase === "settled" ? [a.attempt] : []))
    )
    const unsettled = input.attempts.filter(
      (a) => a.phase === "started" && !settled.has(a.attempt)
    )
    for (const state of states)
      for (const flight of state.flights) {
        const target = state.target
        // Запит чекає в обмежувачі, поки інші запити без відповіді: події ще
        // немає, але політ чесний.
        const behindLimit = fake.inFlight > 0 || fake.pending.length > 0
        let carried: boolean
        if (target.kind === "view") {
          carried = unsettled.some((a) => {
            if (a.target.id !== target.id || a.kind !== flight.kind)
              return false
            const sent = events.filter((e) => e.attempt === a.attempt)
            return sent.length === 0
              ? behindLimit
              : sent.some((e) => open.has(e.journal))
          })
        } else if (target.kind === "service") carried = fake.inFlight > 0
        else
          carried =
            behindLimit ||
            events.some((e) => open.has(e.journal) && eventNames(e, target))
        if (!carried)
          problems.push(
            `${describe(target)}: a ${flight.kind} flight with no unanswered request naming it`
          )
      }
    return problems
  }

  // Вимога під обмеженим винятком: від якої миті, цілі без обіцянки.
  const excusedSince = new Map<string, number>()
  const stillExcused = new Set<string>()

  /** Чи покриває вимогу виняток таблиці; обмежений — не довше за свою межу. */
  const excused = (state: SyncState, input: O2Context): boolean => {
    for (const e of O2_EXCEPTIONS) {
      if (!state.requirements.every((r) => e.kinds.includes(r.kind))) continue
      const held = e.holds(state, input)
      if (held === false) continue
      const key = targetKey(state.target)
      if (held === "bounded") {
        const bound = e.boundMs?.(input)
        if (bound === undefined) continue
        stillExcused.add(key)
        const since = excusedSince.get(key) ?? input.now
        excusedSince.set(key, since)
        if (input.now - since > bound) continue
      }
      exceptionsUsed.set(e.rows[0]!, (exceptionsUsed.get(e.rows[0]!) ?? 0) + 1)
      return true
    }
    return false
  }

  /**
   * Чи тримає вимогу виняток таблиці З МЕЖЕЮ, що ще не минула; межа лічиться від
   * першого звернення (для пропущеного строку — від строку). Названий стан без
   * межі (`holds === true`) тут не рахується.
   */
  const excusedWithBound = (
    state: SyncState,
    input: O2Context,
    from?: number
  ): boolean => {
    for (const e of O2_EXCEPTIONS) {
      if (!state.requirements.every((r) => e.kinds.includes(r.kind))) continue
      if (e.holds(state, input) !== "bounded") continue
      const bound = e.boundMs?.(input)
      if (bound === undefined) continue
      const key = targetKey(state.target)
      stillExcused.add(key)
      const since = from ?? excusedSince.get(key) ?? input.now
      excusedSince.set(key, excusedSince.get(key) ?? since)
      if (input.now - since <= bound) return true
    }
    return false
  }

  // Наслідок кожної осілої спроби: читання, що закриває борг цілі, мусить осісти
  // не збоєм (сторінка підтверджує лише себе).
  const outcomes = new Map<number, string>()
  const applied = new Set<number>()
  const firstLoadFailed = new Set<number>()
  // Знищені `purge` вигляди, що їх О2 бачив: після відновлення пари вигляд
  // мусить бути прочитаний.
  const purgedSeen = new Set<string>()
  let attemptsSeen = 0

  /** Читання цілі стартувало: сторінка вигляду не рахується (вона підтверджує лише себе). */
  const startedRead = (e: StampedEvent, target: SyncTarget, log: Log) =>
    (eventNames(e, target) && e.target.kind !== "page") ||
    asksIncluded(e, target, log)
  /** Читання цілі й осіло, не збоєм: для вигляду — спроба завантаження чи перечитування. */
  const settledRead = (e: StampedEvent, target: SyncTarget, log: Log) =>
    startedRead(e, target, log) &&
    (target.kind !== "view" ||
      (e.attempt !== undefined &&
        outcomes.has(e.attempt) &&
        outcomes.get(e.attempt) !== "failed" &&
        outcomes.get(e.attempt) !== "discarded-by-epoch"))

  const step = (raw: O2Input): string | undefined => {
    // Вигляди, що застосували читання: набір ведеться по новій частині подій.
    for (; attemptsSeen < raw.attempts.length; attemptsSeen++) {
      const a = raw.attempts[attemptsSeen]!
      if (a.phase === "settled") outcomes.set(a.attempt, a.outcome)
      if (a.phase === "settled" && a.outcome === "applied")
        applied.add(a.target.id)
      if (a.kind === "load") {
        if (a.phase === "settled" && a.outcome === "failed")
          firstLoadFailed.add(a.target.id)
        else firstLoadFailed.delete(a.target.id)
      }
    }
    const input: O2Context = { ...raw, applied, firstLoadFailed }
    const { states, now, events, fake } = input
    const idle = fake.pending.length === 0 && fake.inFlight === 0
    // Політ судить лише спокій: у польоті запит складається з частин, які
    // осідають разом, і мить між відповіддю частини й осіданням запиту не
    // спокій.
    if (!idle) return undefined
    const problems = flightProblems(input)
    const byKey = new Map(states.map((s) => [targetKey(s.target), s]))
    const closed =
      states.length === 0 || states.some((s) => s.refusal === "closed")

    // Знищений purge вигляд — названа умова; відновлення пари вимагає читання.
    for (const key of [...purgedSeen]) {
      const state = byKey.get(key)
      if (state === undefined) purgedSeen.delete(key)
      else if (input.purgedView?.(state.target) !== true) {
        purgedSeen.delete(key)
        followUps.set(key, {
          kind: "read",
          sinceEvent: events.length,
          sinceTime: now,
          holderSince:
            input.holderVisible?.(state.target) === true ? now : undefined,
        })
      }
    }
    for (const state of states)
      if (input.purgedView?.(state.target) === true) {
        const key = targetKey(state.target)
        purgedSeen.add(key)
        obligations.delete(key)
        followUps.delete(key)
      }

    // Дотримання обіцянок попередніх станів спокою.
    for (const [key, promise] of [...obligations]) {
      const state = byKey.get(key)
      if (
        state === undefined ||
        state.requirements.length === 0 ||
        state.refusal !== undefined ||
        excusedByCondition(state)
      ) {
        obligations.delete(key)
        continue
      }
      if (
        events
          .slice(promise.since)
          .some((e) => startedRead(e, state.target, fake.log))
      ) {
        obligations.delete(key)
        continue
      }
      // Строк зник зі `sync()` до свого часу (вкладку приховано, планувальник його
      // не веде): обіцянки більше немає, а вимогу в новому стані судить правило спокою.
      // Строк зник зі `sync()` у мить строку чи після неї: пропущений строк
      // переходить лише у виняток таблиці З МЕЖЕЮ, і межа лічиться від строку.
      // Названий стан без межі пропущеного строку не прощає; без винятку вимогу
      // без строку судить правило спокою нижче.
      // Строк рядка настав, а його ключ на кроці, де час перейшов строк, стояв у
      // черзі приймача за польотом (single-flight): обов'язок стає обіцянкою
      // «черга» з межею — політ, що тримав чергу. Після його осідання (цей
      // стан спокою) читання ключа мусить стартувати (інакше червоний) або діє
      // умова прихованої вкладки, якщо `suspend` був до осідання.
      const queuedKey =
        state.target.kind === "row"
          ? `${state.target.object}\u0000${state.target.key}`
          : undefined
      // Запис ПЕРШОГО нехолостого кроку не раніше строку: ключ, поставлений у
      // чергу пізніше, не береться.
      const atDeadline = input.waitingAt?.find((w) => w.at >= promise.due)
      // Мить осідання польоту — останній крок, де ключ ще стояв у черзі.
      const settleAt =
        queuedKey === undefined
          ? undefined
          : input.waitingAt?.filter((w) => w.rows.includes(queuedKey)).at(-1)
              ?.at
      if (
        promise.kind === "due" &&
        state.due === undefined &&
        now >= promise.due &&
        queuedKey !== undefined &&
        atDeadline?.rows.includes(queuedKey) === true
      ) {
        obligations.delete(key)
        if (
          input.tabHidden === true &&
          input.suspends !== undefined &&
          promise.suspends !== undefined &&
          input.suspends > promise.suspends &&
          // `suspend` мусив бути не пізніше осідання польоту.
          input.hiddenSince !== undefined &&
          settleAt !== undefined &&
          input.hiddenSince <= settleAt
        )
          followUps.set(key, {
            kind: "shown",
            sinceEvent: events.length,
            sinceTime: now,
            holderSince: undefined,
          })
        else
          problems.push(
            `${describe(state.target)}: the key queued behind the flight did not start after the flight settled`
          )
        continue
      }
      // Прихована вкладка — іменована умова з кінцем (показ) і межею після нього:
      // лише коли між записом обов'язку й оцінкою був крок `suspend`, а вкладка
      // на оцінці прихована. Без `suspend` пропущений строк і далі червоний.
      if (
        promise.kind === "due" &&
        state.due === undefined &&
        now >= promise.due &&
        input.tabHidden === true &&
        input.suspends !== undefined &&
        promise.suspends !== undefined &&
        input.suspends > promise.suspends &&
        // `suspend` мусив бути до строку: пропущений на видимій вкладці строк
        // прихована вкладка потім не прощає.
        input.hiddenSince !== undefined &&
        input.hiddenSince <= promise.due
      ) {
        obligations.delete(key)
        followUps.set(key, {
          kind: "shown",
          sinceEvent: events.length,
          sinceTime: now,
          holderSince: undefined,
        })
        continue
      }
      // Хвиля приєднання чекає службового польоту (`realtime.md` «Свіжість після
      // розриву»): служба, що стартувала після обіцянки, могла летіти в мить
      // строку. Тоді новий строк — найближчий таймер після осідання, не пізніше.
      if (
        promise.kind === "due" &&
        now >= promise.due &&
        state.due !== undefined &&
        state.due > promise.due &&
        state.due <= now + 1 &&
        state.requirements.some((r) => r.kind === "channel-rejoin") &&
        events.slice(promise.since).some((e) => e.target.kind === "service")
      ) {
        obligations.set(key, {
          ...promise,
          since: events.length,
          due: state.due,
        })
        continue
      }
      // Виняток відлічує межу від строку лише тоді, коли строк уже настав.
      const heldByException =
        state.due === undefined &&
        now >= promise.due &&
        excusedWithBound(state, input, promise.due)
      if (
        promise.kind === "due" &&
        state.due === undefined &&
        (now < promise.due || heldByException)
      ) {
        obligations.delete(key)
        continue
      }
      if (promise.kind === "queue") {
        problems.push(
          `${describe(state.target)}: the queued read never started`
        )
        obligations.delete(key)
      } else if (
        now < promise.due &&
        state.due !== undefined &&
        state.due > promise.due
      ) {
        // Строк відсунуто вчасно; після строку відсунути його вже не можна.
        promise.due = state.due
      } else if (
        now >= promise.due &&
        state.target.kind === "row" &&
        promise.holders?.some(
          (id) =>
            !input.states.some(
              (x) =>
                x.target.kind === "view" &&
                x.target.id === id &&
                input.holderVisible?.(x.target) === true
            )
        )
      ) {
        // Рядок 19: строк рядка виконував тримач, який відписався до строку;
        // читання за строком інших тримачів його тепер не виправдовує, а
        // обіцянка зникла разом з тримачем.
        obligations.delete(key)
      } else if (
        now >= promise.due &&
        state.due === undefined &&
        (input.leftAt?.(state.target) ?? promise.due) < promise.due
      ) {
        // Підписник пішов раніше за строк: показувати вигляд нікому, і ядро
        // строку не веде (той, що ядро ще показує, судиться як звичайно). Вимога стоїть далі, тож із поверненням підписника її
        // судить правило спокою нижче. Хто пішов після строку, пропущеного
        // читання не прощає.
        obligations.delete(key)
      } else if (now >= promise.due) {
        problems.push(
          `${describe(state.target)}: no read by its deadline ${promise.due} (now ${now})`
        )
        obligations.delete(key)
      }
    }

    // Борги цілей, вимоги яких зникли за винятком (рядок 20 і вихід з відмови).
    for (const [key, f] of [...followUps]) {
      const state = byKey.get(key)
      if (state === undefined) {
        followUps.delete(key)
        continue
      }
      const target = state.target
      if (f.kind === "shown") {
        // Умова триває, доки вкладку не показано; після показу читання рядка чи
        // його тримача мусить стартувати в межах інтервалу плюс паузи збоїв.
        if (input.tabHidden !== false) continue
        if (
          events
            .slice(f.sinceEvent)
            .some((e) => startedRead(e, target, fake.log))
        ) {
          followUps.delete(key)
          continue
        }
        f.shownSince ??= input.shownAt ?? now
        if (
          input.revalidateMs !== undefined &&
          now > f.shownSince + 2 * input.revalidateMs
        ) {
          problems.push(
            `${describe(target)}: no read of the row or its holder within the interval after the tab was shown`
          )
          followUps.delete(key)
        }
        continue
      }
      if (f.kind === "leave") {
        // Власника повернуто: умови «purged» немає, борг знято.
        const spec = target.kind === "view" ? target.spec : undefined
        const ownerKey =
          spec?.kind === "section"
            ? spec.owner
            : spec?.kind === "card"
              ? spec.key
              : undefined
        if (
          ownerKey === undefined ||
          input.ownerPurged?.(spec!.object, ownerKey) !== true
        ) {
          followUps.delete(key)
          continue
        }
        // Відлік — від першого спостереження без утримання: мить, коли
        // утримання скінчилось, між кроками моделі не видно.
        if ((input.targetHeld ?? input.holderPresent)?.(target) !== false)
          f.sinceTime = undefined
        else if (f.sinceTime === undefined) f.sinceTime = now
        else if (
          input.releaseDelayMs !== undefined &&
          now - f.sinceTime > input.releaseDelayMs
        ) {
          problems.push(
            `${describe(target)}: the target of a purged owner stays in sync() past the release delay`
          )
          followUps.delete(key)
        }
        continue
      }
      if (state.requirements.length > 0) {
        followUps.delete(key)
        continue
      }
      if (state.refusal !== undefined) {
        f.holderSince = undefined
        continue
      }
      if (
        events.slice(f.sinceEvent).some((e) => settledRead(e, target, fake.log))
      ) {
        followUps.delete(key)
        continue
      }
      if (input.holderVisible?.(target) === true) {
        f.holderSince ??= now
        if (
          input.revalidateMs !== undefined &&
          now - f.holderSince > 2 * input.revalidateMs
        ) {
          problems.push(
            `${describe(target)}: no read of the target within the interval and the failure pause after its requirement went`
          )
          followUps.delete(key)
        }
      } else f.holderSince = undefined
    }

    // (а) обіцянка або умова на кожну вимогу.
    stillExcused.clear()
    let evaluated = false
    for (const state of states) {
      if (state.requirements.length === 0) continue
      evaluated = true
      if (state.refusal !== undefined) continue
      if (input.purgedView?.(state.target) === true) continue
      if (excusedByCondition(state)) continue
      const key = targetKey(state.target)
      if (state.flights.length > 0) continue
      // В паузі повтору відкинутого старт до `due` заборонений самим ядром, тож
      // борг «черга» там хибний: наступник стартує з кінцем паузи, а борг
      // «строк» вимагає читання до `due` (відсунути строк можна лише до його
      // спливу, як і решту боргів «строк»).
      if (
        state.queued.length > 0 &&
        !(state.dueCause === "retry" && state.due !== undefined)
      ) {
        if (!obligations.has(key))
          obligations.set(key, { kind: "queue", since: events.length, due: 0 })
      } else if (state.due !== undefined) {
        if (!obligations.has(key))
          obligations.set(key, {
            kind: "due",
            since: events.length,
            due: state.due,
            suspends: input.suspends,
            ...(state.target.kind === "row" && input.holderVisible !== undefined
              ? {
                  holders: input.states.flatMap((x) =>
                    x.target.kind === "view" &&
                    x.target.object ===
                      (state.target as { object: string }).object &&
                    input.holderVisible!(x.target)
                      ? [x.target.id]
                      : []
                  ),
                }
              : {}),
          })
      } else if (excused(state, input)) {
        // Виняток таблиці прогалин `main`.
      } else {
        problems.push(
          `${describe(state.target)}: ${state.requirements.map((r) => r.kind).join(", ")} with no promise and no condition${state.deferral === undefined ? "" : ` (${state.deferral}, but no flight, queue or deadline)`}`
        )
      }
    }
    for (const key of [...excusedSince.keys()])
      if (!stillExcused.has(key)) excusedSince.delete(key)
    if (evaluated) count++

    // (б) зникнення вимоги: разом з ціллю чи з доказом свого виду.
    const now0: Snapshot = {
      targets: new Map(
        states.map((s) => [
          targetKey(s.target),
          { target: s.target, requirements: s.requirements },
        ])
      ),
      events: events.length,
      attempts: input.attempts.length,
      log: fake.log.length,
      epoch: lastEpoch(fake.log),
      purged: new Set(
        states.flatMap((s) =>
          input.purgedView?.(s.target) === true ? [targetKey(s.target)] : []
        )
      ),
      lives: new Map(
        states.flatMap((s) =>
          s.target.kind === "row"
            ? [
                [
                  targetKey(s.target),
                  input.rowLife?.(s.target.object, s.target.key) ?? 0,
                ] as const,
              ]
            : []
        )
      ),
    }
    if (previous !== undefined && !closed) {
      const from = previous
      // Відповіді журналу розбираються лише тоді, коли вимога справді зникла.
      let window: Window | undefined
      const windowOf = (): Window => {
        if (window === undefined) {
          const log = fake.log.slice(Math.min(from.log, fake.log.length))
          window = {
            events: events.slice(from.events),
            attempts: input.attempts.slice(from.attempts),
            log,
            input,
            rows: deliveredRows(log, fake.index),
            epochBefore: from.epoch,
          }
        }
        return window
      }
      for (const [key, was] of previous.targets) {
        const state = byKey.get(key)
        // Ціль зникла: вигляд закрито чи звільнено, рядок вилучено зі сховища.
        const spec = was.target.kind === "view" ? was.target.spec : undefined
        const ownerKey =
          spec?.kind === "section"
            ? spec.owner
            : spec?.kind === "card"
              ? spec.key
              : undefined
        const purged =
          ownerKey !== undefined &&
          input.ownerPurged?.(spec!.object, ownerKey) === true
        if (state === undefined) {
          const t = was.target
          // Сесія за межею відкинутих (`discard-bound`) нічого не читає: рядки
          // без власної цілі втрачають вимоги разом із нею — названа умова.
          if (
            t.kind !== "row" ||
            input.rowAlive === undefined ||
            !input.rowAlive(t.object, t.key) ||
            (input.rowLife?.(t.object, t.key) ?? 0) !==
              (previous.lives.get(key) ?? 0) ||
            states.some((s) => s.refusal === "discard-bound")
          )
            continue
        }
        // Відмова цілі (`discard-bound`, `stale-object`) — названа умова: ядро
        // нічого не читає, вимоги йому не потрібні.
        // Знищений purge вигляд не читають, вимоги йому не потрібні.
        if (state !== undefined && input.purgedView?.(state.target) === true)
          continue
        // Вийшовши з відмови, ціль мусить бути прочитана.
        if (state?.refusal !== undefined) {
          if (was.target.kind === "view" && !followUps.has(key))
            followUps.set(key, {
              kind: "read",
              sinceEvent: events.length,
              sinceTime: now,
              holderSince: undefined,
            })
          continue
        }
        const have = new Map(state?.requirements.map((r) => [r.kind, r]))
        // Вимога, що замінює, не старша за те, що стояло до неї на цілі.
        const floor = Math.max(
          -Infinity,
          ...was.requirements.flatMap((r) =>
            r.epoch === undefined ? [] : [r.epoch]
          )
        )
        for (const requirement of was.requirements) {
          // `purge` ключа власника вимоги шапки не знімає: ціль
          // стоїть під умовою «purged» і йде з `sync()`, коли її відпущено.
          if (
            purged &&
            was.target.kind === "view" &&
            (requirement.kind === "target-behind-header" ||
              requirement.kind === "owner-header") &&
            !followUps.has(key)
          )
            followUps.set(key, {
              kind: "leave",
              sinceEvent: events.length,
              sinceTime: undefined,
              holderSince: undefined,
            })
          if (have.has(requirement.kind)) continue
          // Знищений `purge` вигляд складу не має: відкритий знову, він
          // читається з нуля, і хвиля приєднання вимоги йому не ставить.
          if (
            previous.purged.has(key) &&
            (requirement.kind === "channel-rejoin" ||
              requirement.kind === "composition-unconfirmed")
          )
            continue
          if (
            requirement.kind === "channel-rejoin" &&
            have.has("composition-unconfirmed")
          ) {
            const epoch = have.get("composition-unconfirmed")!.epoch
            if (epoch === undefined || epoch < floor)
              problems.push(
                `${describe(was.target)}: channel-rejoin replaced by a composition requirement of an earlier epoch`
              )
            const joined = input.lastJoin?.()
            if (joined !== undefined) rejoined.set(key, joined)
            continue
          }
          const replaced = REPLACED_BY[requirement.kind]?.some((kind) =>
            kind === "value-hidden"
              ? hiddenOwner(was.target, states, previous)
              : have.has(kind)
          )
          if (replaced === true) continue
          if (PROOFS[requirement.kind](windowOf(), was.target, requirement)) {
            // Вимога, що виросла з приєднання, знімається читанням, яке
            // стартувало після кроку `join` моделі (за порядком подій).
            const mark = rejoined.get(key)
            if (
              requirement.kind === "composition-unconfirmed" &&
              mark !== undefined &&
              was.target.kind === "view"
            ) {
              rejoined.delete(key)
              const id = was.target.id
              const late = windowOf().attempts.some(
                (a) =>
                  a.phase === "settled" &&
                  a.outcome === "applied" &&
                  a.kind !== "page" &&
                  a.target.id === id &&
                  events.findIndex((e) => e.attempt === a.attempt) >= mark
              )
              if (!late)
                problems.push(
                  `${describe(was.target)}: the composition requirement of a rejoin was removed by a read that started before the join`
                )
            }
            continue
          }
          problems.push(
            `${describe(was.target)}: ${requirement.kind} disappeared with no proof of its kind`
          )
        }
      }
    }
    previous = now0
    return problems[0]
  }
  return { step, evaluated: () => count }
}
