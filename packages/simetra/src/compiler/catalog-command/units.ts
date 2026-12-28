import {
  PLATFORM_SCHEMA,
  RIGHTS_COLUMNS,
  authorColumns,
  deletionMarkColumn,
  postedColumns,
  quoteIdent,
  type AttributeCase,
  type Dml,
  type LockAction,
  type PhysicalSnapshot,
  type PhysicalTable,
  COMMAND_CORE_ERRORS,
  ZERO_UUID,
  isTextEncodedType,
  jsonbBuildObject,
  provisionPrincipalMemberAction,
  provisionPrincipalUsersAction,
  rowWithoutSearch,
  type ChangeSignal,
} from "simetra/model"
import type { CompiledScopeKind } from "../compile"
import {
  tableRights,
  type AccessContract,
  type Contracts,
  type QualifiedName,
  type TableRightsContract,
} from "../contracts"
import { compareStrings } from "../diagnostics"
import { hierarchyLockSql, raiseFolderRule } from "../hierarchy-units"
import { LOCALS, ifThen, indent, local } from "../plpgsql-text"
import { CURRENT_USER } from "../membership-functions"
import { ACT_CLAIM_SQL, CURRENT_PIN } from "../platform/names"
import { isSignalObject, tenantBoundary } from "../access-units"
import { dollarTag } from "../movement-functions"
import {
  AUTHOR_CARRIER_SOURCES_FUNCTION,
  authorCarrierLinks,
  carrierCopyRead,
  type CarrierLink,
} from "../rights/carrier-units"
import { COMMAND_FUNCTIONS } from "../rights/command-units"
import {
  globalAdministerRights,
  hasRightsFunctions,
  scopeAdministerRights,
  uuidLiteral,
} from "../rights/functions"
import {
  INVITATION_PUT_FUNCTION,
  invitationPutFunction,
  type InvitationPutKind,
} from "../rights/invitation-put-units"
import { invitationIssueFunctionName } from "../rights/invitation-names"
import {
  PRINCIPAL_ENROLL_FUNCTION,
  PRINCIPAL_KEY_PUT_FUNCTION,
  PRINCIPAL_KEY_REVOKE_FUNCTION,
  PRINCIPAL_KEYS_OF_FUNCTION,
  PRINCIPAL_PROVISION_FUNCTION,
  PRINCIPAL_SESSION_FUNCTION,
  hasPrincipalKeys,
  principalProvisionFunctionName,
} from "../rights/principal-names"
import {
  principalEnrollFunction,
  principalKeyPutFunction,
  principalKeyRevokeFunction,
  principalKeysOfFunction,
  principalSessionFunction,
  type PrincipalKeyExpiry,
  type PrincipalKeyInput,
} from "../rights/principal-key-units"
import {
  principalProvisionFunction,
  type PrincipalProvisionGlobal,
  type PrincipalProvisionKind,
} from "../rights/principal-provision-units"
import {
  INVITATION_ACCEPT_FUNCTION,
  invitationAcceptFunction,
} from "../rights/invitation-accept-units"
import {
  rootCreatorFunction,
  rootCreatorFunctionName,
  type RootCreatorFacts,
} from "../rights/root-creator-units"
import { textNames, type CreationNode } from "../sql/dependencies"
import { executeGrants } from "../sql/execute-grants"
import { keyIdentity, qualifiedName, unitIdentity } from "../sql/identity"
import type { SqlParser } from "../sql/parse"
import type { PlpgsqlParser } from "../sql/plpgsql"
import { generatedUnit, type SqlUnit } from "../sql/units"
import { pinnedSettingsClause } from "../sql/head-settings"
import { sqlLiteral } from "../stages/model"
import { findStandardColumn, standardColumn } from "../standard-column"
import { rightsCheck } from "./rights-check"
import {
  lockActionsOf,
  memberCheckFunctionName,
  type CatalogCommandContract,
  type CatalogCommandSection,
  type CommandChoice,
  type CommandReference,
} from "./contracts"
import { memberCheckFunction } from "./member-check"
import { ROW_VERSION_SETTING } from "../mechanics-units"
import { SIGNAL_FUNCTIONS } from "../signal/names"

const q = quoteIdent
const relation = (t: { schema: string; name: string }) =>
  `${q(t.schema)}.${q(t.name)}`

const E = COMMAND_CORE_ERRORS

/**
 * Параметри ядер за позицією, а не за іменем: поле застосунку може зватися
 * так само (`LOCALS`). Імена в сигнатурах лишаються описом для читача.
 */
const ITEM = "$1"
const ROOT_ID = "$1"
const EXPECTED_VERSION = "$2"
const EXPECTED_VALUES = "$3"
const MARK = "$3"

/** Параметри `<t>_lock`: дія — перша, тож решта стоять не так, як у ядер запису. */
const LOCK = {
  action: "$1",
  root: "$2",
  version: "$3",
  values: "$4",
  keys: "$5",
} as const

/** `DETAIL` — SQL-вираз: літерал ключа чи конкатенація з `v_key`. */
export const invalid = (detail: string) =>
  `RAISE EXCEPTION USING ERRCODE = '${E.invalid.errcode}', MESSAGE = '${E.invalid.message}', DETAIL = ${detail};`
export const forbidden = (reason: string) =>
  `RAISE EXCEPTION USING ERRCODE = '${E.forbidden.errcode}', MESSAGE = '${E.forbidden.message}', DETAIL = '${reason}';`
export const posted = `RAISE EXCEPTION USING ERRCODE = '${E.posted.errcode}', MESSAGE = '${E.posted.message}';`
export const notPosted = `RAISE EXCEPTION USING ERRCODE = '${E.notPosted.errcode}', MESSAGE = '${E.notPosted.message}';`
const deletionMarked = `RAISE EXCEPTION USING ERRCODE = '${E.deletionMarked.errcode}', MESSAGE = '${E.deletionMarked.message}';`
export const noRight = forbidden(E.forbidden.noRight)
export const contextRefused = `RAISE EXCEPTION USING ERRCODE = '${E.context.errcode}', MESSAGE = '${E.context.message}', DETAIL = '${E.context.detail}';`
export const conflict = (detail: string, hint?: string) =>
  `RAISE EXCEPTION USING ERRCODE = '${E.conflict.errcode}', MESSAGE = '${E.conflict.message}', DETAIL = '${detail}'` +
  (hint === undefined ? "" : `, HINT = ${hint}`) +
  ";"

/** Відмова `choice.mismatch`: колонка реквізиту, у ТЧ ще й номер рядка від 1. */
const choiceMismatch = (table: PhysicalTable, column: string, line?: string) =>
  `RAISE EXCEPTION USING ERRCODE = '${E.choiceMismatch.errcode}', MESSAGE = '${E.choiceMismatch.message}', TABLE = ${sqlLiteral(table.name)}, COLUMN = ${sqlLiteral(column)}` +
  (line === undefined ? "" : `, DETAIL = ${line}::text`) +
  ";"

const textArray = (values: readonly string[]) =>
  `ARRAY[${values.map(sqlLiteral).join(", ")}]::text[]`

/**
 * Перевірка контексту фази (спека П4 §6.6): дія й корінь команди — ті, що
 * чекає функція. Одне джерело для ядер і привілейованих функцій рухів
 * (`label` — SQL-літерал мітки виду). Дій може бути кілька (читання для
 * контролю йде в `post` і в `unpost`); без контексту дія — `NULL`, тож
 * відмова.
 */
export const contextGuard = (
  label: string,
  actions: string | readonly string[],
  root: string
) => {
  const current = `(SELECT ${relation(COMMAND_FUNCTIONS.action)}())`
  const list = typeof actions === "string" ? [actions] : actions
  const action =
    list.length === 1
      ? `${current} IS DISTINCT FROM ${sqlLiteral(list[0]!)}`
      : `${current} IS NULL OR ${current} NOT IN (${list.map(sqlLiteral).join(", ")})`
  return ifThen(
    `${action} OR (SELECT ${relation(COMMAND_FUNCTIONS.root)}(${label})) IS DISTINCT FROM ${root}`,
    [contextRefused]
  )
}

/** Вхід генератора ядра довідника. */
export interface CatalogCommandInput {
  catalogCommands: readonly CatalogCommandContract[]
  contracts: Pick<
    Contracts,
    | "rights"
    | "access"
    | "registers"
    | "roles"
    | "users"
    | "membershipSources"
    | "membership"
    | "rightsCatalogs"
    | "assignmentSources"
    | "accessDimensions"
  >
  /**
   * Види скоупу: корінь і функція гранту творцю (спека П4 §6.13), запрошення
   * (спека запрошень §4), провізія службових користувачів (спека М9 §5.2).
   */
  scopeKinds: readonly Pick<
    CompiledScopeKind,
    | "id"
    | "physicalName"
    | "root"
    | "rootCreator"
    | "invitations"
    | "principals"
  >[]
  physical: PhysicalSnapshot
  attributeCase: AttributeCase
  module: string
  /** Строки ключів налаштування `principals` проєкту; немає — ключів немає. */
  principals?: PrincipalKeyExpiry
  /**
   * Чи є в проєкті читач закріплення `simetra.current_pin()` (Р-F1-2): ядро
   * кореня кличе його лише тоді, інакше посилалося б на відсутню функцію.
   */
  pinReader: boolean
  /** Одиниці інших генераторів: функції, які кличе тіло, — ребра `requires`. */
  units: readonly Pick<SqlUnit, "class" | "identity">[]
  parse: SqlParser
  plpgsql: PlpgsqlParser
}

/**
 * Генератор `catalogCommand` (спека П4 §6.6): `<t>_save` основної
 * таблиці довідника — замок, контекст, версія, перевірка права тими самими
 * предикатами, що й політики запису, посилання, ТЧ і рядок після запису.
 * Лише там, де є функції прав (як політики запису). `SECURITY INVOKER`:
 * кожен запис і кожне читання проходять RLS і гранти ролі команд, ядро лише
 * дає кодовану відмову раніше за сиру. `EXECUTE` — лише роль команд.
 *
 * Зміна завжди виконує `UPDATE` шапки самоприсвоєнням колонок, яких немає в
 * `p_item` (спека П4 §6.6): так зміна лише ТЧ підвищує версію тим самим шляхом.
 * Колонки ключа самоприсвоєння не торкається (спека П4 §6.6, `headerUpdate`).
 * Тригери платформи на таблиці довідника, які бачать цей `UPDATE`, і їхні
 * умови (жоден не має `UPDATE OF <колонки>`, інакше самоприсвоєння запускало
 * б його хибно; тест тримає це на деревах):
 * - механіка (`mechanics-units.ts`) — `BEFORE UPDATE` версії й дати зміни,
 *   без умови;
 * - авторство (`author-units.ts`) — `BEFORE INSERT OR UPDATE`, без умови;
 * - копії носіїв (`rights/carrier-units.ts`) — `BEFORE INSERT OR UPDATE`
 *   виведення; поширення — `AFTER UPDATE … WHEN (<копійовані колонки
 *   змінилися>)` і `AFTER INSERT`;
 * - ефекти дії (`rights/effects-units.ts`) — `AFTER INSERT OR DELETE` і
 *   `AFTER UPDATE … WHEN (contentChangeCondition)`;
 * - ієрархія (`hierarchy-units.ts`) — `AFTER UPDATE … WHEN (NEW.parent IS
 *   DISTINCT FROM OLD.parent)`;
 * - запобіжники довідників прав (`rights/guard-units.ts`) і підписки
 *   (`subscription-units.ts`) — без списку колонок.
 */
