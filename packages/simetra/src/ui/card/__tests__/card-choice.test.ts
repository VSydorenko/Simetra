// @vitest-environment jsdom
import { act, cleanup } from "@testing-library/react"
import {
  createElement,
  Fragment,
  useSyncExternalStore,
  type FunctionComponent,
  type ReactNode,
} from "react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  CatalogEntry,
  CatalogEntrySection,
  DocumentBody,
} from "simetra/model"
import {
  key,
  readsOf,
  settle,
} from "../../../data/store/__tests__/core-support"
import type { FakeSource } from "../../../data/store/testing/fake-source"
import {
  catalogEntrySection,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { useCatalogEntry } from "../../catalog"
import { namedColumns } from "../../fields"
import type { ListChoice } from "../../list/list-choice"
import type { OfferedColumns } from "../../list/list-columns"
import type { LookChoice } from "../../list/table-look"
import { en } from "../../model/messages"
import { OBJECT } from "../../settings/__tests__/documents.support"
import { drivenChoice } from "../../settings/__tests__/driven-choice.support"
import { fillColumns } from "../../settings/__tests__/port.support"
import { CardTablesProvider, useSectionChoice } from "../card-choice"
import { CardHost } from "../card-host"
import {
  cardBody as kept,
  cardBodyBefore as keptBefore,
  personalDocuments,
  seedChoice,
  storedChoices,
  withIds,
} from "./card-choice.support"
import { flush, opened } from "./new-card.support"

/**
 * Вибір людини для табличних частин картки: один документ, один писар, зріз на
 * кожну секцію. Сам зріз, без таблиці, читає проба всередині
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

/** Документ вибору, який веде тест; без нього — справжній. */
const driven = vi.hoisted(() => ({
  useChoice: undefined as (() => unknown) | undefined,
}))
vi.mock("../../settings/chosen-document", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../settings/chosen-document")>()
  const Driven = (props: { children(choice: unknown): ReactNode }) =>
    props.children(driven.useChoice!())
  return {
    ...real,
    ChosenDocument: (props: Parameters<typeof real.ChosenDocument>[0]) =>
      driven.useChoice === undefined
        ? createElement(real.ChosenDocument, props)
        : createElement(Driven, props as Parameters<typeof Driven>[0]),
  }
})

