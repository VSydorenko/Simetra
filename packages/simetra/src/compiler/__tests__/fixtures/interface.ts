import {
  attribute,
  catalog,
  document,
  metaFiles,
  project,
  uuid,
} from "../helpers"

/**
 * Проєкт з усіма формами даних подання: кожен тип елемента форми, вкладені
 * `and`/`or`/`not`, внески, усі форми команд, список з варіантом, компонент з
 * параметром кожного типу й запитом читання, підсистема з елементом кожного
 * типу. Фізичні імена оголошених елементів відрізняються від логічних. Роль
 * з умовним грантом дає запису `Party` носії прав (`entry.rights`).
 */

const text = (name: string) => ({ uk: `${name} (uk)`, en: `${name} (en)` })
const ref = (kind: string, name: string) => ({ kind, name })
const refTo = (kind: string, name: string) => ({
  type: "Ref",
  ref: ref(kind, name),
})

const ids = <K extends string>(...names: K[]) =>
  Object.fromEntries(
    names.map((name, index) => [name, uuid(8001 + index)])
  ) as Record<K, string>

/** Id елементів моделі й подання: очікування тестів беруть їх звідси. */
export const INTERFACE = ids(
  // Об'єкти
  "Party",
  "Contract",
  "Order",
  "Stage",
  "Users",
  "Administrator",
  "GlobalRoles",
  "GlobalRoleAssignments",
  "PartyPanel",
  "Sales",
  "Reports",
  // Реквізити й ТЧ `Party`
  "fullName",
  "rating",
  "stage",
  "memo",
  "secretContract",
  "contacts",
  "phone",
  // Реквізити `Order`
  "party",
  "subject",
  "amount",
  // Елементи форми, внески, варіант
  "group",
  "nested",
  "tabs",
  "tab",
  "text",
  "relatedList",
  "slot",
  "component",
  "contributedList",
  "contributedComponent",
  "contributedText",
  "variant",
  // Дії й команди
  "approve",
  "archive",
  "approveCommand",
  "printCommand",
  "checkCommand",
  // Роль з умовним грантом: у кінці, щоб не зсувати id решти
  "Manager"
)

const element = (
  name: keyof typeof INTERFACE,
  physicalName: string,
  rest: Record<string, unknown>
) => attribute(name, { id: INTERFACE[name], physicalName, ...rest })

/** Текст причини `removed`: до клієнта не йде. */
export const REMOVED_REASON = "Unmarking is done by support only"

/** Вкладене дерево умов; листи — оголошений реквізит і стандартне поле. */
export const NESTED_CONDITION = {
  and: [
    { attribute: "rating", op: "gt", value: 3 },
    {
      or: [
        { attribute: "description", op: "isNull" },
        { not: { attribute: "rating", op: "in", value: [7, 9] } },
      ],
    },
  ],
}

/** Параметри компонента: кожен тип T0, `Ref` — на об'єкт і на перерахування. */
const PARAMETERS = {
  uuid: { type: "UUID" },
  string: { type: "String", length: 20, defaultValue: "abc" },
  text: { type: "Text" },
  integer: { type: "Integer", required: true, defaultValue: 5 },
  smallInt: { type: "SmallInt" },
  bigInt: { type: "BigInt" },
  numeric: { type: "Numeric", precision: 10, scale: 2 },
  boolean: { type: "Boolean", defaultValue: false },
  date: { type: "Date" },
  dateTime: { type: "DateTime", defaultValue: null },
  bytes: { type: "Bytes" },
  json: { type: "Json" },
  richText: { type: "RichText" },
  party: refTo("Catalog", "Party"),
  stage: { ...refTo("Enumeration", "Stage"), defaultValue: "Done" },
}

