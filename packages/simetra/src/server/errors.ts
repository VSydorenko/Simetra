import {
  COMMAND_CORE_ERRORS,
  NUMBERING_ERRORS,
  RECORD_KEY_TAKEN,
  REOPEN_WITHOUT_POST,
  STORAGE_ERRORS,
  STORAGE_REASONS,
  type CommandError,
  type MetadataRef,
  type ObjectOperation,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeConstraint,
  type RuntimeObject,
  type RuntimeRegister,
} from "simetra/model"
import type { DatabaseError } from "./port"
import { rejection } from "./problems"

/**
 * The target of a server read: a catalog object or a register, whose source the query names.
 */
export type ReadTarget = RuntimeObject | RuntimeRegister

/** Whether a read target is a register: only a register entry has `readHash`. */
// Ознака — поле, яке має кожен регістр, а не одне з його джерел: набір
// джерел залежить від виду.
export const isRegister = (target: ReadTarget): target is RuntimeRegister =>
  "readHash" in target

/** The phase of a `write` of a register: its errors name the register. */
export interface RecordSetPhase {
  kind: "write"
  object: RuntimeRegister
  operation: "write"
  membership?: never
  /** Місця входу, без значень: за ними перевіряється шлях із `DETAIL` ядра. */
  input: RecordSetInput
  /** Позиція операції у вході команди; у фази `ctx.run` її немає. */
  operationIndex?: number
}

/** What a refusal of a record set may name: places of the input, no values. */
export interface RecordSetInput {
  /** Реквізити, названі у `filter`. */
  filter: readonly string[]
  /** Кількість записів. */
  records: number
  expected: number
}

/** The phase of an operation over a row of an object. */
export interface RowPhase {
  kind: "write"
  object: RuntimeObject
  operation: Exclude<ObjectOperation, "write">
  /** Довідник членства фази створення кореня: його рядок пише ядро кореня. */
  membership?: RuntimeObject
}

/** The phase a database error came from; `undefined` — `COMMIT`. */
export type ErrorPhase =
  RowPhase | RecordSetPhase | { kind: "read"; object: ReadTarget }

const isRecordSet = (phase: ErrorPhase | undefined): phase is RecordSetPhase =>
  phase?.kind === "write" && phase.operation === "write"

/**
 * The public error of a refusal inside a deletion-mark target phase: only
 * `code` and `reason`, and any `command.forbidden` is `subordinate` — except
 * `handler-reads-adopted`, which keeps its reason and object.
 */
// Решта полів (об'єкт, шлях, поточна версія, нестача) описує підлеглий рядок:
// клієнт узяв би їх за стан кореня, а без права на ціль не має їх бачити.
// Запобіжник агента називає факт метаданих, а не рядок, і йде після суду прав:
// без права на ціль ядро відмовило б раніше.
export function targetError({
  code,
  reason,
  object,
}: CommandError): CommandError {
  if (code === E.forbidden.message) {
    return reason === E.forbidden.handlerReadsAdopted
      ? { code, reason, ...(object === undefined ? {} : { object }) }
      : { code, reason: E.forbidden.subordinate }
  }
  return reason === undefined ? { code } : { code, reason }
}

/** Значення причин запису T0: усе, крім `errcode` і `message`. */
const valuesOf = (entry: Record<string, string>): readonly string[] =>
  Object.entries(entry)
    .filter(([key]) => key !== "errcode" && key !== "message")
    .map(([, value]) => value)

/** The reference of a catalog object or register, as an error names it. */
export const refOf = (object: ReadTarget): MetadataRef => ({
  kind: object.kind,
  name: object.name,
})

/**
 * Adds `object` to an error that names a `path` or `attributes` (`docs/architecture/data-read.md`
 * «Дві форми»): шлях логічний лише відносно об'єкта, і форма передачі мапить його
 * за записом цього об'єкта. Помилка без шляху лишається як є; наявний
 * `object` не замінюється — його поставило джерело, що знало точніше.
 */
export function withObject(
  error: CommandError,
  object: ReadTarget
): CommandError {
  if (error.object !== undefined) return error
  if (error.path === undefined && error.attributes === undefined) return error
  return { ...error, object: refOf(object) }
}

