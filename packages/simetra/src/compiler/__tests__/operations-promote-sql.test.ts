import { parsePlPgSQLSync } from "@libpg-query/parser"
import { describe, expect, it, vi } from "vitest"
import {
  applyChanges,
  compile,
  promoteObject,
  type Diagnostic,
  type PromoteInput,
  type SchemaPathResolver,
} from "simetra/compiler"
import {
  SQL_DEBT_FILE,
  formatSqlFunctionsFile,
  type SqlFunctionsFile,
} from "simetra/model"
import {
  CATALOG_FILE,
  COUNTERPARTY_FILE,
  COUNTERPARTY_SQL,
  COUNTERPARTY_UNITS,
  SHARED_SQL,
  counterpartyMapping,
  promotionProject,
} from "./fixtures/promotion"
import {
  TASK_NOTE_ADOPTED_TABLE,
  policyDomain,
  promotableTaskNote,
  taskNoteMapping,
} from "./fixtures/rights"
import { pinnedSettingsClause } from "../sql/head-settings"
import {
  acceptDebt,
  attribute,
  catalog,
  customTable,
  document,
  uuid,
} from "./helpers"

// Шпигун викликає справжній розбір: решта тестів файлу розбирає plpgsql далі.
vi.mock("@libpg-query/parser", async (orig) => {
  const real = await orig<typeof import("@libpg-query/parser")>()
  return { ...real, parsePlPgSQLSync: vi.fn(real.parsePlPgSQLSync) }
})

type Json = Record<string, unknown>

function counter(start = 950_000): () => string {
  let n = start
  return () => uuid(++n)
}

const schemaPath: SchemaPathResolver = (file, schemaFile) =>
  `schemas-of/${file}/${schemaFile}`

const COMPLETION = { schemaPath, newId: counter() }

const KIND_MODULE = "catalogs/Counterparty/Counterparty.sql"
const TOUCH = "function:app.counterparty_touch()"
const NAMES = "function:app.counterparty_names()"
const TOUCH_SHARED = "sql/app/counterparty_touch.sql"

const errors = (result: { diagnostics: { severity: string }[] }) =>
  result.diagnostics.filter((d) => d.severity === "error")

/** Код і таблиця кожної помилки: помилка іншого коду таблиці не має. */
const openTables = (result: { diagnostics: readonly Diagnostic[] }) =>
  result.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => [d.code, d.params?.schema, d.params?.name])
    .sort()

const brief = (result: {
  diagnostics: {
    code: string
    file: string
    params?: Record<string, unknown>
  }[]
}) =>
  result.diagnostics.map((d) => ({
    code: d.code,
    file: d.file,
    params: d.params,
  }))

function mapping(edit: (input: PromoteInput) => void = () => {}): PromoteInput {
  const input = structuredClone(counterpartyMapping())
  edit(input)
  return input
}

const CONTACTS = "counterparty_contacts"
/** Прийняті таблиці фікстури без RLS: їх відкривають типові привілеї схеми. */
const WITHOUT_RLS = [CONTACTS, "invoices"]
const UNCHANGED = () => {}

/**
 * Повна фікстура з додатковими SQL-файлами; борг приймається як є. `open` —
 * таблиці без RLS, які SQL фікстури відкриває ролям сесії: рівно їхні помилки
 * `customTable.rls-off-reachable` тека має до промоції.
 */
async function project(
  sql: Record<string, string> = {},
  edit: (files: Map<string, string>) => void = UNCHANGED,
  open: readonly string[] = []
): Promise<Map<string, string>> {
  const files = promotionProject()
  for (const [path, text] of Object.entries(sql)) files.set(path, text)
  edit(files)
  const accepted = await acceptDebt(files)
  expect(openTables(await compile(accepted))).toEqual(
    open.map((table) => ["customTable.rls-off-reachable", "app", table])
  )
  return accepted
}

async function promoted(
  files: ReadonlyMap<string, string>,
  input: PromoteInput = mapping()
) {
  const result = await promoteObject(files, input, COMPLETION)
  return { result, after: applyChanges(files, result.changes) }
}

/** Промоція, що мусить пройти, і чиста компіляція результату. */
async function passes(
  files: ReadonlyMap<string, string>,
  input: PromoteInput = mapping()
) {
  const out = await promoted(files, input)
  expect(errors(out.result)).toEqual([])
  expect(out.result.ok).toBe(true)
  expect(
    errors(await compile(out.after, { baseline: files })),
    "the result compiles"
  ).toEqual([])
  return out
}

const fn = (name: string, body: string, returns = "integer") =>
  `CREATE FUNCTION app.${name}() RETURNS ${returns} LANGUAGE sql STABLE AS $fn$\n  ${body}\n$fn$;\n`

