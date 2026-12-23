import { beforeAll, describe, expect, it } from "vitest"
import type { CompileResult, CompiledModel } from "simetra/compiler"
import { objectTable, type Dml } from "simetra/model"
import { rightsCheck } from "../catalog-command/rights-check"
import { HIERARCHY_LOCK_SPACE } from "../hierarchy-units"
import { executeGrants } from "../sql/execute-grants"
import { hasEmptySearchPath, pinnedSettingProblem } from "../sql/closed-forms"
import {
  ORG_KIND_ID,
  REGION_FILE,
  adminRoles,
  commandCoreLayer,
  compileRights,
  compiledPolicyDomain,
  policyDomain,
  scopeRootCarrier,
  ticketParentHandler,
  writeRoles,
} from "./fixtures/rights"
import { markPropagationLayer } from "./fixtures/mark-propagation"
import { snakeCaseTwin } from "./fixtures/snake-case"
import {
  bodyShape,
  loadShapeParsers,
  lockStrengths,
  nodes,
  tree,
} from "./fixtures/sql-shape"

let domain: CompiledModel
beforeAll(async () => {
  await loadShapeParsers()
  domain = await compiled(
    compileRights(
      policyDomain(
        writeRoles(),
        adminRoles(),
        commandCoreLayer(),
        scopeRootCarrier()
      )
    )
  )
})

async function compiled(
  result: CompileResult | Promise<CompileResult>
): Promise<CompiledModel> {
  const { model, diagnostics } = await result
  expect(diagnostics).toEqual([])
  return model!
}

const MARK = "(uuid,int8,bool)"
const DELETE = "(uuid,int8)"
const unitOf = (model: CompiledModel, identity: string) =>
  model.sqlUnits.find((u) => u.identity === `function:public.${identity}`)
const sqlOf = (model: CompiledModel, identity: string) => {
  const unit = unitOf(model, identity)
  expect(unit, identity).toBeDefined()
  return unit!.sql
}
const markSql = (model: CompiledModel, table: string) =>
  sqlOf(model, `${table}_mark_deletion${MARK}`)
const deleteSql = (model: CompiledModel, table: string) =>
  sqlOf(model, `${table}_delete${DELETE}`)

type Shape = ReturnType<typeof bodyShape>
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const at = (shape: Shape, type: string, sql: string, from = 0) =>
  shape.findIndex(
    (s, i) =>
      i >= from && s.type === type && same(s.expressions[0]?.tree, tree(sql))
  )
const ifAt = (shape: Shape, condition: string, from = 0) =>
  at(shape, "if", `SELECT ${condition}`, from)
const mainOf = (model: CompiledModel, table: string) =>
  objectTable(model.physical.tables.find((t) => t.name === table)!)
const rightsOf = (model: CompiledModel, table: string) =>
  model.contracts.rights.find(
    (r) => r.objectId === mainOf(model, table).origin.objectId
  )!
const context = (action: string, label: string) =>
  `(SELECT simetra.command_action()) IS DISTINCT FROM '${action}' OR (SELECT simetra.command_root('${label}')) IS DISTINCT FROM p_id`
const rightsIf = (
  model: CompiledModel,
  table: string,
  action: string,
  row: "v_old" | "v_new",
  dml: Dml
) =>
  `(${rightsCheck(rightsOf(model, table), action, mainOf(model, table), row, dml)}) IS NOT TRUE`
/**
 * Замок рядка «до» (спека П4 §6.6): позначка — `NO KEY UPDATE` (сумісний з
 * `KEY SHARE` RI-перевірок), видалення — `UPDATE` (`DELETE` з ним конфліктує).
 */
const lockedRow = (table: string, strength: "NO KEY UPDATE" | "UPDATE") =>
  `SELECT * FROM public.${table} r WHERE r.id = p_id FOR ${strength}`
const lock = (relation: string) =>
  `SELECT pg_advisory_xact_lock(${HIERARCHY_LOCK_SPACE}, '${relation}'::regclass::oid::int)`
