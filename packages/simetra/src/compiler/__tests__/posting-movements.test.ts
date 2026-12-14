import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { COMMAND_CORE_ERRORS, objectTable } from "simetra/model"
import { rightsCheck } from "../catalog-command/rights-check"
import { buildMovementFunctionUnits } from "../posting-units"
import { isMovementQuery } from "../sql/units"
import { loadSqlParser } from "../sql/parse"
import { loadPlpgsqlParser } from "../sql/plpgsql"
import { registerSlot } from "../totals-units"
import { executeGrants } from "../sql/execute-grants"
import { hasEmptySearchPath } from "../sql/closed-forms"
import {
  ORG_KIND_ID,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import {
  CREW_KIND_ID,
  CREW_STOCK_ID,
  crewStockLayer,
  postingK3Layer,
} from "./fixtures/posting-k3"
import { uuid } from "./helpers"
import {
  bodyShape,
  loadShapeParsers,
  lockStrengths,
  nodes,
  tree,
} from "./fixtures/sql-shape"

// Привілейовані функції рухів документа (`docs/architecture/posting.md`
// «Привілейований шлях»): `<doc>_post_movements` і `<doc>_unpost_movements`.
// Форму тіла перевіряє дерево операторів, а не рядок; поведінку на базі
// доводить DB-набір.

let model: CompiledModel
beforeAll(async () => {
  await loadShapeParsers()
  const { model: compiled, diagnostics } = await compileRights(
    policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer())
  )
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
  model = compiled!
})

const E = COMMAND_CORE_ERRORS
const identity = (name: string, table = "task_report") =>
  `function:public.${table}_${name}(uuid)`
const unitOf = (name: string, table = "task_report") => {
  const unit = model.sqlUnits.find((u) => u.identity === identity(name, table))
  expect(unit, `${table}_${name}`).toBeDefined()
  return unit!
}
const shapeOf = (name: string) => bodyShape(unitOf(name).sql)

type Shape = ReturnType<typeof bodyShape>
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const at = (shape: Shape, type: string, sql: string, from = 0) =>
  shape.findIndex(
    (s, i) =>
      i >= from && s.type === type && same(s.expressions[0]?.tree, tree(sql))
  )
const ifAt = (shape: Shape, condition: string) =>
  at(shape, "if", `SELECT ${condition}`)
const raiseValues = (s: Shape[number]) =>
  s.expressions.flatMap((e) =>
    nodes(e.tree, "sval").map((v) => (v as { sval: string }).sval)
  )
/** Оператори вигляду `<вид>` з деревом, яке містить вузол `key`. */
const withNode = (shape: Shape, key: string) =>
  shape
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.expressions.some((e) => nodes(e.tree, key).length > 0))
    .map(({ i }) => i)
const expectOrder = (order: number[]) => {
  expect(
    order.every((i) => i >= 0),
    JSON.stringify(order)
  ).toBe(true)
  expect([...order].sort((a, b) => a - b)).toEqual(order)
  expect(new Set(order).size).toBe(order.length)
}

const rightsOf = (table: string) =>
  model.contracts.rights.find(
    (r) =>
      r.objectId ===
      objectTable(model.physical.tables.find((t) => t.name === table)!).origin
        .objectId
  )!
const mainOf = (table: string) =>
  objectTable(model.physical.tables.find((t) => t.name === table)!)
const rightsIf = (action: string) =>
  `(${rightsCheck(rightsOf("task_report"), action, mainOf("task_report"), "v_old", "update")}) IS NOT TRUE`
const context = (action: string) =>
  `(SELECT simetra.command_action()) IS DISTINCT FROM '${action}' OR (SELECT simetra.command_root('task_report')) IS DISTINCT FROM p_id`

// Регістри документа — за іменем таблиці рухів.
const REGISTERS = ["report_note", "task_hours", "task_turnover"]
const del = (table: string) =>
  `DELETE FROM public.${table} WHERE recorder_type = 'task_report' AND recorder_id = p_id`

