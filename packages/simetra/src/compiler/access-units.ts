import {
  KIND_REGISTRY,
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  PUBLIC_READ_PURPOSES,
  ZERO_UUID,
  deletionMarkColumn,
  isObjectTable,
  makeObjectName,
  objectTable,
  parsePublicRead,
  publishedColumn,
  quoteIdent,
  tabularParentColumn,
  toSnakeCase,
  type AttributeCase,
  type Dml,
  type GrantPurpose,
  type ObjectTable,
  type PhysicalSnapshot,
  type PublicRead,
  type PublicReadRole,
  type RequestRolePurpose,
  type StandardColumnDef,
} from "simetra/model"
import type { CompiledModel, CompiledScopeKind } from "./compile"
import {
  mainTableOf,
  qualified,
  rootFamilyKey,
  writesByCommandContract,
  type AccessContract,
  type Contracts,
  type QualifiedName,
  type RegisterContract,
  type RightsContract,
  type UsersContract,
  tableRights,
  type TableRightsContract,
} from "./contracts"
import { compareStrings } from "./diagnostics"
import {
  commandWriteColumns,
  recordSetColumns,
  roleFixedColumns,
  type CommandFixedColumns,
} from "./rights/command-columns"
import { COMMAND_FUNCTIONS } from "./rights/command-units"
import {
  RIGHTS_FUNCTIONS,
  call,
  hasRightsFunctions,
  hasSessionUser,
  hasVisibleUsers,
  uuidLiteral,
} from "./rights/functions"
import {
  COMMAND_ACTION,
  renderCondition,
  rightsPredicates,
  type RightsPredicate,
} from "./rights/predicates"
import {
  opensEveryRow,
  opensPublishedRows,
  publicReadConditions,
  renderConditions,
} from "./rights/public-read"
import { ACT_CLAIM_SQL } from "./platform/names"
import { sha256HexSync } from "./sha256"
import { SIGNAL_FUNCTIONS } from "./signal/names"
import type { SqlParser } from "./sql/parse"
import { grantRole } from "./sql/execute-grants"
import { generatedUnit, type SqlUnit } from "./sql/units"
import { isDeclaredTable, sqlLiteral } from "./stages/model"
import {
  findStandardColumn,
  standardColumn,
  transitionWrittenOf,
  styleFreeColumn,
} from "./standard-column"
import type { ParsedObject } from "./stages/files"

/**
 * Контракт доступу кожної таблиці виду з RLS (платформна спека §6.7, §6.8):
 * основної, ТЧ і похідних таблиць регістра — бо кожна з них закрита RLS, і
 * без грантів і політик API її не прочитав би. Прийнята таблиця (`CustomTable`)
 * запису не має: її доступ описує файл, а не платформа. Викликається лише на
 * моделі без помилок.
 */
export function accessContracts(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  scopeKinds: readonly CompiledScopeKind[],
  scopeKindIdByFile: ReadonlyMap<string, string>,
  rights: readonly RightsContract[],
  users: Pick<UsersContract, "objectId"> | undefined,
  attributeCase: AttributeCase,
  /**
   * Види з дослівною функцією множини: межа читає їх лише через
   * `simetra.rights_scope_set` (`docs/architecture/rights.md`
   * «Політики читання», Р-F1-3).
   */
  verbatimKinds: ReadonlySet<string>,
  /**
   * Види з дослівною функцією множини (оголошеною об'єктом) — лише коли є
   * функції прав: умову межі службового актора дає функція прав.
   */
  serviceBoundaryKinds: ReadonlySet<string> = new Set()
): AccessContract[] {
  const byId = new Map(objects.map((o) => [o.id ?? "", o]))
  const roots = new Set(
    scopeKinds.flatMap((k) => ("objectId" in k.root ? [k.root.objectId] : []))
  )
  const withRights = new Set(rights.map((r) => r.objectId))
  const ownOnly = new Set(
    rights.filter(hasOnlyOwnExtents).map((r) => r.objectId)
  )
  const invitationMemberships = new Set(
    scopeKinds.flatMap((k) =>
      k.invitations === undefined ? [] : [k.invitations.membership]
    )
  )
  return physical.tables
    .flatMap((table): AccessContract[] => {
      // Outbox сигналів (походження платформи) має RLS, але не об'єкт: його
      // гранти й політики дає платформний шар, а не контракт доступу.
      if (table.rowLevelSecurity === "off" || !isObjectTable(table)) return []
      const object = must(byId.get(table.origin.objectId))
      if (isDeclaredTable(object)) return []
      const kindId = scopeKindIdByFile.get(object.file)
      const scope =
        kindId === undefined
          ? undefined
          : {
              scopeKindId: kindId,
              // Носій — лише позначена моделлю колонка: ім'я не вгадується, бо
              // в кореня це `id`, у рядка ТЧ кореня — `parent_id`.
              carrier: must(
                table.columns.find((c) => c.origin.scopeKindId === kindId)
              ).name,
              setFunction: must(scopeKinds.find((k) => k.id === kindId))
                .setFunction,
              verbatim: verbatimKinds.has(kindId),
              ...(users !== undefined && serviceBoundaryKinds.has(kindId)
                ? { service: true as const }
                : {}),
            }
      const { objectId } = table.origin
      const main =
        table.origin.tabularSectionId === undefined &&
        table.origin.part === undefined
      const isUsersTable = objectId === users?.objectId
      const kind = KIND_REGISTRY[object.kind]
      const published =
        parsePublicRead((object.data as { publicRead?: PublicRead }).publicRead)
          ?.conditional === true
          ? publishedColumnsOf(table, physical, attributeCase)
          : undefined
      const publishedRead = main ? kind.publishedRead?.(object.data) : undefined
      const recordSet = recordSetColumns(object, table, attributeCase)
      const command = kind.commandKernel?.(object.data)
        ? commandColumns(table, {
            attributeCase,
            main,
            users: isUsersTable,
            fixed: roleFixedColumns(object),
            recordSet,
            transitions: main
              ? transitionWrittenOf(object, table, attributeCase).map(
                  (column) => ({ column })
                )
              : [],
            // Запис видаляє ядро набору записів, а рядок об'єкта — лише з
            // «Призначень ролей» і довідника членства виду з запрошеннями
            // (скасування запрошення, спека запрошень §4) і там, де це каже
            // факт ролі; інший рядок шапки видалення не має.
            deletable:
              recordSet !== undefined ||
              kind.erasable?.(object.data) === true ||
              kind.rightsSystem?.(object.data) === "roleAssignments" ||
              invitationMemberships.has(objectId),
          })
        : undefined
      return [
        {
          objectId,
          table: { schema: table.schema, name: table.name },
          ...(scope === undefined ? {} : { scope }),
          publicRead: publicReadPurposes(
            parsePublicRead(
              (object.data as { publicRead?: PublicRead }).publicRead
            )?.role
          ),
          ...(published === undefined ? {} : { published }),
          root: main && roots.has(objectId),
          // Похідних таблиць «Користувачі» з RLS не мають: `identities` —
          // службова таблиця без RLS (спека системної схеми).
          users: isUsersTable,
          ...(withRights.has(objectId) ? { rights: { objectId } } : {}),
          ...(ownOnly.has(objectId) ? { ownOnly: true as const } : {}),
          ...(kind.closedToAct?.(object.data) === true
            ? { closedToAct: true as const }
            : {}),
          ...(command === undefined ? {} : { command }),
          ...(publishedRead === undefined
            ? {}
            : {
                publishedRead: {
                  stateColumn: physicalOf(
                    table,
                    object,
                    publishedRead.stateColumn,
                    attributeCase
                  ),
                  publishedState: publishedRead.publishedState,
                  guestColumns: publishedRead.guestColumns.map((name) =>
                    physicalOf(table, object, name, attributeCase)
                  ),
                },
              }),
        },
      ]
    })
    .sort(
      (a, b) =>
        compareStrings(a.table.schema, b.table.schema) ||
        compareStrings(a.table.name, b.table.name)
    )
}