const E = COMMAND_CORE_ERRORS
const FORBIDDEN_REASONS = valuesOf(E.forbidden)
const CONFLICT_REASONS = valuesOf(E.conflict)
const CONTEXT_DETAILS = valuesOf(E.context)
const INVALID_REASONS = valuesOf(E.invalid)
const INTERNAL: CommandError = { code: "command.internal" }
// Відмови з власним `MESSAGE` під `P0001`, де `MESSAGE` — публічний код.
const PHASE_REFUSALS = [
  E.invitationNotPending,
  E.principalNotPending,
  E.principalNotMachine,
  E.principalKeyLimit,
  E.principalOwnSessionKey,
] as const

// Правила групи довідника: `MESSAGE` — публічна причина. Решту їхніх відмов дає
// `CHECK` і `23502`, які мають свої гілки.
const FOLDER_RULES = [
  E.folderFixed,
  E.folderParent,
  E.folderLines,
  E.folderAttribute,
] as const

/**
 * Таблиця каталогу: основна об'єкта, ТЧ (тоді шляхи — `<ТЧ>.<реквізит>`) чи
 * записи регістра — ключа рядка в них немає.
 */
interface Table {
  object: ReadTarget
  name: string
  key?: { column: string; name: string }
  attributes: readonly RuntimeAttribute[]
  constraints: readonly RuntimeConstraint[]
  prefix: string
}

function tablesOf(object: RuntimeObject): Table[] {
  return [
    {
      object,
      name: object.table.name,
      key: { column: object.key, name: object.keyName },
      attributes: object.attributes,
      constraints: object.constraints,
      prefix: "",
    },
    ...object.tabularSections.map((s) => ({
      object,
      name: s.table.name,
      key: { column: s.key, name: s.keyName },
      attributes: s.attributes,
      constraints: s.constraints,
      prefix: `${s.name}.`,
    })),
  ]
}

/** Основна таблиця регістра: записи чи рухи. */
const registerTable = (
  register: RuntimeRegister,
  { table, columns }: NonNullable<RuntimeRegister["records"]>
): Table => ({
  object: register,
  name: table.name,
  attributes: columns,
  constraints: register.constraints ?? [],
  prefix: "",
})

/** Таблиця записів регістра. */
const recordTables = (register: RuntimeRegister): Table[] =>
  register.records === undefined
    ? []
    : [registerTable(register, register.records)]

/**
 * Таблиця за `TABLE` помилки (Postgres дає ім'я без схеми): спершу серед
 * таблиць об'єкта чи регістра фази, інакше — однозначний збіг у каталозі.
 */
function tableOf(
  catalog: RuntimeCatalog,
  phase: ErrorPhase | undefined,
  name: string | undefined
): Table | undefined {
  if (name === undefined) return undefined
  // Записи регістра шукає лише фаза запису цього регістра: фази об'єктів і
  // читання бачать самі таблиці об'єктів.
  const own = isRecordSet(phase)
    ? recordTables(phase.object)
    : phase === undefined || isRegister(phase.object)
      ? []
      : tablesOf(phase.object)
  const found = own.find((t) => t.name === name)
  if (found !== undefined) return found
  const all = catalog.objects.flatMap(tablesOf).filter((t) => t.name === name)
  return all.length === 1 ? all[0] : undefined
}

/** Логічний шлях фізичної колонки таблиці; пара — за обома колонками. */
function pathOf(table: Table, column: string): string | undefined {
  if (table.key !== undefined && column === table.key.column)
    return `${table.prefix}${table.key.name}`
  const attribute = table.attributes.find(
    (a) => a.column === column || a.pair?.typeColumn === column
  )
  return attribute === undefined
    ? undefined
    : `${table.prefix}${attribute.name}`
}

const MEMBER = E.invalid.creatorMember

/**
 * Основна таблиця довідника членства під шляхом `creatorMember.`
 * (`docs/architecture/server-command.md` «Помилки»).
 */
const memberTable = (membership: RuntimeObject): Table => ({
  ...tablesOf(membership)[0]!,
  prefix: `${MEMBER}.`,
})

