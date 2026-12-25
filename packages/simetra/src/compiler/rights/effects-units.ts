import {
  RIGHTS_COLUMNS,
  authorColumns,
  provisionPrincipalMemberAction,
  quoteIdent,
  standardLogicalName,
  userPlatformColumns,
  type AttributeCase,
  type Dml,
  type PhysicalSnapshot,
  type PhysicalTable,
  COMMAND_CORE_ERRORS,
} from "simetra/model"
import {
  effectsTables,
  writesByCommandContract,
  type Contracts,
  type MembershipContract,
  type RightsAction,
  type TableRightsContract,
  type UsersContract,
  tableRights,
} from "../contracts"
import { CURRENT_USER } from "../membership-functions"
import { CURRENT_USER_FUNCTION } from "../platform/names"
import { compareStrings } from "../diagnostics"
import {
  authorTableColumns,
  contentChangeCondition,
  contentColumns,
} from "../mechanics-units"
import type { CreationNode } from "../sql/dependencies"
import { executeGrants } from "../sql/execute-grants"
import type { SqlParser } from "../sql/parse"
import { functionIdentity } from "../sql/identity"
import { generatedUnit, type SqlUnit } from "../sql/units"
import { fieldForeignKey, sqlLiteral } from "../stages/model"
import type { CompiledScopeKind } from "../compile"
import { ROOT_MARKER_TABLE } from "./admin-tables"
import { COMMAND_FUNCTIONS } from "./command-units"
import { effectsFunctionName, effectsTriggerNames } from "./effects-names"
import { definerTrigger } from "./definer"
import { hasRightsFunctions } from "./functions"
import { maintenanceSql } from "./guard-units"
import {
  GLOBAL_SERVICE_LEVEL,
  SERVICE_USERS_TABLE,
  hasServiceUsersTable,
  isServiceUserSql,
  serviceLevelFilter,
} from "./service-users"
import { standardColumn } from "../standard-column"

const q = quoteIdent
const relation = (t: { schema: string; name: string }) =>
  `${q(t.schema)}.${q(t.name)}`

const TG_OP = {
  insert: "INSERT",
  update: "UPDATE",
  delete: "DELETE",
} as const satisfies Record<Dml, string>
const DMLS: readonly Dml[] = ["insert", "update", "delete"]
const ops = (dmls: readonly Dml[]) =>
  dmls.map((dml) => sqlLiteral(TG_OP[dml])).join(", ")

/**
 * Генератор `effects` (`docs/architecture/rights.md` «Політики запису й ядро
 * команди»): тригер платформи відхиляє зміну поза дозволеними ефектами дії
 * команди. Лише там, де є функції прав і об'єкт має дію з записом, — як
 * політики запису. `AFTER`: тригер бачить остаточний рядок після всіх
 * `BEFORE`-тригерів (механіка, виведення копій, обробники), тож результат не
 * залежить від порядку імен тригерів і не потребує заборон на них. На таблиці з
 * копіями оновлення — окремим тригером з умовою `contentChangeCondition`: зміна
 * лише копій (поширення функціями носіїв) — не дія, а умова тригера не має
 * `OLD` на вставці. `EXECUTE` не видається нікому: при спрацюванні тригера
 * право виконання функції не перевіряється (платформна спека §6.7), а викликати
 * її напряму нема кому. Тіла plpgsql граф не читає, тож відношення тіла й
 * функція контексту — явні ребра `requires`.
 */
