import { PROVIDER_IDENTITY_SOURCES, type DatabaseProvider } from "simetra/model"
import {
  attribute,
  catalog,
  document,
  metaFiles,
  project,
  uuid,
} from "../helpers"

/**
 * Регістри «Підсумки»: документи-реєстратори `Sale` (вид `org`) і
 * `Payout` (вид `user`), регістр залишків `Stock` з nullable рядком, моментом, байтами, числом без масштабу й масивом
 * рядків у вимірах, оборотний `Sales`, залишків без вимірів `Cash`,
 * залишків над зовнішнім коренем `Wallet` (вид `user` над таблицею
 * користувачів профілю), залишків `Ledger` з вимірами решти типів функції
 * коду (посилання, поліморфне посилання, логічний, UUID, ціле, масив
 * переліку, масив байтів). Вид `org` каскадує видалення кореня; пояс проєкту не
 * UTC — межа місяця залежить від нього. Без файлів прав: підсумки прав не судять.
 */

export const STOCK_ID = uuid(7801)
export const SALES_ID = uuid(7802)
export const CASH_ID = uuid(7803)
export const WALLET_ID = uuid(7804)
export const LEDGER_ID = uuid(7805)
/** Пояс проєкту фікстури: 23:30 UTC 31 січня тут — уже 1 лютого. */
export const K4_TIMEZONE = "Europe/Kyiv"

const SALE = { kind: "Document", name: "Sale" } as const

/** Регістр накопичення фікстури; типовий реєстратор — `Sale`. */
function register(
  id: string,
  name: string,
  overrides: Record<string, unknown>
): Record<string, unknown> {
  return {
    id,
    kind: "AccumulationRegister",
    name,
    physicalName: name.toLowerCase(),
    kindLabel: name.toLowerCase(),
    registerType: "Balance",
    recorderTypes: [SALE],
    resources: [attribute("qty", { type: "Numeric", precision: 15, scale: 3 })],
    ...overrides,
  }
}

/**
 * Рухи документа-реєстратора в регістри фікстури: регістр і документ згодні в
 * обидва боки (`registerMovements` ↔ `recorderTypes`). Рух постійний і не
 * читає таблиць регістрів — тести цієї фікстури пишуть рухи напряму.
 */
function movementsInto(
  ...registers: { name: string; turnover?: true }[]
): Record<string, unknown> {
  return {
    registerMovements: registers.map(({ name }) => ({
      kind: "AccumulationRegister",
      name,
    })),
    posting: {
      movements: registers.map(({ name, turnover }) => ({
        register: { kind: "AccumulationRegister", name },
        source: "document",
        ...(turnover === true ? {} : { movementType: "Receipt" }),
        fields: { qty: "1" },
      })),
    },
  }
}