export function buildCatalogCommandUnits(
  input: CatalogCommandInput
): SqlUnit[] {
  const { contracts, parse } = input
  if (!hasRightsFunctions(contracts)) return []
  const rightsById = new Map(
    tableRights(contracts.rights).map((r) => [r.objectId, r])
  )
  const accessByTable = new Map(
    contracts.access.map((a) => [relation(a.table), a])
  )
  const authorLinks = new Set(
    authorCarrierLinks(input.physical, input.attributeCase).map(
      (l) => `${relation(l.table)}\0${l.through}`
    )
  )
  const unitOf =
    (contract: CatalogCommandContract, schema = contract.table.schema) =>
    (sql: string, requires?: readonly CreationNode[]): SqlUnit => ({
      ...generatedUnit(sql, schema, parse),
      ownerObjectId: contract.objectId,
      module: input.module,
      generator: "catalogCommand" as const,
      ...(requires === undefined ? {} : { requires }),
    })
  const withGrants = (
    unit: (sql: string, requires?: readonly CreationNode[]) => SqlUnit,
    signature: string,
    sql: string,
    units: readonly Pick<SqlUnit, "class" | "identity">[]
  ) => [
    unit(sql, bodyRequires(sql, { ...input, units })),
    ...executeGrants(signature, ["command"]).map((grant) => unit(grant)),
  ]
  const commands = input.catalogCommands.filter((c) =>
    rightsById.has(c.objectId)
  )
  const byObject = new Map(commands.map((c) => [c.objectId, c]))
  // Перевірка рядка членства — на кожному довіднику членства (спека П4
  // §6.12, §6.13): її кличе ядро кореня й інструмент обслуговування.
  const units: SqlUnit[] = contracts.membership.flatMap((membership) => {
    const contract = byObject.get(membership.objectId)
    if (contract === undefined) return []
    return withGrants(
      unitOf(contract),
      `${relation(memberCheckFunctionName(contract.table))}(jsonb, uuid)`,
      memberCheckFunction(contract, membership),
      input.units
    )
  })
  // Функція гранту творцю — на кожен вид скоупу з роллю `rootCreator`.
  const creators = rootCreators(input, byObject)
  for (const { root, facts } of creators.values()) {
    units.push(
      ...withGrants(
        unitOf(root, PLATFORM_SCHEMA),
        `${relation(facts.fn)}(uuid, uuid, jsonb)`,
        rootCreatorFunction(facts),
        // Функція гранту кличе перевірку членства цього генератора.
        [...input.units, ...units]
      )
    )
  }
  // Запис запрошення — одна функція на проєкт (спека запрошень §4); її
  // кличе ядро видачі довідника членства кожного виду з запрошеннями.
  const invitations = invitationKinds(input, byObject)
  if (invitations.length > 0) {
    const put = (sql: string, requires?: readonly CreationNode[]): SqlUnit => ({
      ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
      module: input.module,
      generator: "catalogCommand" as const,
      ...(requires === undefined ? {} : { requires }),
    })
    const sql = invitationPutFunction(
      invitations.map((i) => i.facts),
      contracts,
      input.physical,
      input.attributeCase
    )
    // Прийняття (спека запрошень §5) — теж одна функція на проєкт, гілка
    // на кожен вид; кличе її T3 у власній транзакції команди.
    const accept = invitationAcceptFunction(
      invitations.map(({ member, facts }) => ({
        ...facts,
        member: {
          access: must(accessByTable.get(relation(member.table))),
          rights: must(rightsById.get(member.objectId)),
          main: member.table,
          updateAction: member.actions.update,
        },
      })),
      contracts,
      input.physical,
      input.attributeCase
    )
    units.push(
      put(sql, bodyRequires(sql, { ...input, units: input.units })),
      ...executeGrants(`${relation(INVITATION_PUT_FUNCTION)}(uuid, bytea)`, [
        "command",
      ]).map((grant) => put(grant)),
      put(accept, bodyRequires(accept, { ...input, units: input.units })),
      ...executeGrants(`${relation(INVITATION_ACCEPT_FUNCTION)}(bytea)`, [
        "command",
      ]).map((grant) => put(grant))
    )
  }
  // Провізія службового користувача (спека М9 §5.2): одна функція запису на
  // проєкт; її кличуть ядра рівня скоупу на довідниках членства й ядро
  // глобального рівня на «Користувачах».
  const principals = principalKinds(input, byObject, rightsById)
  const principalGlobal = principalGlobalOf(contracts, rightsById)
  if (
    contracts.users !== undefined &&
    (principals.length > 0 || principalGlobal !== undefined)
  ) {
    const put = (sql: string, requires?: readonly CreationNode[]): SqlUnit => ({
      ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
      module: input.module,
      generator: "catalogCommand" as const,
      ...(requires === undefined ? {} : { requires }),
    })
    const sql = principalProvisionFunction(
      principals.map((p) => p.facts),
      principalGlobal,
      contracts.users,
      contracts,
      input.physical,
      input.attributeCase
    )
    units.push(
      put(sql, bodyRequires(sql, { ...input, units: input.units })),
      ...executeGrants(
        `${relation(PRINCIPAL_PROVISION_FUNCTION)}(uuid, uuid, text, text)`,
        ["command"]
      ).map((grant) => put(grant))
    )
  }
  // Ключі принципала (спека ключів §5.3, §5.4): п'ять функцій на проєкт.
  if (
    contracts.users !== undefined &&
    hasPrincipalKeys(input.principals, contracts.users)
  ) {
    const put = (sql: string, requires?: readonly CreationNode[]): SqlUnit => ({
      ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
      module: input.module,
      generator: "catalogCommand" as const,
      ...(requires === undefined ? {} : { requires }),
    })
    const keys: PrincipalKeyInput = {
      levels: principalKeyLevels(contracts, rightsById),
      users: contracts.users,
      contracts,
      physical: input.physical,
      style: input.attributeCase,
      expiry: input.principals!,
    }
    const functions: [QualifiedName, string, string][] = [
      [
        PRINCIPAL_KEY_PUT_FUNCTION,
        "uuid, bytea",
        principalKeyPutFunction(keys),
      ],
      [
        PRINCIPAL_KEY_REVOKE_FUNCTION,
        "uuid, uuid",
        principalKeyRevokeFunction(keys),
      ],
      [PRINCIPAL_KEYS_OF_FUNCTION, "uuid", principalKeysOfFunction(keys)],
      [
        PRINCIPAL_ENROLL_FUNCTION,
        "bytea, bytea",
        principalEnrollFunction(keys),
      ],
      [PRINCIPAL_SESSION_FUNCTION, "bytea", principalSessionFunction(keys)],
    ]
    for (const [fn, args, sql] of functions) {
      units.push(
        put(sql, bodyRequires(sql, { ...input, units: input.units })),
        ...executeGrants(`${relation(fn)}(${args})`, ["command"]).map((grant) =>
          put(grant)
        )
      )
    }
  }
  // Ядро кореня кличе перевірку членства й функцію гранту цього генератора.
  const known = [...input.units, ...units]
  // Ознаку `signal` каталогу рантайму й виклик сигналу вирішує одне джерело —
  // `isSignalObject` (`docs/architecture/realtime.md` «Сигнальний об'єкт»).
  const signalModel = {
    physical: input.physical,
    contracts,
  }
  for (const contract of commands) {
    const rights = rightsById.get(contract.objectId)!
    const access = accessByTable.get(relation(contract.table))
    const parts = coreParts(contract, {
      rights,
      access,
      attributeCase: input.attributeCase,
      authorLink: (link) =>
        authorLinks.has(`${relation(link.table)}\0${link.through}`),
      signal:
        access === undefined || !isSignalObject(signalModel, contract.objectId)
          ? undefined
          : {
              objectId: contract.objectId,
              scopeKindId: access.scope?.scopeKindId ?? ZERO_UUID,
              ...(access.scope === undefined
                ? {}
                : { carrier: access.scope.carrier }),
            },
    })
    // Функція є рівно для тих дій, що їх дав контракт (спека П4 §6.6): позначки
    // немає в «Користувачів», видалення — лише в «Призначень», ядро
    // створення — лише в кореня виду скоупу (спека П4 §6.13).
    const {
      markDeletion,
      delete: remove,
      createRoot,
      publish,
      unpublish,
    } = contract.functions
    const functions: { fn: QualifiedName; args: string; sql: string }[] = [
      {
        fn: contract.functions.save,
        args: "jsonb, bigint, jsonb",
        sql: saveFunction(contract, parts),
      },
      {
        fn: contract.functions.lock,
        args: "text, uuid, bigint, jsonb, text[]",
        sql: lockFunction(contract, parts),
      },
      ...(markDeletion === undefined ||
      contract.actions.markDeletion === undefined
        ? []
        : [
            {
              fn: markDeletion,
              args: "uuid, bigint, boolean",
              sql: markDeletionFunction(
                contract,
                markDeletion,
                contract.actions.markDeletion,
                parts
              ),
            },
          ]),
      ...(publish === undefined || contract.actions.publish === undefined
        ? []
        : [
            {
              fn: publish,
              args: "uuid, bigint",
              sql: publicationFunction(
                contract,
                publish,
                contract.actions.publish,
                true,
                parts
              ),
            },
          ]),
      ...(unpublish === undefined || contract.actions.unpublish === undefined
        ? []
        : [
            {
              fn: unpublish,
              args: "uuid, bigint",
              sql: publicationFunction(
                contract,
                unpublish,
                contract.actions.unpublish,
                false,
                parts
              ),
            },
          ]),
      ...(remove === undefined || contract.actions.delete === undefined
        ? []
        : [
            {
              fn: remove,
              args: "uuid, bigint",
              sql: deleteFunction(
                contract,
                remove,
                contract.actions.delete,
                parts
              ),
            },
          ]),
      ...postingKernels(contract, parts),
      ...(createRoot === undefined || contract.actions.createRoot === undefined
        ? []
        : [
            {
              fn: createRoot,
              args: "jsonb, jsonb, uuid",
              sql: createRootFunction(
                contract,
                createRoot,
                contract.actions.createRoot,
                parts,
                creators.get(contract.objectId),
                input.pinReader
              ),
            },
          ]),
    ]
    const invitation = invitations.find(
      (i) => i.member.objectId === contract.objectId
    )
    if (invitation !== undefined) {
      functions.push({
        fn: invitationIssueFunctionName(contract.table),
        args: "uuid, bytea",
        sql: invitationIssueFunction(contract, invitation, parts),
      })
    }
    const principal = principals.find(
      (p) => p.member.objectId === contract.objectId
    )
    if (principal !== undefined) {
      functions.push({
        fn: principalProvisionFunctionName(contract.table),
        args: "uuid, uuid, text, text",
        sql: principalProvisionMemberFunction(contract, principal.facts, parts),
      })
    }
    if (
      principalGlobal !== undefined &&
      contract.objectId === contracts.users?.objectId
    ) {
      functions.push({
        fn: principalProvisionFunctionName(contract.table),
        args: "uuid, text, text",
        sql: principalProvisionUsersFunction(contract, principalGlobal, parts),
      })
    }
    for (const { fn, args, sql } of functions) {
      units.push(
        ...withGrants(unitOf(contract), `${relation(fn)}(${args})`, sql, known)
      )
    }
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}

/** Корінь виду з творцем: довідник членства й факти функції гранту. */
interface RootCreator {
  root: CatalogCommandContract
  member: CatalogCommandContract
  facts: RootCreatorFacts
}

/**
 * Факти функції гранту творцю на кожен вид скоупу з `rootCreator`
 * (`CompiledScopeKind.rootCreator`, спека П4 §6.13), за id кореня. Корінь без
 * ядра створення факту не має (`rootCreatedByCommand`), а команди членства й
 * «Призначень ролей» гарантують діагностики `rights.root-creator-*`;
 * без них функції гранту немає, а ядро кликало б
 * неіснуючу — тож відсутність тут — дефект компілятора.
 */
function rootCreators(
  input: Pick<
    CatalogCommandInput,
    "contracts" | "scopeKinds" | "attributeCase"
  >,
  byObject: ReadonlyMap<string, CatalogCommandContract>
): Map<string, RootCreator> {
  const { contracts } = input
  const result = new Map<string, RootCreator>()
  for (const kind of input.scopeKinds) {
    const creator = kind.rootCreator
    if (creator === undefined || !("objectId" in kind.root)) continue
    const role = contracts.roles.find((r) => r.roleId === creator.role)
    const membership = contracts.membership.find(
      (m) => m.objectId === creator.membership
    )
    const root = byObject.get(kind.root.objectId)
    const member = byObject.get(creator.membership)
    const assignments = byObject.get(creator.assignments)
    if (
      role === undefined ||
      membership === undefined ||
      root?.actions.createRoot === undefined ||
      member?.actions.create === undefined ||
      assignments?.actions.create === undefined ||
      assignments.scopeColumn === undefined
    ) {
      throw new Error(
        `internal: scope kind ${kind.id} has a root creator without root, membership or assignments command`
      )
    }
    const column = (
      def: (typeof RIGHTS_COLUMNS)[keyof typeof RIGHTS_COLUMNS]
    ) => standardColumn(assignments.table, def, input.attributeCase).name
    result.set(root.objectId, {
      root,
      member,
      facts: {
        kindId: kind.id,
        fn: rootCreatorFunctionName(kind),
        root: { kindLabel: root.kindLabel, action: root.actions.createRoot },
        role,
        membership: {
          table: member.table,
          kindLabel: member.kindLabel,
          action: member.actions.create,
          key: membership.keyColumn,
          scope: membership.scopeColumn,
          user: membership.userColumn,
          check: memberCheckFunctionName(member.table),
          columns: member.createKeys.map((name) => ({
            name,
            default: defaultOf(member.table, name),
          })),
        },
        assignments: {
          table: assignments.table,
          kindLabel: assignments.kindLabel,
          action: assignments.actions.create,
          key: assignments.key,
          scope: assignments.scopeColumn,
          subject: column(RIGHTS_COLUMNS.subject),
          archetype: column(RIGHTS_COLUMNS.archetype),
        },
      },
    })
  }
  return result
}

/** Вид із запрошеннями: команда довідника членства й факти запису. */
interface InvitationKind {
  member: CatalogCommandContract
  facts: InvitationPutKind
}

/**
 * Факти видачі на кожен вид із запрошеннями (`CompiledScopeKind.invitations`,
 * спека запрошень §4). Довідник членства з таким видом завжди має ядро
 * `update`, а «Призначення ролей» — довідник прав рівня виду: відсутність —
 * дефект компілятора, як у функції гранту творцю.
 */
function invitationKinds(
  input: Pick<
    CatalogCommandInput,
    "contracts" | "scopeKinds" | "attributeCase" | "physical"
  >,
  byObject: ReadonlyMap<string, CatalogCommandContract>
): InvitationKind[] {
  const { contracts } = input
  return input.scopeKinds.flatMap((kind): InvitationKind[] => {
    if (kind.invitations === undefined) return []
    const {
      membership: memberId,
      assignments,
      expiresInHours,
    } = kind.invitations
    const member = byObject.get(memberId)
    const membership = contracts.membership.find((m) => m.objectId === memberId)
    const catalog = contracts.rightsCatalogs.find(
      (c) => c.assignments.objectId === assignments
    )
    const assignmentsLabel = contracts.rights.find(
      (r) => r.objectId === assignments
    )?.kindLabel
    if (
      member === undefined ||
      membership === undefined ||
      catalog === undefined ||
      assignmentsLabel === undefined
    ) {
      throw new Error(
        `internal: scope kind ${kind.id} has invitations without membership command or role assignments`
      )
    }
    const deletion = findStandardColumn(
      member.table,
      deletionMarkColumn(),
      input.attributeCase
    )?.name
    return [
      {
        member,
        facts: {
          kindId: kind.id,
          kindLabel: member.kindLabel,
          assignmentsLabel,
          membership: {
            table: member.table,
            key: membership.keyColumn,
            scope: membership.scopeColumn,
            user: membership.userColumn,
            ...(deletion === undefined ? {} : { deletion }),
          },
          catalog,
          expiresInHours,
        },
      },
    ]
  })
}

/**
 * Факти провізії рівня скоупу на кожен вид з `principals`
 * (`CompiledScopeKind.principals`, спека М9 §5.2): довідник членства з
 * командою й правами, «Призначення ролей» рівня. Без них ядра провізії немає,
 * а дія є — тож відсутність тут — дефект компілятора, як у запрошень.
 */
function principalKinds(
  input: Pick<
    CatalogCommandInput,
    "contracts" | "scopeKinds" | "attributeCase"
  >,
  byObject: ReadonlyMap<string, CatalogCommandContract>,
  rightsById: ReadonlyMap<string, TableRightsContract>
): { member: CatalogCommandContract; facts: PrincipalProvisionKind }[] {
  const { contracts } = input
  return input.scopeKinds.flatMap((kind) => {
    if (kind.principals === undefined) return []
    const { membership: memberId, assignments } = kind.principals
    const member = byObject.get(memberId)
    const membership = contracts.membership.find((m) => m.objectId === memberId)
    const rights = rightsById.get(memberId)
    const assignmentsLabel = rightsById.get(assignments)?.kindLabel
    if (
      member === undefined ||
      membership === undefined ||
      rights === undefined ||
      assignmentsLabel === undefined
    ) {
      throw new Error(
        `internal: scope kind ${kind.id} has principals without membership command or role assignments`
      )
    }
    const deletion = findStandardColumn(
      member.table,
      deletionMarkColumn(),
      input.attributeCase
    )?.name
    return [
      {
        member,
        facts: {
          kindId: kind.id,
          kindLabel: member.kindLabel,
          assignmentsLabel,
          membership: {
            table: member.table,
            key: membership.keyColumn,
            scope: membership.scopeColumn,
            user: membership.userColumn,
            version: member.versionColumn,
            ...(deletion === undefined ? {} : { deletion }),
          },
          member: {
            rights,
            main: member.table,
            updateAction: member.actions.update,
          },
        },
      },
    ]
  })
}

/**
 * Провізія глобального рівня (спека М9 §5.2): «Користувачі» мають дію
 * `provisionPrincipal` — те саме рішення (`principalTargets`), що дало її
 * контракту прав, — і глобальні «Призначення ролей», чий `administerRights`
 * судить ядро.
 */
function principalGlobalOf(
  contracts: CatalogCommandInput["contracts"],
  rightsById: ReadonlyMap<string, TableRightsContract>
): PrincipalProvisionGlobal | undefined {
  const users =
    contracts.users === undefined
      ? undefined
      : rightsById.get(contracts.users.objectId)
  if (
    users === undefined ||
    !users.actions.some((a) => a.action === provisionPrincipalUsersAction.name)
  )
    return undefined
  const global = contracts.rightsCatalogs.find(
    (c) => c.level.level === "global"
  )
  const assignmentsLabel =
    global === undefined
      ? undefined
      : rightsById.get(global.assignments.objectId)?.kindLabel
  if (assignmentsLabel === undefined)
    throw new Error("internal: Users provision without global role assignments")
  return { usersLabel: users.kindLabel, assignmentsLabel }
}

/**
 * Рівні, на яких може жити принципал (спека ключів §5.3): кожен довідник прав
 * із міткою своїх «Призначень ролей» — гейта `administerRights` рівня.
 */
function principalKeyLevels(
  contracts: CatalogCommandInput["contracts"],
  rightsById: ReadonlyMap<string, TableRightsContract>
): PrincipalKeyInput["levels"] {
  return contracts.rightsCatalogs.map((catalog) => {
    const assignmentsLabel = rightsById.get(
      catalog.assignments.objectId
    )?.kindLabel
    if (assignmentsLabel === undefined)
      throw new Error(
        `internal: rights catalog ${catalog.assignments.objectId} without role assignments contract`
      )
    return { catalog, assignmentsLabel }
  })
}

/**
 * Ребра `requires` тіла: граф тіл plpgsql не читає, тож таблиці й функції,
 * які називають вирази тіла, — явні ребра. Функції — лише ті, що їх дають
 * інші генератори (вбудовані порядку не потребують); таблиці — зі знімка.
 */
export function bodyRequires(
  sql: string,
  input: Pick<CatalogCommandInput, "physical" | "units" | "parse" | "plpgsql">
): CreationNode[] {
  const parsed = input.plpgsql(sql)
  if (!parsed.ok || parsed.fn === undefined) {
    throw new Error(
      `internal: command core body does not parse: ${parsed.ok ? "" : parsed.message}\n${sql}`
    )
  }
  const texts = parsed.fn.statements.flatMap((s) =>
    s.expressions.map((e) =>
      e.parseMode === 0
        ? e.query
        : `SELECT ${e.parseMode >= 3 ? e.query.slice(e.query.indexOf(":=") + 2) : e.query}`
    )
  )
  const nodes = new Map<string, CreationNode>()
  for (const text of texts) {
    const found = textNames(text, input.parse)
    for (const space of ["rel", "type"] as const) {
      for (const name of found(space)) {
        const table = input.physical.tables.find(
          (t) => t.schema === name.schema && t.name === name.name
        )
        if (table !== undefined) {
          nodes.set(unitIdentity("table", table.schema, table.name), {
            type: "table",
            schema: table.schema,
            name: table.name,
          })
        }
      }
    }
    for (const name of found("proc")) {
      if (name.schema === undefined) continue
      // Префікс ідентичності — за правилом `identity.ts`: сирий `схема.ім'я`
      // не збігся б із функцією `"F"`, і ребро до неї мовчки зникло б.
      const prefix = `${keyIdentity("function", qualifiedName(name.schema, name.name))}(`
      for (const unit of input.units) {
        if (unit.class === "function" && unit.identity.startsWith(prefix)) {
          nodes.set(unit.identity, { type: "unit", identity: unit.identity })
        }
      }
    }
  }
  return [...nodes.entries()]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([, node]) => node)
}

interface CoreFacts {
  rights: TableRightsContract
  access: AccessContract | undefined
  attributeCase: AttributeCase
  authorLink: (link: CarrierLink) => boolean
  /**
   * Сигнальний об'єкт (реалтайм «Сигнальний об'єкт»); немає — ядро сигналу не
   * шле.
   */
  signal: SignalTarget | undefined
}

/** Канал сигналу об'єкта: вид скоупу й колонка-носій скоупу рядка. */
interface SignalTarget {
  objectId: string
  /** Вид скоупу каналу; нескоуплений — `ZERO_UUID`. */
  scopeKindId: string
  /** Носій скоупу основної таблиці (у кореня — його `id`); немає — нескоуплений. */
  carrier?: string
}