const presentation = {
  icon: "users",
  singularTitle: text("singular"),
  form: {
    arrangement: "tabs",
    threshold: 6,
    customizable: false,
    elements: [
      {
        type: "group",
        id: INTERFACE.group,
        title: text("group"),
        collapsible: true,
        children: [
          {
            type: "field",
            attribute: "fullName",
            pinned: true,
            editor: { rows: 3, wide: true },
          },
          {
            type: "group",
            id: INTERFACE.nested,
            children: [{ type: "field", attribute: "description" }],
          },
        ],
      },
      {
        type: "tabs",
        id: INTERFACE.tabs,
        children: [
          {
            type: "tab",
            id: INTERFACE.tab,
            title: text("tab"),
            children: [
              { type: "field", attribute: "rating", readOnly: true },
              {
                type: "text",
                id: INTERFACE.text,
                text: text("hint"),
                visibleWhen: NESTED_CONDITION,
              },
            ],
          },
        ],
      },
      {
        type: "table",
        section: "contacts",
        children: [
          {
            type: "column",
            attribute: "phone",
            readOnly: true,
            movable: false,
          },
        ],
      },
      {
        type: "relatedList",
        id: INTERFACE.relatedList,
        object: ref("Document", "Order"),
        attribute: "party",
      },
      { type: "slot", id: INTERFACE.slot, key: "extra" },
      {
        type: "component",
        id: INTERFACE.component,
        component: "PartyPanel",
        params: { integer: 10 },
      },
    ],
  },
  contributions: [
    { slot: "extra", element: { type: "field", attribute: "stage" } },
    {
      slot: "extra",
      element: {
        type: "relatedList",
        id: INTERFACE.contributedList,
        object: ref("Catalog", "Contract"),
        attribute: "owner",
      },
    },
    {
      slot: "extra",
      element: {
        type: "component",
        id: INTERFACE.contributedComponent,
        component: "PartyPanel",
        params: { integer: 1 },
      },
    },
    {
      slot: "extra",
      element: {
        type: "text",
        id: INTERFACE.contributedText,
        text: text("contributed"),
      },
    },
  ],
  list: {
    columns: ["description", "fullName"],
    sort: [{ attribute: "fullName", direction: "asc" }],
    groupBy: "stage",
    filterFields: ["stage", "rating"],
    views: ["board"],
    variants: [
      {
        id: INTERFACE.variant,
        title: text("variant"),
        columns: ["fullName"],
        sort: [{ attribute: "rating", direction: "desc" }],
        groupBy: "stage",
        filter: NESTED_CONDITION,
        view: "board",
      },
    ],
  },
  commands: [
    { standard: "update", placement: "row" },
    {
      standard: "markDeletion",
      mark: false,
      removed: { reason: { en: REMOVED_REASON } },
    },
    {
      id: INTERFACE.approveCommand,
      action: "approve",
      placement: "bar",
      title: text("approve"),
      icon: "check",
      shortcut: "Ctrl+Enter",
      confirm: text("sure"),
    },
    {
      id: INTERFACE.printCommand,
      handler: "print",
      requires: "archive",
      writes: true,
      placement: "menu",
      title: text("print"),
    },
    {
      id: INTERFACE.checkCommand,
      handler: "print",
      requires: "read",
      placement: "bulk",
      title: text("check"),
    },
  ],
  openMode: "window",
}

