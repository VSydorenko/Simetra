// Тестова накладка шаблону: реквізит `DateTime` у картці й списку `Client` і
// пояс проєкту, відмінний від поясу сервера й браузера. Мова — українська:
// шаблон комітиться англійським, а перший кадр має збігтися в обох. Реквізиту
// такого шаблон не має, тож накладка — його копія з правкою двох файлів метаданих.
import { overlayTemplate } from "./template-overlay"

/** Пояс проєкту накладки. */
export const PROJECT_ZONE = "Europe/Kyiv"

interface Shown {
  list: { columns: readonly string[] }
}

const withColumn = (presentation: unknown, name: string) => {
  const { list, ...rest } = presentation as Shown
  return { ...rest, list: { ...list, columns: [...list.columns, name] } }
}

/** Копія шаблону з реквізитом `Client.dueAt`; прибирає її `removeCopies`. */
export const momentTemplate = (): Promise<string> =>
  overlayTemplate("moment", {
    async edit(editMetadata) {
      await editMetadata("project.meta.json", (project) => ({
        ...project,
        timezone: PROJECT_ZONE,
        defaultLocale: "uk",
      }))
      await editMetadata("catalogs/Client/Client.meta.json", (client) => ({
        ...client,
        attributes: [
          ...(client.attributes ?? []),
          {
            id: "3f0c5a0e-6a0f-4b7e-9d55-1b7f7c3f1402",
            name: "dueAt",
            physicalName: "due_at",
            title: { uk: "Строк", en: "Due at" },
            type: "DateTime",
          },
        ],
        // Список показує оголошені колонки: сам новий реквізит у них не з'явиться
        presentation: withColumn(client.presentation, "dueAt"),
      }))
    },
  })
