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
  type ActRefusedAction,
  type Change,
  type CommandContext,
  type CommandError,
  type ErrorPathKind,
  type Draft,
  type MetadataRef,
  type ObjectModule,
  type ObjectOperation,
  type PhaseSteps,
  type Operation,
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
import {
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
} from "./read"
import { MARK_TARGET_UNKNOWN, SAVE_SHAPE_MISMATCH } from "./call-scope"
import type { TransactionHandle } from "./db-transaction"
import type { Statement } from "./transaction"
import { checkNumberPrefix } from "./number-prefix"
import { encodeItem, type RowOperation } from "./values"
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

/** Операція до фактів пакета, яких ще не видно з неї самої. */
type PreparedFacts = RowOperation & {
  id: string
  memberId?: string
  /**
   * Вид звірки (`docs/architecture/posting.md` «Операції й пакет»): факт, який
   * обчислює лише `prepareInput`.
   */
  reconciliation: Reconciliation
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

/** `create` кореня скоупу; `undefined` — звичайна операція. */
function rootCreateOf(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  op: RowOperation
): RootCreate | undefined {
  const root =
    op.action === "create" ? object.operations?.create?.root : undefined
  if (root === undefined) return undefined
  return {
    // Схема каталогу гарантує, що об'єкт є (`runtimeCatalogSchema`).
    membership:
      root.membership === undefined
        ? undefined
        : catalog.objects.find((o) => o.id === root.membership),
  }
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
function schemaRefusal(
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
function tabularOverLimit(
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
  // Без типового значення: пропущений виклик мовчки зробив би об'єкт з
  // `beforeWrite` об'єктом виду `fields` (пропуск звірки версії).
  limits: InputLimits & {
    objectModules: Readonly<Record<string, ObjectModule<object>>>
  },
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
        op.action === "update" &&
        op.expectedValues !== undefined &&
        limits.objectModules[`${found.object.kind}.${found.object.name}`]
          ?.beforeWrite === undefined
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
    }
    return prepared
  })
  return prepared.map((op, i): PreparedInput => {
    if (op.action !== "update") return op
    const later = prepared.flatMap((next, j) =>
      j > i && next.action !== "write" && keys[j] === keys[i] ? [next] : []
    )
    return { ...op, reposting: repostingOf(later) }
  })
}

/**
 * {@link Reposting} за пізнішими операціями того самого ключа. Вирішує перша, що
 * змінює проведення; зняття позначки його не чіпає, тож іде нарівні з
 * відсутньою операцією.
 */