/** Значення колонки за замовчуванням зі знімка чи `NULL`. */
export function defaultOf(table: PhysicalTable, column: string): string {
  return table.columns.find((c) => c.name === column)?.default ?? "NULL"
}

/** Колонки, які результат віддає текстом: `numeric` і `bigint` T3 читає рядками (Рт1). */
function textColumns(table: PhysicalTable, row: string): string | undefined {
  const columns = table.columns.filter((c) => isTextEncodedType(c.type))
  if (columns.length === 0) return undefined
  // Шматки по 50 пар: один виклик на широку таблицю перевищив би ліміт 100
  // аргументів, і ядро впало б лише на першому виконанні.
  return jsonbBuildObject(
    columns.map(
      (c) =>
        `${sqlLiteral(c.name)}, ${row}.${q(c.name)}::${c.type.endsWith("[]") ? "text[]" : "text"}`
    )
  )
}

/**
 * Рядок результату ядра: `to_jsonb` без колонок, що не є полями сутності
 * (нормалізовані колонки пошуку), — те саме правило, що й у картки читання
 * (`rowWithoutSearch`), тож форма одна (Рт1). `whole` — рядок цілком: у
 * змінної-запису це її ім'я, у псевдоніма таблиці — `<псевдонім>.*`, бо голе
 * ім'я спершу шукається серед колонок.
 */
export const rowJson = (table: PhysicalTable, row: string, whole = row) => {
  const text = textColumns(table, row)
  const json = rowWithoutSearch(
    `to_jsonb(${whole})`,
    table.columns.filter((c) => c.origin.searchOf !== undefined)
  )
  return text === undefined ? json : `${json} || ${text}`
}

/**
 * Умова «поле бази розійшлося з рядком «до»» CAS за полями (спека П4 §6.6):
 * лише ключі, задані в `p_expected_values`; порівняння — у кодуванні
 * результату ядра (`v_expected`/`v_current` — `rowJson` бази й «до»), тож
 * рівність є й для типів без `=`, а typmod однаково приводить обидва боки.
 * Правило одне й для `json`: дублі ключів і пробіли, яких не показує жодне
 * читання й жоден результат ядра, — не зміна. `names` дає викликач: місце бази
 * полів у ядер різне, а ядро набору записів бере її з елемента масиву.
 */
export function fieldsDiffer(
  table: PhysicalTable,
  keys: readonly string[],
  names: {
    /** Об'єкт, чиї ключі називають поля звірки. */
    named: string
    expected: string
    current: string
  } = {
    named: EXPECTED_VALUES,
    expected: "v_expected",
    current: "v_current",
  }
): string {
  return keys
    .map(
      (c) =>
        `(${names.named} ? ${sqlLiteral(c)} AND (${names.expected} -> ${sqlLiteral(c)}) IS DISTINCT FROM (${names.current} -> ${sqlLiteral(c)}))`
    )
    .join(" OR ")
}

/** Обмеження, чий `23505` означає «той самий ключ»: первинний ключ і `UNIQUE (scope, key)`. */
function keyConstraints(table: PhysicalTable, key: string): string[] {
  const scope = table.columns.find(
    (c) => c.origin.scopeKindId !== undefined && c.name !== key
  )?.name
  const names = [
    ...(table.primaryKey === undefined ? [] : [table.primaryKey.name]),
    ...table.uniques
      .filter(
        (u) =>
          scope !== undefined &&
          u.columns.length === 2 &&
          u.columns.includes(scope) &&
          u.columns.includes(key)
      )
      .map((u) => u.name),
  ]
  return names
}

/** Значення й попереднє значення колонки посилання в одному рядку. */
export interface ReferenceRow {
  value: (column: string) => string
  old?: (column: string) => string
  /** Значення скоупу рядка; немає — таблиця нескоуплена. */
  scope?: string
  /** Вид скоупу рядка: умова скоупу цілі — лише того самого виду. */
  scopeKindId?: string
  /** Прийнята ціль невидима, і запиту до неї в умові немає (`actBranches`). */
  hidden?: boolean
}

/**
 * Умова «значення посилання порушене» для одного рядка (спека П4 §6.6):
 * нове чи змінене значення має бути видимим рядком цілі під командою.
 * Скоуп `single` звіряє, лише коли його не тримає складений FK
 * (`scopeHeld`); пара FK не має, тож звіряє завжди. Звірка — для цілі того
 * самого виду, крім `crossScope`. Ціль — корінь того самого виду: колонка скоупу цілі — сам її
 * ключ, тож умова та сама.
 */
export function referenceViolations(
  reference: CommandReference,
  row: ReferenceRow
): { column: string; condition: string }[] {
  const scoped = (target: PhysicalTable, alias: string) => {
    if (
      reference.crossScope === true ||
      row.scope === undefined ||
      row.scopeKindId === undefined
    )
      return ""
    const column = target.columns.find(
      (c) => c.origin.scopeKindId === row.scopeKindId
    )
    return column === undefined
      ? ""
      : ` AND ${alias}.${q(column.name)} = ${row.scope}`
  }
  const visible = (
    target: PhysicalTable,
    key: string,
    value: string,
    withScope: boolean
  ) =>
    `EXISTS (SELECT 1 FROM ${relation(target)} g WHERE g.${q(key)} = ${value}${withScope ? scoped(target, "g") : ""})`

  if (reference.form === "single") {
    const value = row.value(reference.column)
    const old = row.old?.(reference.column)
    // Свій id викликач і так знає: наявність свого рядка «Користувачів»
    // нічого не розкриває, а без права на них посилання на себе (носій
    // власності) відмовляло б завжди (спека П4 §6.6). Чужий id — як був.
    // `IS TRUE`: в аноніма `current_user_id()` — `NULL`, і `NOT (NULL OR
    // false)` дав би `NULL` — перевірка мовчки пропустила б посилання.
    const target = (id: string) => {
      if (row.hidden && reference.adopted) return "false"
      const found = visible(
        reference.target,
        reference.targetKey,
        id,
        !reference.scopeHeld
      )
      return reference.users === true
        ? `((${id} = (SELECT simetra.current_user_id())) IS TRUE OR ${found})`
        : found
    }
    if (!reference.array) {
      return [
        {
          column: reference.column,
          condition: `${value} IS NOT NULL${old === undefined ? "" : ` AND ${value} IS DISTINCT FROM ${old}`} AND NOT ${target(value)}`,
        },
      ]
    }
    return [
      {
        column: reference.column,
        // Новизна елемента — `IS NOT TRUE`: `<> ALL` над старим масивом з `NULL`
        // дає `NULL`, і новий елемент мовчки пропустив би перевірку видимості й
        // скоупу, а FK на елементи масиву немає — це єдиний захист.
        condition: `EXISTS (SELECT 1 FROM unnest(${value}) AS a(v) WHERE a.v IS NOT NULL${old === undefined ? "" : ` AND (a.v = ANY (coalesce(${old}, '{}'))) IS NOT TRUE`} AND NOT ${target("a.v")})`,
      },
    ]
  }
  const labels = textArray(reference.targets.map((t) => t.label))
  // В дужках: умову `IF` plpgsql читає до першого `THEN` поза дужками, а
  // `CASE` має власні `THEN`.
  const target = (label: string, id: string) =>
    `(CASE ${label} ${reference.targets
      .map(
        (t) =>
          `WHEN ${sqlLiteral(t.label)} THEN ${row.hidden && t.adopted ? "false" : visible(t.table, t.key, id, true)}`
      )
      .join(" ")} ELSE true END)`
  const type = row.value(reference.typeColumn)
  const id = row.value(reference.idColumn)
  if (!reference.array) {
    const changed =
      row.old === undefined
        ? ""
        : ` AND (${type} IS DISTINCT FROM ${row.old(reference.typeColumn)} OR ${id} IS DISTINCT FROM ${row.old(reference.idColumn)})`
    return [
      {
        column: reference.typeColumn,
        condition: `${type} IS NOT NULL${changed} AND ${type} <> ALL (${labels})`,
      },
      {
        column: reference.idColumn,
        condition: `${type} IS NOT NULL${changed} AND NOT ${target(type, id)}`,
      },
    ]
  }
  const fresh =
    row.old === undefined
      ? ""
      : ` AND NOT EXISTS (SELECT 1 FROM unnest(${row.old(reference.typeColumn)}, ${row.old(reference.idColumn)}) AS b(t, i) WHERE b.t = a.t AND b.i = a.i)`
  const elements = `FROM unnest(${type}, ${id}) AS a(t, i) WHERE a.t IS NOT NULL${fresh}`
  return [
    {
      column: reference.typeColumn,
      condition: `EXISTS (SELECT 1 ${elements} AND a.t <> ALL (${labels}))`,
    },
    {
      column: reference.idColumn,
      condition: `EXISTS (SELECT 1 ${elements} AND NOT ${target("a.t", "a.i")})`,
    },
  ]
}

/**
 * Оператори `checks` одного посилання. Коли серед цілей є прийнята таблиця, запит
 * з `act` має власну гілку, де така ціль невидима
 * (`docs/architecture/server-command.md` «Агент і прийняті таблиці»). Гілка, а не
 * умова в тому самому виразі: вираз планується цілим, і вже планування може
 * виконати функцію з політики таблиці.
 */
export function actBranches(
  reference: CommandReference,
  checks: (hidden: boolean) => string[]
): string[] {
  const targets = reference.form === "single" ? [reference] : reference.targets
  if (!targets.some((t) => t.adopted)) return checks(false)
  return [
    `IF ${ACT_CLAIM_SQL} THEN`,
    ...indent(checks(true)),
    "ELSE",
    ...indent(checks(false)),
    "END IF;",
  ]
}

/**
 * Перевірки посилань рядка (спека П4 §6.6): `IF <порушення> THEN <відмова>` на
 * кожну колонку. Одне джерело для гілки створення `save` і перевірки рядка
 * членства (спека П4 §6.13): умови однакові, різниться лише відмова.
 */
export function referenceChecks(
  references: readonly CommandReference[],
  row: ReferenceRow,
  fail: (detail: string) => string
): string[] {
  return references.flatMap((reference) =>
    actBranches(reference, (hidden) =>
      referenceViolations(reference, { ...row, hidden }).flatMap(
        ({ column, condition }) => ifThen(condition, [fail(sqlLiteral(column))])
      )
    )
  )
}

/**
 * Суд `choice` посилань одного рядка — після `referenceChecks` усіх посилань:
 * свої реквізити умов уже видимі.
 */
export function choiceChecks(
  references: readonly CommandReference[],
  row: ReferenceRow,
  fail: (detail: string) => string,
  mismatch: (column: string) => string
): string[] {
  return withChoice(references).flatMap((reference) => {
    const { judged, changed, fits } = choiceVerdict(reference, row)
    return ifThen(
      changed === undefined ? judged : `${judged} AND (${changed})`,
      [
        "DECLARE",
        `  v_fits boolean := ${fits};`,
        "BEGIN",
        ...indent([
          ...ifThen("v_fits IS NULL", [fail(sqlLiteral(reference.column))]),
          ...ifThen("NOT v_fits", [mismatch(reference.column)]),
        ]),
        "END;",
      ]
    )
  })
}

type ChoiceReference = Extract<CommandReference, { form: "single" }> & {
  choice: CommandChoice[]
}

const withChoice = (references: readonly CommandReference[]) =>
  references.filter(
    (r): r is ChoiceReference => r.form === "single" && r.choice !== undefined
  )

/**
 * Суд `choice` одного рядка (§5.6 спеки серверного життєвого циклу).
 * `judged` — є що судити: посилання й хоч одне своє значення не порожні;
 * `changed` — змінено саме посилання чи свій реквізит рядка (зміну умови в
 * шапці для ТЧ судить `headerChoiceLines`). `fits` — `NULL`, коли цілі під RLS
 * не видно: відмова тоді та сама, що й посилання, і не каже, чи ціль підійшла б.
 */
function choiceVerdict(
  { column, target, targetKey, choice }: ChoiceReference,
  row: Pick<ReferenceRow, "value" | "old">
): { judged: string; changed?: string; fits: string } {
  const value = row.value(column)
  const own = ({ from, header }: CommandChoice) =>
    header === true ? `v_new.${q(from)}` : row.value(from)
  const { old } = row
  const ofRow = [
    column,
    ...choice.flatMap((c) => (c.header === true ? [] : [c.from])),
  ]
  return {
    judged: `${value} IS NOT NULL AND (${choice.map((c) => `${own(c)} IS NOT NULL`).join(" OR ")})`,
    ...(old === undefined
      ? {}
      : {
          changed: ofRow
            .map((c) => `${row.value(c)} IS DISTINCT FROM ${old(c)}`)
            .join(" OR "),
        }),
    fits: `(SELECT ${choice.map((c) => `(${own(c)} IS NULL OR g.${q(c.column)} IS NOT DISTINCT FROM ${own(c)})`).join(" AND ")} FROM ${relation(target)} g WHERE g.${q(targetKey)} = ${value})`,
  }
}

/** Чи змінилась у шапці умова `choice` реквізиту ТЧ; немає таких — `undefined`. */
function headerChoiceMoved({ choice }: ChoiceReference): string | undefined {
  const moved = choice.flatMap(({ from, header }) =>
    header === true
      ? [`v_new.${q(from)} IS DISTINCT FROM v_old.${q(from)}`]
      : []
  )
  return moved.length === 0 ? undefined : moved.join(" OR ")
}

/** Перший рядок ТЧ, чия ціль не відповідає `choice`: один запит на реквізит. */
function sectionChoiceLines(
  section: CatalogCommandSection,
  reference: ChoiceReference,
  rows: { ord: string; from: string; where: string; fits: string }
): string[] {
  const { table } = section
  return [
    "DECLARE",
    "  v_choice_line bigint;",
    "  v_fits boolean;",
    "BEGIN",
    ...indent([
      `SELECT l.ord, l.fits INTO v_choice_line, v_fits FROM (SELECT ${rows.ord} AS ord, ${rows.fits} AS fits FROM ${rows.from} WHERE ${rows.where}) AS l WHERE l.fits IS NOT TRUE ORDER BY l.ord LIMIT 1;`,
      ...ifThen("FOUND", [
        ...ifThen("v_fits IS NULL", [
          invalid(
            sqlLiteral(`${E.invalid.tabular}.${table.name}.${reference.column}`)
          ),
        ]),
        choiceMismatch(table, reference.column, "v_choice_line"),
      ]),
    ]),
    "END;",
  ]
}

/**
 * Умова `choice` у шапці змінилась — судяться всі збережені рядки ТЧ, також
 * коли ТЧ у вході немає (§5.6). Після запису ТЧ, тож вилучених рядків уже немає.
 * Номер — місце рядка: записані повз ядро мають у `line_number` пропуски.
 */
function headerChoiceLines(
  contract: CatalogCommandContract,
  root: string
): string[] {
  const lines = contract.tabularSections.flatMap((section) =>
    withChoice(section.references).flatMap((reference) => {
      const moved = headerChoiceMoved(reference)
      if (moved === undefined) return []
      const { judged, fits } = choiceVerdict(reference, {
        value: (c) => `r.${q(c)}`,
      })
      const ts = relation(section.table)
      const key = q(section.key)
      // Місце — окремим відношенням: поруч із `r.*` його ім'я могло б збігтися
      // з колонкою застосунку.
      const places = `(SELECT p.${key}, row_number() OVER (ORDER BY p.${q(section.lineNumber)}, p.${key}) FROM ${ts} p WHERE p.${q(section.parent)} = ${root}) AS w(id, ord)`
      return ifThen(
        moved,
        sectionChoiceLines(section, reference, {
          ord: "w.ord",
          from: `${ts} r JOIN ${places} ON w.id = r.${key}`,
          where: judged,
          fits,
        })
      )
    })
  )
  // Гілка, а не умова поруч: у створенні `v_old` не присвоєний.
  return lines.length === 0
    ? []
    : ifThen(`${EXPECTED_VERSION} IS NOT NULL`, lines)
}

/**
 * Спільні частини функцій ядра одного довідника: контекст, замок ієрархії,
 * перевірка права, перевиведення копій, автори. Одне місце, щоб `save`,
 * `mark_deletion` і `delete` не розходилися в умовах відмов.
 */
/**
 * Сила замка рядка «до» (спека П4 §6.6). Зміна (`save`, `mark_deletion`) бере
 * `NO KEY UPDATE`: `FOR UPDATE` конфліктує з `FOR KEY SHARE`, який RI-перевірка
 * бере на ціль FK, тож дві команди з взаємно новими посиланнями (T1 зберігає X
 * з посиланням на P; T2 зберігає P з рядком ТЧ `related_id = X`) дали б
 * `40P01`. `NO KEY UPDATE` з `KEY SHARE` сумісний, так само вимагає права
 * `UPDATE` і застосовує політики `UPDATE USING`. Колонки ключа команда
 * називає в `SET` лише коли вхід справді змінює значення ключа (спека П4 §6.6,
 * `headerUpdate`), інакше `UPDATE` підняв би замок до `FOR UPDATE`. Видалення бере `UPDATE`: `DELETE` за природою
 * конфліктує з `KEY SHARE`, слабший замок лише відклав би конфлікт до `DELETE`.
 */
