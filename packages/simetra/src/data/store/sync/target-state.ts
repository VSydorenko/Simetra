import type { Evidence } from "./evidence"
import { FLIGHT_KIND_RULES, type FlightKind } from "./flight-kinds"
import { retryLeft, retryPause } from "./retry-budget"
import type {
  ReadCause,
  ReadWhy,
  RequirementKind,
  SettleOutcome,
} from "./vocabulary"

/*
 * Стан цілі (спека ядра синхронізації §5.6, Р-SK3-1…6): свіжість цілі — одне
 * незмінне значення з групами «вимоги», «доказ», «польоти», «строк»,
 * «видимість», «ревізія». Модуль не знає рядків, сховищ і транспорту: входи
 * переходів — значення, які шлях рахує зі сховищ (повнота цілі за
 * предикатом, годинник, пауза відкинутих). Переходи — чисті
 * `(стан, вхід) → стан`; інших способів змінити запис немає. Власник запису
 * (вигляд, ядро для службових цілей, черга ключів об'єкта) лише зберігає
 * результат переходу.
 */

/** Види вимог, що живуть у записі цілі. */
export type StoredRequirementKind = Extract<
  RequirementKind,
  | "composition-unconfirmed"
  | "target-behind-header"
  | "owner-header"
  | "rights-unconfirmed"
  | "section-unconfirmed"
>

interface RequirementBase {
  readonly kind: StoredRequirementKind
  /** Епоха сесії в мить постановки; доказ має стартувати не раніше неї. */
  readonly since: number
  /**
   * Власний строк вимоги запису (§5.2, Р-338-15): мить, коли її читання
   * настає. Ставлять його лише вимоги запису; `undefined` — бюджет повторів
   * вичерпано: вимогу знімка далі читає наступна службова точка, а запитувач
   * вимоги ТЧ здається (`conflict`) і знімає її.
   */
  readonly due?: number | undefined
  /** Номер спроби вимоги запису: 0 — перша, далі повтори до бюджету. */
  readonly attempt?: number
}

/** Склад вигляду не підтверджено з `since` (§5.2). */
export interface CompositionRequirement extends RequirementBase {
  readonly kind: "composition-unconfirmed"
}

/**
 * Ціль відстала від шапки (рядок 20): `barrier` — вимогу поставив бар'єр
 * знімка, тож її знімає системне перечитування, а не завантаження цілі.
 */
export interface BehindHeaderRequirement extends RequirementBase {
  readonly kind: "target-behind-header"
  readonly barrier: boolean
  /**
   * Ревізія шапки й епоха старту власної спроби, що вимоги не зняла (збій,
   * відкинуте за епохою). Вимога стоїть, але власний `commit` осідання
   * повтору не дає: його дає лише нова зміна шапки після старту спроби —
   * інша ревізія чи `hide` власника пізніше за епоху. `undefined` — спроби
   * ще не було.
   */
  readonly tried:
    { readonly revision: number; readonly start: number } | undefined
}

/**
 * Шапка власника ТЧ (рядок 22): `mark` — ідентифікатор позначки `removed`,
 * що її породила; повторна позначка того самого ідентифікатора зсуває
 * `since`, а не ставить нової вимоги.
 */
export interface OwnerHeaderRequirement extends RequirementBase {
  readonly kind: "owner-header"
  readonly mark: number
  /**
   * Епоха старту власної спроби завантаження, що вимоги не зняла (збій,
   * відкинуте за епохою); `undefined` — спроби ще не було. Вимога стоїть, але
   * власний `commit` осідання повтору не дає: його дає лише повторна позначка
   * після старту спроби (`since` більший за `tried`).
   */
  readonly tried: number | undefined
}

/**
 * Знімок прав не підтверджено з `since` (§5.2): осів `create` кореня виду
 * скоупу (П4-B §9.3), прийшов сигнал прав чи відмова каналу прав. Має `due`
 * і `attempt`.
 */
export interface RightsRequirement extends RequirementBase {
  readonly kind: "rights-unconfirmed"
  readonly attempt: number
  /**
   * Сигнал каналу користувача (Р-B62-8): старт польоту `rights`, що виконує
   * вимогу, поновлює токени каналів і знімає позначку ({@link takeRefresh}).
   */
  readonly refreshTokens?: true
}

/**
 * ТЧ власника підтверджено перед записом (§5.2, Р1 архітекторки 06.12): її
 * ставить старт спроби дельти рядка ТЧ на вигляд ТЧ власника. `due` — мить
 * читання (перше — одразу, `attempt` 0), далі відступ і бюджет «мінімальної
 * версії»; без строку — бюджет вичерпано, запитувач здається. Вимогу знімає
 * доказ або сама спроба ({@link liftWithAttempt}).
 */
export interface SectionRequirement extends RequirementBase {
  readonly kind: "section-unconfirmed"
  readonly attempt: number
}

