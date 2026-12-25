import {
  KIND_REGISTRY,
  USER_PLATFORM_COLUMNS,
  actionRequires,
  authorColumns,
  closeRequires,
  keyColumn,
  provisionPrincipalUsersAction,
  singleUuidKeyColumn,
  standardElementId,
  type ActionEffects,
  type CustomTable,
  type Dml,
  type KindAction,
  type PhysicalSnapshot,
  type Project,
  type Role,
  type SourceCondition,
  transitionWrittenColumns,
} from "simetra/model"
import {
  mainTableOf,
  type AccessDimensionContract,
  type AssignmentSourceContract,
  type Contracts,
  type MembershipSourceContract,
  type RightsAction,
  type SourceConditionContract,
  type RightsContract,
  type RightsExtent,
  type RightsProjectionRow,
  type RoleContract,
  type TableRightsContract,
} from "../contracts"
import { compareStrings, type Diagnostic } from "../diagnostics"
import type { ParsedObject } from "../stages/files"
import { type ResolvedReference } from "../stages/identity"
import {
  elementColumns,
  kindLabelOf,
  membershipUserOf,
  type ModelStageResult,
} from "../stages/model"
import {
  bindingContract,
  carrierTarget,
  elementField,
  resolveCarrier,
  type CarrierContext,
} from "./carriers"
import {
  accessCarrier,
  accessDimensionId,
  accessOf,
  bindingOf,
  carrierContext,
  customActionEffects,
  customActionsOf,
  declarationsOf,
  grantRecords,
  headerReference,
  includedSets,
  isRightsContainer,
  isUsers,
  ownershipOf,
  recordCustomAction,
  recordExtent,
  recordObjects,
  roleLevel,
  scopeKindOf,
  sourceLevel,
  sourceLiteralType,
  supportedExtents,
} from "./facts"
import {
  compareExtents,
  expandRole,
  type DeclarationInput,
  type ResolvedGrant,
} from "./expand"
import {
  platformActionTargets,
  standardActionsOf,
  type PlatformActionTargets,
} from "./invitations"
import { must, projectTarget } from "./references"
import { objectTarget } from "../reference-targets"
import { findStandardColumn } from "../standard-column"

/**
 * Спільний набір обсягів дій об'єкта. Усі дії об'єкта мають один набір
 * (на цьому стоїть єдина умова політик запису): різні набори дали б
 * мовчазне розходження політик, тож це внутрішня помилка компілятора.
 */
export function uniformExtents(
  actions: readonly RightsAction[],
  label: string
): RightsExtent[] {
  const first = must(actions[0]).extents
  const key = JSON.stringify(first)
  if (actions.some((a) => JSON.stringify(a.extents) !== key)) {
    throw new Error(`internal: rights actions of ${label} differ in extents`)
  }
  return first
}

/**
 * Контракти прав (`docs/architecture/rights.md` «Словник дій і граф вимог»):
 * запис має кожен об'єкт виду з непорожнім `rightsExtents`. Викликається лише
 * на моделі без помилок: цикли вимог і невідомі дії вже відхилила стадія 4, тож
 * замикання не кидає.
 */
export function rightsContracts(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  physical: PhysicalSnapshot,
  project: Project,
  bindings: ModelStageResult["bindings"]
): RightsContract[] {
  const ctx = carrierContext({ objects, references, physical, project })
  const targets = platformActionTargets(objects, references, project)
  return objects
    .filter((object) => KIND_REGISTRY[object.kind].rightsExtents.length > 0)
    .map((object) => rightsContract(object, ctx, bindings, targets))
    .sort((a, b) => compareStrings(a.objectId, b.objectId))
}

/**
 * Контракт об'єкта виду без сховища (спека звітів §6): мітка, скоуп і дії.
 * Рядків немає, тож немає й носіїв, переходів, контейнера та ефектів.
 */
