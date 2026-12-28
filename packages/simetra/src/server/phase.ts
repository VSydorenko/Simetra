import {
  ACTIONS_WITHOUT_WRITTEN_VERSION,
  COMMAND_SETTING,
  DOCUMENT_DAY_SETTING,
  NUMBER_PREFIX_SETTING,
  LIMIT_REASONS,
  PHASE_STEPS,
  batchSchema,
  encodeAttributes,
  isPlainObject,
  isWithinType,
  metadataRefSchema,
  operationSchema,
  standardAttribute,
  type ActRefusedAction,
  type Change,
  type CommandContext,
  type CommandError,
  type ErrorPathKind,
  type Draft,
  type LogicalRow,
  type MetadataRef,
  type ObjectModule,
  type ObjectOperation,
  type PhaseOperation,
  type PhaseSteps,
  type Operation,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeOperationTarget,
  type RuntimeSection,
  CommandFailure,
  INTEGER_TEXT,
  REGISTER_WRITE_MODE_ACTIONS,
  ZERO_UUID,
  PRINCIPAL_KEY_KINDS,
  POSTING_IN_PROGRESS,
  REOPEN_WITHOUT_POST,
} from "simetra/model"
import { decodeCoreRow as decodeCore } from "./decode"
import {
  isRegister,
  refOf,
  withObject,
  type ErrorPhase,
  type ReadTarget,
  type RecordSetPhase,
  type RowPhase,
} from "./errors"
import {
  balanceCall,
  decodeBalanceRows,
  momentOf,
  targetOf as balanceTargetOf,
} from "./balance-check"
import { candidateOf, storedState, type ObjectState } from "./candidate"
import { checkFilled, mayLack, requiresOnPost } from "./fill-check"
import {
  callBeforeWrite,
  callHook,
  hookError,
  inPosting,
  inTarget,
  isPosting,
  type HookPhase,
} from "./hook-context"
import { z } from "zod"
import {
  decidingIssue,
  ident,
  issueReason,
  literal,
  operationRefusalPath,
  textArray,
} from "./read"
import { MARK_TARGET_UNKNOWN, SAVE_SHAPE_MISMATCH } from "./call-scope"
import type { TransactionHandle } from "./db-transaction"
import type { Statement } from "./transaction"
import { checkNumberPrefix } from "./number-prefix"
import { encodeItem, foldIds, type RowOperation } from "./values"
import { invitationSecretHash, newInvitationSecret } from "./invitation-secret"
import { newPrincipalKey, principalKeyHash } from "./principal-key"
import {
  prepareWrite,
  writableRegisterOf,
  type PreparedWrite,
  type WriteOperation,
} from "./register-write"
import {
  Chain,
  OpVersion,
  inChain,
  keyOf,
  chainStep,
  factsOf,
  type Reconciliation,
} from "./batch-version"

/** The catalog entries an operation addresses. */
interface Target {
  object: RuntimeObject
  target: RuntimeOperationTarget
}

/**
 * An operation after {@link prepareInput}: `id` is always there; a scope
 * root `create` also carries the member row id when its kind has a creator.
 * Обидва id T3 генерує раз на `run`: повтор бере ті самі, тож
 * `ctx.id` хуків між спробами не змінюється.
 */
export type PreparedOperation = PreparedFacts &
  (
    | {
        action: "update"
        /** Хто проводить документ після `update`. */
        reposting: Reposting
      }
    | { action: Exclude<ObjectOperation, "update">; reposting?: never }
  )

/** Будь-яка операція після {@link prepareInput}. */
export type PreparedInput = PreparedOperation | PreparedWrite

/** Операція, що пише рядок об'єкта: її веде {@link runObjectPhase}. */
type ObjectPhaseOperation = Extract<
  PreparedOperation,
  { action: PhaseOperation }
>

/** Операція до фактів пакета, яких ще не видно з неї самої. */
type PreparedFacts = RowOperation & {
  id: string
  memberId?: string
  /**
   * Вид звірки (`docs/architecture/posting.md` «Операції й пакет»): факт, який
   * обчислює лише `prepareInput`.
   */
  reconciliation: Reconciliation
  /**
   * `create` чи `update`, після якого пакет проводить документ, не змінюючи його
   * вдруге: лише він судить документ для проведення. Чого бракує раніше, те ще
   * може дати наступна зміна.
   */
  postsNext?: true
}

/**
 * Хто знову проводить проведений документ після `update` — факт пакета
 * (`docs/architecture/posting.md` «Операції й пакет»):
 *
 * - `client` — далі в пакеті є `post` цього ключа;
 * - `refused` — далі `unpost` чи позначка видалення: вони судили б уже відкритий
 *   документ, тож операція відмовляє до відкриття;
 * - `later` — сервер, але після пізнішого `update` цього ключа;
 * - `now` — сервер, одразу після запису.
 */
export type Reposting = "client" | "refused" | "later" | "now"

/**
 * Створення кореня виду скоупу (спека П4 §6.13); `membership` — довідник
 * членства, коли вид має роль з `rootCreator`.
 */
interface RootCreate {
  membership: RuntimeObject | undefined
}

// Вид шляху — завжди від виробника: типового виду немає, бо хибний вид
// мапер не відрізнить від справжнього (#349).
function invalid(): CommandError
function invalid(path: string, pathKind: ErrorPathKind): CommandError
function invalid(path?: string, pathKind?: ErrorPathKind): CommandError {
  return path === undefined || pathKind === undefined
    ? { code: "command.invalid" }
    : { code: "command.invalid", path, pathKind }
}

function targetOf(
  catalog: RuntimeCatalog,
  op: RowOperation
): Target | { error: CommandError } {
  const object = catalog.objects.find(
    (o) => o.kind === op.object.kind && o.name === op.object.name
  )
  // Невідомий об'єкт — виняток правила `object`: прив'язати шлях нема до чого.
  if (object === undefined) return { error: invalid("object", "structural") }
  // Функцію ядра й дію контексту дає каталог, а не вхід: операції
  // без функції в каталозі в цього об'єкта немає.
  const target = object.operations?.[op.action]
  if (target === undefined) {
    return { error: withObject(invalid("action", "structural"), object) }
  }
  return { object, target }
}

/** `root` операції, що створює корінь скоупу. */
const rootOf = (object: RuntimeObject, op: Pick<RowOperation, "action">) =>
  op.action === "create" ? object.operations?.create?.root : undefined

/** Чи створює операція корінь скоупу: ТЧ така операція не приймає. */
export const createsRoot = (
  object: RuntimeObject,
  op: Pick<RowOperation, "action">
): boolean => rootOf(object, op) !== undefined

/** `create` кореня скоупу; `undefined` — звичайна операція. */
function rootCreateOf(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  op: RowOperation
): RootCreate | undefined {
  const root = rootOf(object, op)
  if (root === undefined) return undefined
  return {
    // Схема каталогу гарантує, що об'єкт є (`runtimeCatalogSchema`).
    membership:
      root.membership === undefined
        ? undefined
        : catalog.objects.find((o) => o.id === root.membership),
  }
}

/** Чи створення називає скоуп рядка: корінь — сам собі скоуп. */
export const isScoped = (object: RuntimeObject): boolean =>
  object.scopeColumn !== undefined && object.scopeColumn !== object.key

/** Реквізит, що несе скоуп рядка. */
export const scopeAttributeOf = (
  object: RuntimeObject
): RuntimeAttribute | undefined =>
  isScoped(object)
    ? object.attributes.find((a) => a.column === object.scopeColumn)
    : undefined

/**
 * Чи бракує новому рядкові скоупу. Право створити судять у скоупі, тож без нього
 * судити нічого; правило одне для запису й для `fill`.
 */
export const lacksScope = (object: RuntimeObject, scope: unknown): boolean =>
  isScoped(object) && (scope === undefined || scope === null)

/** Скоуп нового рядка у вході `create`. */
function scopeOf(object: RuntimeObject, op: RowOperation): unknown {
  const carrier = scopeAttributeOf(object)
  return op.action === "create" && carrier !== undefined
    ? op.values?.[carrier.name]
    : undefined
}

const MEMBER = "creatorMember"

/**
 * `creatorMember` тим самим обходом T0, що й `values`: дозволені —
 * ключі вставки довідника членства, крім примушених скоупу й користувача
 * (ключ таблиці поза реквізитами й так невідомий обходу).
 */
function encodeMember(membership: RuntimeObject, values: unknown) {
  const forced = membership.attributes
    .filter(
      (a) =>
        a.column === membership.scopeColumn ||
        a.column === membership.membership?.userColumn
    )
    .map((a) => a.name)
  return encodeAttributes(membership.attributes, values, {
    allowed: (a) => a.insert,
    forced,
    path: MEMBER,
    pathKind: "creatorMember",
    prefix: `${MEMBER}.`,
    maxBytes: true,
  })
}

/**
 * Вхід операції з урахуванням кореня скоупу: `id` — лише поза коренем,
 * `tabularSections` кореня на створенні не пишуться, `creatorMember` — лише
 * в кореня з довідником членства. Повертає id, які генерує T3.
 */
function rootInput(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  op: RowOperation
): { id: string; memberId?: string } | { error: CommandError } {
  const creation = rootCreateOf(catalog, object, op)
  if (op.action !== "create") return { id: op.id }
  // Ключ запису в шляху — `keyName` (`docs/architecture/data-read.md`
  // «Дві форми»): структурне `id` на дроті не відрізнити від колонки ключа
  // `id`.
  const key = invalid(object.keyName, "attribute")
  if (creation === undefined) {
    if (op.id === undefined) return { error: key }
    if (op.creatorMember !== undefined)
      return { error: invalid(MEMBER, "structural") }
    return { id: op.id }
  }
  if (op.id !== undefined) return { error: key }
  if (op.tabularSections !== undefined) {
    return { error: invalid("tabularSections", "structural") }
  }
  const { membership } = creation
  if (membership === undefined) {
    return op.creatorMember === undefined
      ? { id: globalThis.crypto.randomUUID() }
      : { error: invalid(MEMBER, "structural") }
  }
  const member = encodeMember(membership, op.creatorMember ?? {})
  if ("error" in member) return member
  return {
    id: globalThis.crypto.randomUUID(),
    memberId: globalThis.crypto.randomUUID(),
  }
}

/**
 * `p_expected_values` зміни (CAS за полями, спека П4 §6.6): база змінених
 * полів тим самим обходом T0 і кодуванням, що й `values`, — ключі гранту
 * оновлення, фізичні колонки, без ключа таблиці (його ядро не приймає).
 * Шлях відмови — під `expectedValues`: та сама колонка у `values` і в базі
 * — різні вади входу. Рівність наборів ключів тримає схема T0.
 */