/**
 * Чи всі обсяги контракту — `own`. Судять обсяги, а не роль довідника: об'єкт,
 * що має `own` поруч з іншим обсягом, лишається сигнальним. Контракт без
 * обсягів межі не дає.
 */
function hasOnlyOwnExtents(rights: RightsContract): boolean {
  const extents = rights.actions.flatMap((a) => a.extents)
  return extents.length > 0 && extents.every((e) => e.form === "own")
}

/**
 * Фізичне ім'я стандартної колонки за логічним ім'ям факту ролі: визначення —
 * з реєстру виду, колонка — з таблиці за походженням, не за назвою.
 */
function physicalOf(
  table: ObjectTable,
  object: ParsedObject,
  logicalName: string,
  attributeCase: AttributeCase
): string {
  const def = must(
    KIND_REGISTRY[object.kind]
      .standardColumns(object.data, undefined)
      .find((d) => d.logicalName === logicalName)
  )
  return standardColumn(table, def, attributeCase).name
}

/**
 * Поколонковий запис ролі команд у таблицю об'єкта з ядром
 * (`docs/architecture/rights.md` «Політики запису й ядро команди»): колонки — з
 * `commandWriteColumns`, спільного з правилом шапки ефектів кастомної дії.
 * Вставка не задає переходів (беруть значення за замовчуванням, змінює їх лише
 * дія-перехід). Колонковий грант — друга лінія за тригером ефектів, а в
 * регістра, який тригера не має, — єдина.
 */
function commandColumns(
  table: ObjectTable,
  facts: {
    attributeCase: AttributeCase
    main: boolean
    users: boolean
    fixed: CommandFixedColumns | undefined
    recordSet: ReturnType<typeof recordSetColumns>
    transitions: readonly { column: string }[]
    deletable: boolean
  }
): NonNullable<AccessContract["command"]> {
  const { base, update } = commandWriteColumns(table, facts)
  const transitions = new Set(facts.transitions.map((t) => t.column))
  const section = table.origin.tabularSectionId !== undefined
  return {
    // Користувача створює провізія (спека системної схеми), не команда.
    insert:
      facts.users && facts.main
        ? []
        : base.filter((c) => !transitions.has(c.name)).map((c) => c.name),
    update: update.map((c) => c.name),
    delete: section || (facts.main && facts.deletable),
  }
}

/**
 * Лівий диз'юнкт межі тенанта умовного `publicRead`
 * (`docs/architecture/rights.md` «Політики читання») — лише умови рядка
 * будівника, без `validUser`: опублікований рядок межа пропускає кожній ролі
 * політики, а дійсність користувача судить `<t>_public_read`.
 */
function publishedRow(contract: AccessContract, sessionUser: boolean): string {
  return renderConditions(
    publicReadConditions(contract, sessionUser).filter(
      (c) => c.kind === "rowLiteral"
    ),
    contract.published
  )
}

/**
 * Фізичні колонки умови публікації таблиці умовного об'єкта (Р-D1-2): у шапки
 * — її стандартні колонки, у ТЧ — їхні копії (Р-D1-9). Копію впізнаємо за
 * походженням (`copyOf` — колонка шапки), а не за іменем: реквізит ТЧ з тим
 * самим іменем не копія, і політика читала б чуже значення. Таблиця без колонок
 * — дефект компілятора: політика з умовою без колонки не побудується, а
 * мовчазне пропускання таблиці відкрило б усі її рядки, тож кидаємо помилку,
 * а не повертаємо порожнє.
 */