function tablelessContract(
  object: ParsedObject,
  references: readonly ResolvedReference[]
): RightsContract {
  const actions = KIND_REGISTRY[object.kind].actions(object.data)
  const closed = closeRequires(
    actions.map((a) => ({ name: a.name, requires: actionRequires(a) }))
  )
  const scopeKindId = scopeKindOf(object, references)
  const extents = supportedExtents(object, references)
  return {
    objectId: must(object.id),
    kindLabel: must(kindLabelOf(object)),
    ...(scopeKindId === undefined ? {} : { scopeKindId }),
    actions: actions.map((a) => ({
      action: a.name,
      name: a.name,
      requires: [...must(closed.get(a.name))],
      effects: { dml: [], header: [], tabularSections: false },
      natural: [],
      extents,
    })),
    transitions: [],
    ownership: [],
    access: [],
  }
}

function rightsContract(
  object: ParsedObject,
  ctx: CarrierContext,
  bindings: ModelStageResult["bindings"],
  targets: PlatformActionTargets
): RightsContract {
  // За реєстром, а не за відсутністю таблиці: втрачена таблиця виду зі
  // сховищем лишається внутрішньою помилкою.
  return KIND_REGISTRY[object.kind].materializes === "none"
    ? tablelessContract(object, ctx.references)
    : storedContract(object, ctx, bindings, targets)
}

/**
 * Контракт об'єкта зі сховищем. Тип результату вимагає таблицю: контракт без
 * неї `tableRights` мовчки викинув би, і об'єкт лишився б без політик.
 */