function encodeExpected(
  object: RuntimeObject,
  op: RowOperation
): { columns: Record<string, unknown> | null } | { error: CommandError } {
  if (op.action !== "update" || op.expectedValues === undefined) {
    return { columns: null }
  }
  return encodeAttributes(object.attributes, op.expectedValues, {
    allowed: (a) => a.update,
    path: "expectedValues",
    pathKind: "expectedValues",
    prefix: "expectedValues.",
    maxBytes: true,
    // Базу порівнюють зі збереженим, а не пишуть: документ поза профілем у
    // базі (зміна типу, `psql`) інакше заблокував би CAS-редагування.
    profile: false,
  })
}

// Без ключів зі значенням `undefined`: чернетку, яку хук повернув як є,
// перевірка не відкине.
const draftOf = (op: RowOperation): Draft<object> =>
  op.action === "create" || op.action === "update"
    ? {
        ...(op.values === undefined ? {} : { values: op.values }),
        ...(op.tabularSections === undefined
          ? {}
          : { tabularSections: op.tabularSections }),
      }
    : {}

/** Чи сирий вхід — операція `write`; геттер, що кидає, — ні. */
function isRawWrite(op: unknown): boolean {
  try {
    return (op as { action?: unknown } | null | undefined)?.action === "write"
  } catch {
    return false
  }
}

/**
 * Об'єкт операції, що відмовила, а для `write` — регістр: лише відомий
 * каталогу. Сирий вхід не проходив схеми, тож назовні не йде нічого, чого не
 * знає модель. Читання — у `try`: геттер чи `Proxy` у вході може кинути.
 */
function rejectedObject(
  catalog: RuntimeCatalog,
  op: unknown,
  write: boolean
): ReadTarget | undefined {
  try {
    const ref = metadataRefSchema.safeParse(
      (op as { object?: unknown } | null | undefined)?.object
    )
    if (!ref.success) return undefined
    if (write) return writableRegisterOf(catalog, ref.data)
    return catalog.objects.find(
      (o) => o.kind === ref.data.kind && o.name === ref.data.name
    )
  } catch {
    return undefined
  }
}

/**
 * `command.invalid` відмови схеми з причиною межі. Шлях — від операції
 * (`operationRefusalPath`), без `tabularSections`; операцію пакета називає
 * `object`, а без нього — індекс на початку шляху. ТЧ понад межу — лише її
 * логічне ім'я, пакет понад межу — без шляху: це корінь. Операцію `write`
 * верхнього рівня називає `operationIndex`, тож індексу в шляху вона не має.
 */
export function schemaRefusal(
  catalog: RuntimeCatalog,
  input: unknown,
  error: z.ZodError,
  level: RunLevel
): CommandError {
  const reason = issueReason(error)
  const path = decidingIssue(error)?.path ?? []
  // Операція пакета — за першим сегментом шляху; поза пакетом — сам вхід.
  const batch = Array.isArray(input)
  const [index] = path
  let op: unknown = input
  if (batch) {
    try {
      op = typeof index === "number" ? (input as unknown[])[index] : undefined
    } catch {
      op = undefined
    }
  }
  const write = isRawWrite(op)
  const object = rejectedObject(catalog, op, write)
  const place = write
    ? indexOf(level, typeof index === "number" ? index : 0)
    : {}
  if (reason === LIMIT_REASONS.tabularTooLarge) {
    return {
      code: "command.invalid",
      reason,
      path: String(path.at(-1)),
      // `records` і `expected` — голови операції, а не ТЧ об'єкта.
      pathKind: write ? "structural" : "attribute",
      ...(object === undefined ? {} : { object: refOf(object) }),
      ...place,
    }
  }
  // Сегмент `id` операції — її ключ (читання даних «Дві форми»): за відомого
  // об'єкта шлях називає `keyName`, як і решта помилок цього об'єкта.
  // Зайвий ключ — відмова самої операції: шлях `write` тоді порожній.
  const indexed =
    batch && typeof index === "number" && (path.length > 1 || write)
  const segments = operationRefusalPath(
    indexed ? path.slice(1) : path,
    decidingIssue(error)
  )
  if (object !== undefined && !isRegister(object) && segments[0] === "id") {
    segments[0] = object.keyName
  }
  // Без `object` операцію пакета називає лише її індекс.
  if (indexed && object === undefined && !write) segments.unshift(String(index))
  // Шлях Zod-відмови — голови конверта операції, навіть коли реквізит
  // об'єкта називається так само (`action`, `values`, …): структурний.
  const refusal: CommandError = {
    ...(segments.length === 0
      ? invalid()
      : invalid(segments.join("."), "structural")),
    ...(reason === undefined ? {} : { reason }),
    ...place,
  }
  return object === undefined ? refusal : withObject(refusal, object)
}

/**
 * Межі входу рантайму, не більші за сталі T0 (`CommandRuntimeOptions`): стала
 * — це межа схеми, а host може звузити її під свою базу.
 */
export interface InputLimits {
  maxBatch: number
  maxTabularLines: number
}

/**
 * Перша ТЧ понад зменшену межу — та сама відмова, що й понад сталу в схемі,
 * щоб викликач не розрізняв, яка з меж спрацювала.
 */
export function tabularOverLimit(
  object: RuntimeObject,
  op: RowOperation,
  max: number
): CommandError | undefined {
  if (op.action !== "create" && op.action !== "update") return undefined
  for (const [name, rows] of Object.entries(op.tabularSections ?? {})) {
    if (rows.length > max) {
      return {
        code: "command.invalid",
        reason: LIMIT_REASONS.tabularTooLarge,
        path: name,
        pathKind: "attribute",
        object: refOf(object),
      }
    }
  }
  return undefined
}

/** Звідки вхід: `run` чи фаза `ctx.run`. */
type RunLevel = "command" | "nested"

/**
 * Позиція операції `write` у відмові: зміна ключа — дві операції над одним
 * регістром, `object` їх не розрізняє. Операція `ctx.run` позиції у вході
 * команди не має.
 */
const indexOf = (
  level: RunLevel,
  index: number
): Pick<CommandError, "operationIndex"> =>
  level === "command" ? { operationIndex: index } : {}

/** `write` пакета: ціль — лише регістр з ядром запису. */
function preparedWriteOf(
  catalog: RuntimeCatalog,
  op: WriteOperation,
  maxRecords: number,
  place: Pick<CommandError, "operationIndex">
): PreparedWrite {
  const register = writableRegisterOf(catalog, op.object)
  const prepared =
    register === undefined
      ? { error: invalid("object", "structural") }
      : prepareWrite(register, op, maxRecords)
  if (!("error" in prepared)) return prepared
  const { error } = prepared
  throw new CommandFailure({
    ...(register === undefined ? error : withObject(error, register)),
    ...place,
  })
}

/**
 * Перевірка до транзакції (спека П4 §6.5): схема операції, об'єкт і операція
 * каталогу, значення за каталогом — без звернення до бази.
 */
export function prepareInput(
  catalog: RuntimeCatalog,
  input: unknown,
  limits: InputLimits,
  level: RunLevel = "command"
): PreparedInput[] {
  let parsed: ReturnType<typeof batchSchema.safeParse>
  try {
    parsed = Array.isArray(input)
      ? batchSchema.safeParse(input)
      : operationSchema.transform((op) => [op]).safeParse(input)
  } catch {
    // Геттер, що кидає, чи відкликаний `Proxy` у вході.
    throw new CommandFailure(invalid())
  }
  if (!parsed.success) {
    throw new CommandFailure(schemaRefusal(catalog, input, parsed.error, level))
  }
  // Пакет — лише вхід `run`: фаза `ctx.run` приходить однією операцією, тож
  // зменшений `maxBatch` хуків не обмежує (їх тримає `BATCH_MAX`,
  // `server-command.md` «Фази `ctx.run`»).
  if (Array.isArray(input) && parsed.data.length > limits.maxBatch) {
    throw new CommandFailure({
      code: "command.invalid",
      reason: LIMIT_REASONS.batchTooLarge,
    })
  }
  const batch = Array.isArray(input)
  // Статична згортка версій: рання відмова до бази, ті самі факти, що й у фаз.
  const verified = new Map<string, boolean>()
  // За позицією операції; `write` ключа рядка не має.
  const keys: (string | undefined)[] = []
  const prepared = parsed.data.map((op, i): PreparedFacts | PreparedWrite => {
    if (op.action === "write") {
      keys.push(undefined)
      return preparedWriteOf(
        catalog,
        op,
        limits.maxTabularLines,
        indexOf(level, i)
      )
    }
    const found = targetOf(catalog, op)
    if ("error" in found) {
      // Невідомий об'єкт `object` не дає: операцію пакета називає індекс.
      const { error } = found
      throw new CommandFailure(
        batch && error.object === undefined && error.path !== undefined
          ? { ...error, path: `${i}.${error.path}` }
          : error
      )
    }
    // У пакеті — об'єкт операції, що відмовила (`docs/architecture/data-read.md` «Дві форми»).
    const fail: (error: CommandError) => never = (error) => {
      throw new CommandFailure(withObject(error, found.object))
    }
    const over = tabularOverLimit(found.object, op, limits.maxTabularLines)
    if (over !== undefined) fail(over)
    const ids = rootInput(catalog, found.object, op)
    if ("error" in ids) fail(ids.error)
    if (op.action === "provisionPrincipal") {
      const refused = provisionRefusal(catalog, found.object, op)
      if (refused !== undefined) fail(refused)
    }
    const prepared: PreparedFacts = {
      ...op,
      ...ids,
      reconciliation:
        op.action === "update" && op.expectedValues !== undefined
          ? "fields"
          : "version",
    }
    const key = keyOf(prepared)
    keys.push(key)
    if (inChain(prepared.action)) {
      const step = chainStep(verified.get(key), factsOf(prepared))
      // Кожна відмова згортки — про версію: її бракує або її не перевірено
      if ("refusal" in step) fail(invalid("expectedVersion", "structural"))
      verified.set(key, step.verified)
    }
    if (prepared.action === "create" || prepared.action === "update") {
      const encoded = encodeItem(found.object, prepared, draftOf(prepared))
      if ("error" in encoded) fail(encoded.error)
      const expected = encodeExpected(found.object, prepared)
      if ("error" in expected) fail(expected.error)
      const overlap = deleteOverlapOf(found.object, prepared)
      if (overlap !== undefined) fail(invalid(overlap, "structural"))
      if (
        prepared.action === "create" &&
        lacksScope(found.object, scopeOf(found.object, prepared))
      ) {
        const carrier = scopeAttributeOf(found.object)?.name
        fail(carrier === undefined ? invalid() : invalid(carrier, "attribute"))
      }
    }
    const { membership } = rootCreateOf(catalog, found.object, op) ?? {}
    return foldedInput(found.object, prepared, membership)
  })
  return prepared.map((op, i): PreparedInput => {
    if (op.action !== "create" && op.action !== "update") return op
    const later = prepared.flatMap((next, j) =>
      j > i && next.action !== "write" && keys[j] === keys[i] ? [next] : []
    )
    const next = later.find((o) => o.action === "update" || movesPosting(o))
    const written =
      next?.action === "post" ? { ...op, postsNext: true as const } : op
    return written.action === "update"
      ? { ...written, reposting: repostingOf(later) }
      : written
  })
}

