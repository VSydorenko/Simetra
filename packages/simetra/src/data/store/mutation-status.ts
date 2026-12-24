import { DataError, ident, what, type Ident } from "../errors"
import type {
  DroppedError,
  Mutation,
  MutationResult,
  MutationStatus,
  RefusedError,
} from "./types"

// Окремий малий модуль, а не `overlay.ts`: стан мутації читає й React-міст
// (`useMutation`), а закриту мутацію будує `useWriter` без рантайму — журнал
// у спільний чанк обох входів `simetra/data` не потрапляє.

/** Where a host reads the status of one mutation: the journal that made it. */
export interface MutationStatusSource {
  /** The current status; the same object while it is unchanged. */
  status(): MutationStatus
  /** Calls `listener` after a change of the status may have happened. */
  subscribe(listener: () => void): () => void
}

const sources = new WeakMap<Mutation, MutationStatusSource>()

/** A new mutation whose status `source` gives (`useMutation`). */
export function trackedMutation(
  id: string,
  settled: Promise<MutationResult>,
  source: MutationStatusSource
): Mutation {
  const mutation: Mutation = Object.freeze({ id, settled })
  sources.set(mutation, source)
  return mutation
}

/** The status source of a mutation of a data writer; `undefined` — none. */
export const statusSourceOf = (
  mutation: Mutation
): MutationStatusSource | undefined => sources.get(mutation)

/** The status source of a mutation, or the caller error of a foreign object. */
function sourceOf(mutation: Mutation, call: Ident): MutationStatusSource {
  const source = sources.get(mutation)
  // Текст не описує аргумент: чужий об'єкт може нести що завгодно.
  if (source === undefined)
    throw new DataError(
      "data.not-a-mutation",
      what`${call} got an object that no data writer returned`
    )
  return source
}

/**
 * The current status of a mutation: the same object
 * while it is unchanged. Throws `DataError` `data.not-a-mutation` for an
 * object no data writer returned.
 */
export const mutationStatus = (mutation: Mutation): MutationStatus =>
  sourceOf(mutation, ident("mutationStatus")).status()

/**
 * Calls `listener` with the new status of a mutation each time it changes;
 * returns the unsubscribe. Throws `DataError`
 * `data.not-a-mutation` for an object no data writer returned.
 */
export function onMutationStatus(
  mutation: Mutation,
  listener: (status: MutationStatus) => void
): () => void {
  const source = sourceOf(mutation, ident("onMutationStatus"))
  // Джерело кличе на кожен `commit`; змінений стан — інший об'єкт.
  let last = source.status()
  return source.subscribe(() => {
    const now = source.status()
    if (now === last) return
    last = now
    listener(now)
  })
}

/**
 * How a mutation is outside the journal without a user action: `refused` — it never entered it; `dropped` — it left it. The
 * error is kept apart from the result: after `close()` it is the close
 * error, even over an older refusal of the server.
 */
export type OutsideExit =
  | { readonly state: "refused"; readonly error: RefusedError }
  | { readonly state: "dropped"; readonly error: DroppedError }

/** The end of a mutation: a user action on it, or its exit without one. */
type OutsideEnd = "acted" | OutsideExit

/** A mutation outside the journal: its terminal status by its result. */
export interface Outside {
  readonly id: string
  /**
   * `acted` — `cancel`, `dismiss`, `retry` or «Перезаписати»: it wins over an
   * exit in any order; of the exits the first one recorded stays.
   */
  end: OutsideEnd | undefined
  cache: MutationStatus | undefined
}

export const outside = (id: string): Outside => ({
  id,
  end: undefined,
  cache: undefined,
})

/** Records the exit of a mutation from the journal; an earlier end stays. */
export function recordExit(o: Outside, exit: OutsideExit): void {
  o.end ??= exit
}

/** Records a user action on the mutation; it replaces an earlier exit. */
export function recordAction(o: Outside): void {
  o.end = "acted"
}

/**
 * The status of a mutation outside the journal:
 * `pending` until its result; `settled` for a success or after a user
 * action; otherwise `refused` or `dropped` by its exit, with `dismiss` only.
 */
export function outsideStatus(
  o: Outside,
  result: MutationResult | undefined,
  dismissed: () => void
): MutationStatus {
  const { end } = o
  const exit = end === "acted" ? undefined : end
  const state =
    result === undefined
      ? "pending"
      : result.ok || end === "acted"
        ? "settled"
        : exit?.state
  if (state === undefined)
    throw new Error(
      `unreachable: mutation ${o.id} is outside the journal with a refusal and no exit`
    )
  if (o.cache?.state === state) return o.cache
  o.cache = Object.freeze(build(o, state, exit, result, dismissed))
  return o.cache
}

function build(
  o: Outside,
  state: MutationStatus["state"],
  exit: OutsideExit | undefined,
  result: MutationResult | undefined,
  dismissed: () => void
): MutationStatus {
  if (result === undefined)
    return { id: o.id, state: "pending", cancel: undefined }
  if (state === "settled") return { id: o.id, state, result }
  // Мутація поза журналом не має запису, який знімали б дії: лишається
  // тільки зняти її показ — після нього стан термінальний.
  const dismiss = () => {
    if (o.end === "acted") return false
    recordAction(o)
    dismissed()
    return true
  }
  return { id: o.id, ...exit!, dismiss }
}

/**
 * A mutation settled before any journal: a local
 * `noop` (`settled`), or a refusal by the write state or of a closed runtime
 * (`refused`); it is never sent.
 */
export function settledMutation(
  id: string,
  result:
    | Extract<MutationResult, { ok: true }>
    | { readonly ok: false; readonly error: RefusedError }
): Mutation {
  const frozen = Object.freeze(result)
  const o = outside(id)
  // Відмова до журналу: мутація в нього не ставала (`refused`, `client-data.md` «Стани рядка й правило стабільності», «Стан мутації для хоста»).
  if (!frozen.ok) recordExit(o, { state: "refused", error: frozen.error })
  const listeners = new Set<() => void>()
  return trackedMutation(id, Promise.resolve(frozen), {
    status: () =>
      outsideStatus(o, frozen, () => {
        for (const listener of [...listeners]) listener()
      }),
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  })
}
