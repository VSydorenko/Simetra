import { cardReader, type DataRuntime } from "simetra/data"
import type { CatalogIndex, DocumentKind } from "simetra/model"
import { readCard } from "./actions"
import { chosenDocuments } from "./chosen-document-rules"
import { documentFields, documentsQuery } from "./documents"

/**
 * Reads the choice of the person for a route loader: the list of the documents
 * and then the one in force, as `ChosenDocument` reads them. A failure is not
 * the loader's: the host reads the rest itself and tells the reason.
 */
// Два читання одне за одним: яке з них чинне, каже лише перелік.
export async function preloadChoice(
  runtime: DataRuntime,
  catalog: CatalogIndex,
  kind: DocumentKind,
  target: string
): Promise<void> {
  const fields = documentFields(catalog)
  if (fields === undefined) return
  const { object } = fields
  try {
    const { status, rows } = await runtime.preload({
      kind: "window",
      object,
      ...documentsQuery(fields, kind, target),
    })
    // Інший стан не каже «вибору немає»: дочитає хост.
    if (status !== "ready" && status !== "refreshing") return
    const id = chosenDocuments(rows, fields, kind, target)[0]?.id
    if (id === undefined) return
    // Рядок уже дав перелік, і `preload` картки бере його без лінивого тіла:
    // він лише тримає вигляд для хоста, а тіло, якого ще немає, дочитує читач.
    const card = await runtime.preload({ kind: "card", object, key: id })
    const row = card.rows[0]
    if (row !== undefined && "values" in row && fields.body.name in row.values)
      return
    await readCard((input) => cardReader(runtime, input), { object, id })
  } catch {
    // Межа виглядів кидає синхронно: список відкривається й без вибору.
  }
}