/** Операція з id малими літерами, як їх друкує база ({@link foldIds}). */
function foldedInput(
  object: RuntimeObject,
  op: PreparedFacts,
  membership: RuntimeObject | undefined
): PreparedFacts {
  const folded = { ...op, id: op.id.toLowerCase() }
  if (folded.action !== "create" && folded.action !== "update") return folded
  const ids = { ...folded, ...foldIds(object, draftOf(folded)) }
  if (
    ids.action !== "create" ||
    ids.creatorMember === undefined ||
    membership === undefined
  )
    return ids
  const { values } = foldIds(membership, { values: ids.creatorMember })
  return { ...ids, creatorMember: values }
}

/** Чи міняє операція проведення; зняття позначки його не чіпає. */
const movesPosting = (op: RowOperation): boolean =>
  op.action === "post" ||
  op.action === "unpost" ||
  (op.action === "markDeletion" && op.mark)

/**
 * {@link Reposting} за пізнішими операціями того самого ключа. Вирішує перша, що
 * змінює проведення; зняття позначки його не чіпає, тож іде нарівні з
 * відсутньою операцією.
 */
function repostingOf(later: readonly RowOperation[]): Reposting {
  const next = later.find(movesPosting)
  if (next !== undefined) return next.action === "post" ? "client" : "refused"
  return later.some((op) => op.action === "update") ? "later" : "now"
}

/**
 * Вхід провізії за фактом каталогу (спека принципалів §5.2): довідник членства
 * (є `membership`) — рівень скоупу, де `user` — id нового рядка «Користувачів»;
 * інакше «Користувачі» — глобальний рівень, де новий рядок — сам `id`, тож
 * `user` там зайвий. Найменування понад довжину найменування «Користувачів»
 * — відмова до бази, як значення реквізиту понад `maxLength`.
 */
function provisionRefusal(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  op: Extract<Operation, { action: "provisionPrincipal" }>
): CommandError | undefined {
  const member = object.membership
  if ((member !== undefined) !== (op.user !== undefined)) {
    return invalid("user", "structural")
  }
  // «Користувачів» каталог не позначає: на довіднику членства їх дає ціль
  // колонки користувача, на глобальному рівні — сам об'єкт операції.
  const usersId =
    member === undefined
      ? object.id
      : object.attributes.find((a) => a.column === member.userColumn)?.ref
          ?.object
  const users = catalog.objects.find((o) => o.id === usersId)
  const description = users?.attributes.find((a) => a.name === "description")
  if (
    description === undefined ||
    !isWithinType(
      { type: "String", length: description.maxLength },
      op.description
    )
  ) {
    return invalid("description", "structural")
  }
  return undefined
}

/** Ключ рядка ТЧ для порівняння: Postgres рівняє UUID без огляду на регістр. */
const rowIdOf = (section: RuntimeSection, row: Record<string, unknown>) =>
  String(row[section.keyName]).toLowerCase()

/**
 * Шлях першого id, що водночас у масиві ТЧ і в `deleteIds`: рядок не може
 * лишитися й бути видаленим. Ключі рядків уже перевірив `encodeItem`.
 */
function deleteOverlapOf(
  object: RuntimeObject,
  op: RowOperation
): string | undefined {
  if (op.action !== "update" || op.deleteIds === undefined) return undefined
  for (const [name, ids] of Object.entries(op.deleteIds)) {
    const section = object.tabularSections.find((s) => s.name === name)
    if (section === undefined) continue
    const kept = new Set(
      (op.tabularSections?.[name] ?? []).map((row) => rowIdOf(section, row))
    )
    const i = ids.findIndex((id) => kept.has(id.toLowerCase()))
    if (i !== -1) return `deleteIds.${name}.${i}`
  }
  return undefined
}

const fn = (target: Pick<RuntimeOperationTarget, "function">) =>
  `${ident(target.function.schema)}.${ident(target.function.name)}`

/** Виклик ядра й день документа, який іде з ним налаштуванням. */
interface PhaseCall extends Statement, Pick<PhaseSettings, "documentDay"> {
  /**
   * Чи відповідає ядро `{ row, previousVersion }`. Форму визначають лише
   * аргументи виклику, тож ознака — поряд з ними.
   */
  withPrevious?: true
}

/**
 * Виклик функції ядра фази зі зв'язаними параметрами. CAS за полями — лише
 * для `byFields`: операція виду `fields`, якої ще не звірив замок. Після замка
 * ядру йде його версія, а полів — `NULL`: `beforeWrite` міг дописати в чернетку
 * поле, якому бази ніхто не давав. `version` `null` — лише в `create` і фазі
 * цілі позначки без замка. День документа
 * береться з чернетки після хука: хук міг поставити, змінити чи прибрати дату.
 */
function callOf(
  { object, target }: Target,
  op: ObjectPhaseOperation,
  draft: Draft<object>,
  version: number | null,
  byFields: boolean
): PhaseCall | { error: CommandError } {
  switch (op.action) {
    case "create":
    case "update": {
      const encoded = encodeItem(object, op, draft)
      if ("error" in encoded)
        return { error: withObject(encoded.error, object) }
      const expected = byFields ? encodeExpected(object, op) : { columns: null }
      if ("error" in expected) {
        return { error: withObject(expected.error, object) }
      }
      return {
        text: `SELECT ${fn(target)}($1::jsonb, $2::bigint, $3::jsonb) AS r`,
        params: [
          JSON.stringify(encoded.item),
          version === null ? null : String(version),
          expected.columns === null ? null : JSON.stringify(expected.columns),
        ],
        documentDay: encoded.documentDay,
        ...(expected.columns === null ? {} : { withPrevious: true }),
      }
    }
    case "markDeletion":
      return {
        text: `SELECT ${fn(target)}($1::uuid, $2::bigint, $3::boolean) AS r`,
        params: [
          op.id,
          version === null ? null : String(version),
          String(op.mark),
        ],
        ...(version === null ? { withPrevious: true } : {}),
      }
    case "delete":
    case "publish":
    case "unpublish":
    case "post":
    case "unpost":
      return {
        text: `SELECT ${fn(target)}($1::uuid, $2::bigint) AS r`,
        params: [op.id, String(version)],
      }
  }
}

/**
 * Виклик ядра створення кореня скоупу (спека П4 §6.13): чернетки обох учасників
 * — після їхніх хуків, тож перевіряються знову: хук міг повернути ТЧ. Відмова
 * членства — теж шлях `creatorMember` операції кореня.
 */
function rootCallOf(
  { object, target }: Target,
  op: ObjectPhaseOperation,
  draft: Draft<object>,
  member: Participant | undefined
): PhaseCall | { error: CommandError } {
  const refuse = (error: CommandError) => ({ error: withObject(error, object) })
  if (draft.tabularSections !== undefined)
    return refuse(invalid("tabularSections", "structural"))
  let memberColumns: Record<string, unknown> | undefined
  if (member !== undefined) {
    // Префікс учасника-творця `checkDraft` відмовляє ще в `beforeWrite`.
    if (member.draft.tabularSections !== undefined)
      return refuse(invalid(MEMBER, "structural"))
    const encoded = encodeMember(member.phase.object, member.draft.values ?? {})
    if ("error" in encoded) return refuse(encoded.error)
    memberColumns = encoded.columns
  }
  const encoded = encodeItem(object, op, draft)
  if ("error" in encoded) return refuse(encoded.error)
  return {
    text: `SELECT ${fn(target)}($1::jsonb, $2::jsonb, $3::uuid) AS r`,
    params: [
      JSON.stringify(encoded.item),
      // Вид без творця: обидва аргументи членства — `NULL` (спека П4 §6.13).
      memberColumns === undefined ? null : JSON.stringify(memberColumns),
      op.memberId ?? null,
    ],
    documentDay: encoded.documentDay,
  }
}

/** Що фаза каже тригерам про свій кореневий рядок поза `p_item`. */
interface PhaseSettings {
  /** Префікс номера з чернетки. */
  numberPrefix?: string
  /** День документа без часу (`EncodedItem.documentDay`). */
  documentDay?: string
}

// Усі налаштування — одним оператором, і незадане — це порожній рядок, а не
// відсутність: інакше префікс чи день однієї фази пережив би її в транзакції
// пакета й дістався б документу наступної фази.
const CONTEXT_TEXT = `SELECT pg_catalog.set_config(${literal(COMMAND_SETTING)}, $1, true), pg_catalog.set_config(${literal(NUMBER_PREFIX_SETTING)}, $2, true), pg_catalog.set_config(${literal(DOCUMENT_DAY_SETTING)}, $3, true)`

const contextStatement = (
  context: CommandContext,
  { numberPrefix = "", documentDay = "" }: PhaseSettings = {}
): Statement => ({
  text: CONTEXT_TEXT,
  params: [JSON.stringify(context), numberPrefix, documentDay],
})

/**
 * Оператор контексту команди фази (Рт5): той самий перед перевіркою ТЧ і
 * ядром. Налаштування — з чернетки фази після хука; де чернетки ще немає, вони
 * порожні.
 */
const contextOf = (
  { object, target }: Target,
  op: PreparedOperation,
  settings?: PhaseSettings
): Statement =>
  contextStatement(
    { action: target.context, object: object.kindLabel, root: op.id },
    settings
  )

const tableOf = ({ schema, name }: { schema: string; name: string }) =>
  `${ident(schema)}.${ident(name)}`

/**
 * Оператор перевірки однієї ТЧ: версія власника й перший наявний рядок, якого
 * немає ні в масиві, ні в `deleteIds`. ТЧ корелює з власником за всіма
 * колонками FK `parentConstraint`; параметр на id, порожній набір —
 * `'{}'::uuid[]` (`ARRAY[]` без типу — синтаксична помилка).
 */
