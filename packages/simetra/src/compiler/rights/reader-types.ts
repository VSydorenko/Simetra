import type { CompiledModel } from "../compile"
import type { SqlUnit } from "../sql/units"

/*
 * Класифікація читачів прав (`docs/architecture/rights-administration.md`
 * «Аналіз прав»): закрита таблиця класів і перевірка вмісту на ключ. Перевірка
 * читає скомпільовані одиниці тим самим розбором, що обхід читань
 * (`unitReads`), і судить форму кожного SELECT сама: вона не ділить коду з
 * будівниками правил і фільтрів, які перевіряє, тож прибраний фільтр чи правило
 * не зникає з обох сторін разом.
 */

/** Ключ перевірки читачів — закритий союз; новий ключ несе свій домен, перевірку й причини. */
export type ReaderKey = "serviceLevel"

/** Будівники промоції, що читають дані таблиці (`schema/apply/promotion`). */
export const PROMOTION_BUILDERS = [
  "preservation.before",
  "preservation.after",
  "castProbe",
  "dataGuard",
  "dataCompute",
] as const

/**
 * Запити T2, яким дозволено `applyTimeFacts` (ключ — точка входу + фаза чи
 * дія + мітка будівника, `#n` — n-й оператор з міткою в прогоні): сироти каталогу призначень рівня скоупу,
 * невідомі ключі джерела, наявний учасник обслуговування, заміри й дані
 * промоції над таблицею без суду при записі.
 */
const APPLY_TIME_FACT_READERS = [
  "rightsSources:catalog.scope:id",
  "rightsSources:sources:unknown_key",
  // Той самий будівник для другого джерела призначень фікстури.
  "rightsSources:sources:unknown_key#2",
  "maintenance:tenantFullAccess:member",
  "maintenance:member:member",
  ...[
    "membershipSource",
    "scopeAssignments",
    "scopedSource",
    "globalSource",
  ].flatMap((kind) =>
    PROMOTION_BUILDERS.map((builder) => `promotion:${builder}:<${kind}>`)
  ),
]

/**
 * Причини `exempt` на ключ — закритий перелік, кожна з розділом документа
 * механізму чи § спеки, що її обґрунтовує. Причина без нього — розвилка, а не
 * рядок переліку. `reader` — виняток усього читача; `relation` — лише
 * відношення, чию роль у запиті страж бачить сам (рядок за власним ключем,
 * учасником-змінною, ключем перевірки чи перехідна таблиця тригера), решта
 * відношень читача судиться.
 */
export const EXEMPT_REASONS = {
  serviceLevel: {
    // Вимір лише звужує всередині гранту й межі.
    dimensionNarrows: {
      level: "reader",
      spec: "rights «Обсяг: власність, контейнер, вимір», «Форма предиката»",
      kinds: ["dimensionFunction"],
    },
    // Сигнал не несе даних: клієнт перечитує під RLS. Адресатів сигнал
    // бере з членства й призначень рівня; прийнятих джерел призначень
    // сигнали не читають.
    signalFanOut: {
      level: "reader",
      spec: "realtime «Хто шле»",
      kinds: [
        "membershipCatalog",
        "membershipSource",
        "scopeAssignments",
        "globalAssignments",
      ],
    },
    // Межу тенанта визначає застосунок своєю функцією множини; службовому
    // актору її звужує обгортка `rights_service_scope` у викликача. Сама
    // функція читає таблиці застосунку, але не кличе межу чи вимір.
    appBoundary: {
      level: "reader",
      spec: "rights «Політики читання»; m9 §5.2",
      kinds: [
        "membershipCatalog",
        "membershipSource",
        "scopeAssignments",
        "globalAssignments",
        "globalSource",
        "scopedSource",
      ],
    },
    // Застосування читає рядки для діагностики плану, заміру збереження
    // промоції чи перевірки наявності учасника — прав із них не виводить.
    // Лише закритий перелік запитів T2: читач носіїв чи межі цієї причини
    // не має ніколи.
    applyTimeFacts: {
      level: "reader",
      spec: "rights-administration «Розгортання: перевірки плану», «Інструмент `rights-maintenance`»; promotion §7.2",
      kinds: [
        "membershipCatalog",
        "membershipSource",
        "scopeAssignments",
        "scopedSource",
        "globalSource",
      ],
      readers: APPLY_TIME_FACT_READERS,
    },
    // Перевірка цілі посилання: ціль існує й видима під командою.
    referenceUnderRls: {
      level: "relation",
      spec: "write-core «Посилання»",
      shapes: ["key"],
    },
    // Рядок, який читач перевіряє, журналює чи пояснює (записаний рядок
    // тригера, ключ перевірки на COMMIT, набір видачі учасника без
    // користувача, рядок пояснення, рядок ядра команди): прав користувачу з
    // нього читач не виводить.
    rowUnderCheck: {
      level: "relation",
      spec: "rights-administration «Не більше, ніж маєш сам», «Аналіз прав»; invitations §4–§5; write-core «Контекст і порядок кроків»",
      shapes: ["key", "member", "pending", "transition"],
    },
  },
} as const satisfies Record<
  ReaderKey,
  Record<
    string,
    | {
        level: "reader"
        spec: string
        kinds: readonly RelationKind[]
        /** Закритий перелік читачів причини; немає — будь-який читач. */
        readers?: readonly string[]
      }
    | { level: "relation"; spec: string; shapes: readonly RowShape[] }
  >
