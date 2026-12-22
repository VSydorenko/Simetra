import {
  COMMAND_CORE_ERRORS,
  KIND_REGISTRY,
  MARK_TARGETS_ISOLATION_ERROR,
  deletionMarkColumn,
  quoteIdent,
  type AttributeCase,
  type PhysicalSnapshot,
} from "simetra/model"
import {
  derived,
  qualified,
  type QualifiedName,
  type RightsContract,
} from "../contracts"
import { compareStrings } from "../diagnostics"
import { dollarTag } from "../movement-functions"
import { ifThen, indent, readCommittedOnly } from "../plpgsql-text"
import { hasRightsFunctions, uuidLiteral } from "../rights/functions"
import {
  ROW,
  rightsRefusal,
  rowConditions,
  type RowConditionInput,
} from "../rights/require-units"
import { executeGrants } from "../sql/execute-grants"
import type { SqlParser } from "../sql/parse"
import type { PlpgsqlParser } from "../sql/plpgsql"
import { generatedUnit, type SqlUnit } from "../sql/units"
import { findStandardColumn, standardColumn } from "../standard-column"
import type { ParsedObject } from "../stages/files"
import { sqlLiteral } from "../stages/model"
import type { OwnerGraph } from "../stages/owner-closure"
import type { CatalogCommandContract } from "./contracts"
import { bodyRequires, contextGuard, noRight } from "./units"

const q = quoteIdent
const E = COMMAND_CORE_ERRORS

/** Мітка імені функції переліку: `derived(<таблиця>, <мітка>)`. */
export const MARK_TARGETS_LABEL = "mark_targets"

export interface MarkTargetsInput {
  catalogCommands: readonly CatalogCommandContract[]
  owners: OwnerGraph
  objects: readonly ParsedObject[]
  contracts: RowConditionInput["contracts"] & {
    rights: readonly RightsContract[]
  }
  physical: PhysicalSnapshot
  attributeCase: AttributeCase
  module: string
  /** Одиниці інших генераторів: функції, які кличе тіло, — ребра `requires`. */
  units: readonly Pick<SqlUnit, "class" | "identity">[]
  parse: SqlParser
  plpgsql: PlpgsqlParser
}

/** Довідник замикання в тілі функції. */
interface Member {
  contract: CatalogCommandContract
  /** SQL-літерал id об'єкта: ним рядок обходу називає свою таблицю. */
  object: string
  mark: string
  /** Умови «рядок під власником обходу»: батько й кожен вид власника. */
  under: string[]
  /** Масив ключів цілей; у кореня без ієрархії цілей немає. */
  targets?: string
}

/**
 * Генератор `<t>_mark_targets(p_id, p_mark, p_limit)` (спека поширення позначки
 * §5.2): перелік підлеглих рядків, чию позначку команда ще має змінити.
 * Лише довідники, що мають підлеглі й операцію `markDeletion`.
 *
 * `SECURITY DEFINER` з `row_security = off`: під правами викликача невидимий
 * підлеглий рядок мовчки лишився б без позначки, а не дав відмови. Тож межу
 * тенанта й права тримає лише саме тіло, а `EXECUTE` має тільки роль команд.
 */
