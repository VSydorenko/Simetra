import {
  PLATFORM_SCHEMA,
  CURRENT_USER_FUNCTION_NAME,
  INVITATION_ACCEPT_FUNCTION_NAME,
  PRINCIPAL_ENROLL_FUNCTION_NAME,
  ROW_VERSION_EPOCH_FUNCTION_NAME,
  STORAGE_ERRORS,
  STORAGE_FUNCTIONS,
  type CommandError,
  type CommandResult,
  type ObjectModule,
  type ReportModule,
  type RunOperationResult,
  type RuntimeCatalog,
  type SessionClaims,
  CommandFailure,
  isActRefused,
  isPlainObject,
  serviceClaimsRefusal,
  sessionClaimsSchema,
  versionEpochSchema,
} from "simetra/model"
import { outsideCommand, rejectNested } from "./hook-context"
import {
  currentCall,
  noteSentClaims,
  inPacket,
  type CallJournal,
} from "./call-scope"
import { Chain, factsOf } from "./batch-version"
import type { CallLimit } from "./call-limit"
import type { TransactionHandle } from "./db-transaction"
import {
  actForbidden,
  coreJson,
  prepareInput,
  runPhase,
  runRecordSetPhase,
  type PreparedInput,
} from "./phase"
import type { CommandDatabase } from "./port"
import {
  INTERNAL,
  inTransaction,
  statement,
  valueOrThrow,
} from "./db-transaction"
import { ident } from "./read"
import { z } from "zod"

/** One bound statement of the transaction. */
export interface Statement {
  text: string
  params: (string | null)[]
}

/** What a created runtime holds; every command reads it. */
export interface RuntimeState {
  database: CommandDatabase
  catalog: RuntimeCatalog
  objectModules: Readonly<Record<string, ObjectModule<object>>>
  /**
   * The modules of the reports, keyed `"Report.<name>"`; `undefined` — a host
   * without application code, which computes no field of a report.
   */
  reportModules: Readonly<Record<string, ReportModule>> | undefined
  defer: ((work: Promise<unknown>) => void) | undefined
  maxAttempts: number
  maxDepth: number
  /** Operations of a `run` batch, ≤ `BATCH_MAX`; `ctx.run` phases are not counted. */
  maxBatch: number
  /** Rows of one tabular section of an operation, `run` and `ctx.run` alike. */
  maxTabularLines: number
  /**
   * `statement_timeout` ceiling of a server read statement, ms; `ctx.read`
   * sets none (`docs/architecture/data-read.md` «Транзакція й пакет»).
   */
  readTimeout: number
  /**
   * Time budget of one server read transaction, all its parts, ms
   * (`docs/architecture/data-read.md` «Транзакція й пакет»).
   */
  readBudgetMs: number
  /**
   * The request roles of reads by session kind: `user` `undefined` — the
   * fallback path (§6.11).
   */
  readRoles: { user?: string; anonymous: string }
  /** Time budget of one `run` call with its retries, ms (`docs/architecture/server-command.md` «Час»). */
  budgetMs: number
  /** Time budget of one `trial` transaction, ms. */
  trialBudgetMs: number
  /** The limit of simultaneous `trial` calls of one user. */
  trialLimit: CallLimit
  /** `lock_timeout` of a command transaction, ms. */
  lockTimeoutMs: number
  /**
   * Signal phases of a command transaction, `ctx.run` included, after which the
   * rest of the transaction runs in signal merge mode
   * (`docs/architecture/realtime.md` «Злиття»).
   */
  signalMergeThreshold: number
}

/**
 * The row version epoch of the database (`docs/architecture/data-read.md`
 * «Умовне читання й епоха версій»): the one statement of a read transaction and
 * of a command transaction alike.
 */
export const EPOCH = statement(
  `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(ROW_VERSION_EPOCH_FUNCTION_NAME)}() AS epoch`
)

