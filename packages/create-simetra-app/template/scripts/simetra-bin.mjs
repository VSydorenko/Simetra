import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

/**
 * Шлях до виконуваного файла `simetra` з маніфеста `@simetrajs/designer`:
 * у монорепо це `bin/simetra.mjs`, у пакеті з npm — `dist/main.js` (там
 * `publishConfig.bin`), тож шлях не вгадується за теками пакета.
 */
export function simetraBin() {
  const manifestPath = createRequire(import.meta.url).resolve(
    "@simetrajs/designer/package.json"
  )
  const { bin } = JSON.parse(readFileSync(manifestPath, "utf8"))
  const entry = typeof bin === "string" ? bin : bin?.simetra
  if (entry === undefined) {
    throw new Error("@simetrajs/designer declares no simetra executable")
  }
  return join(dirname(manifestPath), entry)
}
