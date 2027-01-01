import { existsSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  type FileChange,
} from "simetra/compiler"
import { z } from "zod"
import { describe, expect, expectTypeOf, it, vi } from "vitest"
import { TOOL_PIPELINE } from "./helpers/budget"
import { runTool, toolCommand } from "../cli/command"
import { readMetadataDir } from "../io/metadata-dir"
import { mcpInputSchema } from "../mcp/tools"
import { applyTool, planTool } from "../tools/apply-tools"
import { compileArtifacts } from "../tools/artifacts"
import {
  TOOLS,
  toolByName,
  type FilesAccess,
  type RunOutcome,
} from "../tools/catalog"
import { invoke, permits } from "../tools/invoke"
import { queueFor } from "../tools/queue"
import {
  ALLOW_DATA_WRITE_FLAG,
  DEFAULT_DATABASE_URL_ENV,
  noDatabaseHint,
  noDataHint,
  READ_ONLY_FLAG,
  readOnlyHint,
} from "../tools/hints"
import {
  DATA_ACCESS,
  DATABASE_ACCESS,
  defineTool,
  FILES_ACCESS,
  type DataResource,
  type DatabaseResource,
  type Tool,
  type ToolContext,
} from "../tools/types"
import { opts, project, snapshotOf, useTmpProjects } from "./helpers/catalog"

const CURRENCY = "catalogs/Currency/Currency.meta.json"
useTmpProjects()

/** Копія, у якій з довідника валют знято `id`, `$schema` і `physicalName` реквізиту: `fix` має що робити. */
async function brokenProject(): Promise<string> {
  const dir = await project()
  const file = join(dir, CURRENCY)
  const json = JSON.parse(await readFile(file, "utf8")) as Record<
    string,
    unknown
  >
  delete json.id
  delete json.$schema
  // Реквізит без `physicalName`: `fix` має його відновити.
  delete (json.attributes as Record<string, unknown>[])[0]!.physicalName
  await writeFile(file, JSON.stringify(json, null, 2))
  return dir
}

interface PermitCase {
  files: (typeof FILES_ACCESS)[number]
  database: (typeof DATABASE_ACCESS)[number]
  data: (typeof DATA_ACCESS)[number]
  readOnly: boolean
  allowDatabaseWrite: boolean
  allowDataWrite: boolean
}

const PERMIT_CASES: PermitCase[] = FILES_ACCESS.flatMap((files) =>
  DATABASE_ACCESS.flatMap((database) =>
    DATA_ACCESS.flatMap((data) =>
      [false, true].flatMap((readOnly) =>
        [false, true].flatMap((allowDatabaseWrite) =>
          [false, true].map((allowDataWrite) => ({
            files,
            database,
            data,
            readOnly,
            allowDatabaseWrite,
            allowDataWrite,
          }))
        )
      )
    )
  )
)

const expectedPermit = (c: PermitCase): boolean =>
  (c.files === "read" || !c.readOnly) &&
  (c.database !== "write" || (!c.readOnly && c.allowDatabaseWrite)) &&
  (c.data !== "write" || (!c.readOnly && c.allowDataWrite))

const label = (c: PermitCase): string =>
  `${c.files}/${c.database}/${c.data} readOnly=${c.readOnly} allowDatabaseWrite=${c.allowDatabaseWrite} allowDataWrite=${c.allowDataWrite}`

/** Заглушка з осями випадку: `run` рахує виклики, нічого не відкриває. */
const stubOf = (
  c: Pick<PermitCase, "files" | "database" | "data">,
  run: Tool["run"] = async () => ({ ok: true, changes: [], diagnostics: [] })
): Tool =>
  defineTool({
    name: "compile",
    description: "Axes stub.",
    input: z.strictObject({}),
    files: c.files,
    database: c.database,
    data: c.data,
    destructive: false,
    run,
  }) as Tool

/** Ресурс бази, що не мусить відкриватися: заглушки його не чіпають. */
const databaseStub: DatabaseResource = {
  describe: "localhost:5432/app",
  connect: () => Promise.reject(new Error("not in a unit test")),
}

/** Ресурс даних, що не мусить відкриватися: заглушки його не чіпають. */
const dataStub: DataResource = {
  describe: "localhost:5432/app",
  as: "00000000-0000-4000-8000-000000000001",
  open: () => Promise.reject(new Error("not in a unit test")),
}