/**
 * The epoch from the rows of {@link EPOCH}: 64 hex or `null` (the database
 * has no epoch); any other answer throws — an anomaly.
 */
export function epochOf(
  rows: readonly Record<string, unknown>[]
): string | null {
  const epoch = rows[0]?.epoch
  if (rows.length === 1 && epoch === null) return null
  const parsed = versionEpochSchema.safeParse(epoch)
  if (rows.length !== 1 || !parsed.success) {
    throw new Error("row version epoch is not 64 hex")
  }
  return parsed.data
}

/** `current_user_id()` of the session claims: the command and `authorizeChannels` alike. */
export const CURRENT_USER = statement(
  `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(CURRENT_USER_FUNCTION_NAME)}() AS user_id`
)

/** The user of {@link CURRENT_USER}, before any code of the application runs. */
export async function currentUser(tx: TransactionHandle): Promise<string> {
  const { rows } = await tx.send(CURRENT_USER)
  const user = rows[0]?.user_id
  if (user == null) tx.abort({ code: "command.unauthenticated" })
  if (typeof user !== "string") tx.anomaly(new Error("user id is not text"))
  return user
}

/**
 * Вкладення файлу в спробі `attachFile`: запис про розмір і тип
 * (`file_attach`) до фази `create` і перевірка, що його забрав тригер.
 */
export interface AttachStep {
  /** Id об'єкта каталогу зі `storage`. */
  object: string
  id: string
  size: number
  type: string
}