function publishedColumnsOf(
  table: ObjectTable,
  physical: PhysicalSnapshot,
  attributeCase: AttributeCase
): NonNullable<AccessContract["published"]> {
  const header = must(mainTableOf(physical, table.origin.objectId))
  const isHeader =
    table.origin.tabularSectionId === undefined &&
    table.origin.part === undefined
  const columnOf = (def: StandardColumnDef): string | undefined => {
    const own = findStandardColumn(header, def, attributeCase)?.name
    if (isHeader || own === undefined) return own
    // Похідна таблиця (не ТЧ) копій не має — лишається без колонок.
    if (table.origin.tabularSectionId === undefined) return undefined
    return table.columns.find(
      (c) =>
        c.origin.copyOf?.table.schema === header.schema &&
        c.origin.copyOf.table.name === header.name &&
        c.origin.copyOf.column === own
    )?.name
  }
  const column = columnOf(publishedColumn())
  const mark = columnOf(deletionMarkColumn())
  if (column === undefined || mark === undefined) {
    throw new Error(
      `internal: conditional public read of ${table.name} has no publication columns`
    )
  }
  return { column, mark }
}

/**
 * Умова політики `<t>_published_read` (Р-B2-5) над виразом колонки стану:
 * одне місце для політики й рядка пояснення прав (`docs/architecture/rights.md`
 * «Функції прав»).
 */
export function publishedReadUsing(
  stateColumn: string,
  publishedState: string
): string {
  return `${stateColumn} = ${sqlLiteral(publishedState)}`
}

/** Гість бачить не більше за користувача: `anon` відкриває обидві ролі запиту. */
function publicReadPurposes(
  role: PublicReadRole | undefined
): RequestRolePurpose[] {
  if (role === undefined) return []
  const purposes = new Set<RequestRolePurpose>([PUBLIC_READ_PURPOSES[role]])
  if (role === "anon") purposes.add("user")
  return [...purposes].sort(compareStrings)
}

/**
 * Зворотне до `publicReadPurposes`: роль `publicRead` з призначень контракту
 * доступу. `authenticated` — рівно `["user"]`, а не «містить `user`»: `anon`
 * теж відкриває `user`. Єдине місце, де роль читається з контракту (каталог
 * рантайму й попередження самореєстрації).
 */
export function publicReadRoleOf(
  purposes: readonly RequestRolePurpose[]
): PublicReadRole | undefined {
  if (purposes.includes("anonymous")) return "anon"
  return purposes.length === 1 && purposes[0] === "user"
    ? "authenticated"
    : undefined
}

/** Модель без помилок гарантує наявність; відсутність — дефект компілятора. */
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("internal: missing access input")
  return value
}

/**
 * Умова політики `<t>_act_closed` — «запит без `act`». Некорельований
 * підзапит: claims читаються раз на запит (InitPlan), а не на кожен рядок. Одне
 * місце для політики й рядка пояснення прав.
 */
export const ACT_CLOSED_USING = `(SELECT NOT ${ACT_CLAIM_SQL})`

/**
 * Політика, що закриває таблицю запитові з `act`: одна на всі команди, бо
 * читання й запис закриває та сама умова, хай які права має людина, від імені
 * якої йде запит. Оператор спільний для видів, закритих для `act`, і прийнятих
 * таблиць; ролі називає той, хто знає, кому таблиця відкрита.
 */
export function actClosedPolicy(
  table: QualifiedName,
  roles: readonly string[]
): string {
  return policy(
    accessPolicyNames(table).actClosed,
    table,
    "RESTRICTIVE",
    "ALL",
    roles,
    { using: ACT_CLOSED_USING, check: ACT_CLOSED_USING }
  )
}

/** Найдовша мітка політики прав у байтах: решта імені — таблиці. */
const RIGHTS_LABEL_BYTES = 40
/** Довгу мітку замінює її початок цієї довжини, `_` і 8 hex-знаків хешу. */
const RIGHTS_LABEL_PREFIX_BYTES = 31

/**
 * Імена політик таблиці (платформна спека §6.8): мітка після імені таблиці, як
 * у Postgres, тож довга назва скорочується, а не перевищує 63 байти. `rights`
 * бере мітку обсягу без `read_` (`any`, `own_<колонка>`,
 * `in_<контейнер>_<обсяг>`, вимір): мітку понад 40 байтів цілком замінюють її
 * перші 31 байт, `_` і 8 hex-знаків `sha256` повної мітки — інакше довгі мітки
 * однієї таблиці після обрізання таблиці до нуля збіглися б. `command<Dml>` —
 * запобіжник контексту команди, `write` — політика запису родини `root` чи
 * `rest` з тією самою межею мітки.
 */
export function accessPolicyNames(table: { name: string }): {
  scopeRead: string
  scopeInsert: string
  scopeUpdate: string
  scopeDelete: string
  publicRead: string
  publishedRead: string
  actClosed: string
  commandInsert: string
  commandUpdate: string
  commandDelete: string
  rights(label: string): string
  write(dml: Dml, family: WriteFamily, label: string): string
} {
  const name = (label: string) => makeObjectName(table.name, undefined, label)
  return {
    scopeRead: name("scope_read"),
    scopeInsert: name("scope_insert"),
    scopeUpdate: name("scope_update"),
    scopeDelete: name("scope_delete"),
    publicRead: name("public_read"),
    publishedRead: name("published_read"),
    actClosed: name("act_closed"),
    commandInsert: name("command_insert"),
    commandUpdate: name("command_update"),
    commandDelete: name("command_delete"),
    rights: (label) => name(boundedLabel(`read_${label}`)),
    write: (dml, family, label) =>
      name(boundedLabel(`${dml}_${family}_${label}`)),
  }
}

/**
 * Межа тенанта скоупленої таблиці — вираз `RESTRICTIVE`-політик `scope_*`.
 * `row` — змінна рядка plpgsql: ядро команди повторює `scope_insert` над
 * `v_new` тим самим будівником (`docs/architecture/rights.md` «Політики запису
 * й ядро команди»), бо предикат контейнера скоупу не має, а скоуп нового рядка
 * задає клієнт.
 */
export function tenantBoundary(
  scope: NonNullable<AccessContract["scope"]>,
  row?: string
): string {
  const carrier =
    row === undefined
      ? quoteIdent(scope.carrier)
      : `${row}.${quoteIdent(scope.carrier)}`
  return `${carrier} = ANY (ARRAY(${scopeSetSelect(scope)}))`
}

