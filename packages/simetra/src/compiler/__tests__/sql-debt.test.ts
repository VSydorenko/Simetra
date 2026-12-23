import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import {
  attribute,
  catalog,
  customTable,
  metaFiles,
  project,
  salesDocument,
  uuid,
} from "./helpers"
import {
  DOCS_GRANT,
  POLICY_DEBT,
  POLICY_FUNCTION,
  POLICY_SHELL,
  POLICY_SQL,
  READ_POLICY,
  SQL_DEBT,
  policyFiles,
} from "./fixtures/policy-function"

const SALE_SQL = "documents/Sale/Sale.sql"
const TABLE_SQL = "custom-tables/T/T.sql"
const SHARED_SQL = "sql/public/misc.sql"
const DEBT = "sql-debt.json"

const POLICY = "CREATE POLICY p ON public.t USING (true);"
const TRIGGER =
  "CREATE TRIGGER trg BEFORE INSERT ON public.t FOR EACH ROW EXECUTE FUNCTION public.f();"
const HANDLER =
  "CREATE FUNCTION public.f() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$ BEGIN RETURN NEW; END $$;"

/** Документ `Sale` і прийнята таблиця `T` плюс `.sql` і перелік боргу. */
async function diagnostics(files: Record<string, unknown>) {
  const result = await compile(
    metaFiles({
      "project.meta.json": project(),
      ...salesDocument(),
      "custom-tables/T/T.meta.json": customTable("T"),
      ...files,
    })
  )
  return result.diagnostics
}

const debt = (units: string[]) => JSON.stringify({ units })