const ATTACH_TEXT = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(STORAGE_FUNCTIONS.attach)}($1::uuid, $2::uuid, $3::bigint, $4::text)`
const PENDING_LEFT = statement(
  `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(STORAGE_FUNCTIONS.pendingLeft)}() AS pending`
)

/** Зафіксована спроба команди: результат і дії після `COMMIT`. */
interface Attempted {
  result: CommandResult
  afterCommit: (() => unknown)[]
}

/**
 * Кроки 4–7 транзакції команди (спека П4 §6.5); 1–3, `COMMIT` і повтор —
 * оболонка. Тіло виконується на кожну спробу: операції — копія знімка входу,
 * тож ні викликач, ні невдала спроба не змінюють того, що виконує наступна.
 */
async function commandTransaction(
  state: RuntimeState,
  claims: ClaimsText,
  act: { sub: string } | undefined,
  snapshot: readonly PreparedInput[],
  fullTabularArrays: boolean,
  attach?: AttachStep,
  versionEpoch?: string
) {
  const actClaim = hasActClaim(claims)
  return inTransaction(
    state,
    "write",
    { claims, role: "command" },
    async (tx: TransactionHandle): Promise<Attempted> => {
      const ops = structuredClone(snapshot)
      tx.act = act
      tx.actClaim = actClaim
      // Без дійсного користувача — жодної фази (Рт8).
      tx.user = await currentUser(tx)
      if (attach !== undefined) {
        // Роль сховища — лише на цей оператор (Р17): фаза `create` і хуки
        // виконуються під роллю команд. Відмова закриває чергу, і далі йде
        // лише `ROLLBACK`.
        await tx.asRole("files")
        await tx.send(
          statement(
            ATTACH_TEXT,
            attach.object,
            attach.id,
            String(attach.size),
            attach.type
          )
        )
        await tx.asRole("command")
      }
      // Носій версій пакета — на спробу: повтор починає з порожнього.
      const chain = new Chain()
      const operations: RunOperationResult[] = []
      for (const [index, op] of ops.entries()) {
        const { row, previousVersion, writtenVersion } =
          op.action === "write"
            ? await runRecordSetPhase(tx, op, index)
            : await runPhase(tx, op, fullTabularArrays, chain)
        operations.push({ row, previousVersion, writtenVersion })
      }
      if (attach !== undefined) {
        // Запис, який не забрав тригер вкладення, означає, що `create` не
        // вставив рядок цього файлу: відкат, а не зафіксований облік без рядка.
        await tx.asRole("files")
        const { rows: left } = await tx.send(PENDING_LEFT)
        await tx.asRole("command")
        if (left[0]?.pending === "t") {
          tx.abort({
            code: "command.rejected",
            reason: `storage.${STORAGE_ERRORS.attachInvalid}`,
          })
        }
        if (left[0]?.pending !== "f") {
          tx.anomaly(new Error("storage_pending_left answered no boolean"))
        }
      }
      // Епоха — після записів команди, у її транзакції: скидання епохи бере
      // `LOCK … IN SHARE MODE` на таблиці видів і чекає `COMMIT` цієї
      // транзакції, тож версії результату належать саме прочитаній епосі
      // (`client-write.md` «Спроба й write-back», «Версія рядка»). Прочитана до записів, вона могла б змінитися між
      // оператором і записом.
      const { rows: epochRows } = await tx.send(EPOCH)
      let read: string | null = null
      try {
        read = epochOf(epochRows)
      } catch (error) {
        tx.anomaly(error)
      }
      // Без епохи результат не має законної форми (схема передачі `run`
      // вимагає 64 hex), а `NULL` функція дає лише на репліці й до
      // застосування — там команда не пише. Відкат до `COMMIT`: відповідь
      // клієнтові мусить збігатися з долею транзакції.
      if (read === null) tx.anomaly(new Error("row version epoch is missing"))
      // Рівний номер іншої епохи нічого не доводить: після відновлення бази
      // він може належати чужому запису. Судить власна версія операцій входу, а
      // не дія: версії, які T3 читає сам (ланцюг пакета, цілі позначки),
      // належать прочитаній епосі. Звірка — тут, після всіх фаз,
      // бо відмова мусить відкотити вже виконані фази; `currentVersion` немає,
      // бо номер бази викликачеві не порівнянний. Запис регістра версії не має,
      // тож підставою відмови не буває.
      if (versionEpoch !== undefined && versionEpoch !== read) {
        const versioned = snapshot.find(
          (op) => op.action !== "write" && factsOf(op).ownVersion
        )
        if (versioned !== undefined) {
          tx.abort({
            code: "command.conflict",
            reason: "version",
            object: versioned.object,
          })
        }
      }
      return {
        result: {
          operations,
          changes: tx.changes,
          epoch: read,
        },
        afterCommit: tx.afterCommit,
      }
    }
  )
}

/**
 * Runs `afterCommit` actions in order; a failing action goes to the journal
 * and the next one still runs.
 */
export async function runAfterCommit(
  actions: readonly (() => unknown)[],
  journal: CallJournal
): Promise<void> {
  for (const action of actions) {
    try {
      await action()
    } catch (error) {
      journal.write({ name: "runtime.after-commit-error", error })
    }
  }
}

/** Результат спроб: відмова — кидком, успіх — після `afterCommit`. */
async function settleOutcome(
  state: RuntimeState,
  attempted: Attempted
): Promise<CommandResult> {
  const { result, afterCommit } = attempted
  if (afterCommit.length > 0) {
    // Дія може завершитись після пакета виклику (`defer`): її записи — окремий
    // пакет того самого виклику, доставлений, коли дія завершилась (§5.2).
    const journal = currentCall().packet()
    // Поза сховищем: команда, яку запускає дія, не вкладена. Областю виклику
    // на час дії є її власний пакет, а не пакет виклику, що може бути вже
    // доставлений: зловживання `ctx` у дії йде в цей пакет (Р-Ж2-13); виклик
    // рантайму з дії створює власну область.
    const chain = outsideCommand(() =>
      inPacket(journal, () => runAfterCommit(afterCommit, journal))
    ).finally(() => journal.deliver())
    if (state.defer === undefined) {
      await chain
    } else {
      try {
        state.defer(chain)
      } catch (error) {
        journal.write({ name: "runtime.after-commit-error", error })
      }
    }
  }
  return result
}

/**
 * Чи несуть claims ключ `act` — та сама умова, що в SQL видачі й прийняття
 * (`claims ? 'act'`): за серіалізованим текстом, який отримає база. Функція
 * тотальна: її кличуть і поза `try` спроби, а `JSON.stringify` нетипізованої
 * сесії дає `undefined`. Нерозбірні claims — як з `act` (fail-closed): ознака
 * лише забороняє видачу.
 */
export function hasActClaim(claims: string | undefined): boolean {
  try {
    const parsed: unknown = JSON.parse(claims as string)
    return isPlainObject(parsed) && Object.hasOwn(parsed, "act")
  } catch {
    return true
  }
}

const UNAUTHENTICATED: CommandError = { code: "command.unauthenticated" }

declare const CLAIMS_BRAND: unique symbol

/**
 * Claims text that only the T3 serializer produces (`claimsText`,
 * `NO_CLAIMS`): every statement that sets the session claims accepts only
 * this type, so a claims text built past the serializer is a type error.
 */
// Правило «один серіалізатор» тримає компілятор на приймачах, а не
// пошук форми виклику: обгортка чи інше ім'я параметра його не обійдуть.
export type ClaimsText = string & { readonly [CLAIMS_BRAND]: true }

/**
 * Claims, яких немає: функції ключів, що не судять актора (вхід, сесія за
 * ключем), кличуть під роллю команд без сесії; `current_user_id()` читає
 * порожнє налаштування як `NULL` (спека ключів §5.3, §5.4).
 */
export const NO_CLAIMS = "" as ClaimsText

/**
 * Claims сесії текстом для бази — єдиний серіалізатор T3 (спека ключів §5.4):
 * жоден інший код `server/` claims не серіалізує. Відмови службових claims
 * (`serviceClaimsRefusal`, спека ключів §5.4) судить завжди, і над тим
 * текстом, який отримає база, а не над об'єктом: `toJSON` чи геттер дали б
 * базі інше. `schema` — ще й повний суд `sessionClaimsSchema` (читання й
 * методи; без `sub` політики бачили б анонімний запит, Рт8); `run`,
 * `attachFile` і прийняття схеми не судять — анонімна команда йде, як
 * була, і її судить `current_user_id()`. Відмова — `command.unauthenticated`
 * до бази; claims, читання яких кидає, — `command.internal`.
 */
export function claimsText(
  session: SessionClaims,
  judge: "schema" | "service"
): ClaimsText {
  try {
    if (judge === "schema" && !sessionClaimsSchema.safeParse(session).success)
      throw new CommandFailure(UNAUTHENTICATED)
    const text: unknown = JSON.stringify(session)
    if (typeof text !== "string") throw new CommandFailure(INTERNAL)
    const sent: unknown = JSON.parse(text)
    if (isPlainObject(sent) && serviceClaimsRefusal(sent) !== undefined)
      throw new CommandFailure(UNAUTHENTICATED)
    // Атрибуція — з того ж тексту, що йде в базу, а не з об'єкта сесії:
    // геттер чи `toJSON` дали б події іншого актора, ніж бачить база. Окремий
    // суд лише для атрибуції (для `service` схема не судила) і він не кидає.
    noteSentClaims(sent)
    return text as ClaimsText
  } catch (error) {
    if (error instanceof CommandFailure) throw error
    throw new CommandFailure(INTERNAL)
  }
}

/**
 * Application code that leaves nothing behind: one `trial` transaction within
 * the user's limit of simultaneous calls. The body gets the queue of a command
 * under the command role; its value is the answer, the transaction always
 * rolls back.
 */
// Місце беруть до з'єднання: понад межу виклик не чекає пулу, який межа й
// береже.
export async function runTrial<T>(
  state: RuntimeState,
  claims: ClaimsText,
  body: (tx: TransactionHandle) => Promise<T>
): Promise<T> {
  rejectNested()
  return state.trialLimit(subjectOf(claims), async () =>
    valueOrThrow(
      await inTransaction(state, "trial", { claims, role: "command" }, body)
    )
  )
}

/** `sub` тексту, який отримає база: геттер сесії дав би межі інший ключ. */
function subjectOf(claims: ClaimsText): string {
  const sent = sessionClaimsSchema.safeParse(JSON.parse(claims))
  if (!sent.success) throw new CommandFailure(UNAUTHENTICATED)
  return sent.data.sub
}

/** A command: validation, attempts with retry, then `afterCommit` (§6.5). */
export async function runCommand(
  state: RuntimeState,
  session: SessionClaims,
  input: unknown,
  fullTabularArrays = false,
  versionEpoch?: string
): Promise<CommandResult> {
  rejectNested()
  const ops = prepareInput(state.catalog, input, state)
  // Повний масив сам видаляє пропущені рядки: `deleteIds` поруч із ним не
  // діяв би, а мовчазний ігнор сховав би помилку викликача.
  const withDeletes = fullTabularArrays
    ? ops.find((op) => op.action === "update" && op.deleteIds !== undefined)
    : undefined
  if (withDeletes !== undefined) {
    // Об'єкт операції, що відмовила: `prepareInput` уже знайшов його в каталозі.
    throw new CommandFailure({
      code: "command.invalid",
      path: "deleteIds",
      pathKind: "structural",
      object: withDeletes.object,
    })
  }
  const claims = claimsText(session, "service")
  // Видача, провізія й ключі в сесії з `act` — відмова до бази (спека
  // запрошень §4, крок 2; спека принципалів §5.2, крок 1; спека ключів
  // §5.3): секрет, ключ чи службовий користувач лягли б у контекст агента.
  // Фаза перевіряє те саме для `ctx.run`.
  if (hasActClaim(claims)) {
    for (const op of ops) {
      if (isActRefused(op.action)) {
        throw new CommandFailure(actForbidden(op.object, op.action))
      }
    }
  }
  // Знімок входу одразу й копія на кожну спробу: ні викликач після виклику,
  // ні невдала спроба не змінюють того, що виконує наступна. Id, які
  // згенерував `prepareInput`, — у знімку: повтор бере ті самі.
  const snapshot = structuredClone(ops)
  const act =
    typeof session.act?.sub === "string" ? { sub: session.act.sub } : undefined
  // Вичерпаний повтор несе `command.retry-exhausted`.
  const attempted = valueOrThrow(
    await commandTransaction(
      state,
      claims,
      act,
      snapshot,
      fullTabularArrays,
      undefined,
      versionEpoch
    )
  )
  return settleOutcome(state, attempted)
}

const ACCEPT_TEXT = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(INVITATION_ACCEPT_FUNCTION_NAME)}(pg_catalog.decode($1, 'hex'))::text AS r`

