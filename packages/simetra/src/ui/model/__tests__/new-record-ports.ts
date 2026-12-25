import type { CardSnapshot, Mutation, RereadAnswer } from "simetra/data"
import type { CatalogEntry, CommandError } from "simetra/model"
import { createFormController, type FormController } from "simetra/ui/model"
import { expect } from "vitest"
import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import type { NewRecordWriter } from "../new-record"
import { fakeReader, fakeWriter, snapshot } from "./form-ports"

// Новий запис над фейковими портами: одна обв'язка на шапку й на рядки ТЧ.

export const SCOPE = "00000000-0000-4000-8000-0000000000b1"
export const EMPTY = snapshot(undefined, { status: "ready" })
export const LOST: CommandError = {
  code: "command.unavailable",
  fate: "unknown",
}

export function opened(entry: CatalogEntry = catalogEntry()) {
  const reader = fakeReader()
  reader.set(EMPTY)
  const answers: ((answer: RereadAnswer) => void)[] = []
  const writer = fakeWriter()
  const keys: (string | undefined)[] = []
  /** Рядки ТЧ кожного створення, як їх дістав порт. */
  const sent: Parameters<NewRecordWriter["create"]>[2][] = []
  /** Ключ кожного запису наявного рядка. */
  const updated: string[] = []
  const form = createFormController({
    target: { new: true, entry, scope: SCOPE },
    open: () => ({
      ...reader,
      reread: () =>
        new Promise<RereadAnswer>((resolve) => void answers.push(resolve)),
    }),
    writer: {
      update(key, values, base) {
        updated.push(key)
        return writer.update({ ...values }, base)
      },
      create(key, values, tabularSections): Mutation {
        keys.push(key)
        sent.push(tabularSections)
        return writer.update({ ...values }, { expectedVersion: 0 })
      },
      defaults: () => ({ status: "Open" }),
    },
  })
  const states: ReturnType<FormController["getState"]>[] = []
  const release = form.subscribe(() => void states.push(form.getState()))
  /** Відповідає на останнє повторне читання над знімком `shown`. */
  const read = async (answer: RereadAnswer, shown?: CardSnapshot) => {
    if (shown !== undefined) reader.show(shown)
    answers.at(-1)!(answer)
    await Promise.resolve()
    await Promise.resolve()
  }
  return {
    reader,
    writer,
    form,
    keys,
    sent,
    updated,
    states,
    answers,
    read,
    release,
  }
}
export type Opened = ReturnType<typeof opened>

export const type = (form: FormController, field: string, value: unknown) =>
  expect(form.getState().change([{ field, value }])).toEqual(["ok"])
