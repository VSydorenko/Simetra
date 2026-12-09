import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { executeGrants } from "../sql/execute-grants"
import { postingNames } from "../posting-names"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import { registersK4 } from "./fixtures/registers-k4"
import { document, expectClean, metaFiles, project, uuid } from "./helpers"

const REFUSE =
  "RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'document.posted';"

/** Строки тіла функції `<таблиця>_simetra_posted` між `$simetra$`. */
function bodyOf(model: CompiledModel, table: string): string[] {
  const unit = model.sqlUnits.find(
    (u) => u.identity === `function:public.${table}_simetra_posted()`
  )
  expect(unit, table).toBeDefined()
  return unit!.sql.split("$simetra$")[1]!.trim().split("\n")
}

const unitsOf = (model: CompiledModel, table: string, cls: string) =>
  model.sqlUnits.filter(
    (u) =>
      u.generator === "posting" &&
      u.class === cls &&
      u.identity.includes(`${table}_simetra_posted`)
  )

let rights: CompiledModel
let noRights: CompiledModel
let rootDocument: CompiledModel
beforeAll(async () => {
  const r = await compileRights(policyDomain(writeRoles(), commandCoreLayer()))
  expectClean(r)
  rights = r.model!
  // Проєкт без функцій прав: `command_current` немає
  const k4 = await compile(registersK4())
  expectClean(k4, { allow: ["rights.scope-kind-unread"] })
  noRights = k4.model!
  // Документ — корінь власного виду скоупу, з ТЧ і дочірнім документом
  const section = {
    id: uuid(91001),
    name: "lines",
    physicalName: "org_lines",
    attributes: [
      {
        id: uuid(91002),
        name: "note",
        physicalName: "note",
        type: "String",
        length: 50,
      },
    ],
  }
  const root = await compile(
    metaFiles({
      "project.meta.json": project({
        database: { provider: "postgres" },
        scopeKinds: [
          {
            id: uuid(91010),
            name: "org",
            physicalName: "org_id",
            root: { object: { kind: "Document", name: "Org" } },
            setFunction: { name: "org_ids" },
            onRootDelete: "cascade",
          },
        ],
      }),
      "documents/Org/Org.meta.json": document("Org", {
        scope: "org",
        tabularSections: [section],
      }),
      "documents/Child/Child.meta.json": document("Child", {
        scope: "org",
        tabularSections: [
          {
            ...section,
            id: uuid(91003),
            physicalName: "child_lines",
            attributes: [{ ...section.attributes[0]!, id: uuid(91004) }],
          },
        ],
      }),
    })
  )
  expectClean(root, { allow: ["rights.scope-kind-unread"] })
  rootDocument = root.model!
})