/**
 * Відповідь `invitation_accept` (спека запрошень §5): причини `failed` —
 * лише ті, що пише функція; інша відповідь — аномалія з відкатом, а не
 * зафіксована невідома відмова.
 */
const acceptAnswerSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("accepted"),
    scopeKind: z.guid(),
    scope: z.guid(),
    member: z.guid(),
  }),
  z.strictObject({
    outcome: z.literal("failed"),
    reason: z.enum([
      "actor",
      "unknown",
      "expired",
      "member-gone",
      "changed",
      "issuer",
      "already-member",
    ]),
  }),
  z.strictObject({
    outcome: z.literal("rate-limited"),
    reason: z.literal("rate-limited"),
  }),
])

/** What `invitation_accept` answered in a committed transaction. */
export type AcceptAnswer = z.infer<typeof acceptAnswerSchema>

/**
 * Одна функція бази у власній транзакції команди: claims, роль команд і
 * одразу функція — жодного оператора, що взяв би знімок актора раніше
 * (функція прийняття тоді відмовила б `rights-context`). Кожна відповідь
 * функції фіксується: рядок `failed` журналу запрошень, лік спроб і
 * спожитий ключ входу мусять пережити відмову. Відповідь не тієї форми
 * (`parse` дає `undefined`) — аномалія з відкатом. Повтор — на серіалізації
 * й взаємному блокуванні, як у `run`.
 */
