import { expectsKindLabel, type MetadataKind } from "simetra/model"
import { metaFiles, uuid } from "../helpers"
import { pinnedSettingsClause } from "../../sql/head-settings"

/**
 * «Kitchen-sink»-проєкт ратчета «поле без споживача»: кожне поле кожної схеми
 * видів і проєкту задане хоча б в одному місці, вкладені включно, і обидві
 * гілки кожного об'єднання (корінь скоупу, ціль FK, ключ індексу). Взаємно
 * виключні поля типу значення (`length` / `precision` / `ref` /
 * `allowedTypes`) розкладено по різних елементах того самого масиву: шлях
 * ратчета не розрізняє елементи. Проєкт мусить компілюватися без помилок —
 * інакше моделі, а з нею й читачів, немає.
 */

const text = (name: string) => ({ uk: `${name} (uk)`, en: `${name} (en)` })

let next = 0
/** Детерміновані id: фікстура будується щоразу однаково. */
const id = () => uuid(9000 + ++next)

const SCHEMA = "$schema"
const schemaHint = (kind: string) => ({
  [SCHEMA]: `../../schemas/${kind}.schema.json`,
})

const ref = (kind: string, name: string) => ({ kind, name })

/**
 * Повний набір полів реквізиту: кожен тип з його параметрами — окремим
 * елементом, бо `length`, `precision` і цілі `Ref` взаємно виключні.
 */
function attributes(
  prefix: string,
  { register = false, section = false } = {}
) {
  const common = (name: string, physicalName: string) => ({
    id: id(),
    name,
    physicalName,
    title: text(name),
    description: text(name),
  })
  return [
    // Межі числа й формат рядка.
    {
      ...common(`${prefix}Rating`, `${prefix}_rating`),
      type: "Integer",
      positive: true,
      minValue: 1,
      maxValue: 5,
    },
    {
      ...common(`${prefix}Sku`, `${prefix}_sku`),
      type: "String",
      length: 12,
      pattern: "^[A-Z]{2,}\\d*$",
      minLength: 2,
      personalData: true,
    },
    {
      ...common(`${prefix}Note`, `${prefix}_note`),
      type: "String",
      length: 50,
      required: true,
      indexed: true,
      unique: true,
      defaultValue: "none",
    },
    {
      ...common(`${prefix}Amount`, `${prefix}_amount`),
      type: "Numeric",
      precision: 15,
      scale: 2,
      defaultValue: 0,
      nonNegative: true,
      maxValue: "1000000",
      // `total` поза ТЧ схема відхиляє як невідомий ключ.
      ...(section ? { total: true as const } : {}),
    },
    // Носій прав (`access` товару й документа): правило лінивого носія читає
    // його `load`. `"lazy"` тут — помилка і в носії, і в ТЧ; реквізит регістра
    // `load` не задає зовсім (`attribute.load-not-allowed`).
    {
      ...common(`${prefix}Item`, `${prefix}_item_id`),
      type: "Ref",
      ref: ref("Catalog", "Item"),
      // `choice` реквізиту регістра схема відхиляє (`attribute.choice-not-allowed`).
      ...(register
        ? {}
        : { load: "eager" as const, choice: { itemOrg: `${prefix}Org` } }),
    },
    {
      ...common(`${prefix}Owner`, `${prefix}_owner`),
      type: "Ref",
      allowedTypes: [ref("Catalog", "Item"), ref("Catalog", "Partner")],
    },
    {
      ...common(`${prefix}Org`, `${prefix}_org_id`),
      type: "Ref",
      ref: ref("Catalog", "Organization"),
      crossScope: true,
    },
    {
      ...common(`${prefix}Tags`, `${prefix}_tags`),
      type: "Boolean",
      array: true,
      defaultValue: { empty: true },
    },
    // Об'єктні форми типового значення: заповнення й порожнє.
    {
      ...common(`${prefix}Seen`, `${prefix}_seen`),
      type: "DateTime",
      defaultValue: { fill: "now" },
    },
    {
      ...common(`${prefix}Token`, `${prefix}_token`),
      type: "UUID",
      defaultValue: { fill: "newUuid" },
    },
    // Обидва регістри фікстури пише проведення, тож `maxBytes` їхнього
    // реквізиту схема відхиляє (`attribute.max-bytes-not-allowed`).
    {
      ...common(`${prefix}Payload`, `${prefix}_payload`),
      type: "Json",
      defaultValue: { empty: "object" },
      ...(register ? {} : { maxBytes: 2048 }),
    },
    {
      ...common(`${prefix}Items`, `${prefix}_items`),
      type: "Json",
      defaultValue: { empty: "array" },
    },
    // Скалярне типове значення масиву схема відхиляє (спека §5).
    {
      ...common(`${prefix}Active`, `${prefix}_active`),
      type: "Boolean",
      defaultValue: false,
    },
  ]
}

/**
 * Поля виміру чи ресурсу регістра: набір реквізиту без `personalData`,
 * `load`, `maxBytes` і `choice` — на вимірах і ресурсах цих властивостей немає.
 */
function registerFields(prefix: string) {
  return attributes(prefix).map((field) =>
    Object.fromEntries(
      Object.entries(field).filter(
        ([key]) =>
          key !== "personalData" &&
          key !== "load" &&
          key !== "maxBytes" &&
          key !== "choice"
      )
    )
  )
}

/** Перевизначення стандартного реквізиту: ключ — ім'я стандартного реквізиту. */
const overrides = (name: string) => ({
  [name]: { title: text(name), description: text(name) },
})

/**
 * Кастомні дії: `approve` пише задані колонки (на видах без запису — нічого,
 * правило `rights.custom-action-effects`), `archive` вимагає її — так
 * задано обидва види вимог (слово словника й кастомна дія). Id — поза
 * лічильником, щоб не зсувати id решти фікстури.
 */
