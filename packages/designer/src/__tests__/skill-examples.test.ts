import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { TOOL_PIPELINE } from "./helpers/budget"
import {
  addElement,
  addElementInput,
  applyChanges,
  createObject,
  createObjectInput,
  compile,
} from "simetra/compiler"
import {
  metadataRefSchema,
  readQuerySchema,
  registerSourceSchema,
} from "simetra/model"
import { mcpInputSchema } from "../mcp/tools"
import { TOOLS, toolByName } from "../tools/catalog"
import { addAdoptedTag, project, run, useTmpProjects } from "./helpers/catalog"
import {
  catalog,
  customTable,
  expectClean,
  metaFiles,
  project as projectMeta,
  uuid,
} from "../../../simetra/test/support"
import { stockReportFiles } from "../../../simetra/src/compiler/__tests__/fixtures/stock-report"

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string, file = "SKILL.md") =>
  readFileSync(join(pkgDir, `skills/${name}/${file}`), "utf8")
const skill = read("simetra-metadata")
const peopleAndRights = read(
  "simetra-metadata",
  "references/people-and-rights.md"
)

// Скіли їдуть до споживача, тож приклади в них не мають розходитися з
// каталогом; reference з прикладами інструментів перевіряється так само.
describe.each([
  ["simetra-metadata", skill],
  ["simetra-adoption", read("simetra-adoption")],
  [
    "simetra-metadata agents-over-mcp",
    read("simetra-metadata", "references/agents-over-mcp.md"),
  ],
])("%s skill examples", (_name, text) => {
  it("every json example parses with its tool's input schema", () => {
    const examples = [...text.matchAll(/```json simetra:(\S+)\n([\s\S]*?)```/g)]
    expect(examples.length).toBeGreaterThan(0)
    for (const [, name, body] of examples) {
      const tool = toolByName(name!)
      expect(tool, name).toBeDefined()
      expect(
        mcpInputSchema(tool!).safeParse(JSON.parse(body!)).success,
        name
      ).toBe(true)
    }
  })

  it("every shell example names an existing subcommand", () => {
    const known = new Set<string>([...TOOLS.map((t) => t.name), "mcp", "init"])
    const blocks = [...text.matchAll(/```sh\n([\s\S]*?)```/g)]
    expect(blocks.length).toBeGreaterThan(0)
    for (const [, body] of blocks) {
      for (const line of body!.split("\n")) {
        const m = /^(?:pnpm exec |npx )?simetra\s+(\S+)/.exec(line.trim())
        if (line.trim() === "" || line.trim().startsWith("#")) continue
        expect(m, line).not.toBeNull()
        expect(known.has(m![1]!), line).toBe(true)
      }
    }
  })
})

// Перелік форм і джерел — зі схеми, а не зі списку тут: нова гілка без прикладу
// червонить тест сама. Форми суворі, тож приклад розбирає рівно одна.
describe("data-read examples of the simetra-metadata skill", () => {
  const queries = [
    ...read("simetra-metadata", "references/agents-over-mcp.md").matchAll(
      /```json simetra:data-read\n([\s\S]*?)```/g
    ),
  ].map(([, body]) => (JSON.parse(body!) as { query: object }).query)
  const forms = readQuerySchema.out.options
  const sources = registerSourceSchema(metadataRefSchema).out.options

  it("judges the forms and the sources of the schema, not an empty list", () => {
    expect(forms.length).toBeGreaterThan(0)
    expect(sources.length).toBeGreaterThan(0)
  })

  it.each(forms.map((form) => [Object.keys(form.shape).join(", "), form]))(
    "cover the form { %s }",
    (_keys, form) => {
      expect(queries.some((query) => form.safeParse(query).success)).toBe(true)
    }
  )

  it.each(sources.map((source) => [source.description, source] as const))(
    "cover the register source: %s",
    (_description, source) => {
      expect(
        queries.some(
          (query) => "source" in query && source.safeParse(query.source).success
        )
      ).toBe(true)
    }
  )
})

// Варіант копіюють агенти: імена полів, колонки й межі судить компілятор.
describe("report variant examples of the simetra-metadata skill", () => {
  it("compile in a report over a register of balances", async () => {
    const examples = [
      ...read("simetra-metadata", "references/reports.md").matchAll(
        /```json\n([\s\S]*?)```/g
      ),
    ].filter(([, body]) => body!.includes('"name": "monthsAcross"'))
    expect(examples.length).toBeGreaterThan(0)
    expectClean(
      await compile(
        stockReportFiles((report) => {
          examples.forEach(([, body], i) =>
            report.variants.push({
              id: uuid(9000 + i),
              ...(JSON.parse(body!) as object),
            } as (typeof report.variants)[number])
          )
        })
      ),
      // Фікстура не має ролей: попередження про вид скоупу — не про варіант.
      { allow: ["rights.scope-kind-unread"] }
    )
  })
})