// Інструменти компіляції й виправлення через `invoke`: компіляція проєкту на кожен виклик — бюджет `TOOL_PIPELINE`
describe("tool catalog", TOOL_PIPELINE, () => {
  it("names every tool once", () => {
    expect(TOOLS.map((t) => t.name).sort()).toEqual([
      "add",
      "apply",
      "compile",
      "create",
      "data-command",
      "data-read",
      "declare-function",
      "delete",
      "diff",
      "explain",
      "fix",
      "introspect",
      "plan",
      "promote",
      "rename",
      "rights-maintenance",
      "roles",
      "signals-config",
    ])
  })

  it("compile reports diagnostics and returns the model", async () => {
    const dir = await project()
    const r = await invoke(toolByName("compile")!, {}, opts(dir))
    expect(r.ok).toBe(true)
    expect((r.data as { model?: unknown }).model).toBeDefined()
  })

  it("rejects unknown input fields with the zod path", async () => {
    const dir = await project()
    const r = await invoke(
      toolByName("explain")!,
      { kind: "Catalog", name: "X", extra: 1 },
      opts(dir)
    )
    expect(r.refusal?.reason).toBe("invalid-input")
    expect(r.refusal?.message).toContain("extra")
  })

  it("explain describes an object", async () => {
    const dir = await project()
    const r = await invoke(
      toolByName("explain")!,
      { kind: "Catalog", name: "Currency" },
      opts(dir)
    )
    expect(r.ok).toBe(true)
    expect(r.data).toHaveProperty("tables")
  })

  it("explain of a missing object is a refusal", async () => {
    const dir = await project()
    const r = await invoke(
      toolByName("explain")!,
      { kind: "Catalog", name: "Missing" },
      opts(dir)
    )
    expect(r.refusal).toEqual({
      reason: "refused",
      message: "Object not found: Catalog Missing",
    })
  })

  it("explain describes a declared SQL function by schema and name", async () => {
    const dir = await project()
    await writeFile(
      join(dir, "sql/app/rpc.sql"),
      "CREATE FUNCTION app.rpc() RETURNS int LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ SELECT 1 $$;\n"
    )
    await writeFile(
      join(dir, "sql/app/rpc.functions.json"),
      JSON.stringify({
        functions: [
          {
            id: "00000000-0000-4000-8000-00000000f001",
            function: { schema: "app", name: "rpc" },
            callers: ["user"],
          },
        ],
      })
    )
    const r = await invoke(
      toolByName("explain")!,
      { function: { schema: "app", name: "rpc" } },
      opts(dir)
    )
    expect(r.ok).toBe(true)
    expect(r.data).toMatchObject({
      function: { schema: "app", name: "rpc" },
      callers: ["user"],
      state: "none",
    })
    const missing = await invoke(
      toolByName("explain")!,
      { function: { schema: "app", name: "nope" } },
      opts(dir)
    )
    expect(missing.refusal).toEqual({
      reason: "refused",
      message: "Function not found: app.nope",
    })
  })

  it("explain takes exactly one of the two forms", async () => {
    const dir = await project()
    for (const input of [
      {},
      { kind: "Catalog" },
      { kind: "Catalog", name: "Currency", function: { name: "f" } },
    ]) {
      const r = await invoke(toolByName("explain")!, input, opts(dir))
      expect(r.refusal?.reason).toBe("invalid-input")
    }
  })

  it("explain of metadata with errors reports diagnostics", async () => {
    const dir = await project()
    await writeFile(join(dir, CURRENCY), "{ not json")
    const r = await invoke(
      toolByName("explain")!,
      { kind: "Catalog", name: "Currency" },
      opts(dir)
    )
    expect(r.ok).toBe(false)
    expect(r.diagnostics.length).toBeGreaterThan(0)
  })

  it("--read-only refuses a write, writes nothing and names the flag", async () => {
    const dir = await brokenProject()
    const before = await readMetadataDir(dir)
    const r = await invoke(
      toolByName("fix")!,
      {},
      {
        ...opts(dir),
        readOnly: true,
      }
    )
    expect(r.refusal).toEqual({ reason: "read-only", message: readOnlyHint() })
    expect(r.refusal?.message).toContain(READ_ONLY_FLAG)
    expect(await readMetadataDir(dir)).toEqual(before)
  })

  it("writes are on by default", async () => {
    const dir = await brokenProject()
    const r = await invoke(toolByName("fix")!, {}, opts(dir))
    expect(r.refusal).toBeUndefined()
    expect(r.written).toBe(true)
  })

  it("fix dryRun reports changes and writes nothing", async () => {
    const dir = await brokenProject()
    const before = await snapshotOf(dir)
    const r = await invoke(
      toolByName("fix")!,
      {},
      {
        ...opts(dir),
        dryRun: true,
      }
    )
    expect(r.ok).toBe(true)
    expect(r.written).toBe(false)
    expect(r.changes.length).toBeGreaterThan(0)
    expect(await snapshotOf(dir)).toEqual(before)
  })

  it("fix writes when the result compiles", async () => {
    const dir = await brokenProject()
    const r = await invoke(toolByName("fix")!, {}, opts(dir))
    expect(r.ok).toBe(true)
    expect(r.written).toBe(true)
    expect((await compile(await readMetadataDir(dir))).ok).toBe(true)
    const json = JSON.parse(await readFile(join(dir, CURRENCY), "utf8")) as {
      id?: string
    }
    expect(json.id).toBeTypeOf("string")
    const after = JSON.parse(await readFile(join(dir, CURRENCY), "utf8")) as {
      attributes: { physicalName?: string }[]
    }
    expect(after.attributes[0]!.physicalName).toBeTypeOf("string")
  })

  // Режим `repair` (спека декларацій функцій §5.1): шлюз пише при
  // `ok || written`, а не при `!ok` загалом.
  describe("the write gateway and a repair-mode result", () => {
    const NOTE = "note.txt"
    const writer = (outcome: { ok: boolean; written?: true }) =>
      stubOf({ files: "write", database: "none", data: "none" }, async () => ({
        ...outcome,
        changes: [{ path: NOTE, content: "x" }],
        diagnostics: [],
      }))

    it("writes a not-ok result marked written and keeps ok false", async () => {
      const dir = await project()
      const r = await invoke(
        writer({ ok: false, written: true }),
        {},
        opts(dir)
      )
      expect(r.ok).toBe(false)
      expect(r.written).toBe(true)
      expect(existsSync(join(dir, NOTE))).toBe(true)
    })

    it("does not write a not-ok result without written", async () => {
      const dir = await project()
      const r = await invoke(writer({ ok: false }), {}, opts(dir))
      expect(r.ok).toBe(false)
      expect(r.written).toBe(false)
      expect(existsSync(join(dir, NOTE))).toBe(false)
    })

    it("a dry run does not write a result marked written", async () => {
      const dir = await project()
      const r = await invoke(
        writer({ ok: false, written: true }),
        {},
        {
          ...opts(dir),
          dryRun: true,
        }
      )
      expect(r.written).toBe(false)
      // Перегляд каже, що запуск без `--dry-run` записав би результат
      expect(r.wouldWrite).toBe(true)
      expect(existsSync(join(dir, NOTE))).toBe(false)
    })

    it("a dry run of a not-ok result without written would write nothing", async () => {
      const dir = await project()
      const r = await invoke(
        writer({ ok: false }),
        {},
        {
          ...opts(dir),
          dryRun: true,
        }
      )
      expect(r.written).toBe(false)
      expect(r.wouldWrite).toBeUndefined()
    })

    it("a real run carries no wouldWrite", async () => {
      const dir = await project()
      const r = await invoke(
        writer({ ok: false, written: true }),
        {},
        opts(dir)
      )
      expect(r.written).toBe(true)
      expect(r.wouldWrite).toBeUndefined()
    })
  })

  it("every (files, database, data) triple has a permit rule", () => {
    // Повний добуток осей, а не лише трійки з TOOLS: правило для нової
    // трійки мусить існувати до того, як з'явиться інструмент із нею.
    // Запис у базу — лише без `--read-only` і з прапорцем запуску
    // `--allow-database-write`, запис даних — з `--allow-data-write`;
    // запис файлів прапорця не потребує.
    for (const c of PERMIT_CASES) {
      expect(permits(stubOf(c), c), label(c)).toBe(expectedPermit(c))
    }
    // `apply` пише лише свій артефакт і в базу: `--read-only` вимикає і його
    for (const t of TOOLS) {
      expect(
        permits(t, {
          readOnly: true,
          allowDatabaseWrite: true,
          allowDataWrite: true,
        }),
        t.name
      ).toBe(t.files === "read" && t.database !== "write" && t.data !== "write")
    }
  })

  it("no tool writes both the schema and the data", () => {
    // Матриця відмов `invoke` нижче не будує такої заглушки: відмова з двома
    // хибними прапорцями запису не мала б одного прапорця для підказки
    expect(
      TOOLS.filter((t) => t.database === "write" && t.data === "write")
    ).toEqual([])
  })

  it("compileArtifacts emits snapshot, desired state, entity types, runtime and client catalogs", async () => {
    const dir = await project()
    const { model } = await compile(await readMetadataDir(dir))
    const changes = compileArtifacts(model!)
    expect(changes.map((c) => c.path)).toEqual([
      "snapshot.json",
      "desired-state.sql",
      "entities.d.ts",
      "interface-names.d.ts",
      "object-forms.ts",
      "object-modules.server.ts",
      "runtime-catalog.json",
      "client-catalog.json",
    ])
    const runtime = buildRuntimeCatalog(model!)
    expect(
      changes.find((c) => c.path === "runtime-catalog.json")?.content
    ).toBe(`${JSON.stringify(runtime, null, 2)}\n`)
    expect(changes.find((c) => c.path === "client-catalog.json")?.content).toBe(
      `${JSON.stringify(buildClientCatalog(runtime, model!), null, 2)}\n`
    )
    expect(changes.every((c) => typeof c.content === "string")).toBe(true)
  })
})