export function buildEffectsUnits(
  contracts: Pick<
    Contracts,
    | "rights"
    | "roles"
    | "users"
    | "membershipSources"
    | "membership"
    | "rightsCatalogs"
  >,
  scopeKinds: readonly Pick<
    CompiledScopeKind,
    "id" | "root" | "rootCreator" | "invitations"
  >[],
  physical: PhysicalSnapshot,
  attributeCase: AttributeCase,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  if (!hasRightsFunctions(contracts)) return []
  const rightsById = new Map(
    tableRights(contracts.rights).map((c) => [c.objectId, c])
  )
  const current: CreationNode = {
    type: "unit",
    identity: functionIdentity(
      COMMAND_FUNCTIONS.current.schema,
      COMMAND_FUNCTIONS.current.name,
      []
    ),
  }
  const currentUser: CreationNode = {
    type: "unit",
    identity: functionIdentity(
      CURRENT_USER_FUNCTION.schema,
      CURRENT_USER_FUNCTION.name,
      []
    ),
  }
  // Правила службових користувачів (спека М9 §5.2) — для кожного проєкту з
  // «Користувачами», незалежно від `principals`.
  const service: ServiceRules | undefined =
    contracts.users === undefined
      ? undefined
      : {
          users: contracts.users,
          factTable: hasServiceUsersTable(physical),
          maintenance: maintenanceSql(),
        }
  const globalAssignments = new Set(
    contracts.rightsCatalogs
      .filter((catalog) => catalog.level.level === "global")
      .map((catalog) => catalog.assignments.objectId)
  )
  const units: SqlUnit[] = []
  for (const { table, main, key } of effectsTables(physical)) {
    const rights = rightsById.get(table.origin.objectId)
    if (rights === undefined || !writesByCommandContract(rights)) continue
    const unit = (
      sql: string,
      requires?: readonly CreationNode[]
    ): SqlUnit => ({
      ...generatedUnit(sql, table.schema, parse),
      ownerObjectId: table.origin.objectId,
      module,
      generator: "effects",
      ...(requires === undefined ? {} : { requires }),
    })
    const fn = effectsFunctionName(table)
    const names = effectsTriggerNames(table)
    const section = table.origin.tabularSectionId !== undefined
    const membership = contracts.membership.find(
      (entry) => entry.objectId === table.origin.objectId
    )
    const users = contracts.users?.objectId === table.origin.objectId
    // Видалення учасника відкрите лише на довіднику членства виду з
    // запрошеннями (спека запрошень §4) — те саме рішення, що й ядро `delete`.
    const invitations =
      membership !== undefined &&
      scopeKinds.some(
        (kind) => kind.invitations?.membership === table.origin.objectId
      )
    // Маркер кореня — лише основній таблиці кореня виду, що має
    // творця: вид оператора створює корінь без гранту.
    const markerKind = section
      ? undefined
      : scopeKinds.find(
          (kind) =>
            "objectId" in kind.root &&
            kind.root.objectId === table.origin.objectId &&
            kind.rootCreator !== undefined
        )?.id
    // Правило рівня — на кожному рядку глобальних «Призначень ролей»: з
    // контейнером і без (спека М9 §5.2).
    const levelRule =
      !section &&
      service !== undefined &&
      globalAssignments.has(table.origin.objectId)
    const rules =
      service === undefined || section
        ? undefined
        : membership !== undefined
          ? serviceMembershipRule(service, membership, rights.kindLabel)
          : levelRule
            ? serviceLevelRule(service, table, attributeCase)
            : undefined
    const body = section
      ? sectionBody(rights, table, main, key, attributeCase)
      : mainBody(
          rights,
          table,
          key,
          attributeCase,
          membership,
          invitations,
          users,
          markerKind,
          rules
        )
    const requires: CreationNode[] = section
      ? [{ type: "table", schema: main.schema, name: main.name }, current]
      : [current]
    if (!section && membership !== undefined) {
      requires.push(
        { type: "table", schema: table.schema, name: table.name },
        currentUser
      )
    }
    if (markerKind !== undefined) {
      requires.push({ type: "table", ...ROOT_MARKER_TABLE })
      if (membership === undefined) requires.push(currentUser)
    }
    // Тіла plpgsql граф не читає: таблиці правил службових користувачів —
    // явні ребра.
    if (rules !== undefined && service !== undefined) {
      requires.push({ type: "table", ...service.users.table })
      if (service.factTable)
        requires.push({ type: "table", ...SERVICE_USERS_TABLE })
    }
    const execute = `FOR EACH ROW EXECUTE FUNCTION ${relation(fn)}();`
    // Зміна автора — зміна рядка (`docs/architecture/write-core.md` «Авторство
    // й порядок `BEFORE`-тригерів»): без `watched` зміна лише `created_by_id`
    // на таблиці з копією за `createdBy` не дійшла б до перевірки незмінності.
    const content = contentChangeCondition(
      table,
      attributeCase,
      authorTableColumns(table, attributeCase)
    )
    // `SECURITY DEFINER` (`docs/architecture/rights.md` «Політики запису й ядро
    // команди»): повз RLS функція читає лише існування власника рядка ТЧ, а в
    // запит віддає лише `NULL` чи відмову — як функції носіїв.
    // `row_security = off`: власник функції під RLS дав би гучну помилку
    // замість тихого «власника немає».
    units.push(
      unit(definerTrigger(fn, body, { rowSecurity: "off" }), requires),
      ...executeGrants(`${relation(fn)}()`, []).map((sql) => unit(sql)),
      ...(content === undefined
        ? [
            unit(
              `CREATE TRIGGER ${q(names.all)} AFTER INSERT OR UPDATE OR DELETE ON ${relation(table)} ${execute}`
            ),
          ]
        : [
            unit(
              `CREATE TRIGGER ${q(names.all)} AFTER INSERT OR DELETE ON ${relation(table)} ${execute}`
            ),
            unit(
              `CREATE TRIGGER ${q(names.update)} AFTER UPDATE ON ${relation(table)} FOR EACH ROW WHEN (${content}) EXECUTE FUNCTION ${relation(fn)}();`
            ),
          ])
    )
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Відмова тригера (`docs/architecture/rights.md` «Політики запису й ядро
 * команди»): без даних рядка.
 */
function refuse(table: PhysicalTable, column?: string): string {
  return refuseColumn(table.name, column)
}

function refuseColumn(table: string, column?: string): string {
  return (
    `RAISE EXCEPTION USING ERRCODE = '${COMMAND_CORE_ERRORS.forbidden.errcode}', MESSAGE = '${COMMAND_CORE_ERRORS.forbidden.message}', DETAIL = '${COMMAND_CORE_ERRORS.forbidden.effect}', TABLE = ${sqlLiteral(table)}` +
    (column === undefined ? "" : `, COLUMN = ${sqlLiteral(column)}`) +
    ";"
  )
}

const indent = (lines: readonly string[], depth = 1) =>
  lines.map((line) => `${"  ".repeat(depth)}${line}`)

/** Початок тіла: контекст і ранній вихід без нього. */
function contextLines(): string[] {
  return [...contextRead(), ...contextExit()]
}

function contextRead(): string[] {
  return [
    `SELECT c.action, c.object, c.root INTO v_action, v_object, v_root FROM ${relation(COMMAND_FUNCTIONS.current)}() AS c;`,
  ]
}

function contextExit(): string[] {
  return [
    // Без контексту пише не команда: запис ролі команд без нього вже
    // відхилив запобіжник контексту (`docs/architecture/rights.md` «Політики
    // запису й ядро команди»), а ролі поза RLS (міграції, механіка) ефекти не
    // стосуються. Правила службових користувачів стоять до цього виходу
    // (`ServiceRule`).
    "IF v_action IS NULL THEN",
    "  RETURN NULL;",
    "END IF;",
  ]
}

/** Що правилам службових користувачів дає проєкт. */
interface ServiceRules {
  users: UsersContract
  /** Чи є таблиця факту рівня (`hasServiceUsersTable`). */
  factTable: boolean
  /** Вираз режиму обслуговування — єдиний виняток правил. */
  maintenance: string
}

/**
 * Правило службових користувачів тригера ефектів: рядки до виходу без
 * контексту (діють і поза командою, крім режиму обслуговування), змінні й
 * умова, яку `membershipChecks` знімає зі своєї відмови (провізія).
 */
interface ServiceRule {
  lines: string[]
  declarations: string[]
  /** Умова винятку провізії для `membershipChecks`. */
  provision?: string
  /**
   * Незмінні колонки судяться до правила (під командою): перенесення рядка в
   * інший скоуп відмовляє кодом незмінності, а поза командою — правилом.
   */
  immutableFirst?: boolean
}

/**
 * Правило членства (спека М9 §5.2, `docs/architecture/rights-administration.md`
 * «Ролі, дельти й рядки членства») — єдиний власник інваріанта «службовий
 * користувач стоїть лише в рядку своєї провізії». Кожна вставка й зміна рядка
 * зі службовим користувачем — хоч би що змінилося й хоч би який контекст —
 * мусить мати рядок факту з цим видом скоупу, скоупом і рядком
 * (`serviceLevelFilter`, той самий предикат, що в правилі рівня й фільтрі
 * джерел): так і перенесення рядка в інший скоуп, і заповнення чужого рядка —
 * `effect`. Вхід службового користувача в колонку (вставка чи зміна
 * користувача) — лише провізією: контекст `provisionPrincipal` цього довідника
 * з коренем — цим рядком, заповнення порожнього рядка. Факт пише лише
 * `simetra.principal_provision`, тож підроблений контекст під роллю команд
 * нічого не відкриває. Перевірка за `current_user` не годиться: тригер —
 * `SECURITY DEFINER`. Виняток — лише режим обслуговування.
 */
function serviceMembershipRule(
  service: ServiceRules,
  membership: MembershipContract,
  label: string
): ServiceRule {
  const user = q(membership.userColumn)
  const key = q(membership.keyColumn)
  const isService = isServiceUserSql(service.users, `NEW.${user}`)
  const atFact = serviceLevelFilter(
    service.users,
    service.factTable,
    `NEW.${user}`,
    {
      scopeKindId: `${sqlLiteral(membership.scopeKindId)}::uuid`,
      scope: `NEW.${q(membership.scopeColumn)}`,
      member: `NEW.${key}`,
    }
  )!
  const refusal = `  ${refuseColumn(membership.table.name, membership.userColumn)}`
  return {
    declarations: ["  v_provision boolean;"],
    lines: [
      // `coalesce`: без контексту умова — `NULL`, і `NOT v_provision` не
      // відмовив би. Провізія лише заповнює порожній рядок службовим
      // користувачем: непорожній користувач незмінний і під нею, а людину
      // провізія не заповнює.
      `v_provision := coalesce(TG_OP = 'UPDATE' AND OLD.${user} IS NULL AND v_action = ${sqlLiteral(provisionPrincipalMemberAction.name)} AND v_object = ${sqlLiteral(label)} AND v_root = NEW.${key} AND ${isService}, false);`,
      `IF TG_OP <> 'DELETE' AND NOT (${service.maintenance}) AND NOT ${atFact} THEN`,
      refusal,
      "END IF;",
      `IF TG_OP <> 'DELETE' AND NEW.${user} IS NOT NULL AND OLD.${user} IS DISTINCT FROM NEW.${user} AND NOT v_provision AND NOT (${service.maintenance}) AND ${isService} THEN`,
      refusal,
      "END IF;",
    ],
    provision: "v_provision",
    immutableFirst: true,
  }
}

/**
 * Правило рівня (спека М9 §5.2): суб'єкт рядка глобальних «Призначень ролей» —
 * службовий користувач лише глобального рівня провізії; рівень скоупу чи
 * відсутній факт (fail-closed) — `effect` на вставці й зміні.
 */
function serviceLevelRule(
  service: ServiceRules,
  table: PhysicalTable,
  attributeCase: AttributeCase
): ServiceRule {
  const subject = standardColumn(
    table,
    RIGHTS_COLUMNS.subject,
    attributeCase
  ).name
  const allowed = serviceLevelFilter(
    service.users,
    service.factTable,
    `NEW.${q(subject)}`,
    GLOBAL_SERVICE_LEVEL
  )!
  return {
    declarations: [],
    lines: [
      `IF TG_OP <> 'DELETE' AND NOT (${service.maintenance}) AND NOT ${allowed} THEN`,
      `  ${refuseColumn(table.name, subject)}`,
      "END IF;",
    ],
  }
}

/**
 * Рядок належить кореню команди: його ключ (у ТЧ — власник) у старій чи
 * новій версії рядка дорівнює кореню контексту. `OLD` на вставці й `NEW` на
 * видаленні — `NULL`, тож одна умова діє на всі події.
 */
function notRoot(label: string, key: string): string {
  return `v_object <> ${sqlLiteral(label)} OR NOT coalesce(OLD.${q(key)} = v_root OR NEW.${q(key)} = v_root, false)`
}

/**
 * Перевірки оновлення під дією: жодна змістова колонка поза шапкою дії не
 * змінилася (ключ тримають тригери ключа), колонка переходу змінюється лише у
 * своєму напрямку (`docs/architecture/rights.md` «Політики запису й ядро
 * команди»), а пов'язана колонка після дії має своє значення (Р-D1-10).
 */
function updateChecks(
  action: RightsAction,
  table: PhysicalTable,
  compared: readonly string[]
): string[] {
  const header = new Set(action.effects.header)
  const lines = compared
    .filter((column) => !header.has(column))
    .flatMap((column) => [
      `IF OLD.${q(column)} IS DISTINCT FROM NEW.${q(column)} THEN`,
      `  ${refuse(table, column)}`,
      "END IF;",
    ])
  const transition = action.transition
  if (transition !== undefined) {
    const c = q(transition.column)
    const wrong = [
      ...(transition.from === undefined
        ? []
        : [`OLD.${c} IS DISTINCT FROM ${sqlLiteral(transition.from)}`]),
      ...(transition.to === undefined
        ? []
        : [`NEW.${c} IS DISTINCT FROM ${sqlLiteral(transition.to)}`]),
    ]
    if (wrong.length > 0) {
      lines.push(
        `IF OLD.${c} IS DISTINCT FROM NEW.${c} AND (${wrong.join(" OR ")}) THEN`,
        `  ${refuse(table, transition.column)}`,
        "END IF;"
      )
    }
  }
  // Без умови на зміну колонки: інакше пройшли б позначка, що лишила
  // `published = true` як було, і `publish`, який позначки не змінює, — обидві
  // з опублікованим позначеним рядком.
  const coupled = action.coupled
  if (coupled !== undefined) {
    lines.push(
      `IF NEW.${q(coupled.column)} IS DISTINCT FROM ${sqlLiteral(coupled.value)} THEN`,
      `  ${refuse(table, coupled.column)}`,
      "END IF;"
    )
  }
  return ["IF TG_OP = 'UPDATE' THEN", ...indent(lines), "END IF;"]
}

/** `ELSIF`-ланцюг за дією контексту; невідома дія — відмова. */
function actionChain(
  rights: TableRightsContract,
  table: PhysicalTable,
  branch: (action: RightsAction) => string[]
): string[] {
  const lines: string[] = []
  rights.actions
    .filter((action) => action.effects.dml.length > 0)
    .forEach((action, i) => {
      lines.push(
        `${i === 0 ? "IF" : "ELSIF"} v_action = ${sqlLiteral(action.action)} THEN`,
        ...indent(branch(action))
      )
    })
  lines.push("ELSE", `  ${refuse(table)}`, "END IF;")
  return lines
}

/** Колонка автора рядка — з реєстру, як і в тригера авторства. */
const CREATED_BY = authorColumns().find((c) => c.logicalName === "createdBy")!

/**
 * Незмінні колонки таблиці (`docs/architecture/rights.md` «Політики запису й
 * ядро команди») — за будь-якої дії й для будь-якого рядка: колонка власника ТЧ
 * `owner` (рядок ТЧ належить своєму документу так само, як корінь — своєму
 * `ref`: перенесення рядка до іншого власника не є ефектом дії над коренем, а
 * законного шляху, що її змінює, немає — ключ кореня незмінний, тож каскаду FK
 * на неї не буває), і колонка скоупу (перенесення між тенантами — не правка
 * змісту; складені FK скоупу ТЧ і копій однаково не дали б зробити його
 * цілісно), автор рядка й платформні поля «Користувачів». Ключ `ref` тут не
 * перевіряється: його незмінність для будь-якого автора, і поза командою,
 * тримають тригери ключа (`key-units.ts`,
 * `docs/architecture/rights-administration.md` «Ролі, дельти й рядки
 * членства»). Порядок — колонок таблиці.
 */
function immutableColumns(
  table: PhysicalTable,
  owner: string | undefined,
  attributeCase: AttributeCase,
  users = false
): string[] {
  // `origin.standard` несе ім'я в стилі проєкту (`user_kind` у snake_case).
  const standard = new Set([
    // Автор рядка незмінний (`docs/architecture/rights.md` «Політики запису й
    // ядро команди»): під командою його примушує тригер авторства лише на
    // вставці, а оновлення не переписує історії.
    standardLogicalName(CREATED_BY, attributeCase),
    // Платформні поля «Користувачів», яких команда не змінює
    // (`docs/architecture/rights-administration.md` «Ролі, дельти й рядки
    // членства»), — з реєстру, а не переліком імен.
    ...(users
      ? userPlatformColumns().map((def) =>
          standardLogicalName(def, attributeCase)
        )
      : []),
  ])
  return table.columns
    .filter(
      (c) =>
        c.name === owner ||
        c.origin.scopeKindId !== undefined ||
        standard.has(c.origin.standard ?? "")
    )
    .map((c) => c.name)
}

/**
 * Зміна незмінної колонки — відмова. Лише на `UPDATE`: на вставці `OLD`
 * немає, і новий рядок під `create` чи рядок ТЧ свій скоуп лише отримує.
 */
function immutableChecks(table: PhysicalTable, columns: readonly string[]) {
  return columns.flatMap((column) => [
    `IF TG_OP = 'UPDATE' AND OLD.${q(column)} IS DISTINCT FROM NEW.${q(column)} THEN`,
    `  ${refuse(table, column)}`,
    "END IF;",
  ])
}

/**
 * Основна таблиця (`docs/architecture/rights.md` «Політики запису й ядро
 * команди»). Незмінні колонки перевіряються раз до гілок дій, тож у порівняння
 * шапки не входять. Вставка будь-якого рядка ставить колонки переходів у
 * значення за замовчуванням. Некореневий рядок (інший об'єкт контексту чи інший
 * рядок) — за ефектами природної дії свого DML, а не вихід: інакше команда над
 * A змінювала б колонки переходів B. Кореневий — DML і шапка дії контексту.
 */
function mainBody(
  rights: TableRightsContract,
  table: PhysicalTable,
  key: string,
  attributeCase: AttributeCase,
  membership: MembershipContract | undefined,
  invitations: boolean,
  users: boolean,
  markerKind: string | undefined,
  service: ServiceRule | undefined
): string {
  const immutable = immutableColumns(table, undefined, attributeCase, users)
  // Ключ поза порівнянням: його зміну відхиляє тригер ключа раніше.
  const compared = contentColumns(table, attributeCase)
    .map((c) => c.name)
    .filter((name) => name !== key && !immutable.includes(name))
  const natural = (dml: Dml) =>
    rights.actions.find((action) => action.natural.includes(dml))
  const naturalUpdate = natural("update")
  const missing = DMLS.filter((dml) => natural(dml) === undefined)
  const lines = [
    ...contextRead(),
    ...(service?.immutableFirst === true
      ? [
          "IF v_action IS NOT NULL THEN",
          ...indent(immutableChecks(table, immutable)),
          "END IF;",
        ]
      : []),
    ...(service?.lines ?? []),
    ...contextExit(),
    ...(service?.immutableFirst === true
      ? []
      : immutableChecks(table, immutable)),
    ...membershipChecks(table, membership, invitations, service?.provision),
    ...rights.transitions.flatMap(({ column, default: value }) => [
      `IF TG_OP = 'INSERT' AND NEW.${q(column)} IS DISTINCT FROM ${value} THEN`,
      `  ${refuse(table, column)}`,
      "END IF;",
    ]),
    `IF ${notRoot(rights.kindLabel, key)} THEN`,
    // DML без природної дії «решти» не має (`docs/architecture/rights.md`
    // «Політики запису й ядро команди»): відмова й тут.
    ...indent(
      missing.length === 0
        ? []
        : [
            `IF TG_OP IN (${ops(missing)}) THEN`,
            `  ${refuse(table)}`,
            "END IF;",
          ]
    ),
    ...indent(
      naturalUpdate === undefined
        ? []
        : updateChecks(naturalUpdate, table, compared)
    ),
    "  RETURN NULL;",
    "END IF;",
    ...actionChain(rights, table, (action) => [
      ...(action.effects.dml.length === DMLS.length
        ? []
        : [
            `IF TG_OP NOT IN (${ops(action.effects.dml)}) THEN`,
            `  ${refuse(table)}`,
            "END IF;",
          ]),
      ...(action.effects.dml.includes("update")
        ? updateChecks(action, table, compared)
        : []),
      // Вставка кореня під `create` ставить маркер, який мусить спожити
      // функція гранту творцю в цій транзакції
      // (`docs/architecture/rights-administration.md` «Функція гранту»).
      ...(markerKind !== undefined && action.action === "create"
        ? [
            "IF TG_OP = 'INSERT' THEN",
            `  INSERT INTO ${relation(ROOT_MARKER_TABLE)} (xid, scope_kind_id, root, actor) VALUES (txid_current(), ${sqlLiteral(markerKind)}::uuid, NEW.${q(key)}, ${relation(CURRENT_USER_FUNCTION)}());`,
            "END IF;",
          ]
        : []),
    ]),
    "RETURN NULL;",
  ]
  return [
    "DECLARE",
    ...declarations(),
    ...(service?.declarations ?? []),
    "BEGIN",
    ...indent(lines),
    "END",
  ].join("\n")
}

/**
 * Правила колонки користувача членства під командою
 * (`docs/architecture/rights-administration.md` «Ролі, дельти й рядки
 * членства», спека запрошень §3, §4). Самоприйняття не може перепризначити
 * чинного учасника чи обійти унікальність членства. Вставка — з порожнім
 * користувачем чи з актором: інакше адміністратор, що ділить із людиною інший
 * тенант, додав би її за id без згоди; творець тенанта вставляє себе, а решту
 * приводить лише запрошення чи режим обслуговування (поза командою тригер
 * виходить раніше). На виді з запрошеннями `delete` скасовує лише запрошення:
 * рядок із користувачем — чинний учасник, і його видалення під командою обійшло
 * б вихід із членства.
 */
function membershipChecks(
  table: PhysicalTable,
  membership: MembershipContract | undefined,
  invitations: boolean,
  provision: string | undefined
): string[] {
  if (membership === undefined) return []
  const user = q(membership.userColumn)
  const scope = q(membership.scopeColumn)
  const key = q(membership.keyColumn)
  return [
    `IF TG_OP = 'INSERT' AND NEW.${user} IS DISTINCT FROM ${CURRENT_USER} AND NEW.${user} IS NOT NULL THEN`,
    `  ${refuse(table, membership.userColumn)}`,
    "END IF;",
    `IF TG_OP = 'UPDATE' AND OLD.${user} IS DISTINCT FROM NEW.${user}${provision === undefined ? "" : ` AND NOT ${provision}`} AND (OLD.${user} IS NOT NULL OR NEW.${user} IS DISTINCT FROM ${CURRENT_USER} OR EXISTS (SELECT 1 FROM ${relation(table)} AS member WHERE member.${scope} = NEW.${scope} AND member.${user} = NEW.${user} AND member.${key} <> NEW.${key})) THEN`,
    `  ${refuse(table, membership.userColumn)}`,
    "END IF;",
    ...(invitations
      ? [
          `IF TG_OP = 'DELETE' AND OLD.${user} IS NOT NULL THEN`,
          `  ${refuse(table, membership.userColumn)}`,
          "END IF;",
        ]
      : []),
  ]
}

/**
 * DML рядка ТЧ, який дозволяє дія над власником (`docs/architecture/rights.md`
 * «Політики запису й ядро команди»): без `tabularSections` — жодного; вставка —
 * коли дія вставляє чи оновлює власника; оновлення й видалення — лише коли
 * оновлює (`create` над наявним коренем не змінює й не видаляє його рядків).
 */
function sectionDml(action: RightsAction): Dml[] {
  if (!action.effects.tabularSections) return []
  const { dml } = action.effects
  if (dml.includes("update")) return [...DMLS]
  return dml.includes("insert") ? ["insert"] : []
}

function sectionCheck(
  action: RightsAction | undefined,
  table: PhysicalTable
): string[] {
  const allowed = action === undefined ? [] : sectionDml(action)
  if (allowed.length === DMLS.length) return []
  if (allowed.length === 0) return [refuse(table)]
  return [
    `IF TG_OP NOT IN (${ops(allowed)}) THEN`,
    `  ${refuse(table)}`,
    "END IF;",
  ]
}

/**
 * ТЧ (`docs/architecture/rights.md` «Політики запису й ядро команди»): рядок
 * кореня — коли власник рядка є коренем контексту; дозволений DML — за дією над
 * власником (`sectionDml`), а некореневий рядок — за природною дією ТЧ
 * (`update` власника). Видалення рядка, власника якого вже немає, — каскад FK:
 * він іде після видалення власника, а те перевірив тригер власника; без цього
 * винятку видалення документа з рядками впало б на тригері ТЧ. Окремий рядок
 * живого документа під дією без `tabularSections` не видаляється.
 */
function sectionBody(
  rights: TableRightsContract,
  table: PhysicalTable,
  main: PhysicalTable,
  key: string,
  attributeCase: AttributeCase
): string {
  const fk = fieldForeignKey(table, key)
  if (fk === undefined) {
    throw new Error(
      `internal: tabular section ${table.schema}.${table.name} has no owner link`
    )
  }
  // Пари FK власника в його порядку: у ТЧ кореня скоупу — одна, за `parent_id`.
  const owner = fk.columns
    .map((local, i) => `${q(fk.references.columns[i]!)} = OLD.${q(local)}`)
    .join(" AND ")
  const natural = rights.actions.find((action) =>
    action.natural.includes("update")
  )
  const lines = [
    ...contextLines(),
    ...immutableChecks(table, immutableColumns(table, key, attributeCase)),
    `IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM ${relation(main)} WHERE ${owner}) THEN`,
    "  RETURN NULL;",
    "END IF;",
    `IF ${notRoot(rights.kindLabel, key)} THEN`,
    ...indent(sectionCheck(natural, table)),
    "  RETURN NULL;",
    "END IF;",
    ...actionChain(rights, table, (action) => sectionCheck(action, table)),
    "RETURN NULL;",
  ]
  return ["DECLARE", ...declarations(), "BEGIN", ...indent(lines), "END"].join(
    "\n"
  )
}

function declarations(): string[] {
  return ["  v_action text;", "  v_object text;", "  v_root uuid;"]
}
