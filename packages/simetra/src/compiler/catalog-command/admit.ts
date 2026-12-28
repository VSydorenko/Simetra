import {
  keyColumn,
  quoteIdent,
  type ObjectTable,
  type PhysicalSnapshot,
} from "simetra/model"
import { tenantBoundary } from "../access-units"
import {
  mainTableOf,
  qualified,
  tableRights,
  type RightsContract,
  type TableRightsContract,
} from "../contracts"
import { compareStrings } from "../diagnostics"
import { dollarTag } from "../movement-functions"
import { ACT_CLAIM_SQL, CURRENT_PIN } from "../platform/names"
import { LOCALS, ifThen, indent, local } from "../plpgsql-text"
import { hasRightsFunctions, param } from "../rights/functions"
import {
  renderGrantOver,
  rowFreeContainerGrants,
  rowFreeGrants,
} from "../rights/predicates"
import {
  ROW,
  rowConditions,
  type RowConditionInput,
} from "../rights/require-units"
import { executeGrants } from "../sql/execute-grants"
import type { SqlParser } from "../sql/parse"
import type { PlpgsqlParser } from "../sql/plpgsql"
import { generatedUnit, type SqlUnit } from "../sql/units"
import { styleFreeColumn } from "../standard-column"
import { sqlLiteral } from "../stages/model"
import type { CatalogCommandContract } from "./contracts"
import { bodyRequires, noRight } from "./units"

const q = quoteIdent

/** Псевдонім рядка контейнера в умові створення. */
const CONTAINER = "c"
const ACTION = "$1"
const ID = "$2"
const SCOPE = "p_scope"
const ALLOWED = "v_allowed"

export interface AdmitInput {
  catalogCommands: readonly CatalogCommandContract[]
  contracts: RowConditionInput["contracts"] & {
    rights: readonly RightsContract[]
  }
  physical: PhysicalSnapshot
  /** Чи має проєкт читач закріплення скоупу (`CatalogCommandInput.pinReader`). */
  pinReader: boolean
  module: string
  /** Одиниці інших генераторів: функції, які кличе тіло, — ребра `requires`. */
  units: readonly Pick<SqlUnit, "class" | "identity">[]
  parse: SqlParser
  plpgsql: PlpgsqlParser
}

/**
 * Генератор `<t>_admit(p_action, p_id, p_scope)`: чи має людина право, до
 * першого рядка коду застосунку. Функція нічого не пише, не замикає й контексту
 * команди не читає, тож працює і в транзакції лише для читання; остаточний суд
 * лишається в ядра.
 *
 * Дія — назва операції, а право — те, яким її судить ядро (`actions` контракту):
 * «Призначення ролей» створюють під `administerRights`.
 *
 * `SECURITY INVOKER`: рядок і контейнер шукають під політиками ролі команд, тож
 * чужий і неіснуючий не розрізнити. `EXECUTE` — лише ролі команд: роль запиту
 * дістала б оракул права поза командою.
 */
