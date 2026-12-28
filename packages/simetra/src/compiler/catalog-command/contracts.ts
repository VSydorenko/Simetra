import {
  KIND_REGISTRY,
  LOCK_ACTIONS,
  authorColumns,
  choiceConditions,
  deletionMarkColumn,
  keyColumn,
  lineNumberColumn,
  predefinedNameColumn,
  standardLogicalName,
  tabularParentColumn,
  versionColumn,
  isObjectTable,
  type Attribute,
  type AttributeCase,
  type Catalog,
  type LockAction,
  type MetadataRef,
  postsMovements,
  type PhysicalSnapshot,
  type PhysicalTable,
  type StandardAction,
  type StandardColumnDef,
  type ObjectTable,
} from "simetra/model"
import {
  derived,
  mainTableOf,
  postingFunctions,
  requiredOnPostHeader,
  requiredOnPostSections,
  writesByCommandContract,
  type AccessContract,
  type EventSubscriptionContract,
  type QualifiedName,
  type RightsContract,
  tableRights,
  type TableRightsContract,
} from "../contracts"
import { compareStrings } from "../diagnostics"
import type { FolderContract } from "../folders"
import { carrierLinks, type CarrierLink } from "../rights/carrier-units"
import { isUsers } from "../rights/facts"
import { generatedTableFunctionName } from "../rights/generated-names"
import type { SqlParser } from "../sql/parse"
import type { PlpgsqlParser } from "../sql/plpgsql"
import { functionIdentity } from "../sql/identity"
import { type SqlUnit } from "../sql/units"
import {
  findStandardColumn,
  findStyleFreeColumn,
  standardColumn,
  styleFreeColumn,
  transitionWrittenOf,
} from "../standard-column"
import { objectKey, type ParsedObject } from "../stages/files"
import { handlerAssigns } from "../stages/links"
import { fieldForeignKey, isDeclaredTable, kindLabelOf } from "../stages/model"
import { isHierarchical, type OwnerGraph } from "../stages/owner-closure"

/** Мітки імен функцій ядра довідника: ім'я — `derived(<таблиця>, <мітка>)`. */
export const CATALOG_COMMAND_LABELS = {
  save: "save",
  markDeletion: "mark_deletion",
  markTargets: "mark_targets",
  delete: "delete",
  createRoot: "create_root",
  publish: "publish",
  unpublish: "unpublish",
  admit: "admit",
  lock: "lock",
} as const

/** Мітки імен функцій ядра набору записів (незалежний регістр відомостей). */
export const RECORD_SET_LABELS = { write: "write" } as const

/**
 * Перевірка рядка членства творця кореня (спека П4 §6.13):
 * `<членство>_simetra_member_check` у схемі таблиці членства. Ім'я обрізає
 * `generatedTableFunctionName`: довгі таблиці зі спільним початком інакше
 * дали б одну функцію.
 */
export function memberCheckFunctionName(table: QualifiedName): QualifiedName {
  return {
    schema: table.schema,
    name: generatedTableFunctionName(table.name, "simetra_member_check"),
  }
}

/**
 * Контракт ядра команд основної таблиці довідника (спека П4 §6.6):
 * з нього генератор ядра будує `<t>_save`, `<t>_mark_deletion` і `<t>_delete`.
 * Колонки названо фізичними іменами, знайденими за `origin`, а не за іменем.
 */