export function buildMarkTargetsUnits(input: MarkTargetsInput): SqlUnit[] {
  if (!hasRightsFunctions(input.contracts)) return []
  const kinds = new Map(input.objects.map((o) => [o.id ?? "", o.kind]))
  return input.catalogCommands
    .filter(({ objectId, actions }) => {
      const kind = kinds.get(objectId)
      // Підлеглі бувають лише у виду з власниками: інших граф не знає.
      return (
        actions.markDeletion !== undefined &&
        kind !== undefined &&
        KIND_REGISTRY[kind].ownerKinds !== undefined &&
        input.owners.hasSubordinates(objectId)
      )
    })
    .flatMap((root) => {
      const fn = derived(root.table, MARK_TARGETS_LABEL)
      const sql = markTargetsFunction(root, fn, input)
      const unit = (text: string, requires?: SqlUnit["requires"]): SqlUnit => ({
        ...generatedUnit(text, fn.schema, input.parse),
        ownerObjectId: root.objectId,
        module: input.module,
        generator: "catalogCommand",
        ...(requires === undefined ? {} : { requires }),
      })
      return [
        unit(sql, bodyRequires(sql, input)),
        ...executeGrants(`${qualified(fn)}(uuid, boolean, integer)`, [
          "command",
        ]).map((grant) => unit(grant)),
      ]
    })
    .sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Тіло переліку. Порядок кроків — правило безпеки, а не стиль:
 *
 * - ізоляція й контекст — першими: без них жоден рядок не читається;
 * - право на корінь — до обходу: про підлеглі дізнається лише той, хто має
 *   право на корінь;
 * - право на цілі — до замка: рядок без права функція не замикає, тож відмова
 *   не блокує чужих записів і не чекає на них;
 * - право на цілі — до межі кількості: про межу дізнається лише той, хто має
 *   право на всі цілі, інакше вона видала б, скільки чужих рядків під коренем;
 * - після замка обхід і право — ще раз: поки функція чекала, рядок могли
 *   перенести чи змінити, а право — відкликати.
 *
 * `VOLATILE`, і кожен крок — окремий оператор: лише так оператор після замка
 * бере новий знімок і бачить закомічене за час очікування.
 *
 * Advisory-замків ієрархії тут немає: їх і рядок кореня бере раніше
 * `<t>_mark_deletion` (§5.3).
 */
function markTargetsFunction(
  root: CatalogCommandContract,
  fn: QualifiedName,
  input: MarkTargetsInput
): string {
  const members = membersOf(root, input)
  const targets = members.filter(
    (m): m is Member & { targets: string } => m.targets !== undefined
  )
  const action = must(root.actions.markDeletion, "mark action")
  const judged = targets.flatMap((member) => judge(member, input))
  const statements = [
    ...readCommittedOnly(MARK_TARGETS_ISOLATION_ERROR),
    // 1. Контекст: дія позначки з цим коренем.
    ...contextGuard(sqlLiteral(root.kindLabel), action, "p_id"),
    // 2. Право на корінь з межею тенанта.
    ...ifThen(
      `NOT EXISTS (SELECT 1 FROM ${qualified(root.table)} ${ROW} WHERE ${[
        `${ROW}.${q(root.key)} = p_id`,
        ...rowConditions(rightsOf(root, input), action, input),
      ].join(" AND ")})`,
      [noRight]
    ),
    // 3. Обхід без замків.
    walk(members, false),
    // 4. Право на кожну ціль.
    ...judged,
    // 5. Межа кількості; `NULL` межі — відмова, а не «без межі».
    ...ifThen(
      `(${targets.map((m) => `cardinality(${m.targets})`).join(" + ")} > p_limit) IS NOT FALSE`,
      [rightsRefusal(E.invalid, E.invalid.subordinatesTooMany)]
    ),
    // 6. Замок цілей у порядку довідників проєкту, далі за ключем: сталий
    // порядок не дає двом командам замкнути спільні рядки навхрест. Потім
    // другий обхід і право над замкненими рядками.
    ...targets.map(
      ({ contract, targets: keys }) =>
        `PERFORM 1 FROM ${qualified(contract.table)} ${ROW} WHERE ${ROW}.${q(contract.key)} = ANY (${keys}) ORDER BY ${ROW}.${q(contract.key)} FOR NO KEY UPDATE;`
    ),
    walk(members, true),
    ...judged,
    // 7. Цілі в порядку замків.
    ...targets.map(
      ({ object, targets: keys }) =>
        `RETURN QUERY SELECT ${object}, t.key FROM unnest(${keys}) AS t(key) ORDER BY t.key;`
    ),
    "RETURN;",
  ]
  const body = [
    "DECLARE",
    ...indent(targets.map((m) => `${m.targets} uuid[];`)),
    "BEGIN",
    ...indent(statements),
    "END",
  ].join("\n")
  const tag = dollarTag(body)
  return (
    `CREATE OR REPLACE FUNCTION ${qualified(fn)}(p_id uuid, p_mark boolean, p_limit integer)\n` +
    `RETURNS TABLE(object uuid, key uuid)\n` +
    `LANGUAGE plpgsql VOLATILE SECURITY DEFINER\n` +
    `SET search_path = ''\n` +
    `SET row_security = off\n` +
    `AS ${tag}\n${body}\n${tag};`
  )
}

/** Замикання кореня в порядку проєкту: корінь перший. */
function membersOf(
  root: CatalogCommandContract,
  input: MarkTargetsInput
): Member[] {
  const byObject = new Map(input.catalogCommands.map((c) => [c.objectId, c]))
  const closure = input.owners.closureOf(root.objectId).map((object) => ({
    object,
    // Підлеглий без ядра позначки — помилка моделі
    // (`catalog.subordinate-unmarkable`): мовчазний пропуск лишив би його
    // рядки непозначеними.
    contract: must(byObject.get(object.id ?? ""), `core of ${object.name}`),
  }))
  const ids = new Map(
    closure.map(({ contract }) => [
      qualified(contract.table),
      uuidLiteral(contract.objectId),
    ])
  )
  return closure.map(({ object, contract }, index) => {
    const id = uuidLiteral(contract.objectId)
    const parent = contract.hierarchy?.parent
    const owned = ownerLinks(object, contract, ids, input.attributeCase)
    if (contract !== root && owned.length === 0) {
      throw new Error(`internal: no owner link of ${object.name}`)
    }
    return {
      contract,
      object: id,
      mark: q(
        standardColumn(
          contract.table,
          deletionMarkColumn(),
          input.attributeCase
        ).name
      ),
      under: [
        ...(parent === undefined
          ? []
          : [`w.object = ${id} AND ${ROW}.${q(parent)} = w.id`]),
        ...owned,
      ],
      ...(contract === root && parent === undefined
        ? {}
        : { targets: `v_targets_${index + 1}` }),
    }
  })
}

/**
 * Умови «власник — рядок обходу», по одній на вид власника із замикання.
 * Власника з кількома видами порівнює пара (мітка виду, id): id задає клієнт,
 * тож сам він міг би збігтися з рядком іншого виду.
 */
function ownerLinks(
  object: ParsedObject,
  contract: CatalogCommandContract,
  ids: ReadonlyMap<string, string>,
  attributeCase: AttributeCase
): string[] {
  const def = KIND_REGISTRY[object.kind]
    .standardColumns(object.data, undefined)
    .find((d) => d.ref === "owners")
  // Поліморфний власник — дві колонки з одним `origin`; перша з них уже
  // однозначно називає посилання контракту.
  const column =
    def === undefined
      ? undefined
      : findStandardColumn(contract.table, def, attributeCase)?.name
  if (column === undefined) return []
  const reference = must(
    contract.references.find((r) =>
      r.form === "single"
        ? r.column === column
        : r.typeColumn === column || r.idColumn === column
    ),
    `owner reference of ${object.name}`
  )
  const link = (
    target: { schema: string; name: string },
    condition: string
  ) => {
    const id = ids.get(qualified(target))
    return id === undefined ? [] : [`w.object = ${id} AND ${condition}`]
  }
  if (reference.form === "single") {
    return link(reference.target, `${ROW}.${q(reference.column)} = w.id`)
  }
  return reference.targets.flatMap((t) =>
    link(
      t.table,
      `${ROW}.${q(reference.typeColumn)} = ${sqlLiteral(t.label)} AND ${ROW}.${q(reference.idColumn)} = w.id`
    )
  )
}

/**
 * Обхід униз одним оператором, тож одним знімком. Рекурсія йде крізь рядок з
 * будь-якою позначкою, а відбір за `p_mark` — після неї: інакше позначений
 * окремо рядок сховав би все під собою. `UNION` прибирає рядок, досяжний двома
 * шляхами, і зупиняє обхід на циклі, що вже є в даних. `LATERAL` — бо
 * рекурсивне посилання в запиті може бути лише одне.
 *
 * `locked` — другий обхід: лишаються цілі обох. Рядок, якого перший обхід не
 * бачив, не замкнено, а той, якого не бачить другий, уже не підлеглий.
 */
function walk(members: readonly Member[], locked: boolean): string {
  const [root] = members
  const row = ({ contract, object, mark }: Member, where: string) =>
    `SELECT ${object}, ${ROW}.${q(contract.key)}, ${ROW}.${mark} FROM ${qualified(contract.table)} ${ROW} WHERE ${where}`
  const steps = members.flatMap((m) => m.under.map((where) => row(m, where)))
  const found = members.flatMap((m) =>
    m.targets === undefined
      ? []
      : [
          {
            into: m.targets,
            keys: `ARRAY(SELECT w.id FROM walk w WHERE ${[
              `w.object = ${m.object}`,
              `w.marked IS DISTINCT FROM p_mark`,
              ...(m === root ? ["w.id <> p_id"] : []),
              ...(locked ? [`w.id = ANY (${m.targets})`] : []),
            ].join(" AND ")} ORDER BY w.id)`,
          },
        ]
  )
  return (
    `WITH RECURSIVE walk(object, id, marked) AS (` +
    `${row(root!, `${ROW}.${q(root!.contract.key)} = p_id`)} UNION ` +
    `SELECT n.object, n.id, n.marked FROM walk w CROSS JOIN LATERAL (${steps.join(" UNION ALL ")}) n(object, id, marked)) ` +
    `SELECT ${found.map((f) => f.keys).join(", ")} INTO ${found.map((f) => f.into).join(", ")};`
  )
}

/**
 * Право на кожну ціль довідника: читання й позначка. `IS NOT TRUE`, бо носій
 * `NULL` дає `NULL`, і `NOT (…)` пропустив би такий рядок.
 */
function judge(
  { contract, targets }: Member & { targets: string },
  input: MarkTargetsInput
): string[] {
  const rights = rightsOf(contract, input)
  const allowed = [
    "read",
    must(contract.actions.markDeletion, `mark action of ${contract.kindLabel}`),
  ].flatMap((action) => rowConditions(rights, action, input))
  return ifThen(
    `EXISTS (SELECT 1 FROM ${qualified(contract.table)} ${ROW} WHERE ${ROW}.${q(contract.key)} = ANY (${targets}) AND (${allowed.join(" AND ")}) IS NOT TRUE)`,
    [rightsRefusal(E.forbidden, E.forbidden.subordinate)]
  )
}

const rightsOf = (contract: CatalogCommandContract, input: MarkTargetsInput) =>
  must(
    input.contracts.rights.find((r) => r.objectId === contract.objectId),
    `rights of ${contract.kindLabel}`
  )

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`internal: missing ${what}`)
  return value
}
