import {
  COMMAND_CORE_ERRORS,
  operationFactsOf,
  runtimeObjectSchema,
  type CommandError,
  type MetadataRef,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
  CommandFailure,
} from "simetra/model"
import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, kernelHashOf } from "simetra/compiler"
import {
  GAUGE_TABLE,
  compileRights,
  gaugeLineCheckLayer,
  gaugeRowRule,
  policyDomain,
  withSql,
} from "../../compiler/__tests__/fixtures/rights"
import {
  catalogEntryRegister,
  registerColumn,
} from "../../model/runtime/__tests__/entries"
import {
  logsDatabaseError,
  mapDatabaseError,
  refOf,
  targetError,
  type ErrorPhase,
} from "../errors"
import type { DatabaseError } from "../port"
import { orgMember, organization, rootCatalog, sample } from "./fixtures"

// Обмеження каталогу — лише те, що читає мапінг; решта об'єкта — `sample`.
// CHECK тут немає: його колонку дає лише компілятор, тож мапінг
// `23514` перевіряється на скомпільованому каталозі нижче.
const object: RuntimeObject = runtimeObjectSchema.parse({
  ...sample,
  constraints: [
    { name: "sample_pkey", kind: "primaryKey", columns: ["id"] },
    { name: "sample_code_key", kind: "unique", columns: ["code_col"] },
    { name: "sample_link_fkey", kind: "foreignKey", columns: ["link_col"] },
    {
      name: "sample_subject_key",
      kind: "unique",
      columns: ["subject_type", "subject_col", "note_col"],
    },
  ],
  tabularSections: sample.tabularSections.map((s) => ({
    ...s,
    constraints: [
      ...s.constraints,
      { name: "sample_lines_qty_key", kind: "unique", columns: ["qty_col"] },
      {
        name: "sample_lines_qty_fkey",
        kind: "foreignKey",
        columns: ["qty_col"],
      },
    ],
  })),
})

// Друга ТЧ дзеркала має ім'я основної таблиці `sample` в іншій схемі:
// `TABLE` помилки — без схеми, тож `sample` у каталозі неоднозначна.
const mirror: RuntimeObject = runtimeObjectSchema.parse({
  ...sample,
  id: "00000000-0000-4000-8000-000000000002",
  name: "Mirror",
  kindLabel: "mirror",
  table: { schema: "audit", name: "mirror" },
  constraints: [
    { name: "mirror_code_key", kind: "unique", columns: ["code_col"] },
  ],
  tabularSections: [
    {
      ...sample.tabularSections[0],
      table: { schema: "audit", name: "mirror_lines" },
    },
    {
      ...sample.tabularSections[0],
      id: "00000000-0000-4000-8000-000000000052",
      name: "copies",
      table: { schema: "audit", name: "sample" },
    },
  ],
})

const catalog: RuntimeCatalog = {
  format: 1,
  sortLanguage: "en-US",
  timezone: "UTC",
  platformVersion: "0.0.0-test",
  snapshotHash: "hash",
  scopeKinds: false,
  objects: [object, mirror],
}

const phase = { kind: "write" as const, object, operation: "update" as const }
const ref = { kind: "Catalog" as const, name: "Sample" }

const db = (fields: Partial<DatabaseError>): DatabaseError => ({
  message: "boom",
  connectionLost: false,
  ...fields,
})

const map = (fields: Partial<DatabaseError>): CommandError =>
  mapDatabaseError(db(fields), catalog, phase)
const onCommit = (fields: Partial<DatabaseError>): CommandError =>
  mapDatabaseError(db(fields), catalog, undefined)

const internal = { code: "command.internal" }