function tabularCheckOf(
  object: RuntimeObject,
  section: RuntimeSection,
  op: PreparedOperation,
  ids: readonly string[]
): Statement {
  // Схема каталогу гарантує FK з `references` (`runtimeSectionSchema`).
  const fk = section.constraints.find(
    (c) => c.name === section.parentConstraint
  )!
  const on = fk.columns
    .map((c, i) => `s.${ident(c)} = o.${ident(fk.references![i]!)}`)
    .join(" AND ")
  const set =
    ids.length === 0
      ? "'{}'::uuid[]"
      : `ARRAY[${ids.map((_, i) => `$${i + 2}::uuid`).join(", ")}]`
  const key = `s.${ident(section.key)}`
  return {
    text:
      `SELECT o.${ident(object.versionColumn)}::text AS version, ` +
      `(SELECT ${key} FROM ${tableOf(section.table)} s WHERE ${on} AND ` +
      `${key} <> ALL(${set}) LIMIT 1) AS missing ` +
      `FROM ${tableOf(object.table)} o WHERE o.${ident(object.key)} = $1::uuid`,
    params: [op.id, ...ids],
  }
}

/**
 * Сувора перевірка масивів ТЧ `update` (`docs/architecture/server-command.md` «Повні масиви ТЧ»): кожен наявний
 * рядок — у вхідному масиві чи в `deleteIds`, інакше `command.invalid`
 * `reason: "tabular-rows-missing"` до хуків і ядра. Перевіряється вхід
 * викликача; правка масиву хуком — свідома дія довіреного коду.
 *
 * Замка рядка немає: перевірка бачить надмножину рядків ядра — fail-closed;
 * замок перевернув би порядок замків ієрархічного довідника. Коректність без
 * замка тримається на двох умовах механіки:
 * (1) версію дає носій версій пакета (ефективна версія фази); без версії
 *     перевірка відмовляє, а не пропускає;
 * (2) кожна зміна змістових колонок рядків ТЧ підвищує версію власника,
 *     тож паралельна вставка між перевіркою й ядром дає `command.conflict`.
 * Власника не видно чи версія інша — вердикт за ядром.
 */
export async function checkTabularRows(
  tx: TransactionHandle,
  found: Target,
  op: PreparedOperation,
  version: number | null | undefined,
  admission?: Admission
): Promise<void> {
  if (op.action !== "update" || op.tabularSections === undefined) return
  const { object } = found
  if (version == null) tx.abort(withObject(invalid(), object))
  for (const section of object.tabularSections) {
    const rows = op.tabularSections[section.name]
    if (rows === undefined) continue
    const ids = [
      ...rows.map((row) => row[section.keyName] as string),
      ...(op.deleteIds?.[section.name] ?? []),
    ]
    const { rows: answer } = await tx.enqueue(
      [contextOf(found, op), tabularCheckOf(object, section, op, ids)],
      { kind: "write", object, operation: op.action }
    )
    const owner = answer[0]
    if (owner === undefined) return
    if (typeof owner.version !== "string" || !("missing" in owner)) {
      coreAnomaly(tx, object)
    }
    if (owner.version !== String(version)) return
    if (owner.missing !== null) {
      // Без замка права ще не судили, а з хуком його відмова була б першою:
      // відповідь не має залежати від того, чи є в об'єкта хук. Лише на шляху
      // відмови, тож звичайна зміна зайвого оператора не платить.
      if (admission === undefined)
        await tx.enqueue(
          [admissionCall(object, "update", { id: op.id })],
          writePhase(object, op)
        )
      tx.abort({
        code: "command.invalid",
        reason: "tabular-rows-missing",
        path: section.name,
        pathKind: "attribute",
        object: refOf(object),
      })
    }
  }
}

/**
 * Чернетка хука «до» — та сама перевірка, що й вхід (спека П4 §6.5): ключі
 * поза чернеткою — `command.invalid`; значення перевіряє `encodeItem`.
 * Чернетка `markDeletion`, `publish` і `unpublish` порожня: позначку хук бачить у `ctx.mark`.
 */
function checkDraft(
  tx: TransactionHandle,
  phase: HookPhase,
  draft: unknown,
  refusal: (key: string) => CommandError,
  isMemberDraft = false
): Draft<object> {
  const { object, op } = phase
  // Чернетка переходу публікації, як і позначки, порожня.
  const keys: string[] =
    op.action === "markDeletion" ||
    op.action === "publish" ||
    op.action === "unpublish"
      ? []
      : ["values", "tabularSections"]
  // Префікс приймає лише запис кореня з нумерацією; на іншому об'єкті й у
  // чернетці членства ключ — така сама структурна відмова, як невідомий
  // (гучно, а не тихо ігнорується).
  if (
    !isMemberDraft &&
    (op.action === "create" || op.action === "update") &&
    object.numbering !== undefined
  ) {
    keys.push("numberPrefix")
  }
  let bad: string | undefined
  try {
    if (!isPlainObject(draft)) {
      throw new Error("beforeWrite returned no draft object")
    }
    bad = Object.keys(draft).find(
      (key) => !keys.includes(key) || draft[key] === undefined
    )
  } catch (error) {
    // Не об'єкт чи `Proxy`, що кидає, — дефект хука, а не бази.
    throw tx.close({ code: "command.internal" }, hookError(phase, error))
  }
  if (bad !== undefined) tx.abort(refusal(bad))
  const checked = draft as Draft<object>
  if (checked.numberPrefix !== undefined) {
    // Не рядок — дефект хука того самого роду, що й чужий ключ.
    if (typeof checked.numberPrefix !== "string") {
      tx.abort(refusal("numberPrefix"))
    }
    const refused = checkNumberPrefix(object, checked.numberPrefix)
    if (refused !== undefined) tx.abort(withObject(refused, object))
  }
  return checked
}

/**
 * Фаза `ctx.run`: той самий вхід, що й у команди, — копія й перевірка. Обидві —
 * одразу, а виконується фаза у свою чергу: хук міг би змінити об'єкт операції
 * після виклику.
 */
function nestedPhase(
  tx: TransactionHandle,
  operation: unknown
): () => Promise<Record<string, unknown> | null> {
  let op: PreparedInput
  try {
    // Пакет — не операція; копія — щоб хук не змінив входу після перевірки.
    if (Array.isArray(operation)) throw new CommandFailure(invalid())
    ;[op] = prepareInput(
      tx.state.catalog,
      structuredClone(operation),
      tx.state,
      "nested"
    )
  } catch (error) {
    tx.abort(error instanceof CommandFailure ? error.error : invalid())
  }
  const prepared = op
  if (prepared.action === "write")
    return async () => (await runRecordSetPhase(tx, prepared)).row
  // Ключі — лише верхній рівень `run` (спека ключів §5.3): ключ не йде в код
  // хука, а виняток хука платформа журналює.
  if (
    prepared.action === "issuePrincipalKey" ||
    prepared.action === "revokePrincipalKey"
  ) {
    tx.abort({
      ...invalid("action", "structural"),
      object: { kind: prepared.object.kind, name: prepared.object.name },
    })
  }
  // `ctx.run` завжди суворий: опція виклику `run` його не вимикає. Носій
  // версій — свій: ланцюг вкладеного запуску зовнішнього не живить.
  // Хук отримує лише рядок: версія «до» є тільки в результаті команди.
  return async () => (await runPhase(tx, prepared, false, new Chain())).row
}

const moduleOf = (
  tx: TransactionHandle,
  object: RuntimeObject
): ObjectModule<object> | undefined =>
  tx.state.objectModules[`${object.kind}.${object.name}`]

const phaseOf = (
  tx: TransactionHandle,
  object: RuntimeObject,
  op: PreparedOperation,
  ordinal: number
): HookPhase => ({
  object,
  op,
  ordinal,
  additionalProperties: new Map(),
  nestedPhase: (operation) => nestedPhase(tx, operation),
})

/**
 * Рядок, хуки якого виконує фаза: рядок операції, а у створенні кореня скоупу
 * ще й членство творця.
 */
interface Participant {
  module: ObjectModule<object> | undefined
  /** Одна на обидва хуки: `additionalProperties` переходить від «до» до «після». */
  phase: HookPhase
  draft: Draft<object>
  /** Збережене під замком: одне на хук і перевірку, тож рядки читають раз. */
  stored?: ObjectState
  /** Лише в членства — корінь: відмова чернетки належить його операції. */
  root?: RuntimeObject
}

/** Учасники фази в порядку їхніх хуків. */
function participantsOf(
  tx: TransactionHandle,
  found: Target,
  op: ObjectPhaseOperation,
  event: PhaseSteps["event"],
  creation: RootCreate | undefined,
  ordinal: number
): [Participant, ...Participant[]] {
  const { object } = found
  const phase = phaseOf(tx, object, op, ordinal)
  if (event === "posting" || event === "undoPosting") {
    phase.balances = balancesOf(tx, found, op)
  }
  const main = { module: moduleOf(tx, object), phase, draft: draftOf(op) }
  const membership = creation?.membership
  if (membership === undefined) return [main]
  if (op.action !== "create" || op.memberId === undefined) {
    throw new Error("internal: member id")
  }
  const memberOp: PreparedOperation = {
    action: "create",
    object: { kind: membership.kind, name: membership.name },
    id: op.memberId,
    values: op.creatorMember ?? {},
    reconciliation: "version",
  }
  return [
    main,
    {
      module: moduleOf(tx, membership),
      phase: phaseOf(tx, membership, memberOp, ordinal),
      draft: draftOf(memberOp),
      root: object,
    },
  ]
}

/**
 * Допуск фази (ADR-0204): база судила право, а наявний рядок ще й замкнула та
 * звірила. Дає його {@link admitPhase}.
 */
interface Admission {
  /** Версія рядка під замком — «до» операції; `null` — рядок новий. */
  readonly version: number | null
  /**
   * Рядок під замком; немає — рядок новий. Саме із замка, а не з повторного
   * відкриття: хук має бачити проведений документ проведеним.
   */
  readonly row?: LogicalRow
}

/**
 * `beforeWrite` учасника й перевірка повернутої чернетки. Допуск — обов'язковий
 * аргумент: виклик коду застосунку без суду права не збирається.
 */
async function beforeWrite(
  tx: TransactionHandle,
  _admission: Admission,
  { module, phase, draft, stored, root }: Participant
): Promise<Draft<object>> {
  if (module?.beforeWrite === undefined) return draft
  const hook = module.beforeWrite.bind(module)
  const { object, op } = phase
  const candidate = candidateOf(object, op, stored, draft)
  // Чернетку вже судив вхід тими самими правилами
  if ("error" in candidate)
    tx.abort(withObject(candidate.error, root ?? object))
  const returned: unknown = await callBeforeWrite(
    tx,
    phase,
    { candidate, ...(stored === undefined ? {} : { stored }) },
    // Копія: рядки кандидата беруть чернетку пізніше, на вимогу
    (args) => hook({ ...args, draft: structuredClone(draft) })
  )
  // Ключ поза чернеткою членства — дефект `creatorMember` операції кореня:
  // і шлях, і `object` — її, а не довідника членства. `id` чернетки — ключ
  // запису, тож у шляху — `keyName` (читання даних «Дві форми»).
  return checkDraft(
    tx,
    phase,
    returned,
    (key) =>
      root === undefined
        ? withObject(
            invalid(key === "id" ? phase.object.keyName : key, "structural"),
            phase.object
          )
        : withObject(invalid(MEMBER, "structural"), root),
    root !== undefined
  )
}

