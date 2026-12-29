import {
  CAST_TYPES,
  KIND_REGISTRY,
  NUMERIC_TYPES,
  PLATFORM_VERSION,
  choiceConditions,
  effectiveMaxBytes,
  effectiveSaveMode,
  isObjectTable,
  operationFactsOf,
  pgTypeOf,
  quoteIdent,
  type EnumValue,
  type LocalizedString,
  type MetadataRef,
  type ObjectEvent,
  type PhysicalTable,
  type SaveMode,
  type CatalogRightsCarrier,
  type CatalogRightsSet,
  type CatalogRole,
  type CatalogRightsSubject,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type Storage,
  type RuntimeConstraint,
  type RuntimeObject,
  type RuntimeRegister,
  type RuntimeRootCreate,
  type RuntimeSection,
  type ObjectTable,
  type ValueType,
  filterOperatorAllowed,
  sortLanguageOf,
  recorderMomentColumn,
  standardElementId,
  standardLogicalName,
} from "simetra/model"
import {
  isSignalObject,
  publicReadRoleOf,
  readBoundaries,
  registerChannelAccess,
} from "./access-units"
import { canonicalize } from "./canonical"
import { compareStrings } from "./diagnostics"
import type {
  CatalogCommandContract,
  CommandReference,
} from "./catalog-command/contracts"
import type { CompiledModel, SourceObject } from "./compile"
import { lockActionsOf, referenceResolver } from "./catalog-command/contracts"
import {
  tableRights,
  type PeriodPart,
  type VirtualTableColumn,
  type VirtualTableContract,
} from "./contracts"
import { measureLogicalName } from "./measure-names"
import type {
  CarrierContract,
  CompiledRoleLevel,
  NumberingContract,
  QualifiedName,
} from "./contracts"
import {
  entityFields,
  loadsLazily,
  objectEntity,
  type EntityContext,
  type EntityField,
  type ValueSource,
} from "./entity-fields"
import { present } from "./present"
import { objectTarget } from "./reference-targets"
import type { PresentationBlock } from "./presentation"
import { hasPinReader } from "./platform/units"
import { invitationIssueFunctionName } from "./rights/invitation-names"
import {
  PRINCIPAL_KEY_PUT_FUNCTION,
  PRINCIPAL_KEY_REVOKE_FUNCTION,
  hasPrincipalKeys,
  principalProvisionFunctionName,
} from "./rights/principal-names"
import { hasRightsFunctions, hasVisibleUsers } from "./rights/functions"
import { carrierColumn } from "./rights/predicates"
import { reportSection } from "./reports/catalog"
import { opensEveryRow, opensPublishedRows } from "./rights/public-read"
import { triggeredRelationTable } from "./rights/relation-table"
import { sha256HexSync } from "./sha256"
import { resolveSearch } from "./search-fields"
import { findStandardColumn, numberingDateColumnOf } from "./standard-column"
import { objectKey } from "./stages/files"
import { standardRefTargets } from "./stages/standard-targets"

/** Рівень ролі контракту як його бачить каталог (спека «Споживач поза монорепо» §5.4). */
function catalogLevel(level: CompiledRoleLevel): CatalogRole["level"] {
  switch (level.level) {
    case "global":
    case "everyUser":
      return level.level
    case "scope":
      return { scopeKind: level.scopeKindId }
    case "container":
      return { container: level.containerId }
  }
}

/**
 * Розділи `roles` і `rightsSets` спільної частини каталогу: назви архетипів
 * для екрана призначення. Порядок — за `order`, далі за `name`; у проєкті без
 * ролей чи наборів поля немає. `title` береться з метаданих, а не з
 * контракту: контракт у знімок не змінюється.
 */
function rightsDeclarationsOf(
  model: CompiledModel
): Pick<RuntimeCatalog, "roles" | "rightsSets"> {
  const titleOf = (kind: "Role" | "RightsSet") =>
    new Map(
      model.objects
        .filter((o) => o.kind === kind)
        .map((o) => [o.id, (o.data as { title?: LocalizedString }).title])
    )
  const roleTitles = titleOf("Role")
  const roles: CatalogRole[] = model.contracts.roles
    .map((r) => {
      const title = roleTitles.get(r.roleId)
      return {
        id: r.roleId,
        name: r.name,
        ...(title === undefined ? {} : { title }),
        level: catalogLevel(r.assignedOn),
        ...(r.order === undefined ? {} : { order: r.order }),
        assignable: r.assignable,
        fullAccess: r.fullAccess,
      }
    })
    .sort(
      (a, b) =>
        (a.order ?? Number.MAX_SAFE_INTEGER) -
          (b.order ?? Number.MAX_SAFE_INTEGER) || compareStrings(a.name, b.name)
    )
  const setTitles = titleOf("RightsSet")
  const rightsSets: CatalogRightsSet[] = model.objects
    .filter((o) => o.kind === "RightsSet")
    .map((o) => {
      const title = setTitles.get(o.id)
      return {
        id: o.id,
        name: o.name,
        ...(title === undefined ? {} : { title }),
      }
    })
    .sort((a, b) => compareStrings(a.name, b.name))
  return {
    ...(roles.length === 0 ? {} : { roles }),
    ...(rightsSets.length === 0 ? {} : { rightsSets }),
  }
}

/**
 * Записи всіх регістрів із джерелом читання, і тих, що клієнтського запису не
 * мають (жоден реєстратор не є записом каталогу): перевірки звіту судять поля
 * регістра-джерела тим самим описом, що й читання.
 */
export function registerDescriptions(
  model: CompiledModel
): readonly RuntimeRegister[] {
  return registersOf(model, factsOf(model), () => true).registers ?? []
}

/** Описи значень, які рахує код застосунку: ті самі, що в розділі звітів. */
export function computedAttributes(
  model: CompiledModel
): (id: string, type: ValueType) => RuntimeAttribute {
  const facts = factsOf(model)
  return (id, type) => computedAttribute(id, type, facts)
}

/** Чи є об'єкт записом каталогу рантайму: запис дає контракт ядра команд. */
export function inCatalogOf(
  model: CompiledModel
): (ref: MetadataRef) => boolean {
  const byRef = new Map(model.objects.map((o) => [refKey(o), o]))
  const listed = new Set(model.catalogCommands.map((c) => c.objectId))
  return (ref) => listed.has(byRef.get(refKey(ref))?.id ?? "")
}

function factsOf(model: CompiledModel): Facts {
  const byRef = new Map(model.objects.map((o) => [refKey(o), o]))
  const byId = new Map(model.objects.map((o) => [o.id, o]))
  return {
    model,
    checkColumns: new Map(
      model.checkColumns.map((c) => [checkKey(c.table, c.check), c.columns])
    ),
    enumValues: (ref) => {
      const target = byRef.get(refKey(ref))
      // Значення-елементи (мітка бази ≠ логічне ім'я) — факт реєстру.
      if (target === undefined || !KIND_REGISTRY[target.kind].valueElements) {
        return undefined
      }
      const { values } = target.data as {
        values: {
          name: string
          physicalName?: string
          title?: LocalizedString
          tone?: EnumValue["tone"]
        }[]
      }
      return values.map((v) => ({
        name: v.name,
        label: must(v.physicalName, `${target.name}.${v.name}`),
        ...(v.title === undefined ? {} : { title: v.title }),
        ...(v.tone === undefined ? {} : { tone: v.tone }),
      }))
    },
    objectId: (ref) => must(byRef.get(refKey(ref)), refKey(ref)).id,
    objectRef: (table) => {
      const object = must(byId.get(table.origin.objectId), table.name)
      return { kind: object.kind, name: object.name }
    },
    mainTable: (schema, name) => {
      const table = model.physical.tables.find(
        (t) => t.schema === schema && t.name === name
      )
      // Рядок ТЧ, похідна таблиця й таблиця платформи — не ціль `Ref`.
      return table === undefined ||
        !isObjectTable(table) ||
        table.origin.tabularSectionId !== undefined ||
        table.origin.part !== undefined
        ? undefined
        : table
    },
  }
}

