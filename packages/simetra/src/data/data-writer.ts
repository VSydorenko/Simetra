import { runtimeHandleOf } from "./runtime/handle"
import type { DataRuntime } from "./runtime/runtime"
import type { CoreSession } from "./store/core"
import type { UpdateOptions } from "./store/overlay"
import type { Key, Mutation, ObjectName, Values } from "./store/types"

/**
 * The write API of the data runtime (P4-B spec §7.1). Each call is one
 * mutation in the journal and one `run`; the thin M3 slice has `update`
 * with the `await` policy only.
 */
export interface DataWriter {
  /**
   * Sends the changed attributes of one row with `expectedVersion`, the
   * confirmed version the edit is based on. The shown row keeps its values
   * until the answer and has the state `pending`; `settled` resolves when
   * the attempt settles and never rejects. Throws synchronously, before the
   * transport, only for a caller error: `TypeError` for a name outside the
   * catalog or for `baseValues` that do not cover every field of `values`,
   * `DataError` `data.version-required`. A refusal by the write
   * state settles failed with its `DataError`, without the transport and
   * with the journal unchanged: `data.journal-full`. An update of a key
   * whose attempt is in flight waits in the key queue and starts once that
   * attempt settles; an update of a key with a `failed`, `conflict` or
   * `unknown` mutation replaces the ones whose fields it covers.
   *
   * With `baseValues` — the value of each field of `values` when the edit
   * began — their bases go as `expectedValues` (a concurrent change of
   * another field is kept). Every given field is sent, even one equal to
   * its base, and the update settles `{ ok: true }` only from the server's
   * answer to its own `run`; an earlier queued update of the key gives the
   * base of the fields it carries. The bases are checked before the attempt against
   * the confirmed row; when the stored row is not confirmed — missing,
   * removed, hidden, marked stale by a version epoch switch or a newer known
   * version, of another epoch, or no current epoch is known yet (after
   * hydration) — or a lazy field is not loaded, the key is first re-read by
   * key and the bases are checked against that answer. A base that does not
   * match settles `conflict` without the transport; a re-read that gives no
   * row settles `failed` (`command.unavailable`) without the transport,
   * with `retry` unless the row is hidden or removed. A version refusal gets one retry over a re-read row whose
   * bases still match. Without `baseValues` every given field is sent too;
   * the row version goes only when every sent field has a base inherited
   * from an earlier queued update of the key and checked against the row,
   * otherwise `expectedVersion`.
   */
  update(
    object: ObjectName,
    id: Key,
    values: Values,
    options: UpdateOptions
  ): Mutation
}

/**
 * Builds the writer of a core; `createDataRuntime` calls it once and keeps
 * the writer in the runtime handle.
 */
export function createWriter(core: CoreSession): DataWriter {
  return Object.freeze({
    update: (object, id, values, options) =>
      core.update(object, id, values, options),
  } satisfies DataWriter)
}

/** The writer of a runtime made by `createDataRuntime`. */
export function writerOf(runtime: DataRuntime): DataWriter {
  // Writer живе в хендлі, а не в мапі цього модуля: хук `simetra/data/react`
  // бере той самий об'єкт через хендл, не тягнучи журнал у спільний чанк.
  return runtimeHandleOf(runtime).writer
}
