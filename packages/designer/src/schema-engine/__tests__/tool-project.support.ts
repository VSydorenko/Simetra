import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { query } from "../../__tests__/support/db"
import { databaseResource } from "../../io/database"
import { toolByName } from "../../tools/catalog"
import { invoke } from "../../tools/invoke"

/** Справжні інструменти над текою проєкту й тестовою ціллю. */

const ENV = "SIMETRA_DATABASE_URL"

export const call = (
  name: string,
  dir: string,
  url: string,
  input: unknown = {},
  env?: Record<string, string>
) =>
  invoke(toolByName(name)!, input, {
    dir,
    readOnly: false,
    allowDatabaseWrite: true,
    dryRun: false,
    confirmed: true,
    channel: "cli",
    database: databaseResource({ [ENV]: url }, { url: ENV }),
    ...(env === undefined ? {} : { env }),
  })

export async function write(
  dir: string,
  files: Map<string, string>
): Promise<void> {
  await rm(dir, { recursive: true, force: true })
  for (const [path, text] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), text)
  }
}

export async function inProject(
  fn: (dir: string) => Promise<void>
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "simetra-tool-project-"))
  try {
    await mkdir(join(root, "node_modules"))
    await symlink(
      resolve(__dirname, "../../../../simetra"),
      join(root, "node_modules", "simetra"),
      "dir"
    )
    await fn(join(root, "metadata"))
  } finally {
    await rm(root, { recursive: true })
  }
}

/** Що роль читає: таблицю цілою і одну її колонку. */
export const reads = async (
  url: string,
  role: string,
  table: string,
  column: string
) =>
  (
    await query<{ table: boolean; column: boolean }>(
      url,
      `select has_table_privilege($1, $2, 'SELECT') as "table",
              has_column_privilege($1, $2, $3, 'SELECT') as "column"`,
      [role, table, column]
    )
  )[0]

export const OPEN = { table: true, column: true }
export const COLUMN = { table: false, column: true }
export const CLOSED = { table: false, column: false }