export interface CatalogCommandContract {
  objectId: string
  kindLabel: string
  table: ObjectTable
  /** Колонка з `origin.scopeKindId`; у кореня виду скоупу — сам ключ. */
  scopeColumn?: string
  key: string
  functions: {
    save: QualifiedName
    markDeletion?: QualifiedName
    /**
     * Перелік підлеглих рядків, чию позначку змінить команда
     * (`docs/architecture/write-core.md` «Поширення позначки»): лише поряд з `markDeletion` і лише в довідника, що має
     * підлеглі. Один факт для генератора функції й каталогу рантайму.
     */
    markTargets?: QualifiedName
    delete?: QualifiedName
    /** Ядра публікації — лише умовного об'єкта (Р-D1-11). */
    publish?: QualifiedName
    unpublish?: QualifiedName
    /** Ядро `create` кореня виду скоупу (спека П4 §6.13) — лише на корені. */
    createRoot?: QualifiedName
    /**
     * Допуск до коду застосунку (`admit.ts`): нічого не пише й контексту команди
     * не читає, тож не входить до операцій.
     */
    admit: QualifiedName
    /**
     * Замок наявного рядка до коду застосунку: одна функція на всі операції, що
     * його змінюють. Є завжди: ядра без дії зміни немає.
     */
    lock: QualifiedName
  }
  /** Дія контексту кожної функції чи гілки (спека П4 §6.6); немає — немає й гілки. */
  actions: {
    create?: StandardAction
    update: StandardAction
    markDeletion?: StandardAction
    delete?: StandardAction
    publish?: StandardAction
    unpublish?: StandardAction
    createRoot?: StandardAction
  }
  /** Ключі `p_item` створення й зміни (спека П4 §6.6) — з гранту ролі команд. */
  createKeys: string[]
  updateKeys: string[]
  tabularSections: CatalogCommandSection[]
  /** Посилання шапки. */
  references: CommandReference[]
  /** Зв'язки копій носіїв основної таблиці — ті самі, що в тригера носіїв. */
  carrierLinks: CarrierLink[]
  predefinedColumn?: string
  versionColumn: string
  /** Поширення позначки (`docs/architecture/write-core.md`): лише поряд з ядром позначки. */
  marking?: CatalogMarking
  /**
   * Оболонка проведення документа (`docs/architecture/posting.md` «Ядра
   * проведення»): ядра `post`, `unpost`, `reopen` і функції
   * рухів, які кличуть перші два, та обов'язкові при проведенні реквізити шапки й ТЧ. Ті
   * самі факти, що й `PostingContract`: контракт будується вже після SQL, а
   * ядро — до нього.
   */
  posting?: {
    functions: ReturnType<typeof postingFunctions>
    requiredHeader: ReturnType<typeof requiredOnPostHeader>
    requiredSections: ReturnType<typeof requiredOnPostSections>
  }
  /** Лише довідник з групами: чого група не має, а елемент мусить мати. */
  folders?: Pick<FolderContract, "folder" | "attributes">
  /** `lockAlways` — обробник `beforeWrite` може присвоїти батька (спека П4 §6.6). */
  hierarchy?: { parent: string; lockAlways: boolean }
  /**
   * Ключі створення, які може присвоїти обробник `beforeWrite`; є, лише коли
   * такі є. ТЧ поля не має: джерело підписки — завжди основна таблиця, а
   * дослівний тригер на таблиці виду заборонено.
   */
  handlerColumns?: string[]
}

/** Місце довідника в поширенні позначки. */
export interface CatalogMarking {
  /**
   * Ієрархічні таблиці замикання за схемою й іменем: ядро позначки бере їхні
   * advisory-замки завжди, до замка рядка. Без них обхід униз розійшовся б із
   * паралельним перенесенням рядка.
   */
  locks: QualifiedName[]
  /**
   * Чи може рядок бути ціллю: довідник ієрархічний або має власників. Лише
   * тоді ядро приймає `NULL` у версії.
   */
  target: boolean
  /**
   * Id довідників замикання, корінь перший, далі в порядку проєкту: чиї рядки
   * може змінити позначка. За ним designer відмовляє довіднику з модулем, а
   * власного обходу `owners` не має.
   */
  closure: string[]
}

/**
 * Операції, які приймає `<t>_lock`, у порядку `LOCK_ACTIONS`: гілки функції й
 * факт каталогу рантайму беруть їх звідси, тож не розійдуться. `post` — кожен
 * документ із рухами.
 */
export function lockActionsOf({
  actions,
  posting,
}: Pick<CatalogCommandContract, "actions" | "posting">): LockAction[] {
  return LOCK_ACTIONS.filter((action) =>
    action === "post" ? posting !== undefined : actions[action] !== undefined
  )
}

/** ТЧ довідника в контракті ядра; ключ ТЧ у `p_item.tabular` — `table.name`. */
export interface CatalogCommandSection {
  table: ObjectTable
  key: string
  parent: string
  lineNumber: string
  /**
   * Власна колонка скоупу ТЧ — лише коли вона не `parent`: у ТЧ кореня
   * скоупу скоуп несе сам `parent_id`, і друга колонка INSERT повторила б її.
   */
  scopeColumn?: string
  /** `command.insert` ТЧ без ключа, власника, номера рядка й скоупу. */
  rowKeys: string[]
  /** `command.update` ТЧ без номера рядка: його ядро ставить саме. */
  updateColumns: string[]
  references: CommandReference[]
}

