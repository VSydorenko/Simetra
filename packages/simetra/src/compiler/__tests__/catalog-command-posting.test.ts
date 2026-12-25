import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { tableRights } from "../contracts"
import { COMMAND_CORE_ERRORS, objectTable, type Dml } from "simetra/model"
import { rightsCheck } from "../catalog-command/rights-check"
import { executeGrants } from "../sql/execute-grants"
import { hasEmptySearchPath, pinnedSettingProblem } from "../sql/closed-forms"
import { snakeCaseTwin } from "./fixtures/snake-case"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"
import {
  bodyShape,
  loadShapeParsers,
  lockStrengths,
  nodes,
  tree,
} from "./fixtures/sql-shape"

// Ядра оболонки проведення документа (`docs/architecture/posting.md` «Ядра
// проведення», «Операції й пакет»): `post`, `unpost`, `lock`, `reopen`,
// `mark_lock`. Форму
// тіла перевіряє дерево операторів, а не рядок; поведінку на базі доводить
// DB-набір.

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
const ARGS = "(uuid,int8)"
const sqlOf = (name: string, table = "task_report") => {
  const unit = model.sqlUnits.find(
    (u) => u.identity === `function:public.${table}_${name}${ARGS}`
  )
  expect(unit, `${table}_${name}`).toBeDefined()
  return unit!.sql
}

type Shape = ReturnType<typeof bodyShape>
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const at = (shape: Shape, type: string, sql: string, from = 0) =>
  shape.findIndex(
    (s, i) =>
      i >= from && s.type === type && same(s.expressions[0]?.tree, tree(sql))
  )
const ifAt = (shape: Shape, condition: string, from = 0) =>
  at(shape, "if", `SELECT ${condition}`, from)
const raiseValues = (s: Shape[number]) =>
  s.expressions.flatMap((e) =>
    nodes(e.tree, "sval").map((v) => (v as { sval: string }).sval)
  )
const hasDelete = (shape: Shape) =>
  shape.some((s) =>
    s.expressions.some((e) => nodes(e.tree, "DeleteStmt").length > 0)
  )
const rightsOf = (table: string) =>
  tableRights(model.contracts.rights).find(
    (r) =>
      r.objectId ===
      objectTable(model.physical.tables.find((t) => t.name === table)!).origin
        .objectId
  )!
const mainOf = (table: string) =>
  objectTable(model.physical.tables.find((t) => t.name === table)!)
const rightsIf = (
  table: string,
  action: string,
  row: "v_old" | "v_new",
  dml: Dml = "update"
) =>
  `(${rightsCheck(rightsOf(table), action, mainOf(table), row, dml)}) IS NOT TRUE`
const context = (action: string, label = "task_report") =>
  `(SELECT simetra.command_action()) IS DISTINCT FROM '${action}' OR (SELECT simetra.command_root('${label}')) IS DISTINCT FROM $1`
const lockedRow = (strength: "NO KEY UPDATE" | "UPDATE") =>
  `SELECT * FROM public.task_report r WHERE r.id = $1 FOR ${strength}`
const VERSION = "v_old.version IS DISTINCT FROM $2"
const CLEAR =
  "UPDATE public.task_report r SET posted = false, posted_at = NULL, posted_by_id = NULL WHERE r.id = $1 RETURNING *"
const SET_POSTED =
  "UPDATE public.task_report r SET posted = true, posted_at = now(), posted_by_id = (SELECT simetra.current_user_id()) WHERE r.id = $1 RETURNING *"

/** Індекси кроків строго зростають і всі знайдені. */
function expectOrder(order: number[]) {
  expect(
    order.every((i) => i >= 0),
    JSON.stringify(order)
  ).toBe(true)
  expect([...order].sort((a, b) => a - b)).toEqual(order)
  expect(new Set(order).size).toBe(order.length)
}

describe("ядра оболонки проведення: форма одиниць", () => {
  it.each(["post", "unpost", "lock", "reopen", "mark_lock"])(
    "<doc>_%s: SECURITY INVOKER, закриті налаштування, EXECUTE лише для ролі команд",
    (name) => {
      const unit = model.sqlUnits.find(
        (u) => u.identity === `function:public.task_report_${name}${ARGS}`
      )!
      expect(unit.sql).toContain("SECURITY INVOKER")
      expect(hasEmptySearchPath(unit.tree as never)).toBe(true)
      expect(pinnedSettingProblem(unit, [])).toBeUndefined()
      expect(
        bodyShape(unit.sql).filter((s) => s.type === "dynexecute")
      ).toEqual([])
      const grants = model.sqlUnits
        .filter((u) => u.class === "grant")
        .map((u) => u.sql.trim())
      for (const grant of executeGrants(
        `public.task_report_${name}(uuid, bigint)`,
        ["command"]
      )) {
        expect(grants).toContain(grant.trim())
      }
    }
  )

  it("ядра є рівно в документів, а довідник їх не має", () => {
    for (const name of ["post", "unpost", "lock", "reopen", "mark_lock"]) {
      expect(
        model.sqlUnits.some(
          (u) => u.identity === `function:public.ticket_${name}${ARGS}`
        )
      ).toBe(false)
      expect(
        model.sqlUnits.some(
          (u) => u.identity === `function:public.task_${name}${ARGS}`
        )
      ).toBe(true)
    }
  })

  it("пари відмов T0: notPosted і deletionMarked поруч із posted", () => {
    expect(E.notPosted).toEqual({
      errcode: "P0001",
      message: "document.not-posted",
      reason: "not-posted",
    })
    expect(E.deletionMarked).toEqual({
      errcode: "P0001",
      message: "document.deletion-marked",
      reason: "deletion-marked",
    })
    // Усі три пари розрізняються `MESSAGE`: T3 мапить їх до `switch` за кодом.
    expect(
      new Set([E.posted.message, E.notPosted.message, E.deletionMarked.message])
        .size
    ).toBe(3)
  })
})

