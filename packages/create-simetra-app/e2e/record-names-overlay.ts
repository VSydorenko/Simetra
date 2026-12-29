// Тестова накладка шаблону: список і картка файлів та два посилання клієнта —
// на файл і на іншого клієнта. Файли в шаблоні ходять лише маршрутами, а
// посилання на запис без назви чи на закритий жодна його картка не показує.
import { join } from "node:path"
import { overlayTemplate, withAttribute } from "./template-overlay"

const LAYER = join(import.meta.dirname, "record-names-overlay")

const reference = (
  id: string,
  name: string,
  title: { uk: string; en: string },
  target: string
) => ({
  ...{ id, name, title, physicalName: `${name}_id`, type: "Ref" },
  ref: { kind: "Catalog", name: target },
})

const ADDED = [
  reference(
    "5b8a9d57-6d0e-4c3b-8a43-0d9a0f6f2c11",
    "partner",
    { uk: "Партнер", en: "Partner" },
    "Client"
  ),
  reference(
    "c1f3b7de-2a94-4f0b-b6cb-7e15d3a86f42",
    "attachment",
    { uk: "Вкладення", en: "Attachment" },
    "ClientFile"
  ),
]

/** Копія шаблону з посиланнями клієнта; прибирає її `removeCopies`. */
export const recordNamesTemplate = (): Promise<string> =>
  overlayTemplate("record-names", {
    layers: [LAYER],
    edit: (editMetadata) =>
      editMetadata("catalogs/Client/Client.meta.json", (client) => ({
        ...client,
        attributes: [...(client.attributes ?? []), ...ADDED],
        // Форма й список показують оголошене: сам реквізит там не з'явиться
        presentation: ADDED.reduce<unknown>(
          (shown, { name }) => withAttribute(shown, name),
          client.presentation
        ),
      })),
  })
