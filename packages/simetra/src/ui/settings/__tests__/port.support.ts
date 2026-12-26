import { act, cleanup, render } from "@testing-library/react"
import { createElement, useState } from "react"
import { afterEach, beforeAll, expect } from "vitest"
import { cardReader, writerOf } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import {
  operationFromWire,
  operationToWire,
  type CatalogEntry,
} from "simetra/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import { isPage, key, settle } from "../../../data/store/__tests__/core-support"
import {
  createFakeSource,
  type FakeSource,
} from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { CatalogProvider } from "../../catalog"
import type { SettingsDocumentActions } from "../actions"
import type { SettingsDocument } from "../documents"
import { DefaultVariant, type DefaultVariantChoice } from "../default-variant"
import {
  BodySchemasContext,
  SettingsDocuments,
  useSettingsDocument,
  useSettingsDocumentActions,
  type SettingsDocumentList,
} from "../settings-documents"
import {
  NOTE,
  OBJECT,
  SCHEMAS,
  documentsCatalog,
  documentsEntry,
  note,
} from "./documents.support"

/**
 * Порт особистих документів над справжнім ядром даних (#1406): відмову й
 * версію дає фейковий сервер, а не підмінений хук. Файл тесту, що бере це,
 * іде в jsdom.
 */

export const TARGET = "00000000-0000-4000-8000-0000000000f1"
export const OTHER = "00000000-0000-4000-8000-0000000000f2"
export const EPOCH = "e".repeat(64)
export const at = (n: number) =>
  new Date(Date.UTC(2031, 0, 1, 0, 0, n)).toISOString()

let entry: CatalogEntry
beforeAll(async () => {
  // Без контракту прав: права судить DB-тест.
  const { rights, ...rest } = documentsEntry(await documentsCatalog())
  expect(rights).toBeDefined()
  entry = rest
})

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanup()
  for (const undo of cleanups.splice(0)) undo()
})

export const flush = () => act(async () => void (await settle(1_000)))

/**
 * Колонки, які на записі заповнює база: типове значення позначки й службові
 * дати (`now()` в обох на вставці). Фейк зберігає лише те, що прийшло.
 */
export function fillColumns(fake: FakeSource) {
  const serve = fake.server.run
  let clock = 100
  type Request = Parameters<typeof serve>[0]
  type Wire = NonNullable<Request["operation"]>
  const filled = (wire: Wire): Wire => {
    const op = operationFromWire(fake.index, wire)
    if (!op.ok || !("values" in op.value)) return wire
    const now = at(++clock)
    const wired = operationToWire(fake.index, {
      ...op.value,
      values: {
        ...op.value.values,
        ...(op.value.action === "create"
          ? { deletionMark: false, createdAt: now }
          : {}),
        updatedAt: now,
      },
    })
    if (!wired.ok) throw new Error("fillColumns: the row does not encode")
    return wired.value
  }
  fake.server.run = (request) =>
    serve({
      ...request,
      ...(request.operation && { operation: filled(request.operation) }),
      ...(request.batch && { batch: request.batch.map(filled) }),
    } as Request)
}

interface Options {
  opened?: number
  listed?: boolean
  seed?: number
  without?: true
  /** Замість переліку й документа — типовий варіант цілі. */
  chosen?: true
}

/** Документ типового варіанта: значення рядка поверх засіву. */
export const chosen = (
  variant: string,
  extra: Record<string, unknown> = {}
) => ({
  documentKind: "defaultVariant",
  body: { kind: "defaultVariant", format: 1, variant, ...extra },
})

