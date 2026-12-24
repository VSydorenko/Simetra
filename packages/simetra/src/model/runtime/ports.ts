import type {
  DataRequest,
  DataResponse,
  WireReadPart,
  WireReadParts,
  WireReadQuery,
} from "./envelope"

/**
 * A wire read query a source adapter can serve: the count forms and the groups
 * form are left out, because counting and grouping go through the data
 * transport, not the adapter.
 */
export type WireRowsQuery = Exclude<
  WireReadQuery,
  { count: true } | { groupBy: unknown }
>

/**
 * A part an adapter is asked to read: a rows query part. The catalog
 * `version` part goes through the data transport, not the adapter.
 */
export type WireQueryPart = Omit<
  Extract<WireReadPart, { type: "query" }>,
  "query"
> & { query: WireRowsQuery }

/** What the runtime passes along with one request. */
export interface RequestOptions {
  /**
   * Aborted when the runtime no longer waits for the answer: the read passed
   * its deadline (`limits.readTimeoutMs`), the write passed its own
   * (`limits.runTimeoutMs`) or the runtime closed. A later
   * answer is dropped whether the signal is honoured or not; a transport that
   * ignores it leaves the connection open, and over HTTP/1.1 a browser holds
   * six per origin, so a few hung requests stop every other one. The close of
   * the runtime does not abort a write: it may not have reached the server yet.
   */
  readonly signal?: AbortSignal
}

/**
 * Reads parts from one source (a server, a local store, a fake): one request,
 * one outcome per part in request order. A failure of the whole request
 * rejects with `CommandFailure`. The answer belongs to the caller, which
 * freezes its values in place, as with {@link DataTransport}.
 */
export interface SourceAdapter {
  read(
    items: readonly WireQueryPart[],
    options?: RequestOptions
  ): Promise<WireReadParts>
  /** `include: false` means the source cannot join related rows. */
  capabilities: { include: boolean }
}

/**
 * A signal failure. `channel` is set when one channel is refused; `final` marks
 * the second connection-token refusal in a row with no successful connection
 * between them (only the transport sees connection events, so it counts them).
 */
export interface SignalError {
  kind: "auth" | "transport"
  channel?: string
  final?: true
}

export type Unsubscribe = () => void

/** Delivers change signals for channel topics (see `channelTopic`). */
export interface SignalTransport {
  subscribe(
    channels: readonly string[],
    onSignal: (topic: string, payload: unknown) => void,
    onError: (error: SignalError) => void
  ): Unsubscribe
  /**
   * Fires on every (re)subscription of a channel; `recovered` says the
   * transport replayed the missed signals, so no resync is needed.
   */
  onSubscribed(
    handler: (event: { channel: string; recovered: boolean }) => void
  ): Unsubscribe
  /**
   * Renews the tokens of the given channels (all when omitted). Channels the
   * server now refuses are closed and reported as `auth` with the channel; the
   * allowed ones re-subscribe, each firing `onSubscribed` with `recovered: false`.
   */
  refreshTokens(channels?: readonly string[]): Promise<void>
  /** Drops every subscription and closes the connection. */
  close(): void
}

/**
 * Carries one request to the data handler and returns its response. Pass the
 * request whole: a transport that rebuilds it field by field drops an optional
 * field without a type error, and without `versionEpoch` the server judges a
 * write by the version number alone, so after a database restore it can
 * overwrite another user's value.
 *
 * The response belongs to the runtime: it freezes the values it takes in
 * place, without a copy. A transport that answers within its own process (a
 * cache, a test server) gives a fresh object or a copy, not its live state;
 * an object it gives already frozen is frozen at every level.
 *
 * Pass `options.signal` to the network call ({@link RequestOptions}).
 */
export type DataTransport = (
  request: DataRequest,
  options?: RequestOptions
) => Promise<DataResponse>