// Відмови й попередній перегляд через `invoke`: дія з dry-run і компіляція проєкту — бюджет `TOOL_PIPELINE`
describe("invoke refusals", TOOL_PIPELINE, () => {
  it("delete still needs confirm when writes are on", async () => {
    const dir = await project()
    await invoke(
      toolByName("create")!,
      { kind: "Catalog", name: "Scratch", data: { scope: "none" } },
      opts(dir)
    )
    const before = await snapshotOf(dir)
    const r = await invoke(
      toolByName("delete")!,
      { target: { kind: "Catalog", name: "Scratch" } },
      opts(dir)
    )
    expect(r.refusal?.reason).toBe("unconfirmed")
    expect(await snapshotOf(dir)).toEqual(before)
  })

  it("destructive dry-run without confirmation previews and writes nothing", async () => {
    const dir = await project()
    await invoke(
      toolByName("create")!,
      { kind: "Catalog", name: "Scratch", data: { scope: "none" } },
      opts(dir)
    )
    const before = await snapshotOf(dir)
    const r = await invoke(
      toolByName("delete")!,
      { target: { kind: "Catalog", name: "Scratch" } },
      { ...opts(dir), dryRun: true }
    )
    expect(r.ok).toBe(true)
    expect(r.written).toBe(false)
    expect(r.changes.length).toBeGreaterThan(0)
    expect(await snapshotOf(dir)).toEqual(before)
  })

  it("refuses a cli-only tool outside the cli channel before parsing input", async () => {
    const dir = await project()
    const run = vi.fn(async () => ({
      ok: true,
      changes: [],
      diagnostics: [],
    }))
    const cliOnly = defineTool({
      name: "compile",
      description: "Cli-only stub.",
      input: z.strictObject({ value: z.string() }),
      files: "read",
      database: "none",
      data: "none",
      destructive: false,
      cliOnly: true,
      run,
    }) as Tool
    // Вхід невалідний навмисно: відмова каналу має випередити розбір входу
    const refused = await invoke(cliOnly, {}, { ...opts(dir), channel: "mcp" })
    expect(refused.refusal?.reason).toBe("cli-only")
    expect(run).not.toHaveBeenCalled()
    const ok = await invoke(cliOnly, { value: "x" }, opts(dir))
    expect(ok.ok).toBe(true)
    expect(run).toHaveBeenCalledOnce()
    // Вхід-union не ламає схему MCP: для cliOnly вона лишається `tool.input`
    expect(mcpInputSchema(cliOnly)).toBe(cliOnly.input)
  })

  it("a nonexistent directory is a refusal with the message", async () => {
    const dir = join(await project(), "missing")
    const r = await invoke(toolByName("compile")!, {}, opts(dir))
    expect(r.refusal).toEqual({
      reason: "refused",
      message: `metadata directory not found: ${dir}`,
    })
  })

  it("an empty zod path gives no leading colon", async () => {
    const dir = await project()
    const r = await invoke(toolByName("compile")!, "oops", opts(dir))
    expect(r.refusal?.reason).toBe("invalid-input")
    expect(r.refusal?.message.startsWith(":")).toBe(false)
  })

  it("written is false when there is nothing to change", async () => {
    const dir = await project()
    // Перший `fix` приводить еталон до канону; другому нічого змінювати.
    await invoke(toolByName("fix")!, {}, opts(dir))
    const r = await invoke(toolByName("fix")!, {}, opts(dir))
    expect(r.ok).toBe(true)
    expect(r.changes).toEqual([])
    expect(r.written).toBe(false)
  })
})