async function runCommitted<A>(
  state: RuntimeState,
  claims: ClaimsText,
  call: Statement,
  parse: (text: unknown) => A | undefined,
  name: string
): Promise<A> {
  rejectNested()
  const outcome = await inTransaction(
    state,
    "write",
    { claims, role: "command" },
    async ({ send }) => {
      // Функція — першим оператором тіла: жоден оператор не бере знімок
      // актора раніше (інакше прийняття відмовило б `rights-context`).
      const { rows } = await send(call)
      const answer = parse(rows[0]?.r)
      // Відповідь не тієї форми — аномалія з відкатом, не зафіксована відмова.
      if (answer === undefined) {
        throw new Error(`${name} answered no known outcome`)
      }
      return answer
    }
  )
  return valueOrThrow(outcome)
}

/**
 * Прийняття запрошення у власній транзакції команди (спека запрошень §5);
 * `hash` — hex `sha256` тексту секрету.
 */
export function runAccept(
  state: RuntimeState,
  // Текст серіалізатора (`claimsText`): метод уже судив ним сесію.
  claims: ClaimsText,
  hash: string
): Promise<AcceptAnswer> {
  return runCommitted(
    state,
    claims,
    statement(ACCEPT_TEXT, hash),
    (text) => coreJson(acceptAnswerSchema, text),
    INVITATION_ACCEPT_FUNCTION_NAME
  )
}

