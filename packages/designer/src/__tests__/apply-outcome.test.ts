import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { promotionRecordHash, type PromotionRecord } from "simetra/compiler"
import {
  REHEARSAL_FORMAT,
  rehearsalFileName,
  serializeRehearsal,
  type ApplyDatabase,
  type PlanArtifact,
  type RehearsalReport,
} from "simetra/schema"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TOOL_PIPELINE } from "./helpers/budget"
import { runTool } from "../cli/command"
import { databaseResource } from "../io/database"
import { renderApply } from "../io/report"
import { createMcpServer } from "../mcp/server"
import type { ApplyData } from "../tools/apply-tools"
import { toolByName } from "../tools/catalog"
import { invoke } from "../tools/invoke"
import { project, useTmpProjects } from "./helpers/catalog"
import { SERVER, writePlan } from "./helpers/plan-file"

/**
 * Обрив з'єднання, після якого й пошук у ledger не вдався: результат
 * `apply` невідомий. Порт виконання підмінено (лише він — інструмент,
 * раннер і обидва адаптери справжні), тож база не потрібна: кожна
 * транзакція губить з'єднання, як обрив на `COMMIT` і знову на пошуку.
 */
const lost = vi.hoisted(() => ({ transactions: 0 }))
vi.mock("../schema-engine", async (importOriginal) => {
  const { ApplyConnectionLost } = await import("simetra/schema")
  const database: ApplyDatabase = {
    statement: () => Promise.reject(new Error("no statement expected")),
    transaction() {
      lost.transactions++
      return Promise.reject(new ApplyConnectionLost("connection lost"))
    },
  }
  return {
    ...(await importOriginal<typeof import("../schema-engine")>()),
    createApplyDatabase: () => database,
  }
})

useTmpProjects()

const ENV = "SIMETRA_DATABASE_URL"
const env = { [ENV]: "postgres://u:p@db.example.test:5432/app" }
const clients: Client[] = []
beforeEach(() => {
  lost.transactions = 0
})
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()))
})

const HEAD =
  /^apply: outcome unknown — check simetra\.ledger for apply id ([0-9a-f-]{36})$/m

