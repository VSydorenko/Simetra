// Тестова накладка шаблону: реквізит `DateTime` у картці й списку `Client` і
// пояс проєкту, відмінний від поясу сервера й браузера. Шаблон такого реквізиту
// не має, тож накладка — його копія з правкою двох файлів метаданих.
import { execFile } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { copyTemplate } from "./template-copy"

/** Пояс проєкту накладки. */
export const PROJECT_ZONE = "Europe/Kyiv"

type Metadata = Record<string, unknown> & { attributes?: unknown[] }

async function editMetadata(
  dir: string,
  file: string,
  edit: (metadata: Metadata) => Metadata
): Promise<void> {
  const path = join(dir, "metadata", file)
  const metadata = JSON.parse(await readFile(path, "utf8")) as Metadata
  await writeFile(path, JSON.stringify(edit(metadata), null, 2))
}

/** Копія шаблону з реквізитом `Client.dueAt`; прибирає її `removeCopies`. */
export async function momentTemplate(): Promise<string> {
  const dir = await copyTemplate("moment")
  await editMetadata(dir, "project.meta.json", (project) => ({
    ...project,
    timezone: PROJECT_ZONE,
  }))
  await editMetadata(dir, "catalogs/Client/Client.meta.json", (client) => ({
    ...client,
    attributes: [
      ...(client.attributes ?? []),
      {
        id: "3f0c5a0e-6a0f-4b7e-9d55-1b7f7c3f1402",
        name: "dueAt",
        physicalName: "due_at",
        title: { en: "Due at" },
        type: "DateTime",
      },
    ],
  }))
  await promisify(execFile)(
    process.execPath,
    [join(dir, "scripts/generate-catalogs.mjs")],
    { cwd: dir }
  )
  return dir
}
