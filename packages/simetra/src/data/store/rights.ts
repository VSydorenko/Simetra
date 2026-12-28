import {
  ZERO_UUID,
  parseTopic,
  type CatalogEntry,
  type CatalogIndex,
  type RightsRow,
  type RightsSnapshot,
} from "simetra/model"
import type { Values } from "./types"

/**
 * Предикати знімка прав (`docs/architecture/client-data.md` «Кеш прав
 * клієнта» «Знімок»): чисті, без доступу до бази. Це дзеркала SQL:
 * `readAllowed` — безрядкова частина політики читання, `canSubscribe` — режим
 * підписки `signal_topic_allowed`. Еквівалентність на тих самих фікстурах
 * доводить DB-тест.
 */

/** Пара, яку судить правило втрати: скоуп об'єкта (нескоуплений — `ZERO_UUID` чи `null`). */
export interface ReadPair {
  readonly scope: string | null
}

const readRows = (
  snapshot: RightsSnapshot,
  entry: Pick<CatalogEntry, "kindLabel">
) =>
  snapshot.rights.filter(
    (r: RightsRow) => r.action === "read" && r.object === entry.kindLabel
  )

/**
 * Контейнери мітки об'єкта з `heldContainers` (спека прав контейнера §1):
 * неявне читання рядка контейнера — не грант, тож рядків `read` воно не дає.
 */
const heldRows = (snapshot: RightsSnapshot, entry: CatalogEntry) =>
  snapshot.heldContainers.filter((h) => h.object === entry.kindLabel)

/**
 * Рядок діє в скоупі так само, як множини політики (`rights_any/own/dim` і
 * `rights_container`): рядок рівня `scope` чи `container` свого скоупу.
 * Рядки `global` і `everyUser` не мають скоупу й скоупленого об'єкта не
 * відкривають — політика бере лише рівень `scope` і `container`.
 */
const actsInScope = (row: RightsRow, scope: string | null): boolean =>
  (row.level === "scope" || row.level === "container") &&
  row.scope !== null &&
  row.scope === scope

/**
 * `publicRead` відкриває об'єкт лише ролі, яку покриває: гостю (знімок без
 * користувача) — тільки `anon`, користувачу — `anon` і `authenticated`.
 * Політика читання дає `authenticated` лише ролі користувача, не `anon`.
 */
const publicReadCovers = (
  snapshot: RightsSnapshot,
  entry: { readonly publicRead?: CatalogEntry["publicRead"] | undefined }
): boolean =>
  entry.publicRead === "anon" ||
  (entry.publicRead === "authenticated" && snapshot.userId !== null)

/**
 * Чи лишається пара (скоуп, об'єкт) читабельною за знімком. Об'єкт без
 * контракту `rights` — так: знімок його читання не описує. `publicRead`, що
 * покриває роль знімка, — так.
 * Скоуплений — скоуп у `scopeSets` свого виду й рядок `read`, що діє в
 * скоупі, будь-якого обсягу, зокрема контейнерний. Нескоуплений — будь-який
 * рядок `read` мітки об'єкта. Пару контейнерного об'єкта відкриває й запис
 * `heldContainers` цього об'єкта й скоупу (спека прав контейнера §1) — у
 * межі тенанта, як політику `read_as_container`.
 */
export function readAllowed(
  snapshot: RightsSnapshot,
  pair: ReadPair,
  entry: CatalogEntry
): boolean {
  if (entry.rights === undefined) return true
  if (publicReadCovers(snapshot, entry)) return true
  const rows = readRows(snapshot, entry)
  const held = heldRows(snapshot, entry)
  if (entry.scopeKindId === undefined) return rows.length > 0 || held.length > 0
  const scope = pair.scope
  const kind = entry.scopeKindId
  return (
    scope !== null &&
    snapshot.scopeSets.some((s) => s.scopeKind === kind && s.scope === scope) &&
    (rows.some((r) => actsInScope(r, scope)) ||
      held.some((h) => h.scope === scope))
  )
}

/** Скільки скоупів одного об'єкта тримає `rememberedReads`. */
export const REMEMBERED_SCOPES_MAX = 1000

/**
 * `readAllowed` одного знімка з пам'яттю: вердикт питає пару на кожен рядок
 * відповіді, а суд щоразу перебирає всі рядки прав. Знімок сталий, тож відповідь
 * живе, доки живе сама функція, — ширше її не тримати: інший знімок судить
 * інакше. Те, що міняється без нового знімка (вікно винятку кореня), сюди не
 * входить. Скоупи приносять і рядки, яких сховище не взяло, тож їх обмежує
 * `max`: повна пам'ять об'єкта починається спочатку.
 */