/**
 * Каталог рантайму (`docs/architecture/metadata-pipeline.md` «Каталог
 * рантайму») — проєкція скомпільованої моделі: лише об'єкти з контрактом ядра
 * команд (`CompiledModel.catalogCommands`), у порядку `model.objects`. Поля —
 * тим самим обходом `entityFields`, що й тип сутності кодогену, тож рядок
 * рантайму й тип `defineObjectModule<Entity>` не розходяться; прапорці
 * `insert`/`update` — з ключів `p_item` контракту, тобто з гранту ролі команд.
 */
export function buildRuntimeCatalog(model: CompiledModel): RuntimeCatalog {
  const contracts = new Map(model.catalogCommands.map((c) => [c.objectId, c]))
  const facts = factsOf(model)
  const inCatalog = inCatalogOf(model)
  const registers = registersOf(model, facts, inCatalog)
  const objects = model.objects.flatMap((object): RuntimeObject[] => {
    const contract = contracts.get(object.id)
    if (contract === undefined) return []
    return [runtimeObject(object, contract, facts)]
  })
  return {
    format: 1,
    platformVersion: PLATFORM_VERSION,
    snapshotHash: model.hash,
    sortLanguage: sortLanguageOf(model.project),
    timezone: model.project.timezone,
    ...(hasRightsFunctions(model.contracts)
      ? { rightsSnapshot: true as const, ...adoptedFactsOf(model) }
      : {}),
    ...(model.project.selfSignUp ? { selfSignUp: true as const } : {}),
    ...(model.scopeKinds.some((k) => k.invitations !== undefined)
      ? { invitations: true as const }
      : {}),
    // Та сама умова, що генерує читач закріплення (Р-F1-2): вхід агентів
    // вимагає закріплення рівно там, де база його читає.
    scopeKinds: hasPinReader(model.project),
    ...rightsDeclarationsOf(model),
    ...agentGuardsOf(model, facts),
    ...registers,
    ...reportSection(model, registers.registers ?? [], {
      shapeOf: readShapeOf,
      publicReadOf: (objectId, table) =>
        publicReadOf(model, objectId, table).publicRead,
      inCatalog,
      objects,
      valueOf: (id, type) => computedAttribute(id, type, facts),
    }),
    objects,
  }
}

/**
 * Таблиці із запобіжником агента: ті самі джерела контрактів підписок, з яких
 * генератор кладе тригери (`subscription-units.ts`), — з регістром, якого
 * розділ `registers` не має.
 */
function agentGuardsOf(
  model: CompiledModel,
  facts: Facts
): Pick<RuntimeCatalog, "agentGuards"> {
  const guards = new Map(
    model.contracts.eventSubscriptions.flatMap(({ sources }) =>
      sources.flatMap(({ schema, table: name, agentGuard }) => {
        if (agentGuard !== true) return []
        const table = must(facts.mainTable(schema, name), name)
        return [
          [
            JSON.stringify([schema, name]),
            { table: { schema, name }, object: facts.objectRef(table) },
          ] as const,
        ]
      })
    )
  )
  if (guards.size === 0) return {}
  return {
    agentGuards: [...guards.values()].sort(
      (a, b) =>
        compareStrings(a.table.schema, b.table.schema) ||
        compareStrings(a.table.name, b.table.name)
    ),
  }
}

/**
 * Роль поля регістра за полем метаданих, у якому лежить елемент: перелік
 * полів-колонок бере реєстр видів, не ім'я виду.
 */
const REGISTER_FIELD_ROLES: Readonly<
  Record<string, RuntimeRegister["fields"][number]["role"]>
> = { dimensions: "dimension", resources: "resource", attributes: "attribute" }

/** Логічні імена параметрів віртуальної таблиці; `p_recorder_id` — частина `recorder`. */
const REGISTER_PARAMETERS: Readonly<
  Record<
    VirtualTableContract["parameters"][number]["name"],
    RuntimeRegister["virtualTables"][number]["parameters"][number] | undefined
  >
> = {
  p_at: "at",
  p_recorder_type: "recorder",
  p_recorder_id: undefined,
  p_inclusive: "inclusive",
  p_from: "from",
  p_to: "to",
  p_periodicity: "periodicity",
}

/**
 * Розділ `registers` (`docs/architecture/registers.md` «Каталог рантайму»):
 * запис має регістр, чия основна таблиця має контракт доступу
 * (`registerChannelAccess`): той самий факт, що й канал регістра. Запису не
 * має регістр, чия віртуальна таблиця бере параметр `recorder`, а жоден
 * реєстратор не є записом каталогу (`inCatalog`): параметр не мав би цілі. Логічні імена колонок результату — ті самі поля
 * сутності, що й у кодогені; колонка віртуальної таблиці збігається з колонкою регістра за
 * фізичним іменем, а міра `balanceAndTurnovers` має власну колонку й ім'я
 * `<ресурс><Міра>`.
 */
