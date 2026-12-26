import {
  ZERO_UUID,
  channelTopic,
  type CatalogEntry,
  type RightsSnapshot,
} from "simetra/model"
import { runtimeHandleOf } from "../../runtime/handle"
import type { DataRuntime } from "../../runtime/runtime"
import { isCard, isKeys, settle } from "../__tests__/core-support"
import { scopeOf } from "../object-store"
import { QUIET_MS } from "../receiver"
import type { Key, Values } from "../types"
import { TEST_SCOPE, testRuntimeOf } from "./test-runtime"
import { staleKernel } from "./server-transport"

/*
 * Подія сервера для тестів хостів: кожна подія — зміна на фейковому сервері
 * плюс сигнал фейковим каналом, тож клієнт отримує її тим самим шляхом, що
 * у застосунку (пачка сигналів, читання ключів, знімок прав). Ядро помічник
 * не віддає: тест бачить лише наслідок через публічний знімок. Пише в ядро
 * лише `refreshNeeded`: він ставить позначку прямо.
 */

// Пачка сигналів закривається реальним таймером тиші; запас — на макрозадачу.
const BATCH_WAIT_MS = QUIET_MS + 30

let seq = 0

const sleep = (ms: number) => new Promise<void>((go) => setTimeout(go, ms))

/** Lets the signal batch close and the reads it started settle. */
async function afterBatch() {
  await sleep(BATCH_WAIT_MS)
  await settle()
}

/**
 * The server events of a runtime made by `createTestRuntime`. Every event
 * returns a promise that resolves once the client has taken the event in; a
 * test wraps it in `act` when it renders.
 */
