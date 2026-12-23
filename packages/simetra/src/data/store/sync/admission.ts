import type {
  AdmissionCondition,
  ReadCause,
  ReadReason,
  RequirementKind,
  SiteCode,
  TargetKind,
} from "./vocabulary"

/*
 * Таблиця допуску як дані (спека ядра синхронізації §5.3).
 * Дві частини: базові клітинки — цільова таблиця §5.3 (усі причини, вісім
 * умов, підтаблиця «Прихована й невидима» §5.2 за видом вимоги) і
 * перевизначення за кодом рядка Додатка Б, які відтворюють `main`. Кожне
 * перевизначення називає, на чому стоїть: рядок §5.14, що його прибере (SK-4),
 * «Не змінюється» §5.14 чи пізню відмову шлюзу (Додаток Б, «Спільне»). SK-4
 * прибирає перевизначення й значення «судить шлях», не змінюючи форми.
 */

/** Умови, які судить шлюз; решту до SK-4 судить шлях. */
export const JUDGED_CONDITIONS = [
  "closed",
  "stale-object",
  "discard-bound",
  "tab-hidden",
] as const satisfies readonly AdmissionCondition[]
export type JudgedCondition = (typeof JUDGED_CONDITIONS)[number]

/** Відповідь клітинки: допуск, «відкладено» чи «відмовлено». */
export type Answer = "admit" | "defer" | "refuse"

/**
 * Базова клітинка: відповідь; `path` — умову до SK-4 судить шлях;
 * `hidden-by-kind` — за колонкою «Прихована й невидима» §5.2 виду вимоги.
 */
export type BaseCell = Answer | "path" | "hidden-by-kind"

/** На чому стоїть перевизначення: без підстави його не запишеш. */
export type Basis =
  /** Рядок §5.14, що прибирає різницю (SK-4). */
  | { readonly row: number }
  /** «Не змінюється» §5.14: ціль і `main` збігаються, таблиця називає явно. */
  | { readonly unchanged: string }
  /**
   * Пізня відмова шлюзу (Додаток Б, «Спільне»): шлях на `main` об'єкта не перевіряє, частину без
   * запиту відмовляє `dispatch` (той самий `command.stale-client`).
   */
  | { readonly late: "stale-object" }

export interface Override {
  readonly answer: Answer
  readonly basis: Basis
}

const PATH = {
  "target-invisible": "path",
  paused: "path",
  promised: "path",
  hydrating: "path",
} as const

/**
 * Цільова таблиця §5.3. `discard-bound` «для службових цілей не діє» й
 * «стосується лише читань рядків» — правило над таблицею ({@link baseAnswer}),
 * а не клітинка.
 */
export const BASE: Readonly<
  Record<ReadReason, Readonly<Record<AdmissionCondition, BaseCell>>>
> = {
  mount: {
    closed: "refuse",
    "stale-object": "refuse",
    "discard-bound": "refuse",
    "tab-hidden": "admit",
    ...PATH,
  },
  user: {
    closed: "refuse",
    "stale-object": "refuse",
    "discard-bound": "refuse",
    "tab-hidden": "admit",
    ...PATH,
  },
  retry: {
    closed: "refuse",
    "stale-object": "refuse",
    "discard-bound": "refuse",
    "tab-hidden": "defer",
    ...PATH,
  },
  requirement: {
    closed: "refuse",
    "stale-object": "refuse",
    "discard-bound": "refuse",
    "tab-hidden": "hidden-by-kind",
    ...PATH,
  },
  interval: {
    closed: "refuse",
    "stale-object": "refuse",
    "discard-bound": "refuse",
    "tab-hidden": "defer",
    ...PATH,
  },
  signal: {
    closed: "refuse",
    "stale-object": "refuse",
    "discard-bound": "refuse",
    // Відкладено: вимога «склад не підтверджено» виглядам об'єкта (§5.3).
    "tab-hidden": "defer",
    ...PATH,
  },
  "write-confirm": {
    closed: "refuse",
    "stale-object": "refuse",
    "discard-bound": "refuse",
    "tab-hidden": "admit",
    ...PATH,
  },
}

/**
 * Колонка «Прихована й невидима» §5.2 для прихованої вкладки. Видимість цілі
 * (`target-invisible`) до SK-4 судить шлях, тож тут лише вкладка.
 */
export const HIDDEN_TAB: Readonly<Record<RequirementKind, Answer>> = {
  "composition-unconfirmed": "defer",
  "channel-rejoin": "defer",
  "hydration-trust": "defer",
  "target-behind-header": "defer",
  "owner-header": "defer",
  // Вимога приймача; вимога запису в межах бюджету читається як
  // `write-confirm` (K4), а не цим видом.
  "min-version": "defer",
  "value-hidden": "defer",
  "row-unfinished": "defer",
  "version-epoch-switched": "defer",
  // Допущено, поки спроба запису в польоті: запис — дія користувача (§5.2).
  "section-unconfirmed": "admit",
  // §5.2 ділить ці два види за постановником (приєднання й `resume()` —
  // відкладено, решта — допущено). Постановника вимога не несе:
  // клітинка — допуск більшості постановників, як на `main`. Різниця з §5.2
  // (приєднання й `resume()` — відкладено): рядок 23 §5.14, його прибирає SK-4.
  "rights-unconfirmed": "admit",
  "version-unconfirmed": "admit",
}