function registersOf(
  model: CompiledModel,
  facts: Facts,
  inCatalog: (ref: MetadataRef) => boolean
): Pick<RuntimeCatalog, "registers"> {
  const registers: RuntimeRegister[] = []
  const resolver = referenceResolver(model.objects, model.physical)
  const targets = standardRefTargets(model.objects, model.project)
  const style = model.project.naming.attributeCase
  for (const contract of model.contracts.registers) {
    const access = registerChannelAccess(model.contracts.access, contract)
    if (access === undefined) continue
    const object = must(
      model.objects.find((o) => o.id === contract.registerId),
      contract.registerId
    )
    const recorders =
      targets.recorders.get(objectKey(object.kind, object.name)) ?? []
    // Лише `recorder` потребує цілі: оборотний регістр читається й без неї.
    const takesRecorder = contract.virtualTables.some((virtual) =>
      virtual.parameters.some((p) => REGISTER_PARAMETERS[p.name] === "recorder")
    )
    if (takesRecorder && !recorders.some(inCatalog)) continue
    const table = must(
      model.physical.tables.find(
        (t): t is ObjectTable =>
          isObjectTable(t) &&
          t.schema === contract.movements.schema &&
          t.name === contract.movements.name
      ),
      contract.movements.name
    )
    const entity = must(objectEntity(model, object), object.name)
    const fields = entityFields(model, table, {
      standard: entity.standard,
      elements: entity.elements,
    })
    const data = object.data as Record<string, unknown> & {
      kindLabel?: string
      registerType?: RuntimeRegister["registerType"]
      periodicity?: RuntimeRegister["periodicity"]
    }
    // Ролі — за полем метаданих, у якому лежить елемент.
    const roles = new Map<string, RuntimeRegister["fields"][number]["role"]>()
    for (const field of KIND_REGISTRY[object.kind].columnFields) {
      const role = REGISTER_FIELD_ROLES[field]
      if (role === undefined) continue
      for (const element of (data[field] ?? []) as { id?: string }[]) {
        if (element.id !== undefined) roles.set(element.id, role)
      }
    }
    const write = model.registerWrites.find(
      (w) => w.objectId === contract.registerId
    )
    const namesOf = (columns: readonly { name: string }[] = []) =>
      columns.map((c) => c.name)
    const described = attributes(
      fields,
      table,
      {
        // Ключ запису лише вставляють: інший ключ — інший запис.
        insert: new Set([...namesOf(write?.key), ...namesOf(write?.fields)]),
        update: new Set(namesOf(write?.fields)),
        references: [
          // Цілі пар — з метаданих регістра, як у ядра об'єкта.
          ...resolver.attributes(
            [...entity.elements.values()].flatMap((e) =>
              e.id === undefined
                ? []
                : [
                    // Поля по одному, без spread: ратчет метамоделі
                    // рахує спред прочитаним усіма полями.
                    {
                      id: e.id,
                      type: e.type,
                      array: e.array,
                      ref: e.ref,
                      allowedTypes: e.allowedTypes,
                    },
                  ]
            ),
            table
          ),
          // Реєстратор — стандартна поліморфна пара: цілі — документи, що
          // пишуть регістр, мітка виду — `p_recorder_type`.
          ...fields.flatMap((f): CommandReference[] =>
            f.standard?.ref === "recorders" && f.columns.length === 2
              ? [
                  {
                    form: "pair",
                    typeColumn: f.columns[0],
                    idColumn: f.columns[1],
                    array: false,
                    targets: resolver.pair(recorders),
                  },
                ]
              : []
          ),
        ],
        header: false,
        // Регістр не має обов'язковості при проведенні: вона лише в документа.
        requiredOnPost: new Set(),
        ...(write === undefined
          ? {}
          : { hints: { numbered: undefined, timed: undefined } }),
        overrides: model.presentation.objects.find(
          (p) => p.objectId === object.id
        )?.standardAttributes,
      },
      facts
    )
    const fieldOf = (match: (f: EntityField) => boolean) => {
      const index = fields.findIndex(match)
      return {
        field: must(fields[index], `${object.name} field`),
        attribute: must(described[index], `${object.name} attribute`),
      }
    }
    // Колонки періоду схожі на поля рухів, але не є ними: `period` — дата, а не
    // момент, а пара й момент порожні в кожній періодичності, крім реєстратора,
    // тож опис рухів із `notNull` тут був би хибним.
    const periodPart = (
      column: VirtualTableColumn,
      part: PeriodPart
    ): RuntimeAttribute[] => {
      switch (part) {
        case "period": {
          const { attribute } = fieldOf((f) => f.columns.includes(column.name))
          return [
            {
              ...attribute,
              type: "Date",
              pgType: column.type,
              castType: castTypeOf(column.type),
            },
          ]
        }
        case "recorderType": {
          const { attribute } = fieldOf((f) => f.columns.includes(column.name))
          const pair = { ...attribute }
          delete pair.notNull
          return [pair]
        }
        case "recorderId":
          // Пара — один реквізит, його дала колонка мітки.
          return []
        case "recorderMoment": {
          const moment = recorderMomentColumn()
          return [
            {
              id: standardElementId(object.id, moment),
              name: standardLogicalName(moment, style),
              ...present("title", moment.title),
              column: column.name,
              pgType: column.type,
              castType: castTypeOf(column.type),
              type: "DateTime",
              required: false,
              insert: false,
              update: false,
            },
          ]
        }
      }
    }
    const virtualTables = contract.virtualTables.map((vt) => {
      // Поле — один опис: пара (`<x>_type` + `<x>_id`) — дві колонки
      // результату, але один реквізит, тож друга колонка поля пропускається.
      // Міра — з полем ресурсу, але з власною фізичною колонкою
      // (`<ресурс>_<міра>` у `balanceAndTurnovers`), тож міри не зливаються.
      const seen = new Set<EntityField>()
      const columns = vt.columns.flatMap((c): RuntimeAttribute[] => {
        if (c.part !== undefined) return periodPart(c, c.part)
        if (c.source === undefined) {
          const { field, attribute } = fieldOf((f) =>
            f.columns.includes(c.name)
          )
          if (seen.has(field)) return []
          seen.add(field)
          return [attribute]
        }
        const { field, attribute } = fieldOf(
          (f) => f.element?.id === c.source!.resourceId
        )
        return [
          {
            ...attribute,
            name:
              c.source.ownName === true
                ? measureLogicalName(field.name, c.source.measure, style)
                : attribute.name,
            column: c.name,
          },
        ]
      })
      return {
        kind: vt.kind,
        function: { schema: vt.function.schema, name: vt.function.name },
        ...present("rows", vt.rows),
        parameters: vt.parameters.flatMap((p) => {
          const name = REGISTER_PARAMETERS[p.name]
          return name === undefined ? [] : [name]
        }),
        // Колонка результату — поле основної таблиці з тим самим описом, що й
        // реквізит каталогу; пара (тип + id) — одне поле.
        columns: measuresOf(vt.columns, columns),
        key: [...vt.key],
      }
    })
    const main = {
      table: { schema: table.schema, name: table.name },
      columns: described,
    }
    const entry = {
      id: contract.registerId,
      kind: object.kind,
      name: object.name,
      kindLabel: must(data.kindLabel, `${object.name} kindLabel`),
      ...present("title", labelsOf(object.data).title),
      ...(data.registerType === undefined
        ? {}
        : { registerType: data.registerType }),
      ...present("periodicity", data.periodicity),
      ...(access.scope === undefined
        ? {}
        : { scopeKind: access.scope.scopeKindId }),
      fields: fields.flatMap((f, i) => {
        const role =
          f.element?.id === undefined ? undefined : roles.get(f.element.id)
        return role === undefined
          ? []
          : [{ ...must(described[i], `${object.name} field`), role }]
      }),
      ...(contract.source === "records"
        ? {
            records: {
              ...main,
              key: [...must(contract.recordKey, `${table.name} record key`)],
            },
          }
        : {
            movements: {
              ...main,
              key: [
                ...must(table.primaryKey, `${table.name} primary key`).columns,
              ],
            },
          }),
      virtualTables,
      // Запис має лише регістр із каналом: `access` дав той самий предикат.
      signal: true,
      // Умовної форми види регістрів не мають (`conditionalPublicRead`).
      ...present(
        "publicRead",
        publicReadOf(model, object.id, table).publicRead
      ),
      // Права — лише там, де запис веде команда: регістр накопичення й рухи
      // пише проведення, тож питати дію клієнтові там нема про що.
      ...(KIND_REGISTRY[object.kind].commandKernel?.(object.data) ===
      "recordSet"
        ? rightsOf(object.id, described, { table }, facts)
        : {}),
    }
    const operations = write && {
      write: {
        function: { schema: write.function.schema, name: write.function.name },
        key: namesOf(write.key),
      },
    }
    registers.push({
      ...entry,
      readHash: registerReadHashOf(entry),
      ...(operations === undefined
        ? {}
        : {
            operations,
            kernelHash: kernelHashOf(operations),
          }),
      // Ключ запису тримає `UNIQUE`: за його іменем T3 називає регістр і поля.
      ...(contract.recordKey === undefined
        ? {}
        : { constraints: constraints(table, facts) }),
    })
  }
  return registers.length === 0
    ? {}
    : { registers: registers.sort((a, b) => compareStrings(a.id, b.id)) }
}

/**
 * Форма колонки читання для хешу: лише те, що міняє дротову форму значення.
 * Логічні імена, мітки й імена цілей пар не входять — вони міняються
 * перейменуванням, а форма передачі називає колонки й мітки бази. Порядок
 * значень переліку форми теж не міняє: інакше перестановка зробила б регістр і
 * звіт застарілими у відкритій вкладці.
 */
function readShapeOf(a: RuntimeAttribute) {
  return {
    column: a.column,
    type: a.type,
    pgType: a.pgType,
    ...(a.array === true ? { array: true } : {}),
    ...(a.precision === undefined ? {} : { precision: a.precision }),
    ...(a.scale === undefined ? {} : { scale: a.scale }),
    ...(a.maxLength === undefined ? {} : { maxLength: a.maxLength }),
    ...(a.enumValues === undefined
      ? {}
      : {
          enumLabels: a.enumValues.map((v) => v.label).sort(compareStrings),
        }),
    ...(a.pair === undefined
      ? {}
      : {
          pair: {
            typeColumn: a.pair.typeColumn,
            labels: a.pair.targets.map((t) => t.label),
          },
        }),
  }
}

/**
 * Хеш форми читання регістра (регістри «Каталог рантайму»): SHA-256 канонічної
 * форми джерел — записів чи рухів і віртуальних таблиць: фізичні колонки з
 * типами, ключі й параметри. Клієнт звіряє його з `version.registers`; перейменування регістра
 * чи ресурсу його не міняє, зміна типу ресурсу — міняє.
 */
export function registerReadHashOf(
  register: Pick<RuntimeRegister, "records" | "movements" | "virtualTables">
): string {
  const shapeOf = (table: RuntimeRegister["records"]) =>
    table && { columns: table.columns.map(readShapeOf), key: table.key }
  return sha256HexSync(
    canonicalize({
      // Джерело — під власним іменем: інше джерело — інша форма читання.
      ...present("records", shapeOf(register.records)),
      ...present("movements", shapeOf(register.movements)),
      virtualTables: register.virtualTables.map((t) => ({
        kind: t.kind,
        parameters: t.parameters,
        columns: t.columns.map(readShapeOf),
        key: t.key,
      })),
    })
  )
}