describe("promoteObject: SQL units", () => {
  it("moves the closed trigger function on plpgsql to sql/<schema>/ and rewrites it", async () => {
    const files = await project()
    const { result, after } = await passes(files)
    expect(after.has(COUNTERPARTY_SQL)).toBe(false)
    // У модуль виду йде лише функція-запит (спека промоції §9.4): функцію модуля
    // виду судять як голову.
    expect(after.has(KIND_MODULE)).toBe(false)
    expect(after.get(TOUCH_SHARED)).toBe(
      `CREATE FUNCTION app.counterparty_touch() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $fn$
BEGIN
  NEW.description := btrim(NEW.description);
  RETURN NEW;
END
$fn$;
`
    )
    expect(result.record?.movedUnits).toEqual([
      { identity: TOUCH, from: COUNTERPARTY_SQL, to: TOUCH_SHARED },
    ])
    // Об'єкт класу одиниці — ключ предмета в старих іменах (спека промоції §8).
    const unit = (cls: string, name: string) => [
      {
        kind: "unit",
        class: cls,
        schema: "app",
        table: "counterparties",
        name,
      },
    ]
    expect(result.record?.conversions).toEqual(
      expect.arrayContaining([
        {
          subject: COUNTERPARTY_UNITS.trigger,
          class: "platform",
          objects: unit("trigger", "counterparty_touch"),
        },
        {
          subject: COUNTERPARTY_UNITS.policy,
          class: "platform",
          objects: unit("policy", "counterparties_read"),
        },
        {
          subject: COUNTERPARTY_UNITS.grant,
          class: "platform",
          objects: unit("grant", "grant:simetra_user:select"),
        },
      ])
    )
    const debt = after.get(SQL_DEBT_FILE)
    for (const identity of Object.values(COUNTERPARTY_UNITS)) {
      expect(debt ?? "").not.toContain(identity)
    }
  })

  it("moves a query function of the module into the kind module", async () => {
    const files = await project({}, (f) =>
      f.set(
        COUNTERPARTY_SQL,
        `${f.get(COUNTERPARTY_SQL)}\nCREATE FUNCTION app.counterparty_count() RETURNS bigint LANGUAGE sql STABLE SET search_path = '' AS $fn$ SELECT count(*) FROM app.counterparties c $fn$;\n`
      )
    )
    const { result, after } = await passes(files)
    expect(after.get(KIND_MODULE)).toContain(
      "FUNCTION app.counterparty_count()"
    )
    expect(after.get(KIND_MODULE)).not.toContain("counterparty_touch")
    expect(result.record?.movedUnits.map((u) => [u.identity, u.to])).toEqual([
      ["function:app.counterparty_count()", KIND_MODULE],
      [TOUCH, TOUCH_SHARED],
    ])
  })

  // Фінальна компіляція судить перенесену функцію-запит як голову модуля
  // виду (спека промоції §9.4): форма запиту ще не означає дозволених викликів.
  it("refuses a moved query function whose final text breaks Rule 3", async () => {
    const files = await project({}, (f) =>
      f.set(
        COUNTERPARTY_SQL,
        `${f.get(COUNTERPARTY_SQL)}\nCREATE FUNCTION app.counterparty_slow() RETURNS bigint LANGUAGE sql STABLE SET search_path = '' AS $fn$ SELECT count(*) FROM app.counterparties c WHERE pg_sleep(0) IS NOT NULL $fn$;\n`
      )
    )
    // Обгортка операції пише лише результат без помилок (`ok`).
    const { result } = await promoted(files)
    expect(result.ok).toBe(false)
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => [d.code, d.file, d.params?.construct, d.params?.detail])
    ).toEqual([["sql.head-not-allowed", KIND_MODULE, "call", "pg_sleep"]])
  })

  it("moves a function named in sharedFunctions to sql/<schema>/", async () => {
    const files = await project()
    const { result, after } = await passes(
      files,
      mapping((m) => {
        m.sharedFunctions = [TOUCH]
      })
    )
    expect(after.has(KIND_MODULE)).toBe(false)
    expect(after.get("sql/app/counterparty_touch.sql")).toContain(
      "NEW.description := btrim(NEW.description);"
    )
    expect(result.record?.movedUnits).toEqual([
      {
        identity: TOUCH,
        from: COUNTERPARTY_SQL,
        to: "sql/app/counterparty_touch.sql",
      },
    ])
  })

  it("refuses a sharedFunctions entry that names no moved function", async () => {
    const files = await project()
    const { result } = await promoted(
      files,
      mapping((m) => {
        m.sharedFunctions = [NAMES]
      })
    )
    expect(brief(result)).toEqual([
      {
        code: "promote.mapping-unknown",
        file: "",
        params: expect.objectContaining({ at: "/sharedFunctions/0" }),
      },
    ])
  })

  it("rewrites a shared function that reads the promoted table", async () => {
    const files = await project()
    const { result, after } = await passes(files)
    expect(after.get(SHARED_SQL)).toBe(
      `CREATE FUNCTION app.counterparty_names() RETURNS TABLE (name text, inn text) LANGUAGE sql STABLE AS $fn$
  SELECT c.description AS name, c.tax_id AS inn FROM app.counterparty c
$fn$;
`
    )
    expect(result.record?.rewrittenUnits).toEqual(
      expect.arrayContaining([{ identity: NAMES, file: SHARED_SQL }])
    )
  })

  it("treats a SQL-standard function body like an AS $$ body and never hands it to the WASM plpgsql parser", async () => {
    const standard = `CREATE FUNCTION app.cp_total() RETURNS integer LANGUAGE sql STABLE
BEGIN ATOMIC
  SELECT count(*)::integer FROM app.counterparty;
END;
`
    const quoted = fn(
      "cp_total",
      "SELECT count(*)::integer FROM app.counterparty"
    )
    const outcome = async (text: string) => {
      const files = await project({ "sql/app/cp_total.sql": text })
      vi.mocked(parsePlPgSQLSync).mockClear()
      const { result } = await promoted(files)
      const handed = vi
        .mocked(parsePlPgSQLSync)
        .mock.calls.map(([sql]) => sql)
        .filter((sql) => sql.includes("cp_total"))
      return { ok: result.ok, diagnostics: brief(result), handed }
    }
    const a = await outcome(standard)
    const b = await outcome(quoted)
    expect(a.handed).toEqual([])
    expect({ ok: a.ok, diagnostics: a.diagnostics }).toEqual({
      ok: b.ok,
      diagnostics: b.diagnostics,
    })
  })

  it("refuses an unclassified policy and a non-closed module function", async () => {
    const files = await project({}, (f) => {
      f.set(
        COUNTERPARTY_SQL,
        `${f.get(COUNTERPARTY_SQL)!}
CREATE POLICY counterparties_audit ON app.counterparties FOR SELECT TO simetra_anon USING (false);

CREATE FUNCTION app.counterparty_raw() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;
`
      )
    })
    const { result, after } = await promoted(files)
    expect(result.ok).toBe(false)
    expect(after).toEqual(files)
    expect(brief(result)).toEqual([
      {
        code: "promote.unclassified",
        file: COUNTERPARTY_SQL,
        params: {
          subject: "function:app.counterparty_raw()",
          line: 17,
        },
      },
      {
        code: "promote.unclassified",
        file: COUNTERPARTY_SQL,
        params: {
          subject: "policy:app.counterparties.counterparties_audit",
          line: 15,
        },
      },
    ])
    // Класифіковані знімаються разом з модулем.
    const classified = await passes(
      files,
      mapping((m) => {
        m.conversions["function:app.counterparty_raw()"] = "applicationCode"
        m.conversions["policy:app.counterparties.counterparties_audit"] =
          "removed"
      })
    )
    expect(
      [...classified.after].filter(
        ([file, text]) =>
          file.endsWith(".sql") && text.includes("counterparty_raw")
      )
    ).toEqual([])
  })

  it("refuses a view of another table that reads a promoted column", async () => {
    const files = await project({
      "sql/app/views.sql": `CREATE VIEW app.invoice_parties AS
  SELECT i.id, c.name FROM app.invoices i JOIN app.counterparties c ON c.id = i.counterparty_id;
`,
    })
    const { result } = await promoted(files)
    expect(brief(result)).toEqual([
      {
        code: "promote.debt-text-reference",
        file: "sql/app/views.sql",
        params: { identity: "view:app.invoice_parties", line: 1 },
      },
    ])
  })

  it("classifies and cuts a unit elsewhere whose target is the promoted table", async () => {
    const comment =
      "COMMENT ON POLICY counterparties_read ON app.counterparties IS 'read';"
    const files = await project({
      "sql/app/comments.sql": `-- keep this line\n${comment}\n\nCOMMENT ON SCHEMA app IS 'application';\n`,
    })
    const identity = "comment:policy:app.counterparties.counterparties_read"
    const refused = await promoted(files)
    expect(brief(refused.result)).toEqual([
      {
        code: "promote.unclassified",
        file: "sql/app/comments.sql",
        params: { subject: identity, line: 2 },
      },
    ])
    const { after } = await passes(
      files,
      mapping((m) => {
        m.conversions[identity] = "platform"
      })
    )
    expect(after.get("sql/app/comments.sql")).toBe(
      "-- keep this line\nCOMMENT ON SCHEMA app IS 'application';\n"
    )
  })

  it("refuses a write grant; a write policy beside it names no writer of its own", async () => {
    const files = await project({}, (f) => {
      f.set(
        COUNTERPARTY_SQL,
        `${f.get(COUNTERPARTY_SQL)!}
GRANT INSERT, UPDATE ON app.counterparties TO simetra_user;

CREATE POLICY counterparties_edit ON app.counterparties FOR UPDATE TO simetra_user USING (true);
`
      )
    })
    const { result } = await promoted(
      files,
      mapping((m) => {
        m.conversions[
          "grant:grant:table:app.counterparties:simetra_user:insert"
        ] = "platform"
        m.conversions[
          "grant:grant:table:app.counterparties:simetra_user:update"
        ] = "platform"
        m.conversions["policy:app.counterparties.counterparties_edit"] =
          "platform"
      })
    )
    const write = result.diagnostics.filter(
      (d) => d.code === "promote.write-path"
    )
    // Політика привілею не дає: письменника називає грант (ADR-0193)
    expect(
      write.map((d) => [d.file, d.params?.line, d.params?.writers])
    ).toEqual([[COUNTERPARTY_SQL, 15, "simetra_user"]])
    expect(result.ok).toBe(false)
  })

  it("refuses a write privilege that comes from the schema's default privileges", async () => {
    const files = await project(
      {
        "sql/app/default-privileges.sql":
          "ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT ALL ON TABLES TO simetra_user;\n",
      },
      UNCHANGED,
      WITHOUT_RLS
    )
    const { result } = await promoted(files)
    expect(brief(result)).toEqual([
      {
        code: "promote.write-path",
        file: "sql/app/default-privileges.sql",
        params: expect.objectContaining({ table: "app.counterparties" }),
      },
    ])
    expect(result.diagnostics[0]!.params?.writers).toBe("simetra_user")
  })

  it("ignores default privileges of another schema and read-only ones", async () => {
    const files = await project(
      {
        "sql/public/default-privileges.sql":
          "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO simetra_user;\n",
        "sql/app/default-privileges.sql":
          "ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO simetra_user;\n",
      },
      UNCHANGED,
      WITHOUT_RLS
    )
    const { result, after } = await promoted(files)
    // Сусідні таблиці лишають свою помилку, нової немає
    expect(result.written).toBe(true)
    for (const compiled of [result, await compile(after, { baseline: files })])
      expect(openTables(compiled)).toEqual(
        WITHOUT_RLS.map((t) => ["customTable.rls-off-reachable", "app", t])
      )
  })

  // І13: подання без `security_invoker` пише базову таблицю від власника, тож
  // роль API з явним грантом запису пише промотовану таблицю крізь нього
  // (Р-980-3: без гранту й типових привілеїв застосунку ролі API запису не мають).
  it.each([
    [
      "a plain view",
      "CREATE VIEW app.cp_v AS SELECT id, name FROM app.counterparties;\nGRANT UPDATE ON app.cp_v TO simetra_user;",
      ["app.counterparties"],
    ],
    [
      "a view over a view",
      "CREATE VIEW app.cp_base AS SELECT id, name FROM app.counterparties;\nCREATE VIEW app.cp_v WITH (security_invoker = true) AS SELECT id FROM app.cp_base;\nGRANT UPDATE ON app.cp_base TO simetra_user;",
      ["app.counterparties"],
    ],
    [
      "a view without any grant of the write",
      "CREATE VIEW app.cp_v AS SELECT id, name FROM app.counterparties;",
      [],
    ],
    [
      "a view with security_invoker",
      "CREATE VIEW app.cp_v WITH (security_invoker = true) AS SELECT id, name FROM app.counterparties;\nGRANT UPDATE ON app.cp_v TO simetra_user;",
      [],
    ],
    [
      "an aggregating view",
      "CREATE VIEW app.cp_v AS SELECT count(*) AS n FROM app.counterparties;\nGRANT UPDATE ON app.cp_v TO simetra_user;",
      [],
    ],
  ])("gates a write through %s", async (_, statement, tables) => {
    const files = await project({ "sql/app/views.sql": `${statement}\n` })
    const { result } = await promoted(files)
    expect(
      result.diagnostics
        .filter((d) => d.code === "promote.write-path")
        .map((d) => d.params?.table)
    ).toEqual(tables)
  })

  // Письменник — будь-яка роль, крім ролі, що застосовує (ADR-0193): грант
  // прийнятої таблиці промоція вирізає, тож пропущена роль губила б запис мовчки.
  it.each<[string, string, string, string[]?]>([
    [
      "a grant to an external role",
      "GRANT INSERT ON TABLE app.counterparties TO app_writer;",
      "app_writer",
    ],
    [
      "a column grant to an external role",
      "GRANT UPDATE (name) ON TABLE app.counterparties TO app_writer;",
      "app_writer",
    ],
    [
      "TRIGGER to an external role",
      "GRANT TRIGGER ON TABLE app.counterparties TO app_writer;",
      "app_writer",
    ],
    [
      "a grant to a platform role",
      "GRANT INSERT ON app.counterparties TO simetra_command;",
      "simetra_command",
    ],
    [
      "a grant to the role of a user request",
      "GRANT INSERT ON app.counterparties TO simetra_user;",
      "simetra_user",
    ],
    [
      "a view of the owner granted to the session role",
      "CREATE VIEW app.cp_v AS SELECT id, name FROM app.counterparties;\nGRANT UPDATE ON TABLE app.cp_v TO SESSION_USER;",
      "SESSION_USER",
    ],
    // `FOR ROLE` умовою не є: застосовувати може й інший мігратор, а його
    // привілеї витяг явним грантом таблиці не пише (ADR-0193)
    [
      "default privileges FOR ROLE another migrator",
      "ALTER DEFAULT PRIVILEGES FOR ROLE app_migrator IN SCHEMA app GRANT INSERT ON TABLES TO simetra_user;",
      "simetra_user",
      WITHOUT_RLS,
    ],
    [
      "a view of the owner writable by an external role",
      "CREATE VIEW app.cp_v AS SELECT id, name FROM app.counterparties;\nGRANT UPDATE ON TABLE app.cp_v TO app_writer;",
      "app_writer",
    ],
  ])("names the writer of %s", async (_, statement, writer, open = []) => {
    const files = await project(
      { "sql/app/named.sql": `${statement}\n` },
      UNCHANGED,
      open
    )
    const { result } = await promoted(files)
    expect(
      result.diagnostics
        .filter((d) => d.code === "promote.write-path")
        .map((d) => [d.params?.table, d.params?.writers])
    ).toEqual([["app.counterparties", writer]])
    expect(result.ok).toBe(false)
  })

  it.each([
    [
      "a grant to the applying role",
      "GRANT INSERT ON app.counterparties TO simetra_owner;",
    ],
    [
      "a write policy without any grant",
      "CREATE POLICY counterparties_any ON app.counterparties TO simetra_user USING (true);",
    ],
    [
      "a read grant to an external role",
      "GRANT SELECT ON TABLE app.counterparties TO app_reader;",
    ],
  ])("does not name a writer for %s", async (_, statement) => {
    const files = await project({ "sql/app/named.sql": `${statement}\n` })
    const { result } = await promoted(files)
    expect(
      result.diagnostics.filter((d) => d.code === "promote.write-path")
    ).toEqual([])
  })

  it("leaves a candidate untouched when resolution finds no reference", async () => {
    const text = fn(
      "other_counts",
      "-- counts rows of counterparties elsewhere\n  SELECT count(*)::integer FROM other.counterparties"
    )
    const files = await project({ "sql/app/other_counts.sql": text })
    const { result, after } = await passes(files)
    expect(after.get("sql/app/other_counts.sql")).toBe(text)
    expect(result.record?.rewrittenUnits.map((u) => u.identity)).not.toContain(
      "function:app.other_counts()"
    )
  })

  it("finds debt text references by dependency resolution, not by word", async () => {
    const literal = await project({
      "sql/app/views.sql":
        "CREATE VIEW app.labels AS SELECT 'all counterparties' AS name, 1 AS counterparties;\n",
    })
    await passes(literal)
    const reading = await project({
      "sql/app/views.sql":
        "CREATE VIEW app.labels AS SELECT count(*) AS n FROM app.counterparties;\n",
    })
    const { result } = await promoted(reading)
    expect(brief(result)).toEqual([
      {
        code: "promote.debt-text-reference",
        file: "sql/app/views.sql",
        params: { identity: "view:app.labels", line: 1 },
      },
    ])
  })

  it("propagates a contract change to callers transitively", async () => {
    const files = await project({
      "sql/app/f.sql": fn(
        "f",
        "SELECT * FROM app.counterparties",
        "SETOF app.counterparties"
      ),
      "sql/app/g.sql": fn("g", "SELECT count(*)::integer FROM app.f()"),
      "sql/app/h.sql": fn("h", "SELECT app.g()"),
    })
    const { result, after } = await passes(files)
    expect(after.get("sql/app/f.sql")).toContain(
      "RETURNS SETOF app.counterparty"
    )
    const callers = result.record?.contractChanges.filter(
      (c) => c.via !== undefined
    )
    expect(callers).toEqual([
      {
        identity: "function:app.g()",
        file: "sql/app/g.sql",
        line: 1,
        reason: "caller",
        detail: expect.stringContaining("function:app.f()"),
        via: ["function:app.f()"],
      },
      {
        identity: "function:app.h()",
        file: "sql/app/h.sql",
        line: 1,
        reason: "caller",
        detail: expect.stringContaining("function:app.g()"),
        via: ["function:app.g()", "function:app.f()"],
      },
    ])
    const warnings = result.diagnostics.filter(
      (d) => d.code === "rewrite.contract-change" && d.params?.via !== undefined
    )
    expect(warnings.map((d) => d.severity)).toEqual(["warning", "warning"])
  })

  it("records the label translation and the polymorphic consumer columns", async () => {
    const sale = document("Sale", {
      attributes: [
        attribute("party", {
          type: "Ref",
          allowedTypes: [
            { kind: "CustomTable", name: "Counterparty" },
            { kind: "Document", name: "Sale" },
          ],
        }),
      ],
    })
    const files = await project({}, (f) => {
      f.set("documents/Sale/Sale.meta.json", JSON.stringify(sale))
    })
    const { result } = await passes(
      files,
      mapping((m) => {
        m.consumerLabels = ["cp"]
      })
    )
    expect(result.record?.labelTranslation).toEqual({
      from: ["cp"],
      to: "counterparty",
      columns: [{ schema: "public", table: "sale", column: "party_type" }],
    })
  })

  it("finds the pair of a standard column: the value of a polymorphic constant", async () => {
    // Пара константи — стандартна колонка `value`, а не елемент: `value_type`.
    const favorite = {
      id: uuid(7100),
      kind: "Constant",
      name: "Favorite",
      physicalName: "favorite",
      kindLabel: "favorite",
      type: "Ref",
      allowedTypes: [
        { kind: "CustomTable", name: "Counterparty" },
        { kind: "Document", name: "Sale" },
      ],
    }
    const files = await project({}, (f) => {
      f.set("documents/Sale/Sale.meta.json", JSON.stringify(document("Sale")))
      f.set("constants/Favorite/Favorite.meta.json", JSON.stringify(favorite))
    })
    const { result } = await passes(
      files,
      mapping((m) => {
        m.consumerLabels = ["cp"]
      })
    )
    expect(result.record?.labelTranslation?.columns).toEqual([
      { schema: "public", table: "favorite", column: "value_type" },
    ])
  })

  it("refuses a provider user reference that is not the user scope carrier", async () => {
    const files = await project({}, (f) => {
      const raw = JSON.parse(f.get(COUNTERPARTY_FILE)!) as Json
      ;(raw.columns as Json[]).push({
        id: uuid(7009),
        name: "authorId",
        physicalName: "author_id",
        type: "UUID",
      })
      raw.foreignKeys = [
        {
          name: "counterparties_author_id_fkey",
          columns: ["authorId"],
          references: {
            external: { schema: "better_auth", table: "user", columns: ["id"] },
          },
        },
      ]
      f.set(COUNTERPARTY_FILE, JSON.stringify(raw))
    })
    const { result } = await promoted(
      files,
      mapping((m) => {
        m.columns.authorId = {
          to: "attribute",
          collection: "attributes",
          element: { name: "author" },
        }
      })
    )
    expect(brief(result)).toEqual([
      {
        code: "promote.provider-user-reference",
        file: COUNTERPARTY_FILE,
        params: { table: "Counterparty", column: "authorId" },
      },
    ])
  })

  it("refuses NEW fields of a function bound also to a table the promotion keeps", async () => {
    const partner = customTable("Partner", {
      schema: "app",
      physicalName: "partners",
      columns: [
        {
          id: uuid(7401),
          name: "id",
          physicalName: "id",
          type: "UUID",
          notNull: true,
        },
        { id: uuid(7402), name: "name", physicalName: "name", type: "Text" },
      ],
      primaryKey: { name: "partners_pkey", columns: ["id"] },
    })
    const files = await project(
      {
        "sql/app/touch_name.sql": `CREATE FUNCTION app.touch_name() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $fn$
BEGIN
  NEW.name := btrim(NEW.name);
  RETURN NEW;
END
$fn$;

CREATE TRIGGER touch_name BEFORE INSERT ON app.counterparties
  FOR EACH ROW EXECUTE FUNCTION app.touch_name();

CREATE TRIGGER touch_name BEFORE INSERT ON app.partners
  FOR EACH ROW EXECUTE FUNCTION app.touch_name();
`,
      },
      (f) => {
        f.set(
          "custom-tables/Partner/Partner.meta.json",
          JSON.stringify(partner)
        )
      }
    )
    const { result } = await promoted(
      files,
      mapping((m) => {
        m.conversions["trigger:app.counterparties.touch_name"] = "property"
      })
    )
    expect(brief(result).map((d) => [d.code, d.file, d.params?.line])).toEqual([
      ["rewrite.trigger-binding", "sql/app/touch_name.sql", 3],
      ["rewrite.trigger-binding", "sql/app/touch_name.sql", 3],
    ])
  })

  it("aggregates rewriter refusals and writes nothing", async () => {
    const dynamic = `CREATE FUNCTION app.purge() RETURNS void LANGUAGE plpgsql VOLATILE AS $fn$
BEGIN
  EXECUTE 'select count(*) from app.counterparties';
END
$fn$;
`
    const files = await project({
      "sql/app/purge.sql": dynamic,
      "sql/app/unqualified.sql": fn(
        "unqualified",
        "SELECT count(*)::integer FROM counterparties"
      ),
    })
    const { result, after } = await promoted(files)
    expect(result.ok).toBe(false)
    expect(result.changes).toEqual([])
    expect(after).toEqual(files)
    expect(
      brief(result).map((d) => [
        d.code,
        d.file,
        d.params?.line,
        d.params?.function,
      ])
    ).toEqual([
      ["rewrite.dynamic-sql", "sql/app/purge.sql", 3, "function:app.purge()"],
      [
        "rewrite.unqualified-table",
        "sql/app/unqualified.sql",
        2,
        "function:app.unqualified()",
      ],
    ])
  })

  it("flags consumer label literals", async () => {
    const files = await project({
      "sql/app/kinds.sql": fn(
        "kinds",
        "SELECT count(*)::integer FROM app.counterparties c WHERE 'cp' = c.inn"
      ),
    })
    const { result } = await promoted(
      files,
      mapping((m) => {
        m.consumerLabels = ["cp"]
      })
    )
    expect(brief(result)).toEqual([
      {
        code: "rewrite.label-literal",
        file: "sql/app/kinds.sql",
        params: expect.objectContaining({
          function: "function:app.kinds()",
          line: 2,
        }),
      },
    ])
  })

  it("passes contract changes through as warnings and into the record", async () => {
    const files = await project({
      "sql/app/rows.sql": fn(
        "rows",
        "SELECT * FROM app.counterparties",
        "SETOF app.counterparties"
      ),
    })
    const { result } = await passes(files)
    const changes = result.record?.contractChanges ?? []
    expect(changes.length).toBeGreaterThan(0)
    for (const c of changes) {
      expect(c).toMatchObject({
        identity: "function:app.rows()",
        file: "sql/app/rows.sql",
      })
      expect(c.detail).toEqual(expect.any(String))
    }
    const warnings = result.diagnostics.filter(
      (d) => d.code === "rewrite.contract-change"
    )
    expect(warnings).toHaveLength(changes.length)
    expect(warnings.every((d) => d.severity === "warning")).toBe(true)
  })

  it("keeps the catalog file next to the moved module", async () => {
    const files = await project()
    const { after } = await passes(files)
    expect(after.has(CATALOG_FILE)).toBe(true)
  })
})