describe("mapDatabaseError", () => {
  it("a lost connection is command.unavailable whatever the code", () => {
    expect(
      map({
        code: "42501",
        message: "command.forbidden",
        detail: "no-right",
        connectionLost: true,
      })
    ).toEqual({ code: "command.unavailable" })
  })

  // Р11 ПГ-5: відмови сховища — `command.rejected` з причиною `storage.<причина>`
  it.each(["attach-missing", "attach-invalid", "quota-exceeded"])(
    "the storage refusal %s is command.rejected with its reason",
    (detail) => {
      const expected = { code: "command.rejected", reason: `storage.${detail}` }
      expect(
        map({ code: "SF001", message: "storage.rejected", detail })
      ).toEqual(expected)
      expect(
        onCommit({ code: "SF001", message: "storage.rejected", detail })
      ).toEqual(expected)
    }
  )

  it.each([
    ["a detail outside the closed list", "SF001", "storage.rejected", "x"],
    ["no detail", "SF001", "storage.rejected", undefined],
    ["another message", "SF001", "boom", "attach-missing"],
    ["another code", "P0001", "storage.rejected", "attach-missing"],
  ])(
    "a storage refusal with %s is command.internal",
    (_, code, message, detail) => {
      expect(map({ code, message, ...(detail ? { detail } : {}) })).toEqual(
        internal
      )
    }
  )

  it.each(["phase", "missing", "malformed", "unknown-action"])(
    "command.context keeps the allowed detail %s",
    (detail) => {
      expect(
        map({ code: "42501", message: "command.context", detail })
      ).toEqual({ code: "command.context", detail })
    }
  )

  it.each([
    "no-right",
    "new-carrier",
    "effect",
    "rights-context",
    "escalation",
    "delta-domain",
    "role-in-use",
    "last-full-access",
    "max-holders",
  ])("command.forbidden keeps the allowed reason %s", (reason) => {
    expect(
      map({ code: "42501", message: "command.forbidden", detail: reason })
    ).toEqual({ code: "command.forbidden", reason, operation: "update" })
  })

  it.each([
    ["a read phase", { kind: "read" as const, object }],
    ["COMMIT", undefined],
  ])("command.forbidden of %s names no operation", (_, at) => {
    expect(
      mapDatabaseError(
        db({ code: "42501", message: "command.forbidden", detail: "no-right" }),
        catalog,
        at
      )
    ).toEqual({ code: "command.forbidden", reason: "no-right" })
  })

  // Запобіжник агента стоїть на таблиці B, а міняв агент A: названо B — лише за
  // переліком каталогу
  describe("handler-reads-adopted names the object whose table carries the guard", () => {
    const guard = (schema: string, name: string, owner: MetadataRef) => ({
      table: { schema, name },
      object: owner,
    })
    const FACTS = { kind: "InformationRegister" as const, name: "Facts" }
    const TWIN = { kind: "Catalog" as const, name: "Twin" }
    const guarded: RuntimeCatalog = {
      ...catalog,
      agentGuards: [
        guard("audit", "mirror", { kind: "Catalog", name: "Mirror" }),
        // Регістра в розділі `registers` тут немає
        guard("public", "facts", FACTS),
        guard("audit", "facts", TWIN),
      ],
    }
    const refused = (
      over: RuntimeCatalog,
      where: ErrorPhase | undefined,
      table: Pick<DatabaseError, "schema" | "table">
    ) =>
      mapDatabaseError(
        db({
          code: "42501",
          message: "command.forbidden",
          detail: "handler-reads-adopted",
          ...table,
        }),
        over,
        where
      )
    const reason = {
      code: "command.forbidden",
      reason: "handler-reads-adopted",
    }

    it.each([
      [
        "another object",
        "audit",
        "mirror",
        { kind: "Catalog", name: "Mirror" },
      ],
      ["a register the catalog does not read", "public", "facts", FACTS],
      ["the namesake table of another schema", "audit", "facts", TWIN],
    ])("%s, in a phase and on COMMIT", (_, schema, table, expected) => {
      const error = { ...reason, object: expected }
      expect(refused(guarded, phase, { schema, table })).toEqual(error)
      expect(refused(guarded, undefined, { schema, table })).toEqual(error)
    })

    it.each([
      ["no table", guarded, {}],
      ["no schema", guarded, { table: "mirror" }],
      // Таблиця фази є в каталозі, та запобіжника перелік на ній не знає
      [
        "a table outside the list",
        guarded,
        { schema: "public", table: "sample" },
      ],
      [
        "a catalog without the list",
        catalog,
        { schema: "audit", table: "mirror" },
      ],
    ])("%s gives the same refusal without an object", (_, over, table) => {
      // Без `operation` теж: дія фази — не над тим об'єктом, що названо
      expect(refused(over, phase, table)).toEqual(reason)
    })

    it("another reason names no object whatever the table", () => {
      expect(
        mapDatabaseError(
          db({
            code: "42501",
            message: "command.forbidden",
            detail: "no-right",
            schema: "audit",
            table: "mirror",
          }),
          guarded,
          phase
        )
      ).toEqual({
        code: "command.forbidden",
        reason: "no-right",
        operation: "update",
      })
    })
  })

  it.each([
    [
      "keeps handler-reads-adopted with its object",
      {
        code: "command.forbidden",
        reason: "handler-reads-adopted",
        object: ref,
        operation: "update",
      },
      {
        code: "command.forbidden",
        reason: "handler-reads-adopted",
        object: ref,
      },
    ],
    [
      "reduces any other forbidden to subordinate",
      { code: "command.forbidden", reason: "no-right", object: ref },
      { code: "command.forbidden", reason: "subordinate" },
    ],
    [
      "does not take the reason of another code for the guard",
      {
        code: "command.rejected",
        reason: "handler-reads-adopted",
        object: ref,
      },
      { code: "command.rejected", reason: "handler-reads-adopted" },
    ],
  ] as [string, CommandError, CommandError][])(
    "a mark target phase %s",
    (_, error, expected) => {
      expect(targetError(error)).toStrictEqual(expected)
    }
  )

  it("a write refused by RLS is command.forbidden rls with the phase", () => {
    expect(
      map({ code: "42501", message: "new row violates row-level security" })
    ).toEqual({
      code: "command.forbidden",
      reason: "rls",
      object: ref,
      operation: "update",
    })
  })

  it.each(["phase", "no-right"])(
    "42501 with a foreign message and DETAIL %s is an RLS refusal",
    (detail) => {
      expect(map({ code: "42501", message: "app.error", detail })).toEqual({
        code: "command.forbidden",
        reason: "rls",
        object: ref,
        operation: "update",
      })
    }
  )

  it("an RLS refusal in a read names the object without an operation", () => {
    expect(
      mapDatabaseError(db({ code: "42501" }), catalog, { kind: "read", object })
    ).toEqual({ code: "command.forbidden", reason: "rls", object: ref })
  })

  it.each([
    ["a main table", "mirror", { kind: "Catalog", name: "Mirror" }],
    ["a section table", "sample_lines", { kind: "Catalog", name: "Sample" }],
    [
      "another section table",
      "mirror_lines",
      { kind: "Catalog", name: "Mirror" },
    ],
  ])(
    "an RLS refusal on COMMIT names the object of %s",
    (_, table, expected) => {
      expect(onCommit({ code: "42501", message: "rls", table })).toEqual({
        code: "command.forbidden",
        reason: "rls",
        object: expected,
      })
    }
  )

  it("an RLS refusal on COMMIT with an ambiguous table names no object", () => {
    expect(
      onCommit({ code: "42501", message: "rls", table: "sample" })
    ).toEqual({ code: "command.forbidden", reason: "rls" })
  })

  it.each([
    ["version", "7", { currentVersion: 7 }],
    ["exists", undefined, {}],
    // CAS за полями: та сама форма, що й `version`, — лише поточна версія.
    [COMMAND_CORE_ERRORS.conflict.fields, "7", { currentVersion: 7 }],
  ])("command.conflict %s", (reason, hint, extra) => {
    expect(
      map({ code: "P0001", message: "command.conflict", detail: reason, hint })
    ).toEqual({ code: "command.conflict", reason, object: ref, ...extra })
  })

  it("a conflict outside a phase names no object", () => {
    expect(
      onCommit({ code: "P0001", message: "command.conflict", detail: "exists" })
    ).toEqual({ code: "command.conflict", reason: "exists" })
  })

  it.each([
    ["context", { code: "42501", message: "command.context", detail: "x" }],
    ["context", { code: "42501", message: "command.context" }],
    [
      "forbidden",
      { code: "42501", message: "command.forbidden", detail: "rls" },
    ],
    [
      "forbidden",
      { code: "42501", message: "command.forbidden", detail: "Key (id)=(1)" },
    ],
    ["conflict", { code: "P0001", message: "command.conflict", detail: "x" }],
    [
      "conflict",
      {
        code: "P0001",
        message: "command.conflict",
        detail: "version",
        hint: "1.5",
      },
    ],
    [
      "conflict",
      {
        code: "P0001",
        message: "command.conflict",
        detail: "version",
        hint: "9007199254740992",
      },
    ],
    ["invalid", { code: "22023", message: "command.invalid" }],
    // Той самий код і `DETAIL` з переліку, але повідомлення не ядра: так може
    // кинути SQL-обробник застосунку.
    ["conflict", { code: "P0001", message: "app.error", detail: "version" }],
    ["invalid", { code: "22023", message: "app.error", detail: "code_col" }],
    [
      "conflict",
      {
        code: "P0001",
        message: "command.conflict",
        detail: "version",
        hint: "-5",
      },
    ],
    [
      "conflict",
      {
        code: "P0001",
        message: "command.conflict",
        detail: "version",
        hint: "+7",
      },
    ],
    [
      "conflict",
      {
        code: "P0001",
        message: "command.conflict",
        detail: "version",
        hint: "0",
      },
    ],
  ])(
    "command.%s outside the allowed T0 values is command.internal",
    (_, fields) => {
      expect(map(fields)).toEqual(internal)
    }
  )

  it.each<[string, { path: string } | { reason: string }]>([
    ["code_col", { path: "code" }],
    ["subject_type", { path: "subject" }],
    ["subject_col", { path: "subject" }],
    ["id", { path: "ref" }],
    ["tabular.sample_lines", { path: "lines" }],
    ["tabular.sample_lines.qty_col", { path: "lines.qty" }],
    ["tabular.sample_lines.id", { path: "lines.ref" }],
    // Причини — з T0: прибрана з переліку причина ламає свій рядок таблиці.
    ...[
      COMMAND_CORE_ERRORS.invalid.create,
      COMMAND_CORE_ERRORS.invalid.item,
      COMMAND_CORE_ERRORS.invalid.tabular,
      COMMAND_CORE_ERRORS.invalid.expectedVersion,
      COMMAND_CORE_ERRORS.invalid.expectedValues,
      COMMAND_CORE_ERRORS.invalid.mark,
      COMMAND_CORE_ERRORS.invalid.predefined,
      COMMAND_CORE_ERRORS.invalid.marked,
    ].map((reason): [string, { reason: string }] => [reason, { reason }]),
    ["missing_col", { reason: "unknown" }],
    ["tabular.sample_lines.missing_col", { reason: "unknown" }],
    ["tabular.mirror_lines", { reason: "unknown" }],
  ])("22023 DETAIL %s maps to %o", (detail, fields) => {
    expect(map({ code: "22023", message: "command.invalid", detail })).toEqual({
      code: "command.invalid",
      ...fields,
      ...("path" in fields ? { pathKind: "attribute", object: ref } : {}),
    })
  })

  it("22023 command.invalid outside a phase is command.internal", () => {
    expect(
      onCommit({
        code: "22023",
        message: "command.invalid",
        detail: "code_col",
      })
    ).toEqual(internal)
  })

  it.each([
    ["sample", "sample_link_fkey", { path: "link" }],
    ["sample_lines", "sample_lines_qty_fkey", { path: "lines.qty" }],
  ])(
    "23503 on %s is command.invalid by the catalog FK",
    (table, constraint, f) => {
      expect(map({ code: "23503", table, constraint })).toEqual({
        code: "command.invalid",
        ...f,
        pathKind: "attribute",
        object: ref,
      })
    }
  )

  // `docs/architecture/server-command.md` «Помилки»: `TABLE` і обмеження
  // Postgres дає за таблицею, що посилається, — у видаленні це чужий об'єкт чи
  // FK тієї самої таблиці (батько ієрархії).
  const deleting = (target: RuntimeObject): ErrorPhase => ({
    kind: "write",
    object: target,
    operation: "delete",
  })
  it.each([
    ["the same table (self reference)", object, "sample", "sample_link_fkey"],
    ["another object", mirror, "sample_lines", "sample_lines_qty_fkey"],
    ["an unknown table", object, "elsewhere", "elsewhere_fkey"],
  ])(
    "23503 in a delete phase from %s is command.invalid referenced of the phase object",
    (_, target, table, constraint) => {
      expect(
        mapDatabaseError(
          db({ code: "23503", table, constraint }),
          catalog,
          deleting(target)
        )
      ).toEqual({
        code: "command.invalid",
        reason: "referenced",
        object: refOf(target),
      })
    }
  )

  // Відкладений FK — на `COMMIT`, без фази:
  // `docs/architecture/server-command.md` «Помилки», за видаленнями транзакції.
  it.each([
    ["one deleted object", [mirror], { object: refOf(mirror) }],
    [
      "the same object deleted twice",
      [mirror, mirror],
      { object: refOf(mirror) },
    ],
    ["two deleted objects", [object, mirror], {}],
  ])("23503 on COMMIT after %s is command.invalid referenced", (_, d, f) => {
    expect(
      mapDatabaseError(
        db({
          code: "23503",
          table: "sample_lines",
          constraint: "sample_lines_qty_fkey",
        }),
        catalog,
        undefined,
        d
      )
    ).toEqual({ code: "command.invalid", reason: "referenced", ...f })
  })

  // Видалення транзакції діють лише на `COMMIT`: фаза зміни мапить свій FK.
  it("23503 in an update phase keeps the FK path whatever the deletes", () => {
    expect(
      mapDatabaseError(
        db({ code: "23503", table: "sample", constraint: "sample_link_fkey" }),
        catalog,
        phase,
        [mirror]
      )
    ).toEqual({
      code: "command.invalid",
      path: "link",
      pathKind: "attribute",
      object: ref,
    })
  })

  it.each([
    ["sample", "sample_code_key"],
    ["sample", "missing_fkey"],
  ])("23503 on %s with a non-FK constraint %s is command.internal", (t, c) => {
    expect(map({ code: "23503", table: t, constraint: c })).toEqual(internal)
  })

  // Рядок ТЧ без номера шляху не має: `lines.qty` вказував би на всю колонку
  it.each([
    ["sample", "code_col", ["code"], { path: "code", pathKind: "attribute" }],
    [
      "sample",
      "subject_type",
      ["subject"],
      { path: "subject", pathKind: "attribute" },
    ],
    ["sample_lines", "qty_col", ["lines.qty"], {}],
  ])(
    "23502 on %s.%s is command.constraint notNull",
    (table, column, attrs, place) => {
      expect(map({ code: "23502", table, column })).toEqual({
        code: "command.constraint",
        kind: "notNull",
        attributes: attrs,
        ...place,
        object: ref,
      })
    }
  )

  // Нумерація: `22023` з власним `MESSAGE`, а не `command.invalid` ядра
  it("numbering.overflow is command.invalid number-overflow with the path of the number", () => {
    expect(
      map({
        code: "22023",
        message: "numbering.overflow",
        table: "sample",
        column: "code_col",
      })
    ).toEqual({
      code: "command.invalid",
      reason: "number-overflow",
      path: "code",
      pathKind: "attribute",
      object: ref,
    })
  })

  it("numbering.overflow on a section column keeps the section path", () => {
    expect(
      map({
        code: "22023",
        message: "numbering.overflow",
        table: "sample_lines",
        column: "qty_col",
      })
    ).toEqual({
      code: "command.invalid",
      reason: "number-overflow",
      path: "lines.qty",
      pathKind: "attribute",
      object: ref,
    })
  })

  it("numbering.prefix is command.invalid number-prefix without a path", () => {
    expect(map({ code: "22023", message: "numbering.prefix" })).toEqual({
      code: "command.invalid",
      reason: "number-prefix",
    })
  })

  it.each([
    // зламані аргументи тригера — не причина нумерації
    ["numbering.config", {}],
    ["numbering.other", {}],
    // повідомлення причини від іншої пари коду
    ["numbering.prefix", { code: "P0001" }],
    [
      "numbering.overflow",
      { code: "P0001", table: "sample", column: "code_col" },
    ],
    // переповнення без таблиці чи колонки не має шляху
    ["numbering.overflow", {}],
    ["numbering.overflow", { table: "sample", column: "no_such_col" }],
    ["numbering.overflow", { table: "no_such_table", column: "code_col" }],
  ])("%s with %o is command.internal", (message, fields) => {
    expect(map({ code: "22023", message, ...fields })).toEqual(internal)
  })

  // Відмови функцій ключів принципала (спека ключів §5.3): `MESSAGE` — код,
  // на фазі запису — з об'єктом і дією, як `principal.not-pending`.
  it.each([
    "principal.not-machine",
    "principal.key-limit",
    "principal.own-session-key",
  ])("%s is its code on the phase object, without the DETAIL", (message) => {
    const fields = { code: "P0001", message, detail: "secret-row-value" }
    expect(map(fields)).toEqual({
      code: message,
      object: ref,
      operation: "update",
    })
    expect(
      mapDatabaseError(db(fields), catalog, { kind: "read", object })
    ).toEqual({ code: message })
  })

  // Ключ сесії помер посеред функції ключів: відмова сесії, а не конфлікт.
  it("P0001 command.unauthenticated is command.unauthenticated", () => {
    const fields = {
      code: "P0001",
      message: "command.unauthenticated",
      detail: "secret-row-value",
    }
    expect(map(fields)).toEqual({ code: "command.unauthenticated" })
    expect(onCommit(fields)).toEqual({ code: "command.unauthenticated" })
  })

  it.each([
    ["principal.not-machine", "22023"],
    ["principal.key-limit", "P0002"],
    ["command.unauthenticated", "22023"],
    ["principal.not-machine-x", "P0001"],
  ])("%s under %s is command.internal", (message, code) => {
    expect(map({ code, message })).toEqual(internal)
  })

  it("posted is command.invalid posted without a path", () => {
    expect(
      map({
        code: "P0001",
        message: "document.posted",
        detail: "secret-row-value",
        table: "sample",
        column: "code_col",
      })
    ).toEqual({ code: "command.invalid", reason: "posted" })
  })

  it.each([
    ["document.not-posted", "not-posted"],
    ["document.deletion-marked", "deletion-marked"],
  ])("%s is command.invalid %s without a path", (message, reason) => {
    expect(
      map({
        code: "P0001",
        message,
        detail: "secret-row-value",
        table: "sample",
        column: "code_col",
      })
    ).toEqual({ code: "command.invalid", reason })
  })

  it.each([
    ["document.not-posted", { code: "22023" }],
    ["document.deletion-marked", { code: "22023" }],
    ["document.not-posted-x", {}],
  ])("%s with %o is command.internal", (message, fields) => {
    expect(map({ code: "P0001", message, ...fields })).toEqual(internal)
  })

  // Правила групи: `TABLE` і `COLUMN` дають реквізит, а рядки групи — ТЧ.
  it.each([
    ["folder.fixed", "sample", "code_col", { path: "code", object: ref }],
    ["folder.parent", "sample", "id", { path: "ref", object: ref }],
    [
      "folder.attribute",
      "sample",
      "subject_type",
      { path: "subject", object: ref },
    ],
    [
      "folder.lines",
      "sample_lines",
      "parent_id",
      { path: "lines", object: ref },
    ],
    // SQL застосунку може кинути ту саму пару з чужим місцем
    ["folder.lines", "sample", "code_col", {}],
    ["folder.fixed", "nowhere", "code_col", {}],
    ["folder.attribute", "sample", "secret", {}],
  ])("%s of %s.%s is command.invalid with %o", (message, table, column, at) => {
    const expected = {
      code: "command.invalid",
      reason: message,
      ...at,
      ...("path" in at ? { pathKind: "attribute" } : {}),
    }
    const fields = { code: "P0001", message, table, column, detail: "secret" }
    expect(map(fields)).toEqual(expected)
    expect(map({ ...fields, code: "22023" })).toEqual(internal)
  })

  it("a required attribute of an item is the refusal of an empty NOT NULL column", () => {
    expect(
      map({
        code: "23502",
        message: "folder.item-required",
        table: "sample",
        column: "code_col",
      })
    ).toEqual({
      code: "command.constraint",
      kind: "notNull",
      attributes: ["code"],
      path: "code",
      pathKind: "attribute",
      object: ref,
    })
  })

  // Читання для контролю залишку й функції ключів принципала відмовляють поза
  // `READ COMMITTED`: вада платформи (як `hierarchy.isolation`), а не відмова
  // користувача.
  it.each([
    "balance-check.isolation",
    "document-moment.isolation",
    "hierarchy.isolation",
    "principal-key.isolation",
  ])("0A000 %s is command.internal", (message) => {
    expect(map({ code: "0A000", message })).toEqual(internal)
  })

  it.each([
    ["app.posted", {}],
    ["posted", {}],
    // повідомлення причини від іншої пари коду
    ["document.posted", { code: "22023" }],
  ])("%s with %o is command.internal", (message, fields) => {
    expect(map({ code: "P0001", message, ...fields })).toEqual(internal)
  })

  it("a numbering message does not carry the DETAIL of a row into the error", () => {
    expect(
      JSON.stringify(
        map({
          code: "22023",
          message: "numbering.prefix",
          detail: "secret-row-value",
          hint: "secret-row-value",
        })
      )
    ).not.toContain("secret")
  })

  it("23502 on an unknown column is command.internal", () => {
    expect(map({ code: "23502", table: "sample", column: "x" })).toEqual(
      internal
    )
  })

  it.each([
    ["23505", "sample", "sample_code_key", "unique", ["code"]],
    ["23505", "sample", "sample_subject_key", "unique", ["subject", "note"]],
    ["23505", "sample_lines", "sample_lines_qty_key", "unique", ["lines.qty"]],
  ])(
    "%s on %s by %s is command.constraint",
    (code, table, constraint, kind, attributes) => {
      expect(map({ code, table, constraint })).toEqual({
        code: "command.constraint",
        kind,
        attributes,
        object: ref,
      })
    }
  )

  it("a taken record key names the register, whatever document wrote it", () => {
    const rates = {
      kind: "InformationRegister" as const,
      name: "DocRates",
    }
    // Документ фази — `sample`; хто пише в регістр, відмова не питає
    const written: RuntimeCatalog = {
      ...catalog,
      registers: [
        {
          ...catalogEntryRegister(),
          ...rates,
          id: "00000000-0000-4000-8000-000000000301",
          fields: [],
          virtualTables: [],
          movements: {
            table: { schema: "public", name: "doc_rates" },
            columns: [
              registerColumn("period", "period"),
              registerColumn("item", "item_id"),
              registerColumn("recorder", "recorder_id", {
                pair: { typeColumn: "recorder_type", targets: [] },
              }),
            ].map((c) => ({ ...c, pgType: "uuid", castType: "uuid" })),
            key: ["recorder_type", "recorder_id", "line_number"],
          },
          constraints: [
            {
              name: "doc_rates_pkey",
              kind: "primaryKey",
              columns: ["recorder_type", "recorder_id", "line_number"],
            },
            {
              name: "doc_rates_item_period_key",
              kind: "unique",
              columns: ["item_id", "period", "recorder_type", "recorder_id"],
            },
          ],
        } as RuntimeRegister,
      ],
    }
    const taken = {
      code: "23505",
      message: "duplicate key value",
      connectionLost: false,
      table: "doc_rates",
      constraint: "doc_rates_item_period_key",
      detail: "Key (item, period)=(42, 2026-03-05) already exists.",
    }
    const error = mapDatabaseError(taken, written, phase)
    expect(error).toEqual({
      code: "command.constraint",
      kind: "unique",
      reason: "register.record-key-taken",
      attributes: ["item", "period", "recorder"],
      object: rates,
    })
    expect(
      mapDatabaseError(
        { ...taken, constraint: "doc_rates_other_key" },
        written,
        phase
      )
    ).toMatchObject({ code: "command.internal" })
  })

  // `object` — об'єкт знайденої таблиці, не фази: рядок іншого об'єкта
  // (тригер фази) чи відкладене обмеження на `COMMIT`, де фази немає.
  const MIRROR = { kind: "Catalog" as const, name: "Mirror" }
  it.each<
    [string, ErrorPhase | undefined, Partial<DatabaseError>, CommandError]
  >([
    [
      "23502 on another object's table",
      phase,
      { code: "23502", table: "mirror", column: "code_col" },
      {
        code: "command.constraint",
        kind: "notNull",
        attributes: ["code"],
        path: "code",
        pathKind: "attribute",
        object: MIRROR,
      },
    ],
    [
      "23502 on another object's section",
      phase,
      { code: "23502", table: "mirror_lines", column: "qty_col" },
      {
        code: "command.constraint",
        kind: "notNull",
        attributes: ["lines.qty"],
        object: MIRROR,
      },
    ],
    [
      "23505 on another object's table",
      phase,
      { code: "23505", table: "mirror", constraint: "mirror_code_key" },
      {
        code: "command.constraint",
        kind: "unique",
        attributes: ["code"],
        object: MIRROR,
      },
    ],
    [
      "23503 deferred to COMMIT",
      undefined,
      {
        code: "23503",
        table: "sample_lines",
        constraint: "sample_lines_qty_fkey",
      },
      {
        code: "command.invalid",
        path: "lines.qty",
        pathKind: "attribute",
        object: ref,
      },
    ],
    [
      "23505 deferred to COMMIT",
      undefined,
      { code: "23505", table: "mirror", constraint: "mirror_code_key" },
      {
        code: "command.constraint",
        kind: "unique",
        attributes: ["code"],
        object: MIRROR,
      },
    ],
    [
      "23502 on COMMIT",
      undefined,
      // `sample` у каталозі неоднозначна (ТЧ дзеркала): лише таблиця ТЧ.
      { code: "23502", table: "sample_lines", column: "qty_col" },
      {
        code: "command.constraint",
        kind: "notNull",
        attributes: ["lines.qty"],
        object: ref,
      },
    ],
  ])("%s names the object of the table", (_, at, fields, expected) => {
    expect(mapDatabaseError(db(fields), catalog, at)).toEqual(expected)
  })

  it.each([
    ["23505", "sample_pkey"],
    ["23514", "sample_code_key"],
    ["23505", "missing_key"],
  ])("%s by a catalog constraint of another kind (%s) is internal", (c, n) => {
    expect(map({ code: c, table: "sample", constraint: n })).toEqual(internal)
  })

  it.each([
    ["hierarchy isolation", { code: "0A000", message: "hierarchy.isolation" }],
    ["an unexpected code", { code: "XX000" }],
    ["22P02 in a write", { code: "22P02" }],
    ["no code", {}],
  ])("%s is command.internal", (_, fields) => {
    expect(map(fields)).toEqual(internal)
  })

  // Межі часу й замка — відповідь, а не збій (`docs/architecture/server-command.md` «Час»): клієнт
  // повторює пізніше чи звужує запит; у будь-якій фазі й на `COMMIT`.
  it.each([
    ["55P03", "a write", "command.busy", phase],
    ["55P03", "a read", "command.busy", { kind: "read" as const, object }],
    ["57014", "a write", "command.timeout", phase],
    ["57014", "a read", "command.timeout", { kind: "read" as const, object }],
    ["57014", "no phase", "command.timeout", undefined],
  ])("%s in %s is %s and not logged", (code, _, expected, at) => {
    const mapped = mapDatabaseError(db({ code }), catalog, at)
    expect(mapped).toEqual({ code: expected })
    expect(logsDatabaseError(db({ code }), mapped)).toBe(false)
  })

  it("22P02 in a read is command.invalid", () => {
    expect(
      mapDatabaseError(db({ code: "22P02" }), catalog, { kind: "read", object })
    ).toEqual({
      code: "command.invalid",
    })
  })

  // Текст бази може нести дані рядка: жодне поле його не повторює.
  const leak = "Failing row contains (secret-value). Key (code)=(secret-value)"
  it.each([
    ["23502", { table: "sample", column: "code_col" }],
    ["23503", { table: "sample", constraint: "sample_link_fkey" }],
    ["23505", { table: "sample", constraint: "sample_code_key" }],
    ["23505", { table: "sample", constraint: "unknown" }],
    ["42501", {}],
    ["42501", { message: "command.forbidden" }],
    ["42501", { message: "command.context" }],
  ])("Postgres text of %s %o reaches no field", (code, fields) => {
    const error = map({
      code,
      message: leak,
      detail: leak,
      hint: leak,
      ...fields,
    })
    const failure = new CommandFailure(error)
    for (const text of [
      JSON.stringify(error),
      JSON.stringify(failure),
      failure.message,
      String(failure.cause),
    ]) {
      expect(text).not.toContain("secret-value")
      expect(text).not.toContain("Failing row")
    }
  })
})