export function rememberedReads(
  snapshot: RightsSnapshot,
  max: number = REMEMBERED_SCOPES_MAX
): (scope: string | null, entry: CatalogEntry) => boolean {
  const byObject = new Map<string, Map<string | null, boolean>>()
  return (scope, entry) => {
    let answers = byObject.get(entry.id)
    if (answers === undefined)
      byObject.set(entry.id, (answers = new Map<string | null, boolean>()))
    let allowed = answers.get(scope)
    if (allowed === undefined) {
      allowed = readAllowed(snapshot, { scope }, entry)
      if (answers.size >= max) answers.clear()
      answers.set(scope, allowed)
    }
    return allowed
  }
}

// Рівні, рядок яких не прив'язаний ні до скоупу, ні до контейнера.
const GLOBAL_LEVELS: ReadonlySet<string> = new Set(["global", "everyUser"])

/**
 * The rights answer for an action: `"allowed"` — show
 * the command active; `"denied"` — hide it; `"awaiting-snapshot"` — show it
 * disabled ("checking rights"): a rights read in flight or planned will decide
 * it; `"server-decides"` — show it active, the database is the barrier and a
 * refusal comes as `command.forbidden`.
 */
export type CanAnswer =
  "allowed" | "denied" | "awaiting-snapshot" | "server-decides"

/**
 * Відповідь грубого обчислювача (`docs/architecture/client-data.md` «Кеш прав клієнта»):
 * `unknown` — знімок цього не вирішив; назовні не виходить.
 */
export type CoarseAnswer = boolean | "unknown"

/**
 * Внутрішня ознака «читання прав заплановане» від хука `useCan`:
 * `hydration` — знімок сервера React (сервер і кадр гідратації),
 * клієнт прочитає `rights` після `endHydration`; `subscription` — знімок
 * клієнта змонтованого хука: він підписник, тож його підписка поставить
 * вимогу знімка, коли її ще немає. Не публічна опція `CanOptions`.
 */
export type PlannedRead = "hydration" | "subscription"

/**
 * Внутрішня відповідь `core.can` для шару відповіді права:
 * `unknown` з класом причини. Клас `snapshot` («вирішить
 * знімок»: знімка немає чи скоуп у вікні винятку кореня) несе факти, від яких
 * залежить очікування; клас `server` («знімок не вирішить») — ні.
 */
export type CoreCanAnswer =
  | { readonly answer: boolean }
  | { readonly answer: "unknown"; readonly cause: "server" }
  | {
      readonly answer: "unknown"
      readonly cause: "snapshot"
      /** Каталог клієнта має `rightsSnapshot`: ядро взагалі читає знімок. */
      readonly catalogRights: boolean
      /**
       * Читання `rights` у польоті чи заплановане: політ частини стоїть, вимога
       * знімка з невичерпаним бюджетом, гідратація.
       */
      readonly reading: boolean
    }

/** What `can` judges an action on: the scope of a scoped object, a row. */
export interface CanOptions {
  /** The scope of a scoped object; an unscoped object ignores it. */
  readonly scope?: string | null
  /**
   * A row of the object. The coarse evaluator does not read it (row
   * conditions answer `unknown`); the row evaluator (#589) will.
   */
  readonly row?: Values
}

/**
 * Грубий обчислювач прав (ядро даних «Кеш прав клієнта» «Обчислювач») до
 * рядкового (#589): судить лише факти рівня скоупу за тими самими правилами, що
 * й `readAllowed`. `true` — лише рядок дії з обсягом `any` рівня скоупу свого
 * скоупу (нескоуплений — рядок `any` рівня `global` чи `everyUser`) чи
 * `publicRead` для `read`; умова рядка (`own`, вимір, контейнер,
 * `heldContainers`) — `unknown`: її судить лише база, а кнопка з `unknown`
 * лишається доступною. Дія, крім `read`, — `false` лише без жодного рядка цієї
 * дії в знімку. Межа «Користувачів» (будь-яка дія) і дослівна множина скоупів
 * виду відкривають не за знімком, тож `true` там стає `unknown`. Без знімка,
 * без контракту й скоуплений об'єкт без скоупу — `unknown`: знімок цього не
 * описує. `options.row` не читається.
 */
