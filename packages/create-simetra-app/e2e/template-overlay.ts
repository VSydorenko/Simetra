// Тестова накладка шаблону: його копія, поверх якої лягають теки шарів і правки
// метаданих, а каталоги згенеровано заново. Спільне накладок e2e.
import { execFile } from "node:child_process"
import { cp, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { copyTemplate } from "./template-copy"

type Metadata = Record<string, unknown> & { attributes?: unknown[] }

/** Правка наявного файлу метаданих накладки. */
export type EditMetadata = (
  file: string,
  edit: (metadata: Metadata) => Metadata
) => Promise<void>

/**
 * Копія шаблону; прибирає її `removeCopies`. `layers` — теки з деревом шаблону
 * (`metadata/…`, `src/routes/…`): наступна лягає поверх попередньої, і файл із
 * тим самим шляхом замінює. `edit` править те, що вийшло.
 */
export async function overlayTemplate(
  label: string,
  {
    layers = [],
    edit,
  }: {
    layers?: readonly string[]
    edit?: (editMetadata: EditMetadata) => Promise<void>
  }
): Promise<string> {
  const dir = await copyTemplate(label)
  for (const layer of layers) await cp(layer, dir, { recursive: true })
  await edit?.(async (file, change) => {
    const path = join(dir, "metadata", file)
    const metadata = JSON.parse(await readFile(path, "utf8")) as Metadata
    await writeFile(path, JSON.stringify(change(metadata), null, 2))
  })
  await promisify(execFile)(
    process.execPath,
    [join(dir, "scripts/generate-catalogs.mjs")],
    { cwd: dir }
  )
  return dir
}