function storedContract(
  object: ParsedObject,
  ctx: CarrierContext,
  bindings: ModelStageResult["bindings"],
  targets: PlatformActionTargets
): TableRightsContract {
  const { references, physical } = ctx
  const def = KIND_REGISTRY[object.kind]
  const objectId = must(object.id)
  const table = must(mainTableOf(physical, objectId))
  const columnsOf = elementColumns(
    object,
    table,
    ctx.project.naming.attributeCase
  )
  const standard = standardActionsOf(object, targets)
  const custom = customActionsOf(object)
    .map((action, index) => ({ action, index }))
    .sort((a, b) => compareStrings(must(a.action.id), must(b.action.id)))

  // Ключ дії в контракті — слово словника чи UUID кастомної
  // (`docs/architecture/rights.md` «Словник дій і граф вимог»), тож і вимоги
  // замикаються над ключами: ім'я кастомної дії може змінитися.
  const standardNames = new Set<string>(standard.map((a) => a.name))
  const keyOf = (name: string) =>
    standardNames.has(name)
      ? name
      : must(custom.find((c) => c.action.name === name)?.action.id)
  const customEffects = new Map(
    custom.map(({ action }) => [action, customActionEffects(action)])
  )
  // Корінь виду скоупу — ціль посилання `scopeKind.root`; зовнішній корінь
  // об'єкта не має.
  const root = references.some(
    (r) => r.role === "scopeKind.root" && r.to.id === objectId
  )
  // Ребро `create ⇒ read` кореня знято (`docs/architecture/rights.md`
  // «Словник дій і граф вимог»): `read` кореня дає лише роль рівня скоупу, а
  // `create` — лише `global` чи `everyUser` («Рівні призначення»), тож з ребром
  // право створення не діяло б ніколи. Реєстр видів не знає, який об'єкт —
  // корінь, тож ребро знімає контракт.
  const standardRequires = (a: (typeof standard)[number]) => {
    const edges = actionRequires(a)
    return root && a.name === "create"
      ? edges.filter((edge) => edge !== "read")
      : edges
  }
  const closed = closeRequires([
    ...standard.map((a) => ({ name: a.name, requires: standardRequires(a) })),
    ...custom.map(({ action }) => ({
      name: must(action.id),
      requires: actionRequires({
        requires: action.requires.map(keyOf),
        effects: must(customEffects.get(action)),
      }),
    })),
  ])

  const scopeKindId = scopeKindOf(object, references)
  // Носії вже перевірила стадія 4, тож резолв тут не падає, а ціль власності
  // — «Користувачі» чи учасник виду скоупу самого об'єкта (довідник членства
  // чи прийняте джерело того самого виду).
  const ownership = ownershipOf(object).map((carrier, index) => {
    const resolved = resolveCarrier(
      object,
      carrier,
      { pointer: `/ownership/${index}`, field: "ownership" },
      ctx
    )
    if (!resolved.ok) throw new Error("internal: unchecked rights carrier")
    return {
      ...resolved.contract,
      owner: isUsers(carrierTarget(resolved.terminal))
        ? ({ users: true } as const)
        : { membership: must(scopeKindId) },
    }
  })
  // Автор кореня — власний носій `createdBy`: `create@own` кореня судить лише
  // його, бо інших власників новий корінь ще не має
  // (`docs/architecture/rights.md` «Рівні призначення»).
  const authorColumn = findStandardColumn(
    table,
    must(authorColumns().find((c) => c.logicalName === "createdBy")),
    ctx.project.naming.attributeCase
  )?.name
  const rootAuthor =
    root && authorColumn !== undefined
      ? ownership.find(
          (carrier) =>
            carrier.via === undefined && carrier.value === authorColumn
        )?.value
      : undefined
  // Контейнер прив'язки — кінцевий у ланцюжку (спека прав контейнера §2): контейнерна роль
  // бачить вид через нього, а носій рядка — колонка чи копія прив'язки.
  let binding: RightsContract["binding"]
  if (bindingOf(object) !== undefined) {
    binding = bindingContract(bindings.get(objectId), ctx.physical)
    if (binding === undefined) {
      throw new Error("internal: unchecked container binding")
    }
  }
  const access = accessOf(object).map((mapping, index) => {
    const { carrier, pointer } = accessCarrier(mapping, index)
    const resolved = resolveCarrier(
      object,
      carrier,
      { pointer, field: "access", role: "access.attribute" },
      ctx
    )
    if (!resolved.ok) throw new Error("internal: unchecked rights carrier")
    return {
      dimensionId: must(accessDimensionId(object, index, references)),
      carrier: resolved.contract,
    }
  })
  const extents = supportedExtents(object, references)
  const physicalOf = (logicalName: string) =>
    must(columnsOf.get(standardElementId(objectId, { logicalName })))
  // Колонка «лише коли є ціль» може не існувати: ефект дії зводиться до
  // наявних колонок (без довідника користувачів немає `posted_by_id`). Решта —
  // дрейф реєстру, якщо колонки немає.
  const physicalOrAbsent = (logicalName: string) =>
    def
      .standardColumns(object.data, undefined)
      .find((c) => c.logicalName === logicalName)?.onlyWithTarget === true
      ? (columnsOf.get(standardElementId(objectId, { logicalName })) ?? [])
      : physicalOf(logicalName)
  // Колонки переходів — з `transition` стандартних дій виду (без гілки за
  // видом), значення за замовчуванням — зі стандартної колонки реєстру.
  const standardColumns = def.standardColumns(object.data, undefined)
  const transitions = [
    ...new Set(
      standard.flatMap((a) => (a.transition ? [a.transition.column] : []))
    ),
  ]
    .flatMap((logicalName) => {
      const standardColumn = must(
        standardColumns.find((c) => c.logicalName === logicalName)
      )
      return physicalOf(logicalName).map((column) => ({
        column,
        default: must(standardColumn.default),
      }))
    })
    .sort((a, b) => compareStrings(a.column, b.column))
  // Колонки переходів і колонки, що дія-перехід пише в шапці (`posted_at`,
  // `posted_by_id` поряд з `posted`), змінює лише дія-перехід, тож `"all"`
  // розгортається в явний перелік без них (`docs/architecture/rights.md`
  // «Словник дій і граф вимог»): тригер ефектів порівнює їх, як будь-які
  // колонки поза ефектом дії.
  const transitionColumns = new Set([
    ...transitions.map((t) => t.column),
    ...transitionWrittenColumns(standard).flatMap(physicalOrAbsent),
  ])
  // Ключ `ref` незмінний за будь-якої дії
  // (`docs/architecture/rights-administration.md` «Ролі, дельти й рядки
  // членства»): змінений ключ — зміна ідентичності кореня, тож у шапку дії він
  // не входить.
  const keyColumns = new Set(
    columnsOf.get(standardElementId(objectId, { logicalName: "ref" })) ?? []
  )
  const expandAll = [...columnsOf.values()]
    .flat()
    .filter(
      (column) => !transitionColumns.has(column) && !keyColumns.has(column)
    )
  // Ім'я шапки стандартної дії — факт реєстру; без фізичної колонки це дрейф
  // реєстру, а не порожній ефект.
  const canonicalHeader = (header: ActionEffects["header"]) =>
    header === "all" ? expandAll : header.flatMap(physicalOrAbsent)
  // Ім'я шапки кастомної дії резолвила стадія 2 і перевірила стадія 4, тож
  // відсутня колонка — дефект компілятора, а не тихо порожній ефект.
  const customHeader = (index: number, header: ActionEffects["header"]) =>
    header === "all"
      ? expandAll
      : header.flatMap((_, at) =>
          must(
            columnsOf.get(
              must(headerReference(object, index, at, references)).to.id
            )
          )
        )

  // Шапка платформної дії — колонка користувача довідника членства: це
  // реквізит застосунку, а не стандартний, тож реєстр його не називає (спека запрошень §5, крок 7).
  // Провізія глобального рівня на «Користувачах» (спека М9 §5.2) — за самою
  // дією, а не за об'єктом: вставка пише ключ, найменування й вид
  // користувача, а членства там немає.
  const platformHeader = (action: KindAction) =>
    action === provisionPrincipalUsersAction
      ? [
          keyColumn(false).logicalName,
          "description",
          USER_PLATFORM_COLUMNS.userKind.logicalName,
        ].flatMap(physicalOf)
      : must(columnsOf.get(must(must(membershipUserOf(object)).id)))
  const actions: RightsAction[] = [
    ...standard.map((a) => ({
      action: a.name,
      name: a.name,
      requires: [...must(closed.get(a.name))],
      ...(a.deniedWith ? { deniedWith: [...a.deniedWith] } : {}),
      effects: {
        dml: [...a.effects.dml],
        header: a.platform
          ? platformHeader(a)
          : canonicalHeader(a.effects.header),
        tabularSections: a.effects.tabularSections,
      },
      ...(a.platform ? { platform: true as const } : {}),
      natural: a.natural ? [...a.effects.dml] : [],
      ...(a.transition
        ? {
            transition: {
              ...a.transition,
              column: must(physicalOf(a.transition.column)[0]),
            },
          }
        : {}),
      ...(a.coupled
        ? {
            coupled: {
              ...a.coupled,
              column: must(physicalOf(a.coupled.column)[0]),
            },
          }
        : {}),
      extents,
    })),
    ...custom.map(({ action, index }) => {
      const id = must(action.id)
      const effects = must(customEffects.get(action))
      return {
        action: id,
        name: action.name,
        requires: [...must(closed.get(id))],
        effects: {
          dml: [...effects.dml],
          header: customHeader(index, effects.header),
          tabularSections: effects.tabularSections,
        },
        natural: [],
        extents,
      }
    }),
  ]
  const label = must(kindLabelOf(object))
  // На кожен DML — щонайбільше одна природна дія
  // (`docs/architecture/rights.md` «Словник дій і граф вимог»): інакше «решта
  // рядків» мала б дві рівноправні умови.
  const naturalDml = new Set<Dml>()
  for (const action of actions) {
    for (const dml of action.natural) {
      if (naturalDml.has(dml)) {
        throw new Error(
          `internal: rights actions of ${label} have two natural actions for ${dml}`
        )
      }
      naturalDml.add(dml)
    }
  }
  uniformExtents(actions, label)
  const system = def.rightsSystem?.(object.data)
  return {
    objectId,
    kindLabel: label,
    table: { schema: table.schema, name: table.name },
    ...(scopeKindId === undefined ? {} : { scopeKindId }),
    ...(root ? { root: true as const } : {}),
    ...(rootAuthor === undefined ? {} : { rootAuthor }),
    actions,
    transitions,
    ownership,
    ...(isRightsContainer(object) ? { container: true as const } : {}),
    ...(binding === undefined ? {} : { binding }),
    access,
    ...(system === undefined ? {} : { system }),
  }
}