describe("<doc>_post", () => {
  const shape = () => bodyShape(sqlOf("post"))

  it("порядок: версія → контекст → замок FOR UPDATE → версія → стан → право → ТЧ → рухи → UPDATE → результат", () => {
    const s = shape()
    const locked = at(s, "execsql", lockedRow("UPDATE"))
    expectOrder([
      ifAt(s, "$2 IS NULL"),
      ifAt(s, context("post")),
      locked,
      ifAt(s, VERSION),
      ifAt(s, "v_old.posted IS TRUE"),
      ifAt(s, "v_old.deletion_mark IS TRUE"),
      ifAt(s, rightsIf("task_report", "post", "v_old")),
      at(
        s,
        "execsql",
        "SELECT r.line_number FROM public.task_report_lines r WHERE r.parent_id = $1 AND (r.spent IS NULL) ORDER BY r.line_number LIMIT 1"
      ),
      at(s, "perform", "SELECT public.task_report_post_movements($1)"),
      at(s, "execsql", SET_POSTED),
    ])
    // Замок — `FOR UPDATE` (проведення «Порядок замків»): `NO KEY UPDATE` не конфліктує з паралельним
    // збереженням ТЧ, а `post` має чекати його.
    expect(lockStrengths(s[locked]!.expressions[0]!.tree)).toEqual([
      "LCS_FORUPDATE",
    ])
  })

  it("відмови стану: posted, deletion-marked — окремі пари P0001 без даних рядка", () => {
    const s = shape()
    expect(raiseValues(s[ifAt(s, "v_old.posted IS TRUE") + 1]!)).toEqual(
      expect.arrayContaining([E.posted.errcode, E.posted.message])
    )
    expect(raiseValues(s[ifAt(s, "v_old.deletion_mark IS TRUE") + 1]!)).toEqual(
      expect.arrayContaining([
        E.deletionMarked.errcode,
        E.deletionMarked.message,
      ])
    )
  })

  it("ТЧ з обов'язковим реквізитом: 23502 з TABLE, COLUMN і номером рядка в DETAIL", () => {
    const s = shape()
    const found = ifAt(s, "FOUND")
    expect(found).toBeGreaterThan(0)
    expect(raiseValues(s[found + 1]!)).toEqual(
      expect.arrayContaining([
        E.requiredOnPost.errcode,
        E.requiredOnPost.message,
        "task_report_lines",
        "spent",
      ])
    )
  })

  it("документ без обов'язкових реквізитів ТЧ не перевіряє ТЧ", () => {
    const s = bodyShape(sqlOf("post", "task"))
    expect(ifAt(s, "FOUND")).toBe(-1)
  })

  it("рухи кличе привілейована функція, а не ядро: сам DELETE/INSERT рухів відсутні", () => {
    const s = shape()
    expect(hasDelete(s)).toBe(false)
    expect(
      at(s, "perform", "SELECT public.task_report_unpost_movements($1)")
    ).toBe(-1)
  })

  it("перехід пише posted, posted_at і posted_by_id поточним користувачем", () => {
    const s = shape()
    const update = at(s, "execsql", SET_POSTED)
    expect(s[update]!.target).toEqual({ variable: "v_row" })
    expect(s[update + 1]).toMatchObject({
      type: "getdiag",
      target: { variable: "v_count" },
    })
  })
})

describe("<doc>_unpost", () => {
  it("порядок: версія → контекст → замок → версія → not-posted → право unpost → рухи → UPDATE", () => {
    const s = bodyShape(sqlOf("unpost"))
    const locked = at(s, "execsql", lockedRow("UPDATE"))
    expectOrder([
      ifAt(s, "$2 IS NULL"),
      ifAt(s, context("unpost")),
      locked,
      ifAt(s, VERSION),
      ifAt(s, "v_old.posted IS NOT TRUE"),
      ifAt(s, rightsIf("task_report", "unpost", "v_old")),
      at(s, "perform", "SELECT public.task_report_unpost_movements($1)"),
      at(s, "execsql", CLEAR),
    ])
    expect(raiseValues(s[ifAt(s, "v_old.posted IS NOT TRUE") + 1]!)).toEqual(
      expect.arrayContaining([E.notPosted.errcode, E.notPosted.message])
    )
    expect(
      at(s, "perform", "SELECT public.task_report_post_movements($1)")
    ).toBe(-1)
  })
})

