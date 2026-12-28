import type { CardSnapshot, Mutation, RereadAnswer } from "simetra/data"
import type { CatalogEntry, CommandError } from "simetra/model"
import {
  createFormController,
  type FormController,
  type FormContent,
  type NewRecordPorts,
} from "simetra/ui/model"
import { expect } from "vitest"
import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import { fakeReader, fakeWriter, snapshot } from "./form-ports"

// Новий запис над фейковими портами: одна обв'язка на шапку й на рядки ТЧ.

export const SCOPE = "00000000-0000-4000-8000-0000000000b1"
export const EMPTY = snapshot(undefined, { status: "ready" })
export const LOST: CommandError = {
  code: "command.unavailable",
  fate: "unknown",
}

export function opened(
  entry: CatalogEntry = catalogEntry(),
  defaults: Readonly<Record<string, unknown>> = { status: "Open" },
  /** Код форми й провадження. */
  more: Pick<NewRecordPorts, "handler" | "onHandlerError" | "fill"> & {
    readonly posting?: NewRecordPorts["writer"]["posting"]
  } = {}
) {
  const { posting, ...code } = more
  const reader = fakeReader()
  reader.set(EMPTY)
  const answers: ((answer: RereadAnswer) => void)[] = []
  const writer = fakeWriter()
  const keys: (string | undefined)[] = []
  /** Вміст кожного створення, як його дістав порт. */
  const contents: FormContent[] = []
  /** Його рядки ТЧ. */
  const sent: FormContent["tabularSections"][] = []
  /** Ключ кожного запису наявного рядка. */
  const updated: string[] = []
  const form = createFormController({
    target: { new: true, entry, scope: SCOPE, timezone: "Europe/Kyiv" },
    open: () => ({
      ...reader,
      reread: () =>
        new Promise<RereadAnswer>((resolve) => void answers.push(resolve)),
    }),
    writer: {
      update(key, content, base) {
        updated.push(key)
        return writer.update(content, base)
      },
      create(key, content): Mutation {
        keys.push(key)
        contents.push(content)
        sent.push(content.tabularSections)
        return writer.update(content, { expectedVersion: 0 })
      },
      defaults: () => defaults,
      ...(posting === undefined ? {} : { posting }),
    },
    ...code,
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
    contents,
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