// Кожен тест пише план (компіляція й план) і жене apply через інструмент, частина — двічі — бюджет `TOOL_PIPELINE`
describe("apply with an unknown outcome", TOOL_PIPELINE, () => {
  // Канал на кейс, а не три застосування в одному `it`: кожне компілює
  // метадані, і під паралельним `pnpm test` один кейс упирався в таймаут.
  const applyOptions = (dir: string) => ({
    dir,
    readOnly: false,
    allowDatabaseWrite: true,
    dryRun: false,
    confirmed: true,
    channel: "cli" as const,
    database: databaseResource(env, { url: ENV }),
  })

  it("reports the outcome as unknown, never as nothing written", async () => {
    const dir = await project()
    const { file, artifact } = await writePlan(dir)
    const applyOnce = () =>
      invoke(
        toolByName("apply")!,
        { plan: file, planHash: artifact.planHash },
        applyOptions(dir)
      )
    const r = await applyOnce()
    expect(r.ok).toBe(false)
    expect(r.data).toBeUndefined()
    expect(r.diagnostics.map((d) => [d.code, d.params?.outcome])).toEqual([
      ["apply.connection-lost", "unknown"],
    ])
    // Спроба й пошук у ledger; повтору на невідомому результаті немає
    expect(lost.transactions).toBe(2)
    // Кожен виклик — нове застосування зі своїм id
    const again = await applyOnce()
    expect(r.diagnostics[0]!.params?.applyId).toEqual(expect.any(String))
    expect(again.diagnostics[0]!.params?.applyId).not.toBe(
      r.diagnostics[0]!.params?.applyId
    )
  })

  it("the cli reports the unknown outcome with the apply id", async () => {
    const dir = await project()
    const { file, artifact } = await writePlan(dir)
    const cli = await runTool(
      toolByName("apply")!,
      { _: [file, dir], "plan-hash": artifact.planHash, yes: true },
      undefined,
      process.cwd(),
      env
    )
    expect(cli.exitCode).toBe(1)
    expect(cli.stdout).toMatch(HEAD)
    expect(cli.stdout).not.toContain("nothing was written")
  })

  it("mcp reports the unknown outcome with the apply id", async () => {
    const dir = await project()
    const { file, artifact } = await writePlan(dir)
    const server = createMcpServer({
      dir,
      readOnly: false,
      allowDatabaseWrite: true,
      database: databaseResource(env, { url: ENV }),
    })
    const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "test", version: "0.0.0" })
    clients.push(client)
    await server.connect(serverEnd)
    await client.connect(clientEnd)
    const mcp = await client.callTool({
      name: "apply",
      arguments: { plan: file, planHash: artifact.planHash, confirm: true },
    })
    expect(mcp.isError).toBe(true)
    const text = (mcp.content as { text: string }[])[0]!.text
    expect(text).toMatch(HEAD)
    expect(text).not.toContain("nothing was written")
  })

  it("refuses a plan of another format with a rebuild hint, before connecting", async () => {
    const dir = await project()
    const { file, artifact } = await writePlan(dir)
    // Форма першого формату: інший `format` і без полів другого
    const old: Record<string, unknown> = { ...artifact, format: 1 }
    delete old.locks
    delete old.preamble
    await writeFile(join(dirname(dir), file), JSON.stringify(old))
    const r = await invoke(
      toolByName("apply")!,
      { plan: file, planHash: artifact.planHash },
      {
        dir,
        readOnly: false,
        allowDatabaseWrite: true,
        dryRun: false,
        confirmed: true,
        channel: "cli",
        database: databaseResource(env, { url: ENV }),
      }
    )
    expect(r.ok).toBe(false)
    expect(r.diagnostics.map((d) => [d.code, d.params?.found])).toEqual([
      ["apply.plan-format", 1],
    ])
    expect(r.diagnostics[0]!.message).toMatch(/rebuild the plan/)
    expect(lost.transactions).toBe(0)
  })

  describe("a plan with a promotion", () => {
    /** Промоція однієї таблиці `app.t → app.u`. */
    const RECORD: PromotionRecord = {
      format: 2,
      base: "0".repeat(64),
      result: "1".repeat(64),
      objectId: "00000000-0000-4000-8000-000000000001",
      kind: "Catalog",
      tables: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          schema: "app",
          from: "t",
          to: "u",
        },
      ],
      columns: [],
      typeChanges: [],
      dataSteps: [],
      retired: [],
      relaxed: [],
      tightened: [],
      rowLevelSecurity: [],
      deleteSemantics: [],
      conversions: [],
      movedUnits: [],
      rewrittenUnits: [],
      contractChanges: [],
    }
    const section = async (): Promise<
      NonNullable<PlanArtifact["promotion"]>
    > => ({
      recordHash: await promotionRecordHash(RECORD),
      record: RECORD,
      preservation: [
        {
          before: { schema: "app", table: "t" },
          after: { schema: "app", table: "u" },
          key: { before: "id", after: "id" },
          columns: [],
        },
      ],
      columns: [],
      canonicalNames: [],
      conversions: [],
      data: [],
    })

    /**
     * `apply` плану з промоцією; `report` — вміст файлу звіту поруч із
     * планом (функція — від артефакту) або тека на його місці, без нього
     * файлу немає.
     */
    const apply = async (
      o: {
        allow?: string[]
        copyUrlEnv?: string
        report?: ((artifact: PlanArtifact) => string) | "directory"
      } = {}
    ) => {
      const dir = await project()
      const { file, artifact } = await writePlan(dir, await section(), [
        { token: "access:app.party", summary: ["simetra_anon"] },
      ])
      const path = join(
        dirname(dir),
        "plans",
        rehearsalFileName(artifact.fromHash, artifact.toHash)
      )
      if (o.report === "directory") await mkdir(path)
      else if (o.report !== undefined) await writeFile(path, o.report(artifact))
      return invoke(
        toolByName("apply")!,
        {
          plan: file,
          planHash: artifact.planHash,
          ...(o.allow === undefined ? {} : { allow: o.allow }),
          ...(o.copyUrlEnv === undefined
            ? {}
            : { copyUrlEnv: o.copyUrlEnv, rehearse: true }),
        },
        {
          dir,
          readOnly: false,
          allowDatabaseWrite: true,
          dryRun: false,
          confirmed: true,
          channel: "cli",
          database: databaseResource(env, { url: ENV }),
        }
      )
    }

    /** Чинний звіт репетиції цього плану. */
    const reportOf = (
      artifact: PlanArtifact,
      over: Partial<RehearsalReport> = {}
    ): string =>
      serializeRehearsal({
        format: REHEARSAL_FORMAT,
        planHash: artifact.planHash,
        server: SERVER,
        ledgerHead: null,
        rows: [{ schema: "app", table: "t", rows: 1 }],
        durations: { phases: [], steps: [], longestStatementMs: 1, stopMs: 0 },
        losses: [],
        data: [],
        backfills: [],
        preservation: [{ schema: "app", table: "t", rows: 1 }],
        plpgsqlCheck: "skipped",
        triggers: [],
        lockFootprint: [],
        ...over,
      })

    const allow = ["access:app.party"]

    it("asks for the permission items of the plan", async () => {
      const r = await apply()
      expect(r.diagnostics.map((d) => [d.code, d.params?.items])).toEqual([
        ["apply.permission-required", "access:app.party"],
      ])
      expect(lost.transactions).toBe(0)
    })

    it("refuses it without a rehearsal report before any transaction", async () => {
      const r = await apply({ allow })
      expect(r.ok).toBe(false)
      expect(r.diagnostics.map((d) => d.code)).toEqual([
        "apply.rehearsal-required",
      ])
      expect(lost.transactions).toBe(0)
    })

    it("takes a directory at the report path for a missing report", async () => {
      // Як `readPlanFile`: EISDIR — те саме, що файлу немає, а не сирий виняток
      const r = await apply({ allow, report: "directory" })
      expect(r.refusal).toBeUndefined()
      expect(r.diagnostics.map((d) => d.code)).toEqual([
        "apply.rehearsal-required",
      ])
      expect(lost.transactions).toBe(0)
    })

    it.each([
      ["plan", (a: PlanArtifact) => reportOf(a, { planHash: "f".repeat(64) })],
      [
        "format",
        (a: PlanArtifact) =>
          JSON.stringify({
            ...JSON.parse(reportOf(a)),
            format: REHEARSAL_FORMAT + 1,
          }),
      ],
      [
        "server",
        (a: PlanArtifact) =>
          reportOf(a, { server: { ...SERVER, collate: "uk-UA" } }),
      ],
      // Файл переписано, `planHash` той самий: без
      // рядків звіт оминув би гейт порожньої копії
      ["tables", (a: PlanArtifact) => reportOf(a, { rows: [] })],
    ] as const)(
      "refuses a stale report (%s) before any transaction",
      async (reason, report) => {
        const r = await apply({ allow, report })
        expect(r.ok).toBe(false)
        expect(r.diagnostics.map((d) => [d.code, d.params?.reason])).toEqual([
          ["apply.rehearsal-stale", reason],
        ])
        expect(lost.transactions).toBe(0)
      }
    )

    it("refuses a broken report file as a usage error", async () => {
      const r = await apply({ allow, report: () => "{" })
      expect(r.refusal?.reason).toBe("refused")
      expect(r.refusal?.message).toContain("is not a rehearsal report")
      expect(lost.transactions).toBe(0)
    })

    // Мовчки проігнорована адреса пустила б репетицію на саму ціль
    it("refuses the address of a copy for a plan without a table group", async () => {
      const r = await apply({ allow, copyUrlEnv: "MY_COPY" })
      expect(r.refusal?.message).toContain("moves a table group")
      expect(lost.transactions).toBe(0)
    })

    it("does not repeat an address given instead of the name of its variable", async () => {
      const r = await apply({
        allow,
        copyUrlEnv: "postgres://u:hidden@host/db",
      })
      expect(r.refusal?.message).toContain("takes the name of an environment")
      expect(r.refusal?.message).not.toContain("hidden")
      expect(lost.transactions).toBe(0)
    })

    it("goes to the target with a valid report", async () => {
      // Порт губить з'єднання: до транзакції дійшло — звіт пройшов гейти
      const r = await apply({ allow, report: (a) => reportOf(a) })
      expect(r.diagnostics.map((d) => d.code)).toEqual([
        "apply.connection-lost",
      ])
      expect(lost.transactions).toBeGreaterThan(0)
    })
  })
})