export function can(
  snapshot: RightsSnapshot | undefined,
  action: string,
  entry: CatalogEntry,
  options: CanOptions = {}
): CoarseAnswer {
  const contract = entry.rights
  if (snapshot === undefined || contract === undefined) return "unknown"
  const verbatim = contract.scopeSet === "verbatim"
  // Стеля: межа, яку знімок не описує, ніколи не дає `true`. Межа
  // «Користувачів» судить і дію над наявним рядком (`boundaries()`
  // компілятора), тож — для будь-якої дії.
  const capped = (answer: CoarseAnswer): CoarseAnswer =>
    answer === true && (verbatim || contract.readBoundary.includes("users"))
      ? "unknown"
      : answer
  if (action === "read" && publicReadCovers(snapshot, entry))
    return capped(true)
  const rows = snapshot.rights.filter(
    (r) => r.action === action && r.object === entry.kindLabel
  )
  // Неявне читання контейнера — лише `read` (спека прав контейнера §1).
  const held = action === "read" ? heldRows(snapshot, entry) : []
  if (entry.scopeKindId === undefined) {
    // Перелік дозволених рівнів, а не «не контейнер»: `level` — відкритий
    // рядок, і новий рівень не мусить дати `true` без суду сервера.
    if (rows.some((r) => GLOBAL_LEVELS.has(r.level) && r.extent === "any"))
      return capped(true)
    return rows.length > 0 || held.length > 0 ? "unknown" : false
  }
  const scope = options.scope
  if (scope === undefined || scope === null) return "unknown"
  const kind = entry.scopeKindId
  if (
    !snapshot.scopeSets.some((s) => s.scopeKind === kind && s.scope === scope)
  )
    return verbatim ? "unknown" : false
  const acting = rows.filter((r) => actsInScope(r, scope))
  if (acting.some((r) => r.level === "scope" && r.extent === "any"))
    return capped(true)
  if (acting.length > 0 || held.some((h) => h.scope === scope)) return "unknown"
  // Іншу дію, ніж `read`, клієнт не судить за межею рядків: будь-який рядок
  // дії (контейнерний без скоупу, чужого скоупу, глобальний) — умова, яку
  // судить сервер; `false` — лише без жодного рядка дії. `read` дзеркалить
  // `readAllowed`, чию еквівалентність з політикою доводить DB-тест.
  return action !== "read" && rows.length > 0 ? "unknown" : false
}

/** Що `judgeRows` знає про ціль: звіт не має ні скоупу питання, ні `publicRead`. */
export interface RowsTarget {
  readonly kindLabel: string
  /** Вид скоупу, за яким ціль ділиться; немає — рядки судяться всі разом. */
  readonly scopeKind?: string | undefined
  readonly publicRead?: CatalogEntry["publicRead"] | undefined
}

/**
 * Право на звіт (`use`) чи регістр (`read`, `write`) — за самими рядками
 * знімка. Меж читання клієнт тут не знає (контракт прав є не в кожного
 * регістра, у звіту його немає), тож `true` не буває: є рядок — вирішить база.
 * `false` — лише коли жоден рядок дії не може нічого відкрити; `publicRead`
 * відкриває лише читання. Скоуплену ціль у названому
 * скоупі відкриває рядок цього скоупу (`actsInScope`) чи рядок контейнера без
 * скоупу: чий то контейнер, знімок не каже. Без скоупу в питанні досить
 * будь-якого рядка дії. Звіт формує числа за всіма скоупами людини, тож його
 * ціль виду скоупу не називає. Щойно створений корінь (`inRootWindow`) чекає
 * нового знімка, як в об'єкта: старий про нього не знає.
 */
export function judgeRows(
  snapshot: RightsSnapshot | undefined,
  action: string,
  target: RowsTarget,
  scope?: string | null,
  inRootWindow?: (scope: string) => boolean
): false | "snapshot" | "server" {
  if (snapshot === undefined) return "snapshot"
  if (action === "read" && publicReadCovers(snapshot, target)) return "server"
  const asked = target.scopeKind === undefined ? null : (scope ?? null)
  if (asked !== null && inRootWindow?.(asked) === true) return "snapshot"
  return snapshot.rights.some(
    (r) =>
      r.action === action &&
      r.object === target.kindLabel &&
      (asked === null ||
        actsInScope(r, asked) ||
        (r.level === "container" && r.scope === null))
  )
    ? "server"
    : false
}