/** Файли проєкту; `Order` і `Contract` подання не мають — форма типова. */
export function interfaceProject(): Map<string, string> {
  return metaFiles({
    "project.meta.json": project({
      interface: { handlers: ["print"], listViews: ["board"], pages: ["home"] },
    }),
    // Без ролі команд об'єктів немає, а з ними й записів каталогу.
    "catalogs/Users/Users.meta.json": catalog("Users", {
      id: INTERFACE.Users,
      physicalName: "users_tbl",
      role: "users",
    }),
    "catalogs/GlobalRoles/GlobalRoles.meta.json": catalog("GlobalRoles", {
      id: INTERFACE.GlobalRoles,
      physicalName: "global_roles_tbl",
      role: "rightsRoles",
    }),
    "catalogs/GlobalRoleAssignments/GlobalRoleAssignments.meta.json": catalog(
      "GlobalRoleAssignments",
      {
        id: INTERFACE.GlobalRoleAssignments,
        physicalName: "global_role_assignments_tbl",
        role: "roleAssignments",
      }
    ),
    "roles/Administrator/Administrator.meta.json": {
      id: INTERFACE.Administrator,
      kind: "Role",
      name: "Administrator",
      assignedOn: "global",
      fullAccess: true,
    },
    "roles/Manager/Manager.meta.json": {
      id: INTERFACE.Manager,
      kind: "Role",
      name: "Manager",
      assignedOn: "global",
      grants: [
        {
          grant: {
            objects: [ref("Catalog", "Party")],
            actions: ["read", "update"],
            extent: "own",
          },
        },
      ],
    },
    "enumerations/Stage/Stage.meta.json": {
      id: INTERFACE.Stage,
      kind: "Enumeration",
      name: "Stage",
      physicalName: "stage_enum",
      values: [
        { id: uuid(8101), name: "New", physicalName: "stage_new" },
        { id: uuid(8102), name: "Done", physicalName: "stage_done" },
      ],
    },
    "catalogs/Party/Party.meta.json": catalog("Party", {
      id: INTERFACE.Party,
      physicalName: "party_tbl",
      kindLabel: "party_label",
      title: text("Party"),
      trackAuthor: true,
      ownership: ["createdBy"],
      description: text("Party description"),
      attributes: [
        element("fullName", "pt_full_name", {
          type: "String",
          length: 100,
          title: text("fullName"),
        }),
        element("rating", "pt_rating", { type: "Integer" }),
        element("stage", "pt_stage", refTo("Enumeration", "Stage")),
        element("memo", "pt_memo", { type: "Text", offerToUser: false }),
        element("secretContract", "pt_contract_id", {
          ...refTo("Catalog", "Contract"),
          offerToUser: false,
        }),
      ],
      tabularSections: [
        {
          id: INTERFACE.contacts,
          name: "contacts",
          physicalName: "pt_contact_rows",
          attributes: [
            element("phone", "ct_phone", { type: "String", length: 20 }),
          ],
        },
      ],
      customActions: [
        { id: INTERFACE.approve, name: "approve" },
        { id: INTERFACE.archive, name: "archive" },
      ],
      presentation,
    }),
    "catalogs/Contract/Contract.meta.json": catalog("Contract", {
      id: INTERFACE.Contract,
      physicalName: "contract_tbl",
      owners: [ref("Catalog", "Party")],
    }),
    "documents/Order/Order.meta.json": document("Order", {
      id: INTERFACE.Order,
      physicalName: "order_tbl",
      attributes: [
        element("party", "od_party_id", refTo("Catalog", "Party")),
        element("subject", "od_subject", {
          type: "Ref",
          allowedTypes: [ref("Catalog", "Party"), ref("Catalog", "Contract")],
        }),
        element("amount", "od_amount", {
          type: "Numeric",
          precision: 12,
          scale: 2,
        }),
      ],
    }),
    "interface-components/PartyPanel/PartyPanel.meta.json": {
      id: INTERFACE.PartyPanel,
      kind: "InterfaceComponent",
      name: "PartyPanel",
      title: text("PartyPanel"),
      offerToUser: true,
      parameters: PARAMETERS,
      readQueries: [
        { object: ref("Document", "Order"), keyAttribute: "party" },
        { object: ref("Catalog", "Contract"), keyAttribute: "owner" },
      ],
    },
    "subsystems/Sales/Sales.meta.json": {
      id: INTERFACE.Sales,
      kind: "Subsystem",
      name: "Sales",
      title: text("Sales"),
      icon: "shopping-cart",
      items: [
        { type: "object", object: ref("Catalog", "Party") },
        {
          type: "command",
          object: ref("Catalog", "Party"),
          command: INTERFACE.approveCommand,
        },
        {
          type: "command",
          object: ref("Document", "Order"),
          command: `${INTERFACE.Order}#command:create`,
        },
        { type: "page", page: "home" },
        { type: "subsystem", subsystem: ref("Subsystem", "Reports") },
      ],
    },
    "subsystems/Reports/Reports.meta.json": {
      id: INTERFACE.Reports,
      kind: "Subsystem",
      name: "Reports",
    },
  })
}
