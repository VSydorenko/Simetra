import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import {
  authorCarrierLinks,
  authorCarrierSources,
  carrierBackfillStatements,
  carrierCopyRead,
  carrierLinks,
} from "../rights/carrier-units"
import { hasEmptySearchPath, routineLanguage } from "../sql/closed-forms"
import { executeGrants } from "../sql/execute-grants"
import type { SqlUnit } from "../sql/units"
import {
  COMMENT_FILE,
  authorCarrier,
  compileRights,
  containerChain,
  policyDomain,
  rightsFiles,
  scopeRootCarrier,
  singleTenantRights,
  withRoles,
  writeRoles,
} from "./fixtures/rights"
import {
  bodyShape,
  expectedFunction,
  funcNames,
  loadShapeParsers,
  nodes,
  relationsOf,
  tree,
} from "./fixtures/sql-shape"
import { uuid } from "./helpers"

beforeAll(loadShapeParsers)

const carriers = (model: CompiledModel) =>
  model.sqlUnits.filter((u) => u.generator === "carriers")

function unit(model: CompiledModel, identity: string): SqlUnit {
  const found = model.sqlUnits.find((u) => u.identity === identity)
  expect(found, identity).toBeDefined()
  return found!
}

describe("buildCarrierUnits", () => {
  it("derives copies on insert and on a changed link FOR SHARE, keeps them otherwise", async () => {
    const model = (await compileRights(policyDomain())).model!
    expect(
      unit(
        model,
        "trigger:public.task_checklist.task_checklist_simetra_carriers"
      ).tree
    ).toEqual(
      tree(
        "CREATE TRIGGER task_checklist_simetra_carriers BEFORE INSERT OR UPDATE ON public.task_checklist FOR EACH ROW EXECUTE FUNCTION public.task_checklist_simetra_carriers();"
      )
    )
    const fn = unit(
      model,
      "function:public.task_checklist_simetra_carriers()"
    ).sql
    const source =
      "FROM public.task s WHERE s.org_id = NEW.org_id AND s.id = NEW.parent_id"
    const rederive = (copy: string) =>
      `    IF NEW.${copy} IS DISTINCT FROM OLD.${copy} THEN\n` +
      `      SELECT s.${copy} INTO NEW.${copy} ${source};\n` +
      "    END IF;"
    expect(bodyShape(fn)).toEqual(
      bodyShape(
        expectedFunction(
          "public.task_checklist_simetra_carriers",
          [
            "BEGIN",
            "  IF TG_OP = 'INSERT' OR NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN",
            "    SELECT s.assignee_id, s.project_id, s.region_id",
            "      INTO NEW.assignee_id, NEW.project_id, NEW.region_id",
            `      ${source} FOR SHARE;`,
            "  ELSE",
            rederive("assignee_id"),
            rederive("project_id"),
            rederive("region_id"),
            "  END IF;",
            "  RETURN NEW;",
            "END",
          ].join("\n")
        )
      )
    )
    // Жодного прапорця сесії чи глибини тригерів: копію визначає лише джерело.
    const calls = funcNames(bodyShape(fn))
    expect(calls).not.toContain("current_setting")
    expect(calls).not.toContain("pg_trigger_depth")
  })

  it("propagates every column a copy reads, scope first", async () => {
    const model = (await compileRights(policyDomain())).model!
    expect(
      unit(model, "trigger:public.task.task_simetra_carriers_out").tree
    ).toEqual(
      tree(
        "CREATE TRIGGER task_simetra_carriers_out AFTER UPDATE ON public.task FOR EACH ROW WHEN (OLD.assignee_id IS DISTINCT FROM NEW.assignee_id OR OLD.project_id IS DISTINCT FROM NEW.project_id OR OLD.region_id IS DISTINCT FROM NEW.region_id) EXECUTE FUNCTION public.task_simetra_carriers_out();"
      )
    )
    expect(
      unit(model, "trigger:public.task.task_simetra_carriers_out_insert").tree
    ).toEqual(
      tree(
        "CREATE TRIGGER task_simetra_carriers_out_insert AFTER INSERT ON public.task FOR EACH ROW EXECUTE FUNCTION public.task_simetra_carriers_out();"
      )
    )
    expect(
      bodyShape(unit(model, "function:public.task_simetra_carriers_out()").sql)
    ).toEqual(
      bodyShape(
        expectedFunction(
          "public.task_simetra_carriers_out",
          [
            "BEGIN",
            "  UPDATE public.task_checklist d SET assignee_id = NEW.assignee_id, project_id = NEW.project_id, region_id = NEW.region_id",
            "    WHERE d.org_id = NEW.org_id AND d.parent_id = NEW.id AND (d.assignee_id IS DISTINCT FROM NEW.assignee_id OR d.project_id IS DISTINCT FROM NEW.project_id OR d.region_id IS DISTINCT FROM NEW.region_id);",
            "  UPDATE public.task_comment d SET task_id_assignee_id = NEW.assignee_id",
            "    WHERE d.org_id = NEW.org_id AND d.task_id = NEW.id AND (d.task_id_assignee_id IS DISTINCT FROM NEW.assignee_id);",
            "  UPDATE public.task_report d SET task_id_assignee_id = NEW.assignee_id",
            "    WHERE d.org_id = NEW.org_id AND d.task_id = NEW.id AND (d.task_id_assignee_id IS DISTINCT FROM NEW.assignee_id);",
            "  RETURN NULL;",
            "END",
          ].join("\n")
        )
      )
    )
    // Другий хід: копію шляху коментаря читає копія його ТЧ.
    expect(
      unit(
        model,
        "trigger:public.task_comment.task_comment_simetra_carriers_out"
      ).tree
    ).toEqual(
      tree(
        "CREATE TRIGGER task_comment_simetra_carriers_out AFTER UPDATE ON public.task_comment FOR EACH ROW WHEN (OLD.task_id_assignee_id IS DISTINCT FROM NEW.task_id_assignee_id) EXECUTE FUNCTION public.task_comment_simetra_carriers_out();"
      )
    )
    expect(
      bodyShape(
        unit(model, "function:public.task_comment_simetra_carriers_out()").sql
      )
    ).toEqual(
      bodyShape(
        expectedFunction(
          "public.task_comment_simetra_carriers_out",
          [
            "BEGIN",
            "  UPDATE public.task_comment_attachments d SET task_id_assignee_id = NEW.task_id_assignee_id",
            "    WHERE d.org_id = NEW.org_id AND d.parent_id = NEW.id AND (d.task_id_assignee_id IS DISTINCT FROM NEW.task_id_assignee_id);",
            "  RETURN NULL;",
            "END",
          ].join("\n")
        )
      )
    )
  })

  it("links a tabular row of the scope root by parent_id alone", async () => {
    const model = (await compileRights(policyDomain(scopeRootCarrier()))).model!
    expect(
      bodyShape(
        unit(model, "function:public.organization_sites_simetra_carriers()").sql
      )
    ).toEqual(
      bodyShape(
        expectedFunction(
          "public.organization_sites_simetra_carriers",
          [
            "BEGIN",
            "  IF TG_OP = 'INSERT' OR NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN",
            "    SELECT s.owner_id INTO NEW.owner_id FROM public.organization s WHERE s.id = NEW.parent_id FOR SHARE;",
            "  ELSE",
            "    IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN",
            "      SELECT s.owner_id INTO NEW.owner_id FROM public.organization s WHERE s.id = NEW.parent_id;",
            "    END IF;",
            "  END IF;",
            "  RETURN NEW;",
            "END",
          ].join("\n")
        )
      )
    )
    expect(
      bodyShape(
        unit(model, "function:public.organization_simetra_carriers_out()").sql
      )
    ).toEqual(
      bodyShape(
        expectedFunction(
          "public.organization_simetra_carriers_out",
          [
            "BEGIN",
            "  UPDATE public.organization_sites d SET owner_id = NEW.owner_id",
            "    WHERE d.parent_id = NEW.id AND (d.owner_id IS DISTINCT FROM NEW.owner_id);",
            "  RETURN NULL;",
            "END",
          ].join("\n")
        )
      )
    )
  })

  it("carrier functions are closed and grant nothing", async () => {
    const model = (await compileRights(policyDomain())).model!
    const units = carriers(model)
    const functions = units.filter((u) => u.class === "function")
    expect(functions.map((u) => u.identity).sort()).toEqual([
      "function:public.task_checklist_simetra_carriers()",
      "function:public.task_comment_attachments_simetra_carriers()",
      "function:public.task_comment_simetra_carriers()",
      "function:public.task_comment_simetra_carriers_out()",
      "function:public.task_report_simetra_carriers()",
      "function:public.task_simetra_carriers_out()",
    ])
    for (const fn of functions) {
      const create = (
        fn.tree as {
          CreateFunctionStmt: {
            options: { DefElem: { defname: string; arg?: unknown } }[]
          }
        }
      ).CreateFunctionStmt
      expect(routineLanguage(fn.tree as never), fn.identity).toBe("plpgsql")
      expect(
        create.options.find((o) => o.DefElem.defname === "security")?.DefElem
          .arg,
        fn.identity
      ).toEqual({ Boolean: { boolval: true } })
      expect(hasEmptySearchPath(fn.tree as never), fn.identity).toBe(true)
      // Кожне відношення тіла — кваліфіковане (і ціль `UPDATE`, яку дерево
      // несе без обгортки `RangeVar`).
      const relations = relationsOf(
        bodyShape(fn.sql).map((s) => s.expressions.map((e) => e.tree))
      )
      expect(relations.length, fn.identity).toBeGreaterThan(0)
      for (const r of relations) expect(r.schemaname, r.relname).toBe("public")
      const signature = fn.identity.slice("function:".length)
      expect(
        units
          .filter(
            (u) =>
              u.class === "grant" && u.sql.includes(`FUNCTION ${signature} `)
          )
          .map((u) => u.sql)
          .sort()
      ).toEqual(executeGrants(signature, []).sort())
    }
  })

  it("renders nothing for a table without copies", async () => {
    expect(carriers((await compileRights(rightsFiles())).model!)).toEqual([])
  })

  // Спека прав контейнера §2: копія ланцюжка — той самий механізм, що копія
  // шляху; кожен рівень виводить копію з рівня вище й поширює на нижчий.
  it("a chain of three copy levels: each derives from the level above and propagates to the one below", async () => {
    const model = (await compileRights(withRoles(containerChain()))).model!
    expect(
      carriers(model)
        .filter((u) => u.class !== "grant")
        .map((u) => u.identity)
    ).toEqual([
      "function:public.note_simetra_carriers()",
      "function:public.reply_simetra_carriers()",
      "function:public.reply_simetra_carriers_bnd()",
      "function:public.reply_simetra_carriers_out()",
      "function:public.task_comment_simetra_carriers()",
      "function:public.task_comment_simetra_carriers_bnd()",
      "function:public.task_comment_simetra_carriers_out()",
      "function:public.task_simetra_carriers_bnd()",
      "function:public.task_simetra_carriers_out()",
      "trigger:public.note.note_simetra_carriers",
      "trigger:public.reply.reply_simetra_carriers",
      "trigger:public.reply.reply_simetra_carriers_bnd",
      "trigger:public.reply.reply_simetra_carriers_out",
      "trigger:public.reply.reply_simetra_carriers_out_insert",
      "trigger:public.task.task_simetra_carriers_bnd",
      "trigger:public.task.task_simetra_carriers_out",
      "trigger:public.task.task_simetra_carriers_out_insert",
      "trigger:public.task_comment.task_comment_simetra_carriers",
      "trigger:public.task_comment.task_comment_simetra_carriers_bnd",
      "trigger:public.task_comment.task_comment_simetra_carriers_out",
      "trigger:public.task_comment.task_comment_simetra_carriers_out_insert",
    ])
    // Рівень `table` читає `read` рядка `source` через `through` у копію `copy`.
    const levels = [
      ["task_comment", "task", "task_id", "task_id_project_id", "project_id"],
      [
        "reply",
        "task_comment",
        "comment_id",
        "comment_id_project_id",
        "task_id_project_id",
      ],
      [
        "note",
        "reply",
        "reply_id",
        "reply_id_project_id",
        "comment_id_project_id",
      ],
    ] as const
    for (const [table, source, through, copy, read] of levels) {
      const from = `FROM public.${source} s WHERE s.org_id = NEW.org_id AND s.id = NEW.${through}`
      expect(
        unit(model, `trigger:public.${table}.${table}_simetra_carriers`).tree
      ).toEqual(
        tree(
          `CREATE TRIGGER ${table}_simetra_carriers BEFORE INSERT OR UPDATE ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.${table}_simetra_carriers();`
        )
      )
      expect(
        bodyShape(
          unit(model, `function:public.${table}_simetra_carriers()`).sql
        )
      ).toEqual(
        bodyShape(
          expectedFunction(
            `public.${table}_simetra_carriers`,
            [
              "BEGIN",
              `  IF TG_OP = 'INSERT' OR NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.${through} IS DISTINCT FROM OLD.${through} THEN`,
              `    SELECT s.${read} INTO NEW.${copy} ${from} FOR SHARE;`,
              "  ELSE",
              `    IF NEW.${copy} IS DISTINCT FROM OLD.${copy} THEN`,
              `      SELECT s.${read} INTO NEW.${copy} ${from};`,
              "    END IF;",
              "  END IF;",
              "  RETURN NEW;",
              "END",
            ].join("\n")
          )
        )
      )
      // Поширення — на джерелі: умова за колонкою, яку читає копія рівня.
      expect(
        unit(model, `trigger:public.${source}.${source}_simetra_carriers_out`)
          .tree
      ).toEqual(
        tree(
          `CREATE TRIGGER ${source}_simetra_carriers_out AFTER UPDATE ON public.${source} FOR EACH ROW WHEN (OLD.${read} IS DISTINCT FROM NEW.${read}) EXECUTE FUNCTION public.${source}_simetra_carriers_out();`
        )
      )
      expect(
        bodyShape(
          unit(model, `function:public.${source}_simetra_carriers_out()`).sql
        )
      ).toEqual(
        bodyShape(
          expectedFunction(
            `public.${source}_simetra_carriers_out`,
            [
              "BEGIN",
              `  UPDATE public.${table} d SET ${copy} = NEW.${read}`,
              `    WHERE d.org_id = NEW.org_id AND d.${through} = NEW.id AND (d.${copy} IS DISTINCT FROM NEW.${read});`,
              "  RETURN NULL;",
              "END",
            ].join("\n")
          )
        )
      )
    }
  })

  it("carrier and effects function names of long tables with a common start do not collide", async () => {
    // Функція виведення носіїв бере ім'я тригера `derive`, а він іде спільним
    // префіксом рядкових `BEFORE`-тригерів з хешем повної назви
    // (`docs/architecture/write-core.md` «Авторство й порядок
    // `BEFORE`-тригерів»), як функції ефектів: у довгої основної таблиці й її
    // ТЧ імена різні, тож компілятор не має колізії.
    const long = "c".repeat(60)
    const result = await compileRights(
      policyDomain({
        [COMMENT_FILE]: {
          physicalName: long,
          tabularSections: [
            {
              id: uuid(6521),
              name: "attachments",
              physicalName: `${long}_a`,
              attributes: [],
            },
          ],
        },
      })
    )
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => [d.code, d.file, d.pointer, d.params?.name])
    ).toEqual([])
  })
})

