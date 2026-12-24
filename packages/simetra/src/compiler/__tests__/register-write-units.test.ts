import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { REGISTER_WRITE_LOCK_SPACE } from "../register-write-units"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { kitchenSink } from "./fixtures/kitchen-sink"
import {
  periodicRegister,
  policyDomain,
  singletonRegisters,
  writableRegister,
  writeRoles,
} from "./fixtures/rights"

let model: CompiledModel
let plpgsql: PlpgsqlParser
beforeAll(async () => {
  plpgsql = await loadPlpgsqlParser()
  model = (
    await compile(
      policyDomain(
        writeRoles(),
        writableRegister(),
        periodicRegister(),
        singletonRegisters()
      )
    )
  ).model!
}, 60_000)

const kernels = (m: CompiledModel) =>
  m.sqlUnits
    .map((u) => u.identity)
    .filter((i) => /^function:.*_write\(/.test(i))

const statementsOf = (table: string) => {
  const parsed = plpgsql(
    model.sqlUnits.find((u) =>
      u.identity.startsWith(`function:public.${table}_write(`)
    )!.sql
  )
  if (!parsed.ok || parsed.fn === undefined) throw new Error(table)
  return parsed.fn.statements
}

describe("buildRegisterWriteUnits", () => {
  // Нескоуплений одинак, одинак скоупу, лише виміри, поліморфний вимір і період.
  it("gives every independent register its kernel and no kernel of an object", () => {
    expect(kernels(model)).toEqual(
      [
        "global_banner",
        "member_region",
        "org_banner",
        "region_notes",
        "subject_price",
      ].map((t) => `function:public.${t}_write(jsonb,jsonb,jsonb,text)`)
    )
    expect(
      model.sqlUnits
        .map((u) => u.identity)
        .filter((i) =>
          /^function:public\.(\w+_banner|member_region|region_notes|subject_price)_(save|mark_deletion|delete|create_root)\(/.test(
            i
          )
        )
    ).toEqual([])
  })

  it("gives none to a subordinate register", async () => {
    const sink = (await compile(kitchenSink())).model!
    expect(
      sink.objects.some(
        (o) =>
          o.kind === "InformationRegister" &&
          (o.data as { writeMode: string }).writeMode === "RecorderSubordinate"
      )
    ).toBe(true)
    expect(kernels(sink)).toEqual([])
  })

  it("lets only the command role execute the kernel", () => {
    expect(
      model.sqlUnits
        .map((u) => u.identity)
        .filter((i) =>
          i.startsWith("grant:grant:function:public.subject_price_")
        )
        .filter((i) => i.includes("_write("))
    ).toEqual([
      "grant:grant:function:public.subject_price_write(jsonb,jsonb,jsonb,text):simetra_command:execute",
    ])
  })

  it("refuses outside READ COMMITTED before anything else", () => {
    const [first, second] = statementsOf("subject_price").filter(
      (s) => s.type === "if" || s.type === "raise"
    )
    expect(first!.expressions[0]!.query).toBe(
      "current_setting('transaction_isolation') <> 'read committed'"
    )
    expect(second!.expressions.map((e) => e.query)).toEqual([
      "'0A000'",
      "'register-write.isolation'",
    ])
  })

  it("reads the set only after the lock of the set", () => {
    const queries = statementsOf("subject_price").flatMap((s) =>
      s.expressions.map((e) => e.query)
    )
    const lock = queries.findIndex((text) =>
      text.includes(`pg_advisory_xact_lock(${REGISTER_WRITE_LOCK_SPACE},`)
    )
    const reads = queries.flatMap((text, i) =>
      text.includes("public.subject_price r") ? [i] : []
    )
    expect(lock).toBeGreaterThan(0)
    expect(reads.length).toBeGreaterThan(0)
    expect(Math.min(...reads)).toBeGreaterThan(lock)
  })
})
