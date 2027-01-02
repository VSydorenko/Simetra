import {
  CommandFailure,
  READ_BATCH_FOREIGN_MAX,
  type VersionValue,
} from "simetra/model"
import {
  ReadLimiterClosed,
  isForeignRead,
  partTarget,
  type CorePart,
  type CoreReadItem,
  type CoreReadResult,
  type CoreSource,
  type ReadOptions,
  type RunOptions,
} from "./source"
import type { Flight } from "./sync/flight"

/**
 * The batcher: a source that also knows its queue. Its own type, not the
 * `StoreSource` one: the flight is optional here, so a part without one is a
 * finding of the O1 oracle, not a compile error in the batcher tests.
 */
export interface Batcher extends Omit<CoreSource, "read"> {
  /**
   * `origins` — the flight of each part by slot (the length of `parts`): the
   * parts of one call may come from different rows of the inventory (the
   * `rights` part the core adds to the first request, Додаток Б, S3).
   *
   * `apart` — the call shares neither the request nor the wait with the other
   * calls of the run: a neighbour that hangs every time would otherwise fail
   * the parts of this call every time.
   *
   * The reads through references of the call ({@link isForeignRead}) share
   * neither with anyone by themselves: the rest of the screen does not wait for
   * them, and their failure aborts no neighbour.
   */
  read(
    parts: readonly CorePart[],
    origins?: readonly Flight[],
    apart?: boolean
  ): Promise<CoreReadResult>
  /** Whether a `version` part waits in the queue, not sent yet. */
  hasQueuedVersion(): boolean
  /** Whether a `rights` part waits in the queue, not sent yet. */
  hasQueuedRights(): boolean
}

interface Call {
  readonly parts: readonly CorePart[]
  readonly origins: readonly (Flight | undefined)[]
  readonly apart: boolean
  /** The outcomes by slot: the parts of one call may go in several requests. */
  readonly answers: CoreReadItem[]
  left: number
  /** Resolved or rejected: what is not sent yet is asked by nobody. */
  isSettled: boolean
  readonly resolve: (items: CoreReadItem[]) => void
  readonly reject: (error: unknown) => void
}

/** One part of a call on its way to `source`. */
interface Waiting {
  readonly call: Call
  readonly slot: number
  readonly part: CorePart
}

// Відмова відображення запиту: кидається до будь-якого запиту, тож чужий
// пакет можна перечитати без дубля на сервері.
const isMappingRefusal = (error: unknown): boolean =>
  error instanceof CommandFailure && error.error.code === "command.invalid"

const slotsOf = (call: Call): Waiting[] =>
  call.parts.map((part, slot) => ({ call, slot, part }))

/**
 * Wraps a core source with the read batcher (`docs/architecture/client-data.md` «Швидкодія», «Пакет
 * читань»): the reads asked
 * for in one synchronous run — the views of one `commit`, a `version` part —
 * go to `source` as one call, so the source makes one request per adapter.
 * The window is one microtask and there is no timer: a read of the next tick
 * is the next call. A call marked `apart` goes to `source` on its own.
 *
 * Reads through references never go with the others: the ones of one call go in
 * requests of their own, at most `READ_BATCH_FOREIGN_MAX` in each, one request
 * after another, and the rest is not sent once the token of their flight is
 * invalid. Calls do not wait for each other, so a page a person asks for never
 * stands behind a background re-read.
 *
 * `run` and `close` go past the queue without a delay. `close()` is
 * synchronous: the parts still queued reject with {@link ReadLimiterClosed}
 * and never reach the source. A part of an object or register the gate's late refusal
 * (`staleObject`) names at the flush comes out as `command.stale-client`
 * without a request; the same query goes to the source for its limiter.
 *
 * `onVersion` gets the value of every `version` part of an answer
 * synchronously, before any caller of that answer resumes: the core marks an
 * incompatible object before it can write rows of the same answer.
 * `onRights` does the same for the outcome of a `rights` part, a refusal of
 * the part included: the core sees a changed user before any part of the
 * answer is applied. A request refused as a whole never reaches it (the call
 * rejects).
 */