/**
 * Запит множини скоупів межі (`docs/architecture/rights.md`
 * «Політики читання»): функція множини виду, а службовому актору дослівної
 * функції — лише скоупи його факту рівня (спека М9 §5.2,
 * `simetra.rights_service_scope` над тим самим предикатом, що правило членства
 * й фільтр джерел): дослівна функція застосунку може читати рядок прийнятої
 * таблиці зі службовим користувачем чужого рівня. Без умови — рівно
 * `SELECT <функція>`, тож межа інших видів не змінюється. Одне місце для
 * політик, ядра, сховища, оракула каналу, знімка прав клієнта й межі видимості
 * пояснення прав (`explain-units`).
 */
export function scopeSetSelect(
  scope: NonNullable<AccessContract["scope"]>
): string {
  return scope.service === true
    ? `SELECT s.scope FROM ${scopeSetCall(scope)} AS s(scope) WHERE ${call(RIGHTS_FUNCTIONS.serviceScope, [uuidLiteral(scope.scopeKindId), "s.scope"])}`
    : `SELECT ${scopeSetCall(scope)}`
}

/**
 * Множина скоупів межі тенанта (`docs/architecture/rights.md`
 * «Політики читання»): функція членства чи — для дослівної функції виду —
 * завжди обгортка `simetra.rights_scope_set` (Р-F1-3). Під знімком актора
 * обгортка читає множину на початок транзакції (дослівна функція може читати
 * джерела прав), а без знімка — закрита функція, що несе закріплення скоупу:
 * функції проєкту платформа його не додасть. Кличе її лише запит межі
 * `scopeSetSelect` — одне місце для політик, ядра команди й пояснення
 * видимості.
 */
export function scopeSetCall(
  scope: NonNullable<AccessContract["scope"]>
): string {
  return scope.verbatim
    ? call(RIGHTS_FUNCTIONS.scopeSet, [uuidLiteral(scope.scopeKindId)])
    : `${qualified(scope.setFunction)}()`
}

/**
 * Множина скоупів кожного виду скоупу моделі — `scopeSetSelect` його таблиць,
 * упорядковано за видом. Одне джерело для `scopeSets` знімка прав клієнта й
 * оракула каналів прав підписки: клієнт підписується на канали саме тих
 * скоупів, які бачить у знімку.
 */
export function scopeKindSets(
  access: readonly AccessContract[]
): [kindId: string, set: string][] {
  const byKind = new Map<string, string>()
  for (const contract of access) {
    if (contract.scope === undefined) continue
    byKind.set(contract.scope.scopeKindId, scopeSetSelect(contract.scope))
  }
  return [...byKind].sort(([a], [b]) => compareStrings(a, b))
}

/**
 * Родина політики запису (`docs/architecture/rights.md`
 * «Політики запису й ядро команди»): кореневий рядок команди чи решта рядків.
 */
export type WriteFamily = "root" | "rest"

function boundedLabel(label: string): string {
  const bytes = new TextEncoder().encode(label)
  if (bytes.length <= RIGHTS_LABEL_BYTES) return label
  return `${clipUtf8(label, RIGHTS_LABEL_PREFIX_BYTES)}_${sha256HexSync(label).slice(0, 8)}`
}

/** Префікс не довший за `limit` байтів UTF-8, без розрізаного символу. */
function clipUtf8(text: string, limit: number): string {
  const encoder = new TextEncoder()
  let result = ""
  let used = 0
  for (const char of text) {
    const size = encoder.encode(char).length
    if (used + size > limit) break
    result += char
    used += size
  }
  return result
}

/**
 * Ролі, що читають таблицю контракту доступу (`SELECT` у `tableGrants`):
 * користувач завжди (рядки обмежують політики), ролі `publicRead` — з ним,
 * роль команд (`docs/architecture/rights.md` «Політики запису й ядро команди»)
 * — кожну таблицю з RLS. Одне правило й для `EXECUTE` функцій, які PostgreSQL
 * кличе, коли ці ролі читають чи пишуть таблицю (функція коду ключа регістра,
 * `docs/architecture/registers.md` «Таблиці й правила компілятора»).
 */
export function tableReaders(
  contract: Pick<AccessContract, "publicRead">
): GrantPurpose[] {
  return [...new Set<GrantPurpose>(["user", ...contract.publicRead, "command"])]
}

/**
 * Гранти таблиці виду (платформна спека §6.7): ACL таблиці належить
 * платформі. `PUBLIC` і кожна роль API спершу втрачають усе — типові привілеї
 * схеми провайдера дають їм і запис, і `TRUNCATE`, а табличний `REVOKE` знімає
 * й колонкові гранти. Ролі-читачі потім отримують лише `SELECT`. Порядок
 * «відкликання, потім грант» дає граф створення (ребро за ціллю), а не
 * порядок цього масиву. Кожен оператор — на одного отримувача: так гранти
 * читає extract.
 *
 * Читачі — `tableReaders` контракту; роль команд серед них, а з `command`
 * вона ще пише перелічені колонки: окремий оператор на привілей, порожній
 * перелік — без оператора. `REVOKE` їй не потрібен: типових привілеїв
 * провайдера вона не має, а зайве знімає дифф ACL рушія.
 *
 * `guestColumns` — колонковий `SELECT` гостю (читання опублікованих, Р-B2-5):
 * гість не серед `readers`, тож решта колонок йому закрита.
 *
 * `readColumns` — таблиця тримає колонки поза моделлю (відкладені, спека
 * промоції §5): читачі дістають `SELECT` переліком колонок моделі, бо
 * табличний відкрив би й відкладену. Роль команд лишається з табличним: ядра
 * команд беруть рядок цілим і відкладеного не віддають.
 */