describe("queueFor", () => {
  it("serialises tasks of one directory and survives a failing task", async () => {
    const queued = queueFor("/some/dir")
    const order: string[] = []
    const slow = queued(async () => {
      await new Promise((r) => setTimeout(r, 20))
      order.push("slow")
    })
    const failing = queued(async () => {
      order.push("failing")
      throw new Error("boom")
    })
    const last = queued(async () => {
      order.push("last")
    })
    await expect(failing).rejects.toThrow("boom")
    await Promise.all([slow, last])
    expect(order).toEqual(["slow", "failing", "last"])
  })

  it("shares one queue between equivalent paths", async () => {
    const order: string[] = []
    const a = queueFor("/some/./dir")(async () => {
      await new Promise((r) => setTimeout(r, 20))
      order.push("a")
    })
    const b = queueFor("/some/dir")(async () => {
      order.push("b")
    })
    await Promise.all([a, b])
    expect(order).toEqual(["a", "b"])
  })

  it("never runs a call that was cancelled while it waited", async () => {
    const dir = await project()
    const run = vi.fn(async (): Promise<RunOutcome<unknown, "read">> => ({
      ok: true,
      changes: [],
      diagnostics: [],
    }))
    const tool = defineTool({
      ...toolByName("compile")!,
      input: z.strictObject({}),
      run,
    } as Parameters<typeof defineTool>[0])
    let release = () => {}
    const earlier = new Promise<void>((resolve) => (release = resolve))
    const running = queueFor(dir)(() => earlier)
    const cancel = new AbortController()
    const waiting = invoke(tool, {}, { ...opts(dir), signal: cancel.signal })
    cancel.abort()
    release()
    await running
    expect((await waiting).refusal?.reason).toBe("cancelled")
    expect(run).not.toHaveBeenCalled()
  })
})