/**
 * На чому стоять клітинки {@link HIDDEN_TAB}, що відходять від колонки
 * «Прихована й невидима» §5.2: рядок §5.14, що прибирає різницю (SK-4). Дані,
 * а не коментар, щоб різниця не жила без підстави.
 */
export const HIDDEN_TAB_BASIS: Readonly<
  Partial<Record<RequirementKind, Basis>>
> = {
  "rights-unconfirmed": { row: 23 },
  "version-unconfirmed": { row: 23 },
}

// Коди, у яких колонка «Умови» Додатка Б не називає `stale-object`: їх
// відмовляє пізня відмова. R10 перевіряє схований об'єкт, а не
// ціль (тримача): несумісного тримача, як на `main`, відмовляє пізня відмова
// (рішення архітекторки 25.11).
const LATE_STALE: readonly SiteCode[] = [
  "M1",
  "M2",
  "M3",
  "M4",
  "M6",
  "M7",
  "M8",
  "P1",
  "P2",
  "P3",
  "R7",
  "R9",
  "R10",
  "R12",
  "R15",
  "R16",
  "R17",
  "R18",
  "K3",
  "K4",
  "S1",
  "S2",
  "S3",
]

// Межа відкинутих, рядок 8 §5.14: шляхи, що межі не перевіряють.
const DISCARD_ROW_8: readonly SiteCode[] = [
  "M1",
  "M2",
  "M3",
  "M5",
  "P1",
  "R7",
  "K4",
]
// Рядок 16 §5.14: читання за межею, без яких вигляд не дістав би кінцевого стану.
// Його (`EPOCH_UNAVAILABLE`) дає відкинута відповідь, а не відмова, тож ціна —
// зайвий запит. Усі чотири коди прибирає #1244.
// M6, M8, P2: відмова не осідає сама. Вигляд лишився б у `loading`, а сторінка
// тримала б напрямок зайнятим назавжди; запит — на завантаження чи сторінку в
// паузі (M8, P2) або на знімок прав чи `purge`, що заступив незавершене
// завантаження (M6).
// R6: відмова не дає вигляду помилки, тож людина не бачить, що потрібна нова
// сесія; запит — до одного на вигляд за `resume()`.
const DISCARD_ROW_16: readonly SiteCode[] = ["R6", "M6", "M8", "P2"]

// Прихована вкладка: шляхи, що на `main` читають, хоча ціль відкладає. Хвіст
// R15 бере причину виклику, що його поставив (звірка гідратації R5, ТЧ за
// бар'єром R12 — вимоги, які ціль відкладає), і вкладки не перевіряє
// (рішення архітекторки 25.11).
const HIDDEN_ROW_1: readonly SiteCode[] = [
  "M4",
  "M8",
  "P2",
  "R5",
  "R10",
  "R12",
  "R14",
  "R15",
  "K3",
]
const HIDDEN_ROW_13: readonly SiteCode[] = ["R16", "R17"]

type Overrides = Partial<
  Record<SiteCode, Partial<Record<JudgedCondition, Override>>>
>

function overridesOf(): Overrides {
  const out: Record<string, Partial<Record<JudgedCondition, Override>>> = {}
  const put = (
    codes: readonly SiteCode[],
    condition: JudgedCondition,
    basis: Basis
  ) => {
    for (const code of codes)
      (out[code] ??= {})[condition] = { answer: "admit", basis }
  }
  put(LATE_STALE, "stale-object", { late: "stale-object" })
  put(DISCARD_ROW_8, "discard-bound", { row: 8 })
  put(DISCARD_ROW_16, "discard-bound", { row: 16 })
  put(HIDDEN_ROW_1, "tab-hidden", { row: 1 })
  put(HIDDEN_ROW_13, "tab-hidden", { row: 13 })
  return out
}

/** Перевизначення за кодом рядка Додатка Б і умовою. */
export const OVERRIDES: Readonly<Overrides> = overridesOf()

/** Базова відповідь цільової таблиці; `path` — умову судить шлях. */
export function baseAnswer(
  cause: ReadCause,
  target: TargetKind,
  condition: AdmissionCondition
): Answer | "path" {
  if (condition === "discard-bound" && target === "service") return "admit"
  const cell = BASE[cause.reason][condition]
  if (cell !== "hidden-by-kind") return cell
  // Колонку §5.2 має лише рядок `requirement`: інша причина з нею — помилка даних.
  if (cause.reason !== "requirement")
    throw new Error(
      `a hidden-by-kind cell outside requirement: ${cause.reason}`
    )
  return HIDDEN_TAB[cause.requirement]
}

/** Відповідь шлюзу на одну умову: перевизначення коду, інакше база. */
export const answerOf = (
  cause: ReadCause,
  target: TargetKind,
  site: SiteCode,
  condition: JudgedCondition
): Answer | "path" =>
  OVERRIDES[site]?.[condition]?.answer ?? baseAnswer(cause, target, condition)
