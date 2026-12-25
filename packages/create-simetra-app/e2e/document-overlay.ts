// Тестова накладка шаблону: документ `Order` з рядками, довідник `Product`, роль
// і маршрути списку, картки й нового запису. Шаблон документа ще не має, тож
// файли лежать у `document-overlay/` у тій формі, у якій лягли б у нього.
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { App } from "./fixtures"
import { overlayTemplate } from "./template-overlay"

const LAYER = join(import.meta.dirname, "document-overlay")

/**
 * Копія шаблону з документом; прибирає її `removeCopies`. `over` — теки з тим
 * самим деревом поверх документа: інший тест докладає ними своє (регістр,
 * проведення), а не копіює накладку.
 */
export const documentTemplate = (...over: string[]): Promise<string> =>
  overlayTemplate("document", { layers: [LAYER, ...over] })

/** Засів `Product 1` … `Product <count>`; у базі специфікації — один раз. */
export async function seedProducts(
  { query }: Pick<App, "query">,
  count = 5
): Promise<void> {
  for (let i = 1; i <= count; i++)
    await query(
      "INSERT INTO app.product (id, code, description) VALUES ($1, $2, $3)",
      [randomUUID(), `P${String(i).padStart(8, "0")}`, `Product ${i}`]
    )
}