type RowLockStrength = "NO KEY UPDATE" | "UPDATE"

interface CoreParts {
  facts: CoreFacts
  label: string
  /** Колонка скоупу як вираз `v_new` і вид скоупу рядка. */
  scope: string | undefined
  ownScopeKind: string | undefined
  authors: string[]
  updatedBy: string | undefined
  /**
   * Відмова запиту з `act` на вході ядра закритого об'єкта — перший оператор:
   * до розбору входу й до замка, тож відповідь не залежить ні від входу, ні
   * від рядка. Незакритий об'єкт — нічого.
   */
  closedToAct: readonly string[]
  /** Контекст фази (спека П4 §6.6): `root` — вираз id рядка функції. */
  context: (action: string, root: string) => string[]
  lock: string
  copyRead: (link: CarrierLink) => string
  /** Перевиведення копій лише змінених зв'язків — як тригер носіїв. */
  relink: (links: readonly CarrierLink[]) => string[]
  rightsIf: (
    action: string,
    dml: Dml,
    row: "v_old" | "v_new",
    reason: string
  ) => string[]
  /**
   * `PERFORM simetra.signal(…)` рядка `row` (реалтайм «Ядро команди»): ключ і
   * скоуп — з `row`, версія — вираз `version`; несигнальний об'єкт — нічого.
   */
  signal: (row: string, op: string, version: string) => string[]
  /**
   * Рядок «до» під замком (спека П4 §6.6: після контексту) і версія. Сила замка —
   * за дією функції (спека П4 §6.6): зміна — `NO KEY UPDATE`, видалення — `UPDATE`.
   */
  lockedOld: (
    root: string,
    strength: RowLockStrength,
    check?: VersionCheck
  ) => string[]
}

/** Звірка версії під замком: у функцій різний порядок параметрів. */
interface VersionCheck {
  /** Параметр версії; типово — другий, як у решти ядер. */
  version?: string
  /** Параметр бази полів: заданий, він заміняє перевірку версії. */
  values?: string
  /**
   * Без версії її не звіряють: лише позначка довідника, що буває ціллю
   * поширення.
   */
  optional?: boolean
}

function coreParts(
  contract: CatalogCommandContract,
  facts: CoreFacts
): CoreParts {
  const { table, key } = contract
  const label = sqlLiteral(contract.kindLabel)
  const ownScopeKind =
    contract.scopeColumn === undefined
      ? undefined
      : table.columns.find((c) => c.name === contract.scopeColumn)?.origin
          .scopeKindId
  const authors = authorColumns()
    .map((def) => ({
      def,
      column: findStandardColumn(table, def, facts.attributeCase)?.name,
    }))
    .filter(
      (a): a is { def: (typeof a)["def"]; column: string } =>
        a.column !== undefined
    )
  // Копії стану «після» — тими самими зв'язками, що й тригер носіїв
  // (спека П4 §6.7), під командою; зв'язок через колонку авторства — з функції
  // джерел поточного користувача (спека П4 §6.7), бо рядок «Користувачів» під
  // командою може бути невидимим.
  const copyRead = (link: CarrierLink) =>
    facts.authorLink(link)
      ? `SELECT ${link.copies.map((c) => `s.${q(c.column)}`).join(", ")} INTO ${link.copies.map((c) => `v_new.${q(c.name)}`).join(", ")} FROM ${relation(AUTHOR_CARRIER_SOURCES_FUNCTION)}() s;`
      : carrierCopyRead(link, "v_new", false)
  return {
    facts,
    label,
    scope:
      contract.scopeColumn === undefined
        ? undefined
        : `v_new.${q(contract.scopeColumn)}`,
    ownScopeKind,
    authors: authors.map((a) => a.column),
    updatedBy: authors.find((a) => a.def.logicalName === "updatedBy")?.column,
    closedToAct:
      facts.access?.closedToAct === true
        ? ifThen(ACT_CLAIM_SQL, [noRight])
        : [],
    context: (action, root) => contextGuard(label, action, root),
    lock: `PERFORM ${hierarchyLockSql(table)};`,
    copyRead,
    relink: (links) =>
      links.flatMap((link) =>
        ifThen(
          link.pairs
            .map(
              (p) => `v_new.${q(p.local)} IS DISTINCT FROM v_old.${q(p.local)}`
            )
            .join(" OR "),
          [copyRead(link)]
        )
      ),
    signal: (row, op, version) => {
      const target = facts.signal
      if (target === undefined) return []
      const scope =
        target.carrier === undefined
          ? uuidLiteral(ZERO_UUID)
          : `${row}.${q(target.carrier)}`
      return [
        `PERFORM ${relation(SIGNAL_FUNCTIONS.signal)}(${uuidLiteral(target.objectId)}, ${uuidLiteral(target.scopeKindId)}, ${scope}, jsonb_build_object(${sqlLiteral(key)}, ${row}.${q(key)}), ${version}, ${op});`,
      ]
    },
    rightsIf: (action, dml, row, reason) =>
      ifThen(
        `(${rightsCheck(facts.rights, action, table, row, dml)}) IS NOT TRUE`,
        [forbidden(reason)]
      ),
    lockedOld: (
      root,
      strength,
      { version = EXPECTED_VERSION, values, optional = false } = {}
    ) => [
      `SELECT * INTO v_old FROM ${relation(table)} r WHERE r.${q(key)} = ${root} FOR ${strength};`,
      // Замок застосовує `UPDATE USING` (право дії над станом «до») за будь-
      // якої сили, тож відсутній і чужий рядок — та сама відмова (Рт4).
      ...ifThen("NOT FOUND", [noRight]),
      ...ifThen(
        `${values === undefined ? "" : `${values} IS NULL AND `}${optional ? `${version} IS NOT NULL AND ` : ""}v_old.${q(contract.versionColumn)} IS DISTINCT FROM ${version}`,
        [
          conflict(
            E.conflict.version,
            `v_old.${q(contract.versionColumn)}::text`
          ),
        ]
      ),
    ],
  }
}

/**
 * Частини гілки створення, спільні для `save` і `<корінь>_create_root`:
 * контекст, копії носіїв, перевірка права над станом «після» й межа тенанта.
 */
function createParts(
  contract: CatalogCommandContract,
  parts: CoreParts,
  action: string,
  root: string
): Omit<CreateParts, "references" | "returning"> {
  const { facts } = parts
  return {
    context: parts.context(action, root),
    copies: contract.carrierLinks.map(parts.copyRead),
    rights: [
      ...parts.rightsIf(action, "insert", "v_new", E.forbidden.noRight),
      // Межа тенанта `scope_insert` (спека П4 §6.7): предикат контейнера
      // скоупу не має, а скоуп нового рядка задає клієнт.
      ...(facts.access?.scope === undefined || facts.access.root === true
        ? []
        : ifThen(
            `(${tenantBoundary(facts.access.scope, "v_new")}) IS NOT TRUE`,
            [noRight]
          )),
    ],
    authors: parts.authors,
    lock: parts.lock,
    label: parts.label,
  }
}

/** Рядок «після» `v_new` для перевірки посилань: значення й скоуп рядка. */
export function newRow(
  parts: Pick<CoreParts, "scope" | "ownScopeKind">
): ReferenceRow {
  return {
    value: (c) => `v_new.${q(c)}`,
    ...(parts.scope === undefined ? {} : { scope: parts.scope }),
    ...(parts.ownScopeKind === undefined
      ? {}
      : { scopeKindId: parts.ownScopeKind }),
  }
}

/** Тіло й оболонка `<t>_save`. */
function saveFunction(
  contract: CatalogCommandContract,
  parts: CoreParts
): string {
  const { key } = contract
  const { scope, ownScopeKind, updatedBy, rightsIf } = parts
  const root = `v_in.${q(key)}`
  const context = (action: string) => parts.context(action, root)
  const after = (old: boolean): ReferenceRow => ({
    ...newRow(parts),
    ...(old ? { old: (c: string) => `v_old.${q(c)}` } : {}),
  })
  const references = (old: boolean) =>
    referenceChecks(contract.references, after(old), invalid)
  const choices = (old: boolean) =>
    choiceChecks(contract.references, after(old), invalid, (column) =>
      choiceMismatch(contract.table, column)
    )

  const createBranch: string[] =
    contract.actions.create === undefined
      ? [invalid(sqlLiteral(E.invalid.create))]
      : createLines(contract, {
          ...createParts(contract, parts, contract.actions.create, root),
          references: [...references(false), ...choices(false)],
          returning: true,
        })

  const fields = fieldsRule(contract, SAVE_FIELDS)
  const updateBranch: string[] = [
    ...context(contract.actions.update),
    ...parentLock(contract, parts, (parent) => `${ITEM} ? ${parent}`),
    ...parts.lockedOld(root, "NO KEY UPDATE", { values: EXPECTED_VALUES }),
    ...rightsIf(
      contract.actions.update,
      "update",
      "v_old",
      E.forbidden.noRight
    ),
    // Поля — після права над «до» (спека П4 §6.6): розбіжність значень не
    // стає оракулом змісту для того, кому дія над рядком не дозволена.
    ...fields.check,
    "v_new := v_old;",
    ...contract.updateKeys.flatMap((c) =>
      ifThen(`${ITEM} ? ${sqlLiteral(c)}`, [`v_new.${q(c)} := v_in.${q(c)};`])
    ),
    ...(updatedBy === undefined
      ? []
      : [`v_new.${q(updatedBy)} := ${CURRENT_USER};`]),
    ...folderAttributeLines(contract),
    ...references(true),
    // Перевиведення лише змінених зв'язків — як тригер носіїв: незмінений
    // зв'язок лишає копію рядка.
    ...parts.relink(contract.carrierLinks),
    ...rightsIf(
      contract.actions.update,
      "update",
      "v_new",
      E.forbidden.newCarrier
    ),
    ...headerUpdate(contract),
    // Нуль рядків після `UPDATE` будь-якої форми — відмова, не успіх.
    ...ifThen("v_count = 0", [noRight]),
    // Після `UPDATE`: посилання запису на самого себе судить його новий рядок.
    ...choices(true),
  ]

  return coreFunction(
    contract.functions.save,
    "p_item jsonb, p_expected_version bigint, p_expected_values jsonb",
    [
      "v_in record;",
      "v_exp record;",
      "v_expected jsonb;",
      "v_current jsonb;",
      "v_old record;",
      "v_new record;",
      "v_row record;",
      "v_count bigint;",
      "v_key text;",
      "v_constraint text;",
      "v_ids uuid[];",
      "v_ts_delete bigint;",
      "v_ts_update bigint;",
      "v_after jsonb;",
      "v_result jsonb;",
      "v_tabular jsonb;",
    ],
    [
      ...parts.closedToAct,
      ...saveInputLines(contract),
      ...fields.input,
      `IF ${EXPECTED_VERSION} IS NULL THEN`,
      ...indent(createBranch),
      "ELSE",
      ...indent(updateBranch),
      "END IF;",
      ...tabularLines(
        contract,
        scope,
        ownScopeKind,
        // Шапку замкнено ще раз під RLS, а не пораховано право: рядки ТЧ
        // ховають усі політики, зокрема межа читання «Користувачів», якої суд
        // дії не знає. Лише зміна: у створення наявних рядків немає, а хто має
        // тільки `create`, дістав би зайву відмову.
        ifThen(`${EXPECTED_VERSION} IS NOT NULL`, [
          `PERFORM FROM ${relation(contract.table)} r WHERE r.${q(key)} = ${root} FOR NO KEY UPDATE;`,
          ...ifThen("NOT FOUND", [noRight]),
        ])
      ),
      ...headerChoiceLines(contract, root),
      // Після DML шапки й ТЧ, з версією «після» (реалтайм «Ядро команди»).
      ...parts.signal(
        "v_row",
        `CASE WHEN ${EXPECTED_VERSION} IS NULL THEN ${signalOp("create")} ELSE ${signalOp("update")} END`,
        `v_row.${q(contract.versionColumn)}`
      ),
      ...resultLines(
        contract,
        root,
        true,
        // Зміна за полями версії не звіряє, тож версію «до» знає лише замок
        // ядра (`write-core.md` «Зміна шапки»). Обгортка, а не ключ рядка: ключ міг би збігтися з
        // колонкою застосунку. `v_old` тут завжди присвоєний: базу поряд зі
        // створенням відхилив вхід.
        ifThen(`${EXPECTED_VALUES} IS NOT NULL`, [
          returnWithPrevious("v_result", `v_old.${q(contract.versionColumn)}`),
        ])
      ),
    ]
  )
}

/**
 * Перевірка входу-об'єкта (спека П4 §6.6): об'єкт, лише дозволені ключі, кожне
 * значення приводиться до типу своєї колонки. Приведення — поколонково у
 * вузькому блоці: помилка класу `22` інакше не назвала б ключа. Одне джерело
 * для `p_item` ядра й `p_member` перевірки рядка членства (спека П4 §6.13):
 * відмова — `RAISE` ядра чи `RETURN` колонки перевірки.
 */
export interface InputSpec {
  table: PhysicalTable
  /** Параметр входу: `p_item` ядра чи `p_member` перевірки членства. */
  param: string
  /**
   * `DETAIL` відмови форми параметра. `path` — SQL-вираз місця входу, якщо
   * параметрів одного виду кілька: ним починається й `DETAIL` кожного ключа.
   */
  shape: string | { path: string }
  /**
   * Змінна розбору: `v_in` входу чи `v_exp` бази CAS за полями — окрема, щоб
   * база не перезаписала вхід зміни.
   */
  target: string
  /** Дозволені ключі; гілки створення й зміни за версією — лише в `p_item` `save`. */
  keys:
    readonly string[] | { create: readonly string[]; update: readonly string[] }
  /** Ключ `tabular` дозволений і поза приведенням (ТЧ перевіряє свій блок). */
  tabular: boolean
  /** Відмови між формою й ключами: причина замість першого невідомого ключа. */
  guard?: readonly string[]
  /** Ключ, що мусить мати значення. */
  key?: string
  /** Відмова з `DETAIL` — SQL-вираз. */
  fail: (detail: string) => string
}

export function inputLines(spec: InputSpec): string[] {
  const t = relation(spec.table)
  const p = spec.param
  const allowed = (keys: readonly string[]) =>
    textArray([...new Set([...keys, ...(spec.tabular ? ["tabular"] : [])])])
  const unknown = (keys: readonly string[]) =>
    `SELECT k.k INTO v_key FROM jsonb_object_keys(${p}) AS k(k) WHERE k.k <> ALL (${allowed(keys)}) ORDER BY k.k LIMIT 1;`
  const { keys, shape } = spec
  const at = (key: string) =>
    typeof shape === "string" ? key : `${shape.path} || '.' || ${key}`
  return [
    ...ifThen(`jsonb_typeof(${p}) IS DISTINCT FROM 'object'`, [
      spec.fail(typeof shape === "string" ? sqlLiteral(shape) : shape.path),
    ]),
    ...(spec.guard ?? []),
    ...(isBranched(keys)
      ? [
          `IF ${EXPECTED_VERSION} IS NULL THEN`,
          ...indent([unknown(keys.create)]),
          "ELSE",
          ...indent([unknown(keys.update)]),
          "END IF;",
        ]
      : [unknown(keys)]),
    ...ifThen("v_key IS NOT NULL", [spec.fail(at("v_key"))]),
    "BEGIN",
    ...indent([
      `FOR v_key IN SELECT k.k FROM jsonb_object_keys(${p}) AS k(k)${spec.tabular ? " WHERE k.k <> 'tabular'" : ""} ORDER BY k.k LOOP`,
      `  PERFORM jsonb_populate_record(NULL::${t}, jsonb_build_object(v_key, ${p} -> v_key));`,
      "END LOOP;",
    ]),
    "EXCEPTION WHEN data_exception THEN",
    ...indent([spec.fail(at("v_key"))]),
    "END;",
    `${spec.target} := jsonb_populate_record(NULL::${t}, ${p});`,
    ...(spec.key === undefined
      ? []
      : ifThen(`${spec.target}.${q(spec.key)} IS NULL`, [
          spec.fail(at(sqlLiteral(spec.key))),
        ])),
  ]
}

const isBranched = (
  keys: InputSpec["keys"]
): keys is { create: readonly string[]; update: readonly string[] } =>
  !Array.isArray(keys)