/**
 * Колонки-міри (ресурс у `balance`) мають тип міри, а не тип поля таблиці
 * рухів: `balance` віддає суму `integer`-ресурсу як `bigint`, а `numeric(p,s)` —
 * як `numeric` без обмеження точності. Опис, скопійований з поля рухів
 * (`integer`, `numeric(p,s)`), віддав би суму числом JSON (округлення понад
 * 2^53) і чекав би точності, якої сума не обіцяє. Тип міри — з контракту
 * віртуальної таблиці, тож проєкція читання кладе міру текстом, а суворий
 * декодер повертає її без втрат.
 */
export function measuresOf(
  columns: readonly VirtualTableColumn[],
  described: RuntimeAttribute[]
): RuntimeAttribute[] {
  return described.map((attribute) => {
    const measure = columns.find(
      (c) => c.source !== undefined && c.name === attribute.column
    )
    if (measure === undefined) return attribute
    const copy: RuntimeAttribute = {
      ...attribute,
      pgType: measure.type,
      castType: castTypeOf(measure.type),
      type: measure.type === "bigint" ? "BigInt" : attribute.type,
    }
    delete copy.precision
    delete copy.scale
    return copy
  })
}

/**
 * Факти прийнятих джерел (`docs/architecture/realtime.md` «Сигнали прав»):
 * тригера сигналу прав на прийнятій таблиці немає
 * (`docs/architecture/realtime.md` «Прийнята таблиця»), тож клієнт мусить
 * знати, що вони свіжіють за інтервалом. Призначення — будь-якого рівня,
 * зокрема контейнера.
 */
function adoptedFactsOf(
  model: CompiledModel
): Pick<RuntimeCatalog, "adoptedFacts"> {
  const { membershipSources, assignmentSources } = model.contracts
  if (membershipSources.length === 0 && assignmentSources.length === 0)
    return {}
  return {
    adoptedFacts: {
      membershipKinds: [
        ...new Set(membershipSources.map((s) => s.scopeKindId)),
      ].sort(compareStrings),
      ...(assignmentSources.length > 0 ? { assignments: true as const } : {}),
    },
  }
}

/**
 * The kernel contract hash of a catalog entry (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»): SHA-256 of
 * the canonical form of its operations — command functions and contexts.
 * An entry without operations hashes the empty form. The operations of a
 * register carry the columns of the record key.
 */
export function kernelHashOf(
  operations: RuntimeObject["operations"] | RuntimeRegister["operations"]
): string {
  // Лише форма ядра: перейменування, подання, права й новий реквізит хешу не
  // змінюють, тож стара збірка після сумісної зміни пише далі.
  return sha256HexSync(canonicalize(operations ?? {}))
}

// Роль — `publicReadRoleOf` над призначеннями контракту, єдиним місцем
// розбору ролі. `publicRead` — лише для форми, що відкриває всі рядки: умовний
// клієнт вважав би відкритими й чернетки; умовна форма йде окремим полем
// `publicReadPublished`.
function publicReadOf(
  model: CompiledModel,
  objectId: string,
  table: QualifiedName
): Pick<RuntimeObject, "publicRead" | "publicReadPublished"> {
  // Основна таблиця: ТЧ того ж об'єкта мають власні записи доступу.
  const access = model.contracts.access.find(
    (a) =>
      a.objectId === objectId &&
      a.table.schema === table.schema &&
      a.table.name === table.name
  )
  if (access === undefined) return {}
  const role = publicReadRoleOf(access.publicRead)
  if (role === undefined) return {}
  if (opensEveryRow(access)) return { publicRead: role }
  if (opensPublishedRows(access)) return { publicReadPublished: role }
  return {}
}

// Межа файлу — з метаданих об'єкта як є: окремого виводу немає.
function storageOf(object: SourceObject): Pick<RuntimeObject, "storage"> {
  const { storage } = object.data as { storage?: Storage }
  if (storage === undefined) return {}
  // Поля читаються по одному: так їх бачить ратчет метамоделі.
  return {
    storage: {
      maxBytes: storage.maxBytes,
      mediaTypes: [...storage.mediaTypes],
    },
  }
}

interface Facts {
  model: CompiledModel
  /** Колонки CHECK за `checkKey`, у порядку колонок таблиці. */
  checkColumns: ReadonlyMap<string, readonly string[]>
  /** Значення перерахування-цілі `Ref`; `undefined` — ціль не перерахування. */
  enumValues: (ref: MetadataRef) => RuntimeAttribute["enumValues"]
  objectId: (ref: MetadataRef) => string
  objectRef: (table: ObjectTable) => MetadataRef
  /** Основна таблиця об'єкта за іменем; `undefined` — таблиця не основна. */
  mainTable: (schema: string, name: string) => ObjectTable | undefined
}

/**
 * Мітки джерела метаданих у формі рантайму: ключ лише коли мітка є, як і в
 * решти необов'язкових полів каталогу.
 */
function labelsOf(
  source: unknown
): Pick<RuntimeObject, "title" | "description"> {
  const { title, description } = (source ?? {}) as {
    title?: LocalizedString
    description?: LocalizedString
  }
  return {
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
  }
}