describe("buildPostingUnits: state rule of a posted header", () => {
  it("judges content, the transition under a command context, and a posted delete", () => {
    expect(bodyOf(rights, "announcement")).toEqual([
      "DECLARE",
      "  v_action text;",
      "  v_object text;",
      "  v_root uuid;",
      "BEGIN",
      "  IF TG_OP = 'TRUNCATE' THEN",
      `    ${REFUSE}`,
      "  END IF;",
      "  IF TG_OP = 'DELETE' THEN",
      "    IF OLD.posted IS TRUE THEN",
      `      ${REFUSE}`,
      "    END IF;",
      "    RETURN NULL;",
      "  END IF;",
      "  SELECT c.action, c.object, c.root INTO v_action, v_object, v_root FROM simetra.command_current() AS c;",
      "  IF OLD.posted IS TRUE AND NEW.posted IS TRUE THEN",
      "    IF OLD.id IS DISTINCT FROM NEW.id OR OLD.number IS DISTINCT FROM NEW.number OR OLD.date IS DISTINCT FROM NEW.date OR OLD.posted IS DISTINCT FROM NEW.posted OR OLD.posted_at IS DISTINCT FROM NEW.posted_at OR OLD.posted_by_id IS DISTINCT FROM NEW.posted_by_id OR OLD.deletion_mark IS DISTINCT FROM NEW.deletion_mark OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN",
      `      ${REFUSE}`,
      "    END IF;",
      "  ELSIF OLD.posted IS DISTINCT FROM NEW.posted THEN",
      // Контекст — саме цього виду: той самий id під іншою міткою не пускає
      "    IF v_action IS NULL OR v_action NOT IN ('post', 'unpost') OR v_object IS DISTINCT FROM 'announcement' OR v_root IS DISTINCT FROM NEW.id THEN",
      `      ${REFUSE}`,
      "    END IF;",
      "  END IF;",
      "  RETURN NULL;",
      "END",
    ])
  })

  it("leaves mechanics, the author of the update and carrier copies out of the content", () => {
    // version, updated_at, updated_by_id (trackAuthor) і копії пише платформа
    for (const [table, platform] of [
      ["task", ["version", "updated_at", "updated_by_id"]],
      ["task_report", ["version", "updated_at"]],
    ] as const) {
      const columns = rights.physical.tables.find(
        (t) => t.name === table
      )!.columns
      const line = bodyOf(rights, table).find((l) =>
        l.includes("OLD.id IS DISTINCT")
      )!
      const copies = columns
        .filter((c) => c.origin.copyOf !== undefined)
        .map((c) => c.name)
      // Колонки є в таблиці: без них перевірка нічого б не доводила
      for (const column of platform)
        expect(
          columns.map((c) => c.name),
          `${table}.${column}`
        ).toContain(column)
      for (const column of [...platform, ...copies].filter(
        (c) => c !== "updated_by_id"
      ))
        expect(line, `${table}.${column}`).not.toContain(`OLD.${column} `)
      // `updated_by_id` пише тригер авторства лише під контекстом команди:
      // без контексту його зміна — зміст, а не механіка
      if (platform.includes("updated_by_id" as never))
        expect(line).toContain(
          "(v_action IS NULL AND OLD.updated_by_id IS DISTINCT FROM NEW.updated_by_id)"
        )
      expect(line).toContain("OLD.created_at ")
    }
    const copies = rights.physical.tables
      .find((t) => t.name === "task_report")!
      .columns.filter((c) => c.origin.copyOf !== undefined)
    expect(copies.length).toBeGreaterThan(0)
  })

  it("without rights functions any transition of posted is refused", () => {
    const body = bodyOf(noRights, "payout")
    expect(body).not.toContain("DECLARE")
    expect(body.join("\n")).not.toContain("command_current")
    expect(body.slice(-5)).toEqual([
      "  ELSIF OLD.posted IS DISTINCT FROM NEW.posted THEN",
      `    ${REFUSE}`,
      "  END IF;",
      "  RETURN NULL;",
      "END",
    ])
  })

  it("lets a posted header go only with the cascade of its scope root", () => {
    const body = bodyOf(noRights, "sale")
    expect(body).toContain(
      "    IF OLD.posted IS TRUE AND EXISTS (SELECT 1 FROM public.organization r WHERE r.id = OLD.org_id) THEN"
    )
    // Корінь скоупу з `restrict` каскаду не має: проведений не видаляється
    expect(bodyOf(rights, "task")).toContain("    IF OLD.posted IS TRUE THEN")
    // Нескоуплений документ
    expect(bodyOf(noRights, "payout")).toContain(
      "    IF OLD.posted IS TRUE THEN"
    )
  })

  it("treats a document that is the root of its own scope kind as unscoped", () => {
    expect(bodyOf(rootDocument, "org")).toContain(
      "    IF OLD.posted IS TRUE THEN"
    )
    expect(bodyOf(rootDocument, "child")).toContain(
      "    IF OLD.posted IS TRUE AND EXISTS (SELECT 1 FROM public.org r WHERE r.id = OLD.org_id) THEN"
    )
  })
})

describe("buildPostingUnits: tabular sections", () => {
  it("refuses a row change while the owner is posted, reading the header with FOR KEY SHARE", () => {
    expect(bodyOf(rights, "task_checklist")).toEqual([
      "DECLARE",
      "  v_owner uuid;",
      "  v_posted boolean;",
      "BEGIN",
      "  IF TG_OP = 'TRUNCATE' THEN",
      `    ${REFUSE}`,
      "  END IF;",
      "  FOR v_owner IN SELECT DISTINCT o FROM unnest(ARRAY[OLD.parent_id, NEW.parent_id]) AS o WHERE o IS NOT NULL LOOP",
      "    SELECT h.posted INTO v_posted FROM public.task h WHERE h.id = v_owner FOR KEY SHARE;",
      "    IF v_posted IS TRUE THEN",
      "      IF TG_OP = 'UPDATE' AND NOT (OLD.parent_id IS DISTINCT FROM NEW.parent_id OR OLD.id IS DISTINCT FROM NEW.id OR OLD.org_id IS DISTINCT FROM NEW.org_id OR OLD.line_number IS DISTINCT FROM NEW.line_number OR OLD.note IS DISTINCT FROM NEW.note) THEN",
      "        CONTINUE;",
      "      END IF;",
      `      ${REFUSE}`,
      "    END IF;",
      "  END LOOP;",
      "  RETURN NULL;",
      "END",
    ])
  })

  it("lets a row of a posted document go in the cascade of a scope root", () => {
    expect(bodyOf(rootDocument, "child_lines")).toContain(
      "      IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.org r WHERE r.id = OLD.org_id) THEN"
    )
  })

  it("the section of a root document has no root exception", () => {
    expect(bodyOf(rootDocument, "org_lines").join("\n")).not.toContain(
      "NOT EXISTS"
    )
  })
})