/**
 * Контракти вимірів доступу проєкту (`docs/architecture/rights.md` «Обсяг:
 * власність, контейнер, вимір»). Викликається лише на моделі без помилок: ціль,
 * об'єкт і поля зв'язку вже перевірила стадія 4.
 */
export function accessDimensionContracts(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  physical: PhysicalSnapshot,
  project: Project
): AccessDimensionContract[] {
  const ctx = carrierContext({ objects, references, physical, project })
  const toId = (pointer: string, role: ResolvedReference["role"]) =>
    must(projectTarget(pointer, role, { references }))
  return project.accessDimensions
    .map((dimension, index): AccessDimensionContract => {
      const at = `/accessDimensions/${index}`
      const dimensionId = must(dimension.id)
      const targetId = toId(`${at}/target`, "dimension.target")
      if ("function" in dimension.values) {
        const { schema, name } = dimension.values.function
        return {
          dimensionId,
          name: dimension.name,
          targetId,
          values: {
            function: { schema: schema ?? project.defaultSchema, name },
          },
        }
      }
      const { relation } = dimension.values
      const relationAt = `${at}/values/relation`
      const object = must(
        ctx.byId.get(toId(`${relationAt}/object`, "dimension.relationObject"))
      )
      const table = must(mainTableOf(physical, must(object.id)))
      const field = (name: "subject" | "value") =>
        must(
          elementField(
            object,
            toId(`${relationAt}/${name}`, "dimension.relationField"),
            relation[name],
            ctx
          )
        )
      const column = (name: "subject" | "value") => field(name).column
      // Ціль суб'єкта стадія 4 вже звузила до «Користувачів» чи довідника
      // членства виду зв'язку.
      const subject = must(field("subject").target)
      return {
        dimensionId,
        name: dimension.name,
        targetId,
        values: {
          relation: {
            objectId: must(object.id),
            table: { schema: table.schema, name: table.name },
            subject: column("subject"),
            subjectTarget: isUsers(subject)
              ? { users: true }
              : { membership: must(scopeKindOf(subject, references)) },
            value: column("value"),
          },
        },
      }
    })
    .sort((a, b) => compareStrings(a.dimensionId, b.dimensionId))
}