export function tableGrants(
  table: QualifiedName,
  readers: readonly GrantPurpose[],
  command?: AccessContract["command"],
  guestColumns?: readonly string[],
  readColumns?: readonly string[]
): string[] {
  const apiRoles = PROVIDER_API_ROLES
  const target = `TABLE ${qualified(table)}`
  const commandRole = quoteIdent(PLATFORM_ROLES.command)
  const columns = (names: readonly string[]) =>
    names.map((name) => quoteIdent(name)).join(", ")
  return [
    `REVOKE ALL ON ${target} FROM PUBLIC;`,
    ...Object.values(apiRoles).map(
      (role) => `REVOKE ALL ON ${target} FROM ${quoteIdent(role)};`
    ),
    ...readers.map(
      (purpose) =>
        `GRANT SELECT${readColumns === undefined || purpose === "command" ? "" : ` (${columns(readColumns)})`} ON ${target} TO ${quoteIdent(grantRole(purpose))};`
    ),
    ...(guestColumns === undefined
      ? []
      : [
          `GRANT SELECT (${columns(guestColumns)}) ON ${target} TO ${quoteIdent(apiRoles.anonymous)};`,
        ]),
    ...(command === undefined
      ? []
      : [
          ...(command.insert.length === 0
            ? []
            : [
                `GRANT INSERT (${columns(command.insert)}) ON ${target} TO ${commandRole};`,
              ]),
          ...(command.update.length === 0
            ? []
            : [
                `GRANT UPDATE (${columns(command.update)}) ON ${target} TO ${commandRole};`,
              ]),
          ...(command.delete
            ? [`GRANT DELETE ON ${target} TO ${commandRole};`]
            : []),
        ]),
  ]
}

/** Гранти таблиці за її контрактом — один збір аргументів на обох викликачів. */
const contractGrants = (
  contract: AccessContract,
  readColumns?: readonly string[]
): string[] =>
  tableGrants(
    contract.table,
    tableReaders(contract),
    contract.command,
    contract.publishedRead?.guestColumns,
    readColumns
  )

/**
 * Одиниці з грантами читання переліком колонок для таблиць `tables` (спека
 * промоції §5): міняються `sql` і дерево, а ідентичність лишається, бо за нею
 * одиницю шукає порядок створення. Таблиця без контракту доступу — помилка:
 * її гранти пише застосунок, і мовчазний пропуск лишив би колонку відкритою.
 */
export function withColumnReads(
  units: readonly SqlUnit[],
  access: readonly AccessContract[],
  tables: readonly { table: QualifiedName; columns: readonly string[] }[],
  parse: SqlParser
): SqlUnit[] {
  const replaced = new Map<string, string>()
  for (const { table, columns } of tables) {
    const contract = access.find(
      (a) => a.table.schema === table.schema && a.table.name === table.name
    )
    if (contract === undefined)
      throw new Error(
        `internal: ${qualified(table)} has columns outside the model, but no access contract to narrow its read grants`
      )
    const narrowed = contractGrants(contract, columns)
    contractGrants(contract).forEach((sql, i) =>
      replaced.set(sql, narrowed[i]!)
    )
  }
  return units.map((unit) => {
    const sql = unit.generator === "access" ? replaced.get(unit.sql) : undefined
    return sql === undefined || sql === unit.sql
      ? unit
      : { ...unit, sql, tree: generatedUnit(sql, unit.schema, parse).tree }
  })
}

/** A read boundary of a table: the tenant one, the Users one or own rows only. */
export type ReadBoundary = "tenant" | "users" | "own"

/**
 * The read boundaries of a table (`docs/architecture/rights.md` «Політики
 * читання»): `tenant` for a scoped table whose `publicRead` does not open every
 * row, `users` for a Users table when users visibility is generated, `own` for
 * an object whose only extent is `own`. The first two are `RESTRICTIVE`
 * policies; `own` needs none, because no wider extent exists to restrict.
 */
export function readBoundaries(
  contract: AccessContract,
  visibleUsers: boolean
): readonly ReadBoundary[] {
  // Одне джерело для політик читання й ознаки сигналу
  // (`docs/architecture/realtime.md` «Сигнальний об'єкт»): інакше ознака могла
  // б розійтися з тим, що насправді обмежує читання.
  const boundaries: ReadBoundary[] = []
  // Умовний `publicRead` межу лишає: чернетку бачить лише свій тенант, а
  // опублікований рядок межа пропускає лівим диз'юнктом (`buildAccessUnits`).
  if (contract.scope !== undefined && !opensEveryRow(contract)) {
    boundaries.push("tenant")
  }
  if (visibleUsers && contract.users) boundaries.push("users")
  if (contract.ownOnly === true) boundaries.push("own")
  return boundaries
}

/**
 * Whether an object takes a change signal (реалтайм «Сигнальний об'єкт»): its
 * key is a single `uuid` column and no read boundary other than the tenant one
 * restricts its rows.
 */
export function signalObject(
  keyIsSingleUuid: boolean,
  boundaries: readonly ReadBoundary[]
): boolean {
  // Межу тенанта канал сигналу відтворює скоупом; межу «Користувачів» і межу
  // «лише власні» — ні: сигнал розкрив би id рядка, якого отримувач не бачить.
  return keyIsSingleUuid && boundaries.every((b) => b === "tenant")
}

/**
 * Whether an object of the compiled model takes a change signal: the one
 * entry for the runtime catalog and the kernel generator.
 */
export function isSignalObject(
  model: Pick<CompiledModel, "physical"> & {
    contracts: Pick<
      Contracts,
      | "access"
      | "registers"
      | "roles"
      | "users"
      | "membership"
      | "membershipSources"
    >
  },
  objectId: string
): boolean {
  // Канал регістра — окрема гілка (`registerChannelAccess`): він несе лише
  // `invalidate`. Скоуплений одинак має ключ з одного `uuid`, тож за самою
  // формою ключа дістав би другу гілку на той самий UUID.
  if (model.contracts.registers.some((r) => r.registerId === objectId))
    return false
  // Той самий вхід пише виклик сигналу в ядрі, тож рішення одне (реалтайм
  // «Сигнальний об'єкт»).
  const main = mainTableOf(model.physical, objectId)
  if (main === undefined) return false
  // Без контракту доступу (RLS вимкнено) політик немає, і межу читання не
  // доведено — сигнал не вмикаємо.
  const contract = model.contracts.access.find(
    (a) =>
      a.objectId === objectId &&
      a.table.schema === main.schema &&
      a.table.name === main.name
  )
  if (contract === undefined) return false
  const key = main.primaryKey?.columns ?? []
  const keyIsSingleUuid =
    key.length === 1 &&
    main.columns.find((c) => c.name === key[0])?.type === "uuid"
  return signalObject(
    keyIsSingleUuid,
    readBoundaries(contract, hasVisibleUsers(model.contracts))
  )
}