describe("buildPostingUnits: triggers and grants", () => {
  const triggers = (model: CompiledModel, table: string) =>
    unitsOf(model, table, "trigger").map((u) => u.sql)

  it("header: AFTER UPDATE OR DELETE and BEFORE TRUNCATE", () => {
    expect(triggers(rights, "task").sort()).toEqual([
      "CREATE TRIGGER task_simetra_posted AFTER UPDATE OR DELETE ON public.task FOR EACH ROW EXECUTE FUNCTION public.task_simetra_posted();",
      "CREATE TRIGGER task_simetra_posted_truncate BEFORE TRUNCATE ON public.task FOR EACH STATEMENT EXECUTE FUNCTION public.task_simetra_posted();",
    ])
  })

  it("section: AFTER INSERT OR UPDATE OR DELETE and BEFORE TRUNCATE", () => {
    expect(triggers(rights, "task_checklist").sort()).toEqual([
      "CREATE TRIGGER task_checklist_simetra_posted AFTER INSERT OR UPDATE OR DELETE ON public.task_checklist FOR EACH ROW EXECUTE FUNCTION public.task_checklist_simetra_posted();",
      "CREATE TRIGGER task_checklist_simetra_posted_truncate BEFORE TRUNCATE ON public.task_checklist FOR EACH STATEMENT EXECUTE FUNCTION public.task_checklist_simetra_posted();",
    ])
  })

  it("movement table with recorder columns: only BEFORE TRUNCATE, which refuses", () => {
    expect(triggers(rights, "task_hours")).toEqual([
      "CREATE TRIGGER task_hours_simetra_posted_truncate BEFORE TRUNCATE ON public.task_hours FOR EACH STATEMENT EXECUTE FUNCTION public.task_hours_simetra_posted();",
    ])
    expect(bodyOf(rights, "task_hours")).toEqual([
      "BEGIN",
      `  ${REFUSE}`,
      "  RETURN NULL;",
      "END",
    ])
  })

  it("derived totals tables get nothing", () => {
    expect(
      rights.sqlUnits.filter(
        (u) =>
          u.generator === "posting" && u.identity.includes("task_hours_totals")
      )
    ).toEqual([])
  })

  it("functions are SECURITY DEFINER with empty search_path and row_security off, executable by nobody", () => {
    const fn = unitsOf(rights, "task", "function")[0]!
    expect(fn.sql).toContain("LANGUAGE plpgsql SECURITY DEFINER")
    expect(fn.sql).toContain("SET search_path = ''")
    expect(fn.sql).toContain("SET row_security = off")
    expect(
      unitsOf(rights, "task", "grant")
        .map((u) => u.sql)
        .sort()
    ).toEqual(
      executeGrants("public.task_simetra_posted()", [], "supabase").sort()
    )
  })

  it("declares the table, the owner header and the command context as dependencies", () => {
    const requires = (table: string) =>
      unitsOf(rights, table, "function")[0]!.requires
    expect(requires("task")).toEqual([
      { type: "table", schema: "public", name: "task" },
      expect.objectContaining({
        type: "unit",
        identity: expect.stringContaining("command_current"),
      }),
    ])
    expect(requires("task_checklist")).toEqual([
      { type: "table", schema: "public", name: "task_checklist" },
      { type: "table", schema: "public", name: "task" },
    ])
    expect(unitsOf(noRights, "sale", "function")[0]!.requires).toEqual([
      { type: "table", schema: "public", name: "sale" },
      { type: "table", schema: "public", name: "organization" },
    ])
  })
})

describe("postingNames", () => {
  it("keeps the whole label within 63 bytes", () => {
    const names = postingNames({ schema: "public", name: "a".repeat(60) })
    expect(names.row).toMatch(/_simetra_posted$/)
    expect(names.truncate).toMatch(/_simetra_posted_truncate$/)
    for (const name of [names.row, names.truncate, names.fn.name])
      expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(63)
  })

  it("a long header and its section keep distinct functions", () => {
    const long = "e".repeat(60)
    expect(postingNames({ schema: "public", name: long }).fn).not.toEqual(
      postingNames({ schema: "public", name: `${long}_a` }).fn
    )
  })
})