/**
 * `23514` на каталозі з `buildRuntimeCatalog`: колонку CHECK дає компілятор,
 * тож тест не тримає форми, якої компілятор не будує.
 */
describe("mapDatabaseError on a compiled CHECK", () => {
  let compiled: RuntimeCatalog
  let gauge: RuntimeObject
  beforeAll(async () => {
    const { model, diagnostics } = await compileRights(
      withSql(policyDomain(gaugeLineCheckLayer()), gaugeRowRule())
    )
    expect(diagnostics).toEqual([])
    compiled = buildRuntimeCatalog(model!)
    gauge = compiled.objects.find((o) => o.name === "Gauge")!
  })
  const onGauge = (fields: Partial<DatabaseError>): CommandError =>
    mapDatabaseError(db({ table: GAUGE_TABLE, ...fields }), compiled, {
      kind: "write",
      object: gauge,
      operation: "update",
    })

  it.each([
    ["gauge_reading_bounds", ["reading"]],
    ["gauge_level_check", ["level"]],
    ["gauge_subject_type_check", ["subject"]],
  ])("23514 by %s is command.constraint check", (constraint, attributes) => {
    expect(onGauge({ code: "23514", constraint })).toEqual({
      code: "command.constraint",
      kind: "check",
      attributes,
      object: { kind: "Catalog", name: "Gauge" },
    })
  })

  // Таблиця ТЧ: реквізит — під шляхом `<ТЧ>.<реквізит>`, як у `23502`/`23505`.
  it("23514 by a section attribute CHECK names the section path", () => {
    expect(
      onGauge({
        code: "23514",
        table: "gauge_lines",
        constraint: "gauge_lines_qty_bounds",
      })
    ).toEqual({
      code: "command.constraint",
      kind: "check",
      attributes: ["lines.qty"],
      object: { kind: "Catalog", name: "Gauge" },
    })
  })

  // `docs/architecture/server-command.md` «Помилки» (`command.constraint`):
  // правило рядка називає реквізити, які читає, у порядку колонок таблиці
  // (`num_nonnulls(amount, reading)` — `amount` раніше в таблиці).
  it("23514 by a row rule names the attributes it reads in table order", () => {
    expect(onGauge({ code: "23514", constraint: "gauge_span" })).toEqual({
      code: "command.constraint",
      kind: "check",
      attributes: ["amount", "reading"],
      object: { kind: "Catalog", name: "Gauge" },
    })
  })

  // CHECK, колонок якого каталог не несе (не розібраний компілятором), —
  // реквізиту не називає.
  it("23514 by a CHECK without columns is command.internal", () => {
    const bare: RuntimeObject = {
      ...gauge,
      constraints: gauge.constraints.map((c) =>
        c.name === "gauge_span" ? { ...c, columns: [] } : c
      ),
    }
    expect(
      mapDatabaseError(
        db({ code: "23514", table: GAUGE_TABLE, constraint: "gauge_span" }),
        { ...compiled, objects: [bare] },
        { kind: "write", object: bare, operation: "update" }
      )
    ).toEqual(internal)
  })

  it("23505 by a CHECK name is command.internal", () => {
    expect(
      onGauge({ code: "23505", constraint: "gauge_reading_bounds" })
    ).toEqual(internal)
  })

  it("Postgres text of 23514 reaches no field", () => {
    const leak = "Failing row contains (secret-value)."
    const error = onGauge({
      code: "23514",
      constraint: "gauge_reading_bounds",
      message: leak,
      detail: leak,
      hint: leak,
    })
    expect(error.attributes).toEqual(["reading"])
    expect(JSON.stringify(new CommandFailure(error))).not.toContain(
      "secret-value"
    )
  })
})

