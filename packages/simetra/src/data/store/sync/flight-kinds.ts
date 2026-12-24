import type { ReadReason } from "./vocabulary"

/*
 * Види польоту й правила осідання за видом — дані
 * (`docs/architecture/client-data.md` «Осідання»). Відмінності `main` між точками — клітинки й перевизначення
 * за кодом рядка Додатка Б, а не гілки проходу.
 */

/**
 * Види польоту, у порядку переліку `docs/architecture/client-data.md`
 * «Осідання»; ця таблиця правил — єдине місце правил виду. */
export const FLIGHT_KINDS = [
  "load",
  "page",
  "reread",
  "keys",
  "service",
] as const
export type FlightKind = (typeof FLIGHT_KINDS)[number]

/** Що польот підтверджує. */
export type Confirms =
  /** Вигляд; завантаження може змінити склад. */
  | "view-with-composition"
  /** Лише власну сторінку (`retry` за П15 — лише власне відхилення). */
  | "own-page"
  /** Вигляд без зміни складу й порядку (правило стабільності). */
  | "view-stable"
  /** Рядки за їхніми правилами зняття позначок. */
  | "rows"
  /** Службову ціль. */
  | "service"

/**
 * Чи збій входить у лік збоїв поспіль стану цілі. Паузу з ліку бере лише
 * вигляд; у службової цілі лік каже, що повтор прав іде окремим запитом
 * (`client-data.md` «Кеш прав клієнта», «Свіжість»).
 */
export type FailureCounts =
  | "never" // сторінка
  | "always" // завантаження, системне перечитування, службове
  | "by-reason" // ключі: вирішує причина, див. `KEYS_FAILURE`

/**
 * Що робить збій ключів за причиною (ядро даних «Осідання»). */
export type KeysFailure =
  | "composition-unconfirmed" // `signal`, `requirement`: вимога «склад не підтверджено»
  | "reply-to-requester" // `write-confirm`: наслідок запитувачу й `markUnconfirmed`

/** Що робить відкинута за епохою відповідь. */
export type DiscardedAnswer =
  | "pause-then-retry" // пауза відкинутих, далі `retry` (завантаження, сторінка)
  | "pause-then-deadline" // системне перечитування: пауза в стані цілі, далі строк
  | "reply-discarded" // `write-confirm`: наслідок «відкинуто»
  | "composition-unconfirmed" // `signal`, `requirement`: та сама вимога, що й на збої
  | "none" // службове: клітинки в таблиці немає

export interface FlightKindRules {
  /**
   * Причини, з якими польоти виду бувають (ядро даних «Осідання»). */
  readonly reasons: readonly ReadReason[]
  readonly confirms: Confirms
  /** Успіх рухає строк і доказ вигляду. */
  readonly successMovesDeadline: boolean
  readonly failureCounts: FailureCounts
  /** Успіх знімає банери; `null` — клітинки немає (службове). */
  readonly liftsBanners: boolean | null
  /** Польоти виду ставлять банер нових рядків і зміни списку. */
  readonly setsBanners: boolean
  readonly discarded: DiscardedAnswer
}

export const FLIGHT_KIND_RULES: Readonly<Record<FlightKind, FlightKindRules>> =
  {
    load: {
      reasons: ["mount", "user", "retry", "requirement"],
      confirms: "view-with-composition",
      successMovesDeadline: true,
      failureCounts: "always",
      liftsBanners: true,
      setsBanners: false,
      discarded: "pause-then-retry",
    },
    page: {
      reasons: ["user", "retry"],
      confirms: "own-page",
      successMovesDeadline: false,
      failureCounts: "never",
      liftsBanners: false,
      setsBanners: false,
      discarded: "pause-then-retry",
    },
    reread: {
      reasons: ["requirement", "interval", "retry", "user", "signal"],
      confirms: "view-stable",
      successMovesDeadline: true,
      failureCounts: "always",
      liftsBanners: false,
      setsBanners: true,
      discarded: "pause-then-deadline",
    },
    keys: {
      reasons: ["signal", "requirement", "write-confirm"],
      confirms: "rows",
      successMovesDeadline: false,
      failureCounts: "by-reason",
      liftsBanners: false,
      setsBanners: false,
      discarded: "composition-unconfirmed", // `write-confirm` — див. `KEYS_DISCARDED`
    },
    service: {
      reasons: ["requirement", "interval"],
      confirms: "service",
      successMovesDeadline: true,
      failureCounts: "always",
      liftsBanners: null,
      setsBanners: false,
      discarded: "none",
    },
  }

/** Причини, з якими читають ключі. */
export const KEYS_REASONS = ["signal", "requirement", "write-confirm"] as const
type KeysReason = (typeof KEYS_REASONS)[number]

/**
 * Збій ключів за причиною (рядок «читання ключів», колонка «Збій»). Сам ключ
 * по збою нічого не пам'ятає, тож борг лишається вимогою вигляду.
 */
export const KEYS_FAILURE: Readonly<Record<KeysReason, KeysFailure>> = {
  signal: "composition-unconfirmed",
  requirement: "composition-unconfirmed",
  "write-confirm": "reply-to-requester",
}

/** Відкинута відповідь ключів не застосувалась так само, як після збою. */
export const KEYS_DISCARDED: Readonly<Record<KeysReason, DiscardedAnswer>> = {
  signal: "composition-unconfirmed",
  requirement: "composition-unconfirmed",
  "write-confirm": "reply-discarded",
}