/**
 * Контракти прийнятих джерел (`docs/architecture/rights.md` «Джерела членства
 * й призначень»): ідентичність, рівень і таблиця з фізичними колонками.
 * Викликається лише на моделі без помилок: таблиці, колонки, види й контейнери
 * вже резолвила стадія 2 і перевірила стадія 4.
 */
export function sourceContracts(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  physical: PhysicalSnapshot,
  project: Project
): Pick<Contracts, "membershipSources" | "assignmentSources"> {
  const { byId } = carrierContext({ objects, references, physical, project })
  const toId = (pointer: string, role: ResolvedReference["role"]) =>
    projectTarget(pointer, role, { references })
  // Таблиця за посиланням (таблиця-джерело чи таблиця ролей) і фізична
  // колонка за вказівником її логічного імені.
  const tableOf = (
    pointer: string,
    role: "source.table" | "source.roleTable"
  ) => {
    const object = must(byId.get(must(toId(pointer, role))))
    const data = object.data as CustomTable
    const table = must(mainTableOf(physical, must(object.id)))
    const columns = elementColumns(object, table, project.naming.attributeCase)
    const columnAt = (at: string) => {
      const id = must(toId(at, "source.column"))
      return {
        physical: must(columns.get(id)?.[0]),
        column: must(data.columns.find((c) => c.id === id)),
      }
    }
    // Одноколонковий uuid-ключ — учасник джерела членства і ключ таблиці ролей
    // (`docs/architecture/rights.md` «Джерела членства й призначень»); його
    // перевірила стадія 4.
    const key = () =>
      must(columns.get(must(singleUuidKeyColumn(data)?.id))?.[0])
    // Умова рядків з фізичними колонками; тип літерала — за колонкою, її
    // відповідність перевірила стадія 4.
    const conditions = (
      at: string,
      where: readonly SourceCondition[]
    ): SourceConditionContract[] =>
      where.map((condition, j) => {
        const { physical: name, column } = columnAt(`${at}/where/${j}/column`)
        return "isNull" in condition
          ? { column: name, isNull: condition.isNull }
          : {
              column: name,
              equals: condition.equals,
              type: must(sourceLiteralType(column)),
            }
      })
    return {
      table: { schema: table.schema, name: table.name },
      column: (at: string) => columnAt(at).physical,
      key,
      conditions,
    }
  }
  // Таблиця ролей джерела призначень (`docs/architecture/rights.md` «Джерела
  // членства й призначень»): ключ — її uuid-ключ, роль — колонка `key`, умова —
  // над її колонками.
  const roleTableOf = (
    at: string,
    where: readonly SourceCondition[]
  ): NonNullable<AssignmentSourceContract["roleTable"]> => {
    const roles = tableOf(`${at}/references`, "source.roleTable")
    return {
      table: roles.table,
      id: roles.key(),
      key: roles.column(`${at}/key`),
      where: roles.conditions(at, where),
    }
  }
  // Фізична колонка `scopeColumn` таблиці-джерела.
  const tableScopeColumn = (pointer: string) => {
    const object = must(byId.get(must(toId(pointer, "source.table"))))
    const table = must(mainTableOf(physical, must(object.id)))
    const columns = elementColumns(object, table, project.naming.attributeCase)
    const id = must(
      references.find(
        (r) =>
          r.from.file === object.file &&
          r.from.pointer === "/scopeColumn" &&
          r.role === "customTable.scopeColumn"
      )?.to.id
    )
    return must(columns.get(id)?.[0])
  }
  const membershipSources = project.membershipSources
    .map((source, index): MembershipSourceContract => {
      const at = `/membershipSources/${index}`
      const { table, column, key, conditions } = tableOf(
        `${at}/table`,
        "source.table"
      )
      return {
        sourceId: must(source.id),
        name: source.name,
        scopeKindId: must(toId(`${at}/scopeKind`, "source.scopeKind")),
        table,
        scope: column(`${at}/columns/scope`),
        member: key(),
        user: column(`${at}/columns/user`),
        ...(source.columns.active === undefined
          ? {}
          : { active: column(`${at}/columns/active`) }),
        where: conditions(at, source.where),
      }
    })
    .sort((a, b) => compareStrings(a.sourceId, b.sourceId))
  const assignmentSources = project.assignmentSources
    .map((source, index): AssignmentSourceContract => {
      const at = `/assignmentSources/${index}`
      const { table, column, conditions } = tableOf(
        `${at}/table`,
        "source.table"
      )
      const assignedOn = must(sourceLevel(project, index, references))
      const { role } = source.columns
      // Колонка скоупу рядка (`docs/architecture/rights.md` «Джерела членства й
      // призначень»): назва — її колонка, `null` — скоуп з учасника, пропуск —
      // `scopeColumn` таблиці (на рівні скоупу без нього пропуск відхилила
      // стадія 4).
      const scope =
        assignedOn.level !== "scope" || source.columns.scope === null
          ? undefined
          : source.columns.scope === undefined
            ? tableScopeColumn(`${at}/table`)
            : column(`${at}/columns/scope`)
      return {
        sourceId: must(source.id),
        name: source.name,
        assignedOn,
        table,
        member: column(`${at}/columns/member`),
        role: column(
          typeof role === "string"
            ? `${at}/columns/role`
            : `${at}/columns/role/column`
        ),
        ...(typeof role === "string"
          ? {}
          : { roleTable: roleTableOf(`${at}/columns/role`, role.where) }),
        ...(scope === undefined ? {} : { scope }),
        ...(source.columns.container === undefined
          ? {}
          : { container: column(`${at}/columns/container`) }),
        ...(source.columns.active === undefined
          ? {}
          : { active: column(`${at}/columns/active`) }),
        where: conditions(at, source.where),
      }
    })
    .sort((a, b) => compareStrings(a.sourceId, b.sourceId))
  return { membershipSources, assignmentSources }
}