export function createBatcher(
  source: CoreSource,
  options: {
    /** Passed to every `source.read`: the session's sleep. */
    sleep: ReadOptions["sleep"]
    /** The deadline of one read request, passed to every `source.read`. */
    readTimeoutMs?: ReadOptions["readTimeoutMs"]
    /** The deadline of one write request, passed to every `source.run`. */
    runTimeoutMs?: RunOptions["runTimeoutMs"]
    onRightsSent?: ReadOptions["onRightsSent"]
    onRead?: ReadOptions["onRead"]
    ownFlight?: ReadOptions["ownFlight"]
    /** The late refusal of the gate, asked at the flush and passed to the source. */
    staleObject?: ReadOptions["staleObject"]
    onVersion?: (version: VersionValue) => void
    onRights?: (item: CoreReadItem) => void
  }
): Batcher {
  let queue: Call[] = []
  let scheduled = false
  let closed = false

  // Пізня відмова — предикат шлюзу на скиданні: власної множини
  // збирач не тримає, липкість дає позначка ядра.
  const isRefused = (part: CorePart): boolean => {
    const target = partTarget(part)
    return (
      target !== undefined &&
      options.staleObject?.(`${target.kind}.${target.name}`) === true
    )
  }

  const settle = (call: Call, outcome: () => void) => {
    if (call.isSettled) return
    call.isSettled = true
    outcome()
  }
  const answer = ({ call, slot }: Waiting, item: CoreReadItem) => {
    call.answers[slot] = item
    call.left--
    if (call.left === 0) settle(call, () => call.resolve(call.answers))
  }

  /** One call of `source`; its parts may come from several calls. */
  const send = async (waiting: readonly Waiting[]): Promise<void> => {
    const calls = new Set(waiting.map(({ call }) => call))
    const refuse = (error: unknown) => {
      for (const call of calls) settle(call, () => call.reject(error))
    }
    const sent = waiting.filter(({ part }) => !isRefused(part))
    let items: CoreReadItem[] = []
    try {
      if (sent.length > 0) {
        items = (
          await source.read(
            sent.map(({ part }) => part),
            {
              sleep: options.sleep,
              ...(options.readTimeoutMs === undefined
                ? {}
                : { readTimeoutMs: options.readTimeoutMs }),
              onRightsSent: options.onRightsSent,
              onRead: options.onRead,
              ownFlight: options.ownFlight,
              staleObject: options.staleObject,
              // Походження за слотом відправлених частин: злиття викликів і
              // відмова без запиту зсувають слоти, походження йде з ними.
              origins: sent.map(({ call, slot }) => call.origins[slot]),
            }
          )
        ).items
      }
    } catch (error) {
      if (calls.size > 1 && isMappingRefusal(error)) {
        // Один хибний запит не відмовляє чужим читанням того ж такту.
        await Promise.all(
          [...calls].map((one) =>
            send(waiting.filter(({ call }) => call === one))
          )
        )
        return
      }
      refuse(error)
      return
    }
    try {
      // Спершу `rights`: `onVersion` пише в сховище, а знімок (і зміна
      // користувача) мусить бути прийнятий раніше за будь-який запис пакета.
      sent.forEach(({ part }, i) => {
        if (part.type === "rights") options.onRights?.(items[i]!)
      })
      for (const item of items) {
        if (item.ok && "type" in item && item.type === "version") {
          options.onVersion?.(item.version)
        }
      }
    } catch (error) {
      refuse(error)
      return
    }
    const answered = new Map(sent.map((one, i) => [one, items[i]!]))
    for (const one of waiting)
      answer(
        one,
        answered.get(one) ?? {
          ok: false,
          error: {
            code: "command.stale-client",
            object: partTarget(one.part)!,
          },
        }
      )
  }

  /**
   * Читання через посилання одного виклику. Кожне коштує базі повного
   * сортування, тож людина, яка вже пішла зі списку, решти не оплачує.
   */
  const sendInTurn = async (waiting: readonly Waiting[]): Promise<void> => {
    for (let i = 0; i < waiting.length; i += READ_BATCH_FOREIGN_MAX) {
      const { call } = waiting[i]!
      if (call.isSettled) return
      if (
        waiting.some(({ slot }) => call.origins[slot]?.token?.valid === false)
      )
        // Писати відповідь нікому: шлях судить свій токен, а не цю відмову.
        return settle(call, () =>
          call.reject(new CommandFailure({ code: "command.unavailable" }))
        )
      await send(waiting.slice(i, i + READ_BATCH_FOREIGN_MAX))
    }
  }

  const flush = () => {
    scheduled = false
    const calls = queue
    queue = []
    const plain = (call: Call) =>
      slotsOf(call).filter(({ part }) => !isForeignRead(part))
    // Окремі — першими: у черзі обмежувача (FIFO) вони не чекають сусідів того
    // самого ходу.
    for (const call of calls) if (call.apart) void send(plain(call))
    const together = calls.filter((call) => !call.apart).flatMap(plain)
    if (together.length > 0) void send(together)
    for (const call of calls)
      void sendInTurn(slotsOf(call).filter(({ part }) => isForeignRead(part)))
  }

  return {
    hasQueuedVersion: () =>
      queue.some((call) => call.parts.some((part) => part.type === "version")),
    hasQueuedRights: () =>
      queue.some((call) => call.parts.some((part) => part.type === "rights")),
    run: (part) =>
      source.run(part, {
        sleep: options.sleep,
        ...(options.runTimeoutMs === undefined
          ? {}
          : { runTimeoutMs: options.runTimeoutMs }),
      }),
    close() {
      closed = true
      const waiting = queue
      queue = []
      for (const call of waiting) call.reject(new ReadLimiterClosed())
      source.close()
    },
    read(parts, origins = [], apart = false) {
      if (closed) return Promise.reject(new ReadLimiterClosed())
      if (parts.length === 0) return Promise.resolve({ items: [] })
      return new Promise((resolve, reject) => {
        queue.push({
          parts,
          origins,
          apart,
          answers: [],
          left: parts.length,
          isSettled: false,
          resolve: (items) => resolve({ items }),
          reject,
        })
        if (!scheduled) {
          scheduled = true
          queueMicrotask(flush)
        }
      })
    },
  }
}
