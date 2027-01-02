import { existsSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { runCommand } from "citty"
import pg from "pg"
import { afterEach, describe, expect, it, vi } from "vitest"
import { TOOL_PIPELINE } from "./helpers/budget"
import { LINE, LINE_FILE, markParty, markProject } from "./helpers/mark-project"
import { commandByName, runTool, toCliArgs, toolCommand } from "../cli/command"
import { cliInput } from "../cli/input"
import { renderResult } from "../cli/render"
import type {
  ApplyData,
  PlanData,
  UnchangedPlanData,
} from "../tools/apply-tools"
import { TOOLS, toolByName, type Tool } from "../tools/catalog"
import { TOOL_NAMES } from "../tools/types"
import {
  addAdoptedTag,
  project,
  snapshotOf,
  TAG_FILE,
  tagMapping,
  useTmpProjects,
} from "./helpers/catalog"

useTmpProjects()

const noStdin = async (): Promise<string> => {
  throw new Error("stdin must not be read")
}
const tool = (name: string) => toolByName(name)!
/** Недекларована definer-функція: помилка лише класу ремонту. */
const RPC_SQL = "sql/app/rpc.sql"
const RPC_DEFINER =
  "CREATE FUNCTION app.rpc() RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT 1 $$;\n"
const scratch = { kind: "Catalog", name: "Scratch", data: { scope: "none" } }
const scratchTarget = { target: { kind: "Catalog", name: "Scratch" } }

async function withScratch(): Promise<string> {
  const dir = await project()
  const r = await runTool(tool("create"), {
    _: [JSON.stringify(scratch), dir],
  })
  expect(r.exitCode).toBe(0)
  return dir
}

// Команди через адаптер CLI: мутація й компіляція результату — бюджет `TOOL_PIPELINE`
describe("cli adapter", TOOL_PIPELINE, () => {
  it("has a subcommand for every catalog tool", () => {
    expect(TOOLS.map((t) => t.name)).toEqual([...TOOL_NAMES])
    for (const name of TOOL_NAMES) {
      expect(commandByName(name).meta).toMatchObject({ name })
    }
  })

  it("tells <schema>.<function> from <Kind>.<Name> by form", async () => {
    const { input } = await cliInput(
      tool("explain"),
      { _: ["app.post_order"] },
      noStdin
    )
    expect(tool("explain").input.parse(input)).toEqual({
      function: { schema: "app", name: "post_order" },
    })
  })

  it("maps explain args onto the catalog input", async () => {
    const { input, dirs } = await cliInput(
      tool("explain"),
      { _: ["Catalog.Products"] },
      noStdin
    )
    expect(tool("explain").input.parse(input)).toEqual({
      kind: "Catalog",
      name: "Products",
    })
    expect(dirs).toEqual(["./metadata"])
  })

  it("reads mutation input from a positional, --input and stdin alike", async () => {
    const json = JSON.stringify(scratchTarget)
    const stdin = async () => json
    const t = tool("delete")
    const a = await cliInput(t, { _: [json, "d"] }, noStdin)
    const b = await cliInput(t, { _: ["d"], input: json }, noStdin)
    const c = await cliInput(t, { _: ["-", "d"] }, stdin)
    expect(a).toEqual({ input: scratchTarget, dirs: ["d"] })
    expect(b).toEqual(a)
    expect(c).toEqual(a)
  })

  it("--dry-run exists only on write tools and --yes only on destructive ones", () => {
    for (const t of TOOLS) {
      const args = toolCommand(t).args ?? {}
      expect("dry-run" in args).toBe(t.files === "write")
      expect("yes" in args).toBe(t.destructive)
    }
  })

  it("declares --full-database-errors on every data tool, read and write, and passes it on", () => {
    for (const t of TOOLS)
      expect(
        "full-database-errors" in (toolCommand(t).args ?? {}),
        t.name
      ).toBe(t.data !== "none")
    // Неперенесений прапорець citty мовчки загубив би
    expect(
      toCliArgs({ _: [], "full-database-errors": true })["full-database-errors"]
    ).toBe(true)
  })

  it("writes are on by default and delete still needs --yes", async () => {
    const dir = await withScratch()
    const file = join(dir, "catalogs/Scratch/Scratch.meta.json")
    expect(existsSync(file)).toBe(true)
    const unconfirmed = await runTool(tool("delete"), {
      _: [JSON.stringify(scratchTarget), dir],
    })
    expect(unconfirmed.exitCode).toBe(2)
    expect(existsSync(file)).toBe(true)
  })

  it("invalid input exits 2 with the zod path", async () => {
    const dir = await project()
    const r = await runTool(tool("rename"), {
      _: ['{"target":{"kind":"Nope","name":"X"},"newName":"Y"}', dir],
    })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("target.kind")
  })

  it("malformed JSON exits 2", async () => {
    const dir = await project()
    const r = await runTool(tool("rename"), { _: ["{ x", dir] })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("not valid JSON")
  })

  it("create works from --input and lands on disk", async () => {
    const dir = await project()
    const r = await runTool(tool("create"), {
      _: [dir],
      input: JSON.stringify(scratch),
    })
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain("written")
    expect(existsSync(join(dir, "catalogs/Scratch/Scratch.meta.json"))).toBe(
      true
    )
  })

  // Режим `repair` (спека декларацій функцій §5.1): результат з помилками
  // лише класу ремонту записано, а код виходу ненульовий — тека ще не чиста.
  it("create into a folder with repair-class errors only writes and exits 1", async () => {
    const dir = await project()
    await writeFile(join(dir, RPC_SQL), RPC_DEFINER)
    const r = await runTool(tool("create"), {
      _: [JSON.stringify(scratch), dir],
    })
    expect(r.exitCode).toBe(1)
    expect(r.stdout).toContain("sql.definer-caller-unchecked")
    expect(r.stdout).not.toContain("nothing written")
    expect(existsSync(join(dir, "catalogs/Scratch/Scratch.meta.json"))).toBe(
      true
    )
  })

  // Перегляд того самого результату: прийнятий режимом `repair`, він
  // показується як «записав би», а не «нічого не записано»
  it("create --dry-run into a folder with repair-class errors only says it would write", async () => {
    const dir = await project()
    await writeFile(join(dir, RPC_SQL), RPC_DEFINER)
    const r = await runTool(tool("create"), {
      _: [JSON.stringify(scratch), dir],
      "dry-run": true,
    })
    expect(r.exitCode).toBe(1)
    expect(r.stdout).toContain(
      "would write: the result keeps only repair-class errors the directory already had"
    )
    expect(r.stdout).not.toContain("nothing written")
    expect(existsSync(join(dir, "catalogs/Scratch/Scratch.meta.json"))).toBe(
      false
    )
  })

  it("create --dry-run --format json into a folder with repair-class errors only carries wouldWrite", async () => {
    const dir = await project()
    await writeFile(join(dir, RPC_SQL), RPC_DEFINER)
    const r = await runTool(tool("create"), {
      _: [JSON.stringify(scratch), dir],
      "dry-run": true,
      format: "json",
    })
    expect(JSON.parse(r.stdout)).toMatchObject({
      ok: false,
      written: false,
      wouldWrite: true,
    })
  })

  it("delete without --yes changes nothing and exits 2", async () => {
    const dir = await withScratch()
    const before = await snapshotOf(dir)
    const r = await runTool(tool("delete"), {
      _: [JSON.stringify(scratchTarget), dir],
    })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("Nothing changed")
    expect(await snapshotOf(dir)).toEqual(before)
  })

  it("delete --dry-run without --yes previews and changes nothing", async () => {
    const dir = await withScratch()
    const before = await snapshotOf(dir)
    const r = await runTool(tool("delete"), {
      _: [JSON.stringify(scratchTarget), dir],
      "dry-run": true,
    })
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain("would delete")
    expect(await snapshotOf(dir)).toEqual(before)
  })

  it("delete with --yes deletes an unreferenced object", async () => {
    const dir = await withScratch()
    const r = await runTool(tool("delete"), {
      _: [JSON.stringify(scratchTarget), dir],
      yes: true,
    })
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain("deleted")
    expect(existsSync(join(dir, "catalogs/Scratch/Scratch.meta.json"))).toBe(
      false
    )
  })

  it("delete of a referenced object exits 1 and lists the references", async () => {
    const dir = await project()
    const before = await snapshotOf(dir)
    const r = await runTool(tool("delete"), {
      _: ['{"target":{"kind":"Catalog","name":"Currency"}}', dir],
      yes: true,
    })
    expect(r.exitCode).toBe(1)
    expect(r.stdout).toContain("operation.delete-referenced")
    expect(r.stdout).toContain("catalogs/Contract/Contract.meta.json")
    expect(await snapshotOf(dir)).toEqual(before)
  })

  it("a bad explain target exits 2", async () => {
    const r = await runTool(tool("explain"), { _: ["Nope"] })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("<Kind>.<Name>")
  })

  it("--out needs an existing parent directory", async () => {
    const dir = await project()
    const out = join(dir, "no/such/parent/out")
    const r = await runTool(tool("compile"), { _: [dir], out })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("--out")
    expect(existsSync(join(dir, "no"))).toBe(false)
  })

  it("--out pointing at a file exits 2", async () => {
    const dir = await project()
    const out = join(dir, "catalogs/Currency/Currency.meta.json")
    const r = await runTool(tool("compile"), { _: [dir], out })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("not a directory")
  })

  it("maps introspect and diff flags onto the catalog input", async () => {
    expect(
      await cliInput(
        tool("introspect"),
        {
          _: ["meta/"],
          schemas: "app, reports",
          "project-name": "Shop",
          "attribute-case": "snake_case",
        },
        noStdin
      )
    ).toEqual({
      input: {
        schemas: ["app", "reports"],
        project: {
          name: "Shop",
          attributeCase: "snake_case",
        },
      },
      dirs: ["meta"],
    })
    expect(await cliInput(tool("introspect"), { _: [] }, noStdin)).toEqual({
      input: {},
      dirs: ["./metadata"],
    })
    expect(
      await cliInput(
        tool("diff"),
        { _: [], tables: "app.orders,lines" },
        noStdin
      )
    ).toEqual({
      input: { tables: ["app.orders", "lines"] },
      dirs: ["./metadata"],
    })
    await expect(
      cliInput(tool("diff"), { _: [], tables: "a,,b" }, noStdin)
    ).rejects.toThrow("--tables expects a comma-separated list")
    // `simetra roles` — без JSON: єдиний вхід — прапорець паролів розробника
    expect(await cliInput(tool("roles"), { _: [] }, noStdin)).toEqual({
      input: {},
      dirs: ["./metadata"],
    })
    expect(
      await cliInput(
        tool("roles"),
        { _: ["meta"], "dev-passwords": true },
        noStdin
      )
    ).toEqual({ input: { devPasswords: true }, dirs: ["meta"] })
  })

  it("declares --dev-passwords on roles only and passes it on", () => {
    for (const t of TOOLS)
      expect("dev-passwords" in (toolCommand(t).args ?? {}), t.name).toBe(
        t.name === "roles"
      )
    // Неперенесений прапорець citty мовчки загубив би
    expect(toCliArgs({ _: [], "dev-passwords": true })["dev-passwords"]).toBe(
      true
    )
  })

  // Середовище запуску доходить до інструмента: без нього `roles` назвав би
  // всі змінні відсутніми. Ціль віддалена — відмова до будь-якого з'єднання
  it("passes the launch environment to roles --dev-passwords", async () => {
    const dir = await project()
    const r = await runTool(
      tool("roles"),
      { _: [dir], "dev-passwords": true, format: "json" },
      noStdin,
      process.cwd(),
      {
        SIMETRA_DATABASE_URL: "postgres://su:pw@db.example.com:5432/app",
        SIMETRA_OWNER_DEV_PASSWORD: "x",
        SIMETRA_AUTH_DEV_PASSWORD: "x",
        SIMETRA_RUNTIME_DEV_PASSWORD: "x",
        SIMETRA_SIGNALS_DEV_PASSWORD: "x",
      }
    )
    expect(r.exitCode).toBe(1)
    const out = JSON.parse(r.stdout) as { diagnostics: { code: string }[] }
    expect(out.diagnostics.map((d) => d.code)).toEqual([
      "roles.dev-passwords-remote",
    ])
  })

  it("database flags exist only on database tools", () => {
    for (const t of TOOLS) {
      const args = toolCommand(t).args ?? {}
      const db = t.database !== "none"
      expect("database-url-env" in args, t.name).toBe(db)
    }
  })

  it("a database tool without a connection exits 2 naming the chosen variable", async () => {
    const dir = await project()
    const r = await runTool(
      tool("diff"),
      { _: [dir], "database-url-env": "APP_DB" },
      noStdin,
      process.cwd(),
      { SIMETRA_DATABASE_URL: "postgres://u:p@h/db" }
    )
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("APP_DB")
    expect(r.stderr).not.toContain("SIMETRA_DATABASE_URL")
    expect(r.stderr).not.toMatch(/restart/i)
  })

  it("a tool without the database never reads the environment", async () => {
    const dir = await project()
    const env = new Proxy({} as NodeJS.ProcessEnv, {
      get: () => {
        throw new Error("the environment must not be read")
      },
    })
    const r = await runTool(
      tool("compile"),
      { _: [dir] },
      noStdin,
      process.cwd(),
      env
    )
    expect(r.exitCode).toBe(0)
  })

  it("promote reads the mapping from stdin, writes and prints the record summary", async () => {
    const dir = await project()
    await addAdoptedTag(dir)
    const r = await runTool(tool("promote"), { _: ["-", dir] }, async () =>
      JSON.stringify(tagMapping)
    )
    expect(r.exitCode).toBe(0)
    expect(existsSync(join(dir, TAG_FILE))).toBe(false)
    expect(existsSync(join(dir, "catalogs/Tag/Tag.meta.json"))).toBe(true)
    expect(r.stdout).toContain("written")
    expect(r.stdout).toMatch(/^promoted \S+ into Catalog$/m)
  })

  it("promote --dry-run says the summary would promote", async () => {
    const dir = await project()
    await addAdoptedTag(dir)
    const before = await snapshotOf(dir)
    const r = await runTool(tool("promote"), {
      _: [JSON.stringify(tagMapping), dir],
      "dry-run": true,
    })
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain("would write")
    expect(r.stdout).toMatch(/^would promote \S+ into Catalog$/m)
    expect(r.stdout).not.toMatch(/^promoted /m)
    expect(await snapshotOf(dir)).toEqual(before)
  })

  it("promote --format json carries the record", async () => {
    const dir = await project()
    await addAdoptedTag(dir)
    const before = await snapshotOf(dir)
    const r = await runTool(tool("promote"), {
      _: [JSON.stringify(tagMapping), dir],
      "dry-run": true,
      format: "json",
    })
    expect(r.exitCode).toBe(0)
    const out = JSON.parse(r.stdout) as {
      written: boolean
      record: { kind: string; tables: unknown[] }
    }
    expect(out.written).toBe(false)
    expect(out.record.kind).toBe("Catalog")
    expect(out.record.tables.length).toBeGreaterThan(0)
    expect(await snapshotOf(dir)).toEqual(before)
  })

  describe("plan and apply", () => {
    const hash = "b".repeat(64)
    const env = { SIMETRA_DATABASE_URL: "postgres://u:p@db.example.test/app" }
    const REPORT = "plans/initial-0123456789ab.rehearsal.json"
    const NO_ORPHANS = { roles: [], assignments: [], deltas: [] }

    it("plan takes its directory as a positional, not JSON", async () => {
      expect(await cliInput(tool("plan"), { _: ["meta/"] }, noStdin)).toEqual({
        input: {},
        dirs: ["meta"],
      })
      expect(await cliInput(tool("plan"), { _: [] }, noStdin)).toEqual({
        input: {},
        dirs: ["./metadata"],
      })
    })

    it("maps apply flags onto the catalog input", async () => {
      expect(
        await cliInput(
          tool("apply"),
          {
            // Тим самим шляхом, що й команда: забута назва зникла б мовчки
            ...toCliArgs({ _: [], rehearse: true, "copy-url-env": "MY_COPY" }),
            _: ["plans/initial-0123456789ab.plan.json", "meta"],
            "plan-hash": hash,
            allow: "drift,s2",
            "lock-timeout-ms": "5000",
            "statement-timeout-ms": "60000",
          },
          noStdin
        )
      ).toEqual({
        input: {
          plan: "plans/initial-0123456789ab.plan.json",
          planHash: hash,
          allow: ["drift", "s2"],
          rehearse: true,
          copyUrlEnv: "MY_COPY",
          lockTimeoutMs: 5000,
          statementTimeoutMs: 60000,
        },
        dirs: ["meta"],
      })
      await expect(
        cliInput(tool("apply"), { _: [], "plan-hash": hash }, noStdin)
      ).rejects.toThrow("apply needs the plan file")
    })

    it("refuses a name with a comma in --allow and points to the MCP list", async () => {
      const run = async (allow: string) =>
        runTool(
          tool("apply"),
          {
            _: ["plans/initial-0123456789ab.plan.json", await project()],
            "plan-hash": hash,
            allow,
            yes: true,
          },
          noStdin,
          process.cwd(),
          env
        )
      const cut = await run('s1,update:app.items."fk (a,b)"')
      expect(cut.exitCode).toBe(2)
      expect(cut.stderr).toContain('update:app.items."fk (a')
      expect(cut.stderr).toContain("splits its value on commas")
      expect(cut.stderr).toContain("allow as a list through MCP")
      // Лапки без коми розрізу не дають: до відмови через файл плану
      const whole = await run('update:app."odd ""name""".fk')
      expect(whole.stderr).not.toContain("on commas")
      expect(whole.stderr).toContain("Plan file not found")
    })

    it("an allow item that is neither a step id nor drift is an input error", async () => {
      const r = await runTool(
        tool("apply"),
        {
          _: ["plans/initial-0123456789ab.plan.json", await project()],
          "plan-hash": hash,
          allow: "drifts",
          yes: true,
        },
        noStdin,
        process.cwd(),
        env
      )
      expect(r.exitCode).toBe(2)
      expect(r.stderr).toContain("allow")
    })

    it("apply without --yes exits 2 and connects nowhere", async () => {
      const r = await runTool(
        tool("apply"),
        {
          _: ["plans/initial-0123456789ab.plan.json", await project()],
          "plan-hash": hash,
        },
        noStdin,
        process.cwd(),
        env
      )
      expect(r.exitCode).toBe(2)
      expect(r.stderr).toContain("needs confirmation")
    })

    it("apply --yes --dry-run exits 2 before the tool runs", async () => {
      // Усі підключення до бази відкриває `run` інструмента: не викликаний
      // `run` — жодного підключення
      const run = vi.fn<Tool["run"]>()
      const r = await runTool(
        { ...tool("apply"), run },
        {
          _: ["plans/initial-0123456789ab.plan.json", await project()],
          "plan-hash": hash,
          yes: true,
          "dry-run": true,
        },
        noStdin,
        process.cwd(),
        env
      )
      expect(r.exitCode).toBe(2)
      expect(r.stderr).toContain("--rehearse")
      expect(run).not.toHaveBeenCalled()
    })

    it("--dry-run on a tool that writes no files exits 2", async () => {
      const r = await runTool(tool("compile"), {
        _: [await project()],
        "dry-run": true,
      })
      expect(r.exitCode).toBe(2)
      expect(r.stderr).toContain("compile has no --dry-run")
    })

    it("apply and plan have no --dry-run; apply has --yes", async () => {
      const apply = toolCommand(tool("apply")).args ?? {}
      for (const flag of [
        "plan-hash",
        "allow",
        "rehearse",
        "copy-url-env",
        "lock-timeout-ms",
        "statement-timeout-ms",
        "yes",
      ])
        expect(flag in apply, flag).toBe(true)
      expect("dry-run" in apply).toBe(false)
      // `plan` пише лише свій артефакт (спека designer §3.2): перегляду
      // немає, а прапорець — помилка використання, не мовчазний запис
      expect("dry-run" in (toolCommand(tool("plan")).args ?? {})).toBe(false)
      const run = vi.fn<Tool["run"]>()
      const r = await runTool(
        { ...tool("plan"), run },
        { _: [await project()], "dry-run": true },
        noStdin,
        process.cwd(),
        env
      )
      expect(r.exitCode).toBe(2)
      expect(r.stderr).toContain("plan has no --dry-run")
      expect(run).not.toHaveBeenCalled()
    })

    it("the text of a plan shows drift before the first step", () => {
      const data: PlanData = {
        file: "plans/0123456789ab-ba9876543210.plan.json",
        planHash: hash,
        fromHash: "0123456789ab".padEnd(64, "0"),
        toHash: "ba9876543210".padEnd(64, "0"),
        drift: {
          reason: "drift",
          sections: ["relations"],
          paths: ["tables.app.party.columns.extra"],
        },
        promotion: null,
        steps: [
          {
            id: "s1",
            origin: "engine",
            class: "destructive",
            lockClass: "accessExclusive",
            sql: "ALTER TABLE app.party DROP COLUMN extra;\n-- second line",
          },
        ],
        locks: [],
        implicitLocks: [],
        requiredPermissions: ["drift", "access:function:app.f", "s1"],
        permissionItems: [
          {
            token: "access:function:app.f",
            summary: ["grants EXECUTE on function app.f(integer) to public"],
          },
        ],
        plpgsqlCheck: "transient",
        rightsOrphans: NO_ORPHANS,
        deferredColumns: [],
        hostCompatibility: { status: "compatible" },
      }
      const { stdout } = renderResult(
        tool("plan"),
        {
          ok: true,
          written: true,
          changes: [],
          artifacts: [data.file],
          diagnostics: [],
          data,
        },
        { dir: "metadata", format: "text" }
      )
      const drift = stdout.indexOf("drift (drift)")
      const step = stdout.indexOf("s1 engine destructive")
      expect(drift).toBeGreaterThan(-1)
      expect(step).toBeGreaterThan(drift)
      expect(stdout).toContain(hash)
      expect(stdout).toContain(data.file)
      expect(stdout).toContain("needs allow: drift")
      expect(stdout).toContain("needs allow: s1")
      // Розширення прав — у плані без промоції: об'єкт, право й роль під токеном
      expect(stdout).toContain(
        [
          "permission items:",
          "  access:function:app.f (needs allow: access:function:app.f)",
          "    grants EXECUTE on function app.f(integer) to public",
        ].join("\n")
      )
      expect(stdout).not.toContain("second line")
      // Режим `plpgsql_check` — рядком
      expect(stdout.split("\n")).toContain(
        "plpgsql_check: transient (installed for the check, rolled back)"
      )
    })

    it("the text of a plan shows the promotion between drift and steps", () => {
      const item = { schema: "app", name: "item" }
      const data: PlanData = {
        file: "plans/0123456789ab-ba9876543210.plan.json",
        planHash: hash,
        fromHash: "0123456789ab".padEnd(64, "0"),
        toHash: "ba9876543210".padEnd(64, "0"),
        drift: { reason: "drift", sections: ["relations"], paths: [] },
        promotion: {
          objectId: "00000000-0000-4000-8000-000000009311",
          kind: "Catalog",
          name: "Item",
          recordHash: "f".repeat(64),
          // Таблиця, що лишає ім'я, рядка перейменування не дає
          tables: [
            { schema: "app", from: "items", to: "item" },
            { schema: "app", from: "item_rows", to: "item_rows" },
          ],
          columns: [{ table: item, from: "title", to: "description" }],
          canonicalNames: [
            {
              kind: "constraint",
              table: item,
              from: "items_pkey",
              to: "item_pkey",
            },
          ],
          data: [
            {
              temp: "simetra_fill_1",
              before: { schema: "app", table: "items", key: "id" },
              after: { schema: "app", table: "item", key: "id" },
              columns: [
                {
                  step: "d1",
                  column: "deletion_mark",
                  type: "boolean",
                  expression: "coalesce(inactive, false)",
                  kind: "conversion",
                  guard: "SELECT 0",
                },
                {
                  step: "d2",
                  column: "description",
                  type: "text",
                  expression: "left(title, 10)",
                  kind: "repair",
                  guard: "SELECT 0",
                },
              ],
              triggers: [{ name: "item_audit", enabled: "O" }],
            },
          ],
        },
        steps: [
          {
            id: "s1",
            origin: "intent",
            class: "catalogOnly",
            lockClass: "accessExclusive",
            sql: "ALTER TABLE app.items RENAME TO item",
          },
          {
            id: "s2",
            origin: "engine",
            class: "destructive",
            lockClass: "accessExclusive",
            sql: 'ALTER TABLE "app"."item" DROP COLUMN "legacy"',
            conversion: "removed",
          },
        ],
        locks: [
          { schema: "app", name: "items", mode: "accessExclusive" },
          { schema: "app", name: "groups", mode: "shareRowExclusive" },
        ],
        // Ім'я з крапкою лишається однозначним: лапки, а не склеювання
        implicitLocks: [
          {
            schema: "app",
            name: "odd.name",
            mode: "shareRowExclusive",
            step: "s2",
          },
        ],
        requiredPermissions: [
          "drift",
          "access:app.item",
          "repair:app.item",
          "s2",
        ],
        permissionItems: [
          { token: "access:app.item", summary: ["policy item_read"] },
          { token: "remove:app.item", summary: ["Item#comment"] },
          {
            token: "repair:app.item",
            summary: ["description ← left(title, 10)"],
          },
        ],
        plpgsqlCheck: "installed",
        rightsOrphans: NO_ORPHANS,
        deferredColumns: [],
        hostCompatibility: { status: "compatible" },
      }
      const { stdout } = renderResult(
        tool("plan"),
        {
          ok: true,
          written: true,
          changes: [],
          artifacts: [data.file],
          diagnostics: [],
          data,
        },
        { dir: "metadata", format: "text" }
      )
      const lines = stdout.split("\n")
      expect(lines).toContain("plpgsql_check: installed")
      const at = (line: string) => lines.indexOf(line)
      const block = [
        "promotion: Catalog Item (00000000-0000-4000-8000-000000009311)",
        `  record hash: ${"f".repeat(64)}`,
        "  table app.items -> app.item",
        "  column app.item: title -> description",
        "  constraint app.item: items_pkey -> item_pkey",
        "  data steps app.item:",
        "    d1 deletion_mark ← coalesce(inactive, false) (conversion)",
        "    d2 description ← left(title, 10) (repair)",
        "    triggers disabled during the write: item_audit",
        "permission items:",
        "  access:app.item (needs allow: access:app.item)",
        "    policy item_read",
        "  remove:app.item",
        "    Item#comment",
        "  repair:app.item (needs allow: repair:app.item)",
        "    description ← left(title, 10)",
      ]
      const start = at(block[0]!)
      expect(lines.slice(start, start + block.length)).toEqual(block)
      expect(start).toBeGreaterThan(at("drift (drift): needs allow: drift"))
      expect(at("steps (2):")).toBe(start + block.length)
      expect(lines).toContain(
        "  s1 intent catalogOnly (lock accessExclusive) ALTER TABLE app.items RENAME TO item"
      )
      expect(lines).toContain(
        '  s2 engine destructive (lock accessExclusive; conversion removed; needs allow: s2) ALTER TABLE "app"."item" DROP COLUMN "legacy"'
      )
      expect(stdout).not.toContain("app.item_rows ->")
      expect(
        at(
          "locks up front: app.items ACCESS EXCLUSIVE, app.groups SHARE ROW EXCLUSIVE"
        )
      ).toBeGreaterThan(at("steps (2):"))
      expect(
        at(
          'implicit lock: app."odd.name" SHARE ROW EXCLUSIVE taken by step s2, not up front: the apply role may not lock it explicitly'
        )
      ).toBeGreaterThan(at("steps (2):"))
    })

    describe("promotion data steps in the text of a plan", () => {
      // Мінімальний план з промоцією: різниться лише секція `data`
      const promotionPlan = (
        data: NonNullable<PlanData["promotion"]>["data"]
      ): PlanData => ({
        file: "plans/0123456789ab-ba9876543210.plan.json",
        planHash: hash,
        fromHash: "0123456789ab".padEnd(64, "0"),
        toHash: "ba9876543210".padEnd(64, "0"),
        drift: null,
        promotion: {
          objectId: "00000000-0000-4000-8000-000000009311",
          kind: "Catalog",
          name: "Item",
          recordHash: "f".repeat(64),
          tables: [],
          columns: [],
          canonicalNames: [],
          data,
        },
        steps: [],
        locks: [],
        implicitLocks: [],
        requiredPermissions: [],
        permissionItems: [],
        plpgsqlCheck: "installed",
        rightsOrphans: NO_ORPHANS,
        deferredColumns: [],
        hostCompatibility: { status: "compatible" },
      })
      const render = (data: PlanData) =>
        renderResult(
          tool("plan"),
          {
            ok: true,
            written: true,
            changes: [],
            artifacts: [data.file],
            diagnostics: [],
            data,
          },
          { dir: "metadata", format: "text" }
        ).stdout

      it("prints no trigger line for a table without triggers", () => {
        const stdout = render(
          promotionPlan([
            {
              temp: "simetra_fill_1",
              before: { schema: "app", table: "items", key: "id" },
              after: { schema: "app", table: "item", key: "id" },
              columns: [
                {
                  step: "d1",
                  column: "deletion_mark",
                  type: "boolean",
                  expression: "coalesce(inactive, false)",
                  kind: "conversion",
                  guard: "SELECT 0",
                },
              ],
              triggers: [],
            },
          ])
        )
        expect(stdout).toContain("  data steps app.item:")
        expect(stdout).toContain(
          "    d1 deletion_mark ← coalesce(inactive, false) (conversion)"
        )
        expect(stdout).not.toContain("triggers disabled during the write")
      })

      it("prints no data-step lines for an empty data", () => {
        const stdout = render(promotionPlan([]))
        expect(stdout).toContain("promotion: Catalog Item")
        expect(stdout).not.toContain("data steps")
      })
    })

    it("renders the count, the triggers and the default of a backfill step", () => {
      // Платформна спека §6.6: крок, таблиця, колонка й кількість `NULL`;
      // default — лише біля кроку, що просить дозволу (прийнята таблиця)
      const backfill = (id: string, table: string, permission: boolean) => ({
        id,
        origin: "backfill" as const,
        class: "dataStep" as const,
        lockClass: "accessExclusive",
        sql: `UPDATE "app"."${table}" SET "note" = DEFAULT WHERE "note" IS NULL`,
        backfill: {
          table: { schema: "app", name: table },
          column: "note",
          rowsAtPlan: 3,
          permission,
          default: "''::text",
          triggers: permission
            ? [{ name: "audit", enabled: "O" as const }]
            : [],
        },
      })
      const data: PlanData = {
        file: "plans/0123456789ab-ba9876543210.plan.json",
        planHash: hash,
        fromHash: "0123456789ab".padEnd(64, "0"),
        toHash: "ba9876543210".padEnd(64, "0"),
        drift: null,
        promotion: null,
        steps: [backfill("s1", "party", false), backfill("s2", "notes", true)],
        locks: [],
        implicitLocks: [],
        requiredPermissions: ["s2"],
        permissionItems: [],
        plpgsqlCheck: "installed",
        rightsOrphans: NO_ORPHANS,
        deferredColumns: [],
        hostCompatibility: { status: "compatible" },
      }
      const { stdout } = renderResult(
        tool("plan"),
        {
          ok: true,
          written: true,
          changes: [],
          artifacts: [data.file],
          diagnostics: [],
          data,
        },
        { dir: "metadata", format: "text" }
      )
      const lines = stdout.split("\n")
      const steps = lines.indexOf("steps (2):")
      expect(lines.slice(steps + 1, steps + 7)).toEqual([
        '  s1 backfill dataStep (lock accessExclusive) UPDATE "app"."party" SET "note" = DEFAULT WHERE "note" IS NULL',
        "    backfill app.party.note: 3 row(s) with NULL at plan",
        '  s2 backfill dataStep (lock accessExclusive; needs allow: s2) UPDATE "app"."notes" SET "note" = DEFAULT WHERE "note" IS NULL',
        "    backfill app.notes.note: 3 row(s) with NULL at plan",
        "    default: ''::text",
        "    triggers disabled during the fill: audit",
      ])
    })

    it("renders the filled rows of a backfill step after apply", () => {
      // Фактичний `rowCount` поруч із кількістю `NULL` на плані
      const data: ApplyData = {
        status: "committed",
        attempts: 1,
        report: null,
        backfills: [
          {
            step: "s2",
            schema: "app",
            table: "notes",
            column: "note",
            rowsAtPlan: 2,
            rows: 3,
          },
        ],
        hostCompatibility: {
          status: "incompatible",
          section: "objects",
          id: "00000000-0000-4000-8000-000000000001",
        },
      }
      const { stdout } = renderResult(
        tool("apply"),
        { ok: true, written: false, changes: [], diagnostics: [], data },
        { dir: "metadata", format: "text" }
      )
      expect(stdout.split("\n").slice(0, 3)).toEqual([
        "apply: committed in 1 attempt(s)",
        "  backfill s2 app.notes.note: 3 row(s) filled with the default; 2 with NULL at plan",
        "hosts with the catalog of the previous apply: incompatible (section objects, id 00000000-0000-4000-8000-000000000001); they refuse to start after apply until redeployed",
      ])
    })

    it.each([
      {
        report: { status: "compatible" },
        line: "hosts with the catalog of the previous apply: compatible",
      },
      {
        report: { status: "incompatible", section: "platformVersion" },
        line: "hosts with the catalog of the previous apply: incompatible (section platformVersion); they refuse to start after apply until redeployed",
      },
      {
        report: { status: "not-judged", reason: "fresh" },
        line: "hosts with the catalog of the previous apply: not judged (first apply)",
      },
      {
        report: { status: "not-judged", reason: "catalog-not-recorded" },
        line: "hosts with the catalog of the previous apply: not judged (the previous apply recorded no runtime catalog)",
      },
    ] satisfies { report: PlanData["hostCompatibility"]; line: string }[])(
      "the text of a plan shows the host compatibility report ($report.status)",
      ({ report, line }) => {
        const data: PlanData = {
          file: "plans/initial-ba9876543210.plan.json",
          planHash: hash,
          fromHash: null,
          toHash: "ba9876543210".padEnd(64, "0"),
          drift: null,
          promotion: null,
          steps: [],
          locks: [],
          implicitLocks: [],
          requiredPermissions: [],
          permissionItems: [],
          plpgsqlCheck: "transient",
          rightsOrphans: NO_ORPHANS,
          deferredColumns: [],
          hostCompatibility: report,
        }
        const { stdout } = renderResult(
          tool("plan"),
          {
            ok: true,
            written: true,
            changes: [],
            artifacts: [data.file],
            diagnostics: [],
            data,
          },
          { dir: "metadata", format: "text" }
        )
        expect(stdout.split("\n")).toContain(line)
      }
    )

    it("shows the row checks of moved tables with a query for a person", () => {
      const table = { schema: "app", name: "rates" }
      const data: PlanData = {
        file: "plans/initial-ba9876543210.plan.json",
        planHash: hash,
        fromHash: null,
        toHash: "ba9876543210".padEnd(64, "0"),
        drift: null,
        promotion: null,
        steps: [],
        locks: [],
        implicitLocks: [],
        requiredPermissions: [],
        permissionItems: [],
        plpgsqlCheck: "transient",
        rightsOrphans: NO_ORPHANS,
        // Стару назву й позначку мають лише колонки цього переходу
        deferredColumns: [
          {
            schema: "app",
            table: "rates",
            column: "simetra_old_code",
            type: "text",
            was: "code",
            unused: true,
          },
          {
            schema: "app",
            table: "rates",
            column: "simetra_old_note",
            type: "text",
          },
        ],
        rowChecks: {
          settings: [{ name: "DateStyle", value: "ISO, MDY" }],
          checks: [
            { kind: "unfit", table, columns: ["price"], query: null },
            {
              kind: "violation",
              table,
              columns: ["period"],
              rule: "rate_period_truncated",
              period: { periodicity: "Month", timezone: "Europe/Kyiv" },
              query: "SELECT 1\nFROM x",
            },
            {
              kind: "violation",
              table,
              columns: ["code"],
              length: 9,
              query: "SELECT 2",
            },
          ],
        },
        hostCompatibility: { status: "compatible" },
      }
      const lines = renderResult(
        tool("plan"),
        {
          ok: true,
          written: true,
          changes: [],
          artifacts: [data.file],
          diagnostics: [],
          data,
        },
        { dir: "metadata", format: "text" }
      ).stdout.split("\n")
      const columns = lines.findIndex((l) => l.startsWith("deferred columns"))
      expect(lines.slice(columns + 1, columns + 3)).toEqual([
        "  app.rates.simetra_old_code text (was code; no attribute or expression takes it)",
        "  app.rates.simetra_old_note text",
      ])
      const at = lines.findIndex((l) => l.startsWith("row checks"))
      expect(lines.slice(at, at + 12)).toEqual([
        "row checks (3): each query lists the rows of the moved tables that fail; the plan itself reads no rows",
        "  run them in one transaction after these settings, or the list can differ:",
        "    BEGIN;",
        "    SELECT pg_catalog.set_config('DateStyle', 'ISO, MDY', true);",
        "  unfit app.rates (price): the expression or the cast fails",
        "    no query: it would fail on the first such row",
        "  violation app.rates (period) rate_period_truncated: the row breaks a rule of the table",
        "    truncate the period in the expression of the description to the start of its period: periodicity Month, time zone Europe/Kyiv",
        "    SELECT 1",
        "    FROM x",
        "  violation app.rates (code): the number after it does not fit in length 9",
        "    SELECT 2",
      ])
    })

    it("renders an unchanged plan with orphans and deferred columns", () => {
      // Артефакту немає, але сироти прав клієнт бере саме з незмінного плану
      const data: UnchangedPlanData = {
        unchanged: true,
        rightsOrphans: {
          roles: [
            {
              object: { kind: "Catalog", name: "GlobalRoles" },
              id: "00000000-0000-4000-8000-000000000001",
              version: 3,
            },
          ],
          assignments: [],
          deltas: [],
        },
        deferredColumns: [
          {
            schema: "app",
            table: "Note",
            column: "simetra_old_code",
            type: "text",
          },
        ],
      }
      const result = {
        ok: true,
        written: false,
        changes: [],
        artifacts: [],
        diagnostics: [],
        data,
      }
      const text = renderResult(tool("plan"), result, {
        dir: "metadata",
        format: "text",
      }).stdout
      expect(text.split("\n").slice(0, 3)).toEqual([
        "plan: nothing to apply; the database is at the metadata",
        "deferred columns (1): old columns of moved tables that the metadata does not describe; the plan keeps them",
        '  app."Note".simetra_old_code text',
      ])
      const json = JSON.parse(
        renderResult(tool("plan"), result, {
          dir: "metadata",
          format: "json",
        }).stdout
      ) as Record<string, unknown>
      expect(json).toMatchObject({
        ok: true,
        artifacts: [],
        unchanged: true,
        rightsOrphans: data.rightsOrphans,
        deferredColumns: data.deferredColumns,
      })
    })

    it("the text of a rehearsal warns about the locks it took", () => {
      const { stdout } = renderResult(
        tool("apply"),
        {
          ok: true,
          written: false,
          changes: [],
          diagnostics: [],
          artifacts: [REPORT],
          data: {
            status: "rolledBack",
            attempts: 1,
            report: REPORT,
            hostCompatibility: { status: "compatible" },
          },
        },
        { dir: "metadata", format: "text" }
      )
      expect(stdout).toContain("took the plan's locks")
      expect(stdout).toContain("rolled back")
      // Звіт записано: «нічого не записано» було б неправдою
      expect(stdout).toContain(`rehearsal report written to ${REPORT}`)
      expect(stdout).toContain("the database was not changed")
      expect(stdout).not.toContain("nothing was written")
    })

    it("the JSON of apply names its artifacts", () => {
      const { stdout } = renderResult(
        tool("apply"),
        {
          ok: true,
          written: true,
          changes: [],
          artifacts: [REPORT],
          diagnostics: [],
          data: { status: "rolledBack", attempts: 1, report: REPORT },
        },
        { dir: "metadata", format: "json" }
      )
      expect(JSON.parse(stdout)).toMatchObject({
        artifacts: [REPORT],
        report: REPORT,
      })
    })
  })
})

describe("data tools on the command line", TOOL_PIPELINE, () => {
  const AS = "00000000-0000-4000-8000-0000000000a1"
  /** Значення там, де чекають ім'я змінної: не мусить потрапити в stderr. */
  const SECRET_URL = "postgresql://u:secret@h/x"
  const REMOTE = { APP_DATA: "postgresql://u:p@db.example.com:5432/app" }
  const query = JSON.stringify({
    query: { object: { kind: "Catalog", name: "Currency" }, id: AS },
  })
  const operations = (name: string) =>
    JSON.stringify({
      operations: [
        { action: "create", object: { kind: "Catalog", name }, id: AS },
      ],
    })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it("--as must be a UUID", async () => {
    const r = await runTool(
      tool("data-read"),
      { _: [query, await project()], "data-url-env": "APP_DATA", as: "x" },
      noStdin,
      process.cwd(),
      REMOTE
    )
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("--as takes")
  })

  it("--data-url-env takes a name, and the value never reaches stderr", async () => {
    const r = await runTool(
      tool("data-read"),
      { _: [query, await project()], "data-url-env": SECRET_URL, as: AS },
      noStdin
    )
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("--data-url-env takes")
    expect(r.stderr).not.toContain("secret")
  })

  it("--database-url-env takes a name, and the value never reaches stderr", async () => {
    const r = await runTool(
      tool("diff"),
      { _: [await project()], "database-url-env": SECRET_URL },
      noStdin
    )
    expect(r.exitCode).toBe(2)
    expect(r.stderr).not.toContain("secret")
  })

  it("the flags reach the tool through citty", async () => {
    const pool = vi.spyOn(pg, "Pool")
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    vi.spyOn(process.stdout, "write").mockReturnValue(true)
    vi.stubEnv("APP_DATA_CLI", REMOTE.APP_DATA)
    const exitCode = process.exitCode
    try {
      await runCommand(toolCommand(tool("data-read")), {
        rawArgs: [
          query,
          await project(),
          "--data-url-env",
          "APP_DATA_CLI",
          "--as",
          AS,
        ],
      })
      expect(process.exitCode).toBe(2)
    } finally {
      process.exitCode = exitCode
    }
    const out = stderr.mock.calls.map((c) => String(c[0])).join("")
    // Відмова запобіжника хоста, а не «немає даних»: прапорці дійшли
    expect(out).toContain("on this machine")
    expect(pool).not.toHaveBeenCalled()
  })

  it("data-command needs --as", async () => {
    const r = await runTool(
      tool("data-command"),
      { _: [operations("Currency"), await project()] },
      noStdin
    )
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("--as")
  })

  it("data-command refuses a remote database before any pool", async () => {
    const pool = vi.spyOn(pg, "Pool")
    const r = await runTool(
      tool("data-command"),
      {
        _: [operations("Currency"), await project()],
        "data-url-env": "APP_DATA",
        as: AS,
      },
      noStdin,
      process.cwd(),
      REMOTE
    )
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("on this machine")
    expect(pool).not.toHaveBeenCalled()
  })

  // Підлеглий довідник з модулем: designer його хуків не виконав би.
  it("data-command refuses markDeletion over a subordinate catalog with a module", async () => {
    const run = async (dir: string, format: string) =>
      runTool(
        tool("data-command"),
        {
          _: [JSON.stringify({ operations: [markParty] }), dir],
          "data-url-env": "APP_DATA",
          as: AS,
          format,
        },
        noStdin,
        process.cwd(),
        REMOTE
      )
    const dir = await markProject(LINE_FILE)
    const json = await run(dir, "json")
    expect(json.exitCode).toBe(1)
    expect(JSON.parse(json.stdout)).toMatchObject({
      error: {
        code: "command.invalid",
        reason: "object-module",
        object: LINE,
      },
    })
    const text = await run(dir, "text")
    expect(text.stdout).toContain("Catalog.Line")
    expect(text.stdout).toContain("Run the command through the application.")
    // Без модуля в замиканні політика пропускає: далі відмовляє адреса бази.
    const passed = await run(await markProject(), "json")
    expect(passed.exitCode).toBe(2)
    expect(passed.stderr).toContain("on this machine")
  })

  it("data-command refuses a rights catalog without --allow-rights-write", async () => {
    const pool = vi.spyOn(pg, "Pool")
    const r = await runTool(
      tool("data-command"),
      {
        _: [operations("OrgRoleAssignments"), await project()],
        "data-url-env": "APP_DATA",
        as: AS,
      },
      noStdin,
      process.cwd(),
      REMOTE
    )
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("--allow-rights-write")
    expect(pool).not.toHaveBeenCalled()
  })
})
