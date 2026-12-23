import type { Operation } from "simetra/model"
import type { ServerPort } from "../source"

/*
 * Повтор версійного шляху (`client-write.md` «Конфлікт») для судді Ж2: другий
 * `run` спроби мусить іти за парою «номер і епоха» рядка, яким відповіло
 * перечитування цієї спроби. Окремо від `journal-model.ts`: чисте правило й
 * факти, з яких воно судить.
 */

/** One read of a task by its key, as the fake's log holds it. */
export interface KeyRead {
  /** It got its answer or its refusal. */
  readonly answered: boolean
  /** The epoch and the order of its answer; none for a refusal. */
  readonly answer?: { readonly epoch: string | null; readonly order: number }
}

/** The pair a `run` sent. */
export interface SentPair {
  readonly version: number
  /** `undefined` — the request has no `versionEpoch`. */
  readonly epoch: string | undefined
}

export const sentPair = (
  request: Parameters<ServerPort["run"]>[0],
  op: Operation
): SentPair => ({
  version:
    "expectedVersion" in op && typeof op.expectedVersion === "number"
      ? op.expectedVersion
      : Number.NaN,
  epoch: request.versionEpoch,
})

/**
 * The epoch of the last answer among the reads of a key. At the arrival of a
 * retry it is the answer of its re-read: the retry leaves in the `commit`
 * that settles it. `undefined` — nothing answered.
 */
export const lastEpochRead = (
  reads: readonly KeyRead[]
): string | null | undefined =>
  reads.reduce<KeyRead["answer"]>(
    (last, { answer }) =>
      answer !== undefined && answer.order > (last?.order ?? 0) ? answer : last,
    undefined
  )?.epoch

/**
 * The retry goes after the re-read: a newer number in the epoch of the first
 * request, or — whatever its number — the epoch `read` the re-read answered
 * in, when that is another one. An epoch the session left passes neither. A
 * request without an epoch is judged by the number alone.
 */
export const followsReread = (
  first: SentPair,
  second: SentPair,
  read: string | null | undefined
): boolean =>
  first.epoch === undefined ||
  second.epoch === undefined ||
  first.epoch === second.epoch
    ? second.version > first.version
    : second.epoch === read