export function buildAdmitUnits(input: AdmitInput): SqlUnit[] {
  if (!hasRightsFunctions(input.contracts)) return []
  const rightsById = new Map(
    tableRights(input.contracts.rights).map((r) => [r.objectId, r])
  )
  return input.catalogCommands
    .flatMap((contract) => {
      const fn = contract.functions.admit
      const rights = must(
        rightsById.get(contract.objectId),
        `rights of ${contract.kindLabel}`
      )
      const sql = admitFunction(contract, rights, input)
      const unit = (text: string, requires?: SqlUnit["requires"]): SqlUnit => ({
        ...generatedUnit(text, fn.schema, input.parse),
        ownerObjectId: contract.objectId,
        module: input.module,
        generator: "catalogCommand",
        ...(requires === undefined ? {} : { requires }),
      })
      return [
        unit(sql, bodyRequires(sql, input)),
        ...executeGrants(`${qualified(fn)}(text, uuid, uuid)`, ["command"]).map(
          (grant) => unit(grant)
        ),
      ]
    })
    .sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Відмову дає одне місце: невідома дія, `NULL`, дія, якої об'єкт не має, немає
 * рядка, немає скоупу й немає права лишають змінну не `true`. `STABLE` — бо
 * запис у тілі тоді відхиляє сам Postgres.
 */
function admitFunction(
  contract: CatalogCommandContract,
  rights: TableRightsContract,
  input: AdmitInput
): string {
  const fn = contract.functions.admit
  const access = input.contracts.access.find(
    (a) =>
      a.table.schema === contract.table.schema &&
      a.table.name === contract.table.name
  )
  const { create, createRoot, update } = contract.actions
  const row = (action: string) =>
    `EXISTS (SELECT 1 FROM ${qualified(contract.table)} ${ROW} WHERE ${[
      `${ROW}.${q(contract.key)} = ${ID}`,
      ...rowConditions(rights, action, input),
    ].join(" AND ")})`
  const creation =
    create !== undefined
      ? createCondition(contract, rights, create, access?.scope, input)
      : createRoot !== undefined
        ? rootCondition(contract, rights, createRoot, input)
        : undefined
  const branch = (action: string, condition: string) =>
    ifThen(`${ACTION} = ${sqlLiteral(action)}`, [`${ALLOWED} := ${condition};`])
  const body = [
    `<<${LOCALS}>>`,
    "DECLARE",
    `  ${ALLOWED} boolean;`,
    "BEGIN",
    ...indent([
      // Наявний рядок сховала б і політика, а створення рядка не має.
      ...(access?.closedToAct === true ? ifThen(ACT_CLAIM_SQL, [noRight]) : []),
      ...(creation === undefined ? [] : branch("create", creation)),
      ...branch("update", row(update)),
      ...(rights.actions.some((a) => a.action === "read")
        ? branch("read", row("read"))
        : []),
      ...ifThen(`(${local(ALLOWED)}) IS NOT TRUE`, [noRight]),
    ]),
    "END",
  ].join("\n")
  const tag = dollarTag(body)
  return (
    `CREATE OR REPLACE FUNCTION ${qualified(fn)}(p_action text, p_id uuid, ${SCOPE} uuid)\n` +
    `RETURNS void\n` +
    `LANGUAGE plpgsql STABLE SECURITY INVOKER\n` +
    `SET search_path = ''\n` +
    `AS ${tag}\n${body}\n${tag};`
  )
}

/**
 * Право створити в скоупі хоч в одному обсязі. Значень рядка ще немає, тож
 * обсяги `own` і виміру тут досить, а точно їх судить ядро над рядком.
 */
function createCondition(
  contract: CatalogCommandContract,
  rights: TableRightsContract,
  action: string,
  scope: Parameters<typeof tenantBoundary>[0] | undefined,
  input: AdmitInput
): string {
  const parameter = q(contract.functions.admit.name)
  const held = [
    ...rowFreeGrants(rights, action, contract.table, "insert").map((grant) =>
      renderGrantOver(grant, SCOPE, parameter)
    ),
    ...containerCondition(contract, rights, action, input),
  ]
  return [
    ...(scope === undefined
      ? []
      : [tenantBoundary({ ...scope, carrier: SCOPE }, parameter)]),
    `(${held.map((h) => `(${h})`).join(" OR ")})`,
  ].join(" AND ")
}

/**
 * Право в контейнері: досить одного контейнера цього скоупу. Без звірки скоупу
 * роль на контейнері одного тенанта відкрила б код застосунку в іншому тенанті
 * тієї самої людини.
 */
function containerCondition(
  contract: CatalogCommandContract,
  rights: TableRightsContract,
  action: string,
  input: AdmitInput
): string[] {
  const { binding, scopeKindId } = rights
  if (binding === undefined) return []
  const table: ObjectTable = must(
    mainTableOf(input.physical, binding.containerId),
    `container of ${contract.kindLabel}`
  )
  const key = styleFreeColumn(table, keyColumn(false)).name
  const scope =
    scopeKindId === undefined
      ? undefined
      : table.columns.find((c) => c.origin.scopeKindId === scopeKindId)
  const held = rowFreeContainerGrants(rights, action, contract.table)
    .map((grant) => `(${renderGrantOver(grant, key, CONTAINER)})`)
    .join(" OR ")
  return [
    `EXISTS (SELECT 1 FROM ${qualified(table)} ${CONTAINER} WHERE ${[
      ...(scope === undefined
        ? []
        : [
            `${CONTAINER}.${q(scope.name)} = ${param(contract.functions.admit, SCOPE)}`,
          ]),
      `(${held})`,
    ].join(" AND ")})`,
  ]
}

/**
 * Корінь виду скоупу: нового скоупу ще немає в жодній множині, тож межі тенанта
 * тут немає, а `p_scope` не читають. Закріплений за скоупом актор кореня не
 * створює, як і в ядрі кореня.
 */
function rootCondition(
  contract: CatalogCommandContract,
  rights: TableRightsContract,
  action: string,
  input: AdmitInput
): string {
  return [
    ...(input.pinReader ? [`${CURRENT_PIN} IS NULL`] : []),
    `(${rowFreeGrants(rights, action, contract.table, "insert")
      .map((grant) => `(${renderGrantOver(grant, SCOPE)})`)
      .join(" OR ")})`,
  ].join(" AND ")
}

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`internal: missing ${what}`)
  return value
}