/** `DETAIL` відмови оператора `raise` — рядкові константи його опцій. */
const raiseDetail = (s: Shape[number]) =>
  s.expressions.flatMap((e) =>
    nodes(e.tree, "sval").map((v) => (v as { sval: string }).sval)
  )
/** Порядок: усі знайдені, строго зростають. */
function expectOrder(order: number[]) {
  expect(
    order.every((i) => i >= 0),
    JSON.stringify(order)
  ).toBe(true)
  expect([...order].sort((a, b) => a - b)).toEqual(order)
  expect(new Set(order).size).toBe(order.length)
}

describe("<t>_mark_deletion", () => {
  /** Індекси кроків позначки за деревами операторів. */
  function markSteps(model: CompiledModel, table: string, action: string) {
    const shape = bodyShape(markSql(model, table))
    const update = at(
      shape,
      "execsql",
      `UPDATE public.${table} SET deletion_mark = p_mark WHERE id = p_id RETURNING *`
    )
    return {
      shape,
      mark: ifAt(shape, "p_mark IS NULL"),
      version0: ifAt(shape, "p_expected_version IS NULL"),
      ctx: ifAt(shape, context(action, table)),
      locked: at(shape, "execsql", lockedRow(table, "NO KEY UPDATE")),
      version: ifAt(shape, "v_old.version IS DISTINCT FROM p_expected_version"),
      // Довідник, що буває ціллю поширення: версію звіряють, лише коли її дано.
      optional: ifAt(
        shape,
        "p_expected_version IS NOT NULL AND v_old.version IS DISTINCT FROM p_expected_version"
      ),
      before: ifAt(shape, rightsIf(model, table, action, "v_old", "update")),
      assign: shape.findIndex(
        (s) =>
          s.type === "assign" &&
          s.target?.variable.startsWith("v_new") === true &&
          same(s.expressions[0]?.tree, tree("SELECT p_mark"))
      ),
      after: ifAt(shape, rightsIf(model, table, action, "v_new", "update")),
      predefined: ifAt(shape, "v_old.predefined_name IS NOT NULL"),
      update,
    }
  }

  // `region` ціллю поширення не буває, тож версія в нього обов'язкова; `ticket`
  // ієрархічний: версію звіряють, лише коли її дано.
  it.each([
    ["region", false],
    ["ticket", true],
  ])(
    "порядок %s: NULL-входи → контекст → замок → версія → право «до» → позначка → право «після» → предвизначений → UPDATE → GET DIAGNOSTICS → рядок",
    (table, target) => {
      const s = markSteps(domain, table, "markDeletion")
      expect([s.version, s.optional].map((i) => i >= 0)).toEqual(
        target ? [false, true] : [true, false]
      )
      // У цілі `NULL` лише вибирає форму відповіді, а не відмовляє.
      if (target) expect(s.version0).toBeGreaterThan(s.update)
      expectOrder([
        s.mark,
        ...(target ? [] : [s.version0]),
        s.ctx,
        s.locked,
        target ? s.optional : s.version,
        s.before,
        s.assign,
        s.after,
        s.predefined,
        s.update,
      ])
      expect(s.shape[s.locked]!.target).toEqual({ variable: "v_old" })
      expect(lockStrengths(s.shape[s.locked]!.expressions[0]!.tree)).toEqual([
        "LCS_FORNOKEYUPDATE",
      ])
      expect(s.shape[s.update + 1]).toMatchObject({
        type: "getdiag",
        target: { variable: "v_count" },
      })
      expect(ifAt(s.shape, "v_count = 0", s.update + 2)).toBe(s.update + 2)
      // Рядок дає сам `UPDATE` (спека П4 §6.6): повторного читання після нього немає.
      expect(s.shape[s.update]!.target).toEqual({ variable: "v_row" })
      expect(
        s.shape.filter((x) => x.target?.variable === "v_row")
      ).toHaveLength(1)
      // Автор зміни — поточний користувач, як у `save`; `region` автора не веде.
      expect(
        s.shape.some(
          (x) =>
            x.type === "assign" &&
            same(
              x.expressions[0]?.tree,
              tree("SELECT (SELECT simetra.current_user_id())")
            )
        )
      ).toBe(target)
      // Відмови входу називають параметр.
      expect(raiseDetail(s.shape[s.mark + 1]!)).toContain("p_mark")
      if (!target)
        expect(raiseDetail(s.shape[s.version0 + 1]!)).toContain(
          "p_expected_version"
        )
      // Обгортку з версією «до» дістає лише виклик без версії.
      const returns = s.shape.flatMap((x, i) =>
        x.type === "return" ? [i] : []
      )
      expect(returns.map((i) => s.shape[i]!.expressions[0]?.tree)).toEqual(
        [
          ...(target
            ? [
                "SELECT jsonb_build_object('row', v_result, 'previousVersion', v_old.version::text)::text",
              ]
            : []),
          "SELECT v_result::text",
        ].map((sql) => tree(sql))
      )
      if (target)
        expect(
          ifAt(s.shape, "p_expected_version IS NULL", returns[0]! - 1)
        ).toBe(returns[0]! - 1)
    }
  )

  // Відмова проведеного (`docs/architecture/posting.md` «Ядро документа»,
  // «Інваріант реєстратора»): гілка — за переходом дії `post`, а не за видом;
  // довідник такої дії не має, тож його ядро без неї.
  it("проведений: відмова posted після права «до» й до будь-якого DML; довідник її не має", () => {
    const s = markSteps(domain, "task", "markDeletion")
    const refused = ifAt(s.shape, "v_old.posted IS NOT DISTINCT FROM true")
    expect(refused).toBeGreaterThan(s.before)
    expect(refused).toBeLessThan(s.assign)
    expect(refused).toBeLessThan(s.update)
    expect(s.version).toBeLessThan(refused)
    expect(raiseDetail(s.shape[refused + 1]!)).toEqual(
      expect.arrayContaining(["P0001", "document.posted"])
    )
    expect(markSql(domain, "ticket")).not.toContain("posted")
    expect(markSql(domain, "region")).not.toContain("posted")
  })

  // Інакше відмова без права розкривала б, що рядок предвизначений (Рт4).
  it("предвизначений — після обох перевірок права, відмова 'predefined'", () => {
    const s = markSteps(domain, "ticket", "markDeletion")
    expect(s.predefined).toBeGreaterThan(s.after)
    expect(s.after).toBeGreaterThan(s.before)
    expect(raiseDetail(s.shape[s.predefined + 1]!)).toEqual(
      expect.arrayContaining(["command.invalid", "predefined"])
    )
  })

  it("RETURNING лише в UPDATE; посилань на рядок не шукає (Рт12)", () => {
    const shape = bodyShape(markSql(domain, "ticket"))
    expect(
      nodes(
        shape.map((s) => s.expressions.map((e) => e.tree)),
        "returningList"
      )
    ).toHaveLength(1)
    // Відношення тіла — лише сама таблиця (плюс джерела копій, яких
    // у `ticket` через автора немає).
    const relations = new Set(
      nodes(
        shape.map((s) => s.expressions.map((e) => e.tree)),
        "RangeVar"
      ).map((r) => (r as { relname: string }).relname)
    )
    expect([...relations]).toEqual(["ticket"])
  })

  // `docs/architecture/write-core.md` «Порядок замків»: замки всіх ієрархій замикання — завжди, за
  // схемою й іменем, а не в порядку власників, і до замка рядка.
  describe("advisory-замки замикання", () => {
    /** Відношення замків у порядку операторів; усі — між контекстом і рядком. */
    function hierarchyLocks(model: CompiledModel, table: string) {
      const shape = bodyShape(sqlOf(model, `${table}_mark_deletion${MARK}`))
      const row = shape.findIndex((s) => s.target?.variable === "v_old")
      expect(row).toBeGreaterThan(0)
      return shape.flatMap((s, i) => {
        if (s.type !== "perform") return []
        // Ім'я відношення — один із рядкових вузлів виклику; решта (ім'я
        // функції) того самого дерева не дасть.
        const relation = nodes(s.expressions, "sval")
          .map((v) => (v as { sval: string }).sval)
          .find((name) => same(s.expressions[0]!.tree, tree(lock(name))))
        if (relation === undefined) return []
        expect(i).toBeLessThan(row)
        expect(i).toBeGreaterThan(ifAt(shape, context("markDeletion", table)))
        return [relation]
      })
    }

    it("беруться за іменем таблиці, а не за порядком власників", async () => {
      const model = await compiled(
        compileRights(policyDomain(markPropagationLayer()))
      )
      expect(
        ["party", "vendor", "deal", "aline", "area", "plot", "region"].map(
          (table) => [table, hierarchyLocks(model, table)]
        )
      ).toEqual([
        ["party", ["public.deal", "public.party"]],
        ["vendor", ["public.deal"]],
        ["deal", ["public.deal"]],
        ["aline", []],
        ["area", ["public.area"]],
        ["plot", []],
        ["region", []],
      ])
    })

    it("схема — раніше за ім'я", async () => {
      const model = await compiled(
        compileRights(
          policyDomain(markPropagationLayer(), {
            "catalogs/Deal/Deal.meta.json": { schema: "sales" },
          })
        )
      )
      expect(hierarchyLocks(model, "party")).toEqual([
        "public.party",
        "sales.deal",
      ])
    })

    // Обробник, що присвоює батька, замка не додає й не переставляє.
    it("обробник beforeWrite присвоює parent_id — той самий один замок", async () => {
      const handler = ticketParentHandler("NEW.parent_id := NULL;")
      const model = await compiled(
        compiledPolicyDomain(handler.sql, [commandCoreLayer(), handler.layer])
      )
      expect(hierarchyLocks(model, "ticket")).toEqual(["public.ticket"])
    })
  })
})