describe("<doc>_lock", () => {
  const shape = () => bodyShape(sqlOf("lock"))

  it("контекст update, FOR NO KEY UPDATE, версія лише коли її задано, право update", () => {
    const s = shape()
    const locked = at(s, "execsql", lockedRow("NO KEY UPDATE"))
    expectOrder([
      ifAt(s, context("update")),
      locked,
      ifAt(s, `$2 IS NOT NULL AND ${VERSION}`),
      ifAt(s, rightsIf("task_report", "update", "v_old")),
    ])
    expect(lockStrengths(s[locked]!.expressions[0]!.tree)).toEqual([
      "LCS_FORNOKEYUPDATE",
    ])
    // Версію не вимагає: `p_expected_version IS NULL` не відмова.
    expect(ifAt(s, "$2 IS NULL")).toBe(-1)
  })

  it("рядок повертає без змін: ні UPDATE, ні рухів, ні сигналу", () => {
    const s = shape()
    expect(
      s.some((x) =>
        x.expressions.some((e) => nodes(e.tree, "UpdateStmt").length > 0)
      )
    ).toBe(false)
    expect(s.some((x) => x.type === "perform")).toBe(false)
    expect(hasDelete(s)).toBe(false)
  })
})

describe("<doc>_mark_lock", () => {
  const shape = () => bodyShape(sqlOf("mark_lock"))

  it("версія обов'язкова → контекст markDeletion → FOR NO KEY UPDATE → версія без винятку → право markDeletion", () => {
    const s = shape()
    const missing = ifAt(s, "$2 IS NULL")
    const locked = at(s, "execsql", lockedRow("NO KEY UPDATE"))
    expectOrder([
      missing,
      ifAt(s, context("markDeletion")),
      locked,
      ifAt(s, VERSION),
      ifAt(s, rightsIf("task_report", "markDeletion", "v_old")),
    ])
    expect(lockStrengths(s[locked]!.expressions[0]!.tree)).toEqual([
      "LCS_FORNOKEYUPDATE",
    ])
    // Та сама відмова, що й у ядрі позначки.
    expect(raiseValues(s[missing + 1]!)).toEqual(
      expect.arrayContaining([
        E.invalid.errcode,
        E.invalid.message,
        E.invalid.expectedVersion,
      ])
    )
  })

  it("рядок повертає без змін: ні UPDATE, ні рухів, ні сигналу", () => {
    const s = shape()
    expect(
      s.some((x) =>
        x.expressions.some((e) => nodes(e.tree, "UpdateStmt").length > 0)
      )
    ).toBe(false)
    expect(s.some((x) => x.type === "perform")).toBe(false)
    expect(hasDelete(s)).toBe(false)
  })
})

describe("<doc>_reopen", () => {
  const shape = () => bodyShape(sqlOf("reopen"))

  it("порядок: версія → контекст unpost → замок FOR UPDATE → версія → not-posted → право unpost → UPDATE", () => {
    const s = shape()
    expectOrder([
      ifAt(s, "$2 IS NULL"),
      ifAt(s, context("unpost")),
      at(s, "execsql", lockedRow("UPDATE")),
      ifAt(s, VERSION),
      ifAt(s, "v_old.posted IS NOT TRUE"),
      ifAt(s, rightsIf("task_report", "unpost", "v_old")),
      at(s, "execsql", CLEAR),
    ])
  })

  it("рухів не чіпає: їх тримає відкладений FK реєстратора", () => {
    const s = shape()
    expect(hasDelete(s)).toBe(false)
    expect(s.some((x) => x.type === "perform" && x.depth === 1)).toBe(true)
    // Єдиний `PERFORM` — сигнал; функцій рухів немає.
    expect(
      s.filter(
        (x) =>
          x.type === "perform" &&
          x.expressions.some((e) =>
            JSON.stringify(e.tree).includes("_movements")
          )
      )
    ).toEqual([])
  })
})

// Колонки стану проведення ядро бере за `origin`, не за літералом логічного
// імені: у snake_case-проєкті літерал їх би не знайшов.
describe("обидва стилі: колонки проведення за origin", () => {
  it.each(["camelCase", "snake_case"] as const)("%s", async (attributeCase) => {
    const files = policyDomain(
      writeRoles(),
      commandCoreLayer(),
      postingK3Layer()
    )
    const { model: compiled, diagnostics } = await compileRights(
      attributeCase === "camelCase" ? files : snakeCaseTwin(files)
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    expect(compiled!.project.naming.attributeCase).toBe(attributeCase)
    const unit = compiled!.sqlUnits.find(
      (u) => u.identity === `function:public.task_report_post${ARGS}`
    )!
    expect(at(bodyShape(unit.sql), "execsql", SET_POSTED)).toBeGreaterThan(0)
  })
})