describe("debt ratchet: sql-debt.json", () => {
  it("a debt unit missing from sql-debt.json is an error", async () => {
    const found = await diagnostics({
      [TABLE_SQL]: `${HANDLER}\n${POLICY}`,
      [DEBT]: debt([]),
    })
    expect(found.map((d) => [d.code, d.file, d.params])).toEqual([
      ["sql.debt-grows", TABLE_SQL, { identity: "policy:public.t.p", line: 2 }],
    ])
  })

  it("a missing sql-debt.json is an empty list", async () => {
    const found = await diagnostics({ [TABLE_SQL]: POLICY })
    expect(found.map((d) => [d.code, d.params?.identity])).toEqual([
      ["sql.debt-grows", "policy:public.t.p"],
    ])
  })

  it("a listed debt unit compiles", async () => {
    expect(
      await diagnostics({
        [TABLE_SQL]: `${HANDLER}\n${POLICY}`,
        [DEBT]: debt(["policy:public.t.p"]),
      })
    ).toEqual([])
  })

  it("moving a trigger from a kind module to a shared file does not make it acceptable", async () => {
    // У модулі виду тригер — заборонений клас; перенесений у спільний `sql/`
    // він не стає ні прийнятним, ні боргом: тригер на таблиці виду —
    // помилка в будь-якому файлі (`docs/architecture/application-sql.md`
    // «Шляхи запису»).
    const inModule = await diagnostics({
      [SALE_SQL]: TRIGGER.replace("public.t", "public.sale"),
      [SHARED_SQL]: HANDLER,
    })
    expect(inModule.map((d) => d.code)).toEqual(["sql.statement-not-allowed"])
    const moved = await diagnostics({
      [SHARED_SQL]: `${HANDLER}\n${TRIGGER.replace("public.t", "public.sale")}`,
    })
    expect(moved.map((d) => [d.code, d.file, d.params?.identity])).toEqual([
      ["sql.kind-table-verbatim", SHARED_SQL, "trigger:public.sale.trg"],
    ])
  })

  it("a function with dynamic SQL is debt: unlisted grows, listed compiles", async () => {
    const dynamic = HANDLER.replace(
      "RETURN NEW;",
      "EXECUTE 'select 1'; RETURN NEW;"
    )
    const unlisted = await diagnostics({
      [TABLE_SQL]: dynamic,
      [DEBT]: debt([]),
    })
    expect(unlisted.map((d) => [d.code, d.params?.identity])).toEqual([
      ["sql.debt-grows", "function:public.f()"],
    ])
    expect(
      await diagnostics({
        [TABLE_SQL]: dynamic,
        [DEBT]: debt(["function:public.f()"]),
      })
    ).toEqual([])
  })

  it("a view that writes a kind table is never debt, listed or not", async () => {
    // Подання без `security_invoker` над таблицею виду — шлях запису
    // (`docs/architecture/application-sql.md` «Шляхи запису», форма `view`):
    // помилка в будь-якому файлі, тож запис у переліку застарілий, а
    // неперелічене не дає `sql.debt-grows`. Роль API пише крізь нього за явним
    // грантом (Р-980-3).
    const view =
      "CREATE VIEW public.v AS SELECT id FROM public.sale;\nGRANT UPDATE ON public.v TO authenticated;"
    const grant = "grant:grant:table:public.v:authenticated:update"
    expect(
      (await diagnostics({ [SHARED_SQL]: view, [DEBT]: debt([grant]) })).map(
        (d) => [d.code, d.params?.form]
      )
    ).toEqual([["sql.kind-table-verbatim", "view"]])
    expect(
      (
        await diagnostics({
          [SHARED_SQL]: view,
          [DEBT]: debt([grant, "view:public.v"]),
        })
      )
        .map((d) => d.code)
        .sort()
    ).toEqual(["sql.debt-stale", "sql.kind-table-verbatim"])
  })

  it("a view that writes no kind table stays debt", async () => {
    // Те саме подання з `security_invoker` шляхом запису не є: це звичайний
    // борг, який ратчет рахує.
    const view =
      "CREATE VIEW public.v WITH (security_invoker = true) AS SELECT id FROM public.sale;"
    expect(
      (await diagnostics({ [SHARED_SQL]: view })).map((d) => [
        d.code,
        d.params?.identity,
      ])
    ).toEqual([["sql.debt-grows", "view:public.v"]])
  })

  it("functions in the closed shell are never debt", async () => {
    // Функція в оболонці проходить і в модулі боргу, і в спільному файлі;
    // функція поза оболонкою там — борг.
    expect(
      await diagnostics({
        [SHARED_SQL]: HANDLER,
        [TABLE_SQL]: HANDLER.replace("f()", "g()"),
      })
    ).toEqual([])
    const open = await diagnostics({
      [SHARED_SQL]: HANDLER.replace(" VOLATILE", ""),
    })
    expect(open.map((d) => [d.code, d.params?.identity])).toEqual([
      ["sql.debt-grows", "function:public.f()"],
    ])
  })

  it("a kind module is never debt: its other classes stay errors", async () => {
    const found = await diagnostics({
      [SALE_SQL]: "CREATE POLICY p ON public.sale USING (true);",
      [DEBT]: debt(["policy:public.sale.p"]),
    })
    // Запис про одиницю модуля виду боргом не є, тож і він застарілий.
    expect(found.map((d) => d.code)).toEqual([
      "sql.statement-not-allowed",
      "sql.debt-stale",
    ])
  })

  it("a listed identity without a unit is stale", async () => {
    const found = await diagnostics({
      [TABLE_SQL]: POLICY,
      [DEBT]: debt(["policy:public.t.gone", "policy:public.t.p"]),
    })
    expect(found.map((d) => [d.code, d.file, d.pointer, d.params])).toEqual([
      [
        "sql.debt-stale",
        DEBT,
        "/units/0",
        { identity: "policy:public.t.gone" },
      ],
    ])
  })

  it("a listed function now in the closed shell is stale", async () => {
    const found = await diagnostics({
      [SHARED_SQL]: HANDLER,
      [DEBT]: debt(["function:public.f()"]),
    })
    expect(found.map((d) => [d.code, d.params?.identity])).toEqual([
      ["sql.debt-stale", "function:public.f()"],
    ])
  })

  it("paid-off debt cannot come back without introspect", async () => {
    // Оператор боргу видалено (виражено властивістю): запис застарів, `fix`
    // його прибирає, а повернута одиниця з тим самим ім'ям — знову ріст.
    const listed = debt(["policy:public.t.p"])
    expect((await diagnostics({ [DEBT]: listed })).map((d) => d.code)).toEqual([
      "sql.debt-stale",
    ])
    expect(await diagnostics({ [DEBT]: debt([]) })).toEqual([])
    const back = await diagnostics({ [TABLE_SQL]: POLICY, [DEBT]: debt([]) })
    expect(back.map((d) => [d.code, d.params?.identity])).toEqual([
      ["sql.debt-grows", "policy:public.t.p"],
    ])
  })

  it("a compile failing before stage 3 does not judge the debt", async () => {
    // Без моделі ідентичності неповні: ріст боргу тут був би шумом.
    const found = await diagnostics({
      [TABLE_SQL]: POLICY,
      "catalogs/Broken/Broken.meta.json": "{",
    })
    expect(found.map((d) => d.code)).not.toContain("sql.debt-grows")
    expect(found.map((d) => d.code)).toContain("file.invalid-json")
  })

  it("an unparsed .sql leaves debt unknown: no stale entries", async () => {
    const found = await diagnostics({
      [TABLE_SQL]: "CREATE POLICY",
      [DEBT]: debt(["policy:public.t.p"]),
    })
    expect(found.map((d) => d.code)).toEqual(["sql.parse"])
  })

  it.each([
    ["unsorted", ["policy:public.t.p", "function:public.f()"]],
    ["with duplicates", ["policy:public.t.p", "policy:public.t.p"]],
  ])("%s sql-debt.json is not canonical", async (_name, units) => {
    const found = await diagnostics({
      [TABLE_SQL]: POLICY,
      [DEBT]: debt(units),
    })
    // Перелік зламаний — ратчет над ним мовчить: причину вже названо.
    expect(found.map((d) => [d.code, d.file, d.pointer])).toEqual([
      ["debt.not-canonical", DEBT, "/units/1"],
    ])
  })

  it("an unknown key in sql-debt.json is a schema error", async () => {
    const found = await diagnostics({
      [DEBT]: JSON.stringify({ units: [], extra: 1 }),
    })
    expect(found.map((d) => [d.code, d.file, d.pointer])).toEqual([
      ["file.unknown-key", DEBT, "/extra"],
    ])
  })

  it("a subscription handler is never debt, listed or not", async () => {
    // Рішення 8: обробник поза оболонкою — `subscription.handler-not-closed`,
    // а не `sql.debt-grows`, і перелік боргу цього не змінює.
    const handlerFile = "sql/public/stamp.sql"
    const files = (extra: Record<string, unknown>) =>
      metaFiles({
        "project.meta.json": project(),
        "catalogs/Contract/Contract.meta.json": catalog("Contract", {
          attributes: [attribute("number", { type: "String", length: 20 })],
        }),
        "event-subscriptions/Stamp/Stamp.meta.json": {
          id: uuid(7101),
          kind: "EventSubscription",
          name: "Stamp",
          physicalName: "stamp",
          sources: [{ kind: "Catalog", name: "Contract" }],
          event: "beforeWrite",
          handler: { name: "stamp" },
        },
        [handlerFile]:
          "CREATE FUNCTION public.stamp() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
        ...extra,
      })
    for (const extra of [{}, { [DEBT]: debt(["function:public.stamp()"]) }]) {
      const found = (await compile(files(extra))).diagnostics
      // Обробник боргом не буває, тож запис про нього — застарілий.
      expect(found.map((d) => [d.code, d.params?.problem])).toEqual([
        ["subscription.handler-not-closed", "volatility"],
        ...(DEBT in extra ? [["sql.debt-stale", undefined]] : []),
      ])
    }
  })
})