describe("функції рухів: форма одиниць", () => {
  it.each(["post_movements", "unpost_movements"])(
    "<doc>_%s: SECURITY DEFINER, закриті налаштування, EXECUTE лише для ролі команд",
    (name) => {
      const unit = unitOf(name)
      expect(unit.generator).toBe("posting")
      expect(unit.sql).toContain("SECURITY DEFINER")
      expect(unit.sql).toContain("SET row_security = off")
      expect(unit.sql).toContain("RETURNS void")
      expect(hasEmptySearchPath(unit.tree as never)).toBe(true)
      expect(
        bodyShape(unit.sql).filter((s) => s.type === "dynexecute")
      ).toEqual([])
      const grants = model.sqlUnits
        .filter((u) => u.class === "grant")
        .map((u) => u.sql.trim())
      for (const grant of executeGrants(
        `public.task_report_${name}(uuid)`,
        ["command"],
        model.project.database.provider
      )) {
        expect(grants).toContain(grant.trim())
      }
    }
  )

  it("є рівно в документів, які проводять рухи, а не в довідника", () => {
    for (const name of ["post_movements", "unpost_movements"]) {
      expect(
        model.sqlUnits.some((u) => u.identity === identity(name, "ticket"))
      ).toBe(false)
      expect(model.sqlUnits.some((u) => u.identity === identity(name))).toBe(
        true
      )
    }
  })

  it("ядра кличуть їх, а їхні одиниці — ребра requires ядер і обгорток", () => {
    const requires = (name: string) =>
      model.sqlUnits
        .find(
          (u) => u.identity === `function:public.task_report_${name}(uuid,int8)`
        )!
        .requires?.map((r) => (r.type === "unit" ? r.identity : r.name)) ?? []
    expect(requires("post")).toContain(identity("post_movements"))
    expect(requires("unpost")).toContain(identity("unpost_movements"))
    const wrappers = REGISTERS.map(
      (t) => `function:public.task_report_${t}_movements(uuid)`
    )
    const needs = (unitOf("post_movements").requires ?? []).flatMap((r) =>
      r.type === "unit" ? [r.identity] : []
    )
    for (const wrapper of wrappers) expect(needs).toContain(wrapper)
    expect(needs).toEqual(
      expect.arrayContaining([
        "function:simetra.command_action()",
        "function:simetra.command_root(text)",
      ])
    )
  })
})

