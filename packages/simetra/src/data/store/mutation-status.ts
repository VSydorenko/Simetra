import type { Mutation, MutationResult, MutationStatus } from "./types"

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

/** A mutation outside the journal: its terminal status by its result. */
export interface Outside {
  readonly id: string
  /** The user acted on the refusal: `cancel`, `dismiss`, `retry`, «Перезаписати». */
  acknowledged: boolean
  cache: MutationStatus | undefined
}

export const outside = (id: string): Outside => ({
  id,
  acknowledged: false,
  cache: undefined,
})

/**
 * The status of a mutation outside the journal (P4-B spec §6.5 «Стан мутації
 * для хоста»): `pending` until its result, then `settled` — or, for a
 * refusal the user has not acted on, `failed` with `dismiss` only.
 */
export function outsideStatus(
  o: Outside,
  result: MutationResult | undefined,
  dismissed: () => void
): MutationStatus {
  const state =
    result === undefined
      ? "pending"
      : result.ok || o.acknowledged
        ? "settled"
        : "failed"
  if (o.cache?.state === state) return o.cache
  o.cache = Object.freeze(build(o, result, dismissed))
  return o.cache
}

function build(
  o: Outside,
  result: MutationResult | undefined,
  dismissed: () => void
): MutationStatus {
  if (result === undefined) return { id: o.id, state: "pending" }
  if (result.ok || o.acknowledged) return { id: o.id, state: "settled", result }
  // Відмова поза журналом не має запису, який знімали б дії: лишається
  // тільки зняти її показ — після нього стан термінальний.
  const dismiss = () => {
    if (o.acknowledged) return
    o.acknowledged = true
    dismissed()
  }
  return { id: o.id, state: "failed", error: result.error, dismiss }
}

/**
 * A mutation settled before any journal (P4-B spec §6.5): a refusal by the
 * write state or of a closed runtime; it is never sent.
 */
export function settledMutation(id: string, result: MutationResult): Mutation {
  const frozen = Object.freeze(result)
  const o = outside(id)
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
