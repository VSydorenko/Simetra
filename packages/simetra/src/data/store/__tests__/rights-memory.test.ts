import { describe, expect, it } from "vitest"
import type { CatalogEntry, RightsSnapshot } from "simetra/model"
import {
  SCOPE_KIND_ID,
  catalogEntry,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import { pairId } from "../epoch"
import { rememberedReads } from "../rights"
import type { ServerPort } from "../source"
import { ORG, TASK, settle, setup, watch } from "./core-support"
import {
  T,
  grant,
  orgRoot,
  readRow,
  scopes,
  snapshotOf,
  taskR,
} from "./rights-support"
import { K2, S, row } from "./store-support"
import { openRow } from "./verdict-world"

/*
 * Пам'ять відповіді прав (`rights.ts::rememberedReads`) — кеш рішення про
 * права: вона живе в бар'єрі одного стану прав і мусить зникати разом з ним.
 * Кожен кейс ядра спершу питає пару за старого стану: холодна пам'ять нічого не
 * доводила б.
 */

/** The snapshot counts how many times its rights were looked through. */
function counted(snapshot: RightsSnapshot) {
  const seen = { times: 0 }
  const { rights } = snapshot
  const watched = Object.defineProperty({ ...snapshot }, "rights", {
    get() {
      seen.times++
      return rights
    },
  })
  return { snapshot: watched, seen }
}
const object = (over: Partial<CatalogEntry>) =>
  catalogEntry({ scopeKindId: SCOPE_KIND_ID, rights: catalogRights(), ...over })

describe("the memory of the read answers of one snapshot", () => {
  it("looks through the rights once for a pair, allowed or denied", () => {
    const { snapshot, seen } = counted(scopes(S))
    const allowed = rememberedReads(snapshot)
    for (let n = 0; n < 3; n++)
      expect([allowed(S, taskR), allowed(T, taskR)]).toEqual([true, false])
    expect(seen.times).toBe(2)
  })

  it("tells apart a missing scope, an empty one and a scope with the separator of an id", () => {
    // Пари, які збігалися б за склеєним ключем: `a\0b` + `c` і `a` + `b\0c`.
    const long = object({ id: "a\u0000b", name: "Long", kindLabel: "long" })
    const short = object({ id: "a", name: "Short", kindLabel: "short" })
    const snapshot = snapshotOf(
      [
        readRow("", { object: "short" }),
        readRow("b\u0000c", { object: "short" }),
      ],
      ["", "c", "b\u0000c"]
    )
    const questions = [
      [null, short, false],
      ["", short, true],
      ["", long, false],
      ["c", long, false],
      ["b\u0000c", short, true],
    ] as const
    // Обидва порядки: перша відповідь не сміє стати відповіддю на другу пару.
    for (const order of [questions, [...questions].reverse()]) {
      const allowed = rememberedReads(snapshot)
      for (const [scope, entry, expected] of [...order, ...order])
        expect([scope, allowed(scope, entry)]).toEqual([scope, expected])
    }
  })

  it("keeps at most `max` scopes of an object, and the answers stay right", () => {
    const { snapshot, seen } = counted(scopes(S))
    const allowed = rememberedReads(snapshot, 2)
    expect([allowed(S, taskR), allowed(T, taskR)]).toEqual([true, false])
    expect(allowed("another", taskR)).toBe(false)
    expect(seen.times).toBe(3)
    // Третій скоуп почав пам'ять спочатку: перший суддя питає знову.
    expect([allowed("another", taskR), allowed(S, taskR)]).toEqual([
      ...[false, true],
    ])
    expect(seen.times).toBe(4)
  })
})

describe("the memory does not outlive the snapshot", () => {
  const PAIR = pairId(TASK, T)
  /** The verdict of a new read over a row of T: stored or not. */
  const stored = (w: Awaited<ReturnType<typeof openRow>>) => {
    w.write(
      (s) =>
        void w.rows.put(
          s,
          { ...row(K2, 1, { org: T }), versionEpoch: "e".repeat(64) },
          w.start(),
          true
        )
    )
    return w.rows.get(K2) !== undefined
  }

  it("a widening: the pair denied before is allowed", async () => {
    const w = await openRow(scopes(S))
    expect([w.epochs.denied(PAIR), stored(w)]).toEqual([true, false])
    await w.rights(scopes(S, T))
    expect([w.epochs.denied(PAIR), stored(w)]).toEqual([false, true])
    w.close()
  })

  it("a narrowing: the pair allowed before is denied", async () => {
    const w = await openRow(scopes(S, T))
    expect(w.epochs.denied(PAIR)).toBe(false)
    await w.rights(scopes(S))
    expect([w.epochs.denied(PAIR), stored(w)]).toEqual([true, false])
    w.close()
  })
})

// Вікно відкриває осідання `create`, а не знімок: бар'єр і його пам'ять ті самі.
it("the window of a created root opens over a pair already remembered as denied", async () => {
  let release = () => {}
  let answer: unknown
  const held = new Promise<void>((resolve) => (release = resolve))
  const { core, fake, reads } = setup({
    ...{ rightsSnapshot: true, objects: [taskR, orgRoot] },
    epoch: "e".repeat(64),
    server: ({ server }): ServerPort => ({
      read: (items) => server.read(items),
      // Сервер уже створив корінь, а відповідь ще летить: скоуп R відомий.
      run: async (request) => {
        answer = await server.run(request)
        await held
        return answer
      },
    }),
  })
  grant(fake, scopes(S))
  core.requestRights()
  // Перше читання дає сесії епоху версій: без неї рядок `create` не пишеться.
  fake.insert(ORG, { ref: S })
  watch(core.view({ kind: "full", object: ORG }))
  await settle()
  const { epochs } = coreInternals(core)
  const create = core.create(ORG, {}).settled
  await settle()
  const { changes } = answer as { changes: { scope: string }[] }
  const root = changes[0]!.scope
  const pair = pairId(TASK, root)
  const snapshot = core.rights()?.snapshot
  expect(epochs.denied(pair)).toBe(true)
  fake.holdRights = true
  release()
  const result = await create
  await settle()
  expect(result).toMatchObject({ ok: true, rows: [{ key: root }] })
  expect(core.rights()?.snapshot).toBe(snapshot)
  expect(epochs.denied(pair)).toBe(false)
  // Знімок без R знімає вікно: заборона повертається.
  fake.releaseRights()
  await settle()
  expect(epochs.denied(pair)).toBe(true)
  reads.stop()
  core.close("disposed")
})