/** Вхід `p_item` у `save`: гілки створення й зміни, ключ обов'язковий. */
function saveInputLines(contract: CatalogCommandContract): string[] {
  return inputLines({
    table: contract.table,
    param: ITEM,
    target: "v_in",
    shape: E.invalid.item,
    keys: {
      create: contract.createKeys,
      update: [contract.key, ...contract.updateKeys],
    },
    tabular: true,
    // Без дії створення (спека П4 §6.6: «Користувачі», корінь скоупу) виклик без
    // версії — відмова `create` до перевірки ключів: інакше порожній перелік
    // ключів створення назвав би першим невідомим ключем `id`, а не причину.
    ...(contract.actions.create === undefined
      ? {
          guard: ifThen(`${EXPECTED_VERSION} IS NULL`, [
            invalid(sqlLiteral(E.invalid.create)),
          ]),
        }
      : {}),
    key: contract.key,
    fail: invalid,
  })
}

/** Чим різняться параметри двох ядер, що звіряють поля: SQL-вирази. */
interface FieldsInput {
  /** Параметр бази полів. */
  values: string
  /** Умова: у цього виклику бази полів не буває. */
  refused: string
  /** Умова: вхід несе ТЧ. */
  tabular: string
  /** Ключі зміни у вході без ключа рядка: масив за абеткою. */
  keys: (key: string) => string
}

const SAVE_FIELDS: FieldsInput = {
  values: EXPECTED_VALUES,
  // Без версії `save` створює: базі нема з чим звіритися.
  refused: `${EXPECTED_VERSION} IS NULL`,
  tabular: `${ITEM} ? 'tabular'`,
  keys: (key) => keysOf(ITEM, ` WHERE k.k <> ${key}`),
}

const LOCK_FIELDS: FieldsInput = {
  values: LOCK.values,
  // Версія поряд з полями — дві різні звірки: котра з них діє, не вгадати.
  refused: `${LOCK.version} IS NOT NULL`,
  tabular: `'tabular' = ANY (${LOCK.keys})`,
  // `IS DISTINCT FROM` лишає в наборі `NULL`: елемент без назви не дорівнює
  // жодному ключеві бази, тож відмова, а не мовчазний пропуск.
  keys: (key) =>
    `ARRAY(SELECT DISTINCT k.k FROM unnest(${LOCK.keys}) AS k(k) WHERE k.k IS DISTINCT FROM ${key} ORDER BY k.k)`,
}

const keysOf = (param: string, except: string) =>
  `ARRAY(SELECT k.k FROM jsonb_object_keys(${param}) AS k(k)${except} ORDER BY k.k)`

/**
 * Правило звірки за полями — одне для `save` і `<t>_lock`: з кодом застосунку
 * й без нього поля судить різне ядро, а відповідь мусить бути та сама. Тож
 * генератор спільний, а різняться лише вирази параметрів.
 *
 * `input` — перевірка `p_expected_values`: та сама, що й `p_item`, над ключами
 * зміни — без ключа таблиці, без `tabular`, без обов'язкового ключа й без гілки
 * за версією. Набір ключів бази дорівнює набору ключів зміни: «сліпе» поле без
 * бази неможливе й при ваді T3. База поряд з ТЧ — та сама відмова: її ніщо б не
 * перевірило; порожня база пропустила б перевірку версії без жодного поля.
 * Кожна відмова називає аргумент, а не колонку: колонку `DETAIL` T3 читав би як
 * шлях реквізиту `values`.
 *
 * `check` — порівняння під замком рядка й після права над «до» (спека П4 §6.6):
 * відмова — `conflict` `fields` з поточною версією, без переліку полів і
 * значень (§6.10).
 */
function fieldsRule(
  contract: CatalogCommandContract,
  { values, refused, tabular, keys }: FieldsInput
): { input: string[]; check: string[] } {
  const { table, updateKeys, versionColumn } = contract
  const refuse = invalid(sqlLiteral(E.invalid.expectedValues))
  const given = `${values} IS NOT NULL`
  return {
    input: ifThen(given, [
      ...ifThen(`${refused} OR ${tabular} OR ${values} = '{}'::jsonb`, [
        refuse,
      ]),
      ...inputLines({
        table,
        param: values,
        target: "v_exp",
        shape: E.invalid.expectedValues,
        keys: updateKeys,
        tabular: false,
        fail: () => refuse,
      }),
      ...ifThen(
        `${keys(sqlLiteral(contract.key))} IS DISTINCT FROM ${keysOf(values, "")}`,
        [refuse]
      ),
    ]),
    check:
      updateKeys.length === 0
        ? []
        : ifThen(given, [
            `v_expected := ${rowJson(table, "v_exp")};`,
            `v_current := ${rowJson(table, "v_old")};`,
            ...ifThen(
              fieldsDiffer(table, updateKeys, {
                named: values,
                expected: "v_expected",
                current: "v_current",
              }),
              [conflict(E.conflict.fields, `v_old.${q(versionColumn)}::text`)]
            ),
          ]),
  }
}

/**
 * Замок ієрархії до замка рядка (спека П4 §6.6): тригер ієрархії бере його
 * після `UPDATE`, і без цього порядок «рядок → advisory» проти іншої команди
 * «advisory → рядок» дав би `40P01`. `named` — умова «вхід називає батька».
 */
function parentLock(
  { hierarchy }: CatalogCommandContract,
  { lock }: Pick<CoreParts, "lock">,
  named: (parent: string) => string
): string[] {
  if (hierarchy === undefined) return []
  return hierarchy.lockAlways
    ? [lock]
    : ifThen(named(sqlLiteral(hierarchy.parent)), [lock])
}

/** Переходи батька не змінюють, але його може присвоїти обробник таблиці. */
const transitionLock = (
  { hierarchy }: CatalogCommandContract,
  { lock }: Pick<CoreParts, "lock">
) => (hierarchy?.lockAlways === true ? [lock] : [])

/**
 * Замки ієрархій усього замикання — завжди й до замка рядка
 * (`docs/architecture/write-core.md` «Порядок замків»): перелік цілей іде вже
 * після ядра кореня, і замок, узятий аж там, дві команди брали б навхрест.
 * Власний серед них потрібен і обробнику `beforeWrite`, що присвоює батька.
 */
const closureLocks = ({ marking }: CatalogCommandContract) =>
  (marking?.locks ?? []).map(
    (hierarchy) => `PERFORM ${hierarchyLockSql(hierarchy)};`
  )

interface CreateParts {
  context: string[]
  references: string[]
  copies: string[]
  rights: string[]
  authors: string[]
  lock: string
  label: string
  /**
   * `RETURNING` у `v_row`: ядро кореня вставляє без нього (спека П4 §6.13) —
   * до гранту політика читання нового рядка не пропускає.
   */
  returning: boolean
}

/** Гілка створення (`p_expected_version IS NULL` у `save`, ядро кореня). */
function createLines(
  contract: CatalogCommandContract,
  parts: CreateParts
): string[] {
  const { table, key } = contract
  const t = relation(table)
  const exists = `PERFORM 1 FROM ${t} r WHERE r.${q(key)} = v_in.${q(key)};`
  const constraints = keyConstraints(table, key)
  return [
    ...parts.context,
    exists,
    ...ifThen("FOUND", [conflict(E.conflict.exists)]),
    // Поле `record` без структури дає `55000`: форму рядка — першою.
    `v_new := jsonb_populate_record(NULL::${t}, '{}');`,
    ...contract.createKeys.map(
      (c) =>
        `v_new.${q(c)} := CASE WHEN ${ITEM} ? ${sqlLiteral(c)} THEN v_in.${q(c)} ${folderNull(contract, c)}ELSE ${defaultOf(table, c)} END;`
    ),
    ...folderAttributeLines(contract),
    ...parts.authors.map((c) => `v_new.${q(c)} := ${CURRENT_USER};`),
    ...parts.references,
    ...parts.copies,
    ...parts.rights,
    // Замок ієрархії до `INSERT` (спека П4 §6.6): RI-тригер бере `FOR KEY SHARE`
    // на батька раніше за тригер ієрархії.
    ...(contract.hierarchy === undefined
      ? []
      : contract.hierarchy.lockAlways
        ? [parts.lock]
        : ifThen(`v_new.${q(contract.hierarchy.parent)} IS NOT NULL`, [
            parts.lock,
          ])),
    // Блок лише навколо `INSERT`: підтранзакція відкочує лише його, тож
    // повторне читання після `23505` можливе — новий оператор у
    // `READ COMMITTED` бачить коміт паралельного створення (спека П4 §6.10).
    "BEGIN",
    ...indent([
      `INSERT INTO ${t} (${contract.createKeys.map(q).join(", ")}) VALUES (${contract.createKeys.map((c) => `v_new.${q(c)}`).join(", ")})${parts.returning ? " RETURNING * INTO v_row" : ""};`,
    ]),
    "EXCEPTION WHEN unique_violation THEN",
    ...indent([
      "GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;",
      ...ifThen(`v_constraint <> ALL (${textArray(constraints)})`, ["RAISE;"]),
      exists,
      ...ifThen("FOUND", [conflict(E.conflict.exists)]),
      noRight,
    ]),
    ...requiredForItemHandler(contract),
    "END;",
  ]
}

/**
 * Група дістає лише те, що дав вхід: типове значення власного реквізиту їй не
 * належить. Ознаку читаємо зі входу: порядок колонок створення не важить, а без
 * ключа рядок — елемент.
 */
const folderNull = (contract: CatalogCommandContract, column: string) =>
  contract.folders?.attributes.some((a) => a.columns.includes(column)) === true
    ? `WHEN v_in.${q(contract.folders.folder)} THEN NULL `
    : ""

/**
 * Явне значення власного реквізиту в групи — відмова з реквізитом, а не тихий
 * `NULL`. Значення обробника `beforeWrite` ядро не бачить: його ловить `CHECK`.
 */
function folderAttributeLines({
  table,
  folders,
}: CatalogCommandContract): string[] {
  if (folders === undefined || folders.attributes.length === 0) return []
  return ifThen(
    `v_new.${q(folders.folder)}`,
    folders.attributes.flatMap(({ columns }) =>
      ifThen(columns.map((c) => `v_in.${q(c)} IS NOT NULL`).join(" OR "), [
        raiseFolderRule("folderAttribute", table, columns[0]!),
      ])
    )
  )
}

/**
 * Порожній обов'язковий реквізит елемента — `23502`, як у довідника без груп,
 * де його тримає `NOT NULL`. Судить `CHECK` самого запису, а не ядро до нього:
 * обробник `beforeWrite` може реквізит заповнити. Заповнений самими пробілами
 * лишається порушенням `CHECK`, як і без груп.
 */
function requiredForItemHandler({
  table,
  folders,
}: CatalogCommandContract): string[] {
  const required = (folders?.attributes ?? []).flatMap(
    ({ columns, requiredCheck }) =>
      requiredCheck === undefined ? [] : [{ columns, check: requiredCheck }]
  )
  if (required.length === 0) return []
  return [
    "WHEN check_violation THEN",
    ...indent([
      "GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;",
      ...required.flatMap(({ columns, check }) =>
        ifThen(
          `v_constraint = ${sqlLiteral(check)} AND (${columns.map((c) => `v_new.${q(c)} IS NULL`).join(" OR ")})`,
          [raiseFolderRule("requiredForItem", table, columns[0]!)]
        )
      ),
      "RAISE;",
    ]),
  ]
}

/**
 * Колонки ключа таблиці за правилом Postgres (спека П4 §6.6): колонки первинного ключа,
 * UNIQUE-обмежень і UNIQUE-індексів без предиката й без виразів (`INCLUDE` —
 * ні). `UPDATE`, чий `SET` називає таку колонку, бере замок `FOR UPDATE`
 * навіть за незмінного значення (PG 17.6, проба `FOR KEY SHARE NOWAIT`:
 * `SET code = code` блокує, `SET predefined_name = predefined_name` під
 * частковим UNIQUE — ні), а він конфліктує з `KEY SHARE` RI-перевірок.
 */
export function keyColumns(table: PhysicalTable): Set<string> {
  return new Set([
    ...(table.primaryKey?.columns ?? []),
    ...table.uniques.flatMap((u) => u.columns),
    ...table.indexes
      .filter(
        (i) =>
          i.unique &&
          i.where === undefined &&
          i.keys.every((k) => "column" in k)
      )
      .flatMap((i) => i.keys.flatMap((k) => ("column" in k ? [k.column] : []))),
  ])
}

/**
 * `UPDATE` шапки: самоприсвоєння колонок, яких немає в `p_item` (спека П4 §6.6), у
 * двох статичних формах (спека П4 §6.6). Колонка ключа в `SET` бере замок `FOR UPDATE`
 * навіть за незмінного значення, тож форма з колонками ключа — лише коли вхід
 * справді змінює значення ключа; інакше `SET` без них, і замок лишається
 * `NO KEY UPDATE` (спека П4 §6.6), сумісний з `KEY SHARE` взаємних RI-перевірок.
 */
function headerUpdate(contract: CatalogCommandContract): string[] {
  if (contract.updateKeys.length === 0) {
    throw new Error(
      `internal: command core of ${relation(contract.table)} has no update keys`
    )
  }
  const keys = keyColumns(contract.table)
  const form = (columns: readonly string[]) => [
    `UPDATE ${relation(contract.table)} r SET ${columns
      .map(
        (c) =>
          `${q(c)} = CASE WHEN ${ITEM} ? ${sqlLiteral(c)} THEN v_in.${q(c)} ELSE r.${q(c)} END`
      )
      .join(
        ", "
      )} WHERE r.${q(contract.key)} = v_in.${q(contract.key)} RETURNING * INTO v_row;`,
    // Одразу за `UPDATE`: відкликання права між замком і `UPDATE` (`READ
    // COMMITTED`) — політики застосовуються знову й дають нуль рядків.
    "GET DIAGNOSTICS v_count = ROW_COUNT;",
  ]
  const changed = contract.updateKeys.filter((c) => keys.has(c))
  const rest = contract.updateKeys.filter((c) => !keys.has(c))
  // Лише в довіднику з групами: решті підтранзакція нічого не дала б.
  const handler = requiredForItemHandler(contract)
  const guarded = (update: string[]) =>
    handler.length === 0
      ? update
      : ["BEGIN", ...indent(update), "EXCEPTION", ...handler, "END;"]
  // Грант зміни без колонок ключа — одна форма. Грант лише з колонками ключа
  // форми без ключа не має (`SET` порожній), а пропуск `UPDATE` пропустив би
  // й тригери рядка — лишається одна форма з ключем.
  if (changed.length === 0 || rest.length === 0) {
    return guarded(form(contract.updateKeys))
  }
  return guarded([
    `IF ${changed
      .map(
        (c) =>
          `(${ITEM} ? ${sqlLiteral(c)} AND v_in.${q(c)} IS DISTINCT FROM v_old.${q(c)})`
      )
      .join(" OR ")} THEN`,
    ...indent(form(contract.updateKeys)),
    "ELSE",
    ...indent(form(rest)),
    "END IF;",
  ])
}

/** ТЧ (спека П4 §6.6): після DML шапки, кожна — лише коли її названо в `p_item`. */
function tabularLines(
  contract: CatalogCommandContract,
  scope: string | undefined,
  scopeKindId: string | undefined,
  /** Чи шапка досі доступна для зміни: кожна ТЧ питає після свого замка. */
  stillHeld: readonly string[]
): string[] {
  if (contract.tabularSections.length === 0) {
    return ifThen(`${ITEM} ? 'tabular'`, [
      invalid(sqlLiteral(E.invalid.tabular)),
    ])
  }
  const names = contract.tabularSections.map((s) => s.table.name)
  return ifThen(`${ITEM} ? 'tabular'`, [
    ...ifThen(`jsonb_typeof(${ITEM} -> 'tabular') IS DISTINCT FROM 'object'`, [
      invalid(sqlLiteral(E.invalid.tabular)),
    ]),
    `SELECT k.k INTO v_key FROM jsonb_object_keys(${ITEM} -> 'tabular') AS k(k) WHERE k.k <> ALL (${textArray(names)}) ORDER BY k.k LIMIT 1;`,
    ...ifThen("v_key IS NOT NULL", [
      invalid(`${sqlLiteral(`${E.invalid.tabular}.`)} || v_key`),
    ]),
    ...contract.tabularSections.flatMap((section) =>
      sectionLines(contract, section, scope, scopeKindId, stillHeld)
    ),
  ])
}

