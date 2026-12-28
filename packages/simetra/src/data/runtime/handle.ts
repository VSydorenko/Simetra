import type { DataRequest, RequestOptions } from "simetra/model"
import { DataError, what } from "../errors"
import type { DataWriter } from "../data-writer"
import type { CoreSession } from "../store/core"
import type { ReportStore } from "../store/report-store"
import type { CanAnswer, CanOptions, PlannedRead } from "../store/rights"
import type { FormCodeFailure } from "../store/types"
import type { DataRuntime } from "./runtime"

/** One request of the runtime: the envelope without `subject`. */
export type RuntimeRequest = DataRequest["request"]

/** The internal handle of a runtime (not public API). */
export interface RuntimeHandle {
  /**
   * The transport wrapper: adds `subject`, refuses a body over
   * `PAYLOAD_MAX_BYTES` and any request after `dispose()` without calling the
   * transport, handles `session-changed`. Resolves with `value`; rejects with
   * a `CommandFailure` carrying the logical error. The response is decoded
   * by the envelope schema of its request (`runResponseSchema` for `run`,
   * `dataResponseSchema` for `read`). A transport exception or a response
   * outside the envelope becomes `command.unavailable` without a reason (the
   * original goes to the runtime `log` as a `transport-failed` entry); after
   * `dispose()` every request rejects with `command.unavailable` `disposed`,
   * after `session-changed` — with that error. Every rejection of a `run`
   * carries `fate` (`docs/architecture/client-write.md` «Помилки»): `not_applied` when it never reached the
   * transport, the server's own on a decoded refusal, otherwise `unknown`, or
   * `applied` when an `ok` arrived after the close; a `read` rejection never
   * carries it, nor does the close error itself. A request whose
   * `options.signal` is aborted rejects with the reason of the signal, and its
   * late answer changes nothing.
   */
  send(request: RuntimeRequest, options?: RequestOptions): Promise<unknown>
  /**
   * The core session of the runtime (`docs/architecture/client-data.md` «Сесія й рантайм»); closed by `dispose()`
   * (`disposed`) and by `session-changed`.
   */
  readonly core: CoreSession
  /** Writes a failure of the form code of an object into the runtime `log`. */
  readonly logFormCode: (this: void, failure: FormCodeFailure) => void
  /** The writer of the core: one object per runtime (`writerOf`, `useWriter`). */
  readonly writer: DataWriter
  /** The results of the reports: one store per runtime (`useReport`). */
  readonly reports: ReportStore
  /**
   * {@link DataRuntime.can} with the internal mark of a planned rights read
   * from `useCan`: `"hydration"` for its server
   * snapshot (the server render and the hydration frame — the client reads
   * the rights after `endHydration`), `"subscription"` for its client
   * snapshot (the hook subscribes, which sets a snapshot requirement when
   * none stands). Not a public `CanOptions` field.
   */
  can(
    action: string,
    object: string,
    options: CanOptions | undefined,
    planned: PlannedRead | undefined
  ): CanAnswer
}

// Хендл живе в окремому модулі, а не в `runtime.ts`: `runtime.ts` входить у
// публічний `.d.ts` `simetra/data`, а внутрішній хендл у ньому з'являтися не
// повинен (`client-data.md` «Шари»).
const handles = new WeakMap<DataRuntime, RuntimeHandle>()

/** Binds the handle to a runtime; called once by `createDataRuntime`. */
export function bindRuntimeHandle(
  runtime: DataRuntime,
  handle: RuntimeHandle
): void {
  handles.set(runtime, handle)
}

/** The handle of a runtime made by `createDataRuntime`. */
export function runtimeHandleOf(runtime: DataRuntime): RuntimeHandle {
  const handle = handles.get(runtime)
  if (handle === undefined) {
    throw new DataError(
      "data.not-a-runtime",
      what`the value is not a runtime made by createDataRuntime`
    )
  }
  return handle
}