describe("<t>_delete", () => {
  it("порядок: контекст → замок → версія → право «до» → DELETE → GET DIAGNOSTICS → сигнал «до» → ключ, версія й скоуп", () => {
    const table = "org_role_assignments"
    const shape = bodyShape(deleteSql(domain, table))
    const remove = at(
      shape,
      "execsql",
      `DELETE FROM public.${table} WHERE id = p_id`
    )
    const order = [
      // Без версії — `command.invalid`, а не конфлікт, як у позначці.
      ifAt(shape, "p_expected_version IS NULL"),
      ifAt(shape, context("administerRights", table)),
      at(shape, "execsql", lockedRow(table, "UPDATE")),
      ifAt(shape, "v_old.version IS DISTINCT FROM p_expected_version"),
      ifAt(
        shape,
        rightsIf(domain, table, "administerRights", "v_old", "delete")
      ),
      remove,
    ]
    expectOrder(order)
    // Видалення лишає `FOR UPDATE` (спека П4 §6.6): `DELETE` конфліктує з
    // `KEY SHARE` за природою, на відміну від зміни.
    expect(lockStrengths(shape[order[2]!]!.expressions[0]!.tree)).toEqual([
      "LCS_FORUPDATE",
    ])
    expect(shape[remove + 1]).toMatchObject({
      type: "getdiag",
      target: { variable: "v_count" },
    })
    expect(ifAt(shape, "v_count = 0", remove + 2)).toBe(remove + 2)
    // Сигнал — версія й скоуп стану «до» (`docs/architecture/realtime.md`
    // «Ядро команди»): рядка вже немає.
    expect(shape[remove + 4]!.type).toBe("perform")
    expect(shape[remove + 4]!.expressions[0]!.tree).toEqual(
      tree(
        `SELECT simetra.signal('${mainOf(domain, table).origin.objectId}'::uuid, '${ORG_KIND_ID}'::uuid, v_old.org_id, jsonb_build_object('id', v_old.id), v_old.version, 'delete')`
      )
    )
    expect(shape[remove + 5]!.type).toBe("return")
    expect(shape[remove + 5]!.expressions[0]!.tree).toEqual(
      tree(
        "SELECT jsonb_build_object('id', p_id, 'version', v_old.version::text, 'org_id', v_old.org_id)::text"
      )
    )
    expect(shape).toHaveLength(remove + 6)
  })

  it("гранти: EXECUTE лише command", () => {
    const owner = mainOf(domain, "org_role_assignments").origin.objectId
    expect(
      domain.sqlUnits
        .filter(
          (u) =>
            u.class === "grant" &&
            u.generator === "catalogCommand" &&
            u.ownerObjectId === owner &&
            u.identity.includes("_delete(")
        )
        .map((u) => JSON.stringify(u.tree))
        .sort()
    ).toEqual(
      executeGrants("public.org_role_assignments_delete(uuid, bigint)", [
        "command",
      ])
        .map((sql) => JSON.stringify(tree(sql)))
        .sort()
    )
  })
})