describe("declared functions are never debt", () => {
  // Задекларована функція поза оболонкою — `sql.closed-shell`, а не запис
  // ратчета (спека декларацій функцій §5.3): ні `debt-grows` без запису, а
  // запис про неї — застарілий.
  const DYNAMIC = HANDLER.replace(
    "RETURN NEW;",
    "EXECUTE 'select 1'; RETURN NEW;"
  )
  const declared = {
    [SHARED_SQL.replace(/\.sql$/, ".functions.json")]: JSON.stringify({
      functions: [{ id: uuid(7201), function: { name: "f" }, callers: [] }],
    }),
  }

  it.each([
    { listed: [], expected: [["sql.closed-shell", SHARED_SQL]] },
    {
      listed: ["function:public.f()"],
      expected: [
        ["sql.debt-stale", DEBT],
        ["sql.closed-shell", SHARED_SQL],
      ],
    },
  ])("listed $listed", async ({ listed, expected }) => {
    const found = await diagnostics({
      [SHARED_SQL]: DYNAMIC,
      [DEBT]: debt(listed),
      ...declared,
    })
    expect(found.map((d) => [d.code, d.file])).toEqual(expected)
  })
})

describe("debt ratchet: policy functions", () => {
  // Функція політики — форма платформи (`ruledFunctions`): боргом не буває
  // навіть поза закритою оболонкою (її помилку дає `sql.closed-shell`), а
  // політики-викликачі й гранти прийнятої таблиці лишаються боргом.
  const FUNCTION = "function:sets.f()"
  const codes = async (sql: string, debt: readonly string[]) =>
    (await compile(policyFiles(sql, debt))).diagnostics.map((d) => [
      d.code,
      d.file,
      d.params?.identity ?? d.params?.reason ?? d.params?.problem,
    ])
  const CALLERS = READ_POLICY() + DOCS_GRANT()

  it("the caller policy stays debt", async () => {
    expect(await codes(POLICY_FUNCTION() + CALLERS, POLICY_DEBT([]))).toEqual([
      ["sql.debt-grows", POLICY_SQL, "policy:public.docs.docs_read"],
    ])
  })

  it("a repair function in the debt list is accepted debt with its repair error", async () => {
    // Без ключового слова волатильності функція поза оболонкою — борг, а
    // форма функції політики — ремонт (`volatility`).
    const shell = POLICY_FUNCTION({
      shell: "SECURITY DEFINER SET search_path = ''",
    })
    expect(
      await codes(shell + CALLERS, [...POLICY_DEBT(), FUNCTION].sort())
    ).toEqual([["sql.policy-helper-correlated", POLICY_SQL, "volatility"]])
  })

  it("a function rewritten into the form leaves the list: sql.debt-stale", async () => {
    expect(
      await codes(
        POLICY_FUNCTION() + CALLERS,
        [...POLICY_DEBT(), FUNCTION].sort()
      )
    ).toEqual([["sql.debt-stale", SQL_DEBT, FUNCTION]])
  })

  it("a policy function outside the closed shell is no debt but sql.closed-shell", async () => {
    const open = POLICY_FUNCTION({
      shell: POLICY_SHELL.replace("SET search_path = '' ", ""),
    })
    expect(
      await codes(open + CALLERS, [...POLICY_DEBT(), FUNCTION].sort())
    ).toEqual([
      ["sql.debt-stale", SQL_DEBT, FUNCTION],
      ["sql.closed-shell", POLICY_SQL, "searchPath"],
    ])
  })

  // Ремонт `sql.closed-function-call`: функції переїхали із закритої схеми, а
  // в боргових викликачах змінилась лише назва схеми. Ідентичність одиниці тіла
  // не містить, тож прийнятий борг лишається тим самим.
  it.each<{ schema: string; expected: unknown[] }>([
    {
      schema: "sets",
      expected: [
        ["sql.closed-function-call", POLICY_SQL, "function:public.w()"],
        ["sql.closed-function-call", POLICY_SQL, "trigger:public.docs.t"],
      ],
    },
    { schema: "app", expected: [] },
  ])(
    "debt callers of functions in the schema $schema stay the same accepted debt",
    async ({ schema, expected }) => {
      const files = policyFiles(
        POLICY_FUNCTION() +
          CALLERS +
          `CREATE FUNCTION ${schema}.h() RETURNS int LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT 1 $$;\n` +
          `CREATE FUNCTION ${schema}.touch() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;\n` +
          `CREATE FUNCTION public.w() RETURNS int LANGUAGE sql AS $$ SELECT ${schema}.h() $$;\n` +
          `CREATE TRIGGER t BEFORE INSERT ON public.docs FOR EACH ROW EXECUTE FUNCTION ${schema}.touch();\n`,
        [
          ...POLICY_DEBT(),
          "function:public.w()",
          "trigger:public.docs.t",
        ].sort()
      )
      files.set(
        POLICY_SQL.replace(/\.sql$/, ".functions.json"),
        JSON.stringify({
          functions: ["h", "touch"].map((name, n) => ({
            id: uuid(7301 + n),
            function: { schema, name },
            callers: [],
          })),
        })
      )
      const { diagnostics } = await compile(files)
      expect(
        diagnostics.map((d) => [
          d.code,
          d.file,
          d.params?.unit ?? d.params?.identity,
        ])
      ).toEqual(expected)
    }
  )
})