function sectionLines(
  contract: CatalogCommandContract,
  section: CatalogCommandSection,
  scope: string | undefined,
  scopeKindId: string | undefined,
  stillHeld: readonly string[]
): string[] {
  const ts = relation(section.table)
  const name = section.table.name
  const items = `${ITEM} -> 'tabular' -> ${sqlLiteral(name)}`
  const detail = (suffix?: string) =>
    sqlLiteral(
      `${E.invalid.tabular}.${name}${suffix === undefined ? "" : `.${suffix}`}`
    )
  const root = `v_in.${q(contract.key)}`
  const key = q(section.key)
  const parent = q(section.parent)
  const elements = `jsonb_array_elements(${items}) WITH ORDINALITY AS x(e, ord) CROSS JOIN LATERAL jsonb_populate_record(NULL::${ts}, x.e) AS v`
  const constraints = keyConstraints(section.table, section.key)
  // Перевіряється те, що буде записано (як `v_new` шапки): рядок «після» —
  // наявний рядок цього власника з накладеними ключами елемента, новий —
  // значення за замовчуванням з накладеним входом, рівно як `UPDATE` і
  // `INSERT` нижче. Над самим входом відсутній ключ читався б як `NULL`, і
  // елемент лише з `id` пари пропустив би перевірку цілі за старим типом.
  const updatable = new Set(section.updateColumns)
  const afterColumns = [
    ...new Set(
      section.references.flatMap((r) =>
        r.form === "single"
          ? [
              r.column,
              ...(r.choice ?? []).flatMap((c) =>
                c.header === true ? [] : [c.from]
              ),
            ]
          : [r.typeColumn, r.idColumn]
      )
    ),
  ]
  const afterValue = (c: string) => {
    // Колонка-посилання ТЧ завжди в гранті зміни: грант ТЧ відрізняє
    // вставку від зміни лише ключем, власником і скоупом, а їх немає серед
    // посилань (`commandWriteColumns`). Інша колонка тут означала б, що рядок
    // «після» розійшовся з `UPDATE` нижче, — гучна відмова генератора краща
    // за непротестований захисний SQL.
    if (!updatable.has(c)) {
      throw new Error(
        `internal: tabular reference ${relation(section.table)}.${c} is not an update column`
      )
    }
    return `CASE WHEN x.e ? ${sqlLiteral(c)} THEN v.${q(c)} WHEN o.${key} IS NOT NULL THEN o.${q(c)} ELSE ${defaultOf(section.table, c)} END AS ${q(c)}`
  }
  // Рядок «після» обчислюється один раз і зберігається у `v_after` (за
  // порядковим номером елемента): і перевірки, і `INSERT` читають саме його.
  // Обчислене в кожному операторі заново, нестабільне значення за
  // замовчуванням дало б перевірці одне значення, а запису — інше.
  const owned = `${elements} LEFT JOIN ${ts} o ON o.${key} = v.${key} AND o.${parent} = ${root}`
  const afterOf = `CROSS JOIN LATERAL jsonb_populate_record(NULL::${ts}, ${local("v_after")} -> (x.ord - 1)::int) AS n`
  const materialize =
    afterColumns.length === 0
      ? []
      : [
          `v_after := (SELECT coalesce(jsonb_agg(to_jsonb(n.*) ORDER BY x.ord), '[]') FROM ${owned} CROSS JOIN LATERAL (SELECT ${afterColumns.map(afterValue).join(", ")}) AS n);`,
        ]
  const afterRows = `${owned} ${afterOf}`
  const references = section.references.flatMap((reference) =>
    actBranches(reference, (hidden) =>
      referenceViolations(reference, {
        hidden,
        value: (c) => `n.${q(c)}`,
        // Новий рядок (`o` — `NULL`) перевіряє кожне значення, наявний рядок
        // цього власника — лише змінене проти збереженого.
        old: (c) => `o.${q(c)}`,
        ...(scope === undefined ? {} : { scope }),
        ...(scopeKindId === undefined ? {} : { scopeKindId }),
      }).flatMap(({ column, condition }) =>
        ifThen(`EXISTS (SELECT 1 FROM ${afterRows} WHERE ${condition})`, [
          invalid(detail(column)),
        ])
      )
    )
  )
  const choices = withChoice(section.references).flatMap((reference) => {
    const { judged, changed, fits } = choiceVerdict(reference, {
      value: (c) => `n.${q(c)}`,
      old: (c) => `o.${q(c)}`,
    })
    const lines = sectionChoiceLines(section, reference, {
      ord: "x.ord",
      from: afterRows,
      where: `${judged} AND (${changed})`,
      fits,
    })
    const moved = headerChoiceMoved(reference)
    if (moved === undefined) return lines
    // Умова в шапці змінилась — ті самі рядки судить `headerChoiceLines`.
    return [
      "DECLARE",
      "  v_moved boolean := false;",
      "BEGIN",
      ...indent([
        ...ifThen(`${EXPECTED_VERSION} IS NOT NULL`, [`v_moved := ${moved};`]),
        ...ifThen("NOT v_moved", lines),
      ]),
      "END;",
    ]
  })
  const insertColumns = [
    section.key,
    section.parent,
    section.lineNumber,
    ...(section.scopeColumn === undefined ? [] : [section.scopeColumn]),
    ...section.rowKeys,
  ]
  const insertValues = [
    `v.${key}`,
    root,
    "x.ord",
    ...(section.scopeColumn === undefined
      ? []
      : [`v_new.${q(must(contract.scopeColumn))}`]),
    // Колонки рядка «після» — рівно перевірені значення з `v_after`.
    ...section.rowKeys.map((c) =>
      afterColumns.includes(c)
        ? `n.${q(c)}`
        : `CASE WHEN x.e ? ${sqlLiteral(c)} THEN v.${q(c)} ELSE ${defaultOf(section.table, c)} END`
    ),
  ]
  const insertRows =
    afterColumns.length === 0 ? elements : `${elements} ${afterOf}`
  const set = [
    ...section.updateColumns.map(
      (c) =>
        `${q(c)} = CASE WHEN x.e ? ${sqlLiteral(c)} THEN v.${q(c)} ELSE r.${q(c)} END`
    ),
    `${q(section.lineNumber)} = x.ord`,
  ].join(", ")
  return ifThen(`${ITEM} -> 'tabular' ? ${sqlLiteral(name)}`, [
    ...ifThen(`jsonb_typeof(${items}) IS DISTINCT FROM 'array'`, [
      invalid(detail()),
    ]),
    ...ifThen(
      `EXISTS (SELECT 1 FROM jsonb_array_elements(${items}) AS x(e) WHERE jsonb_typeof(x.e) IS DISTINCT FROM 'object')`,
      [invalid(detail())]
    ),
    `SELECT k.k INTO v_key FROM jsonb_array_elements(${items}) AS x(e) CROSS JOIN LATERAL jsonb_object_keys(x.e) AS k(k) WHERE k.k <> ALL (${textArray([...section.rowKeys, section.key])}) ORDER BY k.k LIMIT 1;`,
    ...ifThen("v_key IS NOT NULL", [invalid(`${detail()} || '.' || v_key`)]),
    ...ifThen(
      `EXISTS (SELECT 1 FROM jsonb_array_elements(${items}) AS x(e) WHERE NOT coalesce(pg_input_is_valid(x.e ->> ${sqlLiteral(section.key)}, 'uuid'), false))`,
      [invalid(detail(section.key))]
    ),
    ...ifThen(
      `(SELECT count(*) <> count(DISTINCT (x.e ->> ${sqlLiteral(section.key)})::uuid) FROM jsonb_array_elements(${items}) AS x(e))`,
      [invalid(detail())]
    ),
    "BEGIN",
    ...indent([
      `FOR v_key IN SELECT DISTINCT k.k FROM jsonb_array_elements(${items}) AS x(e) CROSS JOIN LATERAL jsonb_object_keys(x.e) AS k(k) ORDER BY k.k LOOP`,
      `  PERFORM jsonb_populate_record(NULL::${ts}, jsonb_build_object(v_key, x.e -> v_key)) FROM jsonb_array_elements(${items}) AS x(e) WHERE x.e ? v_key;`,
      "END LOOP;",
    ]),
    "EXCEPTION WHEN data_exception THEN",
    ...indent([invalid(`${detail()} || '.' || v_key`)]),
    "END;",
    `v_ids := ARRAY(SELECT (x.e ->> ${sqlLiteral(section.key)})::uuid FROM jsonb_array_elements(${items}) AS x(e));`,
    // Видимий рядок іншого власника — та сама відмова, що невидимий
    // (`23505` нижче, спека П4 §6.6).
    ...ifThen(
      `EXISTS (SELECT 1 FROM ${ts} r WHERE r.${key} = ANY (${local("v_ids")}) AND r.${parent} <> ${root})`,
      [noRight]
    ),
    ...materialize,
    ...references,
    ...choices,
    // Рядки ТЧ — той самий механізм, що шапка (спека П4 §6.6): замок рядків цього
    // власника в сталому порядку ключа (дві команди не замкнуть їх навхрест)
    // і очікувані кількості. `DELETE` чи `UPDATE`, що зачепив менше рядків
    // (політика `DELETE`/`UPDATE` відсікла рядок, видимий замку), інакше
    // мовчки загубив би зміну — це відмова, як нуль рядків шапки.
    `SELECT count(*) FILTER (WHERE l.${key} <> ALL (${local("v_ids")})), count(*) FILTER (WHERE l.${key} = ANY (${local("v_ids")})) INTO v_ts_delete, v_ts_update FROM (SELECT r.${key} FROM ${ts} r WHERE r.${parent} = ${root} ORDER BY r.${key} FOR NO KEY UPDATE) AS l;`,
    // Доступ, утрачений до замка, ховає рядки й від нього, і кількості
    // зійшлися б. Знімок цього оператора не старіший за знімок замка, тож він
    // саме тут, а не перед замком.
    ...stillHeld,
    `DELETE FROM ${ts} r WHERE r.${parent} = ${root} AND r.${key} <> ALL (${local("v_ids")});`,
    "GET DIAGNOSTICS v_count = ROW_COUNT;",
    ...ifThen("v_count IS DISTINCT FROM v_ts_delete", [noRight]),
    `UPDATE ${ts} r SET ${set} FROM ${elements} WHERE r.${key} = v.${key} AND r.${parent} = ${root};`,
    "GET DIAGNOSTICS v_count = ROW_COUNT;",
    ...ifThen("v_count IS DISTINCT FROM v_ts_update", [noRight]),
    "BEGIN",
    ...indent([
      `INSERT INTO ${ts} (${insertColumns.map(q).join(", ")}) SELECT ${insertValues.join(", ")} FROM ${insertRows} WHERE NOT EXISTS (SELECT 1 FROM ${ts} r WHERE r.${key} = v.${key} AND r.${parent} = ${root});`,
    ]),
    "EXCEPTION WHEN unique_violation THEN",
    ...indent([
      "GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;",
      ...ifThen(`v_constraint = ANY (${textArray(constraints)})`, [noRight]),
      "RAISE;",
    ]),
    "END;",
  ])
}

/**
 * Результат: рядок повертає `RETURNING`; що він видимий автору, гарантує
 * замикання прав (запис ⊆ читання за обсягом, `rights.requires-missing`) —
 * інакше `RETURNING` дав би сирий `42501`. Інваріант тримає тест
 * `reports a missing requirement once per mistake and role` у
 * `compiler/__tests__/rights-expand.test.ts`.
 */
function resultLines(
  contract: CatalogCommandContract,
  root: string,
  tabular: boolean,
  /** Оператори над готовим `v_result` перед поверненням голого рядка. */
  beforeReturn: readonly string[] = []
): string[] {
  const { table } = contract
  return [
    `v_result := ${rowJson(table, "v_row")};`,
    ...(!tabular || contract.tabularSections.length === 0
      ? []
      : ifThen(`${ITEM} ? 'tabular'`, [
          "v_tabular := '{}';",
          ...contract.tabularSections.flatMap((section) =>
            ifThen(`${ITEM} -> 'tabular' ? ${sqlLiteral(section.table.name)}`, [
              `v_tabular := v_tabular || jsonb_build_object(${sqlLiteral(section.table.name)}, (SELECT coalesce(jsonb_agg(${rowJson(section.table, "r", "r.*")} ORDER BY r.${q(section.lineNumber)}), '[]') FROM ${relation(section.table)} r WHERE r.${q(section.parent)} = ${root}));`,
            ])
          ),
          "v_result := v_result || jsonb_build_object('tabular', v_tabular);",
        ])),
    ...beforeReturn,
    "RETURN v_result::text;",
  ]
}

/**
 * Відповідь ядра з версією рядка під замком: `{ row, previousVersion }`. Її
 * форму розгортає T3 (`unwrapPrevious`, `server/phase.ts`).
 */
const returnWithPrevious = (row: string, version: string) =>
  `RETURN jsonb_build_object('row', ${row}, 'previousVersion', ${version}::text)::text;`

/**
 * Оболонка функції ядра: `SECURITY INVOKER`, порожній `search_path` і опції
 * `SET` закріплених налаштувань (`PINNED_SESSION_SETTINGS`, спека П4 §6.6)
 * тим самим помічником, що й оболонка кореня голови. Тіло функції застосунку
 * може поставити `SET LOCAL` будь-якого з них, і воно доживає до кінця
 * транзакції команди: без власних опцій пізніший виклик ядра кодував би
 * значення інакше (`extra_float_digits = -15` зводить `1.1` і `1.4` до `1`),
 * і CAS за полями пропустив би чужу зміну.
 */
export function coreFunction(
  fn: QualifiedName,
  args: string,
  declarations: readonly string[],
  statements: readonly string[],
  returns: "text" | "void" = "text",
  /** Власні налаштування ядра поруч із закріпленими, цілим рядком `SET …`. */
  settings: readonly string[] = []
): string {
  const body = [
    `<<${LOCALS}>>`,
    "DECLARE",
    ...indent(declarations),
    "BEGIN",
    ...indent(statements),
    "END",
  ].join("\n")
  const tag = dollarTag(body)
  return (
    `CREATE OR REPLACE FUNCTION ${relation(fn)}(${args})\n` +
    `RETURNS ${returns}\n` +
    `LANGUAGE plpgsql VOLATILE SECURITY INVOKER\n` +
    `SET search_path = ''\n` +
    `${pinnedSettingsClause()}\n` +
    settings.map((line) => `${line}\n`).join("") +
    `AS ${tag}\n${body}\n${tag};`
  )
}

/**
 * `<корінь>_create_root(p_item jsonb, p_member jsonb, p_member_id uuid)` (спека
 * П4 §6.13): окреме ядро створення кореня виду скоупу. Порядок — відмова
 * закріпленому акторові (Р-F1-6) → перевірка `p_item` (ТЧ на створенні кореня не пишуться) → `p_member` (на виді з
 * `rootCreator` — обов'язковий і перевірений функцією перевірки членства під
 * RLS команди; на виді без — заборонений) → контекст → стан «після» з
 * примушеним автором → перевірка права (булева форма політики `INSERT`
 * кореня) → `INSERT` без `RETURNING` (до гранту політика читання нового рядка
 * не пропускає) → функція гранту → читання кореня й рядка членства під
 * командою. Невидимий після гранту рядок (модель оператора) — лише ключ і
 * версія, яку тригер механіки видав вставці.
 */
function createRootFunction(
  contract: CatalogCommandContract,
  fn: QualifiedName,
  action: string,
  parts: CoreParts,
  creator: RootCreator | undefined,
  pinReader: boolean
): string {
  const { table, key } = contract
  const root = `v_in.${q(key)}`
  // Версію вставленого рядка тригер механіки лишає в налаштуванні транзакції
  // на таблицю (`currval` зсувають `AFTER INSERT` тригери інших таблиць).
  const insertedVersion = (target: CatalogCommandContract, into: string) =>
    `${into} := current_setting(${sqlLiteral(ROW_VERSION_SETTING)} || '${relation(target.table)}'::regclass::oid::text, true);`
  // Рядок під командою (RLS читання): видимий — повний, як результат `save`.
  const visible = (
    target: CatalogCommandContract,
    row: string,
    id: string,
    into: string,
    version: string
  ) => [
    `SELECT * INTO ${row} FROM ${relation(target.table)} r WHERE r.${q(target.key)} = ${id};`,
    "IF FOUND THEN",
    `  ${into} := ${rowJson(target.table, row)};`,
    "ELSE",
    `  ${into} := jsonb_build_object(${sqlLiteral(target.key)}, ${id}, ${sqlLiteral(target.versionColumn)}, ${version});`,
    "END IF;",
  ]
  const statements = [
    // Закріплений актор кореня не створює (Р-F1-6): новий корінь ніколи не
    // дорівнює закріпленню. Одна відмова на обидві гілки — і з творцем, і без:
    // без творця функції гранту, що відмовляє сама, ядро не кличе, а
    // глобальний `create` дав би закріпленому агентові корінь поза ним.
    ...(pinReader
      ? ifThen(`${CURRENT_PIN} IS NOT NULL`, [
          forbidden(E.forbidden.rightsContext),
        ])
      : []),
    ...inputLines({
      table,
      param: ITEM,
      target: "v_in",
      shape: E.invalid.item,
      keys: contract.createKeys,
      tabular: false,
      // ТЧ кореня заповнює наступна зміна, коли творець уже має права в
      // скоупі (спека П4 §6.13); причина — до першого невідомого ключа.
      guard: ifThen(`${ITEM} ? 'tabular'`, [
        invalid(sqlLiteral(E.invalid.tabular)),
      ]),
      key,
      fail: invalid,
    }),
    ...(creator === undefined
      ? ifThen("$2 IS NOT NULL OR $3 IS NOT NULL", [
          invalid(sqlLiteral(E.invalid.creatorMember)),
        ])
      : [
          ...ifThen(
            "$2 IS NULL OR $3 IS NULL OR jsonb_typeof($2) IS DISTINCT FROM 'object'",
            [invalid(sqlLiteral(E.invalid.creatorMember))]
          ),
          `v_column := ${relation(creator.facts.membership.check)}($2, ${root});`,
          ...ifThen("v_column IS NOT NULL", [
            invalid(`${sqlLiteral(`${E.invalid.creatorMember}.`)} || v_column`),
          ]),
        ]),
    ...createLines(contract, {
      ...createParts(contract, parts, action, root),
      references: [
        ...referenceChecks(contract.references, newRow(parts), invalid),
        ...choiceChecks(contract.references, newRow(parts), invalid, (column) =>
          choiceMismatch(table, column)
        ),
      ],
      returning: false,
    }),
    insertedVersion(contract, "v_root_version"),
    ...(creator === undefined
      ? []
      : [
          `PERFORM ${relation(creator.facts.fn)}(${root}, $3, $2);`,
          insertedVersion(creator.member, "v_member_version"),
        ]),
    ...visible(contract, "v_row", root, "v_result", "v_root_version"),
    ...(creator === undefined
      ? ["v_member := NULL;"]
      : visible(
          creator.member,
          "v_member_row",
          "$3",
          "v_member",
          "v_member_version"
        )),
    // Останнім кроком і лише з творцем (реалтайм «Ядро команди»): у моделі
    // оператора актор нового скоупу не бачить, і режим відправки відхилив би
    // сигнал. Версія — з налаштування механіки: `INSERT` кореня — без
    // `RETURNING`.
    ...(creator === undefined
      ? []
      : parts.signal("v_in", signalOp("create"), "v_root_version::bigint")),
    "RETURN jsonb_build_object('root', v_result, 'member', v_member)::text;",
  ]
  return coreFunction(
    fn,
    "p_item jsonb, p_member jsonb, p_member_id uuid",
    [
      "v_in record;",
      "v_new record;",
      "v_row record;",
      "v_member_row record;",
      "v_key text;",
      "v_column text;",
      "v_constraint text;",
      "v_result jsonb;",
      "v_member jsonb;",
      "v_root_version text;",
      "v_member_version text;",
    ],
    statements
  )
}