describe("<doc>_post_movements", () => {
  const shape = () => shapeOf("post_movements")

  it("порядок: контекст → замок FOR UPDATE → стан → право → запит → слот → DELETE → INSERT", () => {
    const s = shape()
    const locked = at(
      s,
      "execsql",
      "SELECT * FROM public.task_report r WHERE r.id = p_id FOR UPDATE"
    )
    const slots = withNode(s, "InsertStmt").filter(
      (i) => s[i]!.target?.variable === "v_slot"
    )
    const deletes = REGISTERS.map((t) => at(s, "execsql", del(t)))
    const inserts = s
      .map((x, i) => ({ x, i }))
      .filter(
        ({ x }) =>
          x.type === "execsql" &&
          x.target === undefined &&
          nodes(x.expressions[0]!.tree, "InsertStmt").length > 0
      )
      .map(({ i }) => i)
    const queries = s.flatMap((x, i) => (x.type === "fors" ? [i] : []))
    expect(queries).toHaveLength(3)
    expect(slots).toHaveLength(3)
    expect(inserts).toHaveLength(3)
    expectOrder([
      ifAt(s, context("post")),
      locked,
      ifAt(s, "v_old.posted IS DISTINCT FROM false"),
      ifAt(s, rightsIf("post")),
      ...[queries[0]!, queries[2]!],
      ...[slots[0]!, slots[2]!],
      ...deletes,
      ...inserts,
    ])
    expect(lockStrengths(s[locked]!.expressions[0]!.tree)).toEqual([
      "LCS_FORUPDATE",
    ])
  })

  it("відмови: нема шапки — no-right, проведений — document.posted, без права — no-right", () => {
    const s = shape()
    expect(raiseValues(s[ifAt(s, context("post")) + 1]!)).toEqual(
      expect.arrayContaining([E.context.errcode, E.context.message])
    )
    expect(raiseValues(s[ifAt(s, "NOT FOUND") + 1]!)).toContain(
      E.forbidden.noRight
    )
    expect(
      raiseValues(s[ifAt(s, "v_old.posted IS DISTINCT FROM false") + 1]!)
    ).toEqual(expect.arrayContaining([E.posted.errcode, E.posted.message]))
    expect(raiseValues(s[ifAt(s, rightsIf("post")) + 1]!)).toContain(
      E.forbidden.noRight
    )
  })

  it("DELETE: реєстратор — лише цей документ і p_id, регістри за іменем таблиці", () => {
    const s = shape()
    const deletes = withNode(s, "DeleteStmt")
    expect(deletes.map((i) => s[i]!.expressions[0]!.tree)).toEqual(
      REGISTERS.map((t) => tree(del(t)))
    )
  })

  it("запит рухів — один виклик обгортки на регістр; слот і вставка читають масив", () => {
    const sql = unitOf("post_movements").sql
    for (const t of REGISTERS) {
      const wrapper = `task_report_${t}_movements(`
      expect(sql.split(wrapper)).toHaveLength(2)
    }
    for (const t of ["task_hours", "task_turnover", "report_note"]) {
      expect(sql).toContain(`FROM unnest(v_m${REGISTERS.indexOf(t) + 1})`)
    }
    const s = shape()
    // Рядки запиту нумеруються за порядком запиту (WITH ORDINALITY + ORDER BY).
    for (const i of s.flatMap((x, n) => (x.type === "fors" ? [n] : []))) {
      const text = JSON.stringify(s[i]!.expressions[0]!.tree)
      expect(text).toContain('"ordinality":true')
      expect(text).toContain("sortClause")
    }
  })

  it("колонки оболонки: реєстратор і носій скоупу — з шапки й p_id, не з рядка запиту; рядок збирається за іменем", () => {
    const sql = unitOf("post_movements").sql
    const lines = sql.split("\n")
    const at = lines.findIndex(
      (l) => l.trim().startsWith("FOR v_q IN") && l.includes("q.period")
    )
    const loop = lines[at]!
    expect(loop).toContain(
      "SELECT v_old.org_id AS org_id, q.period AS period, 'task_report' AS recorder_type, p_id AS recorder_id,"
    )
    expect(loop).not.toContain("q.org_id")
    expect(loop).not.toContain("q.recorder")
    expect(loop).not.toContain("NULL::")
    // Рядок збирається за іменем колонки, не позиційним `FOR <рядок> IN SELECT`.
    expect(sql).not.toMatch(/FOR v_r\d+ IN/)
    const end = lines.findIndex((l, i) => i > at && l.trim() === "END LOOP;")
    const body = lines.slice(at + 1, end)
    const lines2 = body.map((l) => l.trim())
    expect(lines2[0]).toBe(
      "SELECT n.* INTO v_r2 FROM public.task_hours n WHERE false;"
    )
    expect(lines2).toContain("v_r2.period := v_q.period;")
    expect(lines2.slice(-2)).toEqual([
      "v_t2 := v_r2;",
      "v_m2 := array_append(v_m2, v_t2);",
    ])
    expect(sql).not.toContain("jsonb_populate_record")
    // Генеровані й колонки інваріанта реєстратора — у вставку не входять.
    const insert = sql
      .split("\n")
      .filter((l) => l.includes("INSERT INTO public.task_hours "))[0]!
    expect(insert).toContain(
      "(org_id, period, recorder_type, recorder_id, line_number, active, movement_type, region_id, grade, hours)"
    )
    expect(insert).not.toContain("recorder_posted")
    expect(insert).not.toContain("rec_task_report")
  })

  it("слот: ті самі upsert-и, що й тригер підсумків, з нульовою дельтою; оборотний регістр — лише обороти, підпорядкований — нічого", () => {
    const s = shape()
    const slots = s.flatMap((x, i) =>
      x.target?.variable === "v_slot" ? [i] : []
    )
    const expected = ["task_hours", "task_turnover"].flatMap((t) => {
      const register = model.contracts.registers.find(
        (r) => r.movements.name === t
      )!
      return registerSlot(
        register,
        model.physical,
        model.project.naming.attributeCase,
        {
          array: `v_m${REGISTERS.indexOf(t) + 1}`,
          recorderType: "'task_report'",
          recorderId: "p_id",
        }
      )!
    })
    // Оборотний регістр має одне upsert-а, залишків — два (обороти, підсумки).
    expect(expected).toHaveLength(3)
    expect(slots.map((i) => s[i]!.expressions[0]!.tree)).toEqual(
      expected.map((sql) =>
        tree(sql.replace(/;$/, "").replace(" INTO v_slot FROM up", " FROM up"))
      )
    )
    const note = model.contracts.registers.find(
      (r) => r.movements.name === "report_note"
    )
    expect(note, "контракт report_note").toBeDefined()
    expect(note!.turnoversMonth).toBeUndefined()
  })

  it("слот: наявні рухи беруться лише цього реєстратора й p_id, нові — з масиву запиту, знак нульовий", () => {
    const sql = unitOf("post_movements").sql
    const slots = sql
      .split("\n")
      .filter((l) => l.trim().startsWith("WITH up AS (INSERT INTO"))
    expect(slots).toHaveLength(3)
    for (const [table, array] of [
      ["task_hours", "v_m2"],
      ["task_turnover", "v_m3"],
    ] as const) {
      const mine = slots.filter((l) =>
        l.includes(`FROM public.${table} o WHERE`)
      )
      expect(mine.length).toBeGreaterThan(0)
      for (const line of mine) {
        expect(line).toContain(
          `FROM public.${table} o WHERE o.recorder_type = 'task_report' AND o.recorder_id = p_id UNION ALL`
        )
        expect(line).toContain(`FROM unnest(${array}) n`)
        // Дельти немає: лише замки (знак внеску — нуль).
        expect(line).toContain("SELECT 0 AS s,")
        expect(line).not.toContain("1 AS s")
      }
    }
  })

  it("слот будує той самий будівник, що тригер: збігається з upsert-ом INSERT-гілки без рядків і цілі", () => {
    const trigger = unitOf("post_movements").sql
    const strip = (sql: string) =>
      sql
        .replace(/FROM \(.*\) t (?=WHERE|GROUP|ORDER)/, "FROM (ROWS) t ")
        .replace(
          /INTO v_(slot|turnovers|totals) FROM up/,
          "INTO TARGET FROM up"
        )
    const upserts = (sql: string) =>
      sql
        .split("\n")
        .filter((l) => l.trim().startsWith("WITH up AS (INSERT INTO"))
        .map((l) => strip(l.trim()))
    const inTrigger = upserts(
      model.sqlUnits.find(
        (u) =>
          u.class === "function" &&
          u.generator === "totals" &&
          u.sql.includes("task_hours_turnovers_month AS x")
      )!.sql
    )
    const inSlot = upserts(trigger).slice(0, 2)
    // Перші два upsert-и слота (регістр залишків) — перші два INSERT-гілки.
    expect(inSlot).toEqual(inTrigger.slice(0, 2))
  })
})