/**
 * Шлях за `DETAIL` `22023` ядра (`docs/architecture/server-command.md`
 * «Помилки»: від `DETAIL` до шляху помилки).
 */
function invalidOf(
  object: RuntimeObject,
  detail: string,
  membership: RuntimeObject | undefined
): CommandError {
  // `creatorMember.<колонка>` — колонка рядка членства; сам аргумент і його
  // форма (`p_member` перевірки) — шлях `creatorMember`.
  if (detail === MEMBER || detail.startsWith(`${MEMBER}.`)) {
    const column = detail.slice(MEMBER.length + 1)
    const path =
      membership === undefined || column === ""
        ? undefined
        : pathOf(memberTable(membership), column)
    // Вид — від таблиці: колонка членства — `creatorMember`, а сам аргумент
    // (запис не об'єкт) — структурний.
    return path === undefined
      ? { code: "command.invalid", path: MEMBER, pathKind: "structural" }
      : { code: "command.invalid", path, pathKind: "creatorMember" }
  }
  // Версію формату тіла судить тригер ролі: лише він бачить збережений рядок.
  if (detail === E.invalid.formatOlder && object.documentBody !== undefined) {
    return {
      code: "command.invalid",
      path: object.documentBody.attribute,
      pathKind: "attribute",
      reason: detail,
      detail: "format",
    }
  }
  const [main, ...sections] = tablesOf(object)
  const column = pathOf(main, detail)
  if (column !== undefined) {
    return { code: "command.invalid", path: column, pathKind: "attribute" }
  }
  for (const section of sections) {
    const head = `${E.invalid.tabular}.${section.name}`
    if (detail === head) {
      return {
        code: "command.invalid",
        path: section.prefix.slice(0, -1),
        pathKind: "attribute",
      }
    }
    if (detail.startsWith(`${head}.`)) {
      const path = pathOf(section, detail.slice(head.length + 1))
      return path === undefined
        ? { code: "command.invalid", reason: "unknown" }
        : { code: "command.invalid", path, pathKind: "attribute" }
    }
  }
  return {
    code: "command.invalid",
    reason: INVALID_REASONS.includes(detail) ? detail : "unknown",
  }
}

const UNKNOWN: CommandError = { code: "command.invalid", reason: "unknown" }
/** Індекс запису в `DETAIL`: канонічне ціле від нуля, далі — колонка. */
const RECORD_PLACE = /^(0|[1-9]\d*)(?:\.(.+))?$/

/**
 * Шлях за `DETAIL` `22023` ядра набору записів: `filter.<колонка>`,
 * `records.<i>[.<колонка>]`, `expected.<i>[.<колонка>]` чи сама назва аргументу.
 * Усе, чого немає у вході чи в каталозі, — `unknown`: той самий `MESSAGE` може
 * кинути SQL-обробник застосунку з даними рядка.
 */
function recordPlaceOf(
  { object, input }: RecordSetPhase,
  detail: string
): CommandError {
  const { filter, records, expected, mode } = E.invalid
  if ([filter, records, expected, mode].some((head) => head === detail))
    return { code: "command.invalid", path: detail, pathKind: "structural" }
  const at = (path: string): CommandError => ({
    code: "command.invalid",
    path,
    pathKind: "record",
  })
  const dot = detail.indexOf(".")
  const head = detail.slice(0, Math.max(0, dot))
  const rest = detail.slice(dot + 1)
  let place = head
  let column: string | undefined = rest
  if (head === records || head === expected) {
    const match = RECORD_PLACE.exec(rest)
    if (match === null || Number(match[1]) >= input[head]) return UNKNOWN
    place = `${head}.${match[1]}`
    column = match[2]
    if (column === undefined) return at(place)
  } else if (head !== filter) return UNKNOWN
  const [table] = recordTables(object)
  const attribute = table === undefined ? undefined : pathOf(table, column)
  if (attribute === undefined) return UNKNOWN
  // Ядро судить уже складений запис, а значення ключа з `filter` стоїть у вході
  // там: шлях веде до поля, яке людина може виправити.
  return at(`${input.filter.includes(attribute) ? filter : place}.${attribute}`)
}

