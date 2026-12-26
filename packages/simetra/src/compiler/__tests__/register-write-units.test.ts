import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { REGISTER_WRITE_LOCK_SPACE } from "../register-write-units"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { kitchenSink } from "./fixtures/kitchen-sink"
import {
  SUBJECT_PRICE_FILE,
  periodicRegister,
  policyDomain,
  singletonRegisters,
  writableRegister,
  writeRoles,
} from "./fixtures/rights"
import { uuid } from "./helpers"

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

const kernelOf = (table: string) =>
  model.sqlUnits.find((u) =>
    u.identity.startsWith(`function:public.${table}_write(`)
  )!.sql

const statementsOf = (table: string) => {
  const parsed = plpgsql(kernelOf(table))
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

  // `1.0` і `1.00` — один ключ, а текст, з якого береться хеш, різний.
  it("locks equal numbers of different scale as one set", async () => {
    const files = policyDomain(writeRoles(), periodicRegister(), {
      [SUBJECT_PRICE_FILE]: {
        dimensions: [
          {
            id: uuid(9920),
            name: "volume",
            physicalName: "volume",
            type: "Numeric",
          },
        ],
      },
    })
    const numeric = (await compile(files)).model!
    expect(
      numeric.sqlUnits.find((u) =>
        u.identity.startsWith("function:public.subject_price_write(")
      )!.sql
    ).toContain(
      "v_filter.org_id, $1 ? 'org_id', trim_scale(v_filter.volume), $1 ? 'volume', v_filter.period, $1 ? 'period')::text)"
    )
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

  // Суд до замка не бачить права, відкликаного під час чекання на замок, а суд
  // між замком і читанням — відкликаного між ними: замок набору його не
  // спиняє. DB-кейс чекає на замку й другого не розрізняє.
  it("judges the right to write again right after a replace reads the set", () => {
    const statements = statementsOf("subject_price")
    const texts = statements.map((s) => s.expressions[0]?.query ?? "")
    const lock = texts.findIndex((text) =>
      text.includes(`pg_advisory_xact_lock(${REGISTER_WRITE_LOCK_SPACE},`)
    )
    const read = texts.findIndex(
      (text, i) => i > lock && text.includes("public.subject_price r")
    )
    expect(lock).toBeGreaterThan(0)
    expect(read).toBeGreaterThan(lock)
    // Межа тенанта, тоді право: кожен суд — `IF` з відмовою за ним
    const judges = [read + 1, read + 3]
    for (const at of judges) {
      expect(statements[at]!.type).toBe("if")
      expect(texts[at]).toMatch(/IS NOT TRUE$/)
      expect(statements[at + 1]!.expressions.map((e) => e.query)).toContain(
        "'no-right'"
      )
      // Той самий суд, що й до замка: там він відмовляє без черги на замок
      expect(texts.slice(0, lock)).toContain(texts[at])
    }
    expect(texts[judges[0]!]).toContain("v_filter.org_id = ANY")
  })

  // Елемент масиву за індексом Postgres шукає від початку, тож набір ішов би
  // за квадратом: у запиті масив розкриває лише `unnest`.
  it("never reads an array by index inside a query", () => {
    for (const table of ["subject_price", "org_banner", "global_banner"]) {
      const sql = kernelOf(table)
      expect(sql).toMatch(/unnest\(shell\.v_rows\)/)
      expect(sql).not.toContain("generate_subscripts")
      expect(sql).not.toMatch(/shell\.v_\w+\s*\[/)
    }
  })

  // Умова — одна на весь набір, тож сигнал не залежить від числа записів.
  it("signals once, after the write and outside its exception block", () => {
    const sql = kernelOf("subject_price")
    const calls = [...sql.matchAll(/simetra\.signal_invalidate\(/g)]
    expect(calls).toHaveLength(1)
    expect(calls[0]!.index).toBeGreaterThan(
      sql.indexOf("EXCEPTION WHEN unique_violation")
    )
    expect(calls[0]!.index).toBeGreaterThan(sql.lastIndexOf("RAISE;"))
  })

  it("requires the unit of the signal function", () => {
    for (const table of ["subject_price", "global_banner"])
      expect(
        model.sqlUnits.find((u) =>
          u.identity.startsWith(`function:public.${table}_write(`)
        )!.requires
      ).toContainEqual({
        type: "unit",
        identity: "function:simetra.signal_invalidate(uuid,uuid,uuid)",
      })
  })

  // Повтор лікує лише гонку за ключем: у одинака ключ — сам первинний.
  it.each([
    [
      "subject_price",
      "subject_price_org_id_region_id_subject_type_subject_id_peri_key",
    ],
    ["member_region", "member_region_org_id_member_id_region_id_key"],
    ["org_banner", "org_banner_pkey"],
    ["global_banner", "global_banner_pkey"],
  ])("retries only the key constraint of %s", (table, constraint) => {
    const names = [
      ...kernelOf(table).matchAll(/v_constraint = '([^']+)'/g),
    ].map((m) => m[1])
    expect(names).toEqual([constraint])
  })
})