// Декларація йде за своєю функцією (спека декларацій функцій §5.5): функції
// одного модуля розходяться в модуль виду й у спільний файл, і їхні декларації
// — так само; множина декларацій до й після промоції та сама.
describe("promoteObject: function declarations follow their functions", () => {
  const MODULE_FUNCTIONS =
    "custom-tables/Counterparty/Counterparty.functions.json"
  const KIND_FUNCTIONS = "catalogs/Counterparty/Counterparty.functions.json"
  const RPC_FUNCTIONS = "sql/app/counterparty_rpc.functions.json"
  const COUNT = {
    id: uuid(951_001),
    function: { schema: "app", name: "counterparty_count" },
    callers: ["user"],
  }
  const RPC = {
    id: uuid(951_002),
    function: { schema: "app", name: "counterparty_rpc" },
    callers: [],
  }

  /** Записи `.functions.json` теки: ключ — пара `(schema, name)`. */
  const declarations = (files: ReadonlyMap<string, string>) =>
    [...files]
      .filter(([path]) => path.endsWith(".functions.json"))
      .flatMap(([path, text]) =>
        (JSON.parse(text) as { functions: Json[] }).functions.map((d) => ({
          path,
          declaration: d,
        }))
      )

  const declared = () =>
    project({}, (f) => {
      f.set(
        COUNTERPARTY_SQL,
        `${f.get(COUNTERPARTY_SQL)}
CREATE FUNCTION app.counterparty_count() RETURNS bigint LANGUAGE sql STABLE SET search_path = '' AS $fn$ SELECT count(*) FROM app.counterparties c $fn$;

CREATE FUNCTION app.counterparty_rpc() RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $fn$ BEGIN RETURN 1; END $fn$;
`
      )
      f.set(MODULE_FUNCTIONS, JSON.stringify({ functions: [COUNT, RPC] }))
    })

  it("carries each declaration into the sidecar of its function's new file", async () => {
    const files = await declared()
    const { result, after } = await passes(files)
    expect(result.record?.movedUnits.map((u) => u.to)).toEqual(
      expect.arrayContaining([KIND_MODULE, "sql/app/counterparty_rpc.sql"])
    )
    expect(after.has(MODULE_FUNCTIONS)).toBe(false)
    expect(declarations(after)).toEqual([
      { path: KIND_FUNCTIONS, declaration: COUNT },
      { path: RPC_FUNCTIONS, declaration: RPC },
    ])
    // Запис — канонічний: той самий текст дає `formatSqlFunctionsFile`.
    expect(after.get(RPC_FUNCTIONS)).toBe(
      formatSqlFunctionsFile({
        $schema: schemaPath(RPC_FUNCTIONS, "functions.schema.json"),
        functions: [RPC],
      } as SqlFunctionsFile)
    )
  })

  it("keeps the set of declarations: none lost, none duplicated", async () => {
    const files = await declared()
    const { after } = await passes(files)
    const content = (files: ReadonlyMap<string, string>) =>
      declarations(files)
        .map((d) => JSON.stringify(d.declaration))
        .sort()
    expect(content(after)).toEqual(content(files))
  })

  // Без декларації definer-функція, яку роль API виконує за типовими
  // привілеями, дала б `sql.definer-caller-unchecked` у спільному файлі.
  it("the moved definer function stays declared", async () => {
    const files = await declared()
    const { after } = await passes(files)
    expect((await compile(after)).diagnostics.map((d) => d.code)).not.toContain(
      "sql.definer-caller-unchecked"
    )
  })
})

