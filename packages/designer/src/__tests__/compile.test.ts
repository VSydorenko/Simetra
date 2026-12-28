import { readdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { TOOL_PIPELINE } from "./helpers/budget"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  MESSAGES,
  type Locale,
} from "simetra/compiler"
import { renderDesiredState } from "simetra/schema"
import { readMetadataDir } from "../io/metadata-dir"
import { runTool, type CliArgs } from "../cli/command"
import { toolByName } from "../tools/catalog"
import { project, snapshotOf, useTmpProjects } from "./helpers/catalog"
import { expectClean } from "../../../simetra/test/support"

const REFERENCE = resolve(__dirname, "../../../../examples/reference/metadata")

useTmpProjects()

const compileCli = (args: CliArgs) => runTool(toolByName("compile")!, args)

/** Копія референсного домену, у якого в одному файлі знято `id`. */
async function brokenCopy(): Promise<string> {
  const dir = await project()
  const file = join(dir, "catalogs/Currency/Currency.meta.json")
  const json = JSON.parse(await readFile(file, "utf8")) as Record<
    string,
    unknown
  >
  delete json.id
  await writeFile(file, JSON.stringify(json, null, 2))
  return dir
}

/** Тека поруч із `metadata` у тимчасовому проєкті: існує батько, самої теки немає. */
async function outDir(): Promise<string> {
  return join(await project(), "..", "out")
}

// Команда компіляції через адаптер, зокрема над цілим референсним доменом — бюджет `TOOL_PIPELINE`
describe("simetra compile", TOOL_PIPELINE, () => {
  it("reference domain compiles", async () => {
    const r = await compileCli({ _: [REFERENCE], locale: "en", format: "text" })
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain("0 error(s)")
  })

  it("reads the form file of an object from disk", async () => {
    const dir = await project()
    const form = "catalogs/Currency/Currency.form.ts"
    await writeFile(join(dir, form), "export default {}\n")
    expect((await readMetadataDir(dir)).get(form)).toBe("export default {}\n")
  })

  it("errors give exit code 1 with file:line:col", async () => {
    const dir = await brokenCopy()
    const r = await compileCli({ _: [dir], locale: "en", format: "text" })
    expect(r.exitCode).toBe(1)
    const line = r.stdout
      .split("\n")
      .find((l) => l.includes("identity.id-missing"))
    expect(line).toBeDefined()
    expect(line).toMatch(
      new RegExp(
        `^${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/catalogs/Currency/Currency\\.meta\\.json:\\d+:\\d+ error identity\\.id-missing `
      )
    )
    expect(r.stdout).not.toContain(" 0 error(s)")
  })

  it("json format is the diagnostic list", async () => {
    const dir = await brokenCopy()
    const r = await compileCli({ _: [dir], locale: "en", format: "json" })
    const list = JSON.parse(r.stdout) as Record<string, unknown>[]
    expect(Array.isArray(list)).toBe(true)
    const d = list.find((x) => x.code === "identity.id-missing")
    expect(d).toMatchObject({ dir, file: expect.any(String) })
    expect(d?.range).toBeDefined()
  })

  it("uk locale", async () => {
    const dir = await brokenCopy()
    const r = await compileCli({ _: [dir], locale: "uk", format: "json" })
    const list = JSON.parse(r.stdout) as {
      code: string
      message: string
      params?: Record<string, string | number>
    }[]
    const d = list.find((x) => x.code === "identity.id-missing")!
    expect(d.message).toBe(MESSAGES["identity.id-missing"].uk(d.params ?? {}))
    expect(d.message).not.toBe(
      MESSAGES["identity.id-missing"].en(d.params ?? {})
    )
  })

  it("missing dir gives exit code 2", async () => {
    const r = await compileCli({
      _: [join(await project(), "nope")],
      locale: "en",
      format: "text",
    })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("error:")
  })

  it("--out writes snapshot, sql, types, runtime and client catalogs", async () => {
    const out = await outDir()
    const r = await compileCli({
      _: [REFERENCE],
      out,
      locale: "en",
      format: "text",
    })
    expect(r.exitCode).toBe(0)
    expect((await readdir(out)).sort()).toEqual([
      "client-catalog.json",
      "desired-state.sql",
      "entities.d.ts",
      "interface-names.d.ts",
      "object-forms.ts",
      "object-modules.server.ts",
      "runtime-catalog.json",
      "snapshot.json",
    ])
    const model = (await compile(await readMetadataDir(REFERENCE))).model!
    expect(await readFile(join(out, "desired-state.sql"), "utf8")).toBe(
      renderDesiredState(model).sql
    )
    expect(await readFile(join(out, "client-catalog.json"), "utf8")).toBe(
      `${JSON.stringify(buildClientCatalog(buildRuntimeCatalog(model), model), null, 2)}\n`
    )
  })

  it("no --out writes nothing", async () => {
    const dir = await project()
    const before = await snapshotOf(dir)
    await compileCli({ _: [dir], locale: "en", format: "text" })
    expect(await snapshotOf(dir)).toEqual(before)
  })

  it("invalid locale gives exit code 2", async () => {
    const r = await compileCli({
      _: [REFERENCE],
      locale: "xx" as Locale,
      format: "text",
    })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("--locale")
  })

  it("--out with several dirs gives exit code 2 and writes nothing", async () => {
    const out = await outDir()
    const r = await compileCli({
      _: [REFERENCE, REFERENCE],
      out,
      locale: "en",
      format: "text",
    })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain("--out")
    await expect(readdir(out)).rejects.toThrow()
  })

  it("trailing slash does not double the separator", async () => {
    const r = await compileCli({
      _: [`${REFERENCE}/`],
      locale: "en",
      format: "text",
    })
    expect(r.stdout).not.toContain("//")
  })
})

describe("readMetadataDir", () => {
  it("reads sql-debt.json at the root: without it the debt ratchet sees an empty list", async () => {
    const dir = await project()
    await writeFile(
      join(dir, "sql/app/debt.sql"),
      "CREATE VIEW app.v AS SELECT 1 AS one;\n"
    )
    await writeFile(join(dir, "README.md"), "not metadata\n")
    const unlisted = await compile(await readMetadataDir(dir))
    expect(unlisted.diagnostics.map((d) => d.code)).toEqual(["sql.debt-grows"])

    await writeFile(
      join(dir, "sql-debt.json"),
      JSON.stringify({ units: ["view:app.v"] })
    )
    const files = await readMetadataDir(dir)
    expect(files.has("sql-debt.json")).toBe(true)
    expect(files.has("README.md")).toBe(false)
    expectClean(await compile(files), { allow: ["rights.scope-kind-unread"] })
  })
  it("reads <base>.functions.json next to its .sql", async () => {
    const dir = await project()
    await writeFile(
      join(dir, "sql/app/approvals.sql"),
      "CREATE FUNCTION app.approve() RETURNS void LANGUAGE sql VOLATILE SET search_path = '' AS $$ select $$;\n"
    )
    // Файл без id: якщо читач його бачить, стадія 2 назве саме його.
    await writeFile(
      join(dir, "sql/app/approvals.functions.json"),
      JSON.stringify({
        functions: [{ function: { name: "approve" }, callers: [] }],
      })
    )
    const files = await readMetadataDir(dir)
    expect(files.has("sql/app/approvals.functions.json")).toBe(true)
    const result = await compile(files)
    expect(result.diagnostics.map((d) => [d.code, d.file, d.pointer])).toEqual([
      [
        "identity.id-missing",
        "sql/app/approvals.functions.json",
        "/functions/0/id",
      ],
    ])
  })
})