function runtimeObject(
  object: SourceObject,
  contract: CatalogCommandContract,
  facts: Facts
): RuntimeObject {
  const entity = must(objectEntity(facts.model, object), object.name)
  const { table, key, versionColumn } = contract
  const fields = entityFields(facts.model, table, {
    standard: entity.standard,
    elements: entity.elements,
  })
  const scope = table.columns.find((c) => c.name === contract.scopeColumn)
  const membership = facts.model.contracts.membership.find(
    (m) => m.objectId === object.id
  )
  const operations = operationsOf(object.id, contract, facts.model)
  // Обов'язковість при проведенні — ті самі факти контракту проведення, що
  // дають CHECK шапки й оболонку ТЧ; другого джерела немає.
  const onPost = facts.model.contracts.posting.find(
    (p) => p.documentId === object.id
  )?.requiredOnPost
  // Ключ — лише з `op.id`, версія — з `expectedVersion`: реквізитами вони не є.
  const block = facts.model.presentation.objects.find(
    (p) => p.objectId === object.id
  )
  const header = attributes(
    fields.filter(
      (f) => f.columns[0] !== key && f.columns[0] !== versionColumn
    ),
    table,
    {
      insert: new Set(contract.createKeys),
      update: new Set(contract.updateKeys),
      references: contract.references,
      header: true,
      handler: new Set(contract.handlerColumns),
      requiredOnPost: new Set(onPost?.header.flatMap((h) => h.columns)),
      notNullForItem: new Set(
        facts.model.folders
          .find((f) => f.objectId === object.id)
          ?.attributes.flatMap((a) =>
            a.requiredCheck === undefined ? [] : a.columns
          )
      ),
      hints: {
        numbered: facts.model.contracts.numbering.find(
          (n) => n.objectId === object.id && n.autonumber
        )?.column,
        timed: numberingDateColumnOf(object, table)?.name,
      },
      // Мітки стандартних реквізитів — з проєкції подання, не з файлу вдруге.
      overrides: block?.standardAttributes,
    },
    facts
  )
  const numbering = numberingOf(table, facts)
  const documentBody = documentBodyOf(object, table, header, facts)
  // Той самий UUID, що в ядра кореня: клієнт мапить `creatorMember`
  // записом довідника членства без `operations` (В8).
  const creatorMembership = operations.create?.root?.membership
  return {
    id: object.id,
    name: object.name,
    kind: object.kind,
    kindLabel: contract.kindLabel,
    table: { schema: table.schema, name: table.name },
    key,
    keyName: fieldOf(fields, key).name,
    versionColumn,
    versionName: fieldOf(fields, versionColumn).name,
    signal: isSignalObject(facts.model, object.id),
    ...labelsOf(object.data),
    ...publicReadOf(facts.model, object.id, table),
    ...storageOf(object),
    ...rightsOf(object.id, header, contract, facts),
    ...presentationOf(object, fields),
    ...searchOf(object, header, facts.model),
    saveMode: effectiveSaveMode(
      object.kind,
      object.data as { saveMode?: SaveMode }
    ),
    ...fillingOf(object),
    ...(facts.model.moduleFiles.some((m) => m.ownerObjectId === object.id)
      ? { hasModule: true as const }
      : {}),
    ...basedOnOf(object, facts.model),
    ...(scope?.origin.scopeKindId === undefined
      ? {}
      : {
          scopeKindId: scope.origin.scopeKindId,
          ...present(
            "scopeKindName",
            facts.model.scopeKinds.find(
              (k) => k.id === scope.origin.scopeKindId
            )?.name
          ),
          scopeColumn: scope.name,
        }),
    ...present("role", KIND_REGISTRY[object.kind].catalogRole?.(object.data)),
    ...(documentBody === undefined ? {} : { documentBody }),
    ...(membership === undefined
      ? {}
      : { membership: { userColumn: membership.userColumn } }),
    ...(numbering === undefined
      ? {}
      : {
          numbering: {
            attribute: must(
              header.find((a) => a.column === numbering.column),
              numbering.column
            ).name,
          },
        }),
    attributes: header,
    tabularSections: contract.tabularSections.map((section): RuntimeSection => {
      const source = must(
        entity.sections.find(
          (s) => s.id === section.table.origin.tabularSectionId
        ),
        section.table.name
      )
      const context: EntityContext = {
        standard: source.standard,
        elements: entity.elements,
      }
      const rows = entityFields(facts.model, section.table, context)
      const fixed = new Set([section.key, section.parent, section.lineNumber])
      return {
        id: must(section.table.origin.tabularSectionId, section.table.name),
        name: source.name,
        ...(source.title === undefined ? {} : { title: source.title }),
        table: { schema: section.table.schema, name: section.table.name },
        key: section.key,
        keyName: fieldOf(rows, section.key).name,
        parent: section.parent,
        parentName: fieldOf(rows, section.parent).name,
        lineNumber: section.lineNumber,
        lineNumberName: fieldOf(rows, section.lineNumber).name,
        parentConstraint: parentConstraint(
          section.table,
          section.parent,
          table
        ),
        attributes: attributes(
          rows.filter((f) => !fixed.has(f.columns[0])),
          section.table,
          {
            insert: new Set(section.rowKeys),
            update: new Set(section.updateColumns),
            references: section.references,
            header: false,
            requiredOnPost: new Set(
              onPost?.sections
                .filter((r) => r.sectionId === source.id)
                .flatMap((r) => r.columns.flatMap((c) => c.columns))
            ),
            hints: { numbered: undefined, timed: undefined },
            overrides: block?.sections?.find((b) => b.sectionId === source.id)
              ?.standardAttributes,
          },
          facts
        ),
        constraints: constraints(section.table, facts),
      }
    }),
    ...(creatorMembership === undefined ? {} : { creatorMembership }),
    // Корінь з власним ядром створення: клієнт не дає йому id
    // (`docs/architecture/rights-administration.md` «Id кореня й
    // `creatorMember`»).
    ...(operations.create?.root === undefined
      ? {}
      : { rootCreate: true as const }),
    operationFacts: operationFactsOf(operations),
    kernelHash: kernelHashOf(operations),
    operations,
    admit: contract.functions.admit,
    lock: contract.functions.lock,
    lockActions: lockActionsOf(contract),
    constraints: constraints(table, facts, numbering),
  }
}

/** Джерела `basedOn` за id, у порядку файлу. */
function basedOnOf(
  { file, data }: SourceObject,
  { references }: CompiledModel
): Pick<RuntimeObject, "basedOn"> {
  const { basedOn } = data as { basedOn?: readonly MetadataRef[] }
  if (basedOn === undefined) return {}
  return {
    basedOn: basedOn.map((_, index) =>
      objectTarget({ file }, `/basedOn/${index}`, "object.basedOn", references)!
    ),
  }
}

/** Оголошення `filling`: ті самі частини шляху, що в `changed` причини. */
function fillingOf(object: SourceObject): Pick<RuntimeObject, "filling"> {
  const entry = (object.data as { events?: ObjectEvent[] }).events?.find(
    (e) => e.event === "filling"
  )
  if (entry === undefined) return {}
  const whenChanged = entry.whenChanged?.map((path) => {
    const dot = path.indexOf(".")
    return dot === -1
      ? { attribute: path }
      : { section: path.slice(0, dot), attribute: path.slice(dot + 1) }
  })
  return { filling: whenChanged === undefined ? {} : { whenChanged } }
}

/**
 * Реквізит тіла за фактом ролі: ту саму колонку судить тригер версії формату
 * (`body-format-units.ts`).
 */
function documentBodyOf(
  object: SourceObject,
  table: PhysicalTable,
  header: readonly RuntimeAttribute[],
  facts: Facts
): RuntimeObject["documentBody"] {
  const kind = KIND_REGISTRY[object.kind]
  const fact = kind.bodyFormat?.(object.data)
  if (fact === undefined) return undefined
  const def = must(
    kind
      .standardColumns(object.data, undefined)
      .find((d) => d.logicalName === fact.bodyColumn),
    fact.bodyColumn
  )
  const column = must(
    findStandardColumn(table, def, facts.model.project.naming.attributeCase),
    fact.bodyColumn
  )
  return {
    attribute: must(
      header.find((a) => a.column === column.name),
      column.name
    ).name,
  }
}

/** Контракт нумерації основної таблиці: відмову унікальності номера дає реєстр. */
function numberingOf(
  table: PhysicalTable,
  facts: Facts
): NumberingContract | undefined {
  return facts.model.contracts.numbering.find(
    (c) => isObjectTable(table) && c.objectId === table.origin.objectId
  )
}

/**
 * Контракт прав запису (`docs/architecture/client-data.md` «Кеш прав клієнта») — з `RightsContract` і контракту
 * доступу основної таблиці. Носій — колонка основної таблиці
 * (`carrierColumn`), названа реквізитом шапки чи ключем: клієнт читає носій
 * із рядка сховища за логічним ім'ям.
 */
function rightsOf(
  objectId: string,
  header: readonly RuntimeAttribute[],
  // Ключа-реквізиту запис регістра не має: його носії — лише виміри.
  command: { table: ObjectTable; key?: string },
  facts: Facts
): Pick<RuntimeObject, "rights"> {
  const { model } = facts
  const { contracts, objects } = model
  const contract = tableRights(contracts.rights).find(
    (r) => r.objectId === objectId
  )
  if (contract === undefined) return {}
  const main = command.table
  const carrierOf = (carrier: CarrierContract): CatalogRightsCarrier => {
    const column = carrierColumn(contract, carrier, main, main)
    if (column === command.key) return { key: true }
    const attribute = header.find((a) => a.column === column)
    // Носій поза реквізитами й ключем клієнт не прочитав би з рядка: краще
    // гучна помилка компіляції, ніж мовчазне `unknown` чи чужа колонка.
    if (attribute === undefined) {
      throw new Error(
        `internal: rights carrier ${column} of ${contract.kindLabel} is neither an attribute nor the key`
      )
    }
    return { attribute: attribute.name }
  }
  const subjectOf = (
    target: { users: true } | { membership: string }
  ): CatalogRightsSubject =>
    "users" in target ? { users: true } : { scopeKind: target.membership }
  const access = must(
    contracts.access.find(
      (a) =>
        a.objectId === objectId &&
        a.table.schema === main.schema &&
        a.table.name === main.name
    ),
    `access contract of ${contract.kindLabel}`
  )
  const scopeKindId = access.scope?.scopeKindId
  return {
    rights: {
      actions: contract.actions.map((a) => ({
        action: a.action,
        extents: a.extents.map((e) => ({ ...e })),
      })),
      ownership: contract.ownership.map((o) => ({
        carrier: carrierOf(o),
        owner: subjectOf(o.owner),
      })),
      access: contract.access.map(({ dimensionId, carrier }) => {
        const dimension = must(
          contracts.accessDimensions.find((d) => d.dimensionId === dimensionId),
          `access dimension ${dimensionId}`
        )
        const relation =
          "relation" in dimension.values ? dimension.values.relation : undefined
        // Свіжий — зв'язок, на який платформа ставить тригер сигналу прав
        // (та сама умова, що в генераторах); функція виміру — ні.
        const fresh =
          relation !== undefined &&
          triggeredRelationTable(relation, model.physical, objects) !==
            undefined
        return {
          dimensionId,
          carrier: carrierOf(carrier),
          fresh,
          ...(relation === undefined
            ? {}
            : { subject: subjectOf(relation.subjectTarget) }),
        }
      }),
      ...(contract.binding === undefined
        ? {}
        : {
            binding: {
              containerId: contract.binding.containerId,
              carrier: carrierOf(contract.binding.carrier),
            },
          }),
      readBoundary: [...readBoundaries(access, hasVisibleUsers(contracts))],
      ...(contract.root === true
        ? {
            root:
              contract.rootAuthor === undefined
                ? {}
                : {
                    author: carrierOf({
                      column: contract.rootAuthor,
                      value: contract.rootAuthor,
                    }),
                  },
          }
        : {}),
      ...(scopeKindId === undefined
        ? {}
        : {
            scopeSet: contracts.membership.some(
              (m) =>
                m.scopeKindId === scopeKindId && m.setFunction !== undefined
            )
              ? "membership"
              : "verbatim",
          }),
    },
  }
}