/**
 * Посилання, ціль якого ядро перевіряє видимістю під командою. `single` —
 * одна ціль; `pair` — поліморфна пара з мітками видів цілей.
 */
export type CommandReference =
  | {
      form: "single"
      column: string
      target: PhysicalTable
      targetKey: string
      array: boolean
      /**
       * Чи тримає скоуп посилання складений FK (`holdsScope`); інакше тенант
       * цілі звіряє ядро команди.
       */
      scopeHeld: boolean
      /** Свідомо між тенантами: ядро не звіряє скоуп цілі. */
      crossScope?: true
      /**
       * Ціль — довідник «Користувачі» (роль реєстру `users`): значення, що
       * дорівнює `current_user_id()`, видиме без права на них (спека П4 §6.6).
       */
      users?: true
      /** Ціль — прийнята таблиця: запитові з `act` ядро її не читає (`actBranches`). */
      adopted?: true
      /** Умови `choice` реквізиту; немає — ціль судить лише видимість. */
      choice?: CommandChoice[]
    }
  | {
      form: "pair"
      typeColumn: string
      idColumn: string
      array: boolean
      crossScope?: true
      targets: {
        label: string
        table: ObjectTable
        key: string
        scopeColumn?: string
        adopted?: true
      }[]
    }

/** Умова `choice` у колонках: `column` цілі дорівнює власній `from`. */
export interface CommandChoice {
  column: string
  from: string
  /** `from` реквізиту ТЧ — колонка шапки, а не рядка. */
  header?: true
}

/**
 * Контракти ядра (спека П4 §6.6): лише основні таблиці об'єктів з
 * ядром форми `object`, що мають запис ролі команд (`AccessContract.command`) і хоч
 * одну дію з записом. Ключі `p_item` — з того самого `AccessContract.command`,
 * з якого рендеряться гранти: розсинхрон ключа й гранту неможливий побудовою.
 * Викликається на моделі без помилок.
 */