export async function mount(options: Options = {}) {
  const { role, ...ordinary } = entry
  expect(role).toBe("personalVariants")
  const objects = [options.without === true ? ordinary : entry]
  const fake = createFakeSource({ objects, epoch: EPOCH })
  fillColumns(fake)
  const seed = (n: number, values: Record<string, unknown> = {}) =>
    fake.insert(OBJECT, {
      ref: key(n),
      description: `Doc ${n}`,
      documentKind: "note",
      target: TARGET,
      sharing: "personal",
      deletionMark: false,
      createdAt: at(n),
      updatedAt: at(n),
      body: note(`text ${n}`),
      ...values,
    })
  for (let n = 1; n <= (options.seed ?? 2); n++) seed(n)
  const catalog = testCatalog(objects)
  const { runtime, wire } = createTestRuntime({ fake, catalog })
  cleanups.push(() => runtime.dispose())
  const holder = createRuntimeHolder(runtime)

  const seen: {
    list?: SettingsDocumentList
    doc?: SettingsDocument
    actions?: SettingsDocumentActions
    /** Дії другого екземпляра: черги з першим він не ділить. */
    others?: SettingsDocumentActions
    choice?: DefaultVariantChoice
    states: string[]
  } = { states: [] }
  const host: {
    show?: (next: boolean) => void
    open?: (next: string | null) => void
    aim?: (next: string) => void
  } = {}
  function Host() {
    const [listed, show] = useState(options.listed !== false)
    const [id, open] = useState(
      options.opened === undefined ? null : key(options.opened)
    )
    const [target, aim] = useState(TARGET)
    Object.assign(host, { show, open, aim })
    seen.doc = useSettingsDocument({ kind: NOTE, id })
    seen.states.push(seen.doc.state)
    seen.actions = useSettingsDocumentActions()
    seen.others = useSettingsDocumentActions()
    if (!listed) return null
    if (options.chosen === true)
      return createElement(DefaultVariant, {
        target,
        children: (choice) => {
          seen.choice = choice
          return null
        },
      })
    return createElement(SettingsDocuments, {
      kind: NOTE,
      target: TARGET,
      children: (list) => {
        seen.list = list
        return list.documents.map((d) =>
          createElement("li", { key: d.id }, d.name)
        )
      },
    })
  }
  render(
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        BodySchemasContext.Provider,
        { value: SCHEMAS },
        createElement(DataRuntimeProvider, { holder }, createElement(Host))
      )
    )
  )
  await flush()
  return {
    fake,
    wire,
    seed,
    seen,
    holder,
    runtime,
    writer: writerOf(runtime),
    /** Рядок сховища разом зі станом власних мутацій, повз порт. */
    row: (n: number) =>
      cardReader(runtime, { object: OBJECT, id: key(n) }).getSnapshot().row,
    names: () => seen.list!.documents.map((d) => d.name),
    pages: () => fake.log.filter(isPage).length,
    /** Документ із тілом, як його бачить людина на цю мить. */
    ready: () => {
      if (seen.doc?.state !== "ready")
        throw new Error(`the document is ${seen.doc?.state}`)
      return seen.doc
    },
    show: async (next: boolean) => {
      await act(async () => host.show!(next))
      await flush()
    },
    /** Той самий екран для іншої цілі (типовий варіант). */
    aim: async (next: string) => {
      await act(async () => host.aim!(next))
      await flush()
    },
    /** Інша людина на тому самому екрані: рантайм над порожньою базою. */
    swap: async () => {
      const other = createTestRuntime({
        fake: createFakeSource({ objects, epoch: EPOCH }),
        catalog,
      })
      cleanups.push(() => other.runtime.dispose())
      await act(async () => holder.replace(other.runtime))
      await flush()
    },
    open: async (n: number | null) => {
      await act(async () => host.open!(n === null ? null : key(n)))
      await flush()
    },
    run: async <T>(call: (actions: SettingsDocumentActions) => T) => {
      let result: Awaited<T>
      await act(async () => {
        result = await call(seen.actions!)
        await settle(1_000)
      })
      return result!
    },
    /**
     * Дія типового варіанта: вона чекає кадру React, а в одному `act` кадр
     * стоїть до його кінця.
     */
    choose: async <T>(
      call: (choice: DefaultVariantChoice & { available: true }) => Promise<T>
    ): Promise<T> => {
      const { choice } = seen
      if (choice?.available !== true) throw new Error("no choice to make")
      let done: { value: T } | undefined
      const pending = call(choice).then((value) => (done = { value }))
      for (let i = 0; i < 2_000 && done === undefined; i++)
        await act(async () => void (await settle(50)))
      if (done === undefined) throw new Error("the action never settled")
      await pending
      await flush()
      return done.value
    },
    /** Кличе `before` перед записом із номером `n` (від нуля). */
    beforeRun: (before: (n: number) => void) => {
      const serve = fake.server.run
      let n = 0
      fake.server.run = (request) => {
        before(n++)
        return serve(request)
      }
    },
    refresh: async () => {
      await act(async () => {
        seen.list!.refresh()
        await settle(1_000)
      })
    },
    /** Чужий запис: інша вкладка чи пристрій, сигналу немає. */
    foreign: (n: number, values: Record<string, unknown>) =>
      fake.edit(OBJECT, key(n), { updatedAt: at(500), ...values }),
    stored: (n: number) => fake.row(OBJECT, key(n))!.values,
    runs: () => wire.calls.filter((c) => c.request.type === "run"),
  }
}

/** Відмова «документ змінив хтось інший». */
export const conflict = { ok: false, error: { code: "command.conflict" } }