/** Оператори `SELECT … INTO` тіла plpgsql — без глибини вкладення. */
const reads = (createFunction: string) =>
  bodyShape(createFunction)
    .filter((s) => s.type === "execsql")
    .map(({ type, target, expressions }) => ({ type, target, expressions }))

/**
 * Дерево без `FOR SHARE`: ядро читає джерело без замка
 * (`docs/architecture/write-core.md` «Право в ядрі»).
 */
function withoutLock<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (key, v: unknown) =>
      key === "lockingClause" ? undefined : v
    )
  ) as T
}

describe("carrierCopyRead", () => {
  it("читання ядра й тригера — один будівник", async () => {
    for (const [files, table] of [
      // Шлях `task.assignee`: зв'язок через FK зі скоупом.
      [policyDomain(), "task_comment"],
      // Зв'язок через колонку авторства: `createdBy.mentor`.
      [singleTenantRights(authorCarrier()), "note"],
    ] as const) {
      const model = (await compileRights(files)).model!
      const links = carrierLinks(model.physical).filter(
        (l) => l.table.name === table
      )
      expect(links.length, table).toBeGreaterThan(0)
      // Гілка вставки й зміни зв'язку — оператори з `FOR SHARE`.
      const trigger = reads(
        unit(model, `function:public.${table}_simetra_carriers()`).sql
      ).filter((s) => nodes(s.expressions, "lockingClause").length > 0)
      const coreOf = (rename: (sql: string) => string) =>
        reads(
          expectedFunction(
            "public.core",
            [
              // `v_new` ядра — змінна `record` (ядро команд,
              // `docs/architecture/write-core.md` «Право в ядрі»).
              "DECLARE",
              "  v_new record;",
              "BEGIN",
              ...links.map((l) => rename(carrierCopyRead(l, "v_new", false))),
              "  RETURN NEW;",
              "END",
            ].join("\n")
          )
        )
      expect(
        coreOf((sql) => sql.replaceAll("v_new", "NEW")),
        table
      ).toEqual(withoutLock(trigger))
      // Ядро читає й пише лише `v_new`: жодного `NEW` ні в цілі, ні в умові.
      const core = coreOf((sql) => sql)
      expect(
        nodes(core, "ColumnRef").filter(
          (ref) =>
            (ref as { fields: { String?: { sval: string } }[] }).fields[0]
              ?.String?.sval === "new"
        ),
        table
      ).toEqual([])
      expect(
        core.every((s) => s.target?.variable.startsWith("v_new.")),
        table
      ).toBe(true)
      expect(trigger.length, table).toBe(links.length)
    }
  })
})

