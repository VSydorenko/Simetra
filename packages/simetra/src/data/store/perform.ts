import type {
  Mutation,
  ObjectName,
  PerformPayload,
  PerformTarget,
  Values,
} from "./types"
import {
  MARK_COLUMN,
  checkCall,
  checkVersion,
  isMarkNoop,
  markOf,
  performableAction,
  performsOn,
  type CommandPayload,
  type CommandTarget,
  type PerformableAction,
  type TargetFacts,
} from "./command-package"
import { DataError, ident, what } from "../errors"
import { nextMutationId } from "./closed-mutation"
import type { ObjectState } from "./forms"
import { settledMutation } from "./mutation-status"
import { rowConfirmed, type RowEntry } from "./object-store"
import type { Overlay } from "./overlay"

export interface PerformContext {
  readonly overlay: Pick<
    Overlay,
    | "update"
    | "create"
    | "markDeletion"
    | "post"
    | "postNew"
    | "unpost"
    | "mutationOf"
    | "keyBusy"
  >
  readonly object: (name: ObjectName) => ObjectState | undefined
  /** The current version epoch of the session. */
  readonly epoch: () => string | null
}

type Row = Extract<CommandTarget, { key: string }>

/**
 * The dispatcher of `DataWriter.perform`: validates the whole call, then hands
 * the command to the journal, one mutation per target. The journal builds the
 * package at the start of the attempt, over the row of that moment
 * (`client-write.md` «Пакет команди»).
 */
export function createPerform(context: PerformContext) {
  const factsOf = (o: ObjectState, key: string): TargetFacts => {
    const entry: RowEntry | undefined = o.rows.get(key)
    const busy = context.overlay.keyBusy(o.name, key)
    if (entry === undefined || !rowConfirmed(entry, context.epoch()))
      return { confirmed: false, mark: undefined, ownMutation: busy }
    return {
      confirmed: true,
      mark: entry.row.values[MARK_COLUMN],
      ownMutation:
        busy || context.overlay.mutationOf(o.name, key, entry) !== undefined,
    }
  }

  /** Одна ціль уже перевіреного виклику. */
  const run = (
    o: ObjectState,
    action: PerformableAction,
    target: CommandTarget,
    payload: CommandPayload
  ): Mutation => {
    const { overlay } = context
    const { name } = o
    const values = payload.values ?? {}
    if ("new" in target) {
      const { key, creatorMember } = target
      const options = {
        ...(key === undefined ? {} : { key }),
        ...(creatorMember === undefined ? {} : { creatorMember }),
      }
      return action === "post"
        ? overlay.postNew(name, values, options, payload.tabularSections)
        : overlay.create(name, values, options, payload.tabularSections)
    }
    const { key, expectedVersion, versionEpoch } = target
    const pair = { expectedVersion, versionEpoch }
    switch (action) {
      case "update":
        return overlay.update(name, key, values, pair, payload.tabularSections)
      case "post":
        return overlay.post(name, key, values, pair, payload.tabularSections)
      case "unpost":
        return overlay.unpost(name, key, pair)
      case "markDeletion": {
        const mark = markOf(payload)
        return isMarkNoop(factsOf(o, key), mark)
          ? settledMutation(nextMutationId(), {
              ok: true,
              key,
              rows: [undefined],
              writtenVersions: [undefined],
              versionEpoch: undefined,
            })
          : overlay.markDeletion(name, key, mark, pair)
      }
      case "create":
        throw new Error("unreachable: checkCall takes no row for create")
    }
  }

  function perform(
    object: ObjectName,
    action: string,
    target: Row | { new: true; key?: string; creatorMember?: Values },
    payload?: PerformPayload
  ): Mutation
  function perform(
    object: ObjectName,
    action: string,
    target: readonly Row[],
    payload?: PerformPayload
  ): readonly Mutation[]
  function perform(
    object: ObjectName,
    action: string,
    target: PerformTarget,
    payload?: PerformPayload
  ): Mutation | readonly Mutation[] {
    const o = context.object(object)
    if (o === undefined)
      throw new DataError(
        "data.unknown-object",
        what`perform got an object name that is not in the client catalog`
      )
    const performable = performableAction(action)
    // Дію записувач знає, а ядра в об'єкта немає: довідник не проводиться.
    if (!performsOn(o.entry, performable))
      throw new DataError(
        "data.perform-not-performable",
        what`perform got the action ${ident(performable)}, which ${ident(o.name)} does not have`
      )
    // Перевірка виклику — раз, до мапи цілей: порожній вибір теж її проходить.
    checkCall(o.entry, performable, target, payload)
    const given = (payload ?? {}) as CommandPayload
    if (Array.isArray(target)) {
      // Усі цілі перевіряються до першої мутації (`client-write.md` «Пакет команди»).
      const targets = target as readonly Row[]
      for (const one of targets) checkVersion(performable, o.ref, one)
      return targets.map((one) => run(o, performable, one, given))
    }
    const one = target as CommandTarget
    checkVersion(performable, o.ref, one)
    return run(o, performable, one, given)
  }

  return perform
}
