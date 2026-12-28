// Порожній варіант шаблону (`scripts/strip-demo.mjs`): копія без демо-об'єктів
// з власним довідником проходить `generate`, `typecheck` і збірку. Код хоста
// демо-об'єктів не знає, тож гейт ловить кожен новий вузол, що назвав
// демо-об'єкт поза `src/demo-config.ts` і `src/server/object-modules.ts`.
import { execFile } from "node:child_process"
import { createRequire } from "node:module"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { afterAll, describe, expect, it } from "vitest"
import { copyTemplate, removeCopies, viteBuild } from "./template-copy"

const exec = promisify(execFile)
afterAll(removeCopies)

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false
  )

async function run(dir: string, script: string, args: string[] = []) {
  try {
    return await exec(process.execPath, [script, ...args], {
      cwd: dir,
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string }
    throw new Error(`${script} failed:\n${e.stdout ?? ""}${e.stderr ?? ""}`)
  }
}

describe("template without the demo objects", () => {
  it("regenerates, typechecks and builds with an own catalog", async () => {
    const dir = await copyTemplate("strip-demo")
    await run(dir, join(dir, "scripts/strip-demo.mjs"), [dir])

    for (const gone of [
      "metadata/catalogs/Client",
      "metadata/catalogs/Contract",
      "metadata/catalogs/Country",
      "metadata/catalogs/ClientFile",
      "metadata/catalogs/Product",
      "metadata/enumerations/ClientStatus",
      "metadata/documents/GoodsReceipt",
      "metadata/documents/GoodsIssue",
      "metadata/accumulation-registers/Stock",
      "metadata/accumulation-registers/Sales",
      "metadata/information-registers/ProductPrices",
      "metadata/reports/Sales",
      "metadata/reports/Stock",
      "metadata/subsystems/Main",
      "metadata/subsystems/Sales",
      "metadata/subsystems/Warehouse",
      "metadata/roles/WarehouseKeeper",
      "metadata/roles/ClientFileUploader",
      "metadata/roles/ClientOwner",
      "metadata/roles/ClientReader",
      "metadata/roles/Administrator",
      "src/routes/clients",
      "src/routes/contracts",
      "src/routes/countries",
      "src/routes/products",
      "src/routes/goods-receipts",
      "src/routes/goods-issues",
      "src/routes/reports",
      "src/routes/registers",
      "src/server/stock-shortage.ts",
      "scripts/seed.mjs",
    ])
      expect(await exists(join(dir, gone)), gone).toBe(false)
    const manifest = JSON.parse(
      await readFile(join(dir, "package.json"), "utf8")
    )
    expect(manifest.scripts.seed).toBeUndefined()
    for (const file of ["runtime-catalog.json", "client-catalog.json"]) {
      const text = await readFile(join(dir, "generated", file), "utf8")
      expect(text).not.toContain('"Client"')
      expect(text).not.toContain('"Contract"')
      expect(text).not.toContain('"Country"')
      expect(text).not.toContain("ClientFile")
      expect(text).not.toContain("ClientReader")
      expect(text).not.toContain("Administrator")
      expect(text).not.toContain('"Product"')
      expect(text).not.toContain("ClientStatus")
      expect(text).not.toContain("Goods")
      expect(text).not.toContain('"Stock"')
      expect(text).not.toContain("ProductPrices")
      expect(text).not.toContain("Warehouse")
    }
    const tree = await readFile(join(dir, "src/routeTree.gen.ts"), "utf8")
    expect(tree).not.toContain("clients")
    // Реєстр Start дописує плагін Vite, а не генератор маршрутів
    expect(tree).toContain("declare module '@tanstack/react-start'")

    // Власний довідник споживача з роллю поверх порожнього шаблону: без
    // ролі, що його читає, об'єкт не потрапляє до каталогів
    const write = async (path: string, value: unknown) => {
      await mkdir(dirname(join(dir, path)), { recursive: true })
      await writeFile(join(dir, path), JSON.stringify(value))
    }
    await write("metadata/catalogs/Note/Note.meta.json", {
      id: "0b6a6ad0-5d8f-4b8c-9a3e-6a1f2c4e7d10",
      kind: "Catalog",
      name: "Note",
      physicalName: "note",
      kindLabel: "note",
      scope: "none",
      title: { en: "Notes" },
      ownership: ["owner"],
      attributes: [
        {
          id: "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f",
          name: "owner",
          physicalName: "owner_id",
          title: { en: "Owner" },
          type: "Ref",
          ref: { kind: "Catalog", name: "Users" },
        },
      ],
    })
    await write("metadata/roles/NoteOwner/NoteOwner.meta.json", {
      id: "6f0e1a3c-2b7d-4c55-8e39-0d4f7a9b1c22",
      kind: "Role",
      name: "NoteOwner",
      assignedOn: "everyUser",
      grants: [
        {
          grant: {
            objects: [{ kind: "Catalog", name: "Note" }],
            actions: ["read"],
            extent: "own",
          },
        },
      ],
    })
    // Повторний запуск не затирає власні метадані й конфіг споживача
    await expect(
      run(dir, join(dir, "scripts/strip-demo.mjs"), [dir])
    ).rejects.toThrow(/no demo objects left/)
    expect(await exists(join(dir, "metadata/catalogs/Note"))).toBe(true)
    await run(dir, join(dir, "scripts/generate-catalogs.mjs"))
    const client = await readFile(
      join(dir, "generated/client-catalog.json"),
      "utf8"
    )
    expect(client).toContain('"Note"')

    const tsc = join(
      dirname(
        createRequire(join(dir, "package.json")).resolve(
          "@typescript/native/package.json"
        )
      ),
      "bin/tsc"
    )
    await run(dir, tsc, ["--noEmit"])
    await viteBuild(dir)
  })
})
