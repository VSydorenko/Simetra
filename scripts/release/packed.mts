// Хеші запакованих tarball-ів: job `package` фіксує їх у виході job-а, а job
// `publish` звіряє з ними завантажений артефакт. Лише вбудовані модулі node:
// `publish` працює без `node_modules`.
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

/** Ім'я файла → sha256 для кожного `.tgz` у теці. */
export function hashDir(dir: string): Record<string, string> {
  const hashes: Record<string, string> = {}
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".tgz")) continue
    hashes[file] = createHash("sha256")
      .update(readFileSync(join(dir, file)))
      .digest("hex")
  }
  return hashes
}

/**
 * Розбіжності між очікуваними й фактичними хешами. Порожній список — теки
 * збігаються: ні зайвого, ні відсутнього файла, ні іншого вмісту. Порожній
 * набір теж розбіжність: артефакт без tarball-ів не має що підтверджувати.
 */
export function diffHashes(
  expected: Record<string, string>,
  actual: Record<string, string>
): string[] {
  const problems: string[] = []
  if (Object.keys(expected).length === 0) problems.push("no expected hashes")
  for (const [file, hash] of Object.entries(expected)) {
    if (!(file in actual)) problems.push(`missing: ${file}`)
    else if (actual[file] !== hash) problems.push(`hash differs: ${file}`)
  }
  for (const file of Object.keys(actual)) {
    if (!(file in expected)) problems.push(`unexpected: ${file}`)
  }
  return problems
}