describe("функції за роллю довідника", () => {
  it.each([
    ["звичайний довідник", "ticket", true, false],
    ["«Ролі»", "org_roles", true, false],
    ["«Призначення»", "org_role_assignments", true, true],
    ["«Користувачі»", "users", false, false],
    ["корінь скоупу", "organization", true, false],
  ])("%s: mark_deletion %s, delete %s", (_, table, mark, remove) => {
    expect(unitOf(domain, `${table}_save(jsonb,int8,jsonb)`)).toBeDefined()
    expect(unitOf(domain, `${table}_mark_deletion${MARK}`) !== undefined).toBe(
      mark
    )
    expect(unitOf(domain, `${table}_delete${DELETE}`) !== undefined).toBe(
      remove
    )
  })

  it("«Користувачі»: save лише зі зміною — створення відмовляє 'create'", () => {
    const shape = bodyShape(sqlOf(domain, "users_save(jsonb,int8,jsonb)"))
    const branches = shape
      .map((s, i) => ({ s, i }))
      .filter(
        ({ s }) =>
          s.type === "if" &&
          same(
            s.expressions[0]?.tree,
            tree("SELECT p_expected_version IS NULL")
          )
      )
    // Перша — відмова `create` до перевірки ключів: інакше порожній перелік
    // ключів створення назвав би причиною перший ключ (`id`), а не `create`.
    const create = branches[0]!.i
    expect(
      shape.findIndex(
        (s) =>
          s.type === "execsql" &&
          s.expressions.some((e) =>
            JSON.stringify(e.tree).includes("jsonb_object_keys")
          )
      )
    ).toBeGreaterThan(create)
    expect(shape[create + 1]!.type).toBe("raise")
    expect(raiseDetail(shape[create + 1]!)).toEqual(
      expect.arrayContaining(["command.invalid", "create"])
    )
    // `INSERT` шапки немає (ТЧ «Користувачів» вставляються й на зміні).
    expect(
      (
        nodes(
          shape.map((s) => s.expressions.map((e) => e.tree)),
          "InsertStmt"
        ) as { relation: { relname: string } }[]
      ).map((i) => i.relation.relname)
    ).not.toContain("users")
  })

  it.each([
    ["«Ролі»", "org_roles", "mark"],
    ["«Призначення»", "org_role_assignments", "mark"],
    ["«Призначення»", "org_role_assignments", "delete"],
  ] as const)(
    "%s (%s, %s): дія контексту — літерал 'administerRights'",
    (_, table, fn) => {
      const shape = bodyShape(
        fn === "mark" ? markSql(domain, table) : deleteSql(domain, table)
      )
      expect(ifAt(shape, context("administerRights", table))).toBeGreaterThan(
        -1
      )
      expect(
        ifAt(
          shape,
          rightsIf(
            domain,
            table,
            "administerRights",
            "v_old",
            fn === "mark" ? "update" : "delete"
          )
        )
      ).toBeGreaterThan(-1)
    }
  )

  it.each([
    ["ticket", "mark"],
    ["org_role_assignments", "mark"],
    ["org_role_assignments", "delete"],
  ] as const)("%s %s: кожна перевірка — NULL-безпечна", (table, fn) => {
    const shape = bodyShape(
      fn === "mark" ? markSql(domain, table) : deleteSql(domain, table)
    )
    const conditions = shape
      .filter((s) => s.type === "if")
      .map((s) => s.expressions[0]!.tree)
    const contexts = conditions.filter((c) =>
      nodes(c, "funcname").some((f) =>
        JSON.stringify(f).includes("command_action")
      )
    )
    expect(contexts).toHaveLength(1)
    expect(
      nodes(contexts[0], "A_Expr").map((e) => (e as { kind: string }).kind)
    ).toEqual(["AEXPR_DISTINCT", "AEXPR_DISTINCT"])
    const rights = conditions.filter((c) =>
      nodes(c, "funcname").some((f) => JSON.stringify(f).includes("rights_"))
    )
    expect(rights).toHaveLength(fn === "mark" ? 2 : 1)
    for (const c of rights) {
      expect(
        (nodes(c, "targetList") as { ResTarget: { val: unknown } }[][])[0]![0]!
          .ResTarget.val
      ).toMatchObject({ BooleanTest: { booltesttype: "IS_NOT_TRUE" } })
    }
  })

  it.each([
    ["ticket", "mark"],
    ["org_role_assignments", "delete"],
  ] as const)(
    "%s %s: SECURITY INVOKER, search_path = '', без EXECUTE у тілі",
    (table, fn) => {
      const unit = unitOf(
        domain,
        fn === "mark"
          ? `${table}_mark_deletion${MARK}`
          : `${table}_delete${DELETE}`
      )!
      const create = (
        unit.tree as {
          CreateFunctionStmt: {
            options: { DefElem: { defname: string; arg?: unknown } }[]
          }
        }
      ).CreateFunctionStmt
      expect(
        create.options.find((o) => o.DefElem.defname === "security")?.DefElem
          .arg
      ).toEqual({ Boolean: { boolval: false } })
      expect(hasEmptySearchPath(unit.tree as never)).toBe(true)
      // Кожне налаштування `PINNED_SESSION_SETTINGS` — в опціях оболонки (спека П4 §6.6).
      expect(pinnedSettingProblem(unit, [])).toBeUndefined()
      expect(
        bodyShape(unit.sql).filter((s) => s.type === "dynexecute")
      ).toEqual([])
    }
  )
})

