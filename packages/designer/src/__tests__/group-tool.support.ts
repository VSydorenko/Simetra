import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { compile, type CompiledModel } from "simetra/compiler"
import { serializePlan, type PlanArtifact } from "simetra/schema"
import { expect, onTestFinished } from "vitest"
import {
  acceptDebt,
  catalog,
  customTable,
  metaFiles,
  project,
  uuid,
} from "../../../simetra/test/support"
import { idCol } from "../schema-engine/__tests__/move-group.support"
import { withCopy } from "./support/db"

// Спільне файлів, що ведуть групу через інструмент `apply`

export const text = { type: "Text" }
export const old = (n: number, name: string, columns: unknown[]) =>
  customTable(name, {
    id: uuid(n),
    physicalName: `${name.toLowerCase()}s`,
    kindLabel: name.toLowerCase(),
    scope: "none",
    columns: [idCol(n * 10), ...columns],
    primaryKey: { name: `${name.toLowerCase()}s_pkey`, columns: ["id"] },
  })
export const moveTo = (n: number, name: string, attributes: unknown[]) =>
  catalog(name, {
    id: uuid(n),
    physicalName: name.toLowerCase(),
    kindLabel: name.toLowerCase(),
    scope: "none",
    numbering: false,
    attributes,
  })

export const entries = (rest: Record<string, unknown>) =>
  acceptDebt(
    metaFiles({
      "project.meta.json": project({ defaultSchema: "app" }),
      ...rest,
    })
  )
export async function model(
  files: Map<string, string>
): Promise<CompiledModel> {
  const result = await compile(files)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

export async function writeProject(
  artifact: PlanArtifact,
  files: Map<string, string>
): Promise<{ root: string; dir: string; plan: string }> {
  const root = await mkdtemp(join(tmpdir(), "simetra-group-tool-"))
  onTestFinished(() => rm(root, { recursive: true }))
  const dir = join(root, "metadata")
  for (const [path, content] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  await mkdir(join(root, "plans"))
  const plan = "plans/group.plan.json"
  await writeFile(join(root, plan), serializePlan(artifact))
  return { root, dir, plan }
}

/** Копія бази `url` на тому самому сервері: той самий стан, інша база. */
export const withCopyOf = <T>(
  url: string,
  fn: (url: string) => Promise<T>
): Promise<T> => withCopy(`template "${new URL(url).pathname.slice(1)}"`, fn)