/** Логічні реквізити колонок без дублів (пара — дві колонки, один реквізит). */
function attributesOf(table: Table, columns: readonly string[]): string[] {
  const names = columns.flatMap((c) => {
    const path = c === table.key?.column ? undefined : pathOf(table, c)
    return path === undefined ? [] : [path]
  })
  return [...new Set(names)]
}

// Версія рядка — ціле від 1 без знака: інший `HINT` ядро не пише.
const VERSION_TEXT = /^[1-9]\d*$/
const isVersion = (text: string) =>
  VERSION_TEXT.test(text) && Number.isSafeInteger(Number(text))

// Обрив і межа часу — відмова всього запиту, а не операції: у якій фазі вони
// застали команду, її автор змінити не може.
const WHOLE_REQUEST: readonly CommandError["code"][] = [
  "command.unavailable",
  "command.timeout",
]

/**
 * Відмова фази запису регістра завжди називає регістр, дію й місце операції в
 * пакеті, також без шляху: інакше конфлікт запису, який почав `ctx.run`,
 * виглядав би конфліктом самого документа. Об'єкт, який назвало точніше
 * джерело (таблиця, яку зачепив обробник), лишається: від нього рахуються
 * реквізити відмови.
 */
const ofRecordSet = (
  error: CommandError,
  { object, operation, operationIndex }: RecordSetPhase
): CommandError =>
  WHOLE_REQUEST.includes(error.code)
    ? error
    : {
        ...error,
        object: error.object ?? refOf(object),
        operation,
        ...(operationIndex === undefined ? {} : { operationIndex }),
      }

/**
 * Maps a database error to the error the outside sees
 * (`docs/architecture/server-command.md` «Помилки»). `DETAIL` і `HINT` ідуть
 * назовні лише як значення з переліку T0, колонка каталогу чи безпечне ціле:
 * SQL-обробник застосунку може кинути той самий `MESSAGE` з даними рядка. Решта
 * — `command.internal` без тексту; повну помилку логує викликач. `deletes` —
 * об'єкти фаз `delete` транзакції, лише для помилки `COMMIT` (`phase`
 * `undefined`).
 */
export function mapDatabaseError(
  error: DatabaseError,
  catalog: RuntimeCatalog,
  phase: ErrorPhase | undefined,
  deletes: readonly RuntimeObject[] = []
): CommandError {
  const refusal = refusalOf(error, catalog, phase, deletes)
  return isRecordSet(phase) ? ofRecordSet(refusal, phase) : refusal
}