/**
 * The access contract of a register's main table when the register takes a
 * change channel (`docs/architecture/registers.md` «Сигнал»): every register
 * is read, by its records or by its movements, so the access contract of the
 * table decides. The one entry for the channel oracle, the runtime catalog and the signals of the movement functions and of the record set
 * kernel (`registerInvalidate`).
 */
export function registerChannelAccess(
  access: readonly AccessContract[],
  register: RegisterContract
): AccessContract | undefined {
  return access.find(
    (a) =>
      a.objectId === register.registerId &&
      a.table.schema === register.movements.schema &&
      a.table.name === register.movements.name
  )
}

/**
 * Виклик `signal_invalidate` каналу регістра (регістри «Сигнал»): адреса — за
 * тим самим контрактом доступу, що й гілка оракула, тож виклик не розійдеться з
 * каналом. Нескоуплений регістр шле на два нулі; `scopeValue` — SQL значення
 * скоупу, його питають лише у скоупленого.
 */
export function registerInvalidate(
  registerId: string,
  scope: AccessContract["scope"],
  scopeValue: (scope: NonNullable<AccessContract["scope"]>) => string
): string {
  const address =
    scope === undefined
      ? [uuidLiteral(ZERO_UUID), uuidLiteral(ZERO_UUID)]
      : [uuidLiteral(scope.scopeKindId), scopeValue(scope)]
  return `PERFORM ${qualified(SIGNAL_FUNCTIONS.invalidate)}(${[uuidLiteral(registerId), ...address].join(", ")});`
}

/** Контракти, з яких генератор будує політики прав і межі «Користувачів». */
export type AccessPolicyContracts = Pick<
  Contracts,
  | "rights"
  | "accessDimensions"
  | "roles"
  | "users"
  | "membership"
  | "membershipSources"
>

/**
 * Гранти й політики кожної таблиці виду — згенеровані одиниці без файлу, як
 * функції членства. Користувач читає таблицю завжди (рядки обмежують
 * політики), гість — лише з `publicRead: anon`.
 *
 * Політики (`docs/architecture/rights.md` «Політики читання»): межа тенанта —
 * `RESTRICTIVE` на читання й кожну команду запису; межа «Користувачів» —
 * `RESTRICTIVE` на читання; закритість для запиту з `act` — одна
 * `RESTRICTIVE` на всі команди; права читання — `PERMISSIVE` по одній на предикат
 * будівника умов (`rightsPredicates`), лише там, де є функції прав: без них
 * таблицю не відкриває жодна політика прав (fail-closed). Межі й права — для
 * ролі запиту користувача й ролі команд, ніколи для `anon`. Нескоуплена таблиця
 * без `publicRead` і без прав політик не має: доступ до рядків дає право, а не
 * платформа за замовчуванням. Запис ролі команд (`docs/architecture/rights.md`
 * «Політики запису й ядро команди») — запобіжник контексту й дві родини політик
 * запису (`writePolicies`), теж лише з функціями прав.
 */