export function catalogCommandContracts(input: {
  access: readonly AccessContract[]
  rights: readonly RightsContract[]
  physical: PhysicalSnapshot
  objects: readonly ParsedObject[]
  folders: readonly FolderContract[]
  attributeCase: AttributeCase
  /** Замикання `owners` проєкту — одне для всіх контрактів. */
  owners: OwnerGraph
  scopeRootIds: ReadonlySet<string>
  subscriptions: readonly EventSubscriptionContract[]
  /** Одиниці SQL, серед яких обробники підписок (ідентичність без аргументів). */
  units: readonly Pick<SqlUnit, "identity" | "sql">[]
  parse: SqlParser
  plpgsql: PlpgsqlParser
}): CatalogCommandContract[] {
  const { physical, attributeCase: style } = input
  const objectsById = new Map(input.objects.map((o) => [o.id ?? "", o]))
  const rightsById = new Map(
    tableRights(input.rights).map((r) => [r.objectId, r])
  )
  const accessByTable = new Map(input.access.map((a) => [tableKey(a.table), a]))
  const links = carrierLinks(physical)
  const reference = referenceResolver(input.objects, physical)

  return input.access
    .flatMap((access): CatalogCommandContract[] => {
      const command = access.command
      const object = objectsById.get(access.objectId)
      const rights = rightsById.get(access.objectId)
      if (
        command === undefined ||
        object === undefined ||
        rights === undefined ||
        KIND_REGISTRY[object.kind].commandKernel?.(object.data) !== "object" ||
        !writesByCommandContract(rights)
      ) {
        return []
      }
      const table = mainTableOf(physical, access.objectId)
      if (table === undefined || tableKey(table) !== tableKey(access.table)) {
        return []
      }
      const found = actionsOf(rights, {
        provisioned:
          KIND_REGISTRY[object.kind].provisioned?.(object.data) === true,
        root: input.scopeRootIds.has(access.objectId),
        // Видалення — там, де роль команд має грант `DELETE` основної таблиці
        // (`AccessContract.command`): ядро й грант з одного факту.
        deletable: command.delete,
      })
      if (found === undefined) return []

      const key = styleFreeColumn(table, keyColumn(false)).name
      // Позначку пише лише `mark_deletion` (спека П4 §6.6), а переходи — лише
      // дія-перехід: обидва вилучаються з ключів однаково, хоч у системних
      // довідниках прав позначка й не перехід.
      const excluded = new Set([
        ...transitionWrittenOf(object, table, style),
        standardColumn(table, deletionMarkColumn(), style).name,
      ])
      const standard = KIND_REGISTRY[object.kind].standardColumns(
        object.data,
        undefined
      )
      const parent = selfParentOf(table, standard, style)
      const scopeColumn = table.columns.find(
        (c) => c.origin.scopeKindId !== undefined
      )?.name
      const predefinedColumn = findStandardColumn(
        table,
        predefinedNameColumn(),
        style
      )?.name
      const sections = (object.data as Catalog).tabularSections
      const createKeys = command.insert.filter((c) => !excluded.has(c))
      const assigned = handlerAssignment(table, input)
      const handlerColumns = createKeys.filter(assigned)
      // Ядро створення кореня не залежить від грантів: право судить
      // `has_right` під час виклику, а `create` кореня може дати й дельта
      // глобальної кастомної ролі (`docs/architecture/rights-administration.md`
      // «Системні об'єкти прав»). Ключ — серед колонок вставки, тож порожній
      // список — лише запобіжник.
      const { createRoot, ...rest } = found
      const folders = input.folders.find((f) => f.objectId === access.objectId)
      const actions: CatalogCommandContract["actions"] =
        createRoot === undefined || createKeys.length === 0
          ? rest
          : { ...rest, createRoot }
      const marking =
        actions.markDeletion === undefined
          ? undefined
          : markingOf(object, input.owners, physical)

      return [
        {
          objectId: access.objectId,
          kindLabel: rights.kindLabel,
          table,
          ...(scopeColumn === undefined ? {} : { scopeColumn }),
          key,
          functions: {
            save: derived(table, CATALOG_COMMAND_LABELS.save),
            ...(actions.markDeletion === undefined
              ? {}
              : {
                  markDeletion: derived(
                    table,
                    CATALOG_COMMAND_LABELS.markDeletion
                  ),
                }),
            ...(marking?.spreads === true
              ? {
                  markTargets: derived(
                    table,
                    CATALOG_COMMAND_LABELS.markTargets
                  ),
                }
              : {}),
            ...(actions.delete === undefined
              ? {}
              : { delete: derived(table, CATALOG_COMMAND_LABELS.delete) }),
            ...(actions.publish === undefined
              ? {}
              : { publish: derived(table, CATALOG_COMMAND_LABELS.publish) }),
            ...(actions.unpublish === undefined
              ? {}
              : {
                  unpublish: derived(table, CATALOG_COMMAND_LABELS.unpublish),
                }),
            ...(actions.createRoot === undefined
              ? {}
              : {
                  createRoot: derived(table, CATALOG_COMMAND_LABELS.createRoot),
                }),
            admit: derived(table, CATALOG_COMMAND_LABELS.admit),
            lock: derived(table, CATALOG_COMMAND_LABELS.lock),
          },
          actions,
          createKeys,
          updateKeys: command.update.filter((c) => !excluded.has(c)),
          tabularSections: physical.tables
            .filter(
              (t): t is ObjectTable =>
                isObjectTable(t) &&
                t.origin.objectId === access.objectId &&
                t.origin.tabularSectionId !== undefined &&
                t.origin.part === undefined
            )
            .map((section) =>
              sectionContract(
                section,
                must(accessByTable.get(tableKey(section))?.command),
                {
                  style,
                  // Стандартної ТЧ (дельта «Ролей») серед ТЧ файлу немає, а
                  // посилань-реквізитів вона не має.
                  attributes:
                    sections.find(
                      (s) => s.id === section.origin.tabularSectionId
                    )?.attributes ?? [],
                  header: {
                    table,
                    attributes: (object.data as Catalog).attributes,
                  },
                  reference,
                }
              )
            ),
          references: [
            ...standardReferences(
              physical,
              table,
              standard,
              style,
              scopeColumn
            ),
            ...ownerReferences(object, table, standard, style, reference),
            ...reference.attributes((object.data as Catalog).attributes, table),
          ],
          carrierLinks: links.filter(
            (l) => tableKey(l.table) === tableKey(table)
          ),
          ...(predefinedColumn === undefined ? {} : { predefinedColumn }),
          versionColumn: standardColumn(table, versionColumn(), style).name,
          ...(marking === undefined
            ? {}
            : {
                marking: {
                  locks: marking.locks,
                  target: marking.target,
                  closure: marking.closure,
                },
              }),
          ...(postsMovements(object.kind, object.data)
            ? {
                posting: {
                  functions: postingFunctions(table),
                  requiredHeader: requiredOnPostHeader(object, physical),
                  requiredSections: requiredOnPostSections(object, physical),
                },
              }
            : {}),
          ...(folders === undefined
            ? {}
            : {
                folders: {
                  folder: folders.folder,
                  attributes: folders.attributes,
                },
              }),
          ...(parent === undefined
            ? {}
            : {
                hierarchy: {
                  parent,
                  lockAlways: assigned(parent),
                },
              }),
          ...(handlerColumns.length === 0 ? {} : { handlerColumns }),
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
 * Місце об'єкта в поширенні позначки. Вид без власників (документ) граф не
 * знає: підлеглих він не має й підлеглим не буває.
 */
function markingOf(
  object: ParsedObject,
  owners: OwnerGraph,
  physical: PhysicalSnapshot
): (CatalogMarking & { spreads: boolean }) | undefined {
  if (KIND_REGISTRY[object.kind].ownerKinds === undefined) return undefined
  const id = object.id ?? ""
  const closure = owners.closureOf(id)
  return {
    spreads: owners.hasSubordinates(id),
    target: isHierarchical(object) || owners.hasOwners(object),
    closure: closure.map((member) => member.id ?? ""),
    locks: closure
      .filter(isHierarchical)
      .map((member) => must(mainTableOf(physical, member.id ?? "")))
      .map(({ schema, name }) => ({ schema, name }))
      .sort(
        (a, b) =>
          compareStrings(a.schema, b.schema) || compareStrings(a.name, b.name)
      ),
  }
}

/**
 * Дії функцій ядра з реєстру дій об'єкта (спека П4 §6.6): стандартна дія, коли
 * вона є, інакше `administerRights` (системні довідники прав,
 * `docs/architecture/rights-administration.md` «Що дає `administerRights`»).
 * Без дії зміни ядра немає зовсім; корінь скоупу й рядок, який тримає провізія
 * («Користувачі»), не створюються через `save` (спека П4 §6.6), а останній
 * має лише `save`.
 * Корінь створює окреме ядро `<корінь>_create_root` (спека П4 §6.13): одна
 * функція — одна дія, а гілки створення `save` кореня не має.
 */
function actionsOf(
  rights: TableRightsContract,
  facts: { provisioned: boolean; root: boolean; deletable: boolean }
): CatalogCommandContract["actions"] | undefined {
  const present = new Set<string>(rights.actions.map((a) => a.action))
  const admin = present.has("administerRights") ? "administerRights" : undefined
  const pick = (action: StandardAction) =>
    present.has(action) ? action : admin
  const update = pick("update")
  if (update === undefined) return undefined
  const create = facts.provisioned || facts.root ? undefined : pick("create")
  const markDeletion = facts.provisioned ? undefined : pick("markDeletion")
  const remove = facts.deletable ? pick("delete") : undefined
  // Дії публікації є лише в умовного об'єкта (Р-D1-8), без запасної
  // `administerRights`: системні довідники прав умовними не бувають.
  const publish = present.has("publish") ? "publish" : undefined
  const unpublish = present.has("unpublish") ? "unpublish" : undefined
  // «Користувачі» бувають коренем виду скоупу, але рядок створює
  // провізія, а не команда.
  const createRoot =
    facts.root && !facts.provisioned ? pick("create") : undefined
  return {
    ...(create === undefined ? {} : { create }),
    update,
    ...(markDeletion === undefined ? {} : { markDeletion }),
    ...(remove === undefined ? {} : { delete: remove }),
    ...(publish === undefined ? {} : { publish }),
    ...(unpublish === undefined ? {} : { unpublish }),
    ...(createRoot === undefined ? {} : { createRoot }),
  }
}

function sectionContract(
  table: ObjectTable,
  command: NonNullable<AccessContract["command"]>,
  facts: {
    style: AttributeCase
    attributes: readonly Attribute[]
    header: ChoiceHeader
    reference: ReferenceResolver
  }
): CatalogCommandSection {
  const key = styleFreeColumn(table, keyColumn(false)).name
  const parent = styleFreeColumn(table, tabularParentColumn()).name
  const lineNumber = standardColumn(table, lineNumberColumn(), facts.style).name
  const scope = table.columns.find(
    (c) => c.origin.scopeKindId !== undefined
  )?.name
  const scopeColumn = scope === parent ? undefined : scope
  const fixed = new Set([key, parent, lineNumber, scopeColumn])
  return {
    table,
    key,
    parent,
    lineNumber,
    ...(scopeColumn === undefined ? {} : { scopeColumn }),
    rowKeys: command.insert.filter((c) => !fixed.has(c)),
    updateColumns: command.update.filter((c) => c !== lineNumber),
    references: facts.reference.attributes(
      facts.attributes,
      table,
      facts.header
    ),
  }
}

/**
 * Стандартні колонки-посилання шапки з однією ціллю (`ref` визначення
 * реєстру: батько ієрархії, авторство, суб'єкт і кастомна роль призначень
 * тощо) — кожне нове чи змінене значення `Ref` ядро перевіряє видимістю.
 * Ціль і її ключ — з FK колонки: стадія 3 будує його для кожної такої
 * колонки й резолвить ціль за рівнем таблиці, тож друга резолюція тут лише
 * розійшлася б із нею. Власник (`owners`) — окремо (пара без FK); колонка
 * скоупу — не посилання команди: її значення тримає межа тенанта.
 */
function standardReferences(
  physical: PhysicalSnapshot,
  table: PhysicalTable,
  defs: readonly StandardColumnDef[],
  style: AttributeCase,
  scopeColumn: string | undefined
): CommandReference[] {
  // Авторство ставить платформа (`current_user_id()`), не вхід команди: оракула
  // видимості тут немає, а перевірка під RLS «Користувачів» відмовила б
  // користувачу без права їх читати — тому, кого описує спека П4 §6.7.
  const author = new Set(authorColumns().map((a) => a.logicalName))
  const names = new Set(
    defs
      .filter(
        (d) =>
          d.ref !== undefined &&
          d.ref !== "owners" &&
          !author.has(d.logicalName)
      )
      .map((d) => findStandardColumn(table, d, style)?.name)
  )
  return table.columns
    .filter((c) => names.has(c.name) && c.name !== scopeColumn)
    .flatMap((column): CommandReference[] => {
      const fk = fieldForeignKey(table, column.name)
      if (fk === undefined) {
        throw new Error(
          `internal: standard reference ${tableKey(table)}.${column.name} has no foreign key`
        )
      }
      return [
        {
          form: "single",
          column: column.name,
          target: must(
            physical.tables.find(
              (t) =>
                t.schema === fk.references.schema &&
                t.name === fk.references.table
            )
          ),
          targetKey: must(
            fk.references.columns[fk.columns.indexOf(column.name)]
          ),
          array: false,
          scopeHeld: holdsScope(table, column.name),
        },
      ]
    })
}

/**
 * Власник підпорядкованого довідника (`ref: "owners"`): одна ціль — `single`,
 * кілька — пара. Без цього `owner_id` невидимого рядка свого тенанта
 * розрізняв би «є» й «нема» відмовою FK — оракул поза §6.10.
 */
function ownerReferences(
  object: ParsedObject,
  table: PhysicalTable,
  standard: readonly StandardColumnDef[],
  style: AttributeCase,
  reference: ReferenceResolver
): CommandReference[] {
  const columns = ownerColumnsOf(table, standard, style)
  if (columns.length === 0) return []
  const owners = (object.data as Catalog).owners
  if (columns.length === 1) {
    const target = reference.single(must(owners[0]))
    return target === undefined
      ? []
      : [
          {
            form: "single",
            column: columns[0]!,
            ...target,
            array: false,
            scopeHeld: holdsScope(table, columns[0]!),
          },
        ]
  }
  return [
    {
      form: "pair",
      typeColumn: columns[0]!,
      idColumn: columns[1]!,
      array: false,
      targets: reference.pair(owners),
    },
  ]
}

type Target = { target: PhysicalTable; targetKey: string }

const adoptedOf = (object: ParsedObject): { adopted?: true } =>
  isDeclaredTable(object) ? { adopted: true } : {}

interface ReferenceResolver {
  single(
    ref: MetadataRef
  ): (Target & { users?: true; adopted?: true }) | undefined
  pair(
    refs: readonly MetadataRef[]
  ): Extract<CommandReference, { form: "pair" }>["targets"]
  /**
   * Посилання реквізитів `Ref` таблиці; колонку знаходить `origin.elementId`.
   * `header` — шапка об'єкта, коли `table` — його ТЧ.
   */
  attributes(
    attributes: readonly ReferenceSource[],
    table: PhysicalTable,
    header?: ChoiceHeader
  ): CommandReference[]
}

/** Шапка, з якої `choice` реквізиту ТЧ бере своє значення. */
interface ChoiceHeader {
  table: PhysicalTable
  attributes: readonly NamedElement[]
}

type NamedElement = Pick<Attribute, "id"> & { name?: string }

/**
 * Колонка реквізиту шапки за логічним іменем: оголошеного — за елементом,
 * стандартного — за походженням. Імена й типи `choice` звірив `checkChoice`.
 */
function headerColumn(
  { table, attributes }: ChoiceHeader,
  name: string
): string {
  const own = attributes.find((a) => a.name === name)
  return must(
    table.columns.find((c) =>
      own === undefined
        ? c.origin.standard === name
        : c.origin.elementId === own.id
    )
  ).name
}

/** Що резолвер читає з реквізиту: елемент реєстру з `id` має те саме. */
export type ReferenceSource = Pick<
  Attribute,
  "id" | "array" | "crossScope" | "ref" | "allowedTypes"
> & { type: string; name?: string; choice?: Attribute["choice"] }

/**
 * Цілі посилань — з метаданих, не з FK: масив `Ref` FK не має, а мітки пари
 * в знімку — лише текст CHECK. Ціль без таблиці (перерахування — мітка, а не
 * рядок) посиланням ядра не є.
 */
export function referenceResolver(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot
): ReferenceResolver {
  const byKey = new Map(objects.map((o) => [objectKey(o.kind, o.name), o]))
  const resolve = (ref: MetadataRef) => {
    const object = byKey.get(objectKey(ref.kind, ref.name))
    const table =
      object === undefined ? undefined : mainTableOf(physical, object.id ?? "")
    return object === undefined || table === undefined
      ? undefined
      : { object, table, key: targetKeyOf(table) }
  }
  const single = (ref: MetadataRef) => {
    const found = resolve(ref)
    return found === undefined
      ? undefined
      : {
          target: found.table,
          targetKey: found.key,
          ...(isUsers(found.object) ? { users: true as const } : {}),
          ...adoptedOf(found.object),
        }
  }
  const pair = (refs: readonly MetadataRef[]) =>
    refs.flatMap((ref) => {
      const found = resolve(ref)
      if (found === undefined) return []
      const scopeColumn = found.table.columns.find(
        (c) => c.origin.scopeKindId !== undefined
      )?.name
      return [
        {
          label: must(kindLabelOf(found.object)),
          table: found.table,
          key: found.key,
          ...(scopeColumn === undefined ? {} : { scopeColumn }),
          ...adoptedOf(found.object),
        },
      ]
    })
  const choiceOf = (
    { ref, choice }: ReferenceSource,
    own: ChoiceHeader,
    header: ChoiceHeader | undefined
  ): { choice?: CommandChoice[] } => {
    if (ref === undefined || choice === undefined) return {}
    const target = must(resolve(ref))
    const targetHeader = {
      table: target.table,
      attributes: (target.object.data as Catalog).attributes,
    }
    const row =
      header === undefined
        ? undefined
        : new Set(own.attributes.flatMap((a) => a.name ?? []))
    return {
      choice: choiceConditions(choice, row).map((pair) => ({
        column: headerColumn(targetHeader, pair.attribute),
        from: headerColumn(
          pair.header === true ? must(header) : own,
          pair.from
        ),
        ...(pair.header === true ? { header: true as const } : {}),
      })),
    }
  }
  return {
    single,
    pair,
    attributes: (attributes, table, header) =>
      attributes.flatMap((attribute): CommandReference[] => {
        if (attribute.type !== "Ref") return []
        // Пара — дві колонки одного елемента в порядку `_type`, `_id`.
        const columns = table.columns
          .filter((c) => c.origin.elementId === attribute.id)
          .map((c) => c.name)
        const array = attribute.array === true
        const cross =
          attribute.crossScope === true ? { crossScope: true as const } : {}
        if (attribute.ref !== undefined) {
          const target = single(attribute.ref)
          const column = must(columns[0])
          return target === undefined
            ? []
            : [
                {
                  form: "single",
                  column,
                  ...target,
                  array,
                  scopeHeld: holdsScope(table, column),
                  ...cross,
                  ...choiceOf(attribute, { table, attributes }, header),
                },
              ]
        }
        const targets = pair(attribute.allowedTypes ?? [])
        return targets.length === 0
          ? []
          : [
              {
                form: "pair",
                typeColumn: must(columns[0]),
                idColumn: must(columns[1]),
                array,
                ...cross,
                targets,
              },
            ]
      }),
  }
}

/**
 * Чи тримає FK колонки скоуп посилання: складений — так, бо решта його колонок
 * — скоуп-колонки таблиці (`fieldForeignKey`). Плоский FK на прийняту таблицю
 * без `UNIQUE (скоуп, ключ)` і масив, що FK не має, — ні.
 */
function holdsScope(table: PhysicalTable, column: string): boolean {
  return (fieldForeignKey(table, column)?.columns.length ?? 0) > 1
}

/** Ключ цілі посилання: колонка `ref` виду чи єдиний первинний ключ таблиці. */
function targetKeyOf(table: PhysicalTable): string {
  const ref = findStyleFreeColumn(table, keyColumn(false))?.name
  if (ref !== undefined) return ref
  const [only, ...rest] = table.primaryKey?.columns ?? []
  if (only === undefined || rest.length > 0) {
    throw new Error(
      `internal: reference target ${tableKey(table)} has no single key`
    )
  }
  return only
}

/**
 * Чи присвоює колонку хоч один обробник `beforeWrite` таблиці (спека П4 §6.6).
 * Обробника без одиниці модель без помилок не має; якщо так сталося —
 * «присвоює» (fail-closed), як і нерозбірне тіло.
 */
function handlerAssignment(
  table: PhysicalTable,
  input: {
    subscriptions: readonly EventSubscriptionContract[]
    units: readonly Pick<SqlUnit, "identity" | "sql">[]
    parse: SqlParser
    plpgsql: PlpgsqlParser
  }
): (column: string) => boolean {
  const handlers = input.subscriptions.flatMap((subscription) => {
    if (subscription.event !== "beforeWrite") return []
    if (
      !subscription.sources.some(
        (s) => s.schema === table.schema && s.table === table.name
      )
    ) {
      return []
    }
    const identity = functionIdentity(
      subscription.handler.schema,
      subscription.handler.name,
      []
    )
    return [input.units.find((u) => u.identity === identity)]
  })
  return (column) => {
    const columns = new Set([column.toLowerCase()])
    return handlers.some(
      (unit) =>
        unit === undefined ||
        handlerAssigns(unit.sql, columns, input.parse, input.plpgsql)
    )
  }
}

/** Колонка батька ієрархії: стандартна колонка реєстру виду з ціллю `self`. */
function selfParentOf(
  table: PhysicalTable,
  defs: readonly StandardColumnDef[],
  style: AttributeCase
): string | undefined {
  return defs
    .filter((d) => d.ref === "self")
    .map((d) => findStandardColumn(table, d, style)?.name)
    .find((name) => name !== undefined)
}

/**
 * Фізичні колонки власника (`ref: "owners"`) у порядку таблиці. Помічник
 * `findStandardColumn` повертає одну колонку, а поліморфний власник — одне
 * визначення на пару `_type`, `_id` з тим самим `origin.standard`, тож тут
 * фільтр за стилізованим ім'ям визначення реєстру.
 */
function ownerColumnsOf(
  table: PhysicalTable,
  defs: readonly StandardColumnDef[],
  style: AttributeCase
): string[] {
  const logical = new Set(
    defs
      .filter((d) => d.ref === "owners")
      .map((d) => standardLogicalName(d, style))
  )
  return table.columns
    .filter((c) => logical.has(c.origin.standard ?? ""))
    .map((c) => c.name)
}

const tableKey = (t: { schema: string; name: string }) =>
  `${t.schema}.${t.name}`

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("internal: missing command input")
  return value
}