function refusalOf(
  error: DatabaseError,
  catalog: RuntimeCatalog,
  phase: ErrorPhase | undefined,
  deletes: readonly RuntimeObject[]
): CommandError {
  if (error.connectionLost) return { code: "command.unavailable" }
  const { code, message, detail } = error
  // Контекст — до `switch` за власною парою код + повідомлення: збіг його
  // `errcode` з відмовою прав (`42501`) — факт T0, а не припущення гілки.
  if (code === E.context.errcode && message === E.context.message) {
    return detail !== undefined && CONTEXT_DETAILS.includes(detail)
      ? { code: "command.context", detail }
      : INTERNAL
  }
  // Відмови сховища файлів (Р11 ПГ-5): власний `errcode`, а не одна з відмов
  // ядра, тож без цієї гілки `RAISE` став би `command.internal`. Причина — лише
  // з переліку T0: той самий `MESSAGE` може кинути SQL-обробник із чужим `DETAIL`.
  if (code === STORAGE_ERRORS.errcode && message === STORAGE_ERRORS.message) {
    const reason = STORAGE_REASONS.find((r) => r === detail)
    return reason === undefined
      ? INTERNAL
      : { code: "command.rejected", reason: `storage.${reason}` }
  }
  // Відмови платформних дій за рядком учасника чи принципала (спека
  // запрошень §4, спека принципалів §5.2, спека ключів §5.3): той самий
  // `P0001`, що й конфлікт, тож лише за парою код + повідомлення, до
  // `switch`. Повідомлення й є публічним кодом.
  for (const refusal of PHASE_REFUSALS) {
    if (code === refusal.errcode && message === refusal.message) {
      return phase?.kind === "write"
        ? {
            code: refusal.message,
            object: refOf(phase.object),
            operation: phase.operation,
          }
        : { code: refusal.message }
    }
  }
  // Ключ сесії помер, поки функція ключів чекала на замку принципала (спека
  // ключів §5.3): та сама відмова, що й сесія без користувача на початку.
  if (
    code === E.unauthenticated.errcode &&
    message === E.unauthenticated.message
  ) {
    return { code: "command.unauthenticated" }
  }
  // Відмови нумерації мають той самий `errcode`, що й `command.invalid`, але
  // власні `MESSAGE`: чужий `MESSAGE` (зокрема `numbering.config` зламаних
  // аргументів тригера) лишається `command.internal`, а не причиною нумерації.
  if (code === NUMBERING_ERRORS.errcode) {
    if (message === NUMBERING_ERRORS.prefix.message) {
      return { code: "command.invalid", reason: NUMBERING_ERRORS.prefix.reason }
    }
    if (message === NUMBERING_ERRORS.overflow.message) {
      const table = tableOf(catalog, phase, error.table)
      const path =
        table === undefined || error.column === undefined
          ? undefined
          : pathOf(table, error.column)
      return path === undefined
        ? INTERNAL
        : {
            code: "command.invalid",
            reason: NUMBERING_ERRORS.overflow.reason,
            path,
            pathKind: "attribute",
            object: refOf(table!.object),
          }
    }
  }
  // Відмови проведення: `P0001`, як і конфлікт, тож лише за парою код +
  // повідомлення, до `switch`; причина — константа T0, а не `DETAIL` (він шляху не несе).
  for (const refusal of [E.posted, E.notPosted, E.deletionMarked]) {
    if (code === refusal.errcode && message === refusal.message) {
      return { code: "command.invalid", reason: refusal.reason }
    }
  }
  // Правила групи довідника: той самий `P0001`, тож лише за парою. Чого каталог
  // не знає (чужі `TABLE` і `COLUMN` з SQL застосунку), те лишається без шляху.
  for (const rule of FOLDER_RULES) {
    if (code === rule.errcode && message === rule.message) {
      const table = tableOf(catalog, phase, error.table)
      // Рядки групи — вада ТЧ, а не колонки власника в ній.
      const path =
        table === undefined || error.column === undefined
          ? undefined
          : rule === E.folderLines
            ? table.prefix.slice(0, -1) || undefined
            : pathOf(table, error.column)
      const refusal = {
        code: "command.invalid" as const,
        reason: rule.message,
      }
      return path === undefined
        ? refusal
        : {
            ...refusal,
            path,
            pathKind: "attribute",
            object: refOf(table!.object),
          }
    }
  }
  if (
    code === E.choiceMismatch.errcode &&
    message === E.choiceMismatch.message
  ) {
    return choiceMismatchOf(catalog, phase, error)
  }
  switch (code) {
    case E.forbidden.errcode:
      if (message === E.forbidden.message) {
        if (detail === E.forbidden.handlerReadsAdopted) {
          // Міняв агент, можливо, інший об'єкт, а таблиця може не мати запису
          // ні в `objects`, ні в `registers`: назва — лише з переліку
          // запобіжників. Немає запису — та сама відмова без назви.
          const object = catalog.agentGuards?.find(
            ({ table }) =>
              table.schema === error.schema && table.name === error.table
          )?.object
          return {
            code: "command.forbidden",
            reason: detail,
            ...(object === undefined ? {} : { object }),
          }
        }
        return detail !== undefined && FORBIDDEN_REASONS.includes(detail)
          ? {
              code: "command.forbidden",
              reason: detail,
              // Дія фази, а не команди: одна операція може пройти фази різних
              // прав (позначка проведеного — ще й `unpost`).
              ...(phase?.kind === "write"
                ? { operation: phase.operation }
                : {}),
            }
          : INTERNAL
      }
      return rlsOf(catalog, phase, error.table)
    case E.conflict.errcode: {
      if (message !== E.conflict.message) return INTERNAL
      if (detail === undefined || !CONFLICT_REASONS.includes(detail)) {
        return INTERNAL
      }
      // Хук пише й інші об'єкти: без назви клієнт узяв би чужий конфлікт за
      // конфлікт свого запису й лишив би людині тільки скасування.
      const refusal = {
        code: "command.conflict" as const,
        reason: detail,
        ...(phase?.kind === "write" ? { object: refOf(phase.object) } : {}),
      }
      if (error.hint === undefined) return refusal
      return isVersion(error.hint)
        ? {
            ...refusal,
            currentVersion: Number(error.hint),
          }
        : INTERNAL
    }
    case E.invalid.errcode:
      if (
        message === E.invalid.message &&
        detail !== undefined &&
        isRecordSet(phase)
      )
        return recordPlaceOf(phase, detail)
      // Читання регістра `22023` не шле: функції віртуальних таблиць не
      // кидають відмов входу, тож така відповідь — аномалія.
      return message === E.invalid.message &&
        detail !== undefined &&
        phase !== undefined &&
        !isRegister(phase.object)
        ? // Шлях `22023` — відносно фази, і `creatorMember.` мапиться через
          // членство її об'єкта: `object` — об'єкт операції, не таблиці.
          withObject(
            invalidOf(
              phase.object,
              detail,
              phase.kind === "write" ? phase.membership : undefined
            ),
            phase.object
          )
        : INTERNAL
    case "22P02":
      // Читання передає значення `where` зв'язаними параметрами з приведенням:
      // невірний текст типу — вхід клієнта. У записі значення вже перевірене.
      return phase?.kind === "read" ? { code: "command.invalid" } : INTERNAL
    case "57014":
      // `statement_timeout` — межа часу, а не вада: у читанні клієнт звужує
      // запит (В7), у команді стелю оператора ставить бюджет часу
      // (`docs/architecture/server-command.md` «Час»), тож і на `COMMIT` це той самий тайм-аут.
      return { code: "command.timeout" }
    case "55P03":
      // `lock_timeout`: рядок тримає інша транзакція — повтор пізніше може
      // пройти, тож окремий код, а не збій.
      return { code: "command.busy" }
    case "23503": {
      // Відкладений FK реєстратора (`docs/architecture/posting.md` «Інваріант
      // реєстратора»): рухи без `post` у пакеті — і в фазі, і на `COMMIT`. Лише
      // за іменем з каталогу `post`: чужий FK мапиться як звичайно. Передує
      // гілці `delete`: ім'я реєстратора однозначне, а `referenced` назвав би
      // не ту причину.
      const recorder = recorderOwnerOf(catalog, error)
      if (recorder !== undefined) {
        return {
          code: "command.invalid",
          reason: REOPEN_WITHOUT_POST,
          object: refOf(recorder),
        }
      }
      // Видалення рядка, на який посилаються
      // (`docs/architecture/server-command.md` «Помилки»): `TABLE` і обмеження
      // Postgres дає за таблицею, що посилається (`ri_ReportViolation`), —
      // чужий об'єкт і його реквізит назовні не йдуть, навіть коли це FK тієї
      // самої таблиці (батько ієрархії з дітьми).
      if (phase?.kind === "write" && phase.operation === "delete") {
        return referenced(phase.object)
      }
      // Відкладений FK приходить на `COMMIT` без фази: транзакція з
      // видаленням — та сама відмова; об'єкт — лише однозначний. Хибно
      // приписати `referenced` відкладеному FK рядка, який записала інша
      // фаза, — суворіше, ніж назвати чужий реквізит.
      if (phase === undefined && deletes.length > 0) {
        const objects = new Set(deletes)
        const [only] = objects
        return objects.size === 1
          ? referenced(only!)
          : { code: "command.invalid", reason: REFERENCED }
      }
      // Postgres не заповнює `column` для FK — реквізит за ім'ям обмеження.
      const table = tableOf(catalog, phase, error.table)
      const fk = table?.constraints.find(
        (c) => c.name === error.constraint && c.kind === "foreignKey"
      )
      const attributes =
        table === undefined || fk === undefined
          ? []
          : attributesOf(table, fk.columns)
      const [path] = attributes
      // Номера запису набору база не каже, тож шляху немає, як і в решти
      // обмежень регістра.
      if (table !== undefined && isRegister(table.object))
        return path === undefined
          ? INTERNAL
          : {
              code: "command.invalid",
              attributes,
              object: refOf(table.object),
            }
      // Об'єкт — знайденої таблиці, не фази: FK міг порушити рядок іншого
      // об'єкта (тригер, відкладене обмеження на `COMMIT`), і шлях — у ньому.
      return path === undefined
        ? INTERNAL
        : {
            code: "command.invalid",
            path,
            pathKind: "attribute",
            object: refOf(table!.object),
          }
    }
    case "23502": {
      if (message === E.requiredOnPost.message) {
        return requiredOnPostOf(catalog, phase, error)
      }
      // Обов'язковий реквізит рядка членства, який вставляє ядро кореня, —
      // вада `creatorMember`, а не обмеження таблиці
      // (`docs/architecture/server-command.md` «Помилки»).
      const membership = phase?.kind === "write" ? phase.membership : undefined
      if (
        membership !== undefined &&
        error.table === membership.table.name &&
        error.column !== undefined
      ) {
        const path = pathOf(memberTable(membership), error.column)
        // `creatorMember.<реквізит>` мапиться через членство кореня, тож
        // `object` — об'єкт операції, а не довідника членства.
        return path === undefined
          ? INTERNAL
          : {
              code: "command.invalid",
              path,
              pathKind: "creatorMember",
              object: refOf(phase!.object),
            }
      }
      const table = tableOf(catalog, phase, error.table)
      const path =
        table === undefined || error.column === undefined
          ? undefined
          : pathOf(table, error.column)
      return path === undefined ? INTERNAL : notNullOf(table!, path)
    }
    case "23505":
    case "23514": {
      const taken = code === "23505" ? recordKeyOf(catalog, error) : undefined
      if (taken !== undefined)
        // Без значень ключа і без документа, що його тримає: людина може не
        // мати права його бачити.
        return {
          code: "command.constraint",
          kind: "unique",
          reason: RECORD_KEY_TAKEN,
          attributes: taken.attributes,
          object: refOf(taken.register),
        }
      const kind = code === "23505" ? "unique" : "check"
      const table = tableOf(catalog, phase, error.table)
      const constraint = table?.constraints.find(
        (c) => c.name === error.constraint && c.kind === kind
      )
      const attributes =
        table === undefined || constraint === undefined
          ? []
          : attributesOf(table, constraint.columns)
      return attributes.length === 0
        ? INTERNAL
        : {
            code: "command.constraint",
            kind,
            attributes,
            object: refOf(table!.object),
          }
    }
    default:
      // `0A000` `hierarchy.isolation`, `balance-check.isolation`,
      // `document-moment.isolation` і `principal-key.isolation` — вади
      // платформи, не відмова користувача, і все непередбачене.
      return INTERNAL
  }
}