describe("the row findings of a group rehearsal as text", () => {
  const finding = {
    kind: "unfit" as const,
    schema: "app",
    table: "items",
    columns: ["price"],
    rows: 25,
    examples: [{ key: { id: "1" }, was: { price: "abc" } }],
    query: null,
  }
  const render = (
    rows: Partial<NonNullable<ApplyData["rows"]>>,
    channel: "cli" | "mcp" = "cli"
  ) =>
    renderApply(
      {
        status: "refused",
        attempts: 1,
        report: null,
        backfills: [],
        hostCompatibility: { status: "compatible" },
        rows: {
          checked: 1,
          notChecked: [],
          findings: [],
          info: [],
          settings: [{ name: "search_path", value: "pg_catalog" }],
          allow: [],
          ...rows,
        },
      },
      [],
      "",
      channel
    )

  // Значення пишуть користувачі старого застосунку: сирий C1 чи знак
  // напрямку керував би терміналом
  it("escapes every control character of a key and a value", () => {
    const controls = [
      0x1b, 0x7f, 0x85, 0x9b, 0x061c, 0x200e, 0x2028, 0x2029, 0x202e, 0x2066,
    ].map((c) => String.fromCharCode(c))
    const text = render({
      findings: [
        {
          ...finding,
          examples: [
            {
              key: { id: `k${controls.join("")}` },
              was: { price: `v${controls.join("")}` },
            },
          ],
        },
      ],
    })
    for (const control of controls) expect(text).not.toContain(control)
    expect(text.match(/\\u009b/g)).toHaveLength(2)
    expect(text.match(/\\u202e/g)).toHaveLength(2)
  })

  it("promises no query and prints no settings when there is none", () => {
    const text = render({ findings: [finding] })
    expect(text).toContain("1 of 25 rows shown; there is no query")
    expect(text).not.toContain("the query for all of them")
    expect(text).not.toContain("set_config")
  })

  it("prints the information after the findings, in units a person knows, and asks for nothing", () => {
    const info = {
      schema: "app",
      table: "items",
      examples: [{ key: { id: "1" }, was: { qty: "3" } }],
      query: "SELECT the rest",
    }
    const all = [
      { ...info, kind: "changed" as const, columns: ["qty"], rows: 1 },
      { ...info, kind: "unnumbered" as const, columns: ["code"], rows: 5 },
      {
        ...info,
        kind: "renumbered" as const,
        table: "item_rows",
        columns: ["line_number"],
        owner: "Document Order",
        rows: 12,
      },
      {
        ...info,
        kind: "changed" as const,
        columns: ["at"],
        rows: { failed: "42883" },
        examples: [],
      },
    ]
    const clean = render({ info: all })
    expect(clean).toContain("row findings: none")
    expect(clean).not.toContain("apply needs these permissions")
    expect(clean).toContain("for information (4)")
    expect(clean).toContain("5 row(s) without a number")
    expect(clean).toContain(
      "in 12 record(s) of Document Order the lines get new numbers"
    )
    expect(clean).toContain("1 of 12 records shown; the query for all of them")
    expect(clean).toContain("not counted, the query failed with SQLSTATE 42883")
    expect(clean.match(/set_config/g)).toHaveLength(1)
    const both = render({ info: all, findings: [finding] })
    expect(both.indexOf("row findings (1)")).toBeLessThan(
      both.indexOf("for information")
    )
    expect(render({})).not.toContain("for information")
  })

  it("says nothing was checked rather than no findings when every table is empty", () => {
    const notChecked = [{ schema: "app", table: "items" }]
    const empty = render({ checked: 0, notChecked })
    expect(empty).toContain("not checked: app.items")
    expect(empty).not.toContain("row findings")
    expect(render({ checked: 1, notChecked })).toContain(
      "row findings: none in the checked tables"
    )
  })

  it("offers the MCP list instead of --allow for a name with a comma", () => {
    const allow = ['loss:app."a,b".price']
    const text = render({ allow })
    expect(text).toContain(`allow: ${JSON.stringify(allow)}`)
    expect(text).toContain("--allow splits on commas")
    expect(text).not.toContain("--allow '")
  })
})