export function buildAccessUnits(
  access: readonly AccessContract[],
  contracts: AccessPolicyContracts,
  physical: PhysicalSnapshot,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  const apiRoles = PROVIDER_API_ROLES
  const bounded = [apiRoles.user, PLATFORM_ROLES.command]
  const rightsOn = hasRightsFunctions(contracts)
  const visibleUsers = hasVisibleUsers(contracts)
  const sessionUser = hasSessionUser(contracts)
  const rightsById = new Map(
    tableRights(contracts.rights).map((c) => [c.objectId, c])
  )
  const policyLabel = rightsPolicyLabel(contracts)
  return access
    .flatMap((contract) => {
      const { table } = contract
      const names = accessPolicyNames(table)
      const policies: string[] = []
      const publicRead = contract.publicRead.length > 0
      const everyRow = opensEveryRow(contract)
      const boundaries = readBoundaries(contract, visibleUsers)
      if (contract.scope !== undefined) {
        // Некорельована форма: множину скоупів планувальник обчислює раз на
        // запит, а не викликає функцію на кожен рядок (§6.8). Межа —
        // `RESTRICTIVE`: жодна `PERMISSIVE`-політика прав її не розширює.
        const boundary = tenantBoundary(contract.scope)
        const restrict = (name: string, command: Command, clauses: Clauses) =>
          policies.push(
            policy(name, table, "RESTRICTIVE", command, bounded, clauses)
          )
        // Об'єкт із `publicRead` без умови свідомо відкриває всі рядки на
        // читання (§6.8, `docs/architecture/rights.md` «Політики читання»),
        // умовний — лише опубліковані поза межею; межа запису від форми прав не
        // залежить.
        if (boundaries.includes("tenant")) {
          restrict(names.scopeRead, "SELECT", {
            using: opensPublishedRows(contract)
              ? `(${publishedRow(contract, sessionUser)}) OR (${boundary})`
              : boundary,
          })
        }
        // Скоуп нового кореня — його власний `id`: межу нового тенанта дасть
        // право створення кореня (П4), а не множина моїх скоупів
        // (`docs/architecture/rights.md` «Політики запису й ядро команди»).
        if (!contract.root) {
          restrict(names.scopeInsert, "INSERT", { check: boundary })
        }
        restrict(names.scopeUpdate, "UPDATE", {
          using: boundary,
          check: boundary,
        })
        restrict(names.scopeDelete, "DELETE", { using: boundary })
      }
      if (boundaries.includes("users")) {
        // «Користувачі» нескоуплені, тож межа тенанта їх не обмежує: роль
        // рівня скоупу з `read@any` бачила б користувачів усіх тенантів. Скоуп,
        // де це право є, визначає сама межа (`docs/architecture/rights.md`
        // «Політики читання»).
        policies.push(
          policy(names.scopeRead, table, "RESTRICTIVE", "SELECT", bounded, {
            using: usersBoundary(
              tableOf(physical, table),
              must(contracts.users).keyColumn
            ),
          })
        )
      }
      if (contract.closedToAct === true) {
        policies.push(actClosedPolicy(table, bounded))
      }
      if (publicRead) {
        // Роль команд діє від імені користувача, якому ці рядки й так
        // відкриті (`docs/architecture/rights.md` «Політики читання»): без неї
        // `UPDATE … WHERE`, `DELETE … WHERE` і `INSERT … RETURNING` не бачили б
        // рядків, і політики запису були б мертві. Від функцій прав читання від
        // імені користувача не залежить.
        policies.push(
          policy(
            names.publicRead,
            table,
            "PERMISSIVE",
            "SELECT",
            [
              ...contract.publicRead.map((purpose) => apiRoles[purpose]),
              PLATFORM_ROLES.command,
            ],
            {
              using: renderConditions(
                publicReadConditions(contract, sessionUser),
                contract.published
              ),
            }
          )
        )
      }
      if (contract.publishedRead !== undefined) {
        // Опубліковані рядки «Мов» читають гість, користувач і роль команд
        // від його імені незалежно від функцій прав (Р-B2-5); решту рядків
        // відкривають лише політики прав читання нижче.
        policies.push(
          policy(
            names.publishedRead,
            table,
            "PERMISSIVE",
            "SELECT",
            [apiRoles.anonymous, apiRoles.user, PLATFORM_ROLES.command],
            {
              using: publishedReadUsing(
                quoteIdent(contract.publishedRead.stateColumn),
                contract.publishedRead.publishedState
              ),
            }
          )
        )
      }
      // Без функцій прав політика, що їх кличе, не застосувалась би;
      // `publicRead` без умови відкриває всі рядки й без прав
      // (`docs/architecture/rights.md` «Політики читання»), а чернетки умовного
      // читають лише за правами.
      const rights =
        contract.rights === undefined
          ? undefined
          : rightsById.get(contract.rights.objectId)
      if (
        rightsOn &&
        !everyRow &&
        rights?.actions.some((a) => a.action === "read") === true
      ) {
        const physicalTable = tableOf(physical, table)
        const main = must(mainTableOf(physical, rights.objectId))
        for (const predicate of rightsPredicates(
          rights,
          "read",
          physicalTable,
          main,
          "select"
        )) {
          policies.push(
            policy(
              names.rights(policyLabel(predicate, rights)),
              table,
              "PERMISSIVE",
              "SELECT",
              bounded,
              {
                using: predicate.conditions
                  .map((c) => renderCondition(c))
                  .join(" AND "),
              }
            )
          )
        }
      }
      // Похідна таблиця регістра пишеться лише механікою проведення, а
      // об'єкт без дії з DML запису команди не має
      // (`docs/architecture/rights.md` «Політики запису й ядро команди»).
      if (rightsOn && rights !== undefined && writesByCommandContract(rights)) {
        const physicalTable = tableOf(physical, table)
        if (physicalTable.origin.part === undefined) {
          policies.push(
            ...writePolicies(
              rights,
              physicalTable,
              must(mainTableOf(physical, rights.objectId)),
              names,
              (predicate) => policyLabel(predicate, rights)
            )
          )
        }
      }
      return [...contractGrants(contract), ...policies].map((sql): SqlUnit => ({
        ...generatedUnit(sql, table.schema, parse),
        ownerObjectId: contract.objectId,
        module,
        generator: "access",
      }))
    })
    .sort((a, b) => compareStrings(a.identity, b.identity))
}

const DMLS: readonly Dml[] = ["insert", "update", "delete"]
const DML_COMMAND = {
  insert: "INSERT",
  update: "UPDATE",
  delete: "DELETE",
} as const satisfies Record<Dml, Command>

/**
 * Запис ролі команд у таблицю об'єкта (`docs/architecture/rights.md`
 * «Політики запису й ядро команди»). Запобіжник контексту — `RESTRICTIVE` на
 * кожну команду: сувора `command_action()` або повертає дію, або кидає, тож
 * порожній чи відсутній контекст — відмова навіть там, де кореневої родини
 * немає (регістр).
 *
 * Дві родини `PERMISSIVE`, по політиці на предикат: дія команди діє лише над
 * кореневим рядком — він пишеться за правом дії контексту (`COMMAND_ACTION`);
 * будь-який інший рядок тієї самої команди — за правом природної дії свого DML
 * (`docs/architecture/rights.md` «Словник дій і граф вимог»), а DML без
 * природної дії «решти» не має (fail-closed). Умова родини порівнює ключ зі
 * скалярним підзапитом від сталої мітки — некорельована, як множини прав
 * (InitPlan, `docs/architecture/rights.md` «Форма предиката»). Таблиця без
 * ключа-`ref` (регістр відомостей, константа) кореневої родини не має, і
 * «решта» там — без умови родини. `INSERT` основної таблиці кореня виду скоупу
 * — лише коренева родина в булевій формі права створення.
 */