/**
 * Реквізити ключа запису підлеглого регістра за його `UNIQUE`. Серед усіх
 * регістрів, а не лише документа фази: рух міг записати вкладений `ctx.run`.
 */
function recordKeyOf(
  catalog: RuntimeCatalog,
  error: DatabaseError
): { register: RuntimeRegister; attributes: string[] } | undefined {
  for (const register of catalog.registers ?? []) {
    const { movements, constraints } = register
    if (movements?.table.name !== error.table) continue
    const key = constraints?.find(
      (c) => c.kind === "unique" && c.name === error.constraint
    )
    if (movements === undefined || key === undefined) continue
    const attributes = attributesOf(
      registerTable(register, movements),
      key.columns
    )
    return attributes.length === 0 ? undefined : { register, attributes }
  }
  return undefined
}

/** Документ, чий `post` називає цей відкладений FK реєстратора. */
function recorderOwnerOf(
  catalog: RuntimeCatalog,
  error: DatabaseError
): RuntimeObject | undefined {
  if (error.constraint === undefined) return undefined
  return catalog.objects.find((o) =>
    o.operations?.post?.recorderForeignKeys.some(
      (fk) =>
        fk.name === error.constraint &&
        (error.table === undefined || fk.table.name === error.table)
    )
  )
}