export type Requirement =
  | CompositionRequirement
  | BehindHeaderRequirement
  | OwnerHeaderRequirement
  | RightsRequirement
  | SectionRequirement

/** Запис цілі. Поля `readonly`: змінює їх лише перехід цього файлу. */
export interface TargetState {
  // вимоги
  /** Не більше однієї вимоги кожного виду. */
  readonly requirements: readonly Requirement[]

  // доказ
  /** Старт останнього застосованого читання, що підтверджує ціль. */
  readonly okReadEpoch: number | undefined
  /** Ревізія шапки на старті останнього застосованого завантаження картки чи ТЧ. */
  readonly readRevision: number | undefined
  /** Епоха старту того завантаження. */
  readonly readStart: number | undefined
  /** Епоха старту останнього застосованого читання ТЧ. */
  readonly sectionRead: number | undefined
  /** Епоха старту останнього застосованого завантаження ТЧ з частиною шапки. */
  readonly ownerHeaderRead: number | undefined

  // польоти
  /** Покоління завантажень: пише лише поточне. */
  readonly gen: number
  /** Покоління польоту в польоті (завантаження, службове читання, хвіст ключів). */
  readonly flight: number | undefined
  /** Епоха старту польоту в польоті. */
  readonly flightEpoch: number | undefined
  /** Причина польоту в польоті: лише діагностика. */
  readonly flightCause: ReadCause | undefined
  /** Ревізія шапки на старті завантаження в польоті. */
  readonly flightRevision: number | undefined
  /**
   * Спроба польоту в польоті ще не осіла, тож її відповідь ще може писати
   * рядки; після осідання останньої спроби місце польоту стоїть до кінця
   * ланцюга, але нічого не несе (#465).
   */
  readonly answerPending: boolean
  /** Наступне завантаження в черзі й причина першого запиту злитої черги. */
  readonly trailing: ReadCause | undefined
  /** Перевірка, що чекає кінця польоту, під рядком першої, що її відклала. */
  readonly recheck: ReadWhy | undefined
  /** Епохи старту системних перечитувань у польоті. */
  readonly rereadEpochs: readonly number[]
  /** Хвіст явного перечитування, що чекає цілі в польоті. */
  readonly rereadTail: Promise<void> | undefined
  /** Ті, хто чекає осідання системного перечитування. */
  readonly rereadWaiters: readonly (() => void)[]

  // строк
  /**
   * Старт останнього застосованого читання, що рухає строк; у службової цілі —
   * мить останньої відправки її частини (`FlightStart.sentAt`).
   */
  readonly refreshedAt: number | undefined
  /** Збої поспіль; успіх скидає. Відкинуте збоєм не є. */
  readonly failures: number
  readonly failedAt: number | undefined
  /** Пробудження паузи відкинутих (облік `sync()`): політ тоді ще стоїть. */
  readonly retryAt: number | undefined

  // видимість
  /** Явна видимість (`setVisible`); без неї ціль видима, поки є підписники. */
  readonly visible: boolean | undefined
  readonly subscribers: number

  // ревізія
  /** Лічильник змін входів похідних свіжості; кеш знімка тримає свою. */
  readonly revision: number
}

/*
 * Незмінність запису (рішення архітекторки 28.11): кожне значення, яке
 * віддає цей файл, заморожене разом із масивами й вимогами в ньому. Зміна
 * поля на місці (приведення, перетин типів, `Object.assign` під будь-яким
 * ім'ям) кидає `TypeError` у суворому режимі модулів, тож змінити запис можна
 * лише переходом. Копій заморожування не додає: переходи й так повертають
 * нове значення.
 */
function frozen(state: TargetState): TargetState {
  if (Object.isFrozen(state)) return state
  for (const r of state.requirements) Object.freeze(r)
  Object.freeze(state.requirements)
  Object.freeze(state.rereadEpochs)
  Object.freeze(state.rereadWaiters)
  return Object.freeze(state)
}

/** Доказ, який ціль приносить без читання (гідратація знімка). */
export interface InitialProof {
  readonly sectionRead?: number
  readonly readStart?: number
}

/**
 * Початковий запис: ціль без вимог і польотів. Доказ — лише той, що приніс
 * знімок гідратації (`adopt`): епоха гідратації як епоха читання ТЧ.
 */
export function createTargetState(proof: InitialProof = {}): TargetState {
  return frozen({
    requirements: [],
    okReadEpoch: undefined,
    readRevision: undefined,
    readStart: proof.readStart,
    sectionRead: proof.sectionRead,
    ownerHeaderRead: undefined,
    gen: 0,
    flight: undefined,
    flightEpoch: undefined,
    flightCause: undefined,
    flightRevision: undefined,
    answerPending: false,
    trailing: undefined,
    recheck: undefined,
    rereadEpochs: [],
    rereadTail: undefined,
    rereadWaiters: [],
    refreshedAt: undefined,
    failures: 0,
    failedAt: undefined,
    retryAt: undefined,
    visible: undefined,
    subscribers: 0,
    revision: 0,
  })
}

