import type { Mock } from "vitest"
import {
  operationFromWire,
  type CatalogEntry,
  type CatalogEntrySection,
  type DocumentBody,
  type WireOperation,
} from "simetra/model"
import { key, task } from "../../../data/store/__tests__/core-support"
import type { FakeSource } from "../../../data/store/testing/fake-source"
import {
  OBJECT,
  documentsCatalog,
  documentsEntry,
} from "../../settings/__tests__/documents.support"
import { at } from "../../settings/__tests__/port.support"

/*
 * Вибір колонок для таблиць картки: спільне тестів самого вибору
 * (`card-choice.test.ts`) і таблиці, яка його показує.
 */

/** Вибір тримає колонки за id, а фікстура реквізитам id не дає. */
export const withIds = (section: CatalogEntrySection): CatalogEntrySection => ({
  ...section,
  attributes: section.attributes.map((a) => ({
    ...a,
    id: `${section.id}#${a.name}`,
  })),
})

/** Об'єкт особистих документів, про права на який не питають. */
export async function personalDocuments(): Promise<CatalogEntry> {
  const { rights, ...rest } = documentsEntry(await documentsCatalog())
  if (rights === undefined) throw new Error("the fixture has no rights")
  return rest
}

export const cardBody = (sections: object) => ({
  kind: "cardVariant",
  format: 2,
  sections,
})

/** Тіло, яке записала старіша збірка: без вигляду. */
export const cardBodyBefore = (sections: object) => ({
  ...cardBody(sections),
  format: 1,
})

/** Збережений вибір для картки завдання. */
export const seedChoice = (fake: FakeSource, body: unknown) =>
  fake.insert(OBJECT, {
    ref: key(500),
    description: "cardVariant",
    documentKind: "cardVariant",
    target: task.id,
    sharing: "personal",
    deletionMark: false,
    createdAt: at(1),
    updatedAt: at(1),
    body: body as DocumentBody,
  })

/** Тіла документів, які не позначено: посіяного й записаних крізь `run`. */
export function storedChoices(
  fake: FakeSource,
  run: Mock<FakeSource["server"]["run"]>
): readonly unknown[] {
  const keys = run.mock.calls.flatMap(([request]) => {
    const wire = (request as { operation?: WireOperation }).operation
    const op = wire && operationFromWire(fake.index, wire)
    return op?.ok === true && "id" in op.value ? [op.value.id as string] : []
  })
  return [...new Set([key(500), ...keys])]
    .flatMap((k) => fake.row(OBJECT, k)?.values ?? [])
    .filter((values) => values.deletionMark !== true)
    .map((values) => values.body)
}