export function serverEvents(runtime: DataRuntime) {
  const { fake, signals, catalog } = testRuntimeOf(runtime)

  const entryOf = (object: string): CatalogEntry => {
    const entry = catalog.objects.find((o) => `${o.kind}.${o.name}` === object)
    if (entry === undefined) throw new Error(`unknown object ${object}`)
    return entry
  }
  const changeTopic = (entry: CatalogEntry, scope: string) =>
    channelTopic({
      kind: "changes",
      scopeKindId: entry.scopeKindId ?? ZERO_UUID,
      scope,
      object: entry.id,
    })
  const emitChange = (
    object: string,
    op: "create" | "update" | "markDeletion" | "delete",
    key: Key,
    rowVer: number,
    values?: Values
  ) => {
    const entry = entryOf(object)
    const scope =
      (values === undefined ? undefined : scopeOf(entry, values)) ?? TEST_SCOPE
    signals.emit(changeTopic(entry, scope), {
      id: String(++seq),
      object: entry.id,
      op,
      keys: { [entry.key]: key },
      row_ver: rowVer,
    })
  }
  const stored = (object: string, key: Key) => {
    const row = fake.row(object, key)
    if (row === undefined) throw new Error(`no row ${key} of ${object}`)
    return row
  }

  /** Rights with extent `own` for every object that has `rights` in the catalog. */
  const narrowed = (): RightsSnapshot => ({
    ...fake.rightsSnapshot,
    rights: fake.rightsSnapshot.rights.map((row) =>
      catalog.objects.some(
        (o) => o.kindLabel === row.object && o.rights !== undefined
      )
        ? { ...row, extent: "own" as const }
        : row
    ),
  })

  /** A new snapshot of the rights and its signal; the client reads it at once. */
  const signalRights = async (next: RightsSnapshot) => {
    fake.rightsSnapshot = next
    fake.rightsVersion = (++seq).toString(16).padStart(64, "0")
    // Зсув перечитування прав випадковий; у тесті він нульовий, але лише
    // на час події.
    const random = Math.random
    Math.random = () => 0
    try {
      signals.emit(
        channelTopic({
          kind: "rights",
          scopeKindId: ZERO_UUID,
          scope: ZERO_UUID,
        }),
        {
          id: String(++seq),
          op: "rights",
        }
      )
      await sleep(10)
      await settle()
    } finally {
      Math.random = random
    }
  }

  return {
    /**
     * The row changed on the server, but the read that answers the signal
     * still serves an older version: the client's row turns `stale`.
     */
    async rowStale(object: string, key: Key) {
      const row = stored(object, key)
      emitChange(object, "update", key, row.version + 1, row.values)
      await afterBatch()
    },

    /**
     * Another user edited the row: the server holds the new values and sends
     * the signal; the client re-reads the keys (without lazy fields) and the
     * card its stale fields.
     */
    async foreignChange(object: string, key: Key, values: Values) {
      const version = fake.edit(object, key, values)
      emitChange(object, "update", key, version, stored(object, key).values)
      await afterBatch()
    },

    /**
     * A foreign change whose header arrives without the lazy fields while
     * the card's own re-read of them fails: the row holds a stale field until
     * the next read of the card. The state lives in the window between that
     * failure and the retry (pause 500 ms), so reads of cards are held from
     * now on (until {@link release}) to keep it.
     */
    async fieldStale(object: string, key: Key, values: Values) {
      fake.hold = isCard
      const version = fake.edit(object, key, values)
      emitChange(object, "update", key, version, stored(object, key).values)
      await sleep(BATCH_WAIT_MS)
      await settle()
      fake.take(isCard).fail("command.unavailable")
      await settle()
    },

    /** The row was deleted on the server: the client's row turns `removed`. */
    async rowRemoved(object: string, key: Key) {
      const row = stored(object, key)
      fake.remove(object, key)
      emitChange(object, "delete", key, row.version + 1, row.values)
      await afterBatch()
    },

    /** A row was created on the server: views whose filter admits it get `hasNewRows`. */
    async rowInserted(object: string, values: Values) {
      const version = fake.insert(object, values)
      const key = String(values[entryOf(object).key]) as Key
      emitChange(object, "create", key, version, values)
      await afterBatch()
      return key
    },

    /**
     * The rights of the user narrowed: a new snapshot with a new version and
     * the rights signal. Objects with `rights` in the catalog hide their
     * rows until the re-read confirms them. `hold: true` keeps every read on
     * the server until {@link release}, so the test can look at `hidden`;
     * `hold: "except-keys"` keeps page and card reads but lets reads by keys
     * through, so a later {@link foreignChange} of one row confirms just that
     * row.
     */
    async rightsNarrowed(options: { hold?: boolean | "except-keys" } = {}) {
      if (options.hold === true) fake.mode = "manual"
      else if (options.hold === "except-keys")
        fake.hold = (read) => !isKeys(read)
      await signalRights(narrowed())
    },

    /**
     * The server gives another rights snapshot with the same rights to the
     * objects: their rows stay, and every result of a register is read again.
     */
    async rightsReissued() {
      await signalRights({ ...fake.rightsSnapshot })
    },

    /**
     * The user lost the access to every scope: the rows are purged, a card or
     * section of them is `purged`. The returned function gives the access
     * back by one more snapshot; a purged view waits for a user action.
     */
    async accessLost() {
      const before = fake.rightsSnapshot
      await signalRights({ ...before, scopeSets: [], rights: [] })
      return () => signalRights(before)
    },

    /** Answers the reads the fake held and goes back to answering at once. */
    async release() {
      fake.mode = "auto"
      fake.hold = undefined
      fake.deliverAll()
      await settle()
    },

    /**
     * The views of the object ask the user to refresh (`needsRefresh`) until
     * a user refresh succeeds. The helper sets the mark directly. A failed
     * keys read leaves no mark; a list gets it when a re-read finds a row out
     * of its place in the sort order.
     */
    async refreshNeeded(object: string, key: Key) {
      stored(object, key)
      const { core } = runtimeHandleOf(runtime)
      core.commit(
        (w) => w.markViews(object, { needsRefresh: true }),
        core.token()
      )
      await settle()
    },

    /**
     * The server runs another kernel of the object (an incompatible client):
     * the next version check of the runtime marks it stale. The check goes
     * with `resume()`, which sends nothing when the previous accepted
     * `resume()` was less than 1 s ago: then this throws instead of leaving
     * the object compatible.
     */
    async kernelChanged(object: string) {
      const checks = () =>
        fake.requestParts.filter((parts) =>
          parts.some((part) => part.type === "version")
        ).length
      const before = checks()
      staleKernel(fake, entryOf(object).id)
      runtime.suspend()
      runtime.resume()
      await settle()
      if (checks() === before) {
        throw new Error(
          "kernelChanged: resume() sent no version check (a resume was accepted less than 1 s ago)"
        )
      }
    },

    /**
     * The change channel of the object breaks: signals may have been missed,
     * so the composition of its views is not confirmed (`staleComposition`)
     * until a read that starts after {@link channelRejoined}.
     */
    async channelLost(object: string) {
      const channel = changeTopic(entryOf(object), TEST_SCOPE)
      // Збій каналу без підписки нічого не робить: тест мовчки перевіряв би
      // стан без розриву.
      if (!signals.subscribed().has(channel)) {
        throw new Error(`channelLost: no subscription to ${channel}`)
      }
      signals.fail({ kind: "transport", channel })
      await settle()
    },

    /**
     * The change channel of the object joins again without recovery: the
     * client re-reads its views in a rejoin wave, and a successful read
     * confirms the composition again.
     */
    async channelRejoined(object: string) {
      const channel = changeTopic(entryOf(object), TEST_SCOPE)
      // Хвиля після приєднання стартує з випадковим зсувом; у тесті він
      // нульовий, але лише на час події.
      const random = Math.random
      Math.random = () => 0
      try {
        signals.join(channel, false)
        await sleep(10)
        await settle()
      } finally {
        Math.random = random
      }
    },

    /** What the fake server received so far, one entry per read of the object. */
    viewRequests(object: string) {
      return fake.log.filter(
        (read) =>
          read.query?.object !== undefined &&
          `${read.query.object.kind}.${read.query.object.name}` === object
      )
    },
  }
}