/** Вимога виду, якщо стоїть. */
export function requirementOf<K extends StoredRequirementKind>(
  state: TargetState,
  kind: K
): Extract<Requirement, { kind: K }> | undefined {
  return state.requirements.find(
    (r): r is Extract<Requirement, { kind: K }> => r.kind === kind
  )
}

/** Ефективна видимість: явна, інакше «є підписники» (одна функція запису). */
export function isVisible(state: TargetState): boolean {
  return state.visible ?? state.subscribers > 0
}

/*
 * Ревізія (Р-SK3-6): її рухає зміна входу похідних — вимоги складу, доказу
 * `okReadEpoch` і ефективної видимості, коли вимога складу стоїть. Вимоги
 * рядків 20 і 22 у похідні не входять і ревізії не рухають.
 */
const derivedInputs = (state: TargetState) =>
  [
    requirementOf(state, "composition-unconfirmed")?.since,
    state.okReadEpoch,
    requirementOf(state, "composition-unconfirmed") === undefined
      ? undefined
      : isVisible(state),
  ] as const

function withRevision(prev: TargetState, next: TargetState): TargetState {
  const a = derivedInputs(prev)
  const b = derivedInputs(next)
  return frozen(
    a[0] === b[0] && a[1] === b[1] && a[2] === b[2]
      ? next
      : { ...next, revision: prev.revision + 1 }
  )
}

// ---------------------------------------------------------------------------
// Перехід 1: «політ стартував»
// ---------------------------------------------------------------------------

export interface FlightStart {
  readonly kind: FlightKind
  /**
   * Епоха сесії в мить допуску. Без неї завантаження лише займає місце
   * польоту: епоху старту дає його перша спроба (`retry`), а `flightEpoch`
   * до неї не змінюється, як на `main`.
   */
  readonly epoch?: number
  readonly cause: ReadCause
  /** Ревізія шапки на старті (завантаження картки чи ТЧ). */
  readonly headerRevision?: number
  /**
   * Спроба польоту, що стоїть (перша спроба завантаження, повтори M7 і M8):
   * нова епоха старту й ревізія шапки, пауза знята, відповідь очікується;
   * покоління, причина й черга лишаються.
   */
  readonly retry?: true
  /**
   * Лише службова частина: мить справжньої відправки спроби (монотонний
   * годинник). Строк службової цілі рахується від неї за будь-якого наслідку
   * (§5.7 «від миті відправки»; збій до SK-4 теж чекає строку — рядок 6
   * §5.14), тож його пише спроба, а не осідання.
   */
  readonly sentAt?: number
  /**
   * Новий запит заступає завантаження в польоті (`purge` ключа, звуження
   * прав): покоління зростає, тож поточне завантаження більше не пише, а
   * запит стає в чергу; місце польоту стоїть до кінця його ланцюга.
   */
  readonly supersede?: true
}

/**
 * Політ стартував. Завантаження, службове читання й хвіст ключів мають одне
 * місце польоту: коли воно зайняте, запит зливається в чергу (`trailing`,
 * причина першого запиту), а не стартує другий політ. Спроба польоту, що
 * стоїть, — `retry`; заступлення — `supersede`. Системні перечитування
 * летять разом; сторінка стану цілі не міняє (її позначки — власні).
 */
export function startFlight(
  state: TargetState,
  start: FlightStart
): TargetState {
  return frozen(startedFlight(state, start))
}