/** Операції запису — з функцій і дій контракту ядра команд. */
function operationsOf(
  objectId: string,
  contract: CatalogCommandContract,
  model: CompiledModel
): NonNullable<RuntimeObject["operations"]> {
  const { actions, functions } = contract
  const target = <C extends string>(fn: QualifiedName, context: C) => ({
    function: { schema: fn.schema, name: fn.name },
    context,
  })
  return {
    ...(actions.create === undefined
      ? {}
      : { create: target(functions.save, actions.create) }),
    // Корінь виду скоупу створює окреме ядро (`docs/architecture/write-core.md`
    // «Функції ядра»); `save` кореня гілки створення не має, тож обидві форми
    // не збігаються.
    ...(functions.createRoot === undefined || actions.createRoot === undefined
      ? {}
      : {
          create: {
            ...target(functions.createRoot, actions.createRoot),
            root: rootCreate(objectId, model),
          },
        }),
    update: target(functions.save, actions.update),
    ...postingOperations(contract, model),
    ...(functions.markDeletion === undefined ||
    actions.markDeletion === undefined
      ? {}
      : {
          markDeletion: {
            ...target(functions.markDeletion, actions.markDeletion),
            // Є рівно там, де є функція переліку: за полем T3 вирішує, чи
            // поширювати позначку.
            ...(functions.markTargets === undefined
              ? {}
              : { targets: functions.markTargets }),
          },
        }),
    ...(functions.delete === undefined || actions.delete === undefined
      ? {}
      : { delete: target(functions.delete, actions.delete) }),
    ...(functions.publish === undefined || actions.publish === undefined
      ? {}
      : { publish: target(functions.publish, actions.publish) }),
    ...(functions.unpublish === undefined || actions.unpublish === undefined
      ? {}
      : { unpublish: target(functions.unpublish, actions.unpublish) }),
    // Ядро видачі є лише на довіднику членства виду із запрошеннями, а його
    // контекст — `update` того ж довідника (спека запрошень §4, крок 2).
    ...(model.scopeKinds.some((k) => k.invitations?.membership === objectId)
      ? {
          issueInvitation: target(
            invitationIssueFunctionName(contract.table),
            actions.update
          ),
        }
      : {}),
    // Ядро провізії — на об'єкті з платформною дією `provisionPrincipal`
    // (довідник членства чи «Користувачі», спека М9 §5.2): та сама множина,
    // що в діях моделі, а контекст — сама дія, бо тригери відрізняють
    // провізію від звичайного `update`.
    ...(model.actions
      .find((a) => a.objectId === objectId)
      ?.actions.includes("provisionPrincipal") === true
      ? {
          provisionPrincipal: target(
            principalProvisionFunctionName(contract.table),
            "provisionPrincipal"
          ),
        }
      : {}),
    // Ключі принципала — лише на «Користувачах» і лише з `principals`,
    // незалежно від рівнів призначень (спека ключів §5.3): функції проєкту,
    // контекст — сама дія, як у провізії.
    ...(hasPrincipalKeys(model.project.principals, model.contracts.users) &&
    objectId === model.contracts.users?.objectId
      ? {
          issuePrincipalKey: target(
            PRINCIPAL_KEY_PUT_FUNCTION,
            "issuePrincipalKey"
          ),
          revokePrincipalKey: target(
            PRINCIPAL_KEY_REVOKE_FUNCTION,
            "revokePrincipalKey"
          ),
        }
      : {}),
  }
}

/**
 * `post` і `unpost` документа з рухами (`docs/architecture/posting.md` «Ядра
 * проведення»): контекст — дія з тим самим іменем, `reopen` працює в контексті
 * `unpost`. Регістри в `post` — ті, що мають запис у розділі `registers` (за
 * читанням для контролю).
 */
function postingOperations(
  contract: CatalogCommandContract,
  model: CompiledModel
): Pick<NonNullable<RuntimeObject["operations"]>, "post" | "unpost"> {
  const { posting } = contract
  const document = model.contracts.posting.find(
    (p) => p.documentId === contract.objectId
  )
  if (posting === undefined || document === undefined) return {}
  const qualified = (fn: QualifiedName) => ({
    schema: fn.schema,
    name: fn.name,
  })
  return {
    post: {
      function: qualified(posting.functions.post),
      context: "post",
      recorderForeignKeys: document.recorderForeignKeys.map((fk) => ({
        registerId: fk.registerId,
        table: qualified(fk.table),
        name: fk.name,
      })),
      registers: document.movements.flatMap((m) =>
        m.balanceCheck === undefined
          ? []
          : [
              {
                register: m.registerId,
                balanceCheck: qualified(m.balanceCheck),
              },
            ]
      ),
    },
    unpost: {
      function: qualified(posting.functions.unpost),
      context: "unpost",
      reopen: {
        function: qualified(posting.functions.reopen),
        context: "unpost",
      },
    },
  }
}

/**
 * Довідник членства кореня — лише на виді з роллю `rootCreator`
 * (`docs/architecture/rights-administration.md` «Творець кореня»): на виді без
 * неї ядро кореня відхиляє `creatorMember`.
 */
function rootCreate(rootId: string, model: CompiledModel): RuntimeRootCreate {
  const creator = model.scopeKinds.find(
    (k) => "objectId" in k.root && k.root.objectId === rootId
  )?.rootCreator
  return creator === undefined ? {} : { membership: creator.membership }
}

// Основне представлення — головний реквізит виду серед стандартних колонок, а
// не реквізит із таким самим іменем: власний реквізит `description` у виду без
// стандартного найменування його не підміняє.
function presentationOf(
  object: SourceObject,
  fields: readonly EntityField[]
): { presentation?: { attribute: string } } {
  const logicalName = KIND_REGISTRY[object.kind].mainAttribute?.(object.data)
  if (logicalName === undefined) return {}
  const attribute = fields.find(
    (f) => f.standard?.logicalName === logicalName
  )?.name
  return attribute === undefined ? {} : { presentation: { attribute } }
}

/** Межі числа оголошеного реквізиту; стандартний реквізит меж не має. */
const boundsOf = (element: EntityField["element"]) =>
  element === undefined
    ? {}
    : {
        ...present("positive", element.positive),
        ...present("nonNegative", element.nonNegative),
        ...present("minValue", element.minValue),
        ...present("maxValue", element.maxValue),
      }

/**
 * Поля пошуку для екрана. Лінивий реквізит читання в умові відхиляє, і список
 * упав би; поле, якому не підходить ні режим, ні рівність числа, шукати нічим.
 */