/**
 * Клас причини `unknown` (`docs/architecture/client-data.md` «Кеш прав клієнта») разом із
 * відповіддю обчислювача. `true` і `false` грубого `can` проходять як є
 * (`allowed` — «нинішнє `true`»): так `publicRead` скоупленого об'єкта без
 * скоупу лишається `true`. Класифікується лише `unknown`: запис без
 * контракту прав і скоуплений об'єкт без скоупу знімок не вирішить і тоді,
 * коли знімка ще немає; «знімка немає» — вирішить. Вікно винятку кореня
 * `inRootWindow` (лише для скоупленого: нескоуплений скоупу не читає) судиться
 * до обчислювача, як і досі: знімок, що ще не знає R, не відповідає за R.
 * Решта `unknown` — умова рядка чи межа, яку знімок не описує, — `server`.
 */
export function judgeCan(
  snapshot: RightsSnapshot | undefined,
  action: string,
  entry: CatalogEntry,
  options: CanOptions,
  inRootWindow: (scope: string) => boolean
): boolean | "snapshot" | "server" {
  if (entry.rights === undefined) return "server"
  const scoped = entry.scopeKindId !== undefined
  const scope = options.scope ?? null
  if (scoped && scope !== null && inRootWindow(scope)) return "snapshot"
  const answer = can(snapshot, action, entry, options)
  if (answer !== "unknown") return answer
  if (scoped && scope === null) return "server"
  return snapshot === undefined ? "snapshot" : "server"
}

/**
 * Шар відповіді права: чотири відповіді з
 * внутрішньої. `undefined` — рантайму немає чи він закритий: читання не
 * буде. Клас «вирішить знімок» чекає лише поки каталог має знімок прав і
 * читання `rights` у польоті чи заплановане; інакше — суд бази, а не вічне
 * очікування. Межа відкинутих сесії тут не факт: права читаються й за нею, а
 * збої так само вичерпують бюджет повтору.
 */
export function answerOf(answer: CoreCanAnswer | undefined): CanAnswer {
  if (answer === undefined) return "server-decides"
  if (answer.answer !== "unknown") return answer.answer ? "allowed" : "denied"
  return answer.cause === "snapshot" && answer.catalogRights && answer.reading
    ? "awaiting-snapshot"
    : "server-decides"
}

/**
 * Чи може користувач підписатися на канал: дзеркало режиму підписки
 * `signal_topic_allowed` (`compiler/signal/units.ts`). Канал користувача —
 * лише свій `userId`; канал прав скоупу — пара в `scopeSets` (межа тенанта
 * виду, без умови права), глобальний (обидва нулі) — дійсний користувач;
 * змішані нулі й вид поза видами скоупу в `scopeSets` не трапляються, тож
 * `false`. Канал змін об'єкта чи регістра судить одне правило: `publicRead`
 * скоупленого об'єкта скоупу не перевіряє, як і SQL. Інакше — скоуп у межі
 * тенанта й безрядкове право `read`: рядок рівня `scope` свого скоупу
 * (скоуплений) чи будь-який не контейнерний рядок (нескоуплений,
 * `has_right`). Лише контейнерне право канал не відкриває.
 */
export function canSubscribe(
  snapshot: RightsSnapshot,
  channel: string,
  index: Pick<CatalogIndex, "targetById">
): boolean {
  if (snapshot.userId === null) return false
  const topic = parseTopic(channel)
  if (topic === undefined) return false
  if (topic.kind === "user") return topic.userId === snapshot.userId
  if (topic.kind === "rights") {
    if (topic.scopeKindId === ZERO_UUID && topic.scope === ZERO_UUID)
      return true
    return snapshot.scopeSets.some(
      (s) => s.scopeKind === topic.scopeKindId && s.scope === topic.scope
    )
  }
  const target = index.targetById.get(topic.object)
  if (target === undefined || !target.signal) return false
  const kind = target.scopeKind ?? ZERO_UUID
  if (topic.scopeKindId !== kind) return false
  const scoped = target.scopeKind !== undefined
  if (target.publicRead !== undefined) {
    return scoped ? true : topic.scope === ZERO_UUID
  }
  const inScope = scoped
    ? snapshot.scopeSets.some(
        (s) => s.scopeKind === kind && s.scope === topic.scope
      )
    : topic.scope === ZERO_UUID
  if (!inScope) return false
  return readRows(snapshot, target).some((r) =>
    scoped
      ? r.level === "scope" && r.scope === topic.scope
      : r.level !== "container"
  )
}