const PARTS_ID = "00000000-0000-4000-8000-0000000000a7"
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
const [COLUMN_A, COLUMN_C] = OFFERED[LINES.id]!.usual
const A = COLUMN_A!.attribute.id!
const C = COLUMN_C!.attribute.id!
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
  documents = await personalDocuments()
})
beforeEach(() => {
  tables = { shown: true, listeners: new Set() }
  driven.useChoice = undefined
  for (const id of Object.keys(frames)) delete frames[id]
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
    /** Що стоїть замість картки. */
    host?: FunctionComponent<{ object: string }>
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
    ...(options.host && { host: options.host }),
    seed(fake) {
      fillColumns(fake)
      if (body !== undefined) seedChoice(fake, body)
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
    stored: () => storedChoices(o.fake, run),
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

  it("a column this build does not know keeps its place through several changes of one tick", async () => {
    const o = await mount(kept({ [LINES.id]: { columns: [A, "x/y"] } }))
    await o.doing(() => {
      const { edit } = o.lines()
      edit!.show([COLUMN_A!])
      edit!.show([COLUMN_A!, COLUMN_C!])
      edit!.show([COLUMN_C!, COLUMN_A!])
      edit!.show([COLUMN_C!])
      edit!.save()
    })
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({ [LINES.id]: { columns: [C, "x/y"] } }),
    ])
  })

  it("…and when its own written body is read before the answer", async () => {
    const { useChoice, written, read } = drivenChoice<"cardVariant">(
      kept({ [LINES.id]: { columns: [A, "x/y"] } })
    )
    driven.useChoice = useChoice
    const o = await mount()
    for (const columns of [
      [COLUMN_A!],
      [COLUMN_A!, COLUMN_C!],
      [COLUMN_C!, COLUMN_A!],
      [COLUMN_C!],
    ])
      await o.doing(() => o.lines().edit!.show(columns))
    await o.doing(() => o.lines().edit!.save())
    const columns = [C, "x/y"]
    expect(written).toStrictEqual([kept({ [LINES.id]: { columns } })])
    // Той самий ланцюг змін лягає на тіло, яке його вже має.
    await read(written[0]!)
    await o.doing(() => o.lines().setWidths({ [C]: 200 }, "now"))
    expect(written.slice(1)).toStrictEqual([
      kept({ [LINES.id]: { columns, widths: { [C]: 200 } } }),
    ])
  })

  it("a newer build has written its choice meanwhile: the change stays, and the person is told to reload", async () => {
    const o = await mount(kept({ [LINES.id]: { columns: [A] } }))
    const newer = { ...kept({ [LINES.id]: { columns: [C] } }), format: 9 }
    o.fake.edit(OBJECT, key(500), { body: newer as unknown as DocumentBody })
    await o.doing(() => o.lines().setWidths({ [A]: 300 }, "now"))
    await flush()
    expect(o.lines().widths).toEqual({ [A]: 300 })
    expect(document.body.textContent).toContain(en["outcome.staleClient"])
    expect(o.stored()).toEqual([newer])
  })

  it("a choice of format 1 is read whole, and the first save writes format 2", async () => {
    const gone = { columns: ["x/y"], widths: { "x/y": 90 } }
    const lines = { columns: [A, "x/y"], widths: { [A]: 300 } }
    const o = await mount(
      keptBefore({ "gone#section": gone, [LINES.id]: lines })
    )
    expect(o.lines().columns?.map(({ attribute }) => attribute.id)).toEqual([A])
    expect(o.lines().widths).toEqual({ [A]: 300 })
    await o.doing(() => o.parts().setWidths({ [B]: 200 }, "now"))
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({
        "gone#section": gone,
        [LINES.id]: lines,
        [PARTS.id]: { widths: { [B]: 200 } },
      }),
    ])
  })

  it("the usual columns of a section leave its look and the other sections", async () => {
    const look = { stripes: false }
    const parts = { widths: { [B]: 200 }, look: { lines: true } }
    const o = await mount(
      kept({
        [LINES.id]: { columns: [A], widths: { [A]: 300 }, look },
        [PARTS.id]: parts,
      })
    )
    await o.doing(() => o.lines().edit!.reset())
    await flush()
    expect(o.lines().columns?.map(({ name }) => name)).toEqual(names)
    expect(o.lines().widths).toEqual({})
    expect(o.stored()).toStrictEqual([
      kept({ [LINES.id]: { look }, [PARTS.id]: parts }),
    ])
  })

  it("the look of a section: no empty one in the body, and its defaults leave all the rest", async () => {
    const mine = { columns: [A], widths: { [A]: 300 } }
    const parts = { widths: { [B]: 200 }, look: { lines: true } }
    const o = await mount(kept({ [LINES.id]: mine, [PARTS.id]: parts }))
    const unset = { stripes: undefined } as unknown as LookChoice
    await o.doing(() => o.lines().edit!.setLook(unset))
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({ [LINES.id]: mine, [PARTS.id]: parts }),
    ])
    expect(o.lines().look.stripes).toBe(true)
    await o.doing(() => o.lines().edit!.setLook({ stripes: false }))
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({
        [LINES.id]: { ...mine, look: { stripes: false } },
        [PARTS.id]: parts,
      }),
    ])
    await o.doing(() => o.lines().edit!.resetLook())
    await flush()
    expect(o.stored()).toStrictEqual([
      kept({ [LINES.id]: mine, [PARTS.id]: parts }),
    ])
    expect(o.parts().look.lines).toBe(true)
  })

  it("the columns are the same object after a width is written and read again", async () => {
    const o = await mount(kept({ [LINES.id]: { columns: [A, "x/y"] } }))
    const before = o.lines().columns
    expect(before).toHaveLength(1)
    const reads = o.reads()
    await o.doing(() => o.lines().setWidths({ [A]: 300 }, "now"))
    await flush()
    expect(o.reads()).toBeGreaterThan(reads)
    expect(o.lines().widths).toEqual({ [A]: 300 })
    expect(o.lines().columns).toBe(before)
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

  it("two cards of one object in one page: neither loses what the other chose", async () => {
    const cards: Record<string, ListChoice>[] = [{}, {}]
    const Slice = (props: { at: number; id: string }) => {
      cards[props.at]![props.id] = useSectionChoice(
        props.id,
        OFFERED[props.id]!
      )
      return null
    }
    const Two = ({ object }: { object: string }) => {
      const entry = useCatalogEntry(object)
      return createElement(
        Fragment,
        null,
        ...[0, 1].map((at) =>
          createElement(CardTablesProvider, {
            key: at,
            entry,
            children: [LINES.id, PARTS.id].map((id) =>
              createElement(Slice, { key: id, at, id })
            ),
          })
        )
      )
    }
    const gone = { widths: { "x/y": 90 } }
    const o = await mount(kept({ "gone#section": gone }), { host: Two })
    const width = async (
      at: number,
      id: string,
      column: string,
      px: number
    ) => {
      await o.doing(() => cards[at]![id]!.setWidths({ [column]: px }, "now"))
      await flush()
    }
    await width(0, LINES.id, A, 300)
    await width(1, PARTS.id, B, 200)
    expect(cards[0]![PARTS.id]!.widths).toEqual({ [B]: 200 })
    await width(0, LINES.id, A, 310)
    expect(o.stored()).toStrictEqual([
      kept({
        "gone#section": gone,
        [LINES.id]: { widths: { [A]: 310 } },
        [PARTS.id]: { widths: { [B]: 200 } },
      }),
    ])
    await o.doing(() => cards[1]![LINES.id]!.edit!.reset())
    await flush()
    expect(cards[0]![LINES.id]!.widths).toEqual({})
    expect(cards[0]![PARTS.id]!.widths).toEqual({ [B]: 200 })
  })

  it("a card without sections reads nothing", async () => {
    const o = await mount(undefined, { sections: [] })
    expect(o.c.querySelector('[data-region="card"]')).not.toBeNull()
    expect(o.reads()).toBe(0)
  })
})