function searchOf(
  object: SourceObject,
  header: readonly RuntimeAttribute[],
  model: CompiledModel
): Pick<RuntimeObject, "search"> {
  const { fields, mode } = resolveSearch(
    object,
    model.project.naming.attributeCase,
    model.numberings.get(object.id)
  )
  const names = fields.flatMap(({ origin }) => {
    const attribute = header.find((a) =>
      "standard" in origin
        ? a.name === origin.standard
        : a.id === origin.elementId
    )
    return attribute !== undefined &&
      attribute.load !== "lazy" &&
      attribute.array !== true &&
      // Число людина набирає цілим: збіг за рівністю.
      (filterOperatorAllowed(attribute, mode) ||
        (NUMERIC_TYPES as readonly string[]).includes(attribute.type))
      ? [attribute.name]
      : []
  })
  return names.length === 0 ? {} : { search: { fields: names, mode } }
}

function attributes(
  fields: readonly EntityField[],
  table: PhysicalTable,
  keys: {
    insert: ReadonlySet<string>
    update: ReadonlySet<string>
    references: readonly CommandReference[]
    /**
     * Шапка, а не ТЧ чи регістр: лише в шапці реквізит буває лінивим, а
     * стандартне посилання — `Ref`.
     */
    header: boolean
    /** Колонки реквізитів, обов'язкових при проведенні (контракт проведення). */
    requiredOnPost: ReadonlySet<string>
    /** Колонки реквізитів, обов'язкових для елемента довідника з групами. */
    notNullForItem?: ReadonlySet<string>
    /** Колонки, які може присвоїти обробник `beforeWrite`: лише шапка. */
    handler?: ReadonlySet<string>
    /**
     * Підказки вводу (межі числа, автонумерація) — реквізитам об'єкта й полям
     * регістра з операцією запису: їх вводить людина. Рухи пише проведення, а
     * міра регістра буває від'ємною. `numbered` — колонка номера, який дає
     * система, `timed` — колонка дати, якій система дає час.
     */
    hints?: {
      readonly numbered: string | undefined
      readonly timed: string | undefined
    }
    /** Перевизначення міток стандартних реквізитів за канонічним іменем. */
    overrides?: PresentationBlock["standardAttributes"]
  },
  facts: Facts
): RuntimeAttribute[] {
  const copies = facts.model.copyColumns.get(`${table.schema}.${table.name}`)
  // Оголошені реквізити рядка: за ними `choice` розрізняє рядок і шапку.
  const row = keys.header
    ? undefined
    : new Set(fields.flatMap((f) => f.element?.name ?? []))
  return fields.map((field): RuntimeAttribute => {
    // У пари значення несе колонка `_id`; `_type` — дискримінатор цілі.
    const column = must(
      table.columns.find((c) => c.name === field.columns.at(-1)),
      `${table.name}.${field.name}`
    )
    // Нормалізована колонка пошуку — властивість поля, а не окреме поле:
    // так вона не потрапляє в проєкцію читання.
    const search = table.columns.find(
      (c) => c.origin.searchOf === column.name
    )?.name
    const source: ValueSource | { raw: string } =
      field.standard?.type ??
      field.element ??
      (field.scopeKindId === undefined
        ? { raw: column.type }
        : { type: "UUID" })
    const value = "raw" in source ? undefined : source
    // Недосяжно з метаданих: на `PgEnum` посилається лише колонка
    // `CustomTable`, а каталог будують лише види ядра команд.
    if (value?.type === "PgEnum") {
      throw new Error(`internal: catalog field ${field.name} is a PgEnum`)
    }
    const copy = field.columns.some((c) => copies?.has(c) === true)
    const insert = field.columns.every((c) => keys.insert.has(c))
    const update = field.columns.every((c) => keys.update.has(c))
    const notNullForItem = field.columns.some(
      (c) => keys.notNullForItem?.has(c) === true
    )
    const enumValues =
      value?.type === "Ref" && value.ref !== undefined
        ? facts.enumValues(value.ref)
        : undefined
    // Ефективна лінивість — лише реквізиту шапки: явний `load` чи типове за
    // типом (`Bytes`, `RichText` — великі значення, Р-B7-10). Стандартний
    // атрибут лінивий лише коли так каже його визначення (тіло особистого
    // документа).
    const load = field.element?.load
    const lazy =
      keys.header &&
      (field.standard?.load === "lazy" ||
        (field.element !== undefined && loadsLazily(load, value?.type)))
    // Межа входу — і стандартному атрибуту: його `Text` теж пише команда.
    // Без явної межі визначення діє типова за типом (П1).
    const maxBytes =
      value === undefined
        ? undefined
        : effectiveMaxBytes({
            type: value.type,
            array: value.array,
            maxBytes: field.standard?.maxBytes ?? field.element?.maxBytes,
          })
    // `fill` лишається базі: клієнту йде лише літерал чи `empty`.
    const declared = field.standard?.defaultValue ?? field.element?.defaultValue
    const defaultValue =
      typeof declared === "object" && "fill" in declared ? undefined : declared
    // Стандартне посилання шапки реєстр описує типом ключа (`UUID`) і фактом
    // `ref`: без цілі в каталозі екран показав би ключ і не дав би її вибрати.
    // Рядок ТЧ і регістр лишаються як є, тому — лише `header`.
    const standardRef = keys.header && field.standard?.ref !== undefined
    const ref =
      (value?.type === "Ref" || standardRef) &&
      enumValues === undefined &&
      value?.array !== true &&
      field.columns.length === 1
        ? refOf(table, column.name, value?.crossScope, facts)
        : undefined
    const choice = choiceConditions(field.element?.choice, row)
    const autotime =
      keys.hints?.timed !== undefined && field.columns[0] === keys.hints.timed
    // Обов'язковість — лише для того, що команда сама вставляє: решту
    // заповнює база чи платформа. Дату документа — теж база: колонка без
    // типового значення, але порожню заповнює тригер моменту. Стандартний
    // реквізит вимагає ще й налаштування об'єкта (`requiredBy`), хай яка в
    // нього колонка: типове `''` чи NULL прийнятої таблиці — не назва.
    const demanded = field.standard?.requiredBy !== undefined
    // Вимогу налаштування база не тримає за означенням `requiredBy`; решту
    // вимог тримають NOT NULL, `CHECK` чи ядро проведення.
    const guarded = !demanded
    const required =
      insert &&
      !field.generated &&
      (demanded || (field.notNull && !field.hasDefault && !autotime))
    const requiredOnPost = field.columns.some((c) => keys.requiredOnPost.has(c))
    // Те саме правило, що `required`: реквізит з типовим значенням команда
    // може не давати.
    const requiredForItem = notNullForItem && insert && !field.hasDefault
    return {
      ...(field.elementId === undefined ? {} : { id: field.elementId }),
      name: field.name,
      column: column.name,
      pgType: column.type,
      castType: castTypeOf(column.type),
      // Без FK (`refOf` цілі не знайшов) стандартне посилання лишається `UUID`.
      type: standardRef && ref !== undefined ? "Ref" : (value?.type ?? "Raw"),
      ...(value?.array === true ? { array: true as const } : {}),
      required,
      ...(field.notNull ? { notNull: true as const } : {}),
      ...(requiredOnPost ? { requiredOnPost: true as const } : {}),
      ...(notNullForItem ? { notNullForItem: true as const } : {}),
      ...(requiredForItem ? { requiredForItem: true as const } : {}),
      // Пара — істина вже з однією колонкою: зайвий факт лише лишає суд ядру.
      // Без сторожа в базі судити після обробника нікому: порожнє, яке він
      // лишить, збереглося б.
      ...((required || requiredOnPost || requiredForItem) &&
      guarded &&
      field.columns.some((c) => keys.handler?.has(c) === true)
        ? { filledByHandler: true as const }
        : {}),
      ...(insert && field.hasDefault && defaultValue === undefined && !demanded
        ? { filledByDefault: true as const }
        : {}),
      ...(required && demanded ? { blankIsEmpty: true as const } : {}),
      ...(keys.hints === undefined
        ? {}
        : {
            ...boundsOf(field.element),
            ...(field.columns[0] === keys.hints.numbered
              ? { autonumber: true as const }
              : {}),
            ...(autotime ? { autotime: true as const } : {}),
          }),
      ...present("total", field.element?.total),
      ...(value?.type === "String" && value.length !== undefined
        ? { maxLength: value.length }
        : {}),
      ...(value?.type === "Numeric" && value.precision !== undefined
        ? { precision: value.precision }
        : {}),
      ...(value?.type === "Numeric" && value.scale !== undefined
        ? { scale: value.scale }
        : {}),
      insert,
      update,
      ...(field.generated ? { generated: true as const } : {}),
      ...(copy ? { copy: true as const } : {}),
      // Носій скоупу й копію прав веде платформа: людині їх не показують.
      ...(copy || field.scopeKindId !== undefined
        ? { service: true as const }
        : {}),
      ...(field.standard?.identifier === true &&
      (value?.type === "Integer" || value?.type === "BigInt")
        ? { identifier: true as const }
        : {}),
      ...(enumValues === undefined ? {} : { enumValues }),
      ...(field.columns.length === 2
        ? { pair: pairOf(field.columns[0], keys.references, facts) }
        : {}),
      ...(ref === undefined ? {} : { ref }),
      ...(choice.length === 0 ? {} : { choice }),
      ...(lazy ? { load: "lazy" as const } : {}),
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(defaultValue === undefined ? {} : { defaultValue }),
      ...(search === undefined ? {} : { search }),
      // Без назви з реєстру виду людина бачила б логічне ім'я. Перевизначення
      // заступає її цілою, як у кодогені.
      ...labelsOf(
        field.standard === undefined
          ? field.element
          : {
              title: field.standard.title,
              ...keys.overrides?.[field.standard.logicalName],
            }
      ),
    }
  })
}