describe("readOnlyHint", () => {
  it("shows the general form without launch args", () => {
    expect(readOnlyHint()).toContain(
      `ending in ["simetra","mcp","${READ_ONLY_FLAG}"] become ["simetra","mcp"]`
    )
  })

  it("echoes the real launch args as the tail of the client's args", () => {
    const hint = readOnlyHint(["mcp", "./metadata", READ_ONLY_FLAG])
    expect(hint).toContain(`remove ${READ_ONLY_FLAG} from`)
    expect(hint).toContain(
      `ending in ["mcp","./metadata","${READ_ONLY_FLAG}"] become ["mcp","./metadata"]`
    )
    // Лаунчер клієнта (`pnpm exec simetra …`, `npx …`) додає свої аргументи
    // попереду, тож підказка не видає хвіст за повний конфіг.
    expect(hint).not.toContain(`"args": [`)
  })
})

/** Заглушка бази: відмови `invoke` перевіряються без двигуна й без стеку. */
const dbStub = defineTool({
  name: "compile",
  description: "Database stub.",
  input: z.strictObject({}),
  files: "read",
  database: "read",
  data: "none",
  destructive: false,
  async run(ctx) {
    await ctx.database!.connect()
    return { ok: true, changes: [], diagnostics: [] }
  },
}) as Tool

describe("artifacts", () => {
  it("an artifact with null content is refused: artifacts never delete files", async () => {
    const dir = await project()
    const deleting = defineTool({
      ...dbStub,
      database: "none",
      files: "write",
      async run() {
        return {
          ok: true,
          changes: [],
          diagnostics: [],
          artifacts: [{ path: "plans/old.json", content: null }],
        }
      },
    }) as Tool
    const r = await invoke(deleting, {}, opts(dir))
    expect(r.refusal?.reason).toBe("refused")
    expect(r.refusal?.message).toContain("never delete")
    expect(r.written).toBe(false)
  })
})

describe("database as a launch resource", () => {
  it("a database tool without a connection is refused with the env hint", async () => {
    const dir = await project()
    const r = await invoke(dbStub, {}, opts(dir))
    expect(r.refusal).toEqual({
      reason: "no-database",
      message: noDatabaseHint(DEFAULT_DATABASE_URL_ENV, "cli"),
    })
    expect(r.refusal?.message).toContain("SIMETRA_DATABASE_URL")
  })

  it("the hint names the variable chosen at launch", async () => {
    const dir = await project()
    const r = await invoke(dbStub, {}, { ...opts(dir), databaseEnv: "APP_DB" })
    expect(r.refusal?.message).toBe(noDatabaseHint("APP_DB", "cli"))
    expect(r.refusal?.message).not.toContain(DEFAULT_DATABASE_URL_ENV)
  })

  it("read-only is decided before the missing connection", async () => {
    const dir = await project()
    const writer = { ...dbStub, database: "write" } as Tool
    const r = await invoke(writer, {}, { ...opts(dir), readOnly: true })
    expect(r.refusal?.reason).toBe("read-only")
  })

  it("the missing connection is decided before confirmation", async () => {
    const dir = await project()
    const destructive = { ...dbStub, destructive: true } as Tool
    const r = await invoke(destructive, {}, opts(dir))
    expect(r.refusal?.reason).toBe("no-database")
  })

  it("passes the resource only to a tool that uses the database", async () => {
    const dir = await project()
    let connects = 0
    const database: DatabaseResource = {
      describe: "localhost:5432/app",
      connect: () => {
        connects++
        return Promise.reject(new Error("not in a unit test"))
      },
    }
    let seen: unknown = "unset"
    const noDb = defineTool({
      ...dbStub,
      database: "none",
      async run(ctx) {
        seen = ctx.database
        return { ok: true, changes: [], diagnostics: [] }
      },
    }) as Tool
    await invoke(noDb, {}, { ...opts(dir), database })
    expect(seen).toBeUndefined()
    expect(connects).toBe(0)
    await expect(
      invoke(dbStub, {}, { ...opts(dir), database })
    ).rejects.toThrow("not in a unit test")
    expect(connects).toBe(1)
  })
})

// Каталог інструментів не має заглушки з обома осями запису (див. «no tool
// writes both the schema and the data»), тож матриця її не будує
const INVOKE_CASES = PERMIT_CASES.filter(
  (c) => !(c.database === "write" && c.data === "write")
)

describe("invoke permits by every axis", () => {
  it.each(INVOKE_CASES.map((c) => [label(c), c] as const))(
    "%s",
    async (_, c) => {
      let runs = 0
      const tool = stubOf(c, async () => {
        runs++
        return { ok: true, changes: [], diagnostics: [] }
      })
      // Тека не читається: заглушка нічого не пише й не компілює
      const r = await invoke(
        tool,
        {},
        {
          ...opts("/nonexistent/simetra-axes/metadata"),
          readOnly: c.readOnly,
          allowDatabaseWrite: c.allowDatabaseWrite,
          allowDataWrite: c.allowDataWrite,
          database: databaseStub,
          data: dataStub,
        }
      )
      expect(runs === 1).toBe(expectedPermit(c))
      if (expectedPermit(c)) {
        expect(r.refusal).toBeUndefined()
        return
      }
      const reason = permits(tool, { ...c, allowDatabaseWrite: true })
        ? "database-write-disabled"
        : permits(tool, { ...c, allowDataWrite: true })
          ? "data-write-disabled"
          : "read-only"
      expect(r.refusal?.reason).toBe(reason)
      if (reason === "read-only") expect(c.readOnly).toBe(true)
    }
  )
})