/**
 * Зріз фактів прав об'єкта (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Втрата доступу»): канонічна множина
 * фактів знімка, від яких залежить читання об'єкта, — відсортовані рядки без
 * повторів, тож два знімки порівнюються рівністю масивів, а порядок у знімку
 * не важить. Рядки прав мітки — усіх дій: `own`, вимір і контейнер діють
 * через рядок `read`, а що з них лишилось видимим, судить лише сервер.
 * Об'єкт без контракту `rights` знімок не описує — порожній зріз.
 */
export function rightsFactsOf(
  snapshot: RightsSnapshot,
  entry: CatalogEntry
): readonly string[] {
  const contract = entry.rights
  if (contract === undefined) return []
  // Межа «Користувачів» залежить від членства в скоупах будь-якого виду.
  const users = contract.readBoundary.includes("users")
  const ofKind = (scopeKind: string) =>
    users ||
    (entry.scopeKindId !== undefined && scopeKind === entry.scopeKindId)
  const dimensions = new Set<string>([
    ...contract.access.map((a) => a.dimensionId),
    ...contract.actions.flatMap((a) =>
      a.extents.flatMap((e) => (e.form === "dimension" ? [e.dimensionId] : []))
    ),
  ])
  const facts = new Set<string>([JSON.stringify(["user", snapshot.userId])])
  const add = (fact: unknown[]) => facts.add(JSON.stringify(fact))
  for (const r of snapshot.rights)
    if (r.object === entry.kindLabel)
      add([
        "right",
        r.action,
        r.level,
        r.levelId,
        r.scope,
        r.container,
        r.extent,
        r.dimensionId,
      ])
  for (const s of snapshot.scopeSets)
    if (ofKind(s.scopeKind)) add(["scope", s.scopeKind, s.scope])
  for (const m of snapshot.members)
    if (ofKind(m.scopeKind)) add(["member", m.scopeKind, m.scope, m.member])
  for (const d of snapshot.dimensionValues)
    if (dimensions.has(d.dimension))
      add([
        "dimension",
        d.dimension,
        [...d.values].sort(),
        d.truncated ?? false,
        d.digest ?? null,
      ])
  for (const h of heldRows(snapshot, entry)) add(["held", h.container, h.scope])
  return [...facts].sort()
}

/**
 * Чи забороняє знімок хоч одну пару об'єкта: тоді рядки ТЧ власників з
 * невідомим скоупом (шапки в сховищі немає, або вона іншої версії чи епохи
 * версій, ніж `ownerVersion` ТЧ) прибирає кожен прохід прав
 * (`replaceRights`) — їх не судити за парою, а повертає наступне читання,
 * як прохід прибирає рядки шапки кожної забороненої пари. Скоупленому
 * об'єкту, якого не відкриває `publicRead`, знімок забороняє скоупи поза
 * своїми; нескоупленому — його єдину пару, коли читання не дозволено.
 */
export function deniesSomePair(
  snapshot: RightsSnapshot,
  entry: CatalogEntry
): boolean {
  if (entry.rights === undefined) return false
  return entry.scopeKindId !== undefined
    ? !publicReadCovers(snapshot, entry)
    : !readAllowed(snapshot, { scope: null }, entry)
}

/**
 * Пари об'єкта, які попередній знімок забороняв, а новий дозволяє: читання,
 * що стартувало до застосування попереднього, їх і далі не пише (`docs/architecture/client-data.md`
 * «Сховища, власність рядка й версія», «Втрата доступу»). `"all"` — новий знімок відкриває кожну пару об'єкта
 * (`publicRead` тепер покриває роль), тож їх не перелічити.
 */
export function reopenedPairs(
  prev: RightsSnapshot,
  next: RightsSnapshot,
  entry: CatalogEntry
): "all" | (string | null)[] {
  if (entry.rights === undefined) return []
  if (!publicReadCovers(prev, entry) && publicReadCovers(next, entry))
    return "all"
  const reopened = (scope: string | null) =>
    !readAllowed(prev, { scope }, entry) && readAllowed(next, { scope }, entry)
  if (entry.scopeKindId === undefined) return reopened(null) ? [null] : []
  // Скоуплену пару новий знімок відкриває лише скоупом зі своїх `scopeSets`.
  const kind = entry.scopeKindId
  const scopes = new Set(
    next.scopeSets.filter((s) => s.scopeKind === kind).map((s) => s.scope)
  )
  return [...scopes].filter(reopened)
}