let nextAction = 0
function customActions(
  standard: string,
  header: "all" | string[],
  tabularSections: boolean
) {
  const actionId = () => uuid(9800 + ++nextAction)
  return [
    {
      id: actionId(),
      name: "approve",
      requires: [standard],
      effects: { header, tabularSections },
    },
    { id: actionId(), name: "archive", requires: ["approve", "read"] },
  ]
}

function header(kind: string, name: string, physicalName: string) {
  return {
    ...schemaHint(kind),
    id: id(),
    kind,
    name,
    physicalName,
    // Мітка — у видів, що її мають без умов; прийнята таблиця з uuid-ключем
    // ставить її сама.
    ...(expectsKindLabel(kind as MetadataKind, {})
      ? { kindLabel: physicalName }
      : {}),
    schema: "public",
    scope: "org",
    title: text(name),
    description: text(name),
  }
}

export function kitchenSink(): Map<string, string> {
  next = 0
  nextAction = 0
  const project = {
    ...schemaHint("project"),
    name: "KitchenSink",
    title: text("KitchenSink"),
    defaultLocale: "en",
    // Основна мова даних (Р-B2-6) — не мова інтерфейсу `defaultLocale`.
    primaryDataLanguage: "uk",
    defaultSchema: "public",
    naming: { attributeCase: "camelCase" },
    timezone: "Europe/Kyiv",
    sortLanguage: "uk",
    selfSignUp: true,
    // Оголошені імена клієнтського коду: обробник, вид списку, сторінка.
    interface: {
      handlers: ["openCard"],
      listViews: ["board"],
      pages: ["dashboard"],
    },
    invitations: { expiresInHours: 72 },
    // Обидві форми обсягу прийнятого гранту: слово й вимір (посилання індексу).
    selfSignUpAccepted: {
      // Другий запис — умовна форма: у `Sale` вона не відкрита, тож він
      // застарілий (`project.self-sign-up-stale`), але поле прочитане.
      objects: [
        { object: ref("Document", "Sale") },
        { object: ref("Document", "Sale"), published: true },
      ],
      grants: [
        {
          role: ref("Role", "Visitor"),
          object: ref("Catalog", "Users"),
          actions: ["read"],
          extent: "own",
        },
        {
          role: ref("Role", "Visitor"),
          object: ref("Document", "Sale"),
          actions: ["read"],
          extent: { dimension: "item" },
        },
      ],
    },
    scopeKinds: [
      {
        id: id(),
        name: "org",
        physicalName: "org_id",
        title: text("org"),
        root: { object: ref("Catalog", "Organization") },
        // Обидві гілки `setFunction`: тут — згенерована з членства, у виду
        // `user` — дослівна функція.
        setFunction: "membership",
        onRootDelete: "cascade",
      },
      {
        id: id(),
        name: "user",
        physicalName: "user_id",
        title: text("user"),
        root: {
          external: { schema: "better_auth", table: "user", column: "id" },
        },
        setFunction: { schema: "public", name: "user_ids" },
        onRootDelete: "restrict",
      },
    ],
    // Обидві гілки `values`: зв'язок через сам товар (автор ↔ товар) і
    // дослівна функція. Id — поза лічильником, щоб не зсувати id решти.
    accessDimensions: [
      {
        id: uuid(9900),
        name: "item",
        target: ref("Catalog", "Item"),
        values: {
          relation: {
            object: ref("Catalog", "Item"),
            subject: "createdBy",
            value: "itemItem",
          },
        },
      },
      {
        id: uuid(9901),
        name: "partner",
        target: ref("Catalog", "Partner"),
        values: { function: { schema: "public", name: "my_partner_ids" } },
      },
    ],
    // Прийняті джерела (`docs/architecture/rights.md` «Джерела членства й
    // призначень»): членство виду `user`, у якого немає довідника членства, і
    // призначення на всіх трьох рівнях. Id — поза лічильником, як у вимірів.
    membershipSources: [
      {
        id: uuid(9910),
        name: "crew",
        scopeKind: "user",
        table: ref("CustomTable", "Crew"),
        columns: { scope: "userRoot", user: "account", active: "isActive" },
        where: [
          { column: "account", isNull: false },
          { column: "isActive", equals: true },
        ],
      },
    ],
    // Три джерела над однією `RoleGrant` розділяє дискримінатор `level`
    // (`docs/architecture/rights.md` «Джерела членства й призначень»);
    // літерали не збігаються з жодним логічним іменем фікстури. `orgGrants` —
    // рівень скоупу без колонки скоупу (скоуп з учасника) і роль через таблицю
    // ролей `SourceRole`.
    assignmentSources: [
      {
        id: uuid(9911),
        name: "globalGrants",
        assignedOn: "global",
        table: ref("CustomTable", "RoleGrant"),
        columns: { member: "memberId", role: "roleKey", active: "isActive" },
        where: [{ column: "level", equals: "level_global" }],
      },
      {
        id: uuid(9912),
        name: "orgGrants",
        assignedOn: { scopeKind: "org" },
        table: ref("CustomTable", "RoleGrant"),
        columns: {
          member: "memberId",
          scope: null,
          role: {
            column: "roleId",
            references: ref("CustomTable", "SourceRole"),
            key: "key",
            where: [
              { column: "tenantId", isNull: true },
              { column: "isSystem", equals: true },
            ],
          },
        },
        where: [
          { column: "level", equals: "level_org" },
          { column: "memberId", isNull: false },
        ],
      },
      {
        id: uuid(9913),
        name: "partnerGrants",
        assignedOn: { container: ref("Catalog", "Partner") },
        table: ref("CustomTable", "RoleGrant"),
        columns: {
          member: "memberId",
          role: "roleKey",
          container: "partnerId",
        },
        where: [{ column: "level", equals: "level_partner" }],
      },
    ],
  }

  const organization = {
    ...header("Catalog", "Organization", "organization"),
  }
  const partner = {
    ...header("Catalog", "Partner", "partner"),
    rightsContainer: true,
    // Умовна форма (спека публічної частини §5.1): поля `role` і `published`
    // мусить читати компілятор, інакше ратчет полів червоний. Шапка без ТЧ;
    // копії умови в ТЧ несе `Item`.
    publicRead: { role: "anon", published: true },
  }

  const item = {
    ...header("Catalog", "Item", "item"),
    trackAuthor: true,
    // Умовна форма з ТЧ: рядки `barcodes` несуть копії V шапки (Р-D1-9) поруч
    // із копіями носіїв прав.
    publicRead: { role: "anon", published: true },
    numbering: {
      numberLength: 12,
      numberType: "Number",
      autonumber: false,
      unique: false,
      numberPeriodicity: "None",
    },
    descriptionLength: 200,
    descriptionRequired: true,
    hierarchyType: "FoldersAndItems",
    owners: [ref("Catalog", "Partner")],
    mainPresentation: "Code",
    // Код числовий: поле пошуку без нормалізованої колонки; найменування — з нею.
    search: { fields: ["code", "description"], mode: "contains" },
    saveMode: "autosave",
    // Обидві гілки `effects.header`: тут — список (власний і стандартний
    // реквізит), у документа — "all".
    customActions: customActions("update", ["itemNote", "description"], true),
    // Власник — стандартний реквізит авторства («Користувачі»).
    ownership: ["createdBy"],
    // Контейнер, прив'язаний до іншого контейнера через стандартний власник.
    rightsContainer: true,
    containerBinding: "owner",
    // Обидві форми мапінгу: реквізит і шлях до власника товару.
    access: [
      { attribute: "itemItem", dimension: "item" },
      { ref: ["itemItem", "owner"], dimension: "partner" },
    ],
    predefinedItems: [
      {
        id: id(),
        name: "Service",
        physicalName: "service",
        description: text("service"),
      },
    ],
    standardAttributeOverrides: overrides("code"),
    attributes: [
      ...attributes("item"),
      // Унікальність без регістру й у межах батька чи власника.
      {
        id: id(),
        name: "itemSlug",
        physicalName: "item_slug",
        title: text("itemSlug"),
        description: text("itemSlug"),
        type: "String",
        length: 40,
        unique: "ignoreCase",
        uniqueWithin: "parent",
      },
      {
        id: id(),
        name: "itemSerial",
        physicalName: "item_serial",
        title: text("itemSerial"),
        description: text("itemSerial"),
        type: "String",
        length: 40,
        unique: true,
        uniqueWithin: "owner",
      },
    ],
    // Складені індекси довідника й його секції.
    indexes: [
      { attributes: ["itemSku", { name: "itemRating", order: "desc" }] },
    ],
    tabularSections: [
      {
        id: id(),
        name: "barcodes",
        physicalName: "item_barcodes",
        title: text("barcodes"),
        standardAttributeOverrides: overrides("lineNumber"),
        attributes: attributes("barcode", { section: true }),
        indexes: [
          { attributes: ["barcodeSku", { name: "lineNumber", order: "desc" }] },
        ],
      },
    ],
  }

  const sale = {
    ...header("Document", "Sale", "sale"),
    trackAuthor: true,
    publicRead: "authenticated",
    numbering: {
      numberLength: 9,
      numberType: "Number",
      autonumber: false,
      numberPeriodicity: "Month",
      unique: true,
    },
    search: { fields: ["number"], mode: "startsWith" },
    saveMode: "explicit",
    customActions: customActions("post", "all", true),
    // Обидві форми носія: рядок і шлях через товар до його автора.
    ownership: ["createdBy", ["saleItem", "createdBy"]],
    containerBinding: "saleItem",
    // Обидві форми мапінгу: реквізит і шлях до власника товару.
    access: [
      { attribute: "saleItem", dimension: "item" },
      { ref: ["saleItem", "owner"], dimension: "partner" },
    ],
    posting: {
      movements: [
        {
          register: ref("AccumulationRegister", "Stock"),
          source: { tabularSection: "goods" },
          condition: "row.qty > 0",
          movementType: "Expense",
          period: "doc.date",
          fields: {
            item: "row.item",
            qty: "row.qty",
            placeNote: "doc.saleNote",
            stockNote: "doc.saleNote",
          },
        },
        {
          register: ref("InformationRegister", "Prices"),
          source: "document",
          fields: {
            item: "doc.saleItem",
            price: "doc.saleAmount",
            dimNote: "doc.saleNote",
            resNote: "doc.saleNote",
            infoNote: "doc.saleNote",
          },
        },
      ],
    },
    registerMovements: [
      ref("AccumulationRegister", "Stock"),
      ref("InformationRegister", "Prices"),
    ],
    standardAttributeOverrides: overrides("number"),
    attributes: attributes("sale"),
    // Подання (спека UI-1 §5.1): кожна форма посилання на реквізит, ТЧ, її
    // колонку, дію, компонент і об'єкт.
    presentation: {
      form: {
        elements: [
          // Дата — обов'язковий реквізит, який дає людина.
          { type: "field", attribute: "date" },
          { type: "field", attribute: "saleItem" },
          {
            type: "field",
            attribute: "saleNote",
            visibleWhen: { attribute: "saleAmount", op: "isNull" },
          },
          {
            type: "table",
            section: "goods",
            children: [
              { type: "column", attribute: "item" },
              { type: "column", attribute: "qty" },
            ],
          },
          {
            type: "component",
            id: uuid(9973),
            component: "ItemPanel",
            params: { limit: 5 },
          },
        ],
      },
      list: {
        columns: ["number", "date", "saleItem"],
        filterFields: ["saleItem"],
        sort: [{ attribute: "date", direction: "desc" }],
        groupBy: "saleItem",
        variants: [
          {
            id: uuid(9974),
            title: text("variant"),
            columns: ["number"],
            filter: { attribute: "saleAmount", op: "isNull" },
          },
        ],
      },
      commands: [
        {
          id: uuid(9975),
          action: "approve",
          placement: "bar",
          title: text("approve"),
        },
      ],
    },
    indexes: [{ attributes: ["saleSku", { name: "date", order: "desc" }] }],
    tabularSections: [
      {
        id: id(),
        name: "goods",
        physicalName: "sale_goods",
        title: text("goods"),
        standardAttributeOverrides: overrides("lineNumber"),
        attributes: [
          {
            id: id(),
            name: "item",
            physicalName: "item_id",
            type: "Ref",
            ref: ref("Catalog", "Item"),
          },
          {
            id: id(),
            name: "qty",
            physicalName: "qty",
            type: "Numeric",
            precision: 15,
            scale: 3,
          },
          ...attributes("goods", { section: true }),
        ],
        indexes: [{ attributes: ["item", { name: "qty", order: "desc" }] }],
      },
    ],
  }

  const color = {
    ...header("Enumeration", "Color", "color"),
    scope: "none",
    values: [
      {
        id: id(),
        name: "Red",
        physicalName: "red",
        title: text("Red"),
        tone: "danger",
      },
      { id: id(), name: "Blue", physicalName: "blue", title: text("Blue") },
    ],
  }

  const prices = {
    ...header("InformationRegister", "Prices", "prices"),
    publicRead: "anon",
    periodicity: "Month",
    writeMode: "RecorderSubordinate",
    // Підлеглий регістр пишуть лише рухи: кастомна дія без ефектів.
    customActions: customActions("read", [], false),
    // Регістр мапить доступ лише на свій вимір (`docs/architecture/rights.md`
    // «Копії носіїв»): шлях — на об'єктах.
    access: [{ attribute: "item", dimension: "item" }],
    recorderTypes: [ref("Document", "Sale")],
    standardAttributeOverrides: overrides("period"),
    dimensions: [
      {
        id: id(),
        name: "item",
        physicalName: "item_id",
        type: "Ref",
        ref: ref("Catalog", "Item"),
      },
      ...registerFields("dim"),
    ],
    resources: [
      {
        id: id(),
        name: "price",
        physicalName: "price",
        type: "Numeric",
        precision: 15,
        scale: 2,
      },
      ...registerFields("res"),
    ],
    attributes: attributes("info", { register: true }),
  }

  const stock = {
    ...header("AccumulationRegister", "Stock", "stock"),
    publicRead: "authenticated",
    registerType: "Balance",
    recorderTypes: [ref("Document", "Sale")],
    // Регістр накопичення пишуть лише рухи: кастомна дія без ефектів.
    customActions: customActions("read", [], false),
    // Регістр мапить доступ лише на свій вимір (`docs/architecture/rights.md`
    // «Копії носіїв»): шлях — на об'єктах.
    access: [{ attribute: "item", dimension: "item" }],
    standardAttributeOverrides: overrides("period"),
    dimensions: [
      {
        id: id(),
        name: "item",
        physicalName: "item_id",
        type: "Ref",
        ref: ref("Catalog", "Item"),
      },
      // Вимір регістра накопичення не буває `Json` (`register.dimension-json`):
      // фільтр після побудови, тож лічильник id решти фікстури не зсувається.
      ...registerFields("place").filter((field) => field.type !== "Json"),
    ],
    resources: [
      {
        id: id(),
        name: "qty",
        physicalName: "qty",
        title: text("qty"),
        description: text("qty"),
        type: "Numeric",
        precision: 15,
        scale: 3,
      },
    ],
    attributes: attributes("stock", { register: true }),
  }

  const constant = (
    name: string,
    physicalName: string,
    value: Record<string, unknown>
  ) => ({ ...header("Constant", name, physicalName), ...value })

  const constants: Record<string, Record<string, unknown>> = {
    MainCurrency: constant("MainCurrency", "main_currency", {
      type: "String",
      length: 3,
      defaultValue: "UAH",
      publicRead: "anon",
      customActions: customActions("update", ["value"], false),
    }),
    VatRate: constant("VatRate", "vat_rate", {
      type: "Numeric",
      precision: 5,
      scale: 2,
      defaultValue: 20,
    }),
    Today: constant("Today", "today", {
      type: "Date",
      defaultValue: { fill: "today" },
    }),
    EmptyList: constant("EmptyList", "empty_list", {
      type: "Json",
      defaultValue: { empty: "array" },
    }),
    EmptyTags: constant("EmptyTags", "empty_tags", {
      type: "String",
      length: 10,
      array: true,
      defaultValue: { empty: true },
    }),
    MainItem: constant("MainItem", "main_item", {
      type: "Ref",
      ref: ref("Catalog", "Item"),
      crossScope: true,
    }),
    Favorites: constant("Favorites", "favorites", {
      type: "Ref",
      allowedTypes: [ref("Catalog", "Item"), ref("Catalog", "Partner")],
      array: true,
    }),
  }

  const mood = {
    ...header("PgEnum", "Mood", "mood"),
    // У енам-типу поля `scope` немає: JSON.stringify відкидає undefined.
    scope: undefined,
    values: ["happy", "sad"],
  }

  const ledger = {
    ...header("CustomTable", "Ledger", "ledger"),
    comment: "Ledger",
    // Колонка з недетермінованою колляцією: нормалізована йде під колляцією бази.
    search: { fields: ["note"], mode: "startsWith" },
    saveMode: "explicit",
    columns: [
      {
        id: id(),
        name: "id",
        physicalName: "id",
        title: text("id"),
        notNull: true,
        identity: "always",
        comment: "key",
        type: "BigInt",
      },
      {
        id: id(),
        name: "orgId",
        physicalName: "org_id",
        notNull: true,
        type: "UUID",
      },
      {
        id: id(),
        name: "note",
        physicalName: "note",
        type: "String",
        length: 40,
        default: "'n/a'",
        // Колляція поза `pg_catalog` — зі схемою: так фікстура торкається обох
        // частин імені каталогу.
        collation: { schema: "public", name: "case_insensitive" },
      },
      {
        id: id(),
        name: "amount",
        physicalName: "amount",
        type: "Numeric",
        precision: 12,
        scale: 2,
        generated: { expression: "0" },
      },
      {
        id: id(),
        name: "item",
        physicalName: "item_id",
        type: "Ref",
        ref: ref("Catalog", "Item"),
      },
      {
        id: id(),
        name: "owner",
        physicalName: "owner",
        type: "Ref",
        allowedTypes: [ref("Catalog", "Item"), ref("Catalog", "Partner")],
      },
      {
        id: id(),
        name: "flags",
        physicalName: "flags",
        type: "Boolean",
        array: true,
      },
      {
        id: id(),
        name: "mood",
        physicalName: "mood",
        type: "PgEnum",
        enum: { kind: "PgEnum", name: "Mood" },
      },
      {
        id: id(),
        name: "range",
        physicalName: "range",
        type: "Raw",
        pgType: "int4range",
      },
      {
        id: id(),
        name: "userId",
        physicalName: "user_id",
        type: "UUID",
      },
    ],
    primaryKey: { name: "ledger_pk", columns: ["id"], deferrable: "no" },
    uniques: [
      {
        name: "ledger_note_key",
        columns: ["note"],
        nullsNotDistinct: true,
        deferrable: "initiallyDeferred",
      },
    ],
    checks: [{ name: "ledger_amount_check", expression: "amount >= 0" }],
    foreignKeys: [
      {
        name: "ledger_org_fk",
        columns: ["orgId"],
        references: {
          object: ref("Catalog", "Organization"),
          key: "ref",
        },
        // Каскад від таблиці виду до прийнятої таблиці заборонено
        // (`docs/architecture/rights.md` «Обсяг: власність, контейнер, вимір»).
        onDelete: "restrict",
        onUpdate: "restrict",
        deferrable: "initiallyDeferred",
      },
      {
        name: "ledger_user_fk",
        columns: ["userId"],
        references: {
          external: { schema: "better_auth", table: "user", columns: ["id"] },
        },
        onDelete: "setNull",
        onUpdate: "noAction",
        deferrable: "deferrable",
      },
    ],
    indexes: [
      {
        name: "ledger_note_idx",
        unique: true,
        method: "btree",
        keys: [
          {
            column: "note",
            order: "desc",
            nulls: "last",
            opclass: { schema: "public", name: "note_ops" },
            collation: { schema: "public", name: "case_insensitive" },
          },
          { expression: "lower(note)", order: "asc", nulls: "first" },
        ],
        include: ["amount"],
        where: "amount > 0",
        nullsNotDistinct: true,
      },
    ],
    scopeColumn: "orgId",
    rowLevelSecurity: "forced",
  }

  // Оголошено після решти, щоб лічильник id не зсунув id наявних елементів.
  // Константа-перерахування з типовим значенням — роль
  // `constant.enumDefault`.
  constants.MainColor = constant("MainColor", "main_color", {
    type: "Ref",
    ref: ref("Enumeration", "Color"),
    defaultValue: "Red",
  })

  // FK на власну колонку іншої прийнятої таблиці — роль
  // `customTable.foreignKeyTarget` на елемент, який можна перейменувати.
  const ledgerTag = {
    ...header("CustomTable", "LedgerTag", "ledger_tag"),
    columns: [
      {
        id: id(),
        name: "tag",
        physicalName: "tag",
        notNull: true,
        type: "Text",
      },
      {
        id: id(),
        name: "ledgerId",
        physicalName: "ledger_id",
        type: "BigInt",
      },
    ],
    primaryKey: { name: "ledger_tag_pk", columns: ["tag"] },
    foreignKeys: [
      {
        name: "ledger_tag_ledger_fk",
        columns: ["ledgerId"],
        references: {
          object: ref("CustomTable", "Ledger"),
          // Ціль — недеферований PK: деферований ключ FK не приймає.
          columns: ["id"],
        },
      },
    ],
    scope: "none",
  }

  // Прийнята таблиця з єдиним uuid-ключем — єдина, де мітка виду дозволена.
  const note = {
    ...header("CustomTable", "Note", "note"),
    kindLabel: "memo_note",
    columns: [
      {
        id: id(),
        name: "id",
        physicalName: "id",
        notNull: true,
        type: "UUID",
      },
    ],
    primaryKey: { name: "note_pk", columns: ["id"] },
    scope: "none",
  }

  // Підписки без PG-схеми й скоупу: тригер живе на таблиці джерела.
  const subscriptionHeader = (name: string, physicalName: string) => {
    const result: Partial<ReturnType<typeof header>> = header(
      "EventSubscription",
      name,
      physicalName
    )
    delete result.schema
    delete result.scope
    return result
  }
  const stampItem = {
    ...subscriptionHeader("StampItem", "stamp_item"),
    sources: [ref("Catalog", "Item")],
    event: "beforeWrite",
    whenChanged: ["itemSku", "code"],
    handler: { schema: "public", name: "stamp_item" },
  }
  const userDeleted = {
    ...subscriptionHeader("UserDeleted", "user_deleted"),
    sources: [{ providerTable: "better_auth.user" }],
    event: "onDelete",
    handler: { name: "on_user_deleted" },
  }
  const handlers = ["stamp_item", "on_user_deleted"]
    .map(
      (name) =>
        `CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;`
    )
    .join("\n")

  // Системний довідник «Користувачі»: існує поза тенантами. Оголошено
  // останнім, щоб лічильник id не зсунув id решти фікстури.
  const users = {
    ...header("Catalog", "Users", "users"),
    scope: "none",
    role: "users",
    // Ключ — власник лише рядка самих «Користувачів»
    // (`docs/architecture/rights.md` «Обсяг: власність, контейнер, вимір»).
    ownership: ["ref"],
  }

  // Довідник членства виду `org`: учасник посилається на «Користувачі».
  // Оголошено після «Користувачів» з тієї ж причини — id решти не зсуваються.
  const member = {
    ...header("Catalog", "Member", "member"),
    membership: { user: "account" },
    attributes: [
      {
        id: id(),
        name: "account",
        physicalName: "account_id",
        type: "Ref",
        ref: ref("Catalog", "Users"),
      },
    ],
  }

  // Таблиці прийнятих джерел; id — поза лічильником, щоб не зсувати решти.
  const sourceColumn = (
    n: number,
    name: string,
    physicalName: string,
    type: string
  ) => ({ id: uuid(n), name, physicalName, type, notNull: true })
  const crew = {
    ...header("CustomTable", "Crew", "crew"),
    id: uuid(9920),
    kindLabel: "crew",
    columns: [
      sourceColumn(9921, "id", "id", "UUID"),
      sourceColumn(9922, "userRoot", "user_root", "UUID"),
      sourceColumn(9923, "account", "account", "UUID"),
      sourceColumn(9924, "isActive", "is_active", "Boolean"),
    ],
    primaryKey: { name: "crew_pk", columns: ["id"] },
    // Скоуп джерела членства — скоуп таблиці, а `columns.scope` — її
    // скоуп-колонка (`docs/architecture/rights.md` «Джерела членства й
    // призначень»).
    scope: "user",
    scopeColumn: "userRoot",
    // Носій скоупу — FK на ключ кореня виду (спека П2 §6).
    foreignKeys: [
      {
        name: "crew_user_root_fk",
        columns: ["userRoot"],
        references: {
          external: { schema: "better_auth", table: "user", columns: ["id"] },
        },
      },
    ],
  }
  const roleGrant = {
    ...header("CustomTable", "RoleGrant", "role_grant"),
    id: uuid(9930),
    kindLabel: "role_grant",
    columns: [
      sourceColumn(9931, "id", "id", "UUID"),
      sourceColumn(9932, "memberId", "member_id", "UUID"),
      sourceColumn(9933, "roleKey", "role_key", "Text"),
      sourceColumn(9934, "partnerId", "partner_id", "UUID"),
      sourceColumn(9935, "isActive", "is_active", "Boolean"),
      sourceColumn(9936, "level", "level", "Text"),
      sourceColumn(9937, "roleId", "role_id", "UUID"),
    ],
    primaryKey: { name: "role_grant_pk", columns: ["id"] },
    scope: "none",
  }
  // Таблиця ролей джерела `orgGrants`: системна роль — рядок без тенанта.
  // Заголовок — без `header()`, щоб не зсувати лічильника id.
  const sourceRole = {
    ...schemaHint("CustomTable"),
    id: uuid(9950),
    kind: "CustomTable",
    name: "SourceRole",
    physicalName: "source_role",
    kindLabel: "source_role",
    columns: [
      sourceColumn(9951, "id", "id", "UUID"),
      sourceColumn(9952, "key", "key", "Text"),
      {
        ...sourceColumn(9953, "tenantId", "tenant_id", "UUID"),
        notNull: false,
      },
      sourceColumn(9954, "isSystem", "is_system", "Boolean"),
    ],
    primaryKey: { name: "source_role_pk", columns: ["id"] },
    scope: "none",
  }

  // Набори й ролі (`docs/architecture/rights.md` «Набори, ролі, дельта»): роль
  // кожного рівня, з ключами в джерелах свого рівня й включеннями. Id — поза
  // лічильником, як у джерел. Гранти задають кожну форму запису, обсягу й
  // селектора, і кожен — у межах рівня своїх ролей: `Viewers` включають і
  // глобальна, і роль скоупу, тож він дає лише нескоуплених «Користувачів».
  const declaration = (n: number, kind: string, name: string) => ({
    ...schemaHint(kind),
    id: uuid(n),
    kind,
    name,
  })
  // Види без сховища інтерфейсу (спека UI-1 §5.1): компонент з параметром-`Ref`
  // і запитом читання, підсистеми зі сторінкою й посиланнями на об'єкти.
  const itemPanel = {
    ...schemaHint("InterfaceComponent"),
    id: uuid(9970),
    kind: "InterfaceComponent",
    name: "ItemPanel",
    title: text("ItemPanel"),
    offerToUser: true,
    parameters: {
      limit: { type: "Integer", required: true, defaultValue: 10 },
      owner: { type: "Ref", ref: ref("Catalog", "Partner") },
    },
    readQueries: [
      { object: ref("Document", "Sale"), keyAttribute: "saleItem" },
    ],
  }
  const sales = {
    ...schemaHint("Subsystem"),
    id: uuid(9971),
    kind: "Subsystem",
    name: "Sales",
    title: text("Sales"),
    icon: "shopping-cart",
    items: [
      { type: "page", page: "dashboard" },
      { type: "object", object: ref("Catalog", "Item") },
      { type: "command", object: ref("Document", "Sale"), command: uuid(9975) },
      { type: "subsystem", subsystem: ref("Subsystem", "Reports") },
    ],
  }
  const reports = {
    ...schemaHint("Subsystem"),
    id: uuid(9972),
    kind: "Subsystem",
    name: "Reports",
    title: text("Reports"),
    items: [{ type: "page", page: "dashboard" }],
  }
  const viewers = {
    ...declaration(9940, "RightsSet", "Viewers"),
    title: { en: "Viewers" },
    grants: [
      {
        grant: {
          objects: [ref("Catalog", "Users")],
          actions: ["read"],
          extent: "own",
        },
      },
    ],
  }
  const editors = {
    ...declaration(9941, "RightsSet", "Editors"),
    include: [ref("RightsSet", "Viewers")],
    grants: [{ grantAll: { extent: "any" } }],
  }
  // Набір лише ролі скоупу: обидві форми запису набору з виміром і селектор
  // за дією.
  const posters = {
    ...declaration(9946, "RightsSet", "Posters"),
    grants: [
      { grantAll: { extent: { dimension: "item" } } },
      {
        grant: {
          objects: { withAction: "post" },
          actions: ["post"],
          extent: { dimension: "item" },
        },
      },
    ],
  }
  const admin = {
    ...declaration(9942, "Role", "Admin"),
    title: { en: "Administrator" },
    assignedOn: "global",
    fullAccess: true,
    order: 0,
    sourceKeys: [{ source: "globalGrants", key: "admin" }],
    include: [ref("RightsSet", "Editors")],
  }
  const orgOwner = {
    ...declaration(9943, "Role", "OrgOwner"),
    assignedOn: { scopeKind: "org" },
    order: 1,
    assignable: false,
    maxHolders: 1,
    sourceKeys: [{ source: "orgGrants", key: "org_owner" }],
    include: [ref("RightsSet", "Viewers"), ref("RightsSet", "Posters")],
    // Вимір `partner` у грантах не названо: шлях його мапінгу йде через
    // власника, а варіант фікстури з кількома власниками такі шляхи знімає.
    // Кастомна дія `approve` — лише на одному явному об'єкті; її вимога
    // `post` (а з нею `update` і `read`) — у тому самому гранті.
    grants: [
      { grantAll: { extent: "own" } },
      {
        grant: {
          objects: { withAction: "post" },
          actions: ["post"],
          extent: { dimension: "item" },
        },
      },
      {
        grant: {
          objects: [ref("Document", "Sale")],
          actions: ["read", "update", "post", "approve"],
          extent: "any",
        },
      },
      {
        deny: {
          objects: [ref("Document", "Sale")],
          actions: ["approve"],
          extent: { dimension: "item" },
        },
      },
      { deny: { objects: { withAction: "post" }, actions: ["delete"] } },
    ],
  }
  const partnerManager = {
    ...declaration(9944, "Role", "PartnerManager"),
    assignedOn: { container: ref("Catalog", "Partner") },
    sourceKeys: [{ source: "partnerGrants", key: "manager" }],
    // Товар прив'язаний до партнера-власника, тож контейнерна роль його
    // бачить; `grantAll`, бо варіант фікстури з кількома власниками прив'язку
    // знімає, і явний грант став би помилкою рівня.
    grants: [{ grantAll: { extent: { dimension: "item" } } }],
  }
  const visitor = {
    ...declaration(9945, "Role", "Visitor"),
    assignedOn: "everyUser",
    grants: [
      {
        grant: {
          objects: [ref("Catalog", "Users")],
          actions: ["read"],
          extent: "own",
        },
      },
    ],
  }

  // Довідник-файл: `storage` несумісний з контейнером, предвизначеними й
  // ієрархією груп, тож для нього окремий об'єкт. Створюється останнім: id
  // видаються лічильником, і раніший зсунув би id решти об'єктів, а з ними
  // зафіксовані хеші знімків.
  const attachment = {
    ...header("Catalog", "Attachment", "attachment"),
    storage: {
      maxBytes: 1048576,
      mediaTypes: ["application/pdf", "image/png"],
    },
  }

  // Довідник даних-мов (Р-B2-1): форма коду й скоуп задані роллю. Оголошено
  // останнім, щоб лічильник id не зсунув id решти фікстури.
  const languages = {
    ...header("Catalog", "Languages", "languages"),
    scope: "none",
    role: "languages",
    numbering: { numberLength: 12, autonumber: false },
  }

  // Спільний нумератор з усіма налаштуваннями й довідник, що його використовує:
  // ратчет бачить споживача кожного поля виду. Оголошено останніми, щоб
  // лічильник id не зсунув id решти фікстури.
  const orders = {
    ...schemaHint("Numerator"),
    id: id(),
    kind: "Numerator",
    name: "Orders",
    numberType: "Number",
    numberLength: 12,
    numberPeriodicity: "None",
    unique: false,
    autonumber: true,
  }
  const label = {
    ...header("Catalog", "Label", "label"),
    numerator: ref("Numerator", "Orders"),
  }
  const receipt = {
    ...header("Document", "Receipt", "receipt"),
    numerator: ref("Numerator", "Orders"),
  }

  // Звіт із кожним необов'язковим полем і обома гілками показника й періоду.
  // Описів джерела схема не приймає; `id` беруться останніми, щоб не зсунути
  // решту фікстури.
  const caption = (name: string) => ({
    title: text(name),
    description: text(name),
  })
  const stockFlow = {
    ...schemaHint("Report"),
    id: id(),
    kind: "Report",
    name: "StockFlow",
    kindLabel: "stock_flow",
    scope: "org",
    ...caption("StockFlow"),
    sources: [
      {
        id: id(),
        name: "stock",
        object: ref("AccumulationRegister", "Stock"),
      },
    ],
    fields: [
      // Без назви: її дає вимір.
      { id: id(), name: "item", from: { stock: "item" } },
      {
        id: id(),
        name: "company",
        ...caption("company"),
        from: { stock: "org" },
      },
    ],
    measures: [
      {
        id: id(),
        name: "opening",
        source: "stock",
        resource: "qty",
        value: "opening",
      },
      {
        id: id(),
        name: "closing",
        ...caption("closing"),
        source: "stock",
        resource: "qty",
        value: "closing",
        onlyBy: ["item"],
      },
      {
        id: id(),
        name: "growth",
        ...caption("growth"),
        formula: "(closing - opening) / -opening * 100",
        scale: 2,
      },
    ],
    quickSettings: "strip",
    variants: [
      {
        id: id(),
        name: "main",
        ...caption("main"),
        period: { named: "thisMonth" },
        parts: [{ rows: [{ field: "company", rows: [{ field: "item" }] }] }],
        measures: ["opening", "closing", "growth"],
        // Відбір кожної форми на верхньому рівні: ратчет читає шлях даних, а
        // вкладений вузол дав би інший шлях.
        filters: [
          {
            where: {
              attribute: "company",
              op: "eq",
              value: "00000000-0000-4000-8000-000000000001",
            },
          },
          { where: { and: [{ attribute: "item", op: "isNull" }] } },
          {
            where: {
              or: [
                { attribute: "item", op: "isNull" },
                { attribute: "company", op: "isNull" },
              ],
            },
          },
          { where: { not: { attribute: "company", op: "isNull" } } },
        ],
        order: [{ by: "closing", direction: "desc" }],
        screen: ["company"],
        view: { palette: "green", layout: "columns", total: "top" },
        format: [
          { when: { attribute: "growth", op: "lt", value: "0" }, style: "red" },
        ],
      },
      {
        id: id(),
        name: "range",
        period: { from: "2026-01-01", to: null },
        parts: [
          {
            rows: [{ field: "period", step: "month" }],
            cols: [{ field: "period", step: "year" }],
            measures: ["opening"],
            title: { en: "By month" },
            order: [{ by: "opening", direction: "asc" }],
            filters: [{ where: { attribute: "company", op: "isNull" } }],
          },
          {
            rows: [],
            cols: [{ field: "company", rows: [{ field: "item" }] }],
            // Кожна форма умови, як і у відборах варіанта.
            filters: [
              {
                where: {
                  attribute: "company",
                  op: "eq",
                  value: "00000000-0000-4000-8000-000000000001",
                },
              },
              { where: { and: [{ attribute: "item", op: "isNull" }] } },
              { where: { or: [{ attribute: "item", op: "isNull" }] } },
              { where: { not: { attribute: "company", op: "isNull" } } },
            ],
          },
        ],
        measures: ["opening"],
      },
    ],
  }

  // Тон значення читає лише каталог, а в нього перелік іде через реквізит. Стоїть
  // у мовах: їхньої таблиці дайджест фізики не бере; `id` — останній.
  const tonedLanguages = {
    ...languages,
    attributes: [
      {
        id: id(),
        name: "languageColor",
        physicalName: "language_color",
        type: "Ref",
        ref: ref("Enumeration", "Color"),
      },
    ],
  }

  const entries: Record<string, unknown> = {
    "project.meta.json": project,
    "catalogs/Organization/Organization.meta.json": organization,
    "catalogs/Partner/Partner.meta.json": partner,
    "catalogs/Item/Item.meta.json": item,
    "catalogs/Attachment/Attachment.meta.json": attachment,
    "catalogs/Users/Users.meta.json": users,
    "catalogs/Member/Member.meta.json": member,
    "catalogs/Languages/Languages.meta.json": tonedLanguages,
    "catalogs/Label/Label.meta.json": label,
    "documents/Receipt/Receipt.meta.json": receipt,
    "numerators/Orders/Orders.meta.json": orders,
    "documents/Sale/Sale.meta.json": sale,
    "enumerations/Color/Color.meta.json": color,
    "information-registers/Prices/Prices.meta.json": prices,
    "accumulation-registers/Stock/Stock.meta.json": stock,
    "reports/StockFlow/StockFlow.meta.json": stockFlow,
    "pg-enums/Mood/Mood.meta.json": mood,
    "custom-tables/Ledger/Ledger.meta.json": ledger,
    "custom-tables/LedgerTag/LedgerTag.meta.json": ledgerTag,
    "custom-tables/Note/Note.meta.json": note,
    "custom-tables/Crew/Crew.meta.json": crew,
    "custom-tables/RoleGrant/RoleGrant.meta.json": roleGrant,
    "custom-tables/SourceRole/SourceRole.meta.json": sourceRole,
    "event-subscriptions/StampItem/StampItem.meta.json": stampItem,
    "event-subscriptions/UserDeleted/UserDeleted.meta.json": userDeleted,
    "interface-components/ItemPanel/ItemPanel.meta.json": itemPanel,
    "subsystems/Sales/Sales.meta.json": sales,
    "subsystems/Reports/Reports.meta.json": reports,
    "rights-sets/Viewers/Viewers.meta.json": viewers,
    "rights-sets/Editors/Editors.meta.json": editors,
    "rights-sets/Posters/Posters.meta.json": posters,
    "roles/Admin/Admin.meta.json": admin,
    "roles/OrgOwner/OrgOwner.meta.json": orgOwner,
    "roles/PartnerManager/PartnerManager.meta.json": partnerManager,
    "roles/Visitor/Visitor.meta.json": visitor,
    "sql/public/subscription-handlers.sql": handlers,
    // Функція значень виміру `partner` — у закритій формі
    // (`docs/architecture/rights.md` «Обсяг: власність, контейнер, вимір»):
    // читає лише таблицю застосунку й поточного користувача.
    "sql/public/access-dimensions.sql": `CREATE FUNCTION public.my_partner_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT p.id FROM public.partner p WHERE (SELECT simetra.current_user_id()) IS NOT NULL $$;`,
  }
  for (const [name, value] of Object.entries(constants)) {
    entries[`constants/${name}/${name}.meta.json`] = value
  }
  return metaFiles(entries)
}