/** Скоуплений проєкт регістрів на профілі `provider`. */
export function registersK4(
  provider: DatabaseProvider = "postgres"
): Map<string, string> {
  const users = PROVIDER_IDENTITY_SOURCES[provider]
  return metaFiles({
    "project.meta.json": project({
      database: { provider },
      timezone: K4_TIMEZONE,
      scopeKinds: [
        {
          id: uuid(7810),
          name: "org",
          physicalName: "org_id",
          root: { object: { kind: "Catalog", name: "Organization" } },
          setFunction: { name: "org_ids" },
          onRootDelete: "cascade",
        },
        {
          id: uuid(7811),
          name: "user",
          physicalName: "user_id",
          root: {
            external: {
              schema: users.table.schema,
              table: users.table.name,
              column: users.keyColumn,
            },
          },
          setFunction: { name: "user_ids" },
        },
      ],
    }),
    "catalogs/Organization/Organization.meta.json": catalog("Organization", {
      scope: "org",
    }),
    // Реєстратори без автонумерації: тести цієї фікстури судять замки
    // підсумків, а не нумерацію. Автонумерований документ тримає рядок
    // лічильника до `COMMIT`, тож паралельні сесії стали б у чергу ще на
    // створенні реєстратора (`docs/architecture/numbering.md` «Порядок замків»).
    "documents/Sale/Sale.meta.json": document("Sale", {
      scope: "org",
      numbering: { autonumber: false },
      ...movementsInto(
        { name: "Stock" },
        { name: "Ledger" },
        { name: "Sales", turnover: true },
        { name: "Cash" }
      ),
    }),
    "documents/Payout/Payout.meta.json": document("Payout", {
      scope: "user",
      ...movementsInto({ name: "Wallet" }),
    }),
    "accumulation-registers/Stock/Stock.meta.json": register(
      STOCK_ID,
      "Stock",
      {
        scope: "org",
        dimensions: [
          attribute("label", { type: "String", length: 40 }),
          attribute("at", { type: "DateTime" }),
          attribute("blob", { type: "Bytes" }),
          attribute("amount", { type: "Numeric" }),
          attribute("tags", { type: "Text", array: true }),
        ],
      }
    ),
    "catalogs/Item/Item.meta.json": catalog("Item", { scope: "org" }),
    "catalogs/Warehouse/Warehouse.meta.json": catalog("Warehouse", {
      scope: "org",
    }),
    "enumerations/Color/Color.meta.json": {
      id: uuid(7820),
      kind: "Enumeration",
      name: "Color",
      physicalName: "color",
      scope: "none",
      values: [
        { id: uuid(7821), name: "Red", physicalName: "red" },
        { id: uuid(7822), name: "Blue", physicalName: "blue" },
      ],
    },
    "accumulation-registers/Ledger/Ledger.meta.json": register(
      LEDGER_ID,
      "Ledger",
      {
        scope: "org",
        dimensions: [
          attribute("item", {
            type: "Ref",
            ref: { kind: "Catalog", name: "Item" },
          }),
          attribute("place", {
            type: "Ref",
            allowedTypes: [
              { kind: "Catalog", name: "Item" },
              { kind: "Catalog", name: "Warehouse" },
            ],
          }),
          attribute("flag", { type: "Boolean" }),
          attribute("token", { type: "UUID" }),
          attribute("count", { type: "Integer" }),
          attribute("colors", {
            type: "Ref",
            ref: { kind: "Enumeration", name: "Color" },
            array: true,
          }),
          attribute("chunks", { type: "Bytes", array: true }),
        ],
      }
    ),
    "accumulation-registers/Sales/Sales.meta.json": register(
      SALES_ID,
      "Sales",
      {
        scope: "org",
        registerType: "Turnover",
        dimensions: [attribute("label", { type: "String", length: 40 })],
      }
    ),
    "accumulation-registers/Cash/Cash.meta.json": register(CASH_ID, "Cash", {
      scope: "org",
    }),
    "accumulation-registers/Wallet/Wallet.meta.json": register(
      WALLET_ID,
      "Wallet",
      {
        scope: "user",
        recorderTypes: [{ kind: "Document", name: "Payout" }],
        dimensions: [attribute("label", { type: "String", length: 40 })],
      }
    ),
  })
}

/**
 * Той самий проєкт з правами: повна роль рівня «глобальний» дає документам
 * ядро команд, тож реєстратори — записи каталогу рантайму.
 */
export function registersK4WithRoles(): Map<string, string> {
  const system = (n: number, name: string, role: string) =>
    catalog(name, { id: uuid(n), scope: "none", role })
  return new Map([
    ...registersK4(),
    ...metaFiles({
      "catalogs/Users/Users.meta.json": system(7830, "Users", "users"),
      "catalogs/GlobalRoles/GlobalRoles.meta.json": system(
        7831,
        "GlobalRoles",
        "rightsRoles"
      ),
      "catalogs/GlobalRoleAssignments/GlobalRoleAssignments.meta.json": system(
        7832,
        "GlobalRoleAssignments",
        "roleAssignments"
      ),
      "roles/Administrator/Administrator.meta.json": {
        id: uuid(7833),
        kind: "Role",
        name: "Administrator",
        assignedOn: "global",
        fullAccess: true,
      },
    }),
  ])
}

/**
 * Однотенантний проєкт регістрів: без видів скоупу ключ — лише виміри (`Stock`:
 * рядок і дата), а без вимірів — одинак (`Cash`, функція коду без
 * аргументів).
 */
export function unscopedRegistersK4(
  provider: DatabaseProvider = "postgres"
): Map<string, string> {
  return metaFiles({
    "project.meta.json": project({
      database: { provider },
      timezone: K4_TIMEZONE,
    }),
    "documents/Sale/Sale.meta.json": document(
      "Sale",
      movementsInto({ name: "Stock" }, { name: "Cash" })
    ),
    "accumulation-registers/Stock/Stock.meta.json": register(
      STOCK_ID,
      "Stock",
      {
        dimensions: [
          attribute("label", { type: "String", length: 40 }),
          attribute("day", { type: "Date" }),
        ],
      }
    ),
    "accumulation-registers/Cash/Cash.meta.json": register(CASH_ID, "Cash", {}),
  })
}