/** Ідентичності одиниць файлу — з компіляції, а не з тексту тесту. */
async function identities(
  files: ReadonlyMap<string, string>,
  file: string
): Promise<string[]> {
  const compiled = await compile(files, { repair: true })
  return (compiled.model?.sqlUnits ?? [])
    .filter((u) => u.file === file)
    .map((u) => u.identity)
}

/** Мапінг разом з ТЧ `contacts` з таблиці контактів. */
const withContacts = (edit: (m: PromoteInput) => void = () => {}) =>
  mapping((m) => {
    m.tabularSections = [
      {
        table: "CounterpartyContact",
        name: "contacts",
        columns: {
          id: { to: "standard", name: "ref" },
          counterpartyId: { to: "standard", name: "parent" },
          phone: {
            to: "attribute",
            collection: "attributes",
            element: { name: "phone" },
          },
        },
      },
    ]
    m.fill.push({
      table: "CounterpartyContact",
      target: { to: "standard", name: "lineNumber" },
      expression:
        "row_number() over (partition by counterparty_id order by id)",
    })
    edit(m)
  })

describe("promoteObject: SQL units, review round 1", () => {
  it("refuses a view that names the promoted row type", async () => {
    const files = await project({
      "sql/app/v.sql":
        "CREATE VIEW app.v AS SELECT (jsonb_populate_record(NULL::app.counterparties, '{}'::jsonb)).id AS id;\n",
    })
    const { result } = await promoted(files)
    expect(brief(result)).toEqual([
      {
        code: "promote.debt-text-reference",
        file: "sql/app/v.sql",
        params: { identity: "view:app.v", line: 1 },
      },
    ])
  })

  it("refuses a grant on a function whose signature names the promoted row type", async () => {
    const files = await project({
      "sql/app/k.sql":
        "CREATE FUNCTION app.k(c app.counterparties) RETURNS text LANGUAGE sql AS $$ SELECT c.inn $$;\n",
      "sql/app/grantk.sql":
        "GRANT EXECUTE ON FUNCTION app.k(app.counterparties) TO simetra_user;\n",
    })
    const [grant] = await identities(files, "sql/app/grantk.sql")
    const { result } = await promoted(files)
    expect(brief(result)).toEqual([
      {
        code: "promote.debt-text-reference",
        file: "sql/app/grantk.sql",
        params: { identity: grant, line: 1 },
      },
    ])
  })

  it("renames the debt entry of a rewritten function whose identity changes", async () => {
    const files = await project({
      "sql/app/k.sql":
        "CREATE FUNCTION app.k(c app.counterparties) RETURNS text LANGUAGE sql AS $$ SELECT c.inn $$;\n",
    })
    expect(files.get(SQL_DEBT_FILE)).toContain(
      "function:app.k(app.counterparties)"
    )
    const { after } = await passes(files)
    expect(after.get("sql/app/k.sql")).toBe(
      "CREATE FUNCTION app.k(c app.counterparty) RETURNS text LANGUAGE sql AS $$ SELECT c.tax_id AS inn $$;\n"
    )
    const debt = after.get(SQL_DEBT_FILE)!
    expect(debt).toContain("function:app.k(app.counterparty)")
    expect(debt).not.toContain("function:app.k(app.counterparties)")
  })

  it.each<[string, string, string[]?]>([
    [
      "a column grant of ALL",
      "GRANT ALL (name) ON app.counterparties TO simetra_user;",
    ],
    [
      "a column grant of UPDATE",
      "GRANT UPDATE (inn) ON app.counterparties TO simetra_anon;",
    ],
    [
      "default privileges FOR ROLE",
      "ALTER DEFAULT PRIVILEGES FOR ROLE simetra_owner IN SCHEMA app GRANT INSERT ON TABLES TO simetra_anon;",
      WITHOUT_RLS,
    ],
  ])("refuses the write path of %s", async (_, statement, open = []) => {
    const files = await project(
      { "sql/app/write.sql": `${statement}\n` },
      UNCHANGED,
      open
    )
    const { result } = await promoted(files)
    expect(
      result.diagnostics
        .filter((d) => d.code === "promote.write-path")
        .map((d) => [d.file, d.params?.table, d.params?.line])
    ).toEqual([["sql/app/write.sql", "app.counterparties", 1]])
    expect(result.ok).toBe(false)
  })

  it("gates a grant naming several promoted tables for each of them", async () => {
    const files = await project(
      {
        "sql/app/all.sql":
          "GRANT INSERT ON app.counterparties, app.counterparty_contacts TO simetra_user;\n",
      },
      UNCHANGED,
      [CONTACTS]
    )
    const { result } = await promoted(files, withContacts())
    expect(
      result.diagnostics
        .filter((d) => d.code === "promote.write-path")
        .map((d) => d.params?.table)
        .sort()
    ).toEqual(["app.counterparties", "app.counterparty_contacts"])
  })

  it("gates and classifies a grant on a tabular section table", async () => {
    const write = await project(
      {
        "sql/app/contacts.sql":
          "GRANT INSERT ON app.counterparty_contacts TO simetra_user;\n",
      },
      UNCHANGED,
      [CONTACTS]
    )
    const refused = await promoted(write, withContacts())
    expect(
      refused.result.diagnostics
        .filter((d) => d.code === "promote.write-path")
        .map((d) => d.params?.table)
    ).toEqual(["app.counterparty_contacts"])

    const read = await project(
      {
        "sql/app/contacts.sql":
          "GRANT SELECT ON app.counterparty_contacts TO simetra_user;\n",
      },
      UNCHANGED,
      [CONTACTS]
    )
    const [grant] = await identities(read, "sql/app/contacts.sql")
    const unclassified = await promoted(read, withContacts())
    expect(brief(unclassified.result)).toEqual([
      {
        code: "promote.unclassified",
        file: "sql/app/contacts.sql",
        params: { subject: grant, line: 1 },
      },
    ])
    const { after } = await passes(
      read,
      withContacts((m) => {
        m.conversions[grant!] = "platform"
      })
    )
    expect(after.has("sql/app/contacts.sql")).toBe(false)
  })

  it("classifies and moves the units of a tabular section's module", async () => {
    const module = "custom-tables/CounterpartyContact/CounterpartyContact.sql"
    const files = await project({
      [module]: `CREATE FUNCTION app.contact_touch() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $fn$
BEGIN
  NEW.phone := btrim(NEW.phone);
  RETURN NEW;
END
$fn$;

CREATE TRIGGER contact_touch BEFORE INSERT ON app.counterparty_contacts
  FOR EACH ROW EXECUTE FUNCTION app.contact_touch();
`,
    })
    const [, trigger] = await identities(files, module)
    const unclassified = await promoted(files, withContacts())
    expect(brief(unclassified.result)).toEqual([
      {
        code: "promote.unclassified",
        file: module,
        params: { subject: trigger, line: 8 },
      },
    ])
    const { result, after } = await passes(
      files,
      withContacts((m) => {
        m.conversions[trigger!] = "property"
      })
    )
    expect(after.has(module)).toBe(false)
    // Тригерні функції на plpgsql — не функції-запити: у спільні файли.
    expect(after.get("sql/app/contact_touch.sql")).toContain(
      "NEW.phone := btrim(NEW.phone);"
    )
    expect(
      result.record?.movedUnits.map((u) => [u.identity, u.from, u.to])
    ).toEqual([
      ["function:app.contact_touch()", module, "sql/app/contact_touch.sql"],
      [TOUCH, COUNTERPARTY_SQL, TOUCH_SHARED],
    ])
  })

  it("classifies REPLICA IDENTITY and publication membership of the promoted table", async () => {
    const realtime = "sql/app/realtime.sql"
    const files = await project({
      [realtime]: `ALTER TABLE app.counterparties REPLICA IDENTITY FULL;

ALTER PUBLICATION supabase_realtime ADD TABLE app.counterparties;
`,
    })
    const units = await identities(files, realtime)
    expect(units).toHaveLength(2)
    const refused = await promoted(files)
    expect(
      brief(refused.result).map((d) => [
        d.code,
        d.params?.subject,
        d.params?.line,
      ])
    ).toEqual(
      expect.arrayContaining([
        ["promote.unclassified", units[0], expect.any(Number)],
        ["promote.unclassified", units[1], expect.any(Number)],
      ])
    )
    expect(refused.result.diagnostics).toHaveLength(2)
    const { after } = await passes(
      files,
      mapping((m) => {
        for (const unit of units) m.conversions[unit] = "platform"
      })
    )
    expect(after.has(realtime)).toBe(false)
  })

  it.each([
    [
      "the last statement of a shared line",
      "COMMENT ON SCHEMA app IS 'a'; COMMENT ON TABLE app.counterparties IS 'x';\nCOMMENT ON SCHEMA public IS 'p';\n",
    ],
    [
      "the first statement of a shared line",
      "COMMENT ON TABLE app.counterparties IS 'x'; COMMENT ON SCHEMA app IS 'a';\nCOMMENT ON SCHEMA public IS 'p';\n",
    ],
    [
      "an indented statement on its own line",
      "COMMENT ON SCHEMA app IS 'a';\n  COMMENT ON TABLE app.counterparties IS 'x';\n\nCOMMENT ON SCHEMA public IS 'p';\n",
    ],
  ])("cuts %s and keeps the line structure", async (_, text) => {
    const files = await project({ "sql/app/c.sql": text })
    const { after } = await passes(
      files,
      mapping((m) => {
        m.conversions["comment:table:app.counterparties"] = "removed"
      })
    )
    expect(after.get("sql/app/c.sql")).toBe(
      "COMMENT ON SCHEMA app IS 'a';\nCOMMENT ON SCHEMA public IS 'p';\n"
    )
  })

  it.each([
    [
      "two classified statements sharing a line",
      "COMMENT ON TABLE app.counterparties IS 'x'; COMMENT ON COLUMN app.counterparties.inn IS 'y';\nCOMMENT ON SCHEMA public IS 'p';\n",
      "COMMENT ON SCHEMA public IS 'p';\n",
    ],
    [
      "the last two of three statements on a line",
      "COMMENT ON SCHEMA app IS 'a'; COMMENT ON TABLE app.counterparties IS 'x'; COMMENT ON COLUMN app.counterparties.inn IS 'y';\nCOMMENT ON SCHEMA public IS 'p';\n",
      "COMMENT ON SCHEMA app IS 'a';\nCOMMENT ON SCHEMA public IS 'p';\n",
    ],
    [
      "the first two of three statements on a line",
      "COMMENT ON TABLE app.counterparties IS 'x'; COMMENT ON COLUMN app.counterparties.inn IS 'y'; COMMENT ON SCHEMA app IS 'a';\r\nCOMMENT ON SCHEMA public IS 'p';\r\n",
      "COMMENT ON SCHEMA app IS 'a';\r\nCOMMENT ON SCHEMA public IS 'p';\r\n",
    ],
  ])("cuts %s", async (_, text, expected) => {
    const files = await project({ "sql/app/c.sql": text })
    const { after } = await passes(
      files,
      mapping((m) => {
        m.conversions["comment:table:app.counterparties"] = "removed"
        m.conversions["comment:column:app.counterparties.inn"] = "removed"
      })
    )
    expect(after.get("sql/app/c.sql")).toBe(expected)
  })

  it("refuses a regclass literal of the promoted table in verbatim debt", async () => {
    for (const expression of [
      "'app.counterparties'::regclass",
      "CAST('app.counterparties' AS regclass)",
      "regclass 'counterparties'",
      `'"app"."counterparties"'::pg_catalog.regclass`,
    ]) {
      const files = await project({
        "sql/app/v.sql": `CREATE VIEW app.v AS SELECT ${expression} AS r;\n`,
      })
      const { result } = await promoted(files)
      expect(brief(result), expression).toEqual([
        {
          code: "promote.debt-text-reference",
          file: "sql/app/v.sql",
          params: { identity: "view:app.v", line: 1 },
        },
      ])
    }
    const other = await project({
      "sql/app/v.sql":
        "CREATE VIEW app.v AS SELECT 'app.invoices'::regclass AS r;\n",
    })
    await passes(other)
  })

  it("refuses a regclass literal of the promoted table in a candidate function", async () => {
    const files = await project({
      "sql/app/oid.sql": fn(
        "counterparties_oid",
        "SELECT 'app.counterparties'::regclass::oid",
        "oid"
      ),
    })
    const { result, after } = await promoted(files)
    expect(after).toEqual(files)
    expect(brief(result)).toEqual([
      {
        code: "rewrite.unsupported",
        file: "sql/app/oid.sql",
        params: expect.objectContaining({
          function: "function:app.counterparties_oid()",
          line: 2,
          detail: expect.stringContaining("table name in a string literal"),
        }),
      },
    ])
  })

  it("refuses verbatim debt that names the promoted table in a string literal", async () => {
    for (const expression of [
      "to_regclass('app.counterparties')",
      "pg_catalog.pg_get_serial_sequence('app.counterparties', 'id')",
      "has_table_privilege('app.counterparties', 'select')",
    ]) {
      const files = await project({
        "sql/app/v.sql": `CREATE VIEW app.v AS SELECT ${expression} AS r;\n`,
      })
      const { result, after } = await promoted(files)
      expect(after, expression).toEqual(files)
      expect(brief(result), expression).toEqual([
        {
          code: "promote.debt-text-reference",
          file: "sql/app/v.sql",
          params: { identity: "view:app.v", line: 1 },
        },
      ])
    }
    const other = await project({
      "sql/app/v.sql":
        "CREATE VIEW app.v AS SELECT to_regclass('app.invoices') AS r, 'counterparties are many' AS t;\n",
    })
    await passes(other)
  })

  it("refuses a candidate that names the promoted table in a text argument", async () => {
    const files = await project({
      "sql/app/probe.sql": `CREATE FUNCTION app.has_cp() RETURNS boolean LANGUAGE plpgsql STABLE AS $fn$
BEGIN
  RETURN to_regclass('app.counterparties') IS NOT NULL;
END
$fn$;
`,
    })
    const { result, after } = await promoted(files)
    expect(after).toEqual(files)
    expect(brief(result)).toEqual([
      {
        code: "rewrite.unsupported",
        file: "sql/app/probe.sql",
        params: expect.objectContaining({
          function: "function:app.has_cp()",
          line: 3,
          detail: expect.stringContaining("table name in a string literal"),
        }),
      },
    ])
  })
})