describe("<doc>_unpost_movements", () => {
  const shape = () => shapeOf("unpost_movements")

  it("порядок: контекст → замок → not-posted → право unpost → DELETE; без слота, запиту й вставки", () => {
    const s = shape()
    expectOrder([
      ifAt(s, context("unpost")),
      at(
        s,
        "execsql",
        "SELECT * FROM public.task_report r WHERE r.id = p_id FOR UPDATE"
      ),
      ifAt(s, "v_old.posted IS DISTINCT FROM true"),
      ifAt(s, rightsIf("unpost")),
      ...REGISTERS.map((t) => at(s, "execsql", del(t))),
    ])
    expect(
      raiseValues(s[ifAt(s, "v_old.posted IS DISTINCT FROM true") + 1]!)
    ).toEqual(
      expect.arrayContaining([E.notPosted.errcode, E.notPosted.message])
    )
    expect(withNode(s, "InsertStmt")).toEqual([])
    expect(s.some((x) => x.type === "fors")).toBe(false)
    expect(s.filter((x) => x.target?.variable === "v_slot")).toEqual([])
  })
})

// `docs/architecture/registers.md` «Сигнал»: `invalidate` регістра з каналом —
// у тій самій функції рухів, після його `DELETE` і `INSERT`, за числом змінених
// рядків.
const HOURS_ID = uuid(6530)
const TURNOVER_ID = uuid(9820)
const NOTE_ID = uuid(9830)
const invalidate = (register: string, kind: string, scope: string) =>
  `PERFORM simetra.signal_invalidate('${register}'::uuid, '${kind}'::uuid, ${scope});`