/**
 * Значення, яке дає код застосунку, а не колонка: опис — як у реквізиту того
 * самого типу, а зветься воно своїм `id`, тож форми читання не міняє
 * перейменування.
 */
function computedAttribute(
  id: string,
  type: ValueType,
  facts: Facts
): RuntimeAttribute {
  const { ref } = type
  const enumValues = ref && facts.enumValues(ref)
  const pgType = pgTypeOf(type, ref?.kind)
  return {
    name: id,
    column: id,
    pgType,
    castType: castTypeOf(pgType),
    type: type.type,
    required: false,
    ...present("maxLength", type.length),
    ...present("precision", type.precision),
    ...present("scale", type.scale),
    insert: false,
    update: false,
    ...present("enumValues", enumValues),
    // FK код не має: ім'я лише заповнює форму, `include` за ним не йде.
    ...(ref === undefined || enumValues !== undefined
      ? {}
      : { ref: { object: facts.objectId(ref), constraint: "computed" } }),
  }
}

/**
 * Ціль `Ref` — з FK, чия остання колонка — колонка реквізиту: FK на ціль того
 * самого виду скоупу складений `(скоуп, колонка)`, і його остання колонка
 * цілі — ключ. Без такого FK (ціль без основної таблиці) `ref` немає.
 */
function refOf(
  table: PhysicalTable,
  column: string,
  crossScope: true | undefined,
  facts: Facts
): RuntimeAttribute["ref"] {
  for (const fk of table.foreignKeys) {
    if (fk.columns.at(-1) !== column) continue
    const target = facts.mainTable(fk.references.schema, fk.references.table)
    if (target === undefined) continue
    if (fk.references.columns.at(-1) !== target.primaryKey?.columns.at(-1)) {
      continue
    }
    return {
      object: target.origin.objectId,
      constraint: fk.name,
      ...present("crossScope", crossScope),
    }
  }
  return undefined
}

/** FK рядка ТЧ на основну таблицю власника — за останньою колонкою `parent`. */
function parentConstraint(
  section: PhysicalTable,
  parent: string,
  owner: PhysicalTable
): string {
  const fk = section.foreignKeys.find(
    (f) =>
      f.columns.at(-1) === parent &&
      f.references.schema === owner.schema &&
      f.references.table === owner.name
  )
  // ТЧ ядра завжди має FK власника; його відсутність — дефект компілятора.
  return must(fk, `${section.name} owner foreign key`).name
}

/** Цілі пари — з посилання ядра: ті самі мітки, що їх звіряє `<t>_save`. */
function pairOf(
  typeColumn: string,
  references: readonly CommandReference[],
  facts: Facts
): NonNullable<RuntimeAttribute["pair"]> {
  const reference = references.find(
    (r) => r.form === "pair" && r.typeColumn === typeColumn
  )
  if (reference?.form !== "pair") {
    throw new Error(`internal: polymorphic pair ${typeColumn} has no reference`)
  }
  return {
    typeColumn,
    targets: reference.targets.map((t) => ({
      object: facts.objectRef(t.table),
      label: t.label,
    })),
  }
}

/**
 * Колонка ключа-виразу `unique: "ignoreCase"`: компілятор будує його рівно як
 * `lower(<quoteIdent(колонка)>)` (`stages/model.ts`), тож колонку знаходимо
 * точним збігом з тією самою формою, а не пошуком по тексту — той хибно
 * чіпляв би ім'я функції чи схожі імена. Без колонки помилка унікальності
 * не мапилася б на реквізит.
 */
function expressionColumns(table: PhysicalTable, expression: string): string[] {
  return table.columns
    .map((c) => c.name)
    .filter((name) => expression === `lower(${quoteIdent(name)})`)
}

/**
 * Обмеження таблиці — для мапінгу помилок Postgres на реквізит за іменем
 * обмеження. Ключ-вираз унікального індексу дає колонки, які він читає.
 */
function constraints(
  table: PhysicalTable,
  facts: Facts,
  numbering?: NumberingContract
): RuntimeConstraint[] {
  return [
    ...(table.primaryKey === undefined
      ? []
      : [
          {
            name: table.primaryKey.name,
            kind: "primaryKey" as const,
            columns: [...table.primaryKey.columns],
          },
        ]),
    ...table.uniques.map((u) => ({
      name: u.name,
      kind: "unique" as const,
      columns: [...u.columns],
    })),
    ...table.indexes
      .filter((i) => i.unique)
      .map((i) => ({
        name: i.name,
        kind: "unique" as const,
        columns: i.keys.flatMap((k) =>
          "column" in k ? [k.column] : expressionColumns(table, k.expression)
        ),
      })),
    // Колонки — з компілятора за призначеним іменем: CHECK реквізиту —
    // його колонка, правило рядка — колонки, які воно читає. CHECK, якого
    // компілятор не розібрав, колонок не має.
    ...table.checks.map((c) => ({
      name: c.name,
      kind: "check" as const,
      columns: [...(facts.checkColumns.get(checkKey(table, c.name)) ?? [])],
    })),
    // Унікальність номера тримає реєстр, а не таблиця: фізичного обмеження
    // немає, тож відмову тригера (`CONSTRAINT` з імені контракту) T3 знаходить
    // за цим записом так само, як за справжнім
    // (`docs/architecture/numbering.md` «Тригери нумерації»).
    ...(numbering?.unique === true
      ? [
          {
            name: numbering.uniqueName,
            kind: "unique" as const,
            columns: [numbering.column],
          },
        ]
      : []),
    ...table.foreignKeys.map((f) => ({
      name: f.name,
      kind: "foreignKey" as const,
      columns: [...f.columns],
      references: [...f.references.columns],
    })),
  ]
}

const CASTS = new Set<string>(CAST_TYPES)

/**
 * Тип приведення параметра: базовий тип колонки без typmod
 * (`character varying(10)` → `character varying`): приведення з typmod мовчки
 * обрізало б значення. Запису довжину й точність перевіряє T3 до бази; текст
 * умови довжини не має, і обрізаний дав би хибний збіг.
 */
function castTypeOf(pgType: string): string {
  const array = pgType.endsWith("[]") ? "[]" : ""
  const base = (array === "" ? pgType : pgType.slice(0, -2)).replace(
    /\(\d+(?:,\d+)?\)/,
    ""
  )
  if (CASTS.has(base)) return `${base}${array}`
  throw new Error(`internal: no cast type for column type ${pgType}`)
}

function fieldOf(fields: readonly EntityField[], column: string): EntityField {
  return must(
    fields.find((f) => f.columns[0] === column),
    column
  )
}

const refKey = (ref: MetadataRef) => `${ref.kind}.${ref.name}`
const checkKey = (table: QualifiedName, check: string) =>
  `${table.schema}.${table.name}.${check}`

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new Error(`internal: runtime catalog misses ${what}`)
  }
  return value
}