describe("promoteObject: debt that writes the promoted table (Rule 4, спека промоції §9.4)", () => {
  const TASK_NOTE_MODULE = "custom-tables/TaskNote/TaskNote.sql"
  const SHARED = "sql/public/notes.sql"
  const table = `public.${TASK_NOTE_ADOPTED_TABLE}`

  async function taskNotes(sql: Record<string, string>) {
    const files = policyDomain(promotableTaskNote())
    for (const [path, text] of Object.entries(sql)) files.set(path, text)
    const accepted = await acceptDebt(files)
    expect(errors(await compile(accepted))).toEqual([])
    return accepted
  }

  it("refuses with every unit that writes it, before any change", async () => {
    // Після промоції такий запис був би SQL застосунку в таблиці виду
    // (Правило 1): гейт називає кожну одиницю до змін, а не першу відмову
    // переписувача чи компіляції результату.
    const files = await taskNotes({
      [SHARED]: `CREATE FUNCTION public.add_note() RETURNS void LANGUAGE sql AS $$ INSERT INTO ${table} (id) VALUES (NULL) $$;\n`,
      [TASK_NOTE_MODULE]: `CREATE FUNCTION public.task_notes_touch() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$ BEGIN UPDATE ${table} SET name = name WHERE false; RETURN NEW; END $$;\n`,
    })
    const { result, after } = await promoted(files, taskNoteMapping())
    expect(result.ok).toBe(false)
    expect(result.changes).toEqual([])
    expect(after).toEqual(files)
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => d.code)
    ).toEqual(["promote.debt-writes-table", "promote.debt-writes-table"])
    expect(
      brief(result).filter((d) => d.code === "promote.debt-writes-table")
    ).toEqual([
      {
        code: "promote.debt-writes-table",
        file: TASK_NOTE_MODULE,
        params: {
          identity: "function:public.task_notes_touch()",
          table,
          statement: "UpdateStmt",
          line: 1,
        },
      },
      {
        code: "promote.debt-writes-table",
        file: SHARED,
        params: {
          identity: "function:public.add_note()",
          table,
          statement: "InsertStmt",
          line: 1,
        },
      },
    ])
  })

  // ADR-0160: definer-функція з грантом лише зовнішній ролі компілюється з
  // попередженням, але промоція її запису мовчки не забирає.
  it("refuses a definer function that writes it and is granted only to an external role", async () => {
    const files = await taskNotes({
      [SHARED]: `CREATE FUNCTION public.add_note() RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$ INSERT INTO ${table} (id) VALUES (NULL) $$;
REVOKE EXECUTE ON FUNCTION public.add_note() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.add_note() TO app_bridge;
`,
    })
    const { result } = await promoted(files, taskNoteMapping())
    expect(result.ok).toBe(false)
    expect(
      result.diagnostics
        .filter((d) => d.code === "promote.debt-writes-table")
        .map((d) => d.params?.identity)
    ).toEqual(["function:public.add_note()"])
  })

  it("does not refuse a function that only reads it", async () => {
    const files = await taskNotes({
      [SHARED]: `CREATE FUNCTION public.note_count() RETURNS bigint LANGUAGE sql STABLE AS $$ SELECT count(*) FROM ${table} $$;\n`,
    })
    const { result } = await promoted(files, taskNoteMapping())
    expect(
      result.diagnostics.filter((d) => d.code === "promote.debt-writes-table")
    ).toEqual([])
  })
})