/**
 * Транзитивне замикання включень декларації (набору чи ролі) — id наборів за
 * зростанням. Викликається лише на моделі без помилок: цикли включень уже
 * відхилила стадія 4, тож обхід скінченний; ромб дає набір один раз.
 */
function includeClosure(
  object: ParsedObject,
  byId: ReadonlyMap<string, ParsedObject>,
  references: readonly ResolvedReference[]
): string[] {
  const seen = new Set<string>()
  const walk = (from: ParsedObject) => {
    for (const id of includedSets(from, references)) {
      if (seen.has(must(id))) continue
      seen.add(must(id))
      walk(must(byId.get(must(id))))
    }
  }
  walk(object)
  return [...seen].sort(compareStrings)
}

/**
 * Контракти ролей (`docs/architecture/rights.md` «Набори, ролі, дельта»):
 * рівень з id цілей, загальні властивості й замкнені включення. Викликається
 * лише на моделі без помилок.
 */
export function roleContracts(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[]
): RoleContract[] {
  const byId = new Map(objects.map((o) => [must(o.id), o]))
  return declarationsOf(objects, "role")
    .map((object): RoleContract => {
      const role = object.data as Role
      return {
        roleId: must(object.id),
        name: object.name,
        assignedOn: must(roleLevel(object, references)),
        fullAccess: role.fullAccess,
        ...(role.order === undefined ? {} : { order: role.order }),
        assignable: role.assignable,
        ...(role.maxHolders === undefined
          ? {}
          : { maxHolders: role.maxHolders }),
        rootCreator: role.rootCreator,
        sourceKeys: role.sourceKeys.map((entry, index) => ({
          sourceId: must(
            objectTarget(
              object,
              `/sourceKeys/${index}/source`,
              "role.sourceKey",
              references
            )
          ),
          key: entry.key,
        })),
        sets: includeClosure(object, byId, references),
      }
    })
    .sort((a, b) => compareStrings(a.roleId, b.roleId))
}

