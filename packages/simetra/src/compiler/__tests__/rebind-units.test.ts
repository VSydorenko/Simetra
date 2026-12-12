import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { carrierTriggerNames } from "../rights/carrier-units"
import type { SqlUnit } from "../sql/units"
import {
  COMMENT_FILE,
  catalog,
  compileRights,
  containerChain,
  refAttribute,
  singleTenantRights,
  withRoles,
} from "./fixtures/rights"
import {
  bodyShape,
  expectedFunction,
  loadShapeParsers,
  tree,
} from "./fixtures/sql-shape"
import { expectClean, uuid } from "./helpers"

beforeAll(loadShapeParsers)

/** Байти імені: Postgres порівнює імена тригерів побайтно (`strcmp`). */
const bytes = (name: string) => Buffer.from(name, "utf8")

// Таблиця з 42 байтів до мітки довжини 20 вміщується цілою; довша
// обрізається. Останній збережений байт — цифра: мітка іншої довжини
// зсунула б межу обрізання, і на цифрі (`1` < `_`) поширення стало б
// раніше.
const TRUNCATED = `rebind_${"x".repeat(34)}1_truncated_tail_9`
const NAMES = [
  "task",
  "x".repeat(42),
  `${"x".repeat(41)}7`,
  TRUNCATED,
  `${"y".repeat(62)}3`,
  `задача_${"ж".repeat(20)}5`,
]

describe("carrierTriggerNames: the rebind trigger", () => {
  // Спека прав контейнера §2, «Переприв'язування»: тригери одного моменту Postgres запускає за іменем — відмова
  // переприв'язування мусить іти раніше за каскад копій.
  it.each(NAMES)("%s: sorts before the propagation trigger", (table) => {
    const names = carrierTriggerNames({ schema: "public", name: table })
    expect(bytes(names.rebind).length).toBeLessThanOrEqual(63)
    expect(Buffer.compare(bytes(names.rebind), bytes(names.propagate))).toBe(-1)
  })

  it("keeps the same truncated table prefix as the propagation trigger", () => {
    expect(carrierTriggerNames({ schema: "public", name: TRUNCATED })).toEqual(
      expect.objectContaining({
        rebind: `rebind_${"x".repeat(34)}1_simetra_carriers_bnd`,
        propagate: `rebind_${"x".repeat(34)}1_simetra_carriers_out`,
      })
    )
  })
})

describe("buildRebindUnits", () => {
  let model: CompiledModel
  beforeAll(async () => {
    const result = await compileRights(withRoles(containerChain()))
    expectClean(result)
    model = result.model!
  })

  const unit = (identity: string): SqlUnit => {
    const found = model.sqlUnits.find((u) => u.identity === identity)
    expect(found, identity).toBeDefined()
    return found!
  }

  // Спека прав контейнера §2, «Переприв'язування»: тригер — на кожному виді з ланцюжковими нащадками; контейнер
  // (`project`) і лист (`note`) його не мають.
  it("puts the trigger on every kind with chained descendants", () => {
    expect(
      model.sqlUnits
        .filter((u) => u.class === "trigger" && u.name?.endsWith("_bnd"))
        .map((u) => u.identity)
    ).toEqual([
      "trigger:public.reply.reply_simetra_carriers_bnd",
      "trigger:public.task.task_simetra_carriers_bnd",
      "trigger:public.task_comment.task_comment_simetra_carriers_bnd",
    ])
  })

  // Спека прав контейнера §2, «Переприв'язування»: умова — кон'юнкція реквізиту й носія; у прямої прив'язки це одна
  // колонка.
  it.each([
    [
      "task_comment",
      "(OLD.task_id IS DISTINCT FROM NEW.task_id) AND (OLD.task_id_project_id IS DISTINCT FROM NEW.task_id_project_id)",
    ],
    ["task", "OLD.project_id IS DISTINCT FROM NEW.project_id"],
  ])(
    "%s: AFTER UPDATE when both the binding attribute and the carrier change",
    (table, when) => {
      expect(
        unit(`trigger:public.${table}.${table}_simetra_carriers_bnd`).tree
      ).toEqual(
        tree(
          `CREATE TRIGGER ${table}_simetra_carriers_bnd AFTER UPDATE ON public.${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION public.${table}_simetra_carriers_bnd();`
        )
      )
    }
  )

  // Спека прав контейнера §2, «Переприв'язування»: поза контекстом команди тіло виходить до функцій прав; кожен
  // нащадок — `update@any` у контейнері чи на рівні скоупу, в обох станах.
  it("leaves outside a command and demands update@any on every descendant before and after", () => {
    const side = (row: string, label: string) =>
      `(${row}.task_id_project_id = ANY (ARRAY(SELECT simetra.rights_container('update', '${label}', 'any', NULL))) OR ${row}.org_id = ANY (ARRAY(SELECT simetra.rights_any('update', '${label}'))))`
    const check = (label: string) => [
      `  IF (${side("OLD", label)} AND ${side("NEW", label)}) IS NOT TRUE THEN`,
      `    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'no-right', HINT = '${label}';`,
      "  END IF;",
    ]
    expect(
      bodyShape(unit("function:public.task_comment_simetra_carriers_bnd()").sql)
    ).toEqual(
      bodyShape(
        expectedFunction(
          "public.task_comment_simetra_carriers_bnd",
          [
            "DECLARE",
            "  v_action text;",
            "BEGIN",
            "  SELECT c.action INTO v_action FROM simetra.command_current() AS c;",
            "  IF v_action IS NULL THEN",
            "    RETURN NULL;",
            "  END IF;",
            ...check("note"),
            ...check("reply"),
            "  RETURN NULL;",
            "END",
          ].join("\n")
        )
      )
    )
    expect(
      unit("function:public.task_comment_simetra_carriers_bnd()").sql
    ).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\nSET search_path = ''\n/)
  })

  // Тіло plpgsql Postgres не перевіряє при створенні, тож ребра `requires` —
  // єдине, що ставить функції прав раніше за тригер у плані.
  it("requires the functions its body calls, each a unit of the model", () => {
    expectRequiresResolved(model, [
      "function:simetra.command_current()",
      "function:simetra.rights_any(text,text)",
      "function:simetra.rights_container(text,text,text,uuid)",
    ])
  })
})

