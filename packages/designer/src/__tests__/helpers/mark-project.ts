import { mkdir, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { Operation } from "simetra/model"
import {
  acceptDebt,
  markPropagationLayer,
  policyDomain,
} from "../../../../simetra/test/support"
import { project } from "./catalog"
import { withObjectModule } from "./object-module"

/** Файл підлеглого довідника: `Party` → `Deal` → `Line`. */
export const LINE_FILE = "catalogs/Line/Line.meta.json"
export const LINE = { kind: "Catalog", name: "Line" } as const

/** Файли моделі поширення позначки; `module` — довідник, що має модуль. */
export async function markFiles(
  module?: string
): Promise<ReadonlyMap<string, string>> {
  const files = policyDomain(markPropagationLayer())
  return acceptDebt(
    module === undefined ? files : withObjectModule(files, module)
  )
}

/** Тимчасовий проєкт з {@link markFiles}; прибирає його `useTmpProjects`. */
export async function markProject(module?: string): Promise<string> {
  const dir = await project()
  await rm(dir, { recursive: true })
  for (const [path, content] of await markFiles(module)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  return dir
}

/** Позначка групи `Party`: сама вона модуля не має. */
export const markParty = {
  action: "markDeletion",
  object: { kind: "Catalog", name: "Party" },
  id: "00000000-0000-4000-8000-00000000d001",
  expectedVersion: 1,
  mark: true,
} satisfies Operation
