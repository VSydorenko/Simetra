import { vi } from "vitest"
import { frozenValues, channelTopic, type RightsSnapshot } from "simetra/model"
import { SCOPE_KIND_ID } from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import { visibleRow } from "../object-store"
import { QUIET_MS } from "../receiver"
import type { OwnerScope } from "../section-store"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import type { FakeSource } from "../testing/fake-source"
import type {
  CoreLimits,
  Key,
  ServerRow,
  Values,
  ViewSpec,
  Writer,
} from "../types"
import {
  advanceTo,
  writeInto,
  ORG,
  TASK,
  isKeys,
  readsOf,
  settle,
  setup,
  task,
  taskValues,
  watch,
  type FakeRead,
} from "./core-support"
import { journalOfCore } from "./mark-journal"
import { grant, orgRoot, taskR } from "./rights-support"
import { K1, S, row } from "./store-support"

/*
 * Ядро зі знімком прав, сигналами й тіньовим журналом позначок: спільна сцена
 * властивості видимості, приймача й хвоста.
 */

const E = "e".repeat(64)
const MAX = 6

/** The change channel of the tasks of S. */
export const CHANNEL = channelTopic({
  kind: "changes",
  scopeKindId: SCOPE_KIND_ID,
  scope: S,
  object: task.id,
})

/** A core with rights whose marks come from their real authors. */
export async function openWorld(
  first: RightsSnapshot,
  objects = [taskR, orgRoot],
  more: Partial<CoreLimits> = {}
) {
  const signals = createFakeSignalTransport()
  const limits = { tombstonesMax: MAX, ...more }
  const options = { rightsSnapshot: true, objects, epoch: E, limits, signals }
  const { core, fake, reads, inspect } = setup(options)
  const journal = journalOfCore(core)
  const { epochs, objects: states } = coreInternals(core)
  const { rows, sections } = states.get(TASK)!
  // Рядки задач пише сам кейс; хвіст ядра відповіді не дістає.
  fake.hold = (read) => read.object === TASK
  const rights = async (snapshot: RightsSnapshot) => {
    grant(fake, snapshot)
    core.requestRights()
    await settle()
  }
  await rights(first)
  watch(core.view({ kind: "full", object: ORG }))
  await settle()
  const commit = (fn: (w: Writer) => unknown) => core.commit(fn, core.token())
  const write = writeInto(core)
  const answer = (title: string, values: Values = {}): ServerRow => ({
    ...row(K1, 1, { title, ...values }),
    versionEpoch: E,
  })
  return {
    ...{ core, fake, signals, journal, epochs, rows, sections },
    ...{ rights, commit, write, answer, defects: inspect.defects },
    /** A read starts: every mark so far is older than it. */
    start: () => epochs.next(),
    put: (at: number, title: string, values?: Values) =>
      write((s) => rows.put(s, answer(title, values), at, true)),
    lines: (at: number, scope: OwnerScope, version = 1) =>
      write((s) => {
        const read = [version, E, at, scope, "owner-section"] as const
        sections.put(
          s,
          K1,
          "lines",
          [{ key: K1, values: frozenValues({ at }) }],
          ...read
        )
      }),
    drop: () =>
      write((s) => {
        rows.own(s, K1)
        rows.disown(s, K1)
      }),
    /** Pushes every tombstone and `hide` mark out of `epochs`. */
    evict() {
      for (let n = 0; n < MAX; n++) {
        epochs.bury(`Catalog.Other\u0000${n}`)
        epochs.hide(`Catalog.Other\u0000${n}`)
      }
    },
    shown: () => {
      const e = rows.get(K1)
      return e && visibleRow(e)?.title
    },
    linesAt: () => sections.get(K1, "lines")?.lines[0]?.values.at,
    close() {
      reads.stop()
      core.close("disposed")
    },
  }
}

const ofTask = (read: FakeRead) => read.object === TASK
let signals = 0

/** The one row of S most cases need. */
const rowOfS = (fake: FakeSource): void =>
  void fake.insert(TASK, taskValues(1, { ref: K1, title: "10" }))

/**
 * The world whose server holds the row in S, or what `fill` puts there, and
 * whose view has read it.
 */
export async function openRow(
  first: RightsSnapshot,
  spec: ViewSpec = { kind: "full", object: TASK },
  limits: Partial<CoreLimits> = {},
  fill: (fake: FakeSource) => void = rowOfS
) {
  const w = await openWorld(first, undefined, limits)
  const { core, fake, epochs, rows } = w
  const until = advanceTo(epochs)
  fake.hold = undefined
  fill(fake)
  // Число в `title` — епоха читання, що його принесло.
  until(10)
  const view = core.view(spec)
  watch(view)
  await settle()
  return {
    ...{ ...w, view, until },
    hold: () => void (fake.hold = ofTask),
    pending: () => fake.pending.filter(ofTask),
    /** The key reads that wait: the tail, a signal, a confirmation. */
    keyReads: () => fake.pending.filter((r) => ofTask(r) && isKeys(r)).length,
    /** Every task read the server got. */
    reads: () => readsOf(fake, TASK).length,
    /** A signal of the change channel of S; its batch closes. */
    async signal(version: number, key: Key = K1) {
      w.signals.emit(CHANNEL, {
        ...{ id: String(++signals), object: task.id, op: "update" },
        ...{ keys: { id: key }, row_ver: version },
      })
      await vi.advanceTimersByTimeAsync(QUIET_MS)
      await settle()
    },
    /** A system re-read of the views on the screen. */
    async reread() {
      void core.revalidate(TASK, { visibleOnly: true })
      await settle()
    },
    /** Every waiting read ends, and those it asks for: by default an answer. */
    async drain(end = (read: FakeRead) => read.answer()) {
      for (let n = 0; fake.pending.some(ofTask); n++) {
        if (n > 20) throw new Error("the reads do not end")
        end(fake.take(ofTask))
        await settle()
      }
    },
    entry: () => {
      const e = rows.get(K1)
      return {
        shown: e && visibleRow(e)?.title,
        hidden: e?.removed === undefined && e?.stale.hidden !== undefined,
        removed: e?.removed !== undefined,
        min: e?.stale.minVersion?.v,
      }
    },
  }
}
export type OpenRow = Awaited<ReturnType<typeof openRow>>
