import { channelTopic, type RightsSnapshot } from "simetra/model"
import { SCOPE_KIND_ID } from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import { visibleRow } from "../object-store"
import type { OwnerScope } from "../section-store"
import type { Scope } from "../session"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import type { CoreLimits, ServerRow, Values, Writer } from "../types"
import { ORG, TASK, settle, setup, task, watch } from "./core-support"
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
  const { core, fake, reads } = setup(options)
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
  const write = <X>(fn: (scope: Scope) => X) => {
    let result: X
    commit(() => (result = fn({ assert() {} })))
    return result!
  }
  const answer = (title: string, values: Values = {}): ServerRow => ({
    ...row(K1, 1, { title, ...values }),
    versionEpoch: E,
  })
  return {
    ...{ core, fake, signals, journal, epochs, rows, sections },
    ...{ rights, commit, write, answer },
    /** A read starts: every mark so far is older than it. */
    start: () => epochs.next(),
    put: (at: number, title: string, values?: Values) =>
      write((s) => rows.put(s, answer(title, values), at, true)),
    lines: (at: number, scope: OwnerScope, version = 1) =>
      write((s) => {
        const read = [version, E, at, scope, "owner-section"] as const
        sections.put(s, K1, "lines", [{ key: K1, values: { at } }], ...read)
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