function repostingOf(later: readonly RowOperation[]): Reposting {
  const next = later.find(
    (op) =>
      op.action === "post" ||
      op.action === "unpost" ||
      (op.action === "markDeletion" && op.mark)
  )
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
type PhaseCall = Statement & Pick<PhaseSettings, "documentDay">

/**
 * Виклик функції ядра фази зі зв'язаними параметрами. CAS за полями — лише
 * для `reconciliation: "fields"` (спека П4 §6.9 «Хуки й CAS за полями»): хук `beforeWrite`
 * виконується до замка рядка й може читати застарілий стан чи дописати в
 * чернетку поле без бази, тож для такого об'єкта ядру йде `NULL` і
 * перевіряється версія — суворіше, без тихого перезапису. `version` — з
 * носія версій, `null` — лише в `create` і фазі цілі позначки. День документа
 * береться з чернетки після хука: хук міг поставити, змінити чи прибрати дату.
 */
function callOf(
  { object, target }: Target,
  op: PreparedOperation,
  draft: Draft<object>,
  version: number | null
): PhaseCall | { error: CommandError } {
  const byFields = op.reconciliation === "fields"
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
      }
    case "delete":
    case "publish":
    case "unpublish":
      return {
        text: `SELECT ${fn(target)}($1::uuid, $2::bigint) AS r`,
        params: [op.id, String(version)],
      }
    // Видачу виконує окрема фаза (`runIssuePhase`): сюди вона не
    // доходить.
    case "issueInvitation":
      throw new Error("internal: issueInvitation outside its phase")
    // Фази проведення — `runPostingPhase`.
    case "post":
    case "unpost":
      throw new Error("internal: posting phases run in runPostingPhase")
    // Провізію виконує окрема фаза (`runProvisionPhase`): сюди вона не доходить.
    case "provisionPrincipal":
      throw new Error("internal: provisionPrincipal outside its phase")
    // Ключі виконують окремі фази (`runKeyIssuePhase`, `runKeyRevokePhase`).
    case "issuePrincipalKey":
    case "revokePrincipalKey":
      throw new Error(`internal: ${op.action} outside its phase`)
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
  version: number | undefined
): Promise<void> {
  if (op.action !== "update" || op.tabularSections === undefined) return
  const { object } = found
  if (version === undefined) tx.abort(withObject(invalid(), object))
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

/** Фаза `ctx.run`: той самий вхід, що й у команди, — копія й перевірка. */
async function runNested(
  tx: TransactionHandle,
  operation: unknown
): Promise<Record<string, unknown> | null> {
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
  if (op.action === "write") return (await runRecordSetPhase(tx, op)).row
  // Ключі — лише верхній рівень `run` (спека ключів §5.3): ключ не йде в код
  // хука, а виняток хука платформа журналює.
  if (op.action === "issuePrincipalKey" || op.action === "revokePrincipalKey") {
    tx.abort({
      ...invalid("action", "structural"),
      object: { kind: op.object.kind, name: op.object.name },
    })
  }
  // `ctx.run` завжди суворий: опція виклику `run` його не вимикає. Носій
  // версій — свій: ланцюг вкладеного запуску зовнішнього не живить.
  const { row } = await runPhase(tx, op, false, new Chain())
  // Хук отримує лише рядок: версія «до» є тільки в результаті команди.
  return row
}

/** Модуль об'єкта, коли операція піднімає подію запису. */
function moduleOf(
  tx: TransactionHandle,
  object: RuntimeObject,
  op: RowOperation
): ObjectModule<object> | undefined {
  return stepsOf(op.action)?.event === "write"
    ? tx.state.objectModules[`${object.kind}.${object.name}`]
    : undefined
}

/** Кроки операції; `undefined` — рядка об'єкта вона не пише. */
const stepsOf = (action: ObjectOperation): PhaseSteps | undefined =>
  PHASE_STEPS[action]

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
  runNested: (operation) => runNested(tx, operation),
})