function writePolicies(
  rights: TableRightsContract,
  table: ObjectTable,
  main: ObjectTable,
  names: ReturnType<typeof accessPolicyNames>,
  label: (predicate: RightsPredicate) => string
): string[] {
  const roles = [PLATFORM_ROLES.command]
  const guard = `(SELECT ${call(COMMAND_FUNCTIONS.action)}) IS NOT NULL`
  const policies = [
    policy(names.commandInsert, table, "RESTRICTIVE", "INSERT", roles, {
      check: guard,
    }),
    policy(names.commandUpdate, table, "RESTRICTIVE", "UPDATE", roles, {
      using: guard,
      check: guard,
    }),
    policy(names.commandDelete, table, "RESTRICTIVE", "DELETE", roles, {
      using: guard,
    }),
  ]
  const key = rootFamilyKey(table, main)
  const root =
    key === undefined
      ? undefined
      : {
          key: quoteIdent(key),
          value: `(SELECT ${call(COMMAND_FUNCTIONS.root, [sqlLiteral(rights.kindLabel)])})`,
        }
  // Рядок ТЧ змінює зміст власника: на будь-який DML природна дія — `update`
  // власника (`docs/architecture/rights.md` «Політики запису й ядро команди»).
  const section = table.origin.tabularSectionId !== undefined
  // Вставка кореня виду скоупу — лише рядок кореня команди
  // (`docs/architecture/rights.md` «Політики запису й ядро команди»):
  // «решта рядків» основної таблиці кореня — інші тенанти, і нового кореня повз
  // команду його створення не буває.
  const rootTable =
    rights.root === true &&
    table.schema === rights.table.schema &&
    table.name === rights.table.name
  for (const dml of DMLS) {
    const add = (
      family: WriteFamily,
      action: string | typeof COMMAND_ACTION,
      prefix: string[]
    ) => {
      for (const predicate of rightsPredicates(
        rights,
        action,
        table,
        main,
        dml
      )) {
        const condition = [
          ...prefix,
          ...predicate.conditions.map((c) => renderCondition(c)),
        ].join(" AND ")
        policies.push(
          policy(
            names.write(dml, family, label(predicate)),
            table,
            "PERMISSIVE",
            DML_COMMAND[dml],
            roles,
            dml === "insert"
              ? { check: condition }
              : dml === "delete"
                ? { using: condition }
                : { using: condition, check: condition }
          )
        )
      }
    }
    if (root !== undefined) {
      add("root", COMMAND_ACTION, [`${root.key} = ${root.value}`])
    }
    const natural = rights.actions.find((a) =>
      a.natural.includes(section ? "update" : dml)
    )
    if (natural !== undefined && !(rootTable && dml === "insert")) {
      add(
        "rest",
        natural.action,
        root === undefined ? [] : [`${root.key} IS DISTINCT FROM ${root.value}`]
      )
    }
  }
  return policies
}

/**
 * Мітка політики прав без `read_`: обсяг, у контейнері —
 * `in_<мітка контейнера>_<обсяг>`; кілька носіїв власності розрізняє колонка
 * носія в цій таблиці. Одне місце для політик і для пояснення видимості
 * (`docs/architecture/rights.md` «Функції прав»): ім'я рядка пояснення — рівно
 * ім'я політики, яку він пояснює.
 */
export function rightsPolicyLabel(
  contracts: Pick<Contracts, "rights" | "accessDimensions">
): (predicate: RightsPredicate, contract: RightsContract) => string {
  const labels = {
    container: new Map(contracts.rights.map((c) => [c.objectId, c.kindLabel])),
    dimension: new Map(
      contracts.accessDimensions.map((d) => [
        d.dimensionId,
        toSnakeCase(d.name),
      ])
    ),
  }
  return (predicate, contract) => rightsLabel(predicate, contract, labels)
}

function rightsLabel(
  predicate: RightsPredicate,
  contract: RightsContract,
  labels: {
    container: ReadonlyMap<string, string>
    dimension: ReadonlyMap<string, string>
  }
): string {
  const inner = (extent: RightsPredicate["extent"]): string => {
    if (extent === "any" || extent === "as_container") return extent
    if (extent === "own") {
      return contract.ownership.length > 1
        ? `own_${must(predicate.carrier)}`
        : "own"
    }
    if ("dimensionId" in extent) {
      return must(labels.dimension.get(extent.dimensionId))
    }
    return `in_${must(labels.container.get(extent.container))}_${inner(extent.inner)}`
  }
  return inner(predicate.extent)
}

/**
 * Межа «Користувачів» — вираз `RESTRICTIVE`-політики читання таблиці
 * «Користувачів» (основної чи ТЧ). `row` — псевдонім рядка: функція запобіжника
 * (`simetra.rights_require`) повторює межу над рядком `EXISTS` тим самим
 * будівником, що й політика.
 */
export function usersBoundary(
  table: ObjectTable,
  keyColumn: string,
  row?: string
): string {
  const key = quoteIdent(usersKey(table, keyColumn))
  return `${row === undefined ? key : `${row}.${key}`} = ANY (ARRAY(SELECT ${call(RIGHTS_FUNCTIONS.visibleUsers)}))`
}

/** Колонка id користувача: ключ основної таблиці, у рядку ТЧ — `parent_id`. */
function usersKey(table: ObjectTable, keyColumn: string): string {
  if (table.origin.tabularSectionId === undefined) return keyColumn
  return styleFreeColumn(table, tabularParentColumn()).name
}

// Таблиця контракту доступу — завжди таблиця об'єкта (`accessContracts`).
function tableOf(physical: PhysicalSnapshot, name: QualifiedName) {
  return objectTable(
    must(
      physical.tables.find(
        (t) => t.schema === name.schema && t.name === name.name
      )
    )
  )
}

type Command = "ALL" | "SELECT" | "INSERT" | "UPDATE" | "DELETE"
interface Clauses {
  using?: string
  check?: string
}

function policy(
  name: string,
  table: QualifiedName,
  mode: "PERMISSIVE" | "RESTRICTIVE",
  command: Command,
  roles: readonly string[],
  { using, check }: Clauses
): string {
  const to = [...roles]
    .sort(compareStrings)
    .map((role) => quoteIdent(role))
    .join(", ")
  return (
    [
      `CREATE POLICY ${quoteIdent(name)} ON ${qualified(table)} AS ${mode} FOR ${command} TO ${to}`,
      ...(using === undefined ? [] : [`USING (${using})`]),
      ...(check === undefined ? [] : [`WITH CHECK (${check})`]),
    ].join(" ") + ";"
  )
}