>

/**
 * Форма ролі рядка під перевіркою в запиті: фільтр за ключем таблиці
 * (`key`), за суб'єктом призначення (`member`) чи кастомною роллю
 * (`pending`) — рівністю зовнішньому значенню (параметр, змінна, стала) —
 * або перехідна таблиця тригера (`transition`). Причина відношення
 * звільняє лише відношення своїх форм.
 */
export type RowShape = "key" | "member" | "pending" | "transition"

type Reasons<K extends ReaderKey> = (typeof EXEMPT_REASONS)[K]

export type ExemptReason<K extends ReaderKey> = keyof Reasons<K>

type ReasonOf<K extends ReaderKey, L extends "reader" | "relation"> = {
  [R in keyof Reasons<K>]: Reasons<K>[R] extends { level: L } ? R : never
}[keyof Reasons<K>]

export type Verdict<K extends ReaderKey> =
  | {
      class: "readJudged" | "writeJudged"
      /** Відношення з винятком своєї ролі (`level: "relation"`). */
      relations?: readonly ReasonOf<K, "relation">[]
    }
  | { class: "exempt"; reason: ReasonOf<K, "reader"> }

export interface ReaderRow {
  /**
   * Стабільний ключ читача: одиниці T1 — `readerKey`, а не фізичне ім'я
   * фікстури; запиту T2 — точка входу + фаза чи дія + мітка будівника.
   */
  reader: string
  /**
   * Ярус читача: немає — одиниця компілятора (T1); `T2` — запит
   * застосування. Кожен страж судить рядки свого ярусу: рядок іншого він
   * назвав би застарілим.
   */
  tier?: "T2"
  verdicts: { [K in ReaderKey]?: Verdict<K> }
}

/**
 * Як судиться відношення читача (`docs/architecture/rights-administration.md`
 * «Аналіз прав»): (i) предикат рівня факту в тому самому SELECT; (ii) правило
 * запису таблиці; (iii) з'єднання за ключем учасника з відношенням учасника, що
 * саме судиться (i) чи (ii); (iv) обгортка `simetra.rights_service_scope`;
 * ланцюг межі (`BOUNDARY_PLUMBING`) переносить множину межі без обгортки.
 */
export type Judgement =
  "fact" | "writeRule" | "memberJoin" | "serviceScope" | "boundaryPlumbing"

/** Відношення читача з домену ключа і як (чи) воно судиться. */
export interface ObservedRelation {
  /** Таблиця чи функція. */
  name: string
  judgedBy?: Judgement
  /**
   * Роль відношення в запиті, коли воно не судиться: рядок за власним
   * ключем чи ключем перевірки (`row`) — підстава винятку відношення.
   */
  role?: RowShape
  /** Вид відношення в домені ключа — для форми винятку читача. */
  kind?: RelationKind
}

/**
 * Вид відношення домену: таблиця за роллю в правах, функція межі чи
 * виміру, виклик поза `FROM`.
 */
export type RelationKind =
  | "membershipCatalog"
  | "globalAssignments"
  | "scopeAssignments"
  | "membershipSource"
  | "globalSource"
  | "scopedSource"
  | "boundarySnapshot"
  | "setFunction"
  | "platformBoundary"
  | "dimensionFunction"
  | "callOutsideFrom"

/** Що перевірка ключа побачила в одиниці з його домену. */
export interface KeyObservation {
  relations: ObservedRelation[]
}

/** Одиниця-читач однієї моделі. */
export interface ReaderObservation {
  reader: string
  identity: string
  complete: boolean
  keys: { [K in ReaderKey]?: KeyObservation }
}

/** Перевірка вмісту ключа: домен і суд кожного відношення одиниці. */
export interface KeyCheck {
  /** Вхід ключа однієї моделі; `undefined` — модель поза доменом ключа. */
  prepare(model: CompiledModel, ctx: ModelReads): KeyContext | undefined
}

export interface KeyContext {
  /** Спостереження одиниці; `undefined` — одиниця поза доменом ключа. */
  observe(
    unit: SqlUnit,
    reads: UnitParse,
    reader: string
  ): KeyObservation | undefined
}

/** Розбір одиниці, спільний для всіх ключів. */
export interface UnitParse {
  relations: { schema?: string; name: string }[]
  calls: { schema?: string; name: string }[]
  statements: unknown[]
  complete: boolean
}

/** Розбір одиниць моделі з кешем. */
export interface ModelReads {
  units: readonly SqlUnit[]
  read(unit: SqlUnit): UnitParse
  /** Імена, що в тілі одиниці означають зовнішнє значення. */
  names(unit: SqlUnit): BodyNames
}

/**
 * Зовнішні імена тіла функції. `variables` — некваліфіковані імена, що
 * означають змінну: параметри й змінні plpgsql (у `LANGUAGE sql` колонка
 * затіняє параметр, тож там їх немає — лише `$n` чи `функція.параметр`; у
 * plpgsql з `#variable_conflict use_column` — теж немає). `params` —
 * параметри для форми `functionName.param`.
 */
export interface BodyNames {
  variables: ReadonlySet<string>
  functionName?: string
  params: ReadonlySet<string>
}