function startedFlight(state: TargetState, start: FlightStart): TargetState {
  if (
    start.sentAt !== undefined &&
    (start.kind !== "service" || start.retry !== true)
  )
    throw new Error(
      "only an attempt of a service flight is sent with a deadline"
    )
  // Перевірку, хвіст і чекачів перечитування веде «місце польоту змінилось».
  switch (start.kind) {
    case "page":
      return state
    case "reread":
      if (start.epoch === undefined)
        throw new Error("a system re-read starts at an epoch")
      return {
        ...state,
        // Відкладену перевірку перечитування не споживає, як на `main`: вона
        // чекає кінця завантаження в польоті (рішення архітекторки 27.11).
        rereadEpochs: [...state.rereadEpochs, start.epoch],
      }
    case "load":
    case "service":
    case "keys": {
      if (start.supersede === true)
        return {
          ...state,
          gen: state.gen + 1,
          trailing: state.trailing ?? start.cause,
        }
      if (start.retry === true && state.flight !== undefined)
        return {
          ...state,
          flightEpoch: start.epoch,
          flightRevision: start.headerRevision,
          retryAt: undefined,
          answerPending: true,
          ...(start.sentAt === undefined ? {} : { refreshedAt: start.sentAt }),
        }
      if (state.flight !== undefined)
        return {
          ...state,
          trailing: state.trailing ?? start.cause,
        }
      const gen = state.gen + 1
      return {
        ...state,
        gen,
        flight: gen,
        flightEpoch: start.epoch ?? state.flightEpoch,
        flightCause: start.cause,
        flightRevision: start.headerRevision,
        trailing: undefined,
        retryAt: undefined,
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Перехід 2: «політ осів з наслідком»
// ---------------------------------------------------------------------------

export interface SettleInput {
  readonly outcome: SettleOutcome
  readonly flight: FlightKind
  /** Доказ осідання; `undefined` там, де відповіді не було. */
  readonly evidence: Evidence | undefined
  /** Політ — читання самої цілі, а не чужий політ, що її покриває. */
  readonly own: boolean
  /** Епоха старту польоту: спроба, що не зняла вимоги шапки, пам'ятає її. */
  readonly epoch?: number
  /** Монотонний годинник на старті польоту (строк, пауза збоїв). */
  readonly startedAt: number
  /** Збій став у застосуванні відповіді, а не в читанні: паузи збоїв не рахує. */
  readonly applyFailed?: boolean
  /** Ревізія шапки на старті: є в завантаження картки чи ТЧ. */
  readonly headerRevision?: number
  /**
   * Звіт запису ТЧ (крок 5, завантаження й системне перечитування): епоха
   * читання, яку прийняв запис рядків; бар'єр знімка прав його не дає. Запис
   * уже відбувся, тож значення пишеться за будь-якого наслідку, як на `main`.
   */
  readonly sectionRead?: number
  /** Завантаження ТЧ несло частину шапки власника. */
  readonly carriedHeader?: boolean
  /** Чужий політ покриває ключ шапки цієї цілі. */
  readonly coversHeader?: boolean
  /** Після цього читання ціль повна за предикатом `cardStale`/`sectionStale`. */
  readonly complete?: boolean
  /**
   * Монотонний годинник у мить осідання: від нього строк повтору вимоги
   * запису (Р-338-15).
   */
  readonly settledAt?: number
  /** Звіт запису читання ТЧ: доказ вимоги «ТЧ підтверджено перед записом». */
  readonly section?: SectionProof
}

/**
 * Що записало саме це читання ТЧ (крок 5): доказ вимоги «ТЧ підтверджено перед
 * записом». Три умови окремо, бо кожна сама по собі не доводить, що дельта
 * накладеться на весь масив рядків тієї версії, яку побачить сервер.
 */
export interface SectionProof {
  /** Рядки цього читання записано в сховище (не відкинуто й не бар'єр знімка). */
  readonly full: boolean
  /** `ownerVersion` відповіді ТЧ. */
  readonly ownerVersion: number
  /**
   * Підтверджена версія шапки власника (П4-B §6.2, правило 3): шапка в
   * сховищі після запису тієї самої пачки, тієї самої епохи версій, без
   * позначки старого чи схованого значення; `undefined` — такої немає.
   */
  readonly headerVersion: number | undefined
}

/** Старт, який доказ підтверджує; `undefined` — доказ старту не дає. */
function startOf(evidence: Evidence | undefined): number | undefined {
  return evidence?.kind === "session-start" ? evidence.epoch : undefined
}

/**
 * Чи доказ і вид польоту знімають вимогу (колонки «Чим виконується» та «Яким
 * польотом» §5.2). Старт «не раніше» постановки: `start >= since`; на
 * `since − 1` вимога стоїть.
 */
function lifts(requirement: Requirement, input: SettleInput): boolean {
  if (input.outcome !== "applied") return false
  // Знімок прав підтверджує частина `rights`, допущена не раніше `since`
  // (§5.2): доказ `service-sent` несе епоху допуску її польоту
  // (`Flight.epoch`); епоху відправки (`flightEpoch`) він не несе.
  const start =
    requirement.kind === "rights-unconfirmed"
      ? input.evidence?.kind === "service-sent"
        ? input.evidence.epoch
        : undefined
      : startOf(input.evidence)
  if (start === undefined || start < requirement.since) return false
  switch (requirement.kind) {
    case "composition-unconfirmed":
      // Усе вигляд підтверджують лише його завантаження й системне
      // перечитування; сторінка підтверджує лише себе.
      return (
        input.own &&
        (input.flight === "load" || input.flight === "reread") &&
        FLIGHT_KIND_RULES[input.flight].confirms !== "own-page"
      )
    case "target-behind-header": {
      // Зміну шапки й `hide` читає завантаження цілі, бар'єр — лише системне
      // перечитування (§5.2, Р-SK3-11).
      const own =
        input.own && input.flight === (requirement.barrier ? "reread" : "load")
      // Читання іншого польоту, що покриває ключ шапки, знімає вимогу лише
      // коли після нього ціль повна (так `main` не шле зайвого читання).
      const other =
        !input.own && input.coversHeader === true && input.complete === true
      return own || other
    }
    case "owner-header":
      // Читання ТЧ одне: і завантаження, і перечитування несуть шапку в пачці
      // (спека §5.2 «шапка власника», §5.14 рядок 22).
      return (
        input.own &&
        (input.flight === "load" || input.flight === "reread") &&
        input.carriedHeader === true
      )
    case "rights-unconfirmed":
      return input.own && input.flight === "service"
    case "section-unconfirmed":
      // Перенесення немає: доводить лише те, що записало саме це читання.
      return (
        input.own &&
        (input.flight === "load" || input.flight === "reread") &&
        input.section?.full === true &&
        input.section.ownerVersion === input.section.headerVersion
      )
  }
}

/**
 * Власна спроба завантаження, що не зняла вимоги шапки (збій чи відкинуте за
 * епохою): запис пам'ятає ревізію шапки й епоху її старту, як це робив `main`,
 * але вимога лишається.
 */
function withTried(requirement: Requirement, input: SettleInput): Requirement {
  if (
    requirement.kind === "owner-header" &&
    input.own &&
    (input.flight === "load" || input.flight === "reread") &&
    (input.outcome === "failed" || input.outcome === "discarded-by-epoch") &&
    input.epoch !== undefined
  )
    return { ...requirement, tried: input.epoch }
  if (
    requirement.kind !== "target-behind-header" ||
    !input.own ||
    input.flight !== "load" ||
    requirement.barrier ||
    (input.outcome !== "failed" && input.outcome !== "discarded-by-epoch") ||
    input.headerRevision === undefined ||
    input.epoch === undefined
  )
    return requirement
  return {
    ...requirement,
    tried: { revision: input.headerRevision, start: input.epoch },
  }
}

/**
 * Чи осідання — спроба читання вимоги запису, що її не зняла: знімка —
 * збій власної службової частини; ТЧ — власне читання ТЧ, що впало, відкинуте
 * за епохою чи застосоване без доказу (`evicted`, `after-purge` і `closed`
 * читання не дали).
 */
function triedBy(requirement: Requirement, input: SettleInput): boolean {
  if (!input.own) return false
  switch (requirement.kind) {
    case "rights-unconfirmed":
      return input.flight === "service" && input.outcome === "failed"
    case "section-unconfirmed":
      return (
        (input.flight === "load" || input.flight === "reread") &&
        (input.outcome === "failed" ||
          input.outcome === "discarded-by-epoch" ||
          input.outcome === "applied")
      )
    default:
      return false
  }
}

/**
 * Власна спроба читання вимоги запису, що її не зняла (Р-338-15): повтор з
 * відступом і бюджетом вимоги «мінімальна версія» — `attempt` зростає, `due`
 * відступає від миті осідання; за бюджетом строку немає (знімок — до
 * наступної службової точки, ТЧ — запитувач здається). Спроба, що стартувала
 * раніше `since`, — не спроба цієї вимоги: її осідання бюджету не рахує.
 */
function withRetry(requirement: Requirement, input: SettleInput): Requirement {
  if (
    (requirement.kind !== "rights-unconfirmed" &&
      requirement.kind !== "section-unconfirmed") ||
    !triedBy(requirement, input) ||
    input.epoch === undefined ||
    input.epoch < requirement.since
  )
    return requirement
  if (!retryLeft(requirement.attempt)) return { ...requirement, due: undefined }
  if (input.settledAt === undefined)
    throw new Error("a retry of a write requirement is planned at its settle")
  return {
    ...requirement,
    attempt: requirement.attempt + 1,
    due: input.settledAt + retryPause(requirement.attempt + 1),
  }
}

/**
 * Політ осів. Вимоги знімає лише застосоване читання з доказом потрібного
 * виду польоту й старту (`lifts`); збій, відкинуте за епохою, `evicted`,
 * `after-purge` і `closed` вимог не знімають і доказу не пишуть. Місця
 * польоту осідання не звільняє: на `main` його звільняє кінець ланцюга спроб
 * після повторів M7 і M8, а епоху перечитування — прихід усіх відповідей
 * проходу, до осідання (перехід «місце польоту змінилось»).
 */
export function settleFlight(
  state: TargetState,
  input: SettleInput
): TargetState {
  const rules = FLIGHT_KIND_RULES[input.flight]
  const applied = input.outcome === "applied"
  const start = startOf(input.evidence)

  let next: TargetState = {
    ...state,
    requirements: state.requirements
      .filter((r) => !lifts(r, input))
      .map((r) => withRetry(withTried(r, input), input)),
  }

  // Чужий політ лише може зняти вимогу шапки (`lifts`): доказу й строку цілі
  // він не чіпає.
  if (!input.own) return withRevision(state, next)

  if (input.sectionRead !== undefined)
    next = { ...next, sectionRead: input.sectionRead }

  if (applied && start !== undefined) {
    // Доказ складу — старт останнього застосованого читання, як на `main`:
    // пізніше осіле раніше стартоване перечитування зсуває його назад.
    if (
      rules.confirms === "view-with-composition" ||
      rules.confirms === "view-stable" ||
      rules.confirms === "service"
    )
      next = { ...next, okReadEpoch: start }
    // Доказ шапки в мить застосування (рядок 20, задача 9): лише вперед,
    // пізніше застосоване раніше стартоване його не зсуває.
    if (
      input.flight === "load" &&
      input.headerRevision !== undefined &&
      (next.readStart === undefined || start >= next.readStart)
    )
      next = {
        ...next,
        readStart: start,
        readRevision: input.headerRevision,
      }
    if (
      (input.flight === "load" || input.flight === "reread") &&
      input.carriedHeader === true
    )
      next = {
        ...next,
        ownerHeaderRead: Math.max(next.ownerHeaderRead ?? -1, start),
      }
  }

  // Строк: успіх рухає його; збій читання рахує паузу збоїв за правилом виду
  // з часом старту (`main`: `failedAt = startedAt`). Збій застосування
  // відповіді паузи не рахує.
  if (applied && rules.successMovesDeadline)
    next = {
      ...next,
      refreshedAt: input.startedAt,
      failures: 0,
      failedAt: undefined,
    }
  if (
    input.outcome === "failed" &&
    input.applyFailed !== true &&
    rules.failureCounts === "always"
  )
    next = { ...next, failures: next.failures + 1, failedAt: input.startedAt }

  return withRevision(state, next)
}

// ---------------------------------------------------------------------------
// Перехід 7: «місце польоту змінилось»
// ---------------------------------------------------------------------------

/**
 * Вхід переходу «місце польоту змінилось» (рішення архітекторки 27.11): закрите
 * об'єднання видів, кожен — у мить, коли його робить `main`, окремо від старту
 * й осідання спроби. Ланцюг спроб завантаження тримає місце через повтори M7 і
 * M8 і звільняє його в кінці; прохід перечитування знімає свою епоху, щойно
 * прийшли всі відповіді, ще до осідання.
 */
export type SlotChange =
  /**
   * Ланцюг спроб скінчився: місце польоту вільне, пауза знята, відкладена
   * перевірка забрана; наступне завантаження з черги забирає лише жива ціль.
   */
  | { readonly kind: "freed"; readonly alive: boolean }
  /** Прийшли всі відповіді проходу перечитування, що стартував у `epoch`. */
  | { readonly kind: "reread-ended"; readonly epoch: number }
  /** Остання спроба осіла: місце польоту стоїть, але відповіді вже не несе. */
  | { readonly kind: "answered" }
  /** Відкинуте завантаження чекає повтору M8 до `retryAt` (облік `sync()`). */
  | { readonly kind: "paused"; readonly retryAt: number }
  /**
   * Пауза скінчилась: далі повтор, якщо його допустить шлюз. `dropsTrailing` —
   * лише дефект самотесту `pause-drops-trailing` (`defects.ts`): кінець паузи
   * губить наступника, поставленого в ній.
   */
  | { readonly kind: "pause-ended"; readonly dropsTrailing?: true }
  /** Перевірка шапки знайшла політ: вона чекає його кінця (перша лишається). */
  | { readonly kind: "recheck"; readonly why: ReadWhy }
  /**
   * Хвіст явного перечитування чекає цілі в польоті (перший лишається);
   * `undefined` — хвіст дочекався.
   */
  | { readonly kind: "tail"; readonly tail: Promise<void> | undefined }
  /**
   * Хтось чекає осідання системного перечитування; `undefined` — ті, хто
   * чекав, розбуджені.
   */
  | { readonly kind: "waiter"; readonly waiter: (() => void) | undefined }

/**
 * Місце польоту змінилось. Змінює лише поля місця й черги польоту: вимог не
 * знімає, доказу не пише, ревізії не рухає.
 */
export function slotChanged(
  state: TargetState,
  change: SlotChange
): TargetState {
  return frozen(changedSlot(state, change))
}

function changedSlot(state: TargetState, change: SlotChange): TargetState {
  switch (change.kind) {
    case "freed":
      // Епоха старту лишається, як на `main`: її читають лише поруч із
      // зайнятим місцем, а наступне завантаження до першої спроби — ні.
      return {
        ...state,
        flight: undefined,
        flightCause: undefined,
        flightRevision: undefined,
        retryAt: undefined,
        recheck: undefined,
        ...(change.alive ? { trailing: undefined } : {}),
      }
    case "reread-ended": {
      const at = state.rereadEpochs.indexOf(change.epoch)
      return at === -1
        ? state
        : {
            ...state,
            rereadEpochs: state.rereadEpochs.filter((_, i) => i !== at),
          }
    }
    case "answered":
      return { ...state, answerPending: false }
    case "paused":
      return { ...state, retryAt: change.retryAt }
    case "pause-ended":
      return {
        ...state,
        retryAt: undefined,
        ...(change.dropsTrailing === true ? { trailing: undefined } : {}),
      }
    case "recheck":
      return state.recheck === undefined
        ? { ...state, recheck: change.why }
        : state
    case "tail":
      if (change.tail === undefined) return { ...state, rereadTail: undefined }
      return state.rereadTail === undefined
        ? { ...state, rereadTail: change.tail }
        : state
    case "waiter":
      return {
        ...state,
        rereadWaiters:
          change.waiter === undefined
            ? []
            : [...state.rereadWaiters, change.waiter],
      }
  }
}

// ---------------------------------------------------------------------------
// Лише самотест (дефекти `defects.ts`)
// ---------------------------------------------------------------------------

/**
 * Лише для дефекту самотесту `page-drops-requirement` (`defects.ts`): знімає
 * вимогу без доказу, як навмисно хибне осідання сторінки. Робочий шлях вимог
 * без доказу не знімає (`settleFlight`).
 */
export function dropRequirementForDefect(
  state: TargetState,
  kind: StoredRequirementKind
): TargetState {
  return withRevision(state, {
    ...state,
    requirements: state.requirements.filter((r) => r.kind !== kind),
  })
}

// ---------------------------------------------------------------------------
// Перехід 3: «поставлено вимогу»
// ---------------------------------------------------------------------------

/**
 * Вимога поставлена. Нова не знижує вже стоячої того ж виду: `since` — більше
 * з двох. Вимога «шапка власника» з іншим ідентифікатором позначки — нова
 * вимога; з тим самим — повторна позначка, що зсуває лише епоху. Злита
 * вимога бар'єра й шапки лишається вимогою бар'єра: суворіший доказ
 * (системне перечитування) перемагає.
 */
export function addRequirement(
  state: TargetState,
  requirement: Requirement
): TargetState {
  const stands = requirementOf(state, requirement.kind)
  let merged: Requirement = requirement
  if (stands !== undefined) {
    const since = Math.max(stands.since, requirement.since)
    if (stands.kind === "target-behind-header") {
      const placed = requirement as BehindHeaderRequirement
      merged = {
        ...stands,
        since,
        barrier: stands.barrier || placed.barrier,
        tried: stands.tried,
      }
    } else if (
      stands.kind === "owner-header" &&
      requirement.kind === "owner-header" &&
      stands.mark === requirement.mark
    ) {
      merged = { ...stands, since }
    } else if (stands.kind === "composition-unconfirmed") {
      merged = { ...stands, since }
    } else if (stands.kind === "rights-unconfirmed") {
      // Нова постановка — повний бюджет нової, а строк — раніший із двох:
      // під потоком сигналів прав строк нової вимоги відсував би читання
      // знімка (Р-B62-7). Осідання кореня має `due = now`, тож бере його.
      const dues = [stands.due, requirement.due].filter(
        (due): due is number => due !== undefined
      )
      // Позначка поновлення токенів не губиться злиттям: її знімає лише старт
      // польоту, що її виконує.
      const refresh =
        stands.refreshTokens === true ||
        (requirement as RightsRequirement).refreshTokens === true
      merged = {
        ...requirement,
        since,
        due: dues.length === 0 ? undefined : Math.min(...dues),
        ...(refresh ? { refreshTokens: true as const } : {}),
      }
    } else if (stands.kind === "section-unconfirmed") {
      // Нова постановка — нова спроба запису: її строк і бюджет.
      merged = { ...requirement, since }
    }
  }
  return withRevision(state, {
    ...state,
    requirements: [
      ...state.requirements.filter((r) => r.kind !== requirement.kind),
      merged,
    ],
  })
}

/**
 * Вимога «ТЧ підтверджено перед записом» знімається разом зі спробою, що її
 * поставила (§5.2): спроба осіла, скасована, стерта, сесію закрито, бюджет
 * вичерпано. Це не зняття доказом: запитувач більше не чекає підтвердження.
 * Без вимоги — той самий запис.
 */
export function liftWithAttempt(state: TargetState): TargetState {
  if (requirementOf(state, "section-unconfirmed") === undefined) return state
  return withRevision(state, {
    ...state,
    requirements: state.requirements.filter(
      (r) => r.kind !== "section-unconfirmed"
    ),
  })
}

/**
 * Старт польоту `rights` узяв позначку поновлення токенів вимоги знімка
 * (Р-B62-8): вимога лишається, позначки немає. Без позначки — той самий запис.
 */
export function takeRefresh(state: TargetState): TargetState {
  const stands = requirementOf(state, "rights-unconfirmed")
  if (stands?.refreshTokens !== true) return state
  const taken: RightsRequirement = {
    kind: stands.kind,
    since: stands.since,
    due: stands.due,
    attempt: stands.attempt,
  }
  return withRevision(state, {
    ...state,
    requirements: state.requirements.map((r) => (r === stands ? taken : r)),
  })
}

// ---------------------------------------------------------------------------
// Перехід 4: «видимість змінилась»
// ---------------------------------------------------------------------------

export interface VisibilityChange {
  /** Явна видимість; ключ відсутній — не міняти, `undefined` — зняти явну. */
  readonly visible?: boolean | undefined
  /** Число підписників. */
  readonly subscribers?: number
}

/**
 * Видимість змінилась. Ревізію рухає, лише коли ефективна видимість змінилась
 * за стоячої вимоги складу: похідні від неї без вимоги не залежать.
 */
export function changeVisibility(
  state: TargetState,
  change: VisibilityChange
): TargetState {
  return withRevision(state, {
    ...state,
    ...("visible" in change ? { visible: change.visible } : {}),
    ...(change.subscribers === undefined
      ? {}
      : { subscribers: change.subscribers }),
  })
}

// ---------------------------------------------------------------------------
// Перехід 5: «ціль відпущено»
// ---------------------------------------------------------------------------

/**
 * Ціль відпущено: черга, пауза й ті, що чекали перечитування, відпадають,
 * підписників немає. Вимог вона не знімає: їх знімає лише осідання з доказом.
 */
export function releaseTarget(state: TargetState): TargetState {
  return withRevision(state, {
    ...state,
    trailing: undefined,
    recheck: undefined,
    rereadTail: undefined,
    rereadWaiters: [],
    retryAt: undefined,
    subscribers: 0,
  })
}

// ---------------------------------------------------------------------------
// Перехід 6: «вхід похідних змінився»
// ---------------------------------------------------------------------------

/** Що змінилось поза записом (Р-SK3-4). */
export type DerivedInputChange =
  "tab-hidden" | "channel" | "registry-flag" | "affected"

/**
 * Вхід похідних змінився поза записом: рухає лише ревізію. Зміна `tab-hidden`
 * цілі без вимоги складу її не рухає — похідні від неї не залежать.
 */
export function derivedInputChanged(
  state: TargetState,
  change: DerivedInputChange
): TargetState {
  if (
    change === "tab-hidden" &&
    requirementOf(state, "composition-unconfirmed") === undefined
  )
    return frozen(state)
  return frozen({ ...state, revision: state.revision + 1 })
}

// ---------------------------------------------------------------------------
// Похідні (власного стану не мають)
// ---------------------------------------------------------------------------

/**
 * Склад вигляду не підтверджено: стоїть вимога складу, або канал об'єкта не
 * доведено читанням, що осіло (`channelUnproven(readEpoch)` — запит епох
 * сесії). Вимоги рядків 20 і 22 сюди не входять (Р-SK3-5).
 */
export function staleComposition(
  state: TargetState,
  channelUnproven: (okReadEpoch: number) => boolean
): boolean {
  return (
    requirementOf(state, "composition-unconfirmed") !== undefined ||
    channelUnproven(state.okReadEpoch ?? -1)
  )
}

/**
 * Похідна частина `needsRefresh`: вимога складу стоїть, а ціль чи вкладка
 * невидимі. Біт банера реєстру виглядів поєднується з нею в знімку.
 */
export function derivedNeedsRefresh(
  state: TargetState,
  tabHidden: boolean
): boolean {
  return (
    requirementOf(state, "composition-unconfirmed") !== undefined &&
    (!isVisible(state) || tabHidden)
  )
}

/**
 * Місце польоту зайняте чи летить перечитування. Пауза відкинутого
 * завантаження (`retryAt`) місця не звільняє: її відрізняє `sync()`.
 */
export function inFlight(state: TargetState): boolean {
  return state.flight !== undefined || state.rereadEpochs.length > 0
}

/**
 * Читання зі стартом не раніше `epoch` уже летить чи стоїть у черзі за
 * поточним: вимога з `since = epoch` обіцяна й іншого читання не потребує.
 */
export function promisedFrom(state: TargetState, epoch: number): boolean {
  if (state.rereadEpochs.some((at) => at >= epoch)) return true
  if (state.flight !== undefined && (state.flightEpoch ?? -1) >= epoch)
    return true
  // Хвіст й завантаження-наступник стартують після осідання поточного читання,
  // тобто з `epoch` чи пізніше.
  return state.rereadTail !== undefined || state.trailing !== undefined
}
