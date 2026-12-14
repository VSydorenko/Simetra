import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"

// Порядок замків ключів (`docs/architecture/posting.md` «Порядок замків»,
// К3-36): upsert підсумків тригера й слот попередніх замків `post` беруть замки
// в одному порядку, бо це один рендер. Планувальник на розмірах DB-кейса групує
// через `Sort`, тож відсутній `ORDER BY` там не відтворюється; порядок доводить
// текст: кожен upsert має `ORDER BY`, а вираз порядку збігається в обох місцях.

let model: CompiledModel
beforeAll(async () => {
  const { model: compiled, diagnostics } = await compileRights(
    policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer())
  )
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
  model = compiled!
})

interface Upsert {
  target: string
  order: string | undefined
}

/** Upsert-и `INSERT INTO <таблиця> AS x … GROUP BY … ON CONFLICT` у тексті. */
function upserts(sql: string): Upsert[] {
  return [
    ...sql.matchAll(/INSERT INTO ([\w."]+) AS x\b[^;]*?ON CONFLICT/gs),
  ].map((m) => ({
    target: m[1]!,
    order: /GROUP BY [^;]*? ORDER BY (.*?) ON CONFLICT/s.exec(m[0])?.[1],
  }))
}

const unitsWhere = (pattern: RegExp) =>
  model.sqlUnits.filter((u) => pattern.test(u.identity))

describe("order of the key locks in the totals upserts (К3-36)", () => {
  it("the trigger and the pre-lock slot sort by the same expression", () => {
    const trigger = unitsWhere(
      /^function:public\.task_hours_simetra_totals/
    ).flatMap((u) => upserts(u.sql))
    const slot = upserts(
      unitsWhere(/^function:public\.task_report_post_movements\(/)[0]!.sql
    ).filter((u) => u.target.includes("task_hours"))
    expect(trigger.length).toBeGreaterThan(0)
    expect(slot.length).toBeGreaterThan(0)
    for (const u of [...trigger, ...slot])
      expect(u.order, `ORDER BY of the upsert into ${u.target}`).toBeDefined()
    for (const target of new Set(slot.map((u) => u.target))) {
      const orders = new Set(
        [...trigger, ...slot]
          .filter((u) => u.target === target)
          .map((u) => u.order)
      )
      expect([...orders], target).toHaveLength(1)
    }
  })
})