describe("data as a launch resource", () => {
  const dir = "/nonexistent/simetra-data/metadata"
  const reader = stubOf({ files: "read", database: "none", data: "read" })

  it("a data tool without a data resource is refused with the hint", async () => {
    const r = await invoke(reader, {}, opts(dir))
    expect(r.refusal).toEqual({
      reason: "no-data",
      message: noDataHint(undefined, "cli"),
    })
  })

  it("the hint names the variable chosen at launch", async () => {
    const r = await invoke(reader, {}, { ...opts(dir), dataEnv: "APP_DATA" })
    expect(r.refusal?.message).toBe(noDataHint("APP_DATA", "cli"))
  })

  it("read-only is decided before the missing data resource", async () => {
    const writer = stubOf({ files: "read", database: "none", data: "write" })
    const r = await invoke(
      writer,
      {},
      { ...opts(dir), readOnly: true, allowDataWrite: true }
    )
    expect(r.refusal?.reason).toBe("read-only")
  })

  it("the data write flag is decided before the missing data resource", async () => {
    const writer = stubOf({ files: "read", database: "none", data: "write" })
    const r = await invoke(writer, {}, { ...opts(dir), channel: "mcp" })
    expect(r.refusal?.reason).toBe("data-write-disabled")
    expect(r.refusal?.message).toContain(ALLOW_DATA_WRITE_FLAG)
  })

  it("the missing database is decided before the missing data resource", async () => {
    const both = stubOf({ files: "read", database: "read", data: "read" })
    const r = await invoke(both, {}, opts(dir))
    expect(r.refusal?.reason).toBe("no-database")
  })

  it("the missing data resource is decided before confirmation", async () => {
    const destructive = { ...reader, destructive: true } as Tool
    const r = await invoke(destructive, {}, opts(dir))
    expect(r.refusal?.reason).toBe("no-data")
  })

  it("passes the resource only to a tool with the data axis", async () => {
    const seen: Partial<ToolContext>[] = []
    const record: Tool["run"] = async (ctx) => {
      seen.push({ data: ctx.data, allowRightsWrite: ctx.allowRightsWrite })
      return { ok: true, changes: [], diagnostics: [] }
    }
    const o = {
      ...opts(dir),
      allowDataWrite: true,
      allowRightsWrite: true,
      data: dataStub,
    }
    for (const data of DATA_ACCESS)
      await invoke(
        stubOf({ files: "read", database: "none", data }, record),
        {},
        o
      )
    // `allowRightsWrite` — лише інструменту, що пише дані: читанню прапорець
    // прав нічого не дає
    expect(seen).toEqual([
      { data: undefined, allowRightsWrite: undefined },
      { data: dataStub, allowRightsWrite: undefined },
      { data: dataStub, allowRightsWrite: true },
    ])
  })

  it("a data writer without the rights flag sees it off", async () => {
    let seen: boolean | undefined
    const writer = stubOf(
      { files: "read", database: "none", data: "write" },
      async (ctx) => {
        seen = ctx.allowRightsWrite
        return { ok: true, changes: [], diagnostics: [] }
      }
    )
    await invoke(
      writer,
      {},
      { ...opts(dir), allowDataWrite: true, data: dataStub }
    )
    expect(seen).toBe(false)
  })
})

describe("noDataHint", () => {
  it.each(["cli", "mcp"] as const)(
    "names the launch flags on %s and the empty variable when given",
    (channel) => {
      const general = noDataHint(undefined, channel)
      expect(general).toContain("--data-url-env")
      expect(general).toContain("--as")
      expect(noDataHint("MY_DATA_URL", channel)).toContain("MY_DATA_URL")
    }
  )
})

/** Заглушка `plan`: артефакт пише `invoke`, а не інструмент. */
const artifactStub = (path: string) =>
  defineTool({
    name: "plan",
    description: "Artifact stub.",
    input: z.strictObject({}),
    files: "write",
    database: "none",
    data: "none",
    destructive: false,
    async run(ctx) {
      return {
        ok: true,
        changes: [],
        diagnostics: [],
        artifacts: [{ path, content: `${ctx.root}\n` }],
      }
    },
  }) as Tool