// Колонку позначки ядро бере за `origin` (спека П4 §6.6): у snake_case-проєкті
// літерал логічного імені її б не знайшов.
describe("обидва стилі: колонка позначки за origin", () => {
  const files = () => policyDomain(writeRoles(), commandCoreLayer())
  it.each([
    ["camelCase", () => files()],
    ["snake_case", () => snakeCaseTwin(files())],
  ] as const)("%s", async (attributeCase, f) => {
    const model = await compiled(compileRights(f()))
    expect(model.project.naming.attributeCase).toBe(attributeCase)
    const shape = bodyShape(markSql(model, "ticket"))
    expect(
      at(
        shape,
        "execsql",
        "UPDATE public.ticket SET deletion_mark = p_mark WHERE id = p_id RETURNING *"
      )
    ).toBeGreaterThan(0)
    expect(
      shape.find(
        (s) =>
          s.type === "assign" &&
          same(s.expressions[0]?.tree, tree("SELECT p_mark"))
      )
    ).toBeDefined()
  })
})

// Позначка умовного об'єкта знімає публікацію (Р-D1-10): той самий факт
// контракту, що й у тригера ефектів, тож стан «після» для права й рядок
// `UPDATE` однакові.
describe("умовний publicRead: позначка знімає публікацію в обидва боки", () => {
  const conditionalRegion = {
    [REGION_FILE]: { publicRead: { role: "anon", published: true } },
  }
  let conditional: CompiledModel
  beforeAll(async () => {
    conditional = await compiled(
      compileRights(
        policyDomain(writeRoles(), commandCoreLayer(), conditionalRegion)
      )
    )
  })
  const assignOf = (shape: Shape, column: string, value: string) =>
    shape.findIndex(
      (s) =>
        s.type === "assign" &&
        same(s.target, { variable: `v_new.${column}` }) &&
        same(s.expressions[0]?.tree, tree(`SELECT ${value}`))
    )

  it("v_new і UPDATE ставлять published = false незалежно від p_mark", () => {
    const shape = bodyShape(markSql(conditional, "region"))
    const mark = assignOf(shape, "deletion_mark", "p_mark")
    const published = assignOf(shape, "published", "false")
    const after = ifAt(
      shape,
      rightsIf(conditional, "region", "markDeletion", "v_new", "update")
    )
    const update = at(
      shape,
      "execsql",
      "UPDATE public.region SET deletion_mark = p_mark, published = false WHERE id = p_id RETURNING *"
    )
    // Право «після» судить стан без публікації — той, що запише `UPDATE`.
    expectOrder([mark, published, after, update])
  })

  it("без умови тіло позначки не торкається published", () => {
    for (const table of ["ticket", "region"]) {
      const sql = markSql(domain, table)
      expect(sql, table).not.toContain("published")
    }
  })
  // Р-D1-11: `<t>_publish`/`<t>_unpublish` — перехід `published` на скелеті
  // позначки; `publish` позначеного рядка — `marked` до запису.
  describe("<t>_publish і <t>_unpublish", () => {
    const sql = (fn: string) => sqlOf(conditional, `region_${fn}${DELETE}`)

    it("є лише в умовного об'єкта", () => {
      for (const fn of ["publish", "unpublish"]) {
        expect(unitOf(conditional, `region_${fn}${DELETE}`)).toBeDefined()
        for (const table of ["ticket", "region"]) {
          expect(
            unitOf(domain, `${table}_${fn}${DELETE}`),
            table
          ).toBeUndefined()
        }
      }
    })

    it("publish: контекст → замок → версія → право «до» → marked → published = true → право «після» → UPDATE", () => {
      const shape = bodyShape(sql("publish"))
      const update = at(
        shape,
        "execsql",
        "UPDATE public.region SET published = true WHERE id = p_id RETURNING *"
      )
      const marked = ifAt(shape, "v_old.deletion_mark IS DISTINCT FROM false")
      const order = [
        ifAt(shape, "p_expected_version IS NULL"),
        ifAt(shape, context("publish", "region")),
        at(shape, "execsql", lockedRow("region", "NO KEY UPDATE")),
        ifAt(shape, "v_old.version IS DISTINCT FROM p_expected_version"),
        ifAt(
          shape,
          rightsIf(conditional, "region", "publish", "v_old", "update")
        ),
        marked,
        shape.findIndex(
          (s) =>
            s.type === "assign" &&
            same(s.target, { variable: "v_new.published" }) &&
            same(s.expressions[0]?.tree, tree("SELECT true"))
        ),
        ifAt(
          shape,
          rightsIf(conditional, "region", "publish", "v_new", "update")
        ),
        update,
      ]
      expectOrder(order)
      // Відмова — `command.invalid` з причиною `marked`, до будь-якого запису.
      expect(raiseDetail(shape[marked + 1]!)).toEqual(
        expect.arrayContaining(["command.invalid", "marked"])
      )
      expect(marked).toBeLessThan(update)
    })

    it("unpublish: published = false, без перевірки позначки", () => {
      const shape = bodyShape(sql("unpublish"))
      expect(
        at(
          shape,
          "execsql",
          "UPDATE public.region SET published = false WHERE id = p_id RETURNING *"
        )
      ).toBeGreaterThan(0)
      expect(ifAt(shape, "v_old.deletion_mark IS DISTINCT FROM false")).toBe(-1)
      expect(ifAt(shape, context("unpublish", "region"))).toBeGreaterThan(-1)
    })
  })
})