/**
 * Проєкція прав (`docs/architecture/rights.md` «Набори, ролі, дельта»): рядки
 * всіх ролей за `roleId`, `objectId`, дією й обсягом. Викликається на моделі
 * без помилок стадій 2–5: цілі грантів резолвлено, а перевірки без рівня вже
 * пройдено. Діагностики рівня й вимог — свої: набір, включений кількома ролями,
 * звітує однакову помилку один раз.
 */
export function rightsProjection(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  rights: readonly RightsContract[],
  roles: readonly RoleContract[],
  project: Pick<Project, "accessDimensions">
): { rows: RightsProjectionRow[]; diagnostics: Diagnostic[] } {
  const inputs = new Map<string, DeclarationInput>()
  for (const object of [
    ...declarationsOf(objects, "set"),
    ...declarationsOf(objects, "role"),
  ]) {
    inputs.set(must(object.id), {
      id: must(object.id),
      grants: grantRecords(object).map((record, index): ResolvedGrant => {
        const selector = record.objects
        const extent = record.extent
        return {
          form: record.form,
          file: object.file,
          index,
          ...(selector === undefined
            ? {}
            : {
                objects: Array.isArray(selector)
                  ? { ids: recordObjects(object, record, references).map(must) }
                  : selector,
              }),
          actions: record.actions.map(
            (name, at) =>
              recordCustomAction(object, record, at, references) ?? name
          ),
          ...(extent === undefined
            ? {}
            : { extent: must(recordExtent(object, record, references)) }),
        }
      }),
      include: includedSets(object, references).map(must),
    })
  }
  const ctx = {
    rights: new Map(rights.map((c) => [c.objectId, c])),
    objectNames: new Map(objects.map((o) => [must(o.id), o.name])),
    dimensionNames: new Map(
      project.accessDimensions.map((d) => [must(d.id), d.name])
    ),
    recordSets: new Set(
      objects
        .filter(
          (o) => KIND_REGISTRY[o.kind].commandKernel?.(o.data) === "recordSet"
        )
        .map((o) => must(o.id))
    ),
  }
  const rows: RightsProjectionRow[] = []
  const diagnostics = new Map<string, Diagnostic>()
  for (const role of roles) {
    const expanded = expandRole(
      {
        ...must(inputs.get(role.roleId)),
        assignedOn: role.assignedOn,
        sets: role.sets.map((id) => must(inputs.get(id))),
      },
      ctx
    )
    rows.push(...expanded.rows)
    for (const d of expanded.diagnostics) {
      diagnostics.set(JSON.stringify([d.code, d.file, d.pointer, d.params]), d)
    }
  }
  rows.sort(
    (a, b) =>
      compareStrings(a.roleId, b.roleId) ||
      compareStrings(a.objectId, b.objectId) ||
      compareStrings(a.action, b.action) ||
      compareExtents(a.extent, b.extent)
  )
  return { rows, diagnostics: [...diagnostics.values()] }
}