describe("plan artifacts", () => {
  it("are written under plans/ next to the metadata directory", async () => {
    const dir = await project()
    const before = await snapshotOf(dir)
    const r = await invoke(artifactStub("plans/a.plan.json"), {}, opts(dir))
    expect(r.ok).toBe(true)
    expect(r.written).toBe(true)
    expect(r.artifacts).toEqual(["plans/a.plan.json"])
    const root = dirname(resolve(dir))
    expect(await readFile(join(root, "plans/a.plan.json"), "utf8")).toBe(
      `${root}\n`
    )
    expect(await snapshotOf(dir)).toEqual(before)
  })

  it("take the project root from the metadata directory itself", async () => {
    // Запуск із самої теки метаданих (`dir = "."`) не кладе `plans/` у неї:
    // `<dir>/.` ламає наївний `dirname` так само, як `.`, без зміни cwd
    const dir = await project()
    const r = await invoke(
      artifactStub("plans/b.plan.json"),
      {},
      opts(`${dir}/.`)
    )
    expect(r.written).toBe(true)
    expect(existsSync(join(dir, "plans"))).toBe(false)
    expect(existsSync(join(dirname(dir), "plans/b.plan.json"))).toBe(true)
  })

  it("are not written by a dry run", async () => {
    const dir = await project()
    const r = await invoke(
      artifactStub("plans/c.plan.json"),
      {},
      {
        ...opts(dir),
        dryRun: true,
      }
    )
    expect(r.written).toBe(false)
    expect(r.artifacts).toEqual(["plans/c.plan.json"])
    expect(existsSync(join(dirname(dir), "plans"))).toBe(false)
  })

  it("outside plans/ are refused before touching the disk", async () => {
    const dir = await project()
    for (const path of ["metadata/x.plan.json", "plans/../x.plan.json", "x"]) {
      const r = await invoke(artifactStub(path), {}, opts(dir))
      expect(r.refusal?.reason, path).toBe("refused")
      expect(r.written).toBe(false)
    }
    expect(existsSync(join(dirname(dir), "x.plan.json"))).toBe(false)
    expect(existsSync(join(dir, "x.plan.json"))).toBe(false)
  })
})

/** Заглушка інструмента осі `artifact`: пише лише свій артефакт. */
const artifactTool = () =>
  defineTool({
    name: "plan",
    description: "Artifact tool stub.",
    input: z.strictObject({}),
    files: "artifact",
    database: "none",
    data: "none",
    destructive: false,
    async run() {
      return {
        ok: true,
        changes: [],
        diagnostics: [],
        artifacts: [{ path: "plans/d.plan.json", content: "{}\n" }],
      }
    },
  }) as Tool

const applyInput = {
  plan: "plans/initial-0123456789ab.plan.json",
  planHash: "a".repeat(64),
}

/** Поля об'єктної схеми входу MCP. */
const mcpFields = (tool: Tool): string[] => {
  const schema = mcpInputSchema(tool)
  return schema instanceof z.ZodObject ? Object.keys(schema.shape) : []
}