/**
 * `<t>_mark_deletion` (спека П4 §6.6): позначка — та сама зміна рядка, що й
 * `save`, лише одна колонка. Посилань на рядок не шукає (Рт12): позначка не
 * видаляє. Предвизначений рядок перевіряється після права — інакше відмова
 * без права розкривала б, що рядок предвизначений (Рт4).
 */
function markDeletionFunction(
  contract: CatalogCommandContract,
  fn: QualifiedName,
  action: string,
  parts: CoreParts
): string {
  const { table, key } = contract
  const root = ROOT_ID
  // Ціль поширення версії не несе, тож ядро довідника, який може нею бути,
  // приймає `NULL` і повертає версію «до». CAS це не слабить: позначка змінює
  // одну колонку, а рядок цілі вже замкнено цією транзакцією переліком
  // `<t>_mark_targets`. Самого замка ядро перевірити не може, тож `NULL`
  // передає лише T3 і лише для фази цілі.
  const target = contract.marking?.target === true
  // Позначку пише лише ця функція (спека П4 §6.6); колонка — за `origin`.
  const mark = q(
    standardColumn(table, deletionMarkColumn(), parts.facts.attributeCase).name
  )
  // Пов'язана колонка дії — той самий факт контракту, що й у тригера ефектів
  // (Р-D1-10): умовний об'єкт знімає публікацію в обидва боки позначки, тож
  // зняття позначки дає чернетку.
  const coupled = must(
    parts.facts.rights.actions.find((a) => a.action === action)
  ).coupled
  const couple =
    coupled === undefined
      ? undefined
      : { column: q(coupled.column), value: sqlLiteral(coupled.value) }
  const postTransition = parts.facts.rights.actions.find(
    (a) => a.action === "post"
  )?.transition
  const postedGuard =
    postTransition?.to === undefined
      ? undefined
      : {
          column: q(postTransition.column),
          value: sqlLiteral(postTransition.to),
        }
  // Позначка змінює лише себе, пов'язану колонку й автора зміни:
  // перевиводяться лише зв'язки через ці колонки (зв'язок через автора — з
  // функції джерел, спека П4 §6.7).
  const changed = new Set([
    mark,
    ...(couple === undefined ? [] : [couple.column]),
    ...(parts.updatedBy === undefined ? [] : [q(parts.updatedBy)]),
  ])
  const statements = [
    ...parts.closedToAct,
    ...ifThen(`${MARK} IS NULL`, [invalid(sqlLiteral(E.invalid.mark))]),
    ...(target
      ? []
      : ifThen(`${EXPECTED_VERSION} IS NULL`, [
          invalid(sqlLiteral(E.invalid.expectedVersion)),
        ])),
    ...parts.context(action, root),
    ...closureLocks(contract),
    ...parts.lockedOld(root, "NO KEY UPDATE", { optional: target }),
    ...parts.rightsIf(action, "update", "v_old", E.forbidden.noRight),
    // Колонка й значення — з переходу дії `post` (факт реєстру), не з виду:
    // проведений документ не позначається. Проведеність перед позначкою
    // скасовує T3 (фаза замка), тож сюди з проведеним рядком доходять лише
    // зняття позначки й прямий виклик ядра. Після права, щоб без права стан
    // проведення не розкривався (Рт4); до будь-якого DML.
    ...(postedGuard === undefined
      ? []
      : ifThen(
          `v_old.${postedGuard.column} IS NOT DISTINCT FROM ${postedGuard.value}`,
          [posted]
        )),
    "v_new := v_old;",
    `v_new.${mark} := ${MARK};`,
    ...(couple === undefined
      ? []
      : [`v_new.${couple.column} := ${couple.value};`]),
    ...(parts.updatedBy === undefined
      ? []
      : [`v_new.${q(parts.updatedBy)} := ${CURRENT_USER};`]),
    ...parts.relink(
      contract.carrierLinks.filter((link) =>
        link.pairs.some((p) => changed.has(q(p.local)))
      )
    ),
    ...parts.rightsIf(action, "update", "v_new", E.forbidden.newCarrier),
    ...(contract.predefinedColumn === undefined
      ? []
      : ifThen(`v_old.${q(contract.predefinedColumn)} IS NOT NULL`, [
          invalid(sqlLiteral(E.invalid.predefined)),
        ])),
    `UPDATE ${relation(table)} r SET ${mark} = ${MARK}${couple === undefined ? "" : `, ${couple.column} = ${couple.value}`} WHERE r.${q(key)} = ${root} RETURNING * INTO v_row;`,
    // Відкликання права між замком і `UPDATE` — нуль рядків, відмова.
    "GET DIAGNOSTICS v_count = ROW_COUNT;",
    ...ifThen("v_count = 0", [noRight]),
    ...parts.signal(
      "v_row",
      signalOp("markDeletion"),
      `v_row.${q(contract.versionColumn)}`
    ),
    ...resultLines(
      contract,
      root,
      false,
      target
        ? ifThen(`${EXPECTED_VERSION} IS NULL`, [
            returnWithPrevious(
              "v_result",
              `v_old.${q(contract.versionColumn)}`
            ),
          ])
        : []
    ),
  ]
  return coreFunction(
    fn,
    "p_id uuid, p_expected_version bigint, p_mark boolean",
    [
      "v_old record;",
      "v_new record;",
      "v_row record;",
      "v_count bigint;",
      "v_result jsonb;",
    ],
    statements
  )
}

/**
 * `<t>_publish` і `<t>_unpublish` (Р-D1-11): перехід колонки `published` на
 * скелеті `mark_deletion`. Колонки — факти контракту дії (`transition`,
 * `coupled`), а не друге джерело: перехід називає `published`, пов'язана
 * колонка `publish` — позначку. Позначений рядок не публікується (Р-D1-10):
 * відмова `marked` — до запису й після права, щоб без права стан позначки не
 * розкривався (Рт4). Сигнал переходу — `update`: перелік `op` приймача T4 не
 * змінюється, а `publish`/`unpublish` бачить `Change.operation` T3.
 */
function publicationFunction(
  contract: CatalogCommandContract,
  fn: QualifiedName,
  action: string,
  publish: boolean,
  parts: CoreParts
): string {
  const { table, key } = contract
  const root = ROOT_ID
  const rights = must(
    parts.facts.rights.actions.find((a) => a.action === action)
  )
  const published = q(must(rights.transition).column)
  const marked =
    rights.coupled === undefined
      ? undefined
      : {
          column: q(rights.coupled.column),
          // Те саме порівняння, що в тригера ефектів (Р-D1-10): дозволене
          // лише значення пов'язаної колонки після дії.
          allowed: sqlLiteral(rights.coupled.value),
        }
  const value = sqlLiteral(publish)
  const changed = new Set([
    published,
    ...(parts.updatedBy === undefined ? [] : [q(parts.updatedBy)]),
  ])
  const statements = [
    ...ifThen(`${EXPECTED_VERSION} IS NULL`, [
      invalid(sqlLiteral(E.invalid.expectedVersion)),
    ]),
    ...parts.context(action, root),
    ...transitionLock(contract, parts),
    ...parts.lockedOld(root, "NO KEY UPDATE"),
    ...parts.rightsIf(action, "update", "v_old", E.forbidden.noRight),
    ...(marked === undefined
      ? []
      : ifThen(`v_old.${marked.column} IS DISTINCT FROM ${marked.allowed}`, [
          invalid(sqlLiteral(E.invalid.marked)),
        ])),
    "v_new := v_old;",
    `v_new.${published} := ${value};`,
    ...(parts.updatedBy === undefined
      ? []
      : [`v_new.${q(parts.updatedBy)} := ${CURRENT_USER};`]),
    ...parts.relink(
      contract.carrierLinks.filter((link) =>
        link.pairs.some((p) => changed.has(q(p.local)))
      )
    ),
    ...parts.rightsIf(action, "update", "v_new", E.forbidden.newCarrier),
    `UPDATE ${relation(table)} r SET ${published} = ${value} WHERE r.${q(key)} = ${root} RETURNING * INTO v_row;`,
    "GET DIAGNOSTICS v_count = ROW_COUNT;",
    ...ifThen("v_count = 0", [noRight]),
    ...parts.signal(
      "v_row",
      signalOp("update"),
      `v_row.${q(contract.versionColumn)}`
    ),
    ...resultLines(contract, root, false),
  ]
  return coreFunction(
    fn,
    "p_id uuid, p_expected_version bigint",
    [
      "v_old record;",
      "v_new record;",
      "v_row record;",
      "v_count bigint;",
      "v_result jsonb;",
    ],
    statements
  )
}

/**
 * Ядра оболонки проведення документа (проведення «Ядра проведення»): `post`,
 * `unpost` і `reopen` на тих самих частинах, що й решта ядер. Є лише в документа, який проводить рухи (`contract.posting`).
 */
function postingKernels(
  contract: CatalogCommandContract,
  parts: CoreParts
): { fn: QualifiedName; args: string; sql: string }[] {
  const { posting } = contract
  if (posting === undefined) return []
  const { functions } = posting
  const args = "uuid, bigint"
  return [
    {
      fn: functions.post,
      args,
      sql: postingStateFunction(contract, functions.post, "post", parts),
    },
    {
      fn: functions.unpost,
      args,
      sql: postingStateFunction(contract, functions.unpost, "unpost", parts),
    },
    {
      fn: functions.reopen,
      args,
      sql: postingStateFunction(contract, functions.reopen, "reopen", parts),
    },
  ]
}

/** Колонки стану проведення шапки: `posted`, коли й ким (проведення «Незмінність проведеного»). */
function postingColumns(contract: CatalogCommandContract, parts: CoreParts) {
  const { table } = contract
  const posted = q(
    must(
      must(parts.facts.rights.actions.find((a) => a.action === "post"))
        .transition
    ).column
  )
  const standard = (logicalName: string) => {
    const found = findStandardColumn(
      table,
      must(postedColumns().find((d) => d.logicalName === logicalName)),
      parts.facts.attributeCase
    )
    return found === undefined ? undefined : q(found.name)
  }
  return {
    posted,
    // Без довідника користувачів `posted_by_id` немає (проведення «Незмінність проведеного»).
    at: standard("postedAt"),
    by: standard("postedBy"),
    mark: q(
      standardColumn(table, deletionMarkColumn(), parts.facts.attributeCase)
        .name
    ),
  }
}

/**
 * Умова порожнього значення реквізиту шапки чи рядка ТЧ — та сама, що в CHECK шапки
 * (`requiredOnPostExpression`): будь-яка колонка `NULL`, а скалярний рядок
 * ще й з самих пробільних символів.
 */
function emptyCondition(
  row: "r" | "v_old",
  table: PhysicalTable,
  columns: readonly string[]
): string {
  const parts = columns.map((c) => `${row}.${q(c)} IS NULL`)
  const type = table.columns.find((c) => c.name === columns[0])?.type
  const text =
    columns.length === 1 &&
    type !== undefined &&
    !type.endsWith("[]") &&
    (type === "text" || type.startsWith("character varying"))
  if (text) parts.push(`${row}.${q(columns[0]!)} ~ '^\\s*$'`)
  return parts.join(" OR ")
}

/**
 * Обов'язкові при проведенні реквізити шапки. CHECK шапки судить їх лише на
 * `UPDATE … posted`, після рухів: реквізит, який рух бере в ресурс, упав би
 * раніше на `NOT NULL` регістра, і відмова назвала б не поле документа (#1180).
 */
function requiredOnPostHeaderLines(contract: CatalogCommandContract): string[] {
  const { table, posting } = contract
  return (posting?.requiredHeader ?? []).flatMap(({ columns }) =>
    ifThen(emptyCondition("v_old", table, columns), [
      `RAISE EXCEPTION USING ERRCODE = '${E.requiredOnPost.errcode}', MESSAGE = '${E.requiredOnPost.message}', TABLE = ${sqlLiteral(table.name)}, COLUMN = ${sqlLiteral(must(columns[0]))};`,
    ])
  )
}

/**
 * Обов'язкові при проведенні реквізити рядків ТЧ (проведення «Ядра проведення»): CHECK
 * рядка не знає, чи проведена шапка, тож ядро перевіряє само. Відмова — `23502`
 * з `TABLE` і `COLUMN` реквізиту та `DETAIL` — номером першого порожнього
 * рядка (`mapDatabaseError` береться за таблицю й колонку; номер рядка
 * мапінгу додає В4).
 */
function requiredOnPostLines(contract: CatalogCommandContract): string[] {
  return (contract.posting?.requiredSections ?? []).flatMap((required) => {
    const section = must(
      contract.tabularSections.find(
        (s) =>
          s.table.schema === required.table.schema &&
          s.table.name === required.table.name
      )
    )
    return required.columns.flatMap(({ columns }) => [
      `SELECT r.${q(section.lineNumber)} INTO v_line FROM ${relation(section.table)} r WHERE r.${q(section.parent)} = ${ROOT_ID} AND (${emptyCondition("r", section.table, columns)}) ORDER BY r.${q(section.lineNumber)} LIMIT 1;`,
      ...ifThen("FOUND", [
        `RAISE EXCEPTION USING ERRCODE = '${E.requiredOnPost.errcode}', MESSAGE = '${E.requiredOnPost.message}', TABLE = ${sqlLiteral(section.table.name)}, COLUMN = ${sqlLiteral(must(columns[0]))}, DETAIL = v_line::text;`,
      ]),
    ])
  })
}

/**
 * `<t>_post`, `<t>_unpost` і `<t>_reopen` (проведення «Ядра проведення», «Операції й пакет»): перехід
 * `posted` на скелеті `publish`. Замок `FOR UPDATE` (проведення «Порядок замків»): `post` бере його
 * ще до привілейованої функції рухів. Стан — до права, як у проведення «Порядок замків» (причину
 * `posted` бачить лише той, хто пройшов замок під RLS). `reopen` — той самий
 * перехід `unpost` без рухів: їх тримає відкладений FK реєстратора (проведення «Інваріант реєстратора»).
 */