/** Ребра `requires` кожної функції переприв'язування — `expected`, і всі є в моделі. */
function expectRequiresResolved(model: CompiledModel, expected: string[]) {
  const identities = new Set(model.sqlUnits.map((u) => u.identity))
  const functions = model.sqlUnits.filter(
    (u) => u.class === "function" && u.identity.endsWith("_carriers_bnd()")
  )
  expect(functions.length).toBeGreaterThan(0)
  for (const fn of functions) {
    const required = (fn.requires ?? []).map((r) =>
      r.type === "unit" ? r.identity : `${r.type}:${r.schema}.${r.name}`
    )
    expect(required, fn.identity).toEqual(expected)
    for (const identity of required)
      expect(identities.has(identity), identity).toBe(true)
  }
}

// Нескоуплений нащадок: право рівня скоупу — `has_right`, як у політики
// нескоупленого об'єкта.
describe("buildRebindUnits: an unscoped chain", () => {
  let model: CompiledModel
  beforeAll(async () => {
    const result = await compileRights(
      singleTenantRights({
        [COMMENT_FILE]: catalog(uuid(6050), "TaskComment", "task_comment", {
          scope: "none",
          containerBinding: "task",
          attributes: [
            refAttribute(6051, "task", "task_id", {
              kind: "Document",
              name: "Task",
            }),
          ],
        }),
      })
    )
    expectClean(result)
    model = result.model!
  })

  it("checks the descendant in the container or with has_right", () => {
    const side = (row: string) =>
      `(${row}.project_id = ANY (ARRAY(SELECT simetra.rights_container('update', 'task_comment', 'any', NULL))) OR (SELECT simetra.has_right('update', 'task_comment', 'any', NULL)))`
    const fn = model.sqlUnits.find(
      (u) => u.identity === "function:public.task_simetra_carriers_bnd()"
    )
    expect(bodyShape(fn!.sql)).toEqual(
      bodyShape(
        expectedFunction(
          "public.task_simetra_carriers_bnd",
          [
            "DECLARE",
            "  v_action text;",
            "BEGIN",
            "  SELECT c.action INTO v_action FROM simetra.command_current() AS c;",
            "  IF v_action IS NULL THEN",
            "    RETURN NULL;",
            "  END IF;",
            `  IF (${side("OLD")} AND ${side("NEW")}) IS NOT TRUE THEN`,
            "    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'command.forbidden', DETAIL = 'no-right', HINT = 'task_comment';",
            "  END IF;",
            "  RETURN NULL;",
            "END",
          ].join("\n")
        )
      )
    )
    expectRequiresResolved(model, [
      "function:simetra.command_current()",
      "function:simetra.rights_any(text,text)",
      "function:simetra.rights_container(text,text,text,uuid)",
      "function:simetra.has_right(text,text,text,uuid)",
    ])
  })
})
