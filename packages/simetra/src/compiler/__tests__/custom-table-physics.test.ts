import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import type { PhysicalTable } from "simetra/model"
import { kitchenSink } from "./fixtures/kitchen-sink"
import { customTable, metaFiles, project, uuid } from "./helpers"

const LOG = "custom-tables/Log/Log.meta.json"

const columns = [
  { id: uuid(1), name: "id", physicalName: "id", type: "UUID", notNull: true },
  { id: uuid(2), name: "price", physicalName: "price", type: "Numeric" },
  { id: uuid(3), name: "qty", physicalName: "qty", type: "Integer" },
  { id: uuid(4), name: "code", physicalName: "code", type: "Text" },
]

async function compileLog(overrides: Record<string, unknown>) {
  return compile(
    metaFiles({
      "project.meta.json": project(),
      [LOG]: customTable("Log", { columns, ...overrides }),
    })
  )
}

async function logTable(
  overrides: Record<string, unknown>
): Promise<PhysicalTable> {
  const result = await compileLog(overrides)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  const table = result.model!.physical.tables.find((t) => t.name === "log")
  expect(table).toBeDefined()
  return table!
}

describe("CustomTable physics round-trip", () => {
  it("generated column reaches the snapshot", async () => {
    const table = await logTable({
      columns: [
        ...columns,
        {
          id: uuid(5),
          name: "total",
          physicalName: "total",
          type: "Numeric",
          notNull: true,
          generated: { expression: "(price * (qty)::numeric)" },
        },
      ],
    })
    expect(table.columns.find((c) => c.name === "total")).toEqual({
      name: "total",
      type: "numeric",
      notNull: true,
      generated: { expression: "(price * (qty)::numeric)" },
      origin: { elementId: uuid(5) },
    })
  })

  it("generated with default is an error", async () => {
    const result = await compileLog({
      columns: [
        ...columns,
        {
          id: uuid(5),
          name: "total",
          physicalName: "total",
          type: "Numeric",
          default: "0",
          generated: { expression: "price" },
        },
        {
          id: uuid(6),
          name: "seq",
          physicalName: "seq",
          type: "BigInt",
          identity: "always",
          generated: { expression: "qty" },
        },
      ],
    })
    expect(
      result.diagnostics
        .filter((d) => d.code === "customTable.generated-conflict")
        .map((d) => ({ pointer: d.pointer, severity: d.severity }))
    ).toEqual([
      { pointer: "/columns/4/generated", severity: "error" },
      { pointer: "/columns/5/generated", severity: "error" },
    ])
  })

  it("desc nulls last opclass index key", async () => {
    const table = await logTable({
      indexes: [
        {
          name: "log_code_idx",
          method: "btree",
          keys: [
            {
              column: "code",
              order: "desc",
              nulls: "last",
              opclass: { name: "text_pattern_ops" },
              collation: { name: "C" },
            },
            { expression: "lower(code)", order: "asc", nulls: "first" },
            { column: "qty" },
          ],
        },
      ],
    })
    expect(table.indexes).toEqual([
      {
        name: "log_code_idx",
        unique: false,
        method: "btree",
        keys: [
          {
            column: "code",
            order: "desc",
            nulls: "last",
            opclass: { name: "text_pattern_ops" },
            collation: { name: "C" },
          },
          // `ASC` — значення за замовчуванням, у знімку його немає.
          { expression: "lower(code)", nulls: "first" },
          { column: "qty" },
        ],
        include: [],
        nullsNotDistinct: false,
      },
    ])
  })

  it("default key order and nulls give one snapshot form", async () => {
    const table = await logTable({
      indexes: [
        {
          name: "log_a_idx",
          keys: [{ column: "code", order: "asc", nulls: "last" }],
        },
        { name: "log_b_idx", keys: [{ column: "code" }] },
        {
          name: "log_c_idx",
          keys: [{ column: "code", order: "desc", nulls: "first" }],
        },
      ],
    })
    expect(table.indexes.map((index) => index.keys)).toEqual([
      [{ column: "code" }],
      [{ column: "code" }],
      [{ column: "code", order: "desc" }],
    ])
  })

  it("deferrable unique and primary key", async () => {
    const table = await logTable({
      primaryKey: { columns: ["id"], deferrable: "initiallyDeferred" },
      uniques: [
        { name: "log_code_key", columns: ["code"], deferrable: "deferrable" },
        { name: "log_qty_key", columns: ["qty"] },
        { name: "log_price_key", columns: ["price"], deferrable: "no" },
      ],
    })
    expect(table.primaryKey).toEqual({
      name: "log_pkey",
      columns: ["id"],
      deferrable: "initiallyDeferred",
    })
    // «no» — значення за замовчуванням: у знімку його немає, як і в похідних
    // таблиць видів 1С, тож одна форма на один стан.
    expect(table.uniques).toEqual([
      {
        name: "log_code_key",
        columns: ["code"],
        nullsNotDistinct: false,
        deferrable: "deferrable",
      },
      { name: "log_price_key", columns: ["price"], nullsNotDistinct: false },
      { name: "log_qty_key", columns: ["qty"], nullsNotDistinct: false },
    ])
  })

  it("notNull reaches the snapshot verbatim, nothing derived", async () => {
    const table = await logTable({
      columns: [
        {
          id: uuid(1),
          name: "id",
          physicalName: "id",
          type: "UUID",
          notNull: true,
        },
        {
          id: uuid(2),
          name: "seq",
          physicalName: "seq",
          type: "BigInt",
          identity: "byDefault",
          notNull: true,
        },
        { id: uuid(3), name: "code", physicalName: "code", type: "Text" },
      ],
      primaryKey: { columns: ["id"] },
    })
    expect(table.columns.map((c) => [c.name, c.notNull])).toEqual([
      ["id", true],
      ["seq", true],
      ["code", false],
    ])
  })

  it("column collation", async () => {
    const table = await logTable({
      columns: [
        ...columns,
        {
          id: uuid(5),
          name: "title",
          physicalName: "title",
          type: "Text",
          collation: { name: "und-x-icu" },
        },
      ],
    })
    expect(table.columns.find((c) => c.name === "title")).toEqual({
      name: "title",
      type: "text",
      notNull: false,
      collation: { name: "und-x-icu" },
      origin: { elementId: uuid(5) },
    })
  })

  it("collation and opclass carry schema and name as separate parts", async () => {
    // Крапка — частина імені колляції `en_US.utf8` з `pg_catalog`, а не
    // межа схеми: структурна форма розводить два різні об'єкти, які рядок
    // `en_US.utf8` злив би в одне написання.
    const titled = (collation: Record<string, string>) =>
      logTable({
        columns: [
          ...columns,
          {
            id: uuid(5),
            name: "title",
            physicalName: "title",
            type: "Text",
            collation,
          },
        ],
        indexes: [
          {
            name: "log_title_idx",
            keys: [
              {
                column: "title",
                collation,
                opclass: { schema: "ext", name: "text_ops" },
              },
            ],
          },
        ],
      })
    const catalogCollation = await titled({ name: "en_US.utf8" })
    const schemaCollation = await titled({ schema: "en_US", name: "utf8" })
    const title = (table: PhysicalTable) =>
      table.columns.find((c) => c.name === "title")!
    expect(title(catalogCollation).collation).toEqual({ name: "en_US.utf8" })
    expect(title(schemaCollation).collation).toEqual({
      schema: "en_US",
      name: "utf8",
    })
    expect(schemaCollation.indexes[0]!.keys[0]).toEqual({
      column: "title",
      opclass: { schema: "ext", name: "text_ops" },
      collation: { schema: "en_US", name: "utf8" },
    })
    expect(JSON.stringify(catalogCollation)).not.toEqual(
      JSON.stringify(schemaCollation)
    )
  })

  it("collation and opclass reject the string form and pg_catalog schema", async () => {
    for (const collation of ["C", { schema: "pg_catalog", name: "C" }]) {
      const result = await compileLog({
        columns: [
          ...columns,
          {
            id: uuid(5),
            name: "title",
            physicalName: "title",
            type: "Text",
            collation,
          },
        ],
      })
      expect(result.ok, JSON.stringify(collation)).toBe(false)
    }
  })

  it("1C kinds snapshot unchanged", async () => {
    const result = await compile(kitchenSink())
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const physical = result.model!.physical
    // Знімок похідних таблиць видів 1С (усе, крім CustomTable `ledger`,
    // `ledger_tag`, `note` і таблиць джерел прав `crew`, `role_grant`)
    // побайтно той самий, що до появи нових полів: хеш зафіксовано до зміни.
    // Оновлено свідомо разом із константою `MainColor` фікстури: єдина
    // різниця — її власна таблиця `main_color`. Потім додано `COLLATE "C"`
    // колонкам `_type` поліморфних пар — єдина різниця знімка. Далі `required`
    // рядка отримав CHECK непорожнього (`nonempty`, `required` шапки) — єдина
    // різниця знімка. Далі в реквізити й константи фікстури додано об'єктні
    // форми типового значення (`fill`, `empty`) — нові колонки й таблиці
    // констант, а наявні таблиці лишилися тими самими.
    // Далі в довідник `Item` додано реквізити з `unique: "ignoreCase"` і
    // `uniqueWithin` — нові колонки, ключ і індекси лише його таблиці.
    // Далі в спільні реквізити фікстури додано межі числа й формат рядка — нові
    // CHECK `bounds` і `format` та колонки `Item`.
    // Далі додано складені індекси `indexes` довідника, документа і їхніх ТЧ.
    // Далі додано довідник «Користувачі» (`role: "users"`) — нова таблиця
    // `users`, решта знімка та сама.
    // Далі `Item` і `Sale` отримали `trackAuthor` — колонки `created_by_id`,
    // `updated_by_id` з FK на `users` та їхні індекси лише в цих двох таблицях.
    // Далі додано довідник членства `Member` — нова таблиця `member` з
    // унікальністю (`org_id`, `account_id`), решта знімка та сама.
    // Далі «Користувачі» ввімкнули платформний шар — нова таблиця
    // `simetra.identities`; без неї хеш той самий, що до шару.
    // Далі носії прав отримали денормалізовані копії — нові колонки
    // з `origin.copyOf` та їхні індекси в `item`, `sale` і їхніх ТЧ; без них
    // хеш той самий, що до копій. CHECK `user_kind` «Користувачів» розширено
    // службовими видами (ПМ1) — теж зсуває знімок.
    // Далі кожен проєкт отримав таблицю платформи `simetra.signal_outbox`;
    // без неї хеш той самий.
    // Далі стандартне найменування довідника стало `indexed` — пошуковий
    // індекс `(…, description, id)` у кожній таблиці довідника.
    // Далі додано довідник-файл `Attachment` (`storage`) — нова таблиця
    // `attachment` і таблиці сховища файлів `simetra.storage_*`; без них хеш
    // той самий.
    // Далі поля пошуку дали нормалізовану колонку й індекс `text_pattern_ops`
    // рядковому полю пошуку довідника й документа (типово — найменуванню).
    // Далі нормалізована колонка стала обмеженим префіксом
    // `left(lower(…), N)`: повне значення не влазило в рядок btree.
    // Далі довідник `Partner` дістав умовний `publicRead` (kitchen-sink) — і
    // колонку `published boolean NOT NULL DEFAULT false`, тож хеш змінився.
    // Далі умовний `publicRead` дістав і `Item` з ТЧ: шапка — колонку
    // `published`, рядки `item_barcodes` — копії `published` і `deletion_mark`
    // шапки з індексами копій (Р-D1-9).
    // Далі додано нумератор `Orders` фікстури (спільний числовий, 12 цифр) і
    // його споживачів — довідник `Label`, документ `Receipt`: нові таблиці
    // `label` і `receipt`; числовий код `Item` у 12 цифр став `bigint`
    // (`docs/architecture/numbering.md` «Нумератор і призначення»), решта знімка та сама.
    // Далі регістр залишків дістав індекси коду ключа на рухах і обох
    // похідних таблицях, а виміри-масиви — `CHECK` форми (`docs/architecture/registers.md`
    // «Таблиці й правила компілятора»); вимір `Json` регістра накопичення став
    // помилкою, тож kitchen-sink його більше не має.
    // Далі з таблиць шапки зняли колонку `number_period` і `UNIQUE` номера й
    // коду (нумерація «Лічильник і реєстр номерів»: унікальність тримає реєстр
    // номерів) — довідник отримав пошуковий індекс коду `(…, code, id)`, решта
    // знімка та сама. Далі документ і ключ ТЧ втратили `DEFAULT
    // gen_random_uuid()`: документ пише ядро команд з клієнтським id, решта
    // знімка та сама. Далі `turnovers_month` дістав покривний індекс `(носій,
    // month) INCLUDE (виміри, ресурси)` (`docs/architecture/registers.md`
    // «Таблиці й правила компілятора»). Далі колонки ключа з typmod у виразах
    // індексів коду приведено до базового типу (`label::character varying`).
    // Далі вираз коду ключа — у канонічному (не pretty) друці
    // `pg_get_indexdef`, як його читає designer: `(label)::character varying`.
    // Далі шапка документа дістала `UNIQUE (id, posted)`, а рухи реєстратора —
    // `recorder_posted`, `rec_<мітка>`, відкладений FK і частковий індекс
    // (`docs/architecture/posting.md` «Інваріант реєстратора»).
    // Далі поле пошуку під `contains`, яке не є головним представленням,
    // втратило нормалізовану колонку й індекс (ADR-0097): у фікстурі це
    // `description_search` таблиці `item`, решта знімка та сама.
    // Далі значення перерахувань ідуть у порядку оголошення: у знімку
    // інший лише порядок міток у `CHECK` переліку.
    // Далі власні реквізити довідника з групами (`Item`) тримає CHECK
    // `required` чи `folder` замість `NOT NULL` — решта таблиць та сама.
    // Далі індекс назви довідника з групами починається з `is_folder DESC`:
    // інший лише він.
    // Далі період регістра відомостей тримає `CHECK` обрізання
    // (`docs/architecture/registers.md` «Періодичність регістра відомостей»); без
    // нього хеш той самий.
    const derived = {
      tables: physical.tables.filter(
        (t) =>
          ![
            "ledger",
            "ledger_tag",
            "note",
            "crew",
            "role_grant",
            "source_role",
            "signal_outbox",
            "number_counters",
            "numbers",
            "storage_usage",
            "storage_quota",
            "storage_pending",
            "attachment",
            // Довідник ролі «мови» фікстури: поза предметом цього дайджесту.
            "languages",
          ].includes(t.name)
      ),
      enumTypes: physical.enumTypes,
    }
    const digest = createHash("sha256")
      .update(JSON.stringify(derived))
      .digest("hex")
    expect(digest).toBe(
      "7596cb9201e9f1195aa7ba79e17e6eb791f5150616e690063ce3c8e1ea5282ab"
    )
  })
})
