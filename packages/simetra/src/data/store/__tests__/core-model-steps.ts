import fc from "fast-check"
import {} from "vitest"
import {
  ORGANIZATION_ID,
  OBJECT_ID,
  SCOPE_KIND_ID,
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import {
  channelTopic,
  type CatalogEntry,
  type RightsRow,
  type RightsSnapshot,
} from "simetra/model"
import type { CoreSession } from "../core"
import { type ServerPort } from "../source"
import {
  type CloseReason,
  type Key,
  type ObjectName,
  type ViewSpec,
  type Writer,
} from "../types"
import { ORG, S, TASK, key, org, task } from "./core-support"
import {
  writeCounters,
  type ArrivedRun,
  type ModelAttempt,
} from "./journal-model"
import { heardRun } from "./write-fate-judge"

export const T = "00000000-0000-4000-8000-0000000000b2"
export const SCOPES = [S, T] as const
export const KEYS = [key(1), key(2), key(3), key(4), key(5)]
export const [K1, K2, K3, K4, K5] = KEYS as [Key, Key, Key, Key, Key]
export const ORG_KEYS = [S, T]
export const TITLES = ["a", "m", "t", "z"]
// Значення `rank` задачі (поле сортування профілю ширини): перелік, оголошений
// проти абетки й імен, і міток.
export const RANKS = [null, "Able", "Zulu"] as const

// Розкид перечитування після перемикання епохи — у межах кроків `time`.
export const REVALIDATE_MS = 2_000
// Межа свіжості `resume()` — менша за кроки `time`: частина виглядів старша
// за неї, частина молодша.
export const RESUME_MIN_MS = 500
// Подвійний сигнал повернення (focus + visibilitychange) — одна звірка.
export const RESUME_COALESCE_MS = 1_000

export const RELEASE_MS = 1_000
// Межа журналу профілю запису (`CoreLimits.journalMax`): мала, щоб `data.journal-full`
// траплявся в прогонах, а не раз на тисячу; старі профілі тримають типову.
export const WRITE_JOURNAL_MAX = 6

// Епохи версій бази: `null` — репліка чи база без епохи.
export const EA = "a".repeat(64)
export const EB = "b".repeat(64)
export const EC = "c".repeat(64)
// Третя епоха — лише для явних послідовностей: випадкові кроки її не беруть,
// інакше кожне закріплене насіння дало б інший прогін.
export const EPOCHS = [null, EA, EB, EC] as const
const RANDOM_EPOCHS = 3

// Сторінка вікна у два рядки: п'ять задач дають кілька сторінок.
export const WINDOW_PAGE = 2
/** The page size of a view: its own, else the one of the model's limits. */
export const pageSizeOf = (spec: ViewSpec): number =>
  (spec.kind === "window" ? spec.pageSize : undefined) ?? WINDOW_PAGE

export const SPECS: readonly ViewSpec[] = [
  { kind: "keys", object: TASK, keys: [K1, K2] },
  { kind: "keys", object: TASK, keys: [K2, K3, K5] },
  { kind: "card", object: TASK, key: K1 },
  { kind: "card", object: TASK, key: K3 },
  { kind: "section", object: TASK, owner: K1, section: "lines" },
  {
    kind: "full",
    object: TASK,
    orderBy: [{ attribute: "title", direction: "asc" }],
    include: ["org"],
  },
  {
    kind: "full",
    object: TASK,
    where: { attribute: "title", op: "gte", value: "m" },
    orderBy: [{ attribute: "title", direction: "desc" }],
  },
  { kind: "keys", object: TASK, keys: [K4] },
  { kind: "keys", object: TASK, keys: [K1] },
  { kind: "keys", object: ORG, keys: [S, T] },
  { kind: "keys", object: ORG, keys: [S] },
  // Вікна: у порядку заголовка, що змінюють чужі правки, і
  // у порядку ключа з ціллю `include`.
  {
    kind: "window",
    object: TASK,
    orderBy: [{ attribute: "title", direction: "asc" }],
  },
  { kind: "window", object: TASK, include: ["org"] },
  // Ширина оракула розміщення (спека #792 §5.1) — лише в профілі ширини
  // (`WideRun`): старі профілі хвоста не бачать, і їхні сиди та шляхи
  // регресій не зсуваються. `full` задач за іншим полем, `full` організацій
  // за їхнім локальним полем сортування, вікно з двома полями порядку й
  // фільтром за другим (вихід з фільтра — і зміна кортежу, і випадіння зі
  // сторінок перечитування).
  {
    kind: "full",
    object: TASK,
    orderBy: [{ attribute: "rank", direction: "asc" }],
  },
  {
    kind: "full",
    object: ORG,
    orderBy: [{ attribute: "name", direction: "desc" }],
  },
  {
    kind: "window",
    object: TASK,
    where: { attribute: "title", op: "gte", value: "m" },
    orderBy: [
      { attribute: "rank", direction: "asc" },
      { attribute: "title", direction: "desc" },
    ],
  },
  // Власний розмір сторінки, менший за `WINDOW_PAGE`: читання за межею ядра
  // замість розміру вигляду дає зайвий рядок. Лише в профілі розміру (`sized`):
  // решта профілів вигляду не бачить, і їхні сиди та шляхи не зсуваються.
  {
    kind: "window",
    object: TASK,
    orderBy: [{ attribute: "title", direction: "asc" }],
    pageSize: 1,
  },
]
/**
 * Крок `markViews`: один вигляд береться з утриманих; неутриманий — порожньо,
 * а не всі.
 */
export function markViewsStep(
  core: CoreSession,
  w: Writer,
  s: Extract<Step, { t: "markViews" }>
) {
  const spec = SPECS[s.v]!
  const view = core.activeViews(spec.object).find((v) => v.spec === spec)
  if (s.one && view === undefined) return false
  // `needs` генератор тягне як і раніше (сиди й шляхи стабільні), але
  // `needsRefresh: false` — мертва гілка продукту: жоден викликач ядра не
  // знімає позначку без нового розміщення, і оракул розміщення хибно
  // червонів би на недосяжному стані. Поле прибирає B3 (#799).
  w.markViews(
    spec.object,
    { ...(s.needs ? { needsRefresh: true } : {}), hasNewRows: s.news },
    s.one ? view : undefined
  )
  return true
}

/** Вигляди старих профілів: хвіст `SPECS` — лише профіль ширини. */
export const BASE_VIEWS = 13
/** Вигляди прокрутки: списки й картки без `full` (він тримає все). */
export const SCROLL = SPECS.flatMap((spec, v) =>
  spec.kind === "full" || pageSizeOf(spec) !== WINDOW_PAGE ? [] : [v]
)
export const WINDOWS = SPECS.flatMap((spec, v) =>
  spec.kind === "window" ? [v] : []
)
export const BASE_WINDOWS = WINDOWS.filter((v) => v < BASE_VIEWS)
/** The `full` views of the width profile: tasks by `rank`, organizations by `name`. */
export const STATUS_FULL = BASE_VIEWS
export const ORG_FULL = BASE_VIEWS + 1
/** The window of the width profile (sort fields and a filter). */
export const WIDE_WINDOW = WINDOWS[BASE_WINDOWS.length]!
/** The window with a page size of its own, only in the profile of {@link sized}. */
export const SIZED_WINDOW = WINDOWS[BASE_WINDOWS.length + 1]!
/** A step of the width profile over {@link SIZED_WINDOW} instead of its own views. */
export const sized = (s: Step): Step =>
  s.t === "page"
    ? { ...s, w: BASE_WINDOWS.length + 1 }
    : "v" in s && s.v >= BASE_VIEWS
      ? ({ ...s, v: SIZED_WINDOW } as Step)
      : s
export const isList = (spec: ViewSpec) =>
  spec.kind === "keys" || spec.kind === "full" || spec.kind === "window"
export const channel = (object: ObjectName, scope: string) =>
  channelTopic({
    kind: "changes",
    scopeKindId: SCOPE_KIND_ID,
    scope,
    object: object === TASK ? OBJECT_ID : ORGANIZATION_ID,
  })
export const CHANNELS = [
  channel(TASK, S),
  channel(TASK, T),
  channel(ORG, S),
  channel(ORG, T),
]

// ── Знімок прав (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Втрата доступу»; «Кеш прав клієнта»,
// «Свіжість») ──
export const USER = "00000000-0000-4000-8000-0000000000a1"
export const OTHER_USER = "00000000-0000-4000-8000-0000000000a2"
// Обидва об'єкти моделі під договором прав: прохід і бар'єр судять і задачі,
// і цілі `include`.
// Організація моделі має поле сортування — локально тут, не в
// `core-support.ts`: вигляд `full` організацій судить оракул розміщення.
export const ORG_ENTRY: CatalogEntry = {
  ...org,
  attributes: [catalogEntryAttribute({ name: "name", column: "name" })],
}
const TASK_ENTRY: CatalogEntry = {
  ...task,
  attributes: task.attributes.map((a) =>
    a.name === "status"
      ? catalogEntryAttribute({
          name: "rank",
          column: "rank",
          type: "Ref",
          enumValues: [
            { name: "Zulu", label: "zulu" },
            { name: "Able", label: "able" },
          ],
        })
      : a
  ),
}
export const OBJECTS: readonly CatalogEntry[] = [TASK_ENTRY, ORG_ENTRY]
export const RIGHTS_OBJECTS: readonly CatalogEntry[] = [
  { ...TASK_ENTRY, rights: catalogRights() },
  { ...ORG_ENTRY, rights: catalogRights() },
]
export const LABELS: Readonly<Record<ObjectName, string>> = {
  [TASK]: "task",
  [ORG]: "organization",
}

/**
 * Права користувача моделі — еталон, незалежний від `readAllowed`: членство в
 * скоупах і рядки `read` рівня скоупу (`<мітка>\u0000<скоуп>`) обсягу `any`
 * та додаткові обсягу `own` (їх зникнення при наявному `any` — звуження).
 */
export interface Grant {
  readonly user: string
  readonly members: readonly string[]
  readonly reads: readonly string[]
  readonly extra: readonly string[]
}

export const grantKey = (object: ObjectName, scope: string) =>
  `${LABELS[object]}\u0000${scope}`

export const FULL_GRANT: Grant = {
  user: USER,
  members: [...SCOPES],
  reads: [TASK, ORG].flatMap((o) => SCOPES.map((x) => grantKey(o, x))),
  extra: [],
}

/** Пару заборонено: скоупу немає в членстві або немає жодного рядка `read`. */
export const grantDenies = (
  g: Grant,
  object: ObjectName,
  scope: string | null
) =>
  scope === null ||
  !g.members.includes(scope) ||
  !(
    g.reads.includes(grantKey(object, scope)) ||
    g.extra.includes(grantKey(object, scope))
  )

export const rightsRow = (at: string, extent: string): RightsRow => {
  const [object, scope] = at.split("\u0000") as [string, string]
  return {
    level: "scope",
    levelId: null,
    scope,
    container: null,
    object,
    action: "read",
    extent,
    dimensionId: null,
  }
}

export const snapshotOf = (g: Grant): RightsSnapshot => ({
  userId: g.user,
  scopeSets: g.members.map((scope) => ({ scopeKind: SCOPE_KIND_ID, scope })),
  rights: [
    ...g.reads.map((at) => rightsRow(at, "any")),
    ...g.extra.map((at) => rightsRow(at, "own")),
  ],
  members: [],
  heldContainers: [],
  dimensionValues: [],
})

export const without = (list: readonly string[], x: string) =>
  list.filter((y) => y !== x)
export const withOne = (list: readonly string[], x: string) =>
  list.includes(x) ? list : [...list, x]

/**
 * Еталон звуження (зріз фактів прав об'єкта), незалежний від `rightsFactsOf`: факти об'єкта
 * моделі — його рядки `read` (`any` і `own`), множина скоупів (вид один на
 * обидва об'єкти) і користувач. Звужено, коли вони різні.
 */
export const narrowedBy = (a: Grant, b: Grant, object: ObjectName): boolean => {
  const mine = (g: Grant) =>
    JSON.stringify([
      g.user,
      [...g.members].sort(),
      g.reads.filter((x) => x.startsWith(`${LABELS[object]}\u0000`)).sort(),
      g.extra.filter((x) => x.startsWith(`${LABELS[object]}\u0000`)).sort(),
    ])
  return mine(a) !== mine(b)
}

/** How the model answers a `rights` step. */
export type RightsHow =
  "lose" | "regain" | "narrow" | "same" | "fail" | "hold" | "user"

export type How = "ok" | "stale" | "forbidden" | "missing" | "unavailable"

/** What a signal step sends: an op of the change channel or an unparsable body. */
export type SignalOp =
  "create" | "update" | "markDeletion" | "delete" | "invalidate" | "garbage"

/**
 * How the model answers a held `run`: `busy` — a refusal from a rolled-back
 * transaction (`not_applied`, retryable); `internal` — the write commits,
 * then the answer fails to build (`applied`, delivered); `unavailable` — no
 * answer, before the commit (`at` 0) or after it.
 */
export type RunHow =
  "ok" | "conflict" | "forbidden" | "busy" | "internal" | "unavailable"

export type Step =
  | { t: "sub"; v: number }
  | { t: "unsub"; v: number; release: boolean }
  | { t: "churn"; v: number; scroll: boolean }
  | { t: "preload"; v: number; short: boolean }
  | { t: "slow"; v: number }
  | { t: "refresh"; v: number; showNew: boolean }
  | { t: "page"; w: number; dir: "after" | "before" }
  | { t: "visible"; v: number; on: boolean }
  | { t: "answer"; pick: number; how: How; at: number }
  | { t: "edit"; k: number; title: number }
  // Профіль ширини: чужа зміна поля сортування нових виглядів — `rank`
  // задачі чи `name` організації (`org`).
  | { t: "sortEdit"; org: boolean; k: number; value: number }
  | { t: "delete"; k: number }
  | { t: "gap"; k: number; remove: boolean }
  | { t: "move"; k: number }
  | { t: "lines"; qty: number }
  | { t: "create"; scope: number }
  | { t: "access"; which: number }
  | { t: "purgeKey"; org: boolean; k: number }
  | { t: "purgeScope"; org: boolean; scope: number }
  | { t: "hide"; org: boolean; k: number }
  | {
      t: "hideSection"
      state: "mounted" | "held" | "flight"
      then: "none" | "sub" | "preload"
      evict: boolean
    }
  | { t: "revalidate"; org: boolean; visibleOnly: boolean }
  | { t: "markStale"; k: number; plus: number }
  | { t: "disconnect"; channel: number; join: boolean }
  | { t: "markViews"; v: number; one: boolean; needs: boolean; news: boolean }
  | { t: "time"; ms: number }
  | { t: "epoch"; which: number }
  | { t: "close"; reason: CloseReason }
  | { t: "update"; k: number; lazy: boolean; base: number }
  // Профіль запису: `update` з `baseValues` і без; `same` — значення,
  // рівне базі.
  | {
      t: "write"
      k: number
      lazy: boolean
      base: number
      based: boolean
      same: boolean
    }
  // Сервер змінює поле ключа `run` у польоті. Інше поле (`own: false`) —
  // відмова версії, клітинка та сама на новішій версії: шлях повтору (`client-write.md` «Конфлікт»).
  // Записуване поле (`own: true`) — сервер судить сам: CAS фейка дає
  // `conflict` `fields`, з `beforeWrite` — відмову версії без повтору.
  | { t: "ahead"; pick: number; own: boolean }
  // Запис того самого поля ключа, чий виклик у черзі чи в польоті: клітинка
  // наступника — `baseValues` викликача, а не значення попередника
  // (`client-write.md` «`update`: база — клітинки й версія»).
  | { t: "follow"; pick: number }
  // «Перезаписати» (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): нове `update` тих самих полів ключа над відмовою
  // в журналі, база — підтверджений рядок.
  | { t: "overwrite"; pick: number }
  // «Скасувати» відмови, за якою в черзі ключа чекає наступник: клітинки
  // наступника, що не стартував, перераховуються без неї (`client-write.md` «Черга ключа запису й доказ бази»).
  | { t: "cancelAhead"; pick: number }
  // `markDeletion` ключа (`client-write.md`): за id і версією (база — як у `write`),
  // через чергу ключа, обидві позначки.
  | { t: "mark"; k: number; mark: boolean; base: number }
  // Власний `create` (`create` — чужа вставка на сервері): скоуп і
  // заголовок по обидва боки фільтра вигляду `title >= "m"`. `again` — ключем
  // останнього свого створення, доки воно не вдалося.
  | { t: "own"; scope: number; high: boolean; again?: boolean }
  // Спрямований крок: непорожній завантажений `full` 5 (у
  // худорлявих профілях — вікно 11), власний `create`, який його фільтр
  // приймає, і відповідь `ok` на його `run` тим самим кроком: «першим»
  // судиться серед інших рядків.
  | { t: "ownFirst"; scope: number }
  // Помилка викликача (`client-write.md`, «Мутація»): синхронний `TypeError`, журнал і транспорт
  // без змін.
  | { t: "typeError"; which: number }
  | { t: "run"; pick: number; how: RunHow; at: number }
  | { t: "act"; k: number; act: "retry" | "cancel" | "dismiss" }
  | {
      t: "onMutation"
      pick: number
      what: "edit" | "purge" | "hide" | "remove"
    }
  | { t: "removeMut"; k: number; cancel: boolean }
  | { t: "closeInFlight" }
  | { t: "rehydrate" }
  | { t: "stale"; org: boolean }
  | { t: "version" }
  | { t: "return"; minAge: number }
  | { t: "suspend" }
  | { t: "resume" }
  | { t: "due" }
  | { t: "outage"; steps: number }
  | { t: "exhaust" }
  // `object`: 0 — рядок `read` задач, 1 — організацій, 2 — членство в скоупі.
  | { t: "rights"; what: RightsHow; object: number; scope: number }
  | { t: "race"; group: number; settle: "now" | "later" }
  // Кроки сигналів приймача (`docs/architecture/realtime.md` «Приймач»). `ch`: 0 — канал скоупу рядка на
  // сервері, 1 — канал іншого скоупу; `ver`: 0 — версія сервера, 1 — старша
  // на одиницю (відлуння, переставлений сигнал), 2 — новіша (репліка
  // відстає); `change` — сервер спершу робить саму зміну.
  | {
      t: "signal"
      org: boolean
      k: number
      op: SignalOp
      ch: number
      ver: number
      change: boolean
    }
  // Повтор раніше надісланого повідомлення (той самий `id`): дубль і
  // перестановка — старе повідомлення після новіших.
  | { t: "replay"; pick: number }
  | { t: "join"; ch: number; recovered: boolean }
  // `ch` = CHANNELS.length — розрив усього з'єднання.
  | { t: "transport"; ch: number }
  | { t: "chanAuth"; ch: number }
  | { t: "connAuth"; final: boolean }
  | { t: "refreshTokens" }

const view = fc.nat(BASE_VIEWS - 1)
const k = fc.nat(KEYS.length - 1)
const one = <T extends Step["t"]>(t: T) => fc.constant(t)

/**
 * Ваги (бриф, крок 1): сума 250 (планувальник — по 1 на `suspend`, `resume`,
 * `due` і `outage`; вага підібрана за самотестом: більші ваги зсувають
 * насіння так, що дефекти горизонту й скасування знаходяться за вдвічі
 * більше прогонів; решта — 246: чужа зміна між межами сторінок `full` — 4; повернення — 8; перегідратація — 6; перемикання епохи — 6; `hide` над
 * ТЧ-підмножиною — 6; сторінка вікна — 8; запис — 50: `update` 14, відповідь
 * `run` 20, дії мутації 8, чужа правка, `purge` чи `hide` ключа з мутацією 6,
 * `dispose()` з мутацією в дорозі 2); `purge` (16 + 14), відсутній рядок і
 * застаріла репліка — по 30, тобто по ~12 % кроків (частина кроків
 * `answer` порожня, бо в польоті нічого нема, тож серед дійових кроків
 * частка вища, близько 15 %). Самотест тримає насіння, яке знаходить
 * дефекти за кількістю прогонів: зміна генератора (ваги, профілі, масиви
 * кроків) зсуває ці числа, тож після неї самотест перевіряють заново.
 */
export const STEP_ENTRIES: fc.WeightedArbitrary<Step>[] = [
  { weight: 24, arbitrary: fc.record({ t: one("sub"), v: view }) },
  // `release` — відписка й плин часу до звільнення одним кроком: звільнення
  // ключів (пам'ять версій, надгробки слотів `removed`) трапляється частіше.
  {
    weight: 12,
    arbitrary: fc.record({ t: one("unsub"), v: view, release: fc.boolean() }),
  },
  // Вигляд відкрили, він завантажився й закрився (прокрутка, перехід):
  // ключі проходять крізь сховище, пам'ять версій і надгробки витісняються.
  // `scroll` — те саме для всіх списків і карток підряд, як прокрутка: пам'ять
  // версій переповнюється, поки давнє читання іншого вигляду ще в польоті.
  {
    weight: 10,
    arbitrary: fc.record({ t: one("churn"), v: view, scroll: fc.boolean() }),
  },
  {
    weight: 4,
    arbitrary: fc.record({ t: one("preload"), v: view, short: fc.boolean() }),
  },
  // Повільна мережа: читання підписки доходять лише в кінці прогону.
  { weight: 4, arbitrary: fc.record({ t: one("slow"), v: view }) },
  {
    weight: 10,
    arbitrary: fc.record({ t: one("refresh"), v: view, showNew: fc.boolean() }),
  },
  // Сторінка вікна від краю: читання в польоті доходить пізніше, зокрема
  // після нового ланцюжка, `purge` чи `close`.
  {
    weight: 8,
    arbitrary: fc.record({
      t: one("page"),
      w: fc.nat(BASE_WINDOWS.length - 1),
      dir: fc.constantFrom<"after" | "before">("after", "after", "before"),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ t: one("visible"), v: view, on: fc.boolean() }),
  },
  ...(
    [
      ["ok", 10],
      ["stale", 30],
      ["missing", 30],
      ["forbidden", 4],
      ["unavailable", 4],
    ] as const
  ).map(([how, weight]) => ({
    weight,
    arbitrary: fc.record({
      t: one("answer"),
      pick: fc.nat(7),
      how: fc.constant<How>(how),
      at: fc.nat(6),
    }),
  })),
  {
    weight: 8,
    arbitrary: fc.record({
      t: one("edit"),
      k,
      title: fc.nat(TITLES.length - 1),
    }),
  },
  { weight: 4, arbitrary: fc.record({ t: one("delete"), k }) },
  // Чужа зміна між збереженими межами сторінок системного перечитування
  // `full`: рядок зникає чи перелітає на край порядку (за `title`) саме тоді,
  // коли перечитування стартувало. Хибна межа не дає ні пропуску, ні дубля.
  {
    weight: 4,
    arbitrary: fc.record({ t: one("gap"), k, remove: fc.boolean() }),
  },
  { weight: 6, arbitrary: fc.record({ t: one("move"), k }) },
  { weight: 2, arbitrary: fc.record({ t: one("lines"), qty: fc.nat(9) }) },
  { weight: 2, arbitrary: fc.record({ t: one("create"), scope: fc.nat(1) }) },
  { weight: 4, arbitrary: fc.record({ t: one("access"), which: fc.nat(2) }) },
  {
    weight: 16,
    arbitrary: fc.record({ t: one("purgeKey"), org: fc.boolean(), k }),
  },
  {
    weight: 14,
    arbitrary: fc.record({
      t: one("purgeScope"),
      org: fc.boolean(),
      scope: fc.nat(1),
    }),
  },
  // `hide` (права): значення ключа ховаються до читання,
  // що почалось після нього; перечитування видів-власників іде саме.
  {
    weight: 10,
    arbitrary: fc.record({ t: one("hide"), org: fc.boolean(), k }),
  },
  // `hide` власника ТЧ (K1) над ТЧ-підмножиною в заданому стані: змонтована,
  // утримувана без слухачів (`preload`, відписка до звільнення) чи з першим
  // завантаженням у польоті; далі — спостереження (монтування, `preload`) чи
  // нічого. `evict` — позначку `hide` K1 витісняють позначки інших ключів
  // (`tombstonesMax`). Випадкові кроки рідко складають ці стани самі.
  {
    weight: 6,
    arbitrary: fc.record({
      t: one("hideSection"),
      state: fc.constantFrom("mounted", "held", "flight"),
      then: fc.constantFrom("none", "sub", "preload"),
      evict: fc.boolean(),
    }),
  },
  {
    weight: 10,
    arbitrary: fc.record({
      t: one("revalidate"),
      org: fc.boolean(),
      visibleOnly: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ t: one("markStale"), k, plus: fc.nat(1) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      t: one("disconnect"),
      channel: fc.nat(CHANNELS.length),
      join: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      t: one("markViews"),
      v: view,
      one: fc.boolean(),
      needs: fc.boolean(),
      news: fc.boolean(),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      t: one("time"),
      ms: fc.constantFrom(500, RELEASE_MS, 5_000),
    }),
  },
  // База відповідає з іншою епохою версій: рестарт primary, PITR, репліка
  // (`null`); послідовність A, B, A — повернення покинутої.
  {
    weight: 6,
    arbitrary: fc.record({ t: one("epoch"), which: fc.nat(RANDOM_EPOCHS - 1) }),
  },
  // Запис: `update` з базою — підтвердженою версією,
  // серверною чи застарілою; ліниве поле перечитує картка.
  {
    weight: 14,
    arbitrary: fc.record({
      t: one("update"),
      k,
      lazy: fc.boolean(),
      base: fc.nat(2),
    }),
  },
  // Відповідь на будь-який `run` у польоті в будь-якому порядку.
  ...(
    [
      ["ok", 10],
      ["conflict", 3],
      // Частка `forbidden` поділена на місці: сума ваг і межі решти ті самі,
      // тож закріплене насіння дає ті самі кроки.
      ["forbidden", 1],
      ["busy", 1],
      ["internal", 1],
      ["unavailable", 4],
    ] as const
  ).map(([how, weight]) => ({
    weight,
    arbitrary: fc.record({
      t: one("run"),
      pick: fc.nat(3),
      how: fc.constant<RunHow>(how),
      at: fc.nat(1),
    }),
  })),
  {
    weight: 8,
    arbitrary: fc.record({
      t: one("act"),
      k,
      act: fc.constantFrom<"retry" | "cancel" | "dismiss">(
        "retry",
        "cancel",
        "dismiss"
      ),
    }),
  },
  // Чужа правка, `purge` чи `hide` саме ключа з мутацією: випадкові кроки
  // рідко влучають у нього.
  {
    weight: 6,
    arbitrary: fc.record({
      t: one("onMutation"),
      pick: fc.nat(3),
      what: fc.constantFrom<"edit" | "purge" | "hide" | "remove">(
        "edit",
        "purge",
        "hide",
        "remove"
      ),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: one("closeInFlight") }) },
  // Перегідратація: знімок ядра, нове ядро над тим
  // самим сервером, `hydrate`, `endHydration`, звірка.
  { weight: 6, arbitrary: fc.record({ t: one("rehydrate") }) },
  // Несумісний об'єкт: липка позначка `stale-client`
  // й відповіді `version` без розбіжності, що її не знімають.
  { weight: 1, arbitrary: fc.record({ t: one("stale"), org: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ t: one("version") }) },
  // Повернення: частина `version` і перечитування
  // видимих виглядів з межею свіжості; межі — менша й більша за кроки `time`.
  {
    weight: 8,
    arbitrary: fc.record({
      t: one("return"),
      minAge: fc.constantFrom(RELEASE_MS, 5_000),
    }),
  },
  // Планувальник свіжості (`client-data.md` «Стан цілі»): вкладка ховається й повертається,
  // час іде до найближчого строку планувальника, сервер недоступний кілька кроків.
  { weight: 1, arbitrary: fc.record({ t: one("suspend") }) },
  { weight: 1, arbitrary: fc.record({ t: one("resume") }) },
  { weight: 1, arbitrary: fc.record({ t: one("due") }) },
  {
    weight: 1,
    arbitrary: fc.record({
      t: one("outage"),
      steps: fc.integer({ min: 1, max: 6 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: one("close"),
      reason: fc.constantFrom<CloseReason>(
        "disposed",
        "session-changed",
        "signed-out",
        "subject-changed"
      ),
    }),
  },
]
export const STEP: fc.Arbitrary<Step> = fc.oneof(...STEP_ENTRIES)

/**
 * Вигляди, чиє читання крок `race` запускає до відправки знімка: картка з
 * ТЧ свого власника, картки, ТЧ і списки ключів задач.
 */
export const RACE_GROUPS: readonly (readonly number[])[] = [
  [2, 4],
  [3],
  [4],
  [0],
  [1],
  [7],
  [8],
  [2],
]

/**
 * Кроки знімка прав поверх звичайних: сума 52 проти 250,
 * тож заміна знімка йде в кожному прогоні кілька разів. `race` — обов'язковий
 * крок архітекторки: читання пари стартує до відправки знімка, пари в
 * сховищі немає, знімок її забороняє, відповідь осідає після заміни — одразу
 * чи пізніше, у будь-якому порядку з рештою кроків.
 */
export const RIGHTS_ENTRIES: fc.WeightedArbitrary<Step>[] = [
  ...STEP_ENTRIES,
  ...(
    [
      ["lose", 10],
      ["regain", 10],
      ["narrow", 4],
      ["same", 3],
      ["fail", 3],
      ["hold", 6],
      ["user", 1],
    ] as const
  ).map(([what, weight]) => ({
    weight,
    arbitrary: fc.record({
      t: one("rights"),
      what: fc.constant<RightsHow>(what),
      object: fc.nat(2),
      scope: fc.nat(1),
    }),
  })),
  {
    weight: 15,
    arbitrary: fc.record({
      t: one("race"),
      group: fc.nat(RACE_GROUPS.length - 1),
      settle: fc.constantFrom<"now" | "later">("now", "later"),
    }),
  },
]
export const RIGHTS_STEP: fc.Arbitrary<Step> = fc.oneof(...RIGHTS_ENTRIES)

/**
 * Кроки сигналів поверх кроків знімка прав: сума 60 проти
 * 302, тож сигнали йдуть у кожному прогоні кілька разів, а приєднання,
 * розриви й відмови каналів — у більшості. Кроки прав і решта лишаються:
 * приймач судять ті самі інваріанти й бар'єри.
 */
export const SIGNAL_ENTRIES: fc.WeightedArbitrary<Step>[] = [
  ...RIGHTS_ENTRIES,
  {
    weight: 32,
    arbitrary: fc.record({
      t: one("signal"),
      org: fc.boolean(),
      k,
      op: fc.constantFrom<SignalOp>(
        "update",
        "update",
        "update",
        "create",
        "markDeletion",
        "delete",
        "delete",
        "invalidate",
        "garbage"
      ),
      ch: fc.constantFrom(0, 0, 0, 1),
      ver: fc.constantFrom(0, 0, 1, 2),
      change: fc.boolean(),
    }),
  },
  { weight: 8, arbitrary: fc.record({ t: one("replay"), pick: fc.nat(15) }) },
  {
    weight: 7,
    arbitrary: fc.record({
      t: one("join"),
      ch: fc.nat(CHANNELS.length - 1),
      recovered: fc.boolean(),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({ t: one("transport"), ch: fc.nat(CHANNELS.length) }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      t: one("chanAuth"),
      ch: fc.nat(CHANNELS.length - 1),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      t: one("connAuth"),
      final: fc.constantFrom(false, false, false, true),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: one("refreshTokens") }) },
]
export const SIGNAL_STEP: fc.Arbitrary<Step> = fc.oneof(...SIGNAL_ENTRIES)

/**
 * Профіль запису (`WRITE_ENTRIES`): кроки сигналів, прав і решта плюс запис — сума
 * 270 проти 362, тож запис іде в кожному прогоні багато разів. `update` з
 * `baseValues` (база — підтверджений рядок, сервер чи застаріла клітинка) і
 * без, значення, рівне базі; запис поверх живого виклику того самого поля
 * (`follow`); відповіді `run` у будь-якому порядку (`conflict` `fields` дає
 * CAS фейка на `ok`), відмова версії поверх чужої правки (`ahead`); дії
 * мутації над ключем з чергою, «Перезаписати» над відмовою (`overwrite`) і
 * «Скасувати» відмови з наступником у черзі (`cancelAhead`); `markDeletion`
 * (`mark`), власний `create` (`own`, спрямований `ownFirst`) і помилки
 * викликача (`typeError`).
 */
export const WRITE_ENTRIES: fc.WeightedArbitrary<Step>[] = [
  ...SIGNAL_ENTRIES,
  {
    weight: 50,
    arbitrary: fc.record({
      t: one("write"),
      k,
      lazy: fc.boolean(),
      base: fc.nat(2),
      based: fc.constantFrom(true, true, true, false),
      same: fc.constantFrom(false, false, true),
    }),
  },
  {
    weight: 40,
    arbitrary: fc.record({
      t: one("ahead"),
      pick: fc.nat(3),
      own: fc.constantFrom(false, false, true),
    }),
  },
  {
    weight: 20,
    arbitrary: fc.record({ t: one("follow"), pick: fc.nat(3) }),
  },
  {
    weight: 10,
    arbitrary: fc.record({ t: one("overwrite"), pick: fc.nat(3) }),
  },
  {
    weight: 10,
    arbitrary: fc.record({ t: one("cancelAhead"), pick: fc.nat(3) }),
  },
  {
    weight: 12,
    arbitrary: fc.record({
      t: one("mark"),
      k,
      mark: fc.boolean(),
      base: fc.nat(2),
    }),
  },
  {
    weight: 10,
    // `again` — старший біт того самого числа, а не своє поле: зайвий вибір
    // зсунув би решту послідовності, і закріплений сид губив би покриття.
    arbitrary: fc
      .record({ t: one("own"), scope: fc.nat(3), high: fc.boolean() })
      .map(({ scope, ...s }) => ({ ...s, scope: scope % 2, again: scope > 1 })),
  },
  {
    weight: 4,
    arbitrary: fc.record({ t: one("typeError"), which: fc.nat(6) }),
  },
  {
    weight: 6,
    arbitrary: fc.record({ t: one("ownFirst"), scope: fc.nat(1) }),
  },
  // Вкладка ховається й іде час: вікно спокою О4 бачить і профіль запису,
  // де `run` у польоті майже завжди.
  { weight: 6, arbitrary: fc.record({ t: one("suspend") }) },
  {
    weight: 6,
    arbitrary: fc.record({
      t: one("time"),
      ms: fc.constantFrom(500, RELEASE_MS, 5_000),
    }),
  },
  // Перечитування бази й повтору версії доходять відповіддю з рядком: без неї
  // запис з `baseValues` осідає без `run`, і Ж2 нічого не судить.
  {
    weight: 30,
    arbitrary: fc.record({
      t: one("answer"),
      pick: fc.nat(7),
      how: fc.constant<How>("ok"),
      at: fc.nat(6),
    }),
  },
  ...(
    [
      ["ok", 24],
      ["conflict", 8],
      ["forbidden", 2],
      ["busy", 1],
      ["internal", 1],
      ["unavailable", 8],
    ] as const
  ).map(([how, weight]) => ({
    weight,
    arbitrary: fc.record({
      t: one("run"),
      pick: fc.nat(3),
      how: fc.constant<RunHow>(how),
      at: fc.nat(1),
    }),
  })),
  {
    weight: 12,
    arbitrary: fc.record({
      t: one("act"),
      k,
      act: fc.constantFrom<"retry" | "cancel" | "dismiss">(
        "retry",
        "cancel",
        "dismiss"
      ),
    }),
  },
  {
    weight: 10,
    arbitrary: fc.record({
      t: one("onMutation"),
      pick: fc.nat(3),
      what: fc.constantFrom<"edit" | "purge" | "hide" | "remove">(
        "edit",
        "purge",
        "hide",
        "remove"
      ),
    }),
  },
]
export const WRITE_STEP: fc.Arbitrary<Step> = fc.oneof(...WRITE_ENTRIES)

/**
 * Профіль ширини оракула розміщення (спека #792 §5.1): кроки запису (з ним
 * предикат «власна мутація чи відкладений суд» і `unsure`) плюс утримання виглядів хвоста `SPECS`, сторінка
 * вікна хвоста, системне перечитування й чужа зміна полів сортування нових
 * виглядів. Окремий набір, а не `STEP_ENTRIES`: генератори старих профілів,
 * їхні закріплені сиди й шляхи регресій не зсуваються.
 */
export const wideView = fc.integer({ min: BASE_VIEWS, max: SIZED_WINDOW - 1 })
export const WIDE_ENTRIES: fc.WeightedArbitrary<Step>[] = [
  ...WRITE_ENTRIES,
  { weight: 30, arbitrary: fc.record({ t: one("sub"), v: wideView }) },
  {
    weight: 10,
    arbitrary: fc.record({
      t: one("unsub"),
      v: wideView,
      release: fc.boolean(),
    }),
  },
  {
    weight: 10,
    arbitrary: fc.record({
      t: one("refresh"),
      v: wideView,
      showNew: fc.boolean(),
    }),
  },
  {
    weight: 10,
    arbitrary: fc.record({
      t: one("page"),
      w: fc.constant(BASE_WINDOWS.length),
      dir: fc.constantFrom<"after" | "before">("after", "after", "before"),
    }),
  },
  {
    weight: 10,
    arbitrary: fc.record({
      t: one("revalidate"),
      org: fc.boolean(),
      visibleOnly: fc.boolean(),
    }),
  },
  {
    weight: 24,
    arbitrary: fc.record({
      t: one("sortEdit"),
      org: fc.boolean(),
      k,
      value: fc.nat(11),
    }),
  },
]
export const WIDE_STEP: fc.Arbitrary<Step> = fc.oneof(...WIDE_ENTRIES)
/**
 * Спрямовані сценарії профілю ширини, як `QUEUE_SCENARIOS`: вигляд хвоста
 * завантажено, чужа зміна поля його порядку чи фільтра, системне
 * перечитування й відповіді. Випадкові кроки рідко складають їх самі, а
 * вимогливе судження ключа, що випав зі сторінок перечитування вікна зі
 * зміненим кортежем, без них недосяжне. Сценарій — ті самі кроки,
 * жоден крок моделі не знає про нього.
 */
export const WIDE_SCENARIOS: fc.Arbitrary<Step[]> = fc
  .tuple(k, fc.nat(11), fc.nat(2))
  .map(([k, value, which]) => {
    const answers = (n: number): Step[] =>
      Array.from({ length: n }, () => ({
        t: "answer",
        pick: 0,
        how: "ok",
        at: 0,
      }))
    const [v, change, org]: [number, Step, boolean] =
      which === 0
        ? // Вихід з фільтра вікна: заголовок «a…» — і поле порядку.
          [WIDE_WINDOW, { t: "edit", k, title: 0 }, false]
        : which === 1
          ? [STATUS_FULL, { t: "sortEdit", org: false, k, value }, false]
          : [ORG_FULL, { t: "sortEdit", org: true, k, value }, true]
    return [
      { t: "sub", v },
      ...answers(4),
      change,
      { t: "revalidate", org, visibleOnly: false },
      ...answers(6),
    ]
  })
/** `fullLimit` of a width run over the limit: the tasks of `full` exceed it. */
export const WIDE_FULL_LIMIT = 3

/** One read the model delivered: what it carried, by its arrival index. */
export interface Delivery {
  readonly index: number
  readonly object: ObjectName
  readonly rows: ReadonlyMap<Key, number>
  /** A section read: its owner and owner version. */
  readonly owner?: { readonly key: Key; readonly version: number }
}

export class ModelFailure extends Error {}

/**
 * Кроки, що не змінюють ні правди сервера, ні віри клієнта (О3 не рахує їх
 * зміною): плин часу, життєвий цикл вкладки й події каналу, які самі лише
 * вказують читанню час.
 */
export const QUIET_STEPS: ReadonlySet<Step["t"]> = new Set([
  "time",
  "due",
  "join",
  "transport",
  "suspend",
  "resume",
])

/** A `run` the model's server holds. */
export interface HeldRun {
  readonly request: Parameters<ServerPort["run"]>[0]
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
  /** Old profiles: the attempt that sent it; the write profile binds it later. */
  attempt: ModelAttempt | undefined
  readonly arrived?: ArrivedRun
  /** Its deadline passed: the core has settled it and hears no answer. */
  late?: true
}

/**
 * Межа часу запису (`docs/architecture/client-write.md` «Помилки») очима
 * сервера моделі: запис, чий `signal` скасовано, виходить з `runs` — ядро осіло
 * його з невідомою долею й відповіді вже не чує. Сервер ще може його виконати:
 * суд той самий, що й у вчасного (`answerRun`), а наслідок бере {@link end}.
 */
export function createLateRuns(
  runs: HeldRun[],
  bind: () => void,
  logLength: () => number
) {
  const late: HeldRun[] = []
  return {
    hold(held: HeldRun, signal: AbortSignal | undefined) {
      runs.push(held)
      signal?.addEventListener("abort", () => {
        bind()
        const at = runs.indexOf(held)
        if (at < 0) return
        runs.splice(at, 1)
        late.push(held)
        held.late = true
        const { attempt, arrived } = held
        if (attempt !== undefined) {
          attempt.answer = "command.timeout"
          attempt.expiredFrom = logLength()
        }
        if (arrived !== undefined) {
          arrived.answered = true
          if (arrived.bound !== undefined)
            arrived.bound.answer = "command.timeout"
        }
        heardRun(attempt, { applied: false, delivered: false })
        writeCounters.pastDeadline++
      })
    },
    /** The oldest write past its deadline the server has not judged yet. */
    next: () => late.shift(),
    /** The server ended a late write: nobody hears it, only the fact stays. */
    end(held: HeldRun, applied: boolean) {
      if (applied) {
        heardRun(held.attempt, { applied, delivered: false })
        writeCounters.lateCommitted++
      } else writeCounters.lateRefused++
    },
  }
}

/**
 * Профіль прогону. `full` — кроки як згенеровано. Інші не тримають `full`
 * (він тримає кожен рядок об'єкта, і ключі не звільняються) і роблять
 * `purge` лише одного об'єкта: `purge` робить недійсними всі завантаження
 * свого об'єкта в польоті (П12), а давнє читання іншого має дійти пізно,
 * після витіснень. `scroll` — `purge` організацій і прокрутка задач:
 * витісняється переважно пам'ять версій; `burial` — `purge` задач (кожен
 * ховає кілька ключів), прокрутку замінено звичайною підпискою, давнє
 * читання — організацій: витісняються переважно надгробки. Так горизонт
 * однієї мапи не затуляє дефекту іншої.
 */
export type Profile = "full" | "scroll" | "burial"

export function leanStep(s: Step, profile: Profile): Step {
  if (s.t === "churn" && profile === "burial") return { t: "sub", v: s.v }
  // У `burial` завантаження задач у польоті скасовує їхній `purge`: давнє
  // читання — організацій.
  if (s.t === "slow" && profile === "burial") return { ...s, v: 9 + (s.v % 2) }
  if (s.t === "revalidate" && profile === "burial") return { ...s, org: true }
  if (
    (s.t === "sub" || s.t === "churn" || s.t === "preload") &&
    SPECS[s.v]!.kind === "full"
  )
    // Профіль ширини: `full` хвоста — вікно хвоста (той самий фільтр і порядок).
    return { ...s, v: s.v >= BASE_VIEWS ? WIDE_WINDOW : s.v === 5 ? 7 : 8 }
  if (s.t === "purgeKey" || s.t === "purgeScope")
    return { ...s, org: profile === "scroll" }
  return s
}

export const fail = (label: string, message: string): never => {
  throw new ModelFailure(`${label}: ${message}`)
}

/**
 * Склад `old` виріс до `now` сторінками вікна в польоті (`paging` по `page`
 * рядків): порядок старих ключів той самий, приріст не більший за ці сторінки,
 * а нові ключі — за одним із країв: сторінка входить у вікно цілою. Порожнє
 * вікно росте так само.
 */
export const grewAtEdge = (
  old: readonly Key[],
  now: readonly Key[],
  paging: number,
  page: number
): boolean => {
  const grown = now.length - old.length
  return (
    grown > 0 &&
    grown <= paging * page &&
    (now.slice(0, old.length).join() === old.join() ||
      now.slice(grown).join() === old.join())
  )
}

/** Дає дійти всім мікрозадачам: ядро не ставить макрозадач, крім таймерів. */
export const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

export const id = (object: ObjectName, k: Key) => `${object}\u0000${k}`

/** A run of the write profile: half of them over a fake with `beforeWrite`. */
export interface WriteRun {
  /** The fake judges the version of tasks, not their fields (ADR-0096). */
  readonly beforeWrite: boolean
  /**
   * The width profile of the placement oracle (spec #792 §5.1): the tail of
   * `SPECS` and, when given, a small `fullLimit` (`full` over the limit).
   */
  readonly wide?: { readonly fullLimit?: number }
}

/**
 * Сценарії черги ключа (client-write.md «Черга ключа запису й доказ бази»): запис з `baseValues` (`P`), за ним запис з
 * `baseValues` (`B`) і `markDeletion` (`S`) того самого ключа, відповіді `run`.
 * Випадкові кроки доходять до цих переплетень рідше за один на тисячі
 * прогонів, тож лічильники версії (`versionMoved`, `versionChained`,
 * `versionKept`) закріпленого прогону без них не набираються. Сценарій —
 * частина тих самих кроків, не окремий режим: жоден крок моделі не знає про
 * нього.
 */
export const QUEUE_SCENARIOS: fc.Arbitrary<Step[]> = fc
  .tuple(fc.nat(4), fc.constantFrom(0, 0, 1, 2))
  .chain(([k, base]) => {
    const write = (lazy: boolean): Step => ({
      t: "write",
      k,
      lazy,
      base,
      based: true,
      same: false,
    })
    const mark: Step = { t: "mark", k, mark: true, base: 0 }
    const run: Step = { t: "run", pick: 0, how: "ok", at: 0 }
    const answer: Step = { t: "answer", pick: 0, how: "ok", at: 0 }
    const ahead: Step = { t: "ahead", pick: 0, own: false }
    return fc.constantFrom<Step[]>(
      // Версію `S` зрушив `P` — шлях полів і шлях версії.
      [write(false), mark, run, run, run],
      // Ланцюг `P` → `B` → `S`; `B` пише інше поле, тож його база не стара.
      [write(false), write(true), mark, run, answer, run, run, run],
      // Чужа зміна перед `B`: «до» `B` чуже, і `S` лишає версію після `P`.
      [
        write(false),
        write(true),
        mark,
        run,
        ahead,
        answer,
        answer,
        run,
        run,
        run,
      ]
    )
  })
