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
  commandPackage,
  performableAction,
  type CommandPackage,
  type CommandPayload,
  type CommandTarget,
  type PackageExecutor,
  type TargetFacts,
} from "./command-package"
import { DataError, what } from "../errors"
import { nextMutationId } from "./closed-mutation"
import type { ObjectState } from "./forms"
import { settledMutation } from "./mutation-status"
import { rowConfirmed, type RowEntry } from "./object-store"
import type { Overlay } from "./overlay"

export interface PerformContext {
  readonly overlay: Pick<
    Overlay,
    "update" | "create" | "markDeletion" | "mutationOf" | "keyBusy"
  >
  readonly object: (name: ObjectName) => ObjectState | undefined
  /** The current version epoch of the session. */
  readonly epoch: () => string | null
}

// Пакет збирає лише `commandPackage`, що завжди заповнює ці поля; тип
// операції їх не вимагає, тож порожнє — дефект, а не помилка викликача.
const need = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("perform: incomplete operation")
  return value
}

type Row = Extract<CommandTarget, { key: string }>

/**
 * The dispatcher of `DataWriter.perform`: validates the whole call, builds one
 * command package per target, then runs the packages. Only the executor below
 * calls the journal methods, and it takes only a `CommandPackage`
 * (`client-write.md` «Пакет команди», «Правило форми»).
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

  // Ціль — у замиканні: порожній пакет локального `noop` не несе ключа, а
  // `key` результату — ключ цілі.
  const executorOf =
    (name: ObjectName, target: CommandTarget): PackageExecutor<Mutation> =>
    (pkg) => {
      const op = pkg[0]
      if (op === undefined)
        return settledMutation(nextMutationId(), {
          ok: true,
          key: "new" in target ? undefined : target.key,
          rows: [undefined],
          writtenVersions: [undefined],
          versionEpoch: undefined,
        })
      // Операція T0 епохи не має — вона одна на запит `run`, тож пару номера
      // дає ціль.
      const versionEpoch = "new" in target ? undefined : target.versionEpoch
      switch (op.action) {
        case "update":
          return context.overlay.update(name, op.id, need(op.values), {
            expectedVersion: need(op.expectedVersion),
            versionEpoch,
          })
        case "create":
          return context.overlay.create(name, need(op.values), {
            ...(op.id === undefined ? {} : { key: op.id }),
            ...(op.creatorMember === undefined
              ? {}
              : { creatorMember: op.creatorMember }),
          })
        case "markDeletion":
          return context.overlay.markDeletion(name, op.id, need(op.mark), {
            expectedVersion: need(op.expectedVersion),
            versionEpoch,
          })
        default:
          throw new Error(`unreachable: perform got operation ${op.action}`)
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
    // Перевірка виклику — раз, до мапи цілей: порожній вибір теж її проходить.
    checkCall(performable, target, payload as CommandPayload | undefined)
    const build = (t: CommandTarget): CommandPackage =>
      commandPackage({
        action: performable,
        object: o.ref,
        target: t,
        ...(payload === undefined
          ? {}
          : { payload: payload as CommandPayload }),
        ...(!("new" in t) && performable === "markDeletion"
          ? { facts: factsOf(o, t.key) }
          : {}),
      })
    if (Array.isArray(target)) {
      // Усі цілі перевіряються до першої мутації (`client-write.md` «Пакет команди»).
      const targets = target as readonly Row[]
      const packages = targets.map(build)
      return packages.map((pkg, i) => executorOf(object, targets[i]!)(pkg))
    }
    const one = target as CommandTarget
    return executorOf(object, one)(build(one))
  }

  return perform
}