function postingStateFunction(
  contract: CatalogCommandContract,
  fn: QualifiedName,
  kind: "post" | "unpost" | "reopen",
  parts: CoreParts
): string {
  const { table, key, posting } = contract
  const root = ROOT_ID
  const post = kind === "post"
  // Контекст і право `reopen` — дії `unpost` (проведення «Операції й пакет»).
  const action = post ? "post" : "unpost"
  const columns = postingColumns(contract, parts)
  const movements = post
    ? posting?.functions.postMovements
    : kind === "unpost"
      ? posting?.functions.unpostMovements
      : undefined
  const value = sqlLiteral(post)
  const sets = [
    [columns.posted, value],
    ...(columns.at === undefined
      ? []
      : [[columns.at, post ? "now()" : "NULL"]]),
    ...(columns.by === undefined
      ? []
      : [[columns.by, post ? CURRENT_USER : "NULL"]]),
  ] as const
  const changed = new Set([
    ...sets.map(([column]) => column),
    ...(parts.updatedBy === undefined ? [] : [q(parts.updatedBy)]),
  ])
  const statements = [
    ...ifThen(`${EXPECTED_VERSION} IS NULL`, [
      invalid(sqlLiteral(E.invalid.expectedVersion)),
    ]),
    ...parts.context(action, root),
    ...parts.lockedOld(root, "UPDATE"),
    ...(post
      ? [
          ...ifThen(`v_old.${columns.posted} IS TRUE`, [posted]),
          ...ifThen(`v_old.${columns.mark} IS TRUE`, [deletionMarked]),
        ]
      : ifThen(`v_old.${columns.posted} IS NOT TRUE`, [notPosted])),
    ...parts.rightsIf(action, "update", "v_old", E.forbidden.noRight),
    ...(post
      ? [
          ...requiredOnPostHeaderLines(contract),
          ...requiredOnPostLines(contract),
        ]
      : []),
    "v_new := v_old;",
    ...sets.map(([column, to]) => `v_new.${column} := ${to};`),
    ...(parts.updatedBy === undefined
      ? []
      : [`v_new.${q(parts.updatedBy)} := ${CURRENT_USER};`]),
    ...parts.relink(
      contract.carrierLinks.filter((link) =>
        link.pairs.some((p) => changed.has(q(p.local)))
      )
    ),
    ...parts.rightsIf(action, "update", "v_new", E.forbidden.newCarrier),
    ...(movements === undefined
      ? []
      : [`PERFORM ${relation(movements)}(${root});`]),
    `UPDATE ${relation(table)} r SET ${sets.map(([column, to]) => `${column} = ${to}`).join(", ")} WHERE r.${q(key)} = ${root} RETURNING * INTO v_row;`,
    // Відкликання права між замком і `UPDATE` — нуль рядків, відмова.
    "GET DIAGNOSTICS v_count = ROW_COUNT;",
    ...ifThen("v_count = 0", [noRight]),
    ...parts.signal(
      "v_row",
      signalOp("update"),
      `v_row.${q(contract.versionColumn)}`
    ),
    ...resultLines(contract, root, false),
  ]
  return coreFunction(
    fn,
    "p_id uuid, p_expected_version bigint",
    [
      "v_old record;",
      "v_new record;",
      "v_row record;",
      "v_count bigint;",
      ...(post ? ["v_line bigint;"] : []),
      "v_result jsonb;",
    ],
    statements
  )
}

/**
 * `<t>_lock(p_action, p_id, p_expected_version, p_expected_values, p_keys)`
 * (ADR-0204): замок наявного рядка з судом права до першого рядка коду
 * застосунку. Рядок повертає без змін; стан (проведено, позначено,
 * предвизначено) далі судить ядро операції.
 *
 * Гілка — на кожну операцію `lockActionsOf`, а дія контексту, право й правило
 * версії в ній — літерали: параметр обирає гілку, але звірки не обійде.
 * Порядок і частини — ті самі, що в ядрі операції, тож відмова однакова. Сила
 * замка — теж: `post` бере `FOR UPDATE` одразу, бо підвищення сили в ядрі дало
 * б `40P01` проти сусіда, що вже тримає `FOR KEY SHARE`.
 *
 * `p_keys` — колонки входу, разом із `tabular`, до коду застосунку: за ними
 * замок бачить зміну батька й поле, якому не дали очікуваного значення. Їх
 * читає лише `update`: решта дій значень не несе.
 */
function lockFunction(
  contract: CatalogCommandContract,
  parts: CoreParts
): string {
  const { actions, marking } = contract
  const { action, root, version, values, keys } = LOCK
  const refuse = (detail: string) => [invalid(sqlLiteral(detail))]
  const versionRequired = ifThen(
    `${version} IS NULL`,
    refuse(E.invalid.expectedVersion)
  )
  // Поля судить лише `update`: в іншій дії вони лишилися б незвіреними мовчки.
  const noValues = ifThen(
    `${values} IS NOT NULL`,
    refuse(E.invalid.expectedValues)
  )
  const fields = fieldsRule(contract, LOCK_FIELDS)
  const branch = (
    right: string,
    steps: {
      input: string[]
      locks: string[]
      strength?: RowLockStrength
      check?: Omit<VersionCheck, "version">
      fields?: string[]
    }
  ) => [
    ...steps.input,
    ...parts.context(right, root),
    ...steps.locks,
    ...parts.lockedOld(root, steps.strength ?? "NO KEY UPDATE", {
      version,
      ...steps.check,
    }),
    ...parts.rightsIf(right, "update", "v_old", E.forbidden.noRight),
    ...(steps.fields ?? []),
  ]
  const transition = (right: string) =>
    branch(right, {
      input: [...versionRequired, ...noValues],
      locks: transitionLock(contract, parts),
    })
  // Ціль поширення версії не несе. Що рядок справді ціль, база не перевіряє:
  // `NULL` передає лише T3 і лише для фази цілі.
  const target = marking?.target === true
  const branches: Record<LockAction, () => string[]> = {
    update: () =>
      branch(actions.update, {
        input: [
          ...ifThen(
            `${version} IS NULL AND ${values} IS NULL`,
            refuse(E.invalid.expectedVersion)
          ),
          // Без переліку замок ієрархії мовчки не взявся б.
          ...ifThen(`${keys} IS NULL`, refuse(E.invalid.keys)),
          ...fields.input,
        ],
        locks: parentLock(contract, parts, (p) => `${p} = ANY (${keys})`),
        check: { values },
        fields: fields.check,
      }),
    markDeletion: () =>
      branch(must(actions.markDeletion), {
        input: [...(target ? [] : versionRequired), ...noValues],
        locks: closureLocks(contract),
        check: { optional: target },
      }),
    publish: () => transition(must(actions.publish)),
    unpublish: () => transition(must(actions.unpublish)),
    // Документ ієрархії не має, тож advisory-замка тут, як і в ядрі, немає.
    post: () =>
      branch("post", {
        input: [...versionRequired, ...noValues],
        locks: [],
        strength: "UPDATE",
      }),
  }
  return coreFunction(
    contract.functions.lock,
    "p_action text, p_id uuid, p_expected_version bigint, p_expected_values jsonb, p_keys text[]",
    [
      "v_exp record;",
      "v_expected jsonb;",
      "v_current jsonb;",
      "v_old record;",
      "v_row record;",
      "v_key text;",
      "v_result jsonb;",
    ],
    [
      ...parts.closedToAct,
      ...lockActionsOf(contract).flatMap((operation, i) => [
        `${i === 0 ? "IF" : "ELSIF"} ${action} = ${sqlLiteral(operation)} THEN`,
        ...indent(branches[operation]()),
      ]),
      // Сюди ж іде й `NULL`: жодна умова з ним не істинна.
      "ELSE",
      ...indent(refuse(E.invalid.action)),
      "END IF;",
      "v_row := v_old;",
      ...resultLines(contract, root, false),
    ]
  )
}

/**
 * `<t>_delete` — «Призначення», довідник членства виду з запрошеннями й
 * довідник, чия роль дозволяє стирати рядки (факт `erasable`)
 * (спека П4 §6.6): призначення не має посилань на себе, а учасник, що очікує,
 * — лише призначення, які пакет видаляє раніше, тож обидва видаляються
 * фізично. Рядок членства з користувачем відхиляє тригер ефектів (спека
 * запрошень §4). Результат — ключ, версія й скоуп видаленого рядка; читати
 * рядок після `DELETE` нічого.
 */
function deleteFunction(
  contract: CatalogCommandContract,
  fn: QualifiedName,
  action: string,
  parts: CoreParts
): string {
  const { table, key, scopeColumn } = contract
  const root = ROOT_ID
  // Скоуп рядка «до» потрібен набору змін для write-back (`docs/architecture/client-write.md` «Спроба й write-back»); у кореня
  // виду скоупу скоуп — сам ключ, і другий запис його лише дублював би.
  const scope =
    scopeColumn === undefined || scopeColumn === key
      ? ""
      : `, ${sqlLiteral(scopeColumn)}, v_old.${q(scopeColumn)}`
  const statements = [
    ...parts.closedToAct,
    // Без версії `lockedOld` дав би `conflict`: вхід без версії — помилка
    // виклику, як у позначці видалення, а не конфлікт.
    ...ifThen(`${EXPECTED_VERSION} IS NULL`, [
      invalid(sqlLiteral(E.invalid.expectedVersion)),
    ]),
    ...parts.context(action, root),
    // `FOR UPDATE`, не `NO KEY UPDATE` (спека П4 §6.6): `DELETE` конфліктує з
    // `KEY SHARE` RI-перевірок за природою, тож замок бере ту саму силу
    // одразу, а не підвищує її вже на `DELETE`.
    ...parts.lockedOld(root, "UPDATE"),
    ...parts.rightsIf(action, "delete", "v_old", E.forbidden.noRight),
    `DELETE FROM ${relation(table)} r WHERE r.${q(key)} = ${root};`,
    // Відкликання права між замком і `DELETE` — нуль рядків, відмова.
    "GET DIAGNOSTICS v_count = ROW_COUNT;",
    ...ifThen("v_count = 0", [noRight]),
    // Версія й скоуп — стану «до»: рядка вже немає (реалтайм «Ядро команди»).
    ...parts.signal(
      "v_old",
      signalOp("delete"),
      `v_old.${q(contract.versionColumn)}`
    ),
    `RETURN jsonb_build_object(${sqlLiteral(key)}, ${root}, ${sqlLiteral(contract.versionColumn)}, v_old.${q(contract.versionColumn)}::text${scope})::text;`,
  ]
  return coreFunction(
    fn,
    "p_id uuid, p_expected_version bigint",
    ["v_old record;", "v_count bigint;"],
    statements
  )
}

/**
 * `<членство>_invitation_issue(p_member, p_hash)` (спека запрошень §4, крок 2):
 * ядро видачі під контекстом `update` довідника членства з коренем —
 * учасником. Рядок береться `FOR NO KEY UPDATE` під RLS: відсутній, чужий чи
 * без права `update` — `no-right`, як будь-яка зміна. Користувач рядка
 * заповнений чи рядок позначено — `invitation.not-pending`. Видавати може
 * лише адміністратор прав скоупу учасника: `administerRights` на
 * «Призначеннях ролей» рівня виду тією самою формою, що гейт функцій аналізу,
 * — функціями фактів, тож правами початку транзакції. Запис і ⊆ — функція
 * запису; ядро повертає строк дії, секрет у базі не з'являється.
 */
function invitationIssueFunction(
  contract: CatalogCommandContract,
  invitation: InvitationKind,
  parts: CoreParts
): string {
  const { table, key } = contract
  const root = "$1"
  const action = contract.actions.update
  const m = invitation.facts.membership
  const statements = [
    ...parts.context(action, root),
    `SELECT * INTO v_old FROM ${relation(table)} r WHERE r.${q(key)} = ${root} FOR NO KEY UPDATE;`,
    // Замок застосовує `UPDATE USING`, тож відсутній і чужий рядок — та сама
    // відмова (Рт4).
    ...ifThen("NOT FOUND", [noRight]),
    ...parts.rightsIf(action, "update", "v_old", E.forbidden.noRight),
    ...ifThen(
      [
        `v_old.${q(m.user)} IS NOT NULL`,
        ...(m.deletion === undefined ? [] : [`v_old.${q(m.deletion)}`]),
      ].join(" OR "),
      [
        `RAISE EXCEPTION USING ERRCODE = '${E.invitationNotPending.errcode}', MESSAGE = '${E.invitationNotPending.message}';`,
      ]
    ),
    ...ifThen(
      `NOT ${scopeAdministerRights(invitation.facts.assignmentsLabel, invitation.facts.kindId, `v_old.${q(m.scope)}`)}`,
      [noRight]
    ),
    `RETURN jsonb_build_object('expiresAt', ${relation(INVITATION_PUT_FUNCTION)}(${root}, $2))::text;`,
  ]
  return coreFunction(
    invitationIssueFunctionName(table),
    "p_member uuid, p_hash bytea",
    ["v_old record;"],
    statements
  )
}

const principalNotPending = `RAISE EXCEPTION USING ERRCODE = '${E.principalNotPending.errcode}', MESSAGE = '${E.principalNotPending.message}';`

/**
 * `<членство>_principal_provision(p_member, p_user, p_kind, p_description)`
 * (спека М9 §5.2, ядро рівня скоупу) під контекстом `provisionPrincipal`
 * довідника членства з коренем — учасником: сесію з `act` відмовляє T3 до
 * бази (а функція провізії — ще раз). Рядок учасника під RLS читання:
 * відсутній, чужий чи без права `update` (`rightsCheck`) — `no-right`; користувач заповнений чи рядок позначено
 * — `principal.not-pending`; без `administerRights` на «Призначеннях ролей»
 * рівня в скоупі учасника (функції фактів, права початку транзакції) —
 * `no-right`. Запис — функція провізії; ядро повертає рядок учасника після
 * заповнення, як `update` довідника членства (Р-ПМ1-9), і версію «до», яку
 * функція провізії прочитала під своїм замком.
 */
function principalProvisionMemberFunction(
  contract: CatalogCommandContract,
  kind: PrincipalProvisionKind,
  parts: CoreParts
): string {
  const { table, key } = contract
  const root = "$1"
  const m = kind.membership
  const statements = [
    ...parts.context(provisionPrincipalMemberAction.name, root),
    // Без замка: під контекстом провізії політика `UPDATE` кореня судить дію
    // контексту, якої не дає жоден грант, тож `FOR NO KEY UPDATE` під RLS не
    // бачив би рядка ніколи. Рядок читається політикою читання (відсутній чи
    // чужий — `no-right`), право `update` судить `rightsCheck` над ним, а
    // замок бере функція провізії, яка й заповнює рядок.
    `SELECT * INTO v_old FROM ${relation(table)} r WHERE r.${q(key)} = ${root};`,
    ...ifThen("NOT FOUND", [noRight]),
    ...parts.rightsIf(
      contract.actions.update,
      "update",
      "v_old",
      E.forbidden.noRight
    ),
    ...ifThen(
      [
        `v_old.${q(m.user)} IS NOT NULL`,
        ...(m.deletion === undefined ? [] : [`v_old.${q(m.deletion)}`]),
      ].join(" OR "),
      [principalNotPending]
    ),
    ...ifThen(
      `NOT ${scopeAdministerRights(kind.assignmentsLabel, kind.kindId, `v_old.${q(m.scope)}`)}`,
      [noRight]
    ),
    `v_before := ${relation(PRINCIPAL_PROVISION_FUNCTION)}(${root}, $2, $3, $4);`,
    `SELECT * INTO v_row FROM ${relation(table)} r WHERE r.${q(key)} = ${root};`,
    // Рядок змінила функція провізії, тож сигнал зміни (реалтайм
    // «Ядро команди») дає ядро — з версією «після», як `update` довідника.
    ...parts.signal(
      "v_row",
      signalOp("update"),
      `v_row.${q(contract.versionColumn)}`
    ),
    returnWithPrevious(rowJson(table, "v_row"), "v_before"),
  ]
  return coreFunction(
    principalProvisionFunctionName(table),
    "p_member uuid, p_user uuid, p_kind text, p_description text",
    ["v_old record;", "v_row record;", "v_before bigint;"],
    statements
  )
}

/**
 * `<«Користувачі»>_principal_provision(p_user, p_kind, p_description)` (спека
 * М9 §5.2, ядро глобального рівня) під контекстом `provisionPrincipal`
 * «Користувачів» з коренем — новим рядком: без `administerRights` на
 * глобальних «Призначеннях ролей» — `no-right`. Рядка ядро не повертає: актор
 * не має права читати вставлений рядок «Користувачів», тож позиція порожня
 * (Р-ПМ1-9).
 */
function principalProvisionUsersFunction(
  contract: CatalogCommandContract,
  global: PrincipalProvisionGlobal,
  parts: CoreParts
): string {
  const root = "$1"
  const statements = [
    ...parts.context(provisionPrincipalUsersAction.name, root),
    ...ifThen(`NOT ${globalAdministerRights(global.assignmentsLabel)}`, [
      noRight,
    ]),
    `PERFORM ${relation(PRINCIPAL_PROVISION_FUNCTION)}(NULL, ${root}, $2, $3);`,
    "RETURN NULL;",
  ]
  return coreFunction(
    principalProvisionFunctionName(contract.table),
    "p_user uuid, p_kind text, p_description text",
    [],
    statements
  )
}

/**
 * Операція сигналу зміни рядка (схема відправки T0, реалтайм «Формат сигналу»).
 */
const signalOp = (op: ChangeSignal["op"]) => sqlLiteral(op)

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("internal: missing command input")
  return value
}