/**
 * Порожній обов'язковий реквізит. Шлях є лише в шапки: `path` рядка ТЧ чи
 * запису регістра без номера вказував би на всю колонку.
 */
function notNullOf(table: Table, attribute: string): CommandError {
  const refusal = {
    code: "command.constraint" as const,
    kind: "notNull" as const,
    attributes: [attribute],
    object: refOf(table.object),
  }
  return table.prefix === "" && !isRegister(table.object)
    ? { ...refusal, path: attribute, pathKind: "attribute" }
    : refusal
}

/**
 * Обов'язковий при проведенні реквізит (проведення «Ядра проведення»):
 * `TABLE`/`COLUMN` дають реквізит, `DETAIL` рядка ТЧ — номер рядка 1…N, а шлях на дроті
 * — індекс масиву від 0. Номер, що не є цілим, шлях не дає: решта відповіді та
 * сама.
 */
function requiredOnPostOf(
  catalog: RuntimeCatalog,
  phase: ErrorPhase | undefined,
  error: DatabaseError
): CommandError {
  const table = tableOf(catalog, phase, error.table)
  const attribute =
    table === undefined || error.column === undefined
      ? undefined
      : pathOf(table, error.column)
  if (table === undefined || attribute === undefined) return INTERNAL
  const base = notNullOf(table, attribute)
  const path = linePathOf(table, attribute, error.detail)
  return path === undefined ? base : { ...base, path, pathKind: "attribute" }
}