/**
 * Крок перевірки учасника: чернетку вже судив виклик ядра, тож кандидат від неї
 * є завжди. Допуск — обов'язковий аргумент, як у {@link beforeWrite}: у кроці
 * йде код застосунку.
 */
async function fillCheck(
  tx: TransactionHandle,
  { version }: Admission,
  { module, phase, draft, stored, root }: Participant,
  forPosting: boolean
): Promise<void> {
  const { object, op } = phase
  const candidate = candidateOf(object, op, stored, draft)
  if ("error" in candidate)
    throw new Error("internal: a judged draft without a candidate")
  await checkFilled(tx, {
    module,
    phase,
    draft,
    candidate,
    stored,
    forPosting,
    sameVersion:
      "expectedVersion" in op &&
      op.expectedVersion !== undefined &&
      op.expectedVersion === version,
    platform: root === undefined,
  })
}

/**
 * Чи судить фаза документ як проведений: це `post` або остання зміна перед
 * проведенням, яке робить пакет чи сервер. `undefined` — перевіряти нічого: стан рядка
 * скаже ядро, інакше людина заповнила б поля й лише тоді дізналася, що
 * документ уже проведено чи позначено.
 */
function postingOf(
  object: RuntimeObject,
  op: ObjectPhaseOperation,
  { row }: Admission,
  chain: Chain
): boolean | undefined {
  const mark = standardAttribute(object, "deletionMark")
  const marked = mark !== undefined && row?.[mark.name] === true
  if (op.action === "post")
    return row?.posted === true || marked ? undefined : true
  if (op.postsNext === true) return !marked
  return op.reposting === "now" && chain.owesPosting(keyOf(op))
}

/** Метод модуля об'єкта за подією після ядра. */
const EVENT_HOOKS = {
  write: "onWrite",
  posting: "posting",
  undoPosting: "undoPosting",
} as const satisfies Record<
  NonNullable<PhaseSteps["event"]>,
  keyof ObjectModule
>

/** Подія після ядра над копією рядка: зміна копії не змінює результату. */
async function raiseEvent(
  tx: TransactionHandle,
  { module, phase }: Participant,
  event: NonNullable<PhaseSteps["event"]>,
  row: Record<string, unknown>
): Promise<void> {
  const hook = module?.[EVENT_HOOKS[event]]?.bind(module)
  if (hook === undefined) return
  const run = () =>
    callHook(tx, phase, (ctx) => hook({ ctx, row: structuredClone(row) }))
  await (event === "posting" ? inPosting(keyOf(phase.op), run) : run())
}

/** Підсумок фази операції: рядок за логічними іменами й версії «до» і «після». */
interface PhaseResult {
  row: Record<string, unknown> | null
  /** `RunOperationResult.previousVersion` операції. */
  previousVersion: number | null
  /**
   * `RunOperationResult.writtenVersion` операції: з рядка, який
   * повернуло ядро цієї фази, а не з `tx.changes` — там уже й фази `ctx.run`
   * хуків над тим самим рядком.
   */
  writtenVersion: number | null
}

/**
 * Відповідь ядра, що саме знає версію «до»: рядок і версія під замком — `save`
 * за полями (`write-core.md` «Зміна шапки»), позначка без версії (фаза цілі) і
 * провізія учасника.
 */
const withPreviousSchema = z.strictObject({
  row: z.record(z.string(), z.unknown()),
  previousVersion: z
    .string()
    .regex(INTEGER_TEXT)
    .transform(Number)
    .refine(Number.isSafeInteger),
})

/**
 * Розгортає таку відповідь до декодування рядка: декодер зайвих
 * ключів не бачить. Відповідь не тієї форми — відкат без запасного значення:
 * T3 знає тут лише версію клієнта, а не рядка під замком, тож чужа зміна
 * зникла б мовчки. Найімовірніша причина — функція від іншої збірки
 * платформи, тож подія несе її код, а текст винятку каже, що робити
 * операторові.
 */
function unwrapPrevious(
  tx: TransactionHandle,
  { object, target }: Target,
  text: string
): z.infer<typeof withPreviousSchema> {
  const saved = coreJson(withPreviousSchema, text)
  if (saved === undefined) {
    tx.anomaly(
      new Error(
        `${SAVE_SHAPE_MISMATCH}: the function ${fn(target)} of ${object.kind}.${object.name} ` +
          "answered without { row, previousVersion }. " +
          "The database function and this host must come from the same simetra build. " +
          "Apply the metadata with this version of simetra, then restart the hosts."
      ),
      SAVE_SHAPE_MISMATCH
    )
  }
  return saved
}

/** Рядок переліку цілей: UUID довідника й ключ рядка. */
const markTargetsSchema = z.array(
  z.strictObject({ object: z.guid(), key: z.guid() })
)

/**
 * Поширення позначки на підлеглі рядки (`docs/architecture/server-command.md`
 * «Фази цілей позначки»): перелік
 * функції бази, далі звичайна фаза `markDeletion` на кожну ціль у його порядку.
 * Перелік сталий: фаза йде на кожну ціль, хоч би що змінив хук іншої.
 */
async function runTargetPhases(
  tx: TransactionHandle,
  found: Target,
  op: PreparedOperation & { action: "markDeletion" },
  chain: Chain
): Promise<void> {
  const { object } = found
  const list = object.operations?.markDeletion?.targets
  if (list === undefined) return
  // Контекст кореня — знову й в одній одиниці черги з викликом: `ctx.run` хука
  // кореня міг його змінити.
  const { rows } = await tx.enqueue(
    [
      contextOf(found, op),
      {
        text: `SELECT object, key FROM ${ident(list.schema)}.${ident(list.name)}($1::uuid, $2::boolean, $3::integer)`,
        params: [op.id, String(op.mark), String(tx.targetsLeft)],
      },
    ],
    writePhase(object, op)
  )
  const listed = markTargetsSchema.safeParse(rows)
  if (!listed.success) {
    tx.anomaly(
      new Error(
        `${SAVE_SHAPE_MISMATCH}: the function ${ident(list.schema)}.${ident(list.name)} of ${object.kind}.${object.name} ` +
          "answered without rows of { object, key }, both UUIDs. " +
          "The database function and this host must come from the same simetra build. " +
          "Apply the metadata with this version of simetra, then restart the hosts."
      ),
      SAVE_SHAPE_MISMATCH
    )
  }
  // Лік усього переліку — одним кроком і до першої фази: перелік понад межу не
  // змінює жодної цілі, хоч би що відповіла функція.
  if (!tx.countTargets(listed.data.length)) {
    tx.abort({
      code: "command.invalid",
      reason: LIMIT_REASONS.subordinatesTooMany,
    })
  }
  // Усі цілі — за каталогом до першої фази: невідома відмовляє без хуків.
  const targets = listed.data.map(({ object: id, key }) => {
    const target = tx.state.catalog.objects.find((o) => o.id === id)
    if (target?.operations?.markDeletion === undefined) {
      tx.anomaly(
        new Error(
          `${MARK_TARGET_UNKNOWN}: a subordinate row belongs to the catalog ${id}, ` +
            "which this host's metadata catalog does not have or cannot mark. " +
            "The mark spreads only to catalogs the host knows. " +
            "Deploy the application build with the new metadata catalog, then repeat the command."
        ),
        MARK_TARGET_UNKNOWN,
        id
      )
    }
    return { object: target, key }
  })
  for (const { object: target, key } of targets) {
    const phase: PreparedOperation = {
      action: "markDeletion",
      object: refOf(target),
      id: key,
      mark: op.mark,
      reconciliation: "version",
    }
    // Номер фази `runPhase` бере синхронно на вході, тож це він і є.
    await inTarget({ object: target.id, phase: tx.phases }, () =>
      runPhase(tx, phase, false, chain, "target")
    )
  }
}

/**
 * Вхід фази: номер, ціль за каталогом і версія з носія. Фазу об'єкта веде
 * {@link runObjectPhase}, платформну дію — її мала функція.
 */
export async function runPhase(
  tx: TransactionHandle,
  op: PreparedOperation,
  fullTabularArrays = false,
  // Носій версій запуску (проведення «Операції й пакет»): `attempt` дає свій на
  // спробу, `ctx.run` — свій на вкладений запуск.
  chain = new Chain(),
  // `target` — фаза цілі позначки. Лише вона йде без версії: рядок уже замкнув
  // перелік у цій транзакції, а версію «до» повертає база. Вдруге позначка від
  // неї не поширюється: перелік уже несе всі підлеглі рядки.
  role: "operation" | "target" = "operation"
): Promise<PhaseResult> {
  // Номер фази в спробі — на вході фази, для кожної операції: лік на
  // черзі, тож повтор починає знову з 0, а хуки фази (і членства кореня)
  // мають той самий номер.
  const ordinal = tx.phases++
  const found = targetOf(tx.state.catalog, op)
  if ("error" in found) tx.abort(found.error)
  // Фази платформних дій: без версій «до» й «після»
  // (`ACTIONS_WITHOUT_PREVIOUS_VERSION`, `ACTIONS_WITHOUT_WRITTEN_VERSION`).
  const versionless = (row: PhaseResult["row"]): PhaseResult => ({
    row,
    previousVersion: null,
    writtenVersion: null,
  })
  if (op.action === "issueInvitation") {
    return versionless(await runIssuePhase(tx, found, op))
  }
  if (op.action === "provisionPrincipal") {
    return versionless(await runProvisionPhase(tx, found, op, chain))
  }
  if (op.action === "issuePrincipalKey") {
    return versionless(await runKeyIssuePhase(tx, found, op))
  }
  if (op.action === "revokePrincipalKey") {
    return versionless(await runKeyRevokePhase(tx, found, op))
  }
  // `delete`, `publish`, `unpublish` поза згорткою: версія — власна.
  const chained = role === "operation" && inChain(op.action)
  const ov = chained ? OpVersion.begin(chain, op) : undefined
  if (chained && ov === undefined) {
    tx.abort(withObject(invalid("expectedVersion", "structural"), found.object))
  }
  return runObjectPhase(tx, found, op, {
    chain,
    ov,
    ordinal,
    role,
    fullTabularArrays,
  })
}