describe("a grant to an external role on an application object is a declaration, not debt (ADR-0160)", () => {
  // `T` — прийнята таблиця `public.t`; `sale` — таблиця виду документа.
  const grant = (target: string, role: string, tail = "") =>
    `GRANT SELECT, INSERT ON TABLE ${target} TO ${role}${tail};`
  const codes = async (sql: string, listed: string[] = []) =>
    (await diagnostics({ [SHARED_SQL]: sql, [DEBT]: debt(listed) })).map(
      (d) => d.code
    )

  it("a grant to an external role on a CustomTable is no debt: not listed compiles", async () => {
    expect(await codes(grant("public.t", "app_writer"))).toEqual([])
    expect(
      await codes(
        "GRANT SELECT (id), UPDATE (id) ON TABLE public.t TO app_writer, app_reader;"
      )
    ).toEqual([])
  })

  // Послідовність — та, яку `DEFAULT` колонки прийнятої таблиці називає
  // `nextval`; `public.loose` ні до якої колонки не належить.
  const SERIAL = {
    "custom-tables/S/S.meta.json": customTable("S", {
      physicalName: "s",
      columns: [
        {
          id: uuid(7101),
          name: "id",
          physicalName: "id",
          type: "Integer",
          notNull: true,
          default: "nextval('public.s_seq'::regclass)",
        },
      ],
      primaryKey: { name: "s_pkey", columns: ["id"] },
    }),
  }
  const OBJECTS = [
    "CREATE SEQUENCE public.s_seq;",
    "CREATE SEQUENCE public.loose;",
    "CREATE VIEW public.tv WITH (security_invoker = true) AS SELECT id FROM public.t;",
    "CREATE FUNCTION public.rpc(p int) RETURNS int LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT p $$;",
  ].join("\n")
  /** Ідентичності, яких ратчет не має в переліку: лише гранти. */
  const grown = async (sql: string) =>
    (
      await diagnostics({
        ...SERIAL,
        [SHARED_SQL]: `${OBJECTS}\n${sql}`,
        [DEBT]: debt([]),
      })
    )
      .filter(
        (d) =>
          d.code === "sql.debt-grows" &&
          String(d.params?.identity).startsWith("grant:")
      )
      .map((d) => d.params?.identity)

  it.each([
    ["a view", "GRANT SELECT, UPDATE ON TABLE public.tv TO app_writer;"],
    [
      "a function by its signature",
      "GRANT EXECUTE ON FUNCTION public.rpc(int) TO app_writer;",
    ],
    [
      "the sequence of a CustomTable column",
      "GRANT USAGE, SELECT ON SEQUENCE public.s_seq TO app_writer;",
    ],
    ["an application schema", "GRANT USAGE ON SCHEMA public TO app_writer;"],
  ])("%s: a declaration", async (_case, sql) => {
    expect(await grown(sql)).toEqual([])
  })

  it.each([
    ["CREATE on a schema", "GRANT CREATE ON SCHEMA public TO app_writer;"],
    ["ALL on a schema", "GRANT ALL ON SCHEMA public TO app_writer;"],
    [
      "UPDATE on a sequence",
      "GRANT UPDATE ON SEQUENCE public.s_seq TO app_writer;",
    ],
    [
      "a sequence no CustomTable column names",
      "GRANT USAGE ON SEQUENCE public.loose TO app_writer;",
    ],
    [
      "a function without its signature",
      "GRANT EXECUTE ON FUNCTION public.rpc TO app_writer;",
    ],
    [
      "a function granted to a platform role",
      "GRANT EXECUTE ON FUNCTION public.rpc(int) TO simetra_command;",
    ],
    [
      "a function WITH GRANT OPTION",
      "GRANT EXECUTE ON FUNCTION public.rpc(int) TO app_writer WITH GRANT OPTION;",
    ],
  ])("%s stays debt", async (_case, sql) => {
    expect(await grown(sql)).toHaveLength(1)
  })

  it("a listed entry of such a grant is stale", async () => {
    const found = await diagnostics({
      [SHARED_SQL]: grant("public.t", "app_writer"),
      [DEBT]: debt(["grant:grant:table:public.t:app_writer:insert,select"]),
    })
    expect(found.map((d) => [d.code, d.file])).toEqual([
      ["sql.debt-stale", DEBT],
    ])
  })

  // Кожен рядок — поза закритою формою: лишається боргом (грант не в переліку
  // — `sql.debt-grows`).
  it.each([
    ["a platform role", grant("public.t", "simetra_command")],
    ["a platform login role", grant("public.t", "simetra_runtime")],
    ["a provider API role (supabase)", grant("public.t", "authenticated")],
    ["a guest API role (supabase)", grant("public.t", "anon")],
    ["a service role (supabase)", grant("public.t", "service_role")],
    ["a provider API role (postgres)", grant("public.t", "simetra_user")],
    ["a provider login role (supabase)", grant("public.t", "authenticator")],
    ["a provider login role (postgres)", grant("public.t", "simetra_auth")],
    ["a provider owner role (supabase)", grant("public.t", "postgres")],
    ["a provider owner role (postgres)", grant("public.t", "simetra_owner")],
    ["a predefined pg_ role", grant("public.t", "pg_read_all_data")],
    ["a kind table", grant("public.sale", "app_writer")],
    [
      "WITH GRANT OPTION",
      grant("public.t", "app_writer", " WITH GRANT OPTION"),
    ],
    ["PUBLIC", grant("public.t", "PUBLIC")],
    ["an unqualified table", grant("t", "app_writer")],
    ["an unknown table", grant("public.nope", "app_writer")],
    [
      "a mixed target list",
      "GRANT SELECT ON TABLE public.t, public.sale TO app_writer;",
    ],
    [
      "a mixed grantee list",
      "GRANT SELECT ON TABLE public.t TO app_writer, simetra_command;",
    ],
    [
      "GRANTED BY",
      "GRANT SELECT ON TABLE public.t TO app_writer GRANTED BY app_owner;",
    ],
  ])("%s stays debt", async (_case, sql) => {
    expect(await codes(sql)).toContain("sql.debt-grows")
  })

  it("a REVOKE on a CustomTable stays debt", async () => {
    expect(
      await codes("REVOKE SELECT ON TABLE public.t FROM app_writer;")
    ).toContain("sql.debt-grows")
  })
})

describe("sql.debt-grows hint for an external table grant", () => {
  it("tells that the declaration needs a schema-qualified CustomTable", async () => {
    const found = await diagnostics({
      [SHARED_SQL]: "GRANT SELECT ON TABLE t TO app_writer;",
      [DEBT]: debt([]),
    })
    const grows = found.find((d) => d.code === "sql.debt-grows")
    expect(String(grows?.hint)).toContain("ON TABLE schema.table")
    // Переїзд із Supabase: інакше підказка вела б до боргу, а не до імені
    expect(String(grows?.hint)).toContain("another name")
  })
})