/**
 * Відмови рядка членства, який вставляє ядро кореня
 * (`docs/architecture/server-command.md` «Помилки»): шлях — під
 * `creatorMember.` за довідником членства фази, а не обмеження таблиці.
 */
describe("mapDatabaseError in a scope root phase", () => {
  const ORGANIZATION = { kind: organization.kind, name: organization.name }
  const rootPhase = {
    kind: "write" as const,
    object: organization,
    operation: "create" as const,
    membership: orgMember,
  }
  const mapRoot = (fields: Partial<DatabaseError>) =>
    mapDatabaseError(db(fields), rootCatalog, rootPhase)
  const invalidDetail = (detail: string) => ({
    code: "22023",
    message: "command.invalid",
    detail,
  })

  it.each<[string, string]>([
    ["creatorMember.title", "creatorMember.title"],
    ["creatorMember.user_id", "creatorMember.user"],
    ["creatorMember", "creatorMember"],
    // Форма аргументу перевірки членства — сам `creatorMember`.
    ["creatorMember.p_member", "creatorMember"],
    // Колонка шапки кореня — шлях кореня, як і без членства.
    ["code", "code"],
  ])("22023 DETAIL %s is path %s", (detail, path) => {
    // Шлях — відносно фази: `object` — корінь операції, а не членство.
    expect(mapRoot(invalidDetail(detail))).toEqual({
      code: "command.invalid",
      path,
      // Сам аргумент — структурний шлях, колонка членства — `creatorMember`.
      pathKind:
        path === "creatorMember"
          ? "structural"
          : path.startsWith("creatorMember.")
            ? "creatorMember"
            : "attribute",
      object: ORGANIZATION,
    })
  })

  it("23502 on the membership table is command.invalid with the member path", () => {
    expect(
      mapRoot({ code: "23502", table: "org_member", column: "title" })
    ).toEqual({
      code: "command.invalid",
      path: "creatorMember.title",
      pathKind: "creatorMember",
      // `creatorMember.` мапиться через членство кореня: об'єкт — операції.
      object: ORGANIZATION,
    })
  })

  it("23502 on the membership table outside a root phase stays a constraint", () => {
    expect(
      mapDatabaseError(
        db({ code: "23502", table: "org_member", column: "title" }),
        rootCatalog,
        { kind: "write", object: orgMember, operation: "create" }
      )
    ).toEqual({
      code: "command.constraint",
      kind: "notNull",
      attributes: ["title"],
      path: "title",
      pathKind: "attribute",
      object: { kind: "Catalog", name: "OrgMember" },
    })
  })
})