describe("simetra-adoption skill", () => {
  it("has examples of both database tools", () => {
    const text = read("simetra-adoption")
    expect(text).toContain("```json simetra:introspect")
    expect(text).toContain("```json simetra:diff")
  })

  it("the policy example compiles", async () => {
    // Приклад копіюють агенти: форму функції політики й атом судить компілятор
    const [, body] = /```sql simetra:policies\n([\s\S]*?)```/.exec(
      read("simetra-adoption")
    )!
    // Коментар з назвою файлу ділить блок: [преамбула, шлях, sql, шлях, sql]
    const parts = body!.split(/^-- (sql\/\S+\.sql)$/m).slice(1)
    const sql: Record<string, string> = {}
    for (let i = 0; i < parts.length; i += 2) sql[parts[i]!] = parts[i + 1]!
    const table = (n: number, name: string, columns: readonly string[]) =>
      customTable(name, {
        physicalName: name.toLowerCase(),
        rowLevelSecurity: "enabled",
        columns: ["id", ...columns].map((column, i) => ({
          id: uuid(n + i),
          name: column.replace(/_(.)/g, (_, c: string) => c.toUpperCase()),
          physicalName: column,
          type: "UUID",
          notNull: true,
        })),
        primaryKey: { name: `${name.toLowerCase()}_pkey`, columns: ["id"] },
      })
    expectClean(
      await compile(
        metaFiles({
          "project.meta.json": projectMeta({ defaultSchema: "app" }),
          "custom-tables/Members/Members.meta.json": table(8000, "Members", [
            "team_id",
            "user_id",
            "org_id",
          ]),
          "custom-tables/Invoices/Invoices.meta.json": table(8010, "Invoices", [
            "team_id",
            "org_id",
          ]),
          "catalogs/Users/Users.meta.json": catalog("Users", {
            physicalName: "users",
            role: "users",
            scope: "none",
          }),
          ...sql,
          "sql-debt.json": {
            units: [
              "policy:app.invoices.invoices_insert",
              "policy:app.invoices.invoices_read",
            ],
          },
        })
      )
    )
  })
})

// Приклади скілу женуть промоцію: компіляція, промоція й компіляція результату — бюджет `TOOL_PIPELINE`
describe("simetra-metadata skill", TOOL_PIPELINE, () => {
  useTmpProjects()

  it("the promote example promotes an adopted table", async () => {
    // Приклад копіюють агенти: розбору входу замало, мапінг мусить пройти.
    const [, body] = /```json simetra:promote\n([\s\S]*?)```/.exec(skill)!
    const dir = await project()
    await addAdoptedTag(dir)
    const r = await run("promote", dir, JSON.parse(body!))
    expectClean(r, {
      allow: ["interface.not-shown-yet", "rights.scope-kind-unread"],
    })
    expect(r.written).toBe(true)
  })

  it("has an apply example that the MCP schema accepts", () => {
    const [, body] = /```json simetra:apply\n([\s\S]*?)```/.exec(skill)!
    const input = JSON.parse(body!) as Record<string, unknown>
    expect(mcpInputSchema(toolByName("apply")!).safeParse(input).success).toBe(
      true
    )
    expect(input.confirm).toBe(true)
  })

  it("every tool of the catalog is routed in the skill", () => {
    for (const t of TOOLS) expect(skill).toContain(`\`${t.name}\``)
  })

  it("the create example and the add examples on it compile", async () => {
    // Приклад копіюють агенти-споживачі: розбору входу замало, результат
    // мусить пройти компіляцію (зарезервоване ім'я, тип, властивість).
    const examples = (tool: string, text = skill) =>
      [
        ...text.matchAll(
          new RegExp(`\`\`\`json simetra:${tool}\n([\\s\\S]*?)\`\`\``, "g")
        ),
      ].map(([, body]) => JSON.parse(body!) as unknown)
    const o = {
      schemaPath: () => "schema.json",
      newId: () => crypto.randomUUID(),
    }
    const projectOnly = new Map([
      ["project.meta.json", JSON.stringify({ name: "Demo" })],
    ])
    let files: Map<string, string> = projectOnly
    const [create] = examples("create")
    const created = await createObject(
      files,
      createObjectInput.parse(create),
      o
    )
    expect(created.diagnostics).toEqual([])
    files = applyChanges(files, created.changes)
    const adds = examples("add").map((add) => addElementInput.parse(add))
    expect(adds.length).toBeGreaterThan(0)
    for (const add of adds) {
      const result = await addElement(files, add, o)
      expect(result.diagnostics, JSON.stringify(add)).toEqual([])
      files = applyChanges(files, result.changes)
    }
    // Приклад виду скоупу — на власному проєкті з «Користувачами»: вид
    // вимагає скоупу в кожного скоуплюваного об'єкта, зокрема в `Currency`.
    const scopeKinds = examples("add", peopleAndRights).map((add) =>
      addElementInput.parse(add)
    )
    expect(scopeKinds.map((add) => add.objects !== undefined)).toEqual([true])
    const users = await createObject(
      projectOnly,
      createObjectInput.parse({
        kind: "Catalog",
        name: "Users",
        data: { role: "users", scope: "none" },
      }),
      o
    )
    expect(users.diagnostics).toEqual([])
    const base = applyChanges(projectOnly, users.changes)
    const result = await addElement(base, scopeKinds[0]!, o)
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
      JSON.stringify(scopeKinds[0])
    ).toEqual([])
    expect(result.ok).toBe(true)
  })

  it("the package ships the skills folder", () => {
    const pkg = JSON.parse(
      readFileSync(join(pkgDir, "package.json"), "utf8")
    ) as { files: string[] }
    expect(pkg.files).toContain("skills")
  })
})