/** `beforeWrite` фази й перевірка повернутої чернетки. */
async function beforeWrite(
  tx: TransactionHandle,
  phase: HookPhase,
  module: ObjectModule<object> | undefined,
  draft: Draft<object>,
  root?: RuntimeObject
): Promise<Draft<object>> {
  if (module?.beforeWrite === undefined) return draft
  const hook = module.beforeWrite.bind(module)
  const returned: unknown = await callHook(tx, phase, (ctx) =>
    hook({ ctx, draft })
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

/** `onWrite` фази над копією рядка: зміна копії не змінює результату. */
async function onWrite(
  tx: TransactionHandle,
  phase: HookPhase,
  module: ObjectModule<object> | undefined,
  row: Record<string, unknown>
): Promise<void> {
  if (module?.onWrite === undefined) return
  const hook = module.onWrite.bind(module)
  await callHook(tx, phase, (ctx) => hook({ ctx, row: structuredClone(row) }))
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
  // Лік усього переліку — одним кроком і до першої фази: паралельні `ctx.run`
  // дістали той самий залишок, тож межу функції пройшов би кожен.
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
 * One phase: `beforeWrite`, the command context and the core call as one
 * queue unit, the row decoded before `COMMIT`, then `onWrite`. Повертає
 * рядок фази за логічними іменами й версії рядка до операції та після неї.
 */
export async function runPhase(
  tx: TransactionHandle,
  op: PreparedOperation,
  fullTabularArrays = false,
  // Носій версій запуску (проведення «Операції й пакет»): `attempt` дає свій на
  // спробу, `ctx.run` — свій на вкладений запуск.
  chain = new Chain(),
  // `target` — фаза цілі позначки. Лише вона йде без версії: рядок уже замкнув
  // перелік у цій транзакції, а версію «до» повертає ядро. Вдруге позначка від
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
  const { object } = found
  // `delete`, `publish`, `unpublish` поза згорткою: версія — власна.
  const chained = role === "operation" && inChain(op.action)
  const ov = chained ? OpVersion.begin(chain, op) : undefined
  if (chained && ov === undefined) {
    tx.abort(withObject(invalid("expectedVersion", "structural"), object))
  }
  const creation = rootCreateOf(tx.state.catalog, object, op)
  if (creation !== undefined) {
    return runRootPhase(tx, found, op, creation, ov, ordinal)
  }
  if (op.action === "post" || op.action === "unpost") {
    return runPostingPhase(tx, found, op, ov!, ordinal)
  }
  // До замка: `update` перепровів би документ зсередини його ж проведення.
  // `object` — явно: відмова без шляху, `withObject` його не додав би.
  if (op.action === "update" && isPosting(tx, keyOf(op))) {
    tx.abort({
      code: "command.invalid",
      reason: POSTING_IN_PROGRESS,
      object: refOf(object),
    })
  }
  const step = lockStepOf(object, op)
  const locked =
    step === undefined
      ? undefined
      : await runLockPhases(tx, found, step, op, ov!, ordinal)
  const next = ov === undefined ? chain.own(op) : ov.next()
  if (!fullTabularArrays) await checkTabularRows(tx, found, op, next)
  // `create` версії не має, навіть коли ключ уже є в носії пакета.
  const version = op.action === "create" || role === "target" ? null : next
  if (version === undefined) {
    throw new Error("internal: phase without an effective version")
  }
  // Подію визначає операція: `delete` хуків не викликає.
  const module = moduleOf(tx, object, op)
  const phase = phaseOf(tx, object, op, ordinal)
  // Контекст фази ставиться після хука «до» (Рт5): фаза його `ctx.run`
  // ставить свій раніше.
  const draft = await beforeWrite(tx, phase, module, draftOf(op))
  const built = callOf(found, op, draft, version)
  if ("error" in built) tx.abort(built.error)
  const { documentDay, ...call } = built
  const { text, merged } = await callCore(tx, found, op, call, object.signal, {
    numberPrefix: draft.numberPrefix,
    documentDay,
  })
  // Форму відповіді визначають лише аргументи виклику (`callOf`): `save` —
  // `p_expected_values`, позначка — `NULL` у версії.
  const saved =
    op.reconciliation === "fields" || role === "target"
      ? unwrapPrevious(tx, found, text)
      : undefined
  const row = decodeCoreRow(tx, object, () =>
    saved === undefined ? (JSON.parse(text) as unknown) : saved.row
  )
  const written = row.row[object.versionName] as number
  ov?.record(written)
  if (role === "target") {
    chain.platformChanged(op, saved!.previousVersion, written)
  }
  if (merged) await tx.invalidate(object, row.scope, writePhase(object, op))
  const change = recordChange(tx, object, op, row)
  await onWrite(tx, phase, module, row.row)
  if (op.action === "markDeletion" && role === "operation") {
    await runTargetPhases(tx, found, op, chain)
  }
  // «До» — версія під замком першої фази (`docs/architecture/posting.md`
  // «Версія «до»»): у документа це замок, бо `save` бачить уже версію після
  // повторного відкриття.
  const previousVersion =
    locked ?? (saved === undefined ? version : saved.previousVersion)
  if (op.reposting === "now" && ov!.takeOwedPosting()) {
    // Від замка до `COMMIT` рядок тримає ця транзакція, тож змінити його міг лише
    // її хук: проведення йде від останньої власної зміни, а не від `save`.
    const last = tx.changes.filter((c) => sameRow(c, change)).at(-1)!
    ov!.record(last.version)
    // Після зміни хука рядки `save` могли застаріти, а версія відповіді свіжа:
    // повний масив, складений з них, мовчки перекрив би цю зміну.
    const { tabularSections } = last === change ? row.row : {}
    const reposted = await repost(tx, found, op, ov!, ordinal)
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

/** Ядро фази над одним ключем: `(p_id, p_expected_version)`, рядок результату. */
async function kernelPhase(
  tx: TransactionHandle,
  found: Target,
  op: PreparedOperation,
  version: number | null,
  signals: boolean
): Promise<{ row: Record<string, unknown>; scope: unknown }> {
  const { object } = found
  const call: Statement = {
    text: `SELECT ${fn(found.target)}($1::uuid, $2::bigint) AS r`,
    params: [op.id, version === null ? null : String(version)],
  }
  const { text, merged } = await callCore(tx, found, op, call, signals)
  const decoded = decodeCoreRow(tx, object, () => JSON.parse(text) as unknown)
  if (merged) {
    await tx.invalidate(object, decoded.scope, writePhase(object, op))
  }
  return decoded
}

/** Крок операції над проведеним рядком: після замка, до її власної фази. */
type PostedStep = (
  tx: TransactionHandle,
  found: Target,
  ov: OpVersion,
  ordinal: number
) => Promise<void>

/** Крок замка операції: ядро й те, що йде далі, коли рядок проведений. */
interface LockStep {
  lock: RuntimeOperationTarget
  whenPosted: PostedStep
}

/**
 * Крок замка операції, якщо він у неї є. Зняття позначки його не має:
 * проведення воно не чіпає (`docs/architecture/posting.md` «Операції й пакет»).
 */
function lockStepOf(
  { operations }: RuntimeObject,
  op: PreparedOperation
): LockStep | undefined {
  const step = (
    lock: RuntimeOperationTarget | undefined,
    whenPosted: PostedStep
  ) => (lock === undefined ? undefined : { lock, whenPosted })
  if (op.action === "update")
    return step(operations?.update?.lock, (tx, found, ov) =>
      reopenPosted(tx, found, op, ov)
    )
  if (op.action === "markDeletion" && op.mark)
    return step(operations?.markDeletion?.lock, (tx, found, ov, ordinal) =>
      unpostPosted(tx, found, op, ov, ordinal)
    )
  return undefined
}

/**
 * Фаза замка документа (проведення «Операції й пакет»): замок з контекстом
 * операції, а для проведеного рядка — її крок. Проведеність — з відповіді
 * замка: прочитана до нього, вона могла б уже змінитися. Версію кожної фази дає
 * носій: замок — власну чи ефективну (операція виду `fields` версії не
 * звіряє), дальший крок — з результату замка. Повертає версію рядка під
 * замком — «до» операції.
 */
async function runLockPhases(
  tx: TransactionHandle,
  found: Target,
  { lock, whenPosted }: LockStep,
  op: PreparedOperation,
  ov: OpVersion,
  ordinal: number
): Promise<number> {
  const { object } = found
  const first = ov.next()
  if (first === undefined) tx.abort(withObject(invalid(), object))
  const locked = await kernelPhase(
    tx,
    { object, target: lock },
    op,
    op.reconciliation === "fields" ? null : first,
    false
  )
  const lockedVersion = locked.row[object.versionName] as number
  ov.record(lockedVersion)
  const posted = locked.row.posted
  if (typeof posted !== "boolean") coreAnomaly(tx, object)
  if (posted) await whenPosted(tx, found, ov, ordinal)
  return lockedVersion
}

/** Фаза проведення як крок іншої операції над тим самим рядком. */
const stepOf = (
  op: PreparedOperation,
  action: "post" | "unpost"
): PreparedOperation => ({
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
  { object }: Target,
  op: Extract<PreparedOperation, { action: "update" }>,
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
    version,
    object.signal
  )
  ov.record(reopened.row[object.versionName] as number)
  if (op.reposting !== "client") ov.owePosting()
}

/**
 * Проведення після `update` проведеного документа: та сама фаза, що й в операції
 * `post`, — право, рухи, `posting`. Версію дає носій.
 */
async function repost(
  tx: TransactionHandle,
  { object }: Target,
  op: PreparedOperation,
  ov: OpVersion,
  ordinal: number
): Promise<PhaseResult> {
  const target = object.operations?.post
  if (target === undefined) tx.abort(withObject(invalid(), object))
  return runPostingPhase(
    tx,
    { object, target },
    stepOf(op, "post"),
    ov,
    ordinal,
    "step"
  )
}

/**
 * Скасування проведення для позначки видалення: та сама фаза, що й в операції
 * `unpost`, — право, рухи, `undoPosting`. Зміну рядка записує лише позначка:
 * операція одна.
 */
async function unpostPosted(
  tx: TransactionHandle,
  { object }: Target,
  op: PreparedOperation,
  ov: OpVersion,
  ordinal: number
): Promise<void> {
  const target = object.operations?.unpost
  if (target === undefined) tx.abort(withObject(invalid(), object))
  await runPostingPhase(
    tx,
    { object, target },
    stepOf(op, "unpost"),
    ov,
    ordinal,
    "step"
  )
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

/**
 * Фази `post` і `unpost`: ядро з каталогу (`operations.post`/`unpost`, інакше
 * `targetOf` уже відмовив до бази), версія з носія, потім подія `posting` чи
 * `undoPosting` над копією рядка (ознаку проведеності ставить ядро до події).
 * `step` — фаза всередині іншої операції: набір змін має один запис на
 * операцію, і його додає її власна фаза.
 */
async function runPostingPhase(
  tx: TransactionHandle,
  found: Target,
  op: PreparedOperation,
  ov: OpVersion,
  ordinal: number,
  role: "operation" | "step" = "operation"
): Promise<PhaseResult> {
  const { object } = found
  const version = ov.next()
  if (version === undefined) tx.abort(withObject(invalid(), object))
  const decoded = await kernelPhase(tx, found, op, version, object.signal)
  const written = decoded.row[object.versionName] as number
  ov.record(written)
  if (role === "operation") recordChange(tx, object, op, decoded)
  const event = stepsOf(op.action)?.event
  const module = tx.state.objectModules[`${object.kind}.${object.name}`]
  const hook =
    event === "posting" || event === "undoPosting"
      ? module?.[event]?.bind(module)
      : undefined
  if (hook !== undefined) {
    const phase = {
      ...phaseOf(tx, object, op, ordinal),
      balances: balancesOf(tx, found, op),
    }
    const run = () =>
      callHook(tx, phase, (ctx) =>
        hook({ ctx, row: structuredClone(decoded.row) })
      )
    await (event === "posting" ? inPosting(keyOf(op), run) : run())
  }
  return {
    row: decoded.row,
    previousVersion: version,
    writtenVersion: written,
  }
}

/**
 * Створення тенанта (спека П4 §6.13): `beforeWrite` кореня →
 * `beforeWrite` довідника членства над `{ values: creatorMember }` → повторна
 * перевірка обох чернеток → контекст кореня й ядро `<корінь>_create_root`
 * однією одиницею черги → `onWrite` кореня → `onWrite` членства. Набір змін —
 * один запис фази кореня, результат — рядок кореня.
 */
async function runRootPhase(
  tx: TransactionHandle,
  found: Target,
  op: PreparedOperation,
  { membership }: RootCreate,
  ov: OpVersion | undefined,
  ordinal: number
): Promise<PhaseResult> {
  const { object, target } = found
  if (op.action !== "create") throw new Error("internal: root phase")
  const module = moduleOf(tx, object, op)
  const phase = phaseOf(tx, object, op, ordinal)
  const draft = await beforeWrite(tx, phase, module, draftOf(op))
  let member:
    | {
        object: RuntimeObject
        module: ObjectModule<object> | undefined
        phase: HookPhase
        draft: Draft<object>
      }
    | undefined
  if (membership !== undefined) {
    if (op.memberId === undefined) throw new Error("internal: member id")
    const memberOp: PreparedOperation = {
      action: "create",
      object: { kind: membership.kind, name: membership.name },
      id: op.memberId,
      values: op.creatorMember ?? {},
      reconciliation: "version",
    }
    const memberModule = moduleOf(tx, membership, memberOp)
    const memberPhase = phaseOf(tx, membership, memberOp, ordinal)
    member = {
      object: membership,
      module: memberModule,
      phase: memberPhase,
      draft: await beforeWrite(
        tx,
        memberPhase,
        memberModule,
        draftOf(memberOp),
        object
      ),
    }
  }
  // Повторна перевірка обох чернеток: хук міг повернути ТЧ. Відмова
  // членства — теж шлях `creatorMember` операції кореня.
  const abort: (error: CommandError) => never = (error) =>
    tx.abort(withObject(error, object))
  if (draft.tabularSections !== undefined)
    abort(invalid("tabularSections", "structural"))
  let memberColumns: Record<string, unknown> | undefined
  if (member !== undefined) {
    // Префікс учасника-творця `checkDraft` відмовляє ще в `beforeWrite`.
    if (member.draft.tabularSections !== undefined)
      abort(invalid(MEMBER, "structural"))
    const encoded = encodeMember(member.object, member.draft.values ?? {})
    if ("error" in encoded) abort(encoded.error)
    memberColumns = encoded.columns
  }
  const encoded = encodeItem(object, op, draft)
  if ("error" in encoded) abort(encoded.error)
  const call: Statement = {
    text: `SELECT ${fn(target)}($1::jsonb, $2::jsonb, $3::uuid) AS r`,
    params: [
      JSON.stringify(encoded.item),
      // Вид без творця: обидва аргументи членства — `NULL` (спека П4 §6.13).
      memberColumns === undefined ? null : JSON.stringify(memberColumns),
      op.memberId ?? null,
    ],
  }
  const { text, merged } = await callCore(
    tx,
    found,
    op,
    call,
    phaseSignals(object, membership),
    {
      numberPrefix: draft.numberPrefix,
      documentDay: encoded.documentDay,
    },
    membership
  )
  let result: unknown
  const rootRow = decodeCoreRow(tx, object, () => {
    result = JSON.parse(text)
    if (!isPlainObject(result)) throw new Error("root core result")
    return result.root
  })
  if (merged) {
    await tx.invalidate(object, rootRow.scope, writePhase(object, op))
  }
  const written = rootRow.row[object.versionName] as number
  ov?.record(written)
  recordChange(tx, object, op, rootRow)
  let memberRow: Record<string, unknown> | undefined
  if (member !== undefined) {
    const { object: memberObject } = member
    // Рядок членства, невидимий творцю після гранту, ядро віддає формою
    // `{ключ, версія}` без скоупу (спека П4 §6.13); у набір змін він не йде,
    // тож скоуп тут не потрібен — лише в цьому шляху.
    memberRow = decodeCoreRow(
      tx,
      memberObject,
      () => (result as Record<string, unknown>).member,
      false
    ).row
  } else if ((result as Record<string, unknown>).member !== null) {
    coreAnomaly(tx, object)
  }
  await onWrite(tx, phase, module, rootRow.row)
  if (member !== undefined) {
    await onWrite(tx, member.phase, member.module, memberRow!)
  }
  return { row: rootRow.row, previousVersion: null, writtenVersion: written }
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
    const row = decodeCoreRow(tx, object, () => saved.row)
    if (merged) await tx.invalidate(object, row.scope, writePhase(object, op))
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
 * Чи шле ядро фази створення кореня сигнал — одне правило з генератором ядра
 * (`docs/architecture/realtime.md` «Злиття»): лише сигнальний об'єкт і лише з
 * творцем. Творця дає той самий факт виду (`rootCreator`), що й функцію гранту
 * в ядрі: `operations.create.root.membership` каталогу рантайму. Без творця
 * актор нового скоупу не бачить, і `invalidate` такого кореня відхилила б
 * політика outbox — фаза сигнальною не є, не лічиться й `invalidate` не дає.
 */
const phaseSignals = (
  object: RuntimeObject,
  membership: RuntimeObject | undefined
): boolean => object.signal && membership !== undefined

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