/** Обставини фази об'єкта, яких не видно з операції. */
interface PhaseRun {
  chain: Chain
  /** Версії операції в згортці; кроки операції ділять один носій. */
  ov: OpVersion | undefined
  ordinal: number
  /**
   * `target` — фаза цілі позначки; `step` — фаза проведення всередині іншої
   * операції: набір змін має один запис на операцію, і його додає її власна
   * фаза.
   */
  role: "operation" | "target" | "step"
  fullTabularArrays: boolean
}

/**
 * Фаза запису об'єкта (`docs/architecture/server-command.md` «Кроки команди»):
 * порядок кроків сталий, `PHASE_STEPS` їх вмикає. Створення кореня скоупу
 * (спека П4 §6.13) — та сама фаза з учасниками, коренем і, коли вид має творця,
 * його членством: хуки йдуть для кожного, а виклик ядра, запис набору змін і
 * рядок результату — одні, кореня.
 */
async function runObjectPhase(
  tx: TransactionHandle,
  found: Target,
  op: ObjectPhaseOperation,
  run: PhaseRun
): Promise<PhaseResult> {
  const { object } = found
  const { chain, ov, role } = run
  const steps: PhaseSteps = PHASE_STEPS[op.action]
  // До замка: операція перепровела б документ зсередини його ж проведення.
  // `object` — явно: відмова без шляху, `withObject` його не додав би.
  if (steps.whenPosted === "reopen" && isPosting(tx, keyOf(op))) {
    tx.abort({
      code: "command.invalid",
      reason: POSTING_IN_PROGRESS,
      object: refOf(object),
    })
  }
  const creation = rootCreateOf(tx.state.catalog, object, op)
  const participants = participantsOf(
    tx,
    found,
    op,
    steps.event,
    creation,
    run.ordinal
  )
  const [main, member] = participants
  // Проведення, яке в пакеті вже перевірили `create` чи `update`, зокрема його
  // власний крок `post`, удруге не питає.
  const checks =
    steps.fillCheck === true &&
    !(op.action === "post" && chain.takeChecked(keyOf(op)))
  const admission = await admitPhase(
    tx,
    object,
    op,
    { ...steps, fillCheck: checks || undefined },
    participants,
    run
  )
  if (admission?.row !== undefined)
    main.stored = storedState(tx, object, op.id, admission.row)
  const next = versionOf(op, run, admission)
  if (steps.checkTabularRows && !run.fullTabularArrays) {
    await checkTabularRows(tx, found, op, next, admission)
  }
  // `create` версії не має, навіть коли ключ уже є в носії пакета.
  const version = op.action === "create" ? null : next
  if (version === undefined) {
    throw new Error("internal: phase without an effective version")
  }
  if (steps.beforeWrite && admission !== undefined) {
    for (const participant of participants) {
      participant.draft = await beforeWrite(tx, admission, participant)
    }
  }
  // Контекст фази ставиться знову після хука «до» (Рт5): лише чернетка дає
  // префікс номера й день документа. Під замком поля вже звірено, а рядок
  // відтоді тримає ця транзакція.
  const byFields = op.reconciliation === "fields" && admission === undefined
  const built =
    creation === undefined
      ? callOf(found, op, main.draft, version, byFields)
      : rootCallOf(found, op, main.draft, member)
  if ("error" in built) tx.abort(built.error)
  if (checks) {
    // Без замка й допуску бракувати нічому: про це сказав сам вхід.
    const posting =
      admission === undefined
        ? op.postsNext === true
        : postingOf(object, op, admission, chain)
    if (admission !== undefined && posting !== undefined)
      for (const participant of participants)
        await fillCheck(tx, admission, participant, posting)
    if (posting === true && op.action !== "post") chain.recordChecked(keyOf(op))
  }
  const { documentDay, withPrevious, ...call } = built
  const { text, merged } = await callCore(
    tx,
    found,
    op,
    call,
    phaseSignals(object, creation),
    { numberPrefix: main.draft.numberPrefix, documentDay },
    creation?.membership
  )
  const saved = withPrevious ? unwrapPrevious(tx, found, text) : undefined
  let memberAnswer: unknown
  const row = await settleRow(tx, object, op, merged, () => {
    if (saved !== undefined) return saved.row
    const answer = JSON.parse(text) as unknown
    if (creation === undefined) return answer
    if (!isPlainObject(answer)) throw new Error("root core result")
    memberAnswer = answer.member
    return answer.root
  })
  const written = row.row[object.versionName] as number
  // «До» — версія під замком першої фази (`docs/architecture/posting.md`
  // «Версія «до»»): із замка, коли він був, бо ядро бачить уже версію після
  // повторного відкриття; інакше — з ядра чи з входу, який ядро звірило.
  const previousVersion =
    admission?.version ?? saved?.previousVersion ?? version
  ov?.record(written)
  if (role === "target") {
    // Версію «до» ціль має завжди: із замка чи з відповіді ядра без версії.
    chain.platformChanged(op, previousVersion!, written)
  }
  const change = role === "step" ? undefined : recordChange(tx, object, op, row)
  const rows = [row.row]
  if (member !== undefined) {
    // Рядок членства, невидимий творцю після гранту, ядро віддає формою
    // `{ключ, версія}` без скоупу (спека П4 §6.13); у набір змін він не йде,
    // тож скоуп тут не потрібен — лише в цьому шляху.
    rows.push(
      decodeCoreRow(tx, member.phase.object, () => memberAnswer, false).row
    )
  } else if (creation !== undefined && memberAnswer !== null) {
    coreAnomaly(tx, object)
  }
  if (steps.event !== undefined) {
    for (const [i, participant] of participants.entries()) {
      await raiseEvent(tx, participant, steps.event, rows[i]!)
    }
  }
  // Вдруге позначка від цілі не поширюється (`runPhase`).
  if (steps.spreadMark && role === "operation" && "mark" in op) {
    await runTargetPhases(tx, found, op, chain)
  }
  if (
    steps.postReopened &&
    op.reposting === "now" &&
    change !== undefined &&
    ov!.takeOwedPosting()
  ) {
    // Від замка до `COMMIT` рядок тримає ця транзакція, тож змінити його міг лише
    // її хук: проведення йде від останньої власної зміни, а не від `save`.
    const last = tx.changes.filter((c) => sameRow(c, change)).at(-1)!
    ov!.record(last.version)
    // Після зміни хука рядки `save` могли застаріти, а версія відповіді свіжа:
    // повний масив, складений з них, мовчки перекрив би цю зміну.
    const { tabularSections } = last === change ? row.row : {}
    const reposted = await runPostingStep(tx, object, op, "post", run)
    // Операція одна, тож і запис один: місце в порядку — від збереження, а
    // версія — та, яку лишило проведення.
    change.version = reposted.writtenVersion!
    return {
      ...reposted,
      row: {
        ...reposted.row,
        ...(tabularSections === undefined ? {} : { tabularSections }),
      },
      previousVersion,
    }
  }
  return {
    row: row.row,
    previousVersion,
    // Ядро `delete` повертає версію видаленого рядка — для набору змін.
    writtenVersion: ACTIONS_WITHOUT_WRITTEN_VERSION.includes(op.action)
      ? null
      : written,
  }
}

/**
 * One `write` of a register: the command context and the kernel call as one
 * queue unit. A register has no hooks, no row and no version, so the phase
 * records no change; `operationIndex` — the position in the input of the
 * command, none for `ctx.run`.
 */
// Поза `signalPhase`: сигнал регістра ядро шле саме, один на операцію, і злиття
// сигналів об'єктів його не стосується.
export async function runRecordSetPhase(
  tx: TransactionHandle,
  op: PreparedWrite,
  operationIndex?: number
): Promise<PhaseResult> {
  // Номер фази — на вході, як у `runPhase`.
  tx.phases++
  const register = writableRegisterOf(tx.state.catalog, op.object)
  if (register === undefined)
    throw new Error("internal: a write without its register")
  const phase: RecordSetPhase = {
    kind: "write",
    object: register,
    operation: "write",
    input: op.input,
    ...(operationIndex === undefined ? {} : { operationIndex }),
  }
  const { filter, records, expected } = op.args
  const { rows } = await tx.enqueue(
    [
      contextStatement({
        action: REGISTER_WRITE_MODE_ACTIONS[op.mode],
        object: register.kindLabel,
        // Рядка-кореня регістр не має: ядро чекає на нульовий UUID.
        root: ZERO_UUID,
      }),
      {
        text: `SELECT ${fn(register.operations.write)}($1::jsonb, $2::jsonb, $3::jsonb, $4::text) AS r`,
        params: [filter, records, expected, op.mode],
      },
    ],
    phase
  )
  // Функція `void`: рівно один рядок відповіді, інше — аномалія.
  if (rows.length !== 1) coreAnomaly(tx, register)
  return { row: null, previousVersion: null, writtenVersion: null }
}

/** Чи зміни того самого рядка; обидва `id` — з рядка бази, регістр один. */
const sameRow = (a: Change, b: Change): boolean =>
  a.id === b.id &&
  a.object.kind === b.object.kind &&
  a.object.name === b.object.name

/**
 * Ядро замка чи повторного відкриття: крок фази без хуків і без запису в набір
 * змін; відповідь — рядок.
 */
async function kernelPhase(
  tx: TransactionHandle,
  found: Target,
  op: PreparedOperation,
  call: Statement,
  signals: boolean
): Promise<Record<string, unknown>> {
  const { object } = found
  const { text, merged } = await callCore(tx, found, op, call, signals)
  const { row } = await settleRow(
    tx,
    object,
    op,
    merged,
    () => JSON.parse(text) as unknown
  )
  return row
}

/**
 * Чи судить фаза проведеність під замком: документ із рухами в операції з
 * `whenPosted`. Зняття позначки проведення не чіпає
 * (`docs/architecture/posting.md` «Операції й пакет»).
 */
const judgesPosted = (
  { operations }: RuntimeObject,
  op: ObjectPhaseOperation,
  { whenPosted }: PhaseSteps
): boolean =>
  whenPosted !== undefined &&
  operations?.post !== undefined &&
  !("mark" in op && !op.mark)

/**
 * Чим починається фаза — єдине місце рішення (ADR-0204): код застосунку до
 * ядра виконується лише після суду права, тож наявний рядок спершу замикають, а
 * новий — допускають. Документ із рухами замикають і без хука: проведеність
 * судять під замком. Так само, коли вхід сам може лишити обов'язкове порожнім
 * або документ проводять окремо: перелік того, чого бракує, рахують від
 * збереженого рядка, а право судять раніше за перелік. Решта фаз іде просто в
 * ядро — воно саме замикає й судить, а окремий крок коштував би їй зайвого
 * оператора.
 */