describe("authorCarrierSources", () => {
  type CreateFunction = {
    CreateFunctionStmt: {
      options: { DefElem: { defname: string; arg?: unknown } }[]
    }
  }
  const SOURCES = "simetra.current_user_carrier_sources()"

  it("джерела авторства: лише колонки зв'язків через авторство, WHERE ключ = current_user_id(), DEFINER, row_security off, EXECUTE лише command", async () => {
    const model = (await compileRights(singleTenantRights(authorCarrier())))
      .model!
    expect(
      authorCarrierLinks(model.physical, "camelCase").map((l) => [
        l.table.name,
        l.through,
      ])
    ).toEqual([["note", "created_by_id"]])
    expect(authorCarrierSources(model.physical, "camelCase")).toEqual({
      fn: { schema: "simetra", name: "current_user_carrier_sources" },
      columns: [{ name: "mentor_id", type: "uuid" }],
    })
    const fn = unit(model, `function:${SOURCES}`)
    expect(fn.generator).toBe("carriers")
    expect(fn.requires).toEqual([
      { type: "table", schema: "public", name: "users" },
      { type: "unit", identity: "function:simetra.current_user_id()" },
    ])
    // Форма цілком, крім тіла: лише колонки-джерела зв'язків авторства з
    // їхніми типами, `sql STABLE DEFINER`, порожній `search_path` і
    // `row_security = off`.
    expect(withoutBody(fn.tree as CreateFunction)).toEqual(
      withoutBody(
        tree(
          `CREATE OR REPLACE FUNCTION ${SOURCES} RETURNS TABLE (mentor_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' SET row_security = off AS 'SELECT 1';`
        ) as CreateFunction
      )
    )
    const create = (fn.tree as CreateFunction).CreateFunctionStmt
    const option = (name: string) =>
      create.options.find((o) => o.DefElem.defname === name)?.DefElem.arg
    const body = (
      option("as") as { List: { items: { String: { sval: string } }[] } }
    ).List.items[0]!.String.sval
    expect(tree(body)).toEqual(
      tree(
        "SELECT s.mentor_id FROM public.users s WHERE s.id = (SELECT simetra.current_user_id())"
      )
    )
    expect(
      carriers(model)
        .filter((u) => u.class === "grant" && u.sql.includes(SOURCES))
        .map((u) => u.sql)
        .sort()
    ).toEqual(executeGrants(SOURCES, ["command"]).sort())
  })

  it("без зв'язку через авторство — функції немає", async () => {
    const model = (await compileRights(policyDomain(writeRoles()))).model!
    // Копії є (шлях `task.assignee`), але жодна — не через авторство.
    expect(carrierLinks(model.physical).length).toBeGreaterThan(0)
    expect(authorCarrierSources(model.physical, "camelCase")).toBeUndefined()
    expect(
      model.sqlUnits.filter((u) =>
        u.sql.includes("current_user_carrier_sources")
      )
    ).toEqual([])
  })
})

