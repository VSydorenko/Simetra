// Тестова накладка шаблону: документ `Order` з рядками, роль і маршрути списку,
// картки й нового запису. Має те, чого немає в накладних прикладу «Склад»: роль
// `own`, типове значення, дату й примітку рядка. `Product` — із шаблону.
// Іконка — з мапи шаблону (`demo-config.ts`): іконки виду документа в ній немає.
import { join } from "node:path"
import { overlayTemplate } from "./template-overlay"

const LAYER = join(import.meta.dirname, "document-overlay")

/**
 * Копія шаблону з документом; прибирає її `removeCopies`. `over` — теки з тим
 * самим деревом поверх документа: інший тест докладає ними своє (регістр,
 * проведення), а не копіює накладку.
 */
export const documentTemplate = (...over: string[]): Promise<string> =>
  overlayTemplate("document", { layers: [LAYER, ...over] })