function gateOf(
  object: RuntimeObject,
  op: ObjectPhaseOperation,
  steps: PhaseSteps,
  participants: readonly Participant[]
): "lock" | "admit" | undefined {
  const coded = participants.some(
    ({ module }) =>
      (steps.beforeWrite === true && module?.beforeWrite !== undefined) ||
      (steps.fillCheck === true && module?.fillCheck !== undefined)
  )
  // Чи є що назвати незаповненим; для зміни документа з рухами це видно з рядка
  // під замком, який вона й так бере.
  const lacking = () =>
    steps.fillCheck === true &&
    (op.action === "create" || op.action === "update"
      ? mayLack(object, op, op.action === "create" && op.postsNext === true)
      : requiresOnPost(object))
  if (op.action === "create") return coded || lacking() ? "admit" : undefined
  return coded || judgesPosted(object, op, steps) || lacking()
    ? "lock"
    : undefined
}

/** Перша дія фази за {@link gateOf}; `undefined` — фаза йде просто в ядро. */
async function admitPhase(
  tx: TransactionHandle,
  object: RuntimeObject,
  op: ObjectPhaseOperation,
  steps: PhaseSteps,
  participants: readonly Participant[],
  run: PhaseRun
): Promise<Admission | undefined> {
  const gate = gateOf(object, op, steps, participants)
  if (gate === undefined) return undefined
  if (gate === "lock") return runLockPhases(tx, object, op, steps, run)
  // Один допуск на всіх учасників: членство творця йде за правом на корінь.
  const scope = scopeOf(object, op)
  await tx.enqueue(
    [
      admissionCall(object, "create", {
        scope: typeof scope === "string" ? scope : null,
      }),
    ],
    writePhase(object, op)
  )
  return { version: null }
}

/**
 * Виклик `<t>_admit`: відмова — помилкою бази, успіх — без даних. `id` — наявний
 * рядок, `scope` — скоуп нового.
 */
export function admissionCall(
  object: RuntimeObject,
  action: "create" | "update" | "read",
  { id = null, scope = null }: { id?: string | null; scope?: string | null }
): Statement {
  const { admit } = object
  // Каталог без функції допуску — від іншої збірки: пропустити крок означало б
  // виконати код застосунку для людини без права.
  if (admit === undefined)
    throw new Error(
      `runtime.admit-missing: ${object.kind}.${object.name} has no admission function in the runtime catalog. ` +
        "Application code runs only after the database admits the person. " +
        "Generate the catalogs and apply the metadata with this version of simetra."
    )
  return {
    text: `SELECT ${ident(admit.schema)}.${ident(admit.name)}($1::text, $2::uuid, $3::uuid)`,
    params: [action, id, scope],
  }
}

/** Ядро замка під контекстом операції. */
function lockTargetOf(
  { operations, lock }: RuntimeObject,
  op: ObjectPhaseOperation
): RuntimeOperationTarget {
  const target = operations?.[op.action]
  // Схема каталогу гарантує функцію поряд з операцією (`runtimeObjectSchema`).
  if (lock === undefined || target === undefined)
    throw new Error("internal: no lock function")
  return { function: lock, context: target.context }
}

/**
 * Версія, з якою фаза йде далі: з носія, коли операція в ланцюгу пакета (замок і
 * повторне відкриття вже записали туди свою), інакше — із замка, а без нього —
 * власна. `null` — фаза цілі позначки без замка.
 */
function versionOf(
  op: ObjectPhaseOperation,
  { ov, chain, role }: PhaseRun,
  admission: Admission | undefined
): number | null | undefined {
  if (ov !== undefined) return ov.next()
  return admission?.version ?? (role === "target" ? null : chain.own(op))
}

/**
 * Виклик `<t>_lock`: звірка — або версія, або поля, а `p_keys` — колонки входу
 * до хука. За ними ядро бачить зміну батька й поле без очікуваного значення.
 */
function lockCallOf(
  { object, target }: Target,
  op: ObjectPhaseOperation,
  version: number | null
): Statement | { error: CommandError } {
  let expected: Record<string, unknown> | null = null
  let keys: string[] | undefined
  if (op.action === "update") {
    const encoded = encodeItem(object, op, draftOf(op))
    if ("error" in encoded) return encoded
    keys = Object.keys(encoded.item)
    if (op.reconciliation === "fields") {
      const base = encodeExpected(object, op)
      if ("error" in base) return base
      expected = base.columns
    }
  }
  return {
    text: `SELECT ${fn(target)}($1::text, $2::uuid, $3::bigint, $4::jsonb, $5::text[]) AS r`,
    params: [
      op.action,
      op.id,
      expected === null && version !== null ? String(version) : null,
      expected === null ? null : JSON.stringify(expected),
      keys === undefined ? null : textArray(keys),
    ],
  }
}

/**
 * Замок рядка з контекстом операції, а для проведеного документа — крок
 * `whenPosted` (проведення «Операції й пакет»). Проведеність — з відповіді
 * замка: прочитана до нього, вона могла б уже змінитися. Операція виду `fields`
 * звіряє в замку поля, решта — версію; дальші кроки беруть версію з його
 * результату. Повертає рядок під замком і його версію — «до» операції.
 */
async function runLockPhases(
  tx: TransactionHandle,
  object: RuntimeObject,
  op: ObjectPhaseOperation,
  steps: PhaseSteps,
  run: PhaseRun
): Promise<Admission> {
  const { ov } = run
  const first = versionOf(op, run, undefined)
  if (first === undefined) tx.abort(withObject(invalid(), object))
  const found = { object, target: lockTargetOf(object, op) }
  const call = lockCallOf(found, op, first)
  if ("error" in call) tx.abort(withObject(call.error, object))
  const row = await kernelPhase(tx, found, op, call, false)
  const lockedVersion = row[object.versionName] as number
  ov?.record(lockedVersion)
  const admission = { version: lockedVersion, row }
  if (!judgesPosted(object, op, steps)) return admission
  if (typeof row.posted !== "boolean") coreAnomaly(tx, object)
  if (row.posted) {
    // Без носія йдуть лише переходи публікації й цілі позначки, а це не
    // документи з рухами.
    if (ov === undefined) throw new Error("internal: posted without versions")
    if (steps.whenPosted === "reopen") await reopenPosted(tx, object, op, ov)
    // Зміну рядка записує лише позначка: операція одна.
    else await runPostingStep(tx, object, op, "unpost", run)
  }
  return admission
}

/** Фаза проведення як крок іншої операції над тим самим рядком. */
const stepOf = (
  op: ObjectPhaseOperation,
  action: "post" | "unpost"
): ObjectPhaseOperation => ({
  action,
  object: op.object,
  id: op.id,
  reconciliation: "version",
})

/**
 * Повторне відкриття для `update`: контекст `unpost` і `reopen` без події, рухи
 * лишаються до проведення. Коли проводить сервер, це борг запуску. Операція
 * далі в пакеті, що скасувала б проведення, — рання відмова: ядро вже не
 * впізнало б проведеного документа, і рухи лишились би.
 */
async function reopenPosted(
  tx: TransactionHandle,
  object: RuntimeObject,
  op: ObjectPhaseOperation,
  ov: OpVersion
): Promise<void> {
  if (op.reposting === "refused") {
    // `object` — явно: відмова без шляху, `withObject` його не додав би.
    tx.abort({
      code: "command.invalid",
      reason: REOPEN_WITHOUT_POST,
      object: refOf(object),
    })
  }
  const reopen = object.operations?.unpost?.reopen
  if (reopen === undefined) tx.abort(withObject(invalid(), object))
  const version = ov.next()
  if (version === undefined) tx.abort(withObject(invalid(), object))
  const reopened = await kernelPhase(
    tx,
    { object, target: reopen },
    stepOf(op, "unpost"),
    {
      text: `SELECT ${fn(reopen)}($1::uuid, $2::bigint) AS r`,
      params: [op.id, String(version)],
    },
    object.signal
  )
  ov.record(reopened[object.versionName] as number)
  if (op.reposting !== "client") ov.owePosting()
}

/**
 * Проведення після `update` проведеного документа чи скасування перед його
 * позначкою: та сама фаза, що й в операції `post` чи `unpost`, — право, рухи,
 * подія. Версію дає носій операції.
 */
async function runPostingStep(
  tx: TransactionHandle,
  object: RuntimeObject,
  op: ObjectPhaseOperation,
  action: "post" | "unpost",
  run: PhaseRun
): Promise<PhaseResult> {
  const target = object.operations?.[action]
  if (target === undefined) tx.abort(withObject(invalid(), object))
  return runObjectPhase(tx, { object, target }, stepOf(op, action), {
    ...run,
    role: "step",
  })
}

/**
 * `ctx.balances` фази проведення: регістр з посилань документа, момент і
 * неподільна пара «контекст фази + виклик» (проведення «Події й читання для
 * контролю»): `ctx.run` події міг змінити контекст, тож його ставимо знову, з
 * порожнім префіксом номера — `contextOf` без префікса.
 */
function balancesOf(
  tx: TransactionHandle,
  found: Target,
  op: PreparedOperation
): NonNullable<HookPhase["balances"]> {
  const { object } = found
  return async (register, options) => {
    const refused = (): never => tx.abort(withObject(invalid(), object))
    const target = balanceTargetOf(tx.state.catalog, object, register)
    if (target === undefined) refused()
    const at =
      options === undefined
        ? undefined
        : isPlainObject(options) &&
            Object.keys(options).every((k) => k === "at")
          ? options.at
          : refused()
    const moment = momentOf(at)
    if (moment === undefined) refused()
    const { rows } = await tx.enqueue(
      [contextOf(found, op), balanceCall(target!, op.id, moment!)],
      writePhase(object, op)
    )
    const decoded = decodeBalanceRows(target!, rows)
    if (decoded === undefined) coreAnomaly(tx, object)
    return decoded
  }
}

/** Рядок ядра видачі: строк дії запису, як його записала база. */
const issueCoreSchema = z.strictObject({ expiresAt: z.string().min(1) })

/**
 * Фаза видачі запрошення (спека запрошень §4): без хуків довідника
 * членства, без декодування рядка каталогу, без запису в набір змін і без
 * сигналу — рядка вона не змінює. Секрет T3 генерує сам; база отримує лише
 * його хеш, а секрет іде тільки в рядок результату `{ secret, expiresAt }`.
 * Сесія з `act` — відмова до ядра: секрет ліг би в контекст агента;
 * `invitation_put` перевіряє те саме ще раз.
 */
async function runIssuePhase(
  tx: TransactionHandle,
  found: Target,
  op: PreparedOperation
): Promise<Record<string, unknown>> {
  const { object, target } = found
  if (tx.actClaim) tx.abort(actForbidden(op.object, "issueInvitation"))
  const secret = newInvitationSecret()
  const call: Statement = {
    text: `SELECT ${fn(target)}($1::uuid, pg_catalog.decode($2, 'hex')) AS r`,
    params: [op.id, await invitationSecretHash(secret)],
  }
  const { rows } = await tx.enqueue(
    [contextOf(found, op), call],
    writePhase(object, op)
  )
  const parsed = coreJson(issueCoreSchema, rows[0]?.r)
  // У журнал аномалії — без відповіді ядра: секрету в ній немає, але й
  // тексту бази журнал не потребує.
  if (parsed === undefined) coreAnomaly(tx, object)
  return { secret, expiresAt: parsed.expiresAt }
}