// Документ з `post`: відкладений FK реєстратора й обов'язковий при проведенні
// реквізит рядка ТЧ (`docs/architecture/posting.md` «Ядра проведення»). Імена й
// форми — з генераторів проведення.
describe("mapDatabaseError of posting", () => {
  const RECORDER_FK = "movements_recorder_fkey"
  const operations: RuntimeObject["operations"] = {
    post: {
      function: { schema: "public", name: "doc_post" },
      context: "post",
      recorderForeignKeys: [
        {
          registerId: "00000000-0000-4000-8000-0000000000b1",
          table: { schema: "public", name: "movements" },
          name: RECORDER_FK,
        },
      ],
      registers: [],
    },
  }
  const doc: RuntimeObject = runtimeObjectSchema.parse({
    ...sample,
    id: "00000000-0000-4000-8000-000000000003",
    name: "Doc",
    kind: "Document",
    kindLabel: "doc",
    table: { schema: "public", name: "doc" },
    constraints: [],
    tabularSections: sample.tabularSections.map((s) => ({
      ...s,
      id: "00000000-0000-4000-8000-000000000053",
      table: { schema: "public", name: "doc_lines" },
    })),
    operations,
    operationFacts: operationFactsOf(operations),
    kernelHash: kernelHashOf(operations),
  })
  const DOC = { kind: "Document" as const, name: "Doc" }
  const docCatalog: RuntimeCatalog = {
    ...catalog,
    objects: [...catalog.objects, doc],
  }
  const docPhase: ErrorPhase = {
    kind: "write",
    object: doc,
    operation: "update",
  }
  const recorder = {
    code: "23503",
    table: "movements",
    constraint: RECORDER_FK,
  }

  it.each<[string, ErrorPhase | undefined]>([
    ["a phase", docPhase],
    ["another object's phase", phase],
    ["COMMIT", undefined],
  ])(
    "23503 of a recorder FK in %s is command.invalid reopen-without-post of the document",
    (_, p) => {
      expect(mapDatabaseError(db(recorder), docCatalog, p)).toEqual({
        code: "command.invalid",
        reason: "reopen-without-post",
        object: DOC,
      })
    }
  )

  it("23503 of a recorder FK wins over the deletes of the transaction", () => {
    expect(
      mapDatabaseError(db(recorder), docCatalog, undefined, [object])
    ).toEqual({
      code: "command.invalid",
      reason: "reopen-without-post",
      object: DOC,
    })
  })

  it.each([
    ["a foreign FK name", { ...recorder, constraint: "other_fkey" }],
    ["a foreign table", { ...recorder, table: "sample" }],
    ["no constraint", { code: "23503", table: "movements" }],
  ])("23503 with %s does not become reopen-without-post", (_, fields) => {
    expect(
      mapDatabaseError(db(fields), docCatalog, undefined)
    ).not.toMatchObject({ reason: "reopen-without-post" })
  })

  it("23503 of a foreign FK keeps its catalog mapping", () => {
    expect(
      mapDatabaseError(
        db({
          code: "23503",
          table: "sample_lines",
          constraint: "sample_lines_qty_fkey",
        }),
        docCatalog,
        phase
      )
    ).toEqual({
      code: "command.invalid",
      path: "lines.qty",
      pathKind: "attribute",
      object: ref,
    })
  })

  const required = {
    code: "23502",
    message: "document.required-on-post",
    table: "doc_lines",
    column: "qty_col",
  }

  it.each([
    ["1", "lines.0.qty"],
    ["3", "lines.2.qty"],
  ])(
    "required-on-post at row %s is command.constraint notNull at %s",
    (detail, path) => {
      expect(
        mapDatabaseError(db({ ...required, detail }), docCatalog, docPhase)
      ).toEqual({
        code: "command.constraint",
        kind: "notNull",
        attributes: ["lines.qty"],
        path,
        pathKind: "attribute",
        object: DOC,
      })
    }
  )

  it.each(["0", "x", "1; DROP", "-1", "9007199254740993"])(
    "required-on-post with the row %s keeps the attribute and drops the path",
    (detail) => {
      expect(
        mapDatabaseError(db({ ...required, detail }), docCatalog, docPhase)
      ).toEqual({
        code: "command.constraint",
        kind: "notNull",
        attributes: ["lines.qty"],
        object: DOC,
      })
    }
  )

  const mismatch = { ...required, code: "P0001", message: "choice.mismatch" }

  it.each([
    ["1", "lines.0.qty"],
    ["3", "lines.2.qty"],
    [undefined, "lines.qty"],
    ["1; DROP", "lines.qty"],
  ])("choice.mismatch at row %s is command.rejected at %s", (detail, path) => {
    expect(
      mapDatabaseError(
        db({ ...mismatch, ...(detail === undefined ? {} : { detail }) }),
        docCatalog,
        docPhase
      )
    ).toEqual({
      code: "command.rejected",
      reason: "choice.mismatch",
      problems: [{ code: "choice.mismatch", path }],
      operation: "update",
      object: DOC,
    })
  })

  it.each([{ column: "nope" }, { table: "nope" }])(
    "choice.mismatch on an unknown place %o is command.internal",
    (place) => {
      expect(
        mapDatabaseError(db({ ...mismatch, ...place }), docCatalog, docPhase)
      ).toEqual(internal)
    }
  )

  it("required-on-post on an unknown column is command.internal", () => {
    expect(
      mapDatabaseError(
        db({ ...required, column: "nope", detail: "1" }),
        docCatalog,
        docPhase
      )
    ).toEqual(internal)
  })
})