/** Дерево `CREATE FUNCTION` без тіла: тіло порівнюється окремим деревом. */
function withoutBody<
  T extends {
    CreateFunctionStmt: { options: { DefElem: { defname: string } }[] }
  },
>(fn: T): T {
  return {
    ...fn,
    CreateFunctionStmt: {
      ...fn.CreateFunctionStmt,
      options: fn.CreateFunctionStmt.options.filter(
        (o) => o.DefElem.defname !== "as"
      ),
    },
  }
}

describe("carrierBackfillStatements", () => {
  const pending = (name: string, ...columns: string[]) => ({
    table: { schema: "public", name },
    columns,
  })
  const physicalOf = async (...layers: Parameters<typeof policyDomain>) =>
    (await compileRights(policyDomain(...layers))).model!.physical

  /**
   * Пари рівності умови: `{ local, source }` за аліасами — `d` (залежна) чи
   * `NEW` (рядок джерела в тригері поширення) проти `s` (джерело кроку).
   */
  function linkPairs(where: unknown): { local: string; source: string }[] {
    const field = (ref: unknown) => {
      const fields = (
        ref as { ColumnRef: { fields: { String: { sval: string } }[] } }
      ).ColumnRef.fields.map((f) => f.String.sval)
      return { alias: fields[0]!, column: fields[1]! }
    }
    return nodes(where, "A_Expr").flatMap((node) => {
      const expr = node as { kind: string; lexpr: unknown; rexpr: unknown }
      if (expr.kind !== "AEXPR_OP") return []
      const [l, r] = [field(expr.lexpr), field(expr.rexpr)]
      const local = l.alias === "d" ? l : r
      const source = l.alias === "d" ? r : l
      return [{ local: local.column, source: source.column }]
    })
  }

  it("backfills copies through the composite key of their link", async () => {
    const physical = await physicalOf()
    const statements = carrierBackfillStatements(physical, [
      pending("task_checklist", "assignee_id", "region_id", "project_id"),
    ])
    expect(statements.map((s) => [s.table, s.source, tree(s.sql)])).toEqual([
      [
        { schema: "public", name: "task_checklist" },
        { schema: "public", name: "task" },
        tree(
          "UPDATE public.task_checklist AS d SET (assignee_id, project_id, region_id) = (SELECT s.assignee_id, s.project_id, s.region_id FROM public.task AS s WHERE s.org_id OPERATOR(pg_catalog.=) d.org_id AND s.id OPERATOR(pg_catalog.=) d.parent_id)" +
            " WHERE d.assignee_id IS DISTINCT FROM (SELECT s.assignee_id FROM public.task AS s WHERE s.org_id OPERATOR(pg_catalog.=) d.org_id AND s.id OPERATOR(pg_catalog.=) d.parent_id)" +
            " OR d.project_id IS DISTINCT FROM (SELECT s.project_id FROM public.task AS s WHERE s.org_id OPERATOR(pg_catalog.=) d.org_id AND s.id OPERATOR(pg_catalog.=) d.parent_id)" +
            " OR d.region_id IS DISTINCT FROM (SELECT s.region_id FROM public.task AS s WHERE s.org_id OPERATOR(pg_catalog.=) d.org_id AND s.id OPERATOR(pg_catalog.=) d.parent_id)"
        ),
      ],
    ])
    // Лише очікувані колонки: решта копій зв'язку вже узгоджена.
    expect(
      carrierBackfillStatements(physical, [
        pending("task_checklist", "region_id"),
      ]).map((s) => tree(s.sql))
    ).toEqual([
      tree(
        "UPDATE public.task_checklist AS d SET (region_id) = (SELECT s.region_id FROM public.task AS s WHERE s.org_id OPERATOR(pg_catalog.=) d.org_id AND s.id OPERATOR(pg_catalog.=) d.parent_id)" +
          " WHERE d.region_id IS DISTINCT FROM (SELECT s.region_id FROM public.task AS s WHERE s.org_id OPERATOR(pg_catalog.=) d.org_id AND s.id OPERATOR(pg_catalog.=) d.parent_id)"
      ),
    ])
  })

  it("a row without a link gets a NULL copy", async () => {
    // Підзапит у `SET`, а не `UPDATE … FROM`: внутрішнє з'єднання пропустило
    // б рядок з `NULL` у зв'язку, і старе значення лишилося б під іменем
    // копії.
    const [statement] = carrierBackfillStatements(await physicalOf(), [
      pending("task_comment", "task_id_assignee_id"),
    ])
    const update = (
      tree(statement!.sql) as { UpdateStmt: Record<string, unknown> }
    ).UpdateStmt
    expect(update.fromClause).toBeUndefined()
    expect(nodes(update.targetList, "SubLink")).toHaveLength(1)
  })

  it("orders a copy after the copy it reads", async () => {
    // Ім'я ТЧ коментаря менше за ім'я коментаря: порядок за іменем поставив
    // би копію копії раніше за копію, яку вона читає.
    const physical = await physicalOf({
      [COMMENT_FILE]: {
        tabularSections: [
          {
            id: uuid(6521),
            name: "attachments",
            physicalName: "a_comment_files",
            attributes: [],
          },
        ],
      },
    })
    const files = pending("a_comment_files", "task_id_assignee_id")
    const comment = pending("task_comment", "task_id_assignee_id")
    for (const input of [
      [files, comment],
      [comment, files],
    ]) {
      expect(
        carrierBackfillStatements(physical, input).map((s) => s.table.name)
      ).toEqual(["task_comment", "a_comment_files"])
    }
  })

  it("the backfill joins like the propagation trigger", async () => {
    const result = await compileRights(policyDomain())
    const model = result.model!
    const [statement] = carrierBackfillStatements(model.physical, [
      pending("task_comment", "task_id_assignee_id"),
    ])
    const update = (
      tree(statement!.sql) as {
        UpdateStmt: { targetList: unknown }
      }
    ).UpdateStmt
    const sub = nodes(update.targetList, "SubLink")[0] as {
      subselect: { SelectStmt: { whereClause: unknown } }
    }
    const propagation = bodyShape(
      unit(model, "function:public.task_simetra_carriers_out()").sql
    )
    const toComment = propagation
      .flatMap((s) => s.expressions.map((e) => e.tree))
      .map((t) => (t as { UpdateStmt?: Record<string, unknown> }).UpdateStmt)
      .find(
        (u) =>
          (u?.relation as { relname: string } | undefined)?.relname ===
          "task_comment"
      )!
    // Пари тригера — без умови «копія відрізняється» (`IS DISTINCT FROM`).
    expect(linkPairs(sub.subselect.SelectStmt.whereClause)).toEqual([
      { local: "org_id", source: "org_id" },
      { local: "task_id", source: "id" },
    ])
    expect(linkPairs(toComment.whereClause)).toEqual(
      linkPairs(sub.subselect.SelectStmt.whereClause)
    )
  })

  it("refuses a pending copy the snapshot does not know", async () => {
    const physical = await physicalOf()
    for (const input of [
      pending("task_checklist", "note"),
      pending("task_checklist", "missing"),
      pending("no_such_table", "assignee_id"),
    ]) {
      expect(() => carrierBackfillStatements(physical, [input])).toThrow(
        `internal: pending carrier public.${input.table.name}.${input.columns[0]} is not a copy in the desired snapshot`
      )
    }
  })
})
