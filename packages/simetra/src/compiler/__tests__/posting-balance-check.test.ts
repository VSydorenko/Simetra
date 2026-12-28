import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { tableRights } from "../contracts"
import {
  BALANCE_CHECK_ISOLATION_ERROR,
  COMMAND_CORE_ERRORS,
  objectTable,
} from "simetra/model"
import { balanceCheckFunction, movementRegisters } from "../posting-units"
import { isMovementQuery } from "../sql/units"
import { loadSqlParser } from "../sql/parse"
import { loadPlpgsqlParser } from "../sql/plpgsql"
import { rightsCheck } from "../catalog-command/rights-check"
import { executeGrants } from "../sql/execute-grants"
import { hasEmptySearchPath } from "../sql/closed-forms"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"
import { bodyShape, loadShapeParsers, nodes, tree } from "./fixtures/sql-shape"

// Читання для контролю залишку `<doc>_<reg>_balance_check`
// (`docs/architecture/posting.md` «Події й читання для контролю»): форму тіла
// перевіряє дерево операторів, а не рядок; поведінку на базі доводить DB-набір.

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
const IDENTITY =
  "function:public.task_report_task_hours_balance_check(uuid,text,timestamptz)"
const unit = () => {
  const found = model.sqlUnits.find((u) => u.identity === IDENTITY)
  expect(found, IDENTITY).toBeDefined()
  return found!
}
type Shape = ReturnType<typeof bodyShape>
const shape = () => bodyShape(unit().sql)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const ifAt = (s: Shape, condition: string) =>
  s.findIndex(
    (x) =>
      x.type === "if" &&
      same(x.expressions[0]?.tree, tree(`SELECT ${condition}`))
  )
const raiseValues = (s: Shape[number]) =>
  s.expressions.flatMap((e) =>
    nodes(e.tree, "sval").map((v) => (v as { sval: string }).sval)
  )
const returnQueries = (s: Shape) =>
  s.filter((x) => x.type === "return_query" || x.type === "returnquery")
const table = (name: string) =>
  objectTable(model.physical.tables.find((t) => t.name === name)!)
const rightsIf = (action: string) => {
  const t = table("task_report")
  const rights = tableRights(model.contracts.rights).find(
    (r) => r.objectId === t.origin.objectId
  )!
  return `(${rightsCheck(rights, action, t, "v_old", "update")}) IS NOT TRUE`
}
const KEY = "00000000-0000-4000-8000-000000006530"
const READ = (at: string, recorder: string) =>
  `SELECT b.* FROM public.task_hours_balance(${at}, ${recorder}) b WHERE b.org_id = v_old.org_id AND public.task_hours_simetra_key_code(b.org_id, b.region_id, b.grade) = ANY(shell.v_codes)`
const NONE = "NULL::text, NULL::uuid, false"

describe("<doc>_<reg>_balance_check: форма одиниці", () => {
  it("SECURITY DEFINER, закриті налаштування, без динамічного SQL, EXECUTE лише для ролі команд", () => {
    const u = unit()
    expect(u.generator).toBe("posting")
    expect(u.sql).toContain("SECURITY DEFINER")
    expect(u.sql).toContain("SET row_security = off")
    expect(u.sql).toContain("VOLATILE")
    expect(hasEmptySearchPath(u.tree as never)).toBe(true)
    expect(shape().filter((s) => s.type === "dynexecute")).toEqual([])
    const grants = model.sqlUnits
      .filter((x) => x.class === "grant")
      .map((x) => x.sql.trim())
    for (const grant of executeGrants(
      "public.task_report_task_hours_balance_check(uuid, text, timestamp with time zone)",
      ["command"]
    )) {
      expect(grants).toContain(grant.trim())
    }
    expect(grants).toContain(
      "REVOKE EXECUTE ON FUNCTION public.task_report_task_hours_balance_check(uuid, text, timestamp with time zone) FROM PUBLIC;"
    )
  })

  it("результат — колонки віртуальної таблиці balance, у її порядку й типах", () => {
    const balance = model.contracts.registers
      .find((r) => r.movements.name === "task_hours")!
      .virtualTables.find((t) => t.kind === "balance")!
    expect(unit().sql).toContain(
      `RETURNS TABLE(${balance.columns.map((c) => `${c.name} ${c.type}`).join(", ")})`
    )
  })

  it("є лише за фактами контракту регістра: balance і keyCode", () => {
    const names = model.sqlUnits
      .filter(
        (u) => u.class === "function" && u.identity.includes("_balance_check(")
      )
      .map((u) => u.identity)
    expect(names).toEqual([IDENTITY])
    const [post] = model.contracts.posting.filter(
      (p) => p.movements.length === 3
    )
    expect(
      post!.movements.map((m) => [m.registerId === KEY, m.balanceCheck?.name])
    ).toEqual([
      [true, "task_report_task_hours_balance_check"],
      [false, undefined],
      [false, undefined],
    ])
  })

  it("ребра requires: функція balance, код ключа, функції прав і контексту, таблиці", () => {
    const needs = (unit().requires ?? []).map((r) =>
      r.type === "unit" ? r.identity : `${r.schema}.${r.name}`
    )
    expect(needs).toEqual(
      expect.arrayContaining([
        "function:public.task_hours_balance(timestamptz,text,uuid,bool)",
        'function:public.task_hours_simetra_key_code(uuid,uuid,"numeric")',
        "function:simetra.command_action()",
        "function:simetra.command_root(text)",
        "public.task_report",
        "public.task_hours",
      ])
    )
  })
})