/** Оператори тіла від першого `DELETE` до кінця функції, без відступів. */
const tailOf = (sql: string) => {
  const lines = sql.split("\n").map((l) => l.trim())
  const from = lines.findIndex((l) => l.startsWith("DELETE FROM "))
  return lines.slice(from, lines.indexOf("END", from))
}
const oracleBranches = (m: CompiledModel) =>
  [
    ...m.sqlUnits
      .find((u) =>
        u.identity.startsWith("function:simetra.signal_topic_allowed(")
      )!
      .sql.matchAll(/^ {4}WHEN '([0-9a-f-]+)'::uuid THEN /gm),
  ].map(([, id]) => id!)

describe("функції рухів: invalidate регістра", () => {
  it("post: лічильник після DELETE і INSERT кожного регістра з каналом, далі invalidate за ненульовим", () => {
    expect(tailOf(unitOf("post_movements").sql)).toEqual([
      `${del("report_note")};`,
      `${del("task_hours")};`,
      "GET DIAGNOSTICS v_c2 = ROW_COUNT;",
      `${del("task_turnover")};`,
      "GET DIAGNOSTICS v_c3 = ROW_COUNT;",
      expect.stringMatching(/^INSERT INTO public\.report_note \(/),
      expect.stringMatching(/^INSERT INTO public\.task_hours \(/),
      "GET DIAGNOSTICS v_rows = ROW_COUNT;",
      "v_c2 := v_c2 + v_rows;",
      expect.stringMatching(/^INSERT INTO public\.task_turnover \(/),
      "GET DIAGNOSTICS v_rows = ROW_COUNT;",
      "v_c3 := v_c3 + v_rows;",
      "IF v_c2 > 0 THEN",
      invalidate(HOURS_ID, ORG_KIND_ID, "v_old.org_id"),
      "END IF;",
      "IF v_c3 > 0 THEN",
      invalidate(TURNOVER_ID, ORG_KIND_ID, "v_old.org_id"),
      "END IF;",
    ])
  })

  it("unpost: лічильник після DELETE, invalidate за ненульовим", () => {
    expect(tailOf(unitOf("unpost_movements").sql)).toEqual([
      `${del("report_note")};`,
      `${del("task_hours")};`,
      "GET DIAGNOSTICS v_c2 = ROW_COUNT;",
      `${del("task_turnover")};`,
      "GET DIAGNOSTICS v_c3 = ROW_COUNT;",
      "IF v_c2 > 0 THEN",
      invalidate(HOURS_ID, ORG_KIND_ID, "v_old.org_id"),
      "END IF;",
      "IF v_c3 > 0 THEN",
      invalidate(TURNOVER_ID, ORG_KIND_ID, "v_old.org_id"),
      "END IF;",
    ])
  })

  it("виклик — рівно для регістрів із гілкою в оракулі: регістр відомостей без віртуальних таблиць — без обох", () => {
    const branches = oracleBranches(model)
    expect(branches).toEqual(expect.arrayContaining([HOURS_ID, TURNOVER_ID]))
    expect(branches).not.toContain(NOTE_ID)
    for (const name of ["post_movements", "unpost_movements"]) {
      const called = [
        ...unitOf(name).sql.matchAll(/signal_invalidate\('([0-9a-f-]+)'/g),
      ].map(([, id]) => id)
      expect(called).toEqual([HOURS_ID, TURNOVER_ID])
    }
  })

  it("періодичний регістр відомостей (зрізи без ключа) — без гілки й без виклику (регістри «Серверне читання»)", async () => {
    const { model: sliced, diagnostics } = await compileRights(
      policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer(), {
        "information-registers/ReportNote/ReportNote.meta.json": {
          periodicity: "Day",
        },
      })
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const note = sliced!.contracts.registers.find(
      (r) => r.registerId === NOTE_ID
    )!
    expect(note.virtualTables.map((t) => t.kind)).toEqual([
      "sliceLast",
      "sliceFirst",
    ])
    expect(oracleBranches(sliced!)).not.toContain(NOTE_ID)
    const post = sliced!.sqlUnits.find(
      (u) => u.identity === identity("post_movements")
    )!.sql
    expect(
      [...post.matchAll(/signal_invalidate\('([0-9a-f-]+)'/g)].map(
        ([, id]) => id
      )
    ).toEqual([HOURS_ID, TURNOVER_ID])
  })

  // Регістр без скоупу в контракті доступу: канал не прив'язано до виду, тож
  // `invalidate` іде з нульовими видом і скоупом (канал без скоупу). Контракт
  // доступу знято в наявного регістра: модель із політиками без скоупу — інша
  // фікстура, а тіло залежить лише від цього факту.
  it("регістр без скоупу: invalidate з нульовими видом і скоупом", async () => {
    const units = buildMovementFunctionUnits({
      catalogCommands: model.catalogCommands,
      rights: model.contracts.rights,
      access: model.contracts.access.map((a) =>
        a.objectId === HOURS_ID ? { ...a, scope: undefined } : a
      ),
      registers: model.contracts.registers,
      objects: model.objects as never,
      movementQueries: model.sqlUnits.filter(isMovementQuery),
      physical: model.physical,
      attributeCase: model.project.naming.attributeCase,
      provider: model.project.database.provider,
      module: "test",
      units: model.sqlUnits,
      parse: await loadSqlParser(),
      plpgsql: await loadPlpgsqlParser(),
    })
    const ZERO = "00000000-0000-0000-0000-000000000000"
    for (const name of ["post_movements", "unpost_movements"]) {
      const sql = units.find((u) => u.identity === identity(name))!.sql
      expect(tailOf(sql)).toContain(
        invalidate(HOURS_ID, ZERO, `'${ZERO}'::uuid`)
      )
      // Регістр зі скоупом не змінився.
      expect(tailOf(sql)).toContain(
        invalidate(TURNOVER_ID, ORG_KIND_ID, "v_old.org_id")
      )
    }
  })

  it.each(["post_movements", "unpost_movements"])(
    "<doc>_%s має ребро requires до signal_invalidate",
    (name) => {
      expect(unitOf(name).requires).toContainEqual({
        type: "unit",
        identity: "function:simetra.signal_invalidate(uuid,uuid,uuid)",
      })
    }
  )
})

describe("документ-корінь свого виду скоупу — реєстратор (проведення «Події й читання для контролю»)", () => {
  let root: CompiledModel
  beforeAll(async () => {
    const { model: compiled, diagnostics } = await compileRights(
      policyDomain(
        writeRoles(),
        commandCoreLayer(),
        postingK3Layer(),
        crewStockLayer()
      )
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    root = compiled!
  })
  const sqlOf = (identity: string) =>
    root.sqlUnits.find((u) => u.identity === identity)!.sql

  it("носій рухів, звуження balance_check і скоуп invalidate — id документа", () => {
    const post = sqlOf("function:public.crew_post_movements(uuid)")
    expect(post).toContain("FOR v_q IN SELECT v_old.id AS crew_id, ")
    expect(tailOf(post).slice(-3)).toEqual([
      "IF v_c1 > 0 THEN",
      invalidate(CREW_STOCK_ID, CREW_KIND_ID, "v_old.id"),
      "END IF;",
    ])
    expect(
      tailOf(sqlOf("function:public.crew_unpost_movements(uuid)")).slice(-2)
    ).toEqual([invalidate(CREW_STOCK_ID, CREW_KIND_ID, "v_old.id"), "END IF;"])
    expect(
      sqlOf(
        "function:public.crew_crew_stock_balance_check(uuid,text,timestamptz)"
      )
    ).toContain("WHERE b.crew_id = v_old.id AND ")
    expect(oracleBranches(root)).toContain(CREW_STOCK_ID)
  })
})
