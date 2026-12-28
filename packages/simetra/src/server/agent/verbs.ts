import {
  isActRefused,
  OBJECT_OPERATIONS,
  REGISTER_WRITE_MODES,
  type Batch,
  type ObjectOperation,
  type Operation,
  type RegisterWriteMode,
} from "simetra/model"

/** The verb of an agent write tool. */
export type AgentVerb = "write" | "remove"

/**
 * The verb of every runtime operation by its action; a `write` with the mode
 * `replace` is the one exception ({@link operationVerb}).
 */
// Вичерпний запис за `OBJECT_OPERATIONS`: нова операція не компілюється без
// рядка, тож не лишається поза дієсловами.
export const OPERATION_VERBS: Readonly<Record<ObjectOperation, AgentVerb>> = {
  create: "write",
  update: "write",
  markDeletion: "remove",
  delete: "remove",
  // Перехід публікації не видаляє нічого й зворотний: дієслово запису.
  publish: "write",
  unpublish: "write",
  // Запобіжник запису агента судить видачу як запис прав (спека запрошень §4, крок 2): окреме
  // дієслово їй не потрібне.
  issueInvitation: "write",
  post: "write",
  unpost: "write",
  // Запобіжник запису агента судить провізію явною гілкою (Р-ПМ1-10);
  // `describe` її не показує.
  provisionPrincipal: "write",
  // Ключі принципала запобіжник запису агента судить явною гілкою (спека
  // ключів §5.3); `describe` їх не показує.
  issuePrincipalKey: "write",
  revokePrincipalKey: "write",
  // `replace` видаляє записи: його дієслово дає режим (`operationVerb`).
  write: "write",
}

/** The actions of a verb an agent may run, in the order of `OBJECT_OPERATIONS`. */
// Описи інструментів беруть перелік звідси: нова дія з'являється в них сама.
export const actionsOf = (verb: AgentVerb): ObjectOperation[] =>
  OBJECT_OPERATIONS.filter(
    (action) => OPERATION_VERBS[action] === verb && !isActRefused(action)
  )

/** `replace` видаляє записи, яких не назвав; решта режимів нічого не видаляє. */
const writeModeVerb = (mode: RegisterWriteMode): AgentVerb =>
  mode === "replace" ? "remove" : OPERATION_VERBS.write

/**
 * The verb of one operation: that of its action, but `remove` for a `write`
 * with the mode `replace`, which deletes the records it does not name.
 */
// Бере операцію, а не назву дії: дієслово запису регістра залежить від режиму
// операції, а не лише від її дії.
export const operationVerb = (op: Operation): AgentVerb =>
  op.action === "write" ? writeModeVerb(op.mode) : OPERATION_VERBS[op.action]

/**
 * The verb of a batch, by its strongest operation: `remove` when any
 * operation is of `remove`, else `write`. One batch is one transaction, so
 * the whole batch goes to one tool.
 */
export const batchVerb = (batch: Batch): AgentVerb =>
  batch.some((op) => operationVerb(op) === "remove") ? "remove" : "write"

// Провізію агентові не показують (спека принципалів §5.2): агентська сесія
// її однаково не виконає (`act`), а «Користувачі» без інших операцій
// показали б дієслово запису. Ключі — тим паче: ключ ліг би в контекст
// агента (спека ключів §5.3).
const HIDDEN: ReadonlySet<ObjectOperation> = new Set([
  "provisionPrincipal",
  "issuePrincipalKey",
  "revokePrincipalKey",
])

/**
 * Операції рантайму, які об'єкт каталогу має й агентові показують, у порядку
 * `OBJECT_OPERATIONS`.
 */
export const operationsOf = (object: {
  operations?: Partial<Record<ObjectOperation, unknown>>
}): ObjectOperation[] =>
  OBJECT_OPERATIONS.filter(
    (op) => object.operations?.[op] !== undefined && !HIDDEN.has(op)
  )

/** Дієслова, доступні об'єкту: ті, чия операція є в його `operations`. */
export const verbsOf = (object: {
  operations?: Partial<Record<ObjectOperation, unknown>>
}): AgentVerb[] => [
  ...new Set(operationsOf(object).map((op) => OPERATION_VERBS[op])),
]

/** The verbs of a register with the operation `write`: those of its modes. */
export const registerVerbs = (): AgentVerb[] =>
  (["write", "remove"] as const).filter((verb) =>
    REGISTER_WRITE_MODES.some((mode) => writeModeVerb(mode) === verb)
  )