/**
 * Суд функцій — лише над переписаними тілами: тіло зі старим іменем таблиці
 * суддя вважав би вадою самої функції, і промоція зі зміною імені відмовляла б
 * справній функції.
 */
describe("promoteObject: functions are judged after the rewrite", () => {
  const POLICIES = "sql/app/note-policies.sql"
  const HEAD = `RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()}`
  const ACTOR = "(SELECT simetra.current_user_id())"
  const column = (n: number, name: string, physicalName: string) => ({
    id: uuid(n),
    name,
    physicalName,
    type: "UUID",
    notNull: true,
  })
  const USERS = {
    "catalogs/Users/Users.meta.json": catalog("Users", {
      role: "users",
      scope: "none",
    }),
  }
  const NOTES = customTable("Notes", {
    id: uuid(7601),
    schema: "app",
    physicalName: "notes",
    rowLevelSecurity: "enabled",
    columns: [
      column(7602, "id", "id"),
      column(7603, "ownerId", "owner_id"),
      column(7604, "counterpartyId", "counterparty_id"),
    ],
    primaryKey: { name: "notes_pkey", columns: ["id"] },
  })
  const add =
    (entries: Record<string, unknown>) => (files: Map<string, string>) => {
      for (const [path, raw] of Object.entries(entries))
        files.set(path, JSON.stringify(raw))
    }

  it("a policy function that joins the renamed table passes with the rewritten body", async () => {
    const files = await project(
      {
        [POLICIES]: `CREATE FUNCTION sets.my_notes() ${HEAD} AS $$ SELECT n.id FROM app.notes n JOIN app.counterparties c ON c.id = n.counterparty_id WHERE n.owner_id = ${ACTOR} $$;
CREATE POLICY notes_read ON app.notes FOR SELECT TO simetra_user USING (id IN (SELECT sets.my_notes()));
GRANT USAGE ON SCHEMA app TO simetra_user;
GRANT SELECT ON TABLE app.notes TO simetra_user;
`,
      },
      add({ ...USERS, "custom-tables/Notes/Notes.meta.json": NOTES })
    )
    const { after } = await passes(files)
    expect(after.get(POLICIES)).toContain("JOIN app.counterparty c")
  })

  it("a scope set function that reads the renamed table passes", async () => {
    const files = await project(
      {
        "sql/app/scope-functions.sql": `CREATE FUNCTION app.org_ids() ${HEAD} AS $$ SELECT n.id FROM app.notes n JOIN app.counterparties c ON c.id = n.counterparty_id WHERE n.owner_id = ${ACTOR} $$;\n`,
      },
      (all) => {
        const meta = JSON.parse(all.get("project.meta.json")!) as Json
        // Скоуп оголошує кожен об'єкт, щойно в проєкті є вид скоупу.
        for (const [path, text] of all)
          if (/^(custom-tables|catalogs|documents)\/.*\.meta\.json$/.test(path))
            all.set(
              path,
              JSON.stringify({ ...(JSON.parse(text) as Json), scope: "none" })
            )
        add({
          ...USERS,
          "custom-tables/Notes/Notes.meta.json": { ...NOTES, scope: "none" },
          "catalogs/Org/Org.meta.json": catalog("Org", { scope: "org" }),
          "project.meta.json": {
            ...meta,
            scopeKinds: [
              {
                id: uuid(7610),
                name: "org",
                physicalName: "org_id",
                root: { object: { kind: "Catalog", name: "Org" } },
                setFunction: { schema: "app", name: "org_ids" },
              },
            ],
          },
        })(all)
      }
    )
    const { after } = await passes(
      files,
      mapping((input) => {
        input.into.data = { ...input.into.data, scope: "none" }
      })
    )
    expect(after.get("sql/app/scope-functions.sql")).toContain(
      "JOIN app.counterparty c"
    )
  })

  it("keeps a policy function whose own table loses its verbatim read policy (ADR-0194)", async () => {
    const UNIT = "policy:app.counterparties.counterparties_mine"
    const files = await project(
      {
        [POLICIES]: `CREATE FUNCTION sets.my_counterparties() ${HEAD} AS $$ SELECT c.id FROM app.counterparties c JOIN app.notes n ON n.counterparty_id = c.id WHERE n.owner_id = ${ACTOR} $$;
CREATE POLICY counterparties_mine ON app.counterparties FOR SELECT TO simetra_user USING (id IN (SELECT sets.my_counterparties()));
CREATE POLICY notes_read ON app.notes FOR SELECT TO simetra_user USING (counterparty_id IN (SELECT sets.my_counterparties()));
GRANT USAGE ON SCHEMA app TO simetra_user;
GRANT SELECT ON TABLE app.notes TO simetra_user;
`,
      },
      add({
        ...USERS,
        "custom-tables/Notes/Notes.meta.json": {
          ...NOTES,
          foreignKeys: [
            {
              name: "notes_counterparty_fk",
              columns: ["counterpartyId"],
              references: {
                object: { kind: "CustomTable", name: "Counterparty" },
                columns: ["id"],
              },
            },
          ],
        },
      })
    )
    const { after } = await passes(
      files,
      mapping((input) => {
        input.conversions[UNIT] = "removed"
      })
    )
    const sql = after.get(POLICIES)
    expect(sql).toContain("CREATE FUNCTION sets.my_counterparties()")
    expect(sql).toContain("FROM app.counterparty c")
    expect(sql).toContain("CREATE POLICY notes_read")
    expect(sql).not.toContain("counterparties_mine")
  })
})
