import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import config from "../simetra.config.ts"
import { ROOT, runSimetra } from "./run-process.mjs"

// Комітяться лише каталоги рантайму й клієнта, два файли типів (імена коду
// інтерфейсу й сутності: ними типізують модулі об'єктів), реєстрація коду форм,
// яку застосунок передає `simetraApp`, і мапа серверних модулів для рантайму. Решту артефактів
// `compile --out` (знімок, SQL) застосунок не читає.
export const CATALOG_FILES = [
  "runtime-catalog.json",
  "client-catalog.json",
  "interface-names.d.ts",
  "entities.d.ts",
  "object-forms.ts",
  "object-modules.server.ts",
]

/**
 * Компілює проєкт метаданих і кладе в `outDir` каталоги рантайму й клієнта,
 * файли типів, реєстрацію коду форм і мапу модулів (`CATALOG_FILES`).
 */
export async function generateCatalogs(outDir, root = ROOT) {
  const scratch = mkdtempSync(join(tmpdir(), "simetra-template-"))
  try {
    await runSimetra([
      "compile",
      join(root, config.metadataDir),
      "--out",
      scratch,
    ])
    mkdirSync(outDir, { recursive: true })
    for (const file of CATALOG_FILES)
      copyFileSync(join(scratch, file), join(outDir, file))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  await generateCatalogs(join(ROOT, config.generatedDir))
