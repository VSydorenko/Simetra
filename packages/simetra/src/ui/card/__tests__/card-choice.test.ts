// @vitest-environment jsdom
import { act, cleanup } from "@testing-library/react"
import {
  createElement,
  Fragment,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
  operationFromWire,
  type CatalogEntry,
  type CatalogEntrySection,
  type DocumentBody,
  type WireOperation,
} from "simetra/model"
import {
  key,
  readsOf,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import type { FakeSource } from "../../../data/store/testing/fake-source"
import {
  catalogEntrySection,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { namedColumns } from "../../fields"
import type { ListChoice } from "../../list/list-choice"
import type { OfferedColumns } from "../../list/list-columns"
import {
  OBJECT,
  documentsCatalog,
  documentsEntry,
} from "../../settings/__tests__/documents.support"
import { at, fillColumns } from "../../settings/__tests__/port.support"
import { useSectionChoice } from "../card-choice"
import { CardHost } from "../card-host"
import { flush, opened } from "./new-card.support"

/**
 * Вибір людини для табличних частин картки: один документ, один писар, зріз на
 * кожну секцію. Таблиці вибору ще не показують, тож зріз читає проба всередині
 * справжньої картки — на місці таблиці секції.
 */

const probe = vi.hoisted(() => ({
  section: undefined as
    ((props: { section: unknown }) => ReactNode) | undefined,
}))
vi.mock("../section-frame", async (importOriginal) => {
  const real = await importOriginal<typeof import("../section-frame")>()
  return {
    ...real,
    SectionBox: (props: Parameters<typeof real.SectionBox>[0]) =>
      createElement(
        Fragment,
        null,
        createElement(real.SectionBox, props),
        createElement(probe.section!, { section: props.section })
      ),
  }
})

const PARTS_ID = "00000000-0000-4000-8000-0000000000a7"
const withIds = (section: CatalogEntrySection): CatalogEntrySection => ({
  ...section,
  attributes: section.attributes.map((a) => ({
    ...a,
    id: `${section.id}#${a.name}`,
  })),
})
const LINES = withIds(catalogEntrySection())
const PARTS = withIds(
  catalogEntrySection({
    id: PARTS_ID,
    name: "parts",
    table: { schema: "public", name: "task_parts" },
  })
)
const offeredOf = (section: CatalogEntrySection): OfferedColumns => {
  const columns = namedColumns(section, undefined)
  return { available: columns, usual: columns }
}
const OFFERED = {
  [LINES.id]: offeredOf(LINES),
  [PARTS.id]: offeredOf(PARTS),
}
const names = offeredOf(LINES).usual.map(({ name }) => name)
const A = offeredOf(LINES).usual[0]!.attribute.id!
const B = offeredOf(PARTS).usual[0]!.attribute.id!

/** Чи показано таблиці: вкладка картки знімає їх і ставить наново. */
let tables: { shown: boolean; listeners: Set<() => void> }
const frames: Record<string, ListChoice[]> = {}
probe.section = function Place({ section }) {
  const shown = useSyncExternalStore(
    (listener) => {
      tables.listeners.add(listener)
      return () => tables.listeners.delete(listener)
    },
    () => tables.shown
  )
  return shown ? createElement(Probe, section as CatalogEntrySection) : null
}
function Probe({ id }: CatalogEntrySection) {
  ;(frames[id] ??= []).push(useSectionChoice(id, OFFERED[id]!))
  return null
}
const holdDocuments = (fake: FakeSource) => {
  fake.hold = (read) => read.query?.object.name === documents.name
}

let documents: CatalogEntry
beforeAll(async () => {
  const { rights, ...rest } = documentsEntry(await documentsCatalog())
  expect(rights).toBeDefined()
  documents = rest
})
beforeEach(() => {
  tables = { shown: true, listeners: new Set() }
  for (const id of Object.keys(frames)) delete frames[id]
})

const kept = (sections: object) => ({
  kind: "cardVariant",
  format: 1,
  sections,
})

async function mount(
  body?: unknown,
  options: {
    /** Картка наявного запису замість нового. */
    saved?: true
    /** Застосунок особистих документів не тримає. */
    nowhere?: true
    /** Права зберегти вибір немає. */
    denied?: true
    sections?: readonly CatalogEntrySection[]
    prepare?(fake: FakeSource): void
  } = {}
) {
  const o = await opened({
    entry: { tabularSections: [...(options.sections ?? [LINES, PARTS])] },
    // Право лише на читання: створити свій документ людина не може.
    targets: options.nowhere
      ? []
      : [
          options.denied
            ? { ...documents, rights: catalogRights() }
            : documents,
        ],
    ...(options.saved && {
      host: ({ object }) => createElement(CardHost, { object, id: key(1) }),
    }),
    seed(fake) {
      fillColumns(fake)
      if (body !== undefined)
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
      options.prepare?.(fake)
    },
  })
  const serve = o.fake.server.run
  const run = vi.spyOn(o.fake.server, "run")
  const now = (section: CatalogEntrySection) => frames[section.id]!.at(-1)!
  return {
    ...o,
    written: run,
    /** Сервер без підміни. */
    serve,
    now,
    lines: () => now(LINES),
    parts: () => now(PARTS),
    /** Дії одного такту, без кадру між ними. */
    doing: (action: () => void) => act(async () => action()),
    showTables: (shown: boolean) =>
      act(async () => {
        tables.shown = shown
        for (const listener of [...tables.listeners]) listener()
        await settle()
      }),
    reads: () => readsOf(o.fake, OBJECT).length,
    /** Тіла документів, які не позначено. */
    stored: () => {
      const keys = run.mock.calls.flatMap(([request]) => {
        const wire = (request as { operation?: WireOperation }).operation
        const op = wire && operationFromWire(o.fake.index, wire)
        return op?.ok === true && "id" in op.value
          ? [op.value.id as string]
          : []
      })
      return [...new Set([key(500), ...keys])]
        .flatMap((k) => o.fake.row(OBJECT, k)?.values ?? [])
        .filter((values) => values.deletionMark !== true)
        .map((values) => values.body)
    },
  }
}

describe("the choice of a card", () => {
  it.each([
    ["a new record", {}],
    ["a saved one", { saved: true as const }],
  ])("%s: each section gets its own slice of one document", async (_, card) => {
    const o = await mount(
      kept({
        [LINES.id]: { columns: [A], widths: { [A]: 300 } },
        [PARTS.id]: { widths: { [B]: 200 } },
      }),
      card
    )
    expect(o.lines().columns?.map(({ attribute }) => attribute.id)).toEqual([A])
    expect(o.lines().widths).toEqual({ [A]: 300 })
    expect(o.parts().columns?.map(({ name }) => name)).toEqual(names)
    expect(o.parts().widths).toEqual({ [B]: 200 })
    // Перелік і тіло, хоч секцій дві.
    expect(o.reads()).toBe(2)
  })

  it("changes of two sections before the first write is answered all get into the body", async () => {
    const o = await mount()
    let answer = () => {}
    o.written.mockImplementationOnce(
      (...request) =>
        new Promise((resolve) => {
          answer = () => resolve(o.serve(...request))
        })
    )
    await o.doing(() => {
      o.lines().setWidths({ [A]: 300 }, "after-pause")
      o.parts().setWidths({ [B]: 200 }, "now")
    })
    await o.doing(() => o.lines().setWidths({ [A]: 310 }, "now"))
    // Перший запис ще без відповіді: другий чекає на нього.
    expect(o.written).toHaveBeenCalledTimes(1)
    answer()
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({
        [LINES.id]: { widths: { [A]: 310 } },
        [PARTS.id]: { widths: { [B]: 200 } },
      }),
    ])
  })

  it("a section or a column this build does not know stays in the body", async () => {
    const gone = { columns: ["x/y"], widths: { "x/y": 90 } }
    const o = await mount(
      kept({ "gone#section": gone, [LINES.id]: { columns: [A, "x/y"] } })
    )
    await o.doing(() => o.lines().setWidths({ [A]: 300 }, "now"))
    await o.doing(() => {
      o.lines().edit!.show(o.lines().columns!)
      o.lines().edit!.save()
    })
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({
        "gone#section": gone,
        [LINES.id]: { columns: [A, "x/y"], widths: { [A]: 300 } },
      }),
    ])
  })

  it("the usual columns of a section leave the others; of the last one — take the document out", async () => {
    const o = await mount(
      kept({
        [LINES.id]: { widths: { [A]: 300 } },
        [PARTS.id]: { widths: { [B]: 200 } },
      })
    )
    await o.doing(() => o.lines().edit!.reset())
    await flush()
    expect(o.lines().widths).toEqual({})
    expect(o.parts().widths).toEqual({ [B]: 200 })
    expect(o.stored()).toStrictEqual([
      kept({ [PARTS.id]: { widths: { [B]: 200 } } }),
    ])
    await o.doing(() => o.parts().edit!.reset())
    await flush()
    expect(o.stored()).toEqual([])
  })

  it("what waits for the pause is written when the card is left", async () => {
    const o = await mount()
    await o.doing(() => o.lines().setWidths({ [A]: 300 }, "after-pause"))
    expect(o.written).not.toHaveBeenCalled()
    cleanup()
    await settle()
    expect(o.stored()).toStrictEqual([
      kept({ [LINES.id]: { widths: { [A]: 300 } } }),
    ])
  })

  it("…and when only the table of the section goes", async () => {
    const o = await mount()
    await o.doing(() => o.lines().setWidths({ [A]: 300 }, "after-pause"))
    await o.showTables(false)
    expect(o.stored()).toStrictEqual([
      kept({ [LINES.id]: { widths: { [A]: 300 } } }),
    ])
  })

  it("is not ready until it is read", async () => {
    const o = await mount(kept({ [LINES.id]: { columns: [A] } }), {
      prepare: holdDocuments,
    })
    expect(o.fake.pending.length).toBeGreaterThan(0)
    expect(o.lines().columns).toBeUndefined()
    expect(o.parts().columns).toBeUndefined()
    o.fake.hold = undefined
    act(() => o.fake.deliverAll())
    await flush()
    expect(o.lines().columns).toHaveLength(1)
    expect(o.parts().columns?.map(({ name }) => name)).toEqual(names)
  })

  it.each([
    ["no place to keep it", { nowhere: true as const }],
    ["no right to keep it", { denied: true as const, prepare: holdDocuments }],
  ])(
    "%s: the usual columns are there without waiting for a read",
    async (_, options) => {
      const o = await mount(undefined, options)
      expect(o.lines().columns?.map(({ name }) => name)).toEqual(names)
      expect(o.lines().edit).toBeUndefined()
      expect(o.lines().problem).toBeUndefined()
    }
  )

  it("nothing to keep them: the widths are of their section and stay while the card is open", async () => {
    const o = await mount(undefined, { nowhere: true })
    await o.doing(() => {
      o.lines().setWidths({ [A]: 300 }, "now")
      o.parts().setWidths({ [B]: 200 }, "now")
    })
    // Інша вкладка картки: таблиця зникла й повернулась.
    await o.showTables(false)
    await o.showTables(true)
    expect(o.lines().widths).toEqual({ [A]: 300 })
    expect(o.parts().widths).toEqual({ [B]: 200 })
    expect(o.written).not.toHaveBeenCalled()
  })

  it("a damaged choice taken out from one section: the widths of all go", async () => {
    const o = await mount({ ...kept({}), extra: 1 })
    expect(o.parts().problem?.kind).toBe("damaged")
    await o.doing(() => {
      o.lines().setWidths({ [A]: 300 }, "now")
      o.parts().setWidths({ [B]: 200 }, "now")
    })
    expect(o.parts().widths).toEqual({ [B]: 200 })
    await o.doing(() => {
      const { problem } = o.lines()
      if (problem?.kind === "damaged") problem.reset()
    })
    await flush()
    expect(o.lines().widths).toEqual({})
    expect(o.parts().widths).toEqual({})
    expect(o.stored()).toEqual([])
    await o.doing(() => o.lines().setWidths({ [A]: 310 }, "now"))
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({ [LINES.id]: { widths: { [A]: 310 } } }),
    ])
  })

  it("a card without sections reads nothing", async () => {
    const o = await mount(undefined, { sections: [] })
    expect(o.c.querySelector('[data-region="card"]')).not.toBeNull()
    expect(o.reads()).toBe(0)
  })
})