/**
 * Текст `jsonb` ядра чи функції платформи за схемою; не тієї форми —
 * `undefined`. Одне правило розбору для фаз і для функцій у власній
 * транзакції (`transaction.ts`).
 */
export function coreJson<T>(
  schema: z.ZodType<T>,
  text: unknown
): T | undefined {
  if (typeof text !== "string") return undefined
  try {
    const parsed = schema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** Рядок ядра видачі ключа: id, вид і строк — ключа база не бачить. */
const keyPutSchema = z.strictObject({
  keyId: z.guid(),
  kind: z.enum(PRINCIPAL_KEY_KINDS),
  expiresAt: z.string().min(1),
})

/**
 * Фаза видачі ключа принципала (спека ключів §5.3): як видача запрошення —
 * без хуків, без запису в набір змін і без сигналу, бо рядка «Користувачів»
 * вона не змінює. Ключ T3 генерує сам; база отримує лише його `sha256`, а
 * ключ іде тільки в рядок результату. Вид ключа — постійний при самовидачі,
 * ключ входу інакше — вирішує функція. Сесія з `act` — відмова до ядра;
 * функція перевіряє те саме ще раз.
 */
async function runKeyIssuePhase(
  tx: TransactionHandle,
  found: Target,
  op: PreparedOperation
): Promise<Record<string, unknown>> {
  const { object, target } = found
  if (tx.actClaim) tx.abort(actForbidden(op.object, "issuePrincipalKey"))
  const key = newPrincipalKey()
  const call: Statement = {
    text: `SELECT ${fn(target)}($1::uuid, pg_catalog.decode($2, 'hex')) AS r`,
    params: [op.id, await principalKeyHash(key)],
  }
  const { rows } = await tx.enqueue(
    [contextOf(found, op), call],
    writePhase(object, op)
  )
  const parsed = coreJson(keyPutSchema, rows[0]?.r)
  // У журнал аномалії — без відповіді ядра й без ключа.
  if (parsed === undefined) coreAnomaly(tx, object)
  return {
    keyId: parsed.keyId,
    key,
    kind: parsed.kind,
    expiresAt: parsed.expiresAt,
  }
}

/**
 * Фаза відкликання ключів принципала (спека ключів §5.3): без хуків, без
 * зміни й без сигналу; позиція результату — `null` (`ROWLESS_OPERATIONS`).
 * Без `key` — усі живі ключі принципала. Сесія з `act` — відмова до ядра.
 */
async function runKeyRevokePhase(
  tx: TransactionHandle,
  found: Target,
  op: PreparedOperation & { action: "revokePrincipalKey" }
): Promise<null> {
  const { object, target } = found
  if (tx.actClaim) tx.abort(actForbidden(op.object, op.action))
  const call: Statement = {
    text: `SELECT ${fn(target)}($1::uuid, $2::uuid) AS r`,
    params: [op.id, op.key ?? null],
  }
  const { rows } = await tx.enqueue(
    [contextOf(found, op), call],
    writePhase(object, op)
  )
  // Функція `void`: рівно один рядок відповіді, інше — аномалія.
  if (rows.length !== 1) coreAnomaly(tx, object)
  return null
}

/**
 * Фаза провізії службового користувача (спека принципалів §5.2): без хуків,
 * як видача, — платформна дія, а не запис застосунку. Сесія з `act` — відмова
 * до ядра; функція провізії перевіряє те саме ще раз. Рівень скоупу — рядок
 * учасника після заповнення й зміна `update` довідника членства (рядок
 * існував до команди, Р-ПМ1-9); ядро шле сигнал зміни, тож фаза лічиться
 * сигнальною, як `update`. Глобальний рівень — `null` без зміни й без
 * сигналу: вставлений рядок «Користувачів» актор читати не має права.
 */
async function runProvisionPhase(
  tx: TransactionHandle,
  found: Target,
  op: PreparedOperation & { action: "provisionPrincipal" },
  chain: Chain
): Promise<Record<string, unknown> | null> {
  const { object, target } = found
  if (tx.actClaim) tx.abort(actForbidden(op.object, op.action))
  if (object.membership !== undefined) {
    const call: Statement = {
      text: `SELECT ${fn(target)}($1::uuid, $2::uuid, $3::text, $4::text) AS r`,
      params: [op.id, op.user!, op.kind, op.description],
    }
    const { text, merged } = await callCore(tx, found, op, call, object.signal)
    const saved = unwrapPrevious(tx, found, text)
    const row = await settleRow(tx, object, op, merged, () => saved.row)
    // Провізія версії не звіряє, але рухає її. «До» — з бази: версія носія
    // приховала б зміну рядка, яку між операціями зробив хук.
    chain.platformChanged(
      op,
      saved.previousVersion,
      row.row[object.versionName] as number
    )
    recordChange(tx, object, op, row, "update")
    return row.row
  }
  const call: Statement = {
    text: `SELECT ${fn(target)}($1::uuid, $2::text, $3::text) AS r`,
    params: [op.id, op.kind, op.description],
  }
  const { rows } = await tx.enqueue(
    [contextOf(found, op), call],
    writePhase(object, op)
  )
  // Ядро глобального рівня рядка не повертає: будь-що, крім `NULL`, — аномалія.
  if (rows.length !== 1 || rows[0]!.r !== null) coreAnomaly(tx, object)
  return null
}

/**
 * Відмова платформної дії в сесії з claim `act` (спека запрошень §4, крок 2;
 * спека принципалів §5.2, крок 1): секрет чи службовий користувач лягли б у
 * контекст агента.
 */
export const actForbidden = (
  object: MetadataRef,
  operation: ActRefusedAction
): CommandError => ({
  code: "command.forbidden",
  object: { kind: object.kind, name: object.name },
  operation,
})

/** Фаза відмови запису: оператори сигналу фази мапляться як її запис. */
const writePhase = (object: RuntimeObject, op: RowOperation): RowPhase => ({
  kind: "write",
  object,
  operation: op.action,
})

/**
 * Чи шле ядро фази сигнал — одне правило з генератором ядра
 * (`docs/architecture/realtime.md` «Злиття»): лише сигнальний об'єкт, а
 * створення кореня — лише з творцем. Творця дає той самий факт виду (`rootCreator`), що й функцію гранту
 * в ядрі: `operations.create.root.membership` каталогу рантайму. Без творця
 * актор нового скоупу не бачить, і `invalidate` такого кореня відхилила б
 * політика outbox — фаза сигнальною не є, не лічиться й `invalidate` не дає.
 */
const phaseSignals = (
  object: RuntimeObject,
  creation: RootCreate | undefined
): boolean =>
  object.signal && (creation === undefined || creation.membership !== undefined)

/**
 * Контекст і виклик ядра — неподільна одиниця черги (Рт5): між
 * ними не стане оператор іншої фази. Повертає текст рядка ядра і чи йшла
 * фаза в режимі злиття сигналів (реалтайм «Злиття»); `signals` — чи шле ядро
 * фази сигнал.
 */
async function callCore(
  tx: TransactionHandle,
  { object, target }: Target,
  op: PreparedOperation,
  call: Statement,
  signals: boolean,
  settings?: PhaseSettings,
  membership?: RuntimeObject
): Promise<{ text: string; merged: boolean }> {
  const phase: ErrorPhase = {
    ...writePhase(object, op),
    ...(membership === undefined ? {} : { membership }),
  }
  const core = tx.enqueue(
    [contextOf({ object, target }, op, settings), call],
    phase
  )
  // Лік — одразу за постановкою ядра в чергу, без `await` між ними.
  const { merged, switched } = tx.signalPhase(signals, phase)
  const { rows } = await core
  await switched
  const text = rows[0]?.r
  if (typeof text !== "string") coreAnomaly(tx, object)
  return { text, merged }
}

/** Рядок відповіді ядра: розбір за каталогом і, у режимі злиття, `invalidate`. */
async function settleRow(
  tx: TransactionHandle,
  object: RuntimeObject,
  op: RowOperation,
  merged: boolean,
  parse: () => unknown
): Promise<{ row: Record<string, unknown>; scope: unknown }> {
  const decoded = decodeCoreRow(tx, object, parse)
  if (merged) {
    await tx.invalidate(object, decoded.scope, writePhase(object, op))
  }
  return decoded
}

/** Відповідь бази не тієї форми — аномалія: назовні код, у журнал — подробиці. */
function coreAnomaly(
  tx: TransactionHandle,
  object: ReadTarget,
  cause?: unknown
): never {
  tx.anomaly(
    new Error(
      `core row of ${object.kind}.${object.name} does not match the catalog`,
      { cause }
    )
  )
}

/**
 * Рядок ядра за каталогом: ключ, версія й скоуп мусять бути. Без скоупу —
 * лише рядок членства з результату ядра кореня (`requireScope = false`).
 */
function decodeCoreRow(
  tx: TransactionHandle,
  object: RuntimeObject,
  parse: () => unknown,
  requireScope = true
): { row: Record<string, unknown>; scope: unknown } {
  let row: Record<string, unknown>
  let scope: unknown
  try {
    const raw = parse()
    row = decodeCore(object, raw)
    scope =
      object.scopeColumn === undefined
        ? undefined
        : (raw as Record<string, unknown>)[object.scopeColumn]
  } catch (error) {
    coreAnomaly(tx, object, error)
  }
  if (
    typeof row[object.keyName] !== "string" ||
    typeof row[object.versionName] !== "number" ||
    (requireScope &&
      object.scopeColumn !== undefined &&
      typeof scope !== "string")
  ) {
    coreAnomaly(tx, object)
  }
  return { row, scope }
}

function recordChange(
  tx: TransactionHandle,
  object: RuntimeObject,
  op: RowOperation,
  { row, scope }: { row: Record<string, unknown>; scope: unknown },
  // Операція зміни, коли вона не дія фази: провізія змінює рядок як `update`.
  operation: ObjectOperation = op.action
): Change {
  const change: Change = {
    object: { kind: object.kind, name: object.name },
    ...(object.scopeKindId === undefined
      ? {}
      : { scopeKind: object.scopeKindId }),
    ...(typeof scope === "string" ? { scope } : {}),
    id: row[object.keyName] as string,
    version: row[object.versionName] as number,
    operation,
  }
  tx.changes.push(change)
  return change
}