/** Шлях реквізиту рядка ТЧ за номером рядка від 1; номера немає — `undefined`. */
function linePathOf(
  table: Table,
  attribute: string,
  line: string | undefined
): string | undefined {
  if (table.prefix === "" || line === undefined || !isVersion(line)) {
    return undefined
  }
  const section = attribute.slice(0, attribute.indexOf("."))
  const name = attribute.slice(section.length + 1)
  return `${section}.${Number(line) - 1}.${name}`
}

/** Посилання не відповідає `choice`: місце — як у обов'язкового при проведенні. */
function choiceMismatchOf(
  catalog: RuntimeCatalog,
  phase: ErrorPhase | undefined,
  error: DatabaseError
): CommandError {
  const table = tableOf(catalog, phase, error.table)
  const attribute =
    table === undefined || error.column === undefined
      ? undefined
      : pathOf(table, error.column)
  if (table === undefined || attribute === undefined) return INTERNAL
  return rejection(
    table.object,
    phase?.kind === "write" ? phase.operation : undefined,
    [
      {
        code: E.choiceMismatch.message,
        path: linePathOf(table, attribute, error.detail) ?? attribute,
      },
    ]
  )
}

const REFERENCED = "referenced"

/**
 * Видалення рядка, на який посилаються (`docs/architecture/server-command.md`
 * «Помилки»): об'єкт фази, без `path`.
 */
const referenced = (object: RuntimeObject): CommandError => ({
  code: "command.invalid",
  reason: REFERENCED,
  object: refOf(object),
})

/**
 * Whether the full database error goes to the log: every `command.internal`,
 * every `fate: "unknown"` (also `25P03`/`25P04` and a drop with a code) and every
 * error without SQLSTATE. Без SQLSTATE на `COMMIT` назовні —
 * недоступність, але під нею може бути власна вада T3 чи драйвера
 * (`TypeError`), не лише обрив: без журналу вона зникла б.
 */
export function logsDatabaseError(
  error: DatabaseError,
  mapped: CommandError
): boolean {
  return (
    mapped.code === "command.internal" ||
    mapped.fate === "unknown" ||
    error.code === undefined
  )
}

/**
 * Відмова RLS на записі: таблицю Postgres називає лише в тексті,
 * тож об'єкт — з фази, а на `COMMIT` — з однозначного `TABLE`.
 */
function rlsOf(
  catalog: RuntimeCatalog,
  phase: ErrorPhase | undefined,
  tableName: string | undefined
): CommandError {
  const object = phase?.object ?? tableOf(catalog, undefined, tableName)?.object
  return {
    code: "command.forbidden",
    reason: "rls",
    ...(object === undefined ? {} : { object: refOf(object) }),
    ...(phase?.kind === "write" ? { operation: phase.operation } : {}),
  }
}
