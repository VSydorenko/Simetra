import {
  CommandFailure,
  type CatalogEntry,
  type CommandError,
} from "simetra/model"
import { vi } from "vitest"
import { createCore, inspectCore, type CoreSession } from "../core"
import {
  createCoreSource,
  createReadLimiter,
  type CoreRunResult,
  type ServerPort,
} from "../source"
import { createFakeSource, type FakeSource } from "../testing/fake-source"
import {
  DEFAULT_CORE_LIMITS,
  type CoreLimits,
  type RowView,
  type ViewHandle,
} from "../types"
import {
  OBJECTS,
  TASK,
  isCard,
  isKeys,
  key,
  readsOf,
  seed,
  settle,
  watch,
} from "./core-support"
import { collectCore } from "./oracles"

export const EPOCH = "e".repeat(64)
export const OTHER_EPOCH = "f".repeat(64)
export const K = key(1)

export interface Port {
  /** Holds each `run` until {@link release}; the server writes on release. */
  hold: boolean
  /** Rewrites the raw value of a `run` answer (`withoutRows`, another epoch). */
  transform: ((value: Record<string, unknown>) => unknown) | undefined
  /** Refuses each `run` with this error instead of serving it. */
  refuse: CommandError | undefined
  runs: number
  /** The `version` requests the server received. */
  versions: number
  /** The wire requests of every `run`, in order. */
  readonly requests: Parameters<ServerPort["run"]>[0][]
  /** Runs on the server right before it serves a `run` (a foreign change). */
  before: (() => void) | undefined
  release(): void
}

export function harness(
  limits?: Partial<CoreLimits>,
  fakeInit: {
    readonly beforeWrite?: readonly string[]
    /** `null` — a database without a version epoch; default {@link EPOCH}. */
    readonly epoch?: string | null
    readonly objects?: readonly CatalogEntry[]
  } = {},
  // Відповідь `run` після декодування — лише для гілок, яких сервер не дає.
  decoded?: (result: CoreRunResult) => CoreRunResult
) {
  const fake = createFakeSource({ objects: OBJECTS, epoch: EPOCH, ...fakeInit })
  const queue: (() => void)[] = []
  const port: Port = {
    hold: false,
    transform: undefined,
    refuse: undefined,
    before: undefined,
    runs: 0,
    versions: 0,
    requests: [],
    release() {
      for (const go of queue.splice(0)) go()
    },
  }
  const serve: ServerPort["run"] = async (request) => {
    if (port.refuse !== undefined) throw new CommandFailure(port.refuse)
    port.before?.()
    const value = (await fake.server.run(request)) as Record<string, unknown>
    return port.transform === undefined ? value : port.transform(value)
  }
  const server: ServerPort = {
    run(request) {
      port.runs++
      port.requests.push(request)
      if (!port.hold) return serve(request)
      return new Promise((resolve, reject) =>
        queue.push(() => void serve(request).then(resolve, reject))
      )
    },
    read(items) {
      port.versions += items.filter((item) => item.type === "version").length
      return fake.server.read(items)
    },
  }
  const created = createCoreSource(
    () => fake.adapter,
    fake.index,
    createReadLimiter(DEFAULT_CORE_LIMITS.readParallel),
    server
  )
  const source =
    decoded === undefined
      ? created
      : {
          ...created,
          run: async (operation: Parameters<typeof created.run>[0]) =>
            decoded(await created.run(operation)),
        }
  const onStaleClient = vi.fn<(object: string) => void>()
  const core = createCore({
    subject: "u1",
    sortLanguage: "en-US",
    timezone: "Europe/Kyiv",
    source,
    index: fake.index,
    log: () => {},
    onStaleClient,
    ...(limits === undefined ? {} : { limits }),
  })
  collectCore(core, fake)
  return { fake, core, port, onStaleClient, inspect: inspectCore(core) }
}

export type Harness = ReturnType<typeof harness>

export const cardOf = (core: CoreSession, k = K): ViewHandle =>
  core.view({ kind: "card", object: TASK, key: k })

export const rowOf = (handle: ViewHandle): RowView =>
  handle.getSnapshot().rows[0]!

export const shown = (view: RowView) => {
  if (view.state === "removed" || view.state === "hidden")
    throw new Error(view.state)
  return view
}

/** A mounted card of a seeded task, loaded. */
export async function mounted(h: Harness) {
  seed(h.fake, 1, 1)
  const card = cardOf(h.core)
  const seen = watch(card)
  await settle()
  return { card, seen, version: shown(rowOf(card)).version }
}

export const keyReads = (fake: FakeSource) =>
  readsOf(fake, TASK).filter((r) => isKeys(r) || isCard(r))

// Відповідь понад бюджет приходить з `rowsOmitted` і без `row` у кожному
// елементі (`data-read.md` «Конверт і обробник»).
export const withoutRows = (value: Record<string, unknown>) => ({
  ...value,
  rowsOmitted: true,
  operations: (value.operations as Record<string, unknown>[]).map(
    ({ previousVersion, writtenVersion }) => ({
      previousVersion,
      writtenVersion,
    })
  ),
})

export const holdReads = (fake: FakeSource) => {
  fake.hold = () => true
}