describe("files axis", () => {
  it("plan and apply write only their artifacts", () => {
    // Спека designer §3.2: одна вісь для «пише лише plans/»
    expect(planTool.files).toBe("artifact")
    expect(applyTool.files).toBe("artifact")
    expect(toolByName("promote")!.files).toBe("write")
  })

  it("dryRun exists only for tools that write files", () => {
    // Перегляд має сенс лише для змін теки метаданих: інструмент осі
    // `artifact` нічого не показує наперед, а `dryRun` у `apply` обійшов би
    // підтвердження
    for (const t of TOOLS) {
      expect(mcpFields(t).includes("dryRun"), t.name).toBe(t.files === "write")
      expect("dry-run" in (toolCommand(t).args ?? {}), t.name).toBe(
        t.files === "write"
      )
    }
  })

  it("apply has no dryRun", async () => {
    const schema = mcpInputSchema(applyTool)
    expect(schema.safeParse({ ...applyInput, confirm: true }).success).toBe(
      true
    )
    expect(
      schema.safeParse({ ...applyInput, confirm: true, dryRun: true }).success
    ).toBe(false)
    const run = vi.fn<Tool["run"]>()
    const cli = await runTool(
      { ...applyTool, run } as Tool,
      {
        _: [applyInput.plan, await project()],
        "plan-hash": applyInput.planHash,
        yes: true,
        "dry-run": true,
      },
      () => Promise.resolve("")
    )
    expect(cli.exitCode).toBe(2)
    expect(cli.stderr).toContain("apply has no --dry-run")
    expect(run).not.toHaveBeenCalled()
    const unconfirmed = await invoke(
      { ...applyTool, run } as Tool,
      applyInput,
      {
        ...opts(await project()),
        allowDatabaseWrite: true,
        database: {
          describe: "db.example.test:5432/app",
          connect: () => Promise.reject(new Error("must not connect")),
        },
      }
    )
    expect(unconfirmed.refusal?.reason).toBe("unconfirmed")
    expect(run).not.toHaveBeenCalled()
  })

  it("apply with dryRun commits nothing", async () => {
    // Канали такого входу не дають, але `invoke` на них не покладається:
    // `dryRun` інструмента без перегляду — відмова до `run`, а не
    // підтверджене застосування
    let connects = 0
    const database: DatabaseResource = {
      describe: "db.example.test:5432/app",
      connect: () => {
        connects++
        return Promise.reject(new Error("must not connect"))
      },
    }
    for (const tool of [applyTool, planTool, toolByName("compile")!]) {
      const run = vi.fn<Tool["run"]>()
      const r = await invoke(
        { ...tool, run } as Tool,
        tool === applyTool ? applyInput : {},
        {
          ...opts(await project()),
          allowDatabaseWrite: true,
          dryRun: true,
          confirmed: true,
          database,
        }
      )
      expect(r.refusal?.reason, tool.name).toBe("dry-run-unsupported")
      expect(r.written).toBe(false)
      expect(run).not.toHaveBeenCalled()
    }
    expect(connects).toBe(0)
  })

  it("read-only forbids an artifact tool", async () => {
    for (const tool of [planTool, applyTool]) {
      expect(
        permits(tool, { readOnly: true, allowDatabaseWrite: true }),
        tool.name
      ).toBe(false)
      expect(
        permits(tool, { readOnly: false, allowDatabaseWrite: true }),
        tool.name
      ).toBe(true)
    }
    const dir = await project()
    const r = await invoke(artifactTool(), {}, { ...opts(dir), readOnly: true })
    expect(r.refusal?.reason).toBe("read-only")
    expect(existsSync(join(dirname(dir), "plans"))).toBe(false)
  })

  it("an artifact tool writes its artifacts without a preview", async () => {
    const dir = await project()
    const before = await snapshotOf(dir)
    const r = await invoke(artifactTool(), {}, opts(dir))
    expect(r.written).toBe(true)
    expect(r.artifacts).toEqual(["plans/d.plan.json"])
    expect(existsSync(join(dirname(dir), "plans/d.plan.json"))).toBe(true)
    expect(await snapshotOf(dir)).toEqual(before)
  })

  it("an artifact tool cannot return directory changes (type level)", () => {
    // Зміни теки в інструмента осі `artifact` виключає тип, а не перевірка
    // після `run`: у `apply` база вже змінена, коли такий дефект побачив би
    // `invoke`. Негативний випадок — `@ts-expect-error`, його ловить typecheck
    const change: FileChange = { path: CURRENCY, content: "{}" }
    expectTypeOf<RunOutcome<undefined, "artifact">["changes"]>().toEqualTypeOf<
      readonly []
    >()
    expectTypeOf<RunOutcome<undefined, "write">["changes"]>().toEqualTypeOf<
      FileChange[]
    >()
    void defineTool({
      name: "plan",
      description: "Artifact tool stub with changes.",
      input: z.strictObject({}),
      files: "artifact",
      database: "none",
      data: "none",
      destructive: false,
      // @ts-expect-error — `changes` осі `artifact` — лише порожній кортеж
      run: async () => ({ ok: true, changes: [change], diagnostics: [] }),
    })
    // Ширша анотація результату `run` не обходить вісь: `F` береться лише з
    // `files`, тож `RunOutcome<D, FilesAccess>` — помилка типу
    void defineTool({
      name: "apply",
      description: "Artifact tool stub with a widened annotation.",
      input: z.strictObject({}),
      files: "artifact",
      database: "none",
      data: "none",
      destructive: false,
      // @ts-expect-error — результат із ширшою віссю не підходить осі `artifact`
      run: async (): Promise<RunOutcome<undefined, FilesAccess>> => ({
        ok: true,
        changes: [change],
        diagnostics: [],
      }),
    })
    // Інструмент з `data` без `present` каналам нічого б не показав
    // @ts-expect-error — `present` обов'язкове, коли `D` не `undefined`
    void defineTool({
      name: "explain",
      description: "Tool with data and no presentation.",
      input: z.strictObject({}),
      files: "read",
      database: "none",
      data: "none",
      destructive: false,
      run: async (): Promise<RunOutcome<{ x: number }, "read">> => ({
        ok: true,
        changes: [],
        diagnostics: [],
        data: { x: 1 },
      }),
    })
    // Інструмент осі `write` ті самі зміни повертати може
    void defineTool({
      name: "create",
      description: "Write tool stub with changes.",
      input: z.strictObject({}),
      files: "write",
      database: "none",
      data: "none",
      destructive: false,
      run: async () => ({ ok: true, changes: [change], diagnostics: [] }),
    })
  })
})

describe("noDatabaseHint", () => {
  it("names the environment variable and nothing else", () => {
    for (const channel of ["cli", "mcp"] as const) {
      const hint = noDatabaseHint("MY_DB_URL", channel)
      expect(hint).toContain("MY_DB_URL")
      expect(hint).not.toContain(DEFAULT_DATABASE_URL_ENV)
    }
  })

  it("tells the command line to export the variable, not to restart a server", () => {
    const hint = noDatabaseHint("MY_DB_URL", "cli")
    expect(hint).not.toMatch(/restart|server/i)
    expect(hint).toContain("--database-url-env")
  })

  it("tells the MCP server to set the variable in its environment and restart", () => {
    expect(noDatabaseHint("MY_DB_URL", "mcp")).toMatch(/restart/)
  })
})