const ENROLL_TEXT = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(PRINCIPAL_ENROLL_FUNCTION_NAME)}(pg_catalog.decode($1, 'hex'), pg_catalog.decode($2, 'hex')) AS r`

/** Відповідь `principal_enroll` (спека ключів §5.3, крок 5). */
const enrollAnswerSchema = z.strictObject({
  userId: z.guid(),
  keyId: z.guid(),
  expiresAt: z.string().min(1),
})

/** What `principal_enroll` answered in a committed transaction. */
export type EnrollAnswer = z.infer<typeof enrollAnswerSchema>

/**
 * Вхід принципала (спека ключів §5.3) у власній транзакції команди без
 * claims: функція не судить актора. `null` — ключ входу недійсний чи
 * видавця понижено; транзакцію фіксують і тоді, бо ключ входу одноразовий:
 * спожитий у ній ключ мусить лишитися спожитим. Хеші — hex `sha256`
 * текстів ключа входу й нового постійного ключа.
 */
export function runEnroll(
  state: RuntimeState,
  entryHash: string,
  newHash: string
): Promise<EnrollAnswer | null> {
  return runCommitted<EnrollAnswer | null>(
    state,
    NO_CLAIMS,
    statement(ENROLL_TEXT, entryHash, newHash),
    (text) => (text === null ? null : coreJson(enrollAnswerSchema, text)),
    PRINCIPAL_ENROLL_FUNCTION_NAME
  )
}

/**
 * `attachFile` (спека профілю postgres §8.2 крок 4): одна внутрішня фаза
 * `create` рядка файлу з записом `file_attach` перед нею, у спробах і з
 * бюджетом `run`. Рядок і запис — одна транзакція: повтор після відкату не
 * лишає ні подвійного обліку, ні осиротілого запису.
 */
export async function runAttach(
  state: RuntimeState,
  session: SessionClaims,
  operation: unknown,
  attach: AttachStep
): Promise<CommandResult> {
  rejectNested()
  const ops = prepareInput(state.catalog, operation, state)
  const claims = claimsText(session, "service")
  const snapshot = structuredClone(ops)
  const act =
    typeof session.act?.sub === "string" ? { sub: session.act.sub } : undefined
  const outcome = await commandTransaction(
    state,
    claims,
    act,
    snapshot,
    false,
    attach
  )
  return settleOutcome(state, valueOrThrow(outcome))
}