describe("<doc>_<reg>_balance_check: тіло", () => {
  it("порядок: ізоляція → контекст → шапка → право → коди → момент", () => {
    const s = shape()
    const order = [
      ifAt(s, "current_setting('transaction_isolation') <> 'read committed'"),
      ifAt(
        s,
        "(SELECT simetra.command_action()) IS NULL OR (SELECT simetra.command_action()) NOT IN ('post', 'unpost') OR (SELECT simetra.command_root('task_report')) IS DISTINCT FROM $1"
      ),
      ifAt(s, "NOT FOUND"),
      ifAt(s, rightsIf("post")),
      ifAt(s, rightsIf("unpost")),
      ifAt(s, "$2 = 'document'"),
    ]
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it("відмова поза READ COMMITTED несе пару ізоляції", () => {
    const s = shape()
    const i = ifAt(
      s,
      "current_setting('transaction_isolation') <> 'read committed'"
    )
    expect(raiseValues(s[i + 1]!)).toEqual(
      expect.arrayContaining([
        BALANCE_CHECK_ISOLATION_ERROR.errcode,
        BALANCE_CHECK_ISOLATION_ERROR.message,
      ])
    )
  })

  it("контекст: дія post чи unpost і корінь — документ; чужий — command.context", () => {
    const s = shape()
    const i = ifAt(
      s,
      "(SELECT simetra.command_action()) IS NULL OR (SELECT simetra.command_action()) NOT IN ('post', 'unpost') OR (SELECT simetra.command_root('task_report')) IS DISTINCT FROM $1"
    )
    expect(raiseValues(s[i + 1]!)).toEqual(
      expect.arrayContaining([E.context.errcode, E.context.message])
    )
  })

  it("право судиться тим самим предикатом дії контексту: post — у гілці post, unpost — в іншій", () => {
    const s = shape()
    const branch = ifAt(s, "v_action = 'post'")
    const post = ifAt(s, rightsIf("post"))
    const unpost = ifAt(s, rightsIf("unpost"))
    expect(branch).toBeGreaterThan(-1)
    expect(post).toBeGreaterThan(branch)
    expect(unpost).toBeGreaterThan(post)
    // Кожна гілка лежить у своєму плечі: глибина й місце після ELSE.
    const sql = unit().sql
    expect(sql.indexOf("rights_any('post'")).toBeLessThan(sql.indexOf("ELSE"))
    expect(sql.indexOf("rights_any('unpost'")).toBeGreaterThan(
      sql.indexOf("ELSE")
    )
    for (const i of [post, unpost])
      expect(raiseValues(s[i + 1]!)).toContain(E.forbidden.noRight)
  })

  it("звуження — разом: носій документа з шапки і код ключа з множини реєстратора", () => {
    const s = returnQueries(shape())
    expect(s).toHaveLength(3)
    for (const q of s) {
      const text = JSON.stringify(q.expressions[0]!.tree)
      expect(text).toContain("task_hours_simetra_key_code")
      expect(text).toContain("v_codes")
      expect(text).toContain("org_id")
      expect(text).toContain("v_old")
    }
    const sql = unit().sql
    expect(sql).toContain(`-> ('${KEY}:task_report:' || $1::text)`)
    expect(sql).toContain("simetra.touched_keys")
  })

  it("момент: document — дата шапки з реєстратором-документом включно; current — момент NULL; date — ($3, NULL, NULL)", () => {
    const s = shape()
    const queries = returnQueries(s).map((q) =>
      JSON.stringify(q.expressions[0]!.tree)
    )
    expect(queries).toEqual(
      [
        READ("v_old.date", "'task_report', $1, true"),
        READ("NULL::timestamptz", NONE),
        READ("$3", NONE),
      ].map((sql) => JSON.stringify(tree(sql)))
    )
    // Невідомий момент і `date` без моменту — command.invalid, не мовчазне «поточне».
    expect(raiseValues(s[ifAt(s, "$3 IS NULL") + 1]!)).toEqual(
      expect.arrayContaining([E.invalid.errcode, E.invalid.message, "p_at"])
    )
    expect(unit().sql).toContain("DETAIL = 'p_moment'")
  })
})

describe("<doc>_<reg>_balance_check: носій не губиться мовчки (fail closed)", () => {
  // `movementRegisters` проходить на справжньому контракті; до
  // `balanceCheckFunction` іде контракт без `scopeColumn`.
  const input = async () => ({
    catalogCommands: model.catalogCommands,
    rights: model.contracts.rights,
    access: model.contracts.access,
    registers: model.contracts.registers,
    objects: model.objects as never,
    movementQueries: model.sqlUnits.filter(isMovementQuery),
    physical: model.physical,
    attributeCase: model.project.naming.attributeCase,
    timezone: model.project.timezone,
    module: "test",
    units: model.sqlUnits,
    parse: await loadSqlParser(),
    plpgsql: await loadPlpgsqlParser(),
  })
  const call = async (strip: boolean) => {
    const i = await input()
    const contract = i.catalogCommands.find(
      (c) => c.table.name === "task_report"
    )!
    const hours = movementRegisters(contract, i).find(
      (r) => r.table.name === "task_hours"
    )!
    const rights = tableRights(i.rights).find(
      (r) => r.objectId === contract.objectId
    )!
    return balanceCheckFunction(
      strip ? { ...contract, scopeColumn: undefined } : contract,
      rights,
      hours,
      i
    )
  }

  it("документ без колонки скоупу проти скоупленого регістра — внутрішня помилка, не читання без носія", async () => {
    expect((await call(false))?.sql).toContain("b.org_id = v_old.org_id")
    await expect(call(true)).rejects.toThrow(/internal/)
  })
})
