import { type CommandError, LIMIT_REASONS } from "simetra/model"

/**
 * Facts about the request origin that the host passes to the data handler.
 * An HTTP call carries the `Sec-Fetch-Site` and `Origin` header values (absent
 * header = absent field) and the origin the host serves from; a call inside
 * the server process (SSR) is `{ inProcess: true }`.
 */
export type RequestOrigin =
  | { secFetchSite?: string; origin?: string; expectedOrigin: string }
  | { inProcess: true }

/**
 * The {@link RequestOrigin} facts of an HTTP request for
 * {@link checkRequestOrigin}. `expectedOrigin` is the configured origin of the
 * application: a client or a proxy can forge `Host` and `X-Forwarded-*`, so
 * they are not read and the host must not derive the origin from them.
 */
export function requestOriginOf(
  request: Request,
  expectedOrigin: string
): RequestOrigin {
  const secFetchSite = request.headers.get("sec-fetch-site")
  const origin = request.headers.get("origin")
  return {
    ...(secFetchSite === null ? {} : { secFetchSite }),
    ...(origin === null ? {} : { origin }),
    expectedOrigin,
  }
}

const REFUSED: CommandError = {
  code: "command.forbidden",
  reason: LIMIT_REASONS.origin,
}

/**
 * In-process calls may only read: `run` needs the facts of an HTTP request.
 * The parts of a `read` are not looked at — every part only reads.
 */
const IN_PROCESS_TYPES: ReadonlySet<string> = new Set(["read"])

/**
 * Step 0 of the data handler: refuses a request that could be forged by
 * another site. Runs before the envelope is parsed, so it touches nothing but
 * the origin facts (and, for `inProcess`, the raw request type).
 *
 * @returns the refusal, or `undefined` when the request may proceed.
 */
export function checkRequestOrigin(
  origin: RequestOrigin,
  rawRequest: unknown
): CommandError | undefined {
  if (isInProcess(origin)) {
    return inProcessAllowed(rawRequest) ? undefined : REFUSED
  }
  return httpAllowed(origin) ? undefined : REFUSED
}

/**
 * {@link checkRequestOrigin} that refuses on any exception too: an untyped
 * call without `origin`, or a hostile object, must not let a request pass.
 */
export function originRefused(
  origin: RequestOrigin,
  rawRequest: unknown
): boolean {
  try {
    return checkRequestOrigin(origin, rawRequest) !== undefined
  } catch {
    return true
  }
}

// Лише буквальне `true`: присутність ключа не рахується, бо нетипізований
// виклик з `inProcess: false` інакше обійшов би перевірку заголовків.
function isInProcess(origin: RequestOrigin): origin is { inProcess: true } {
  return (origin as { inProcess?: unknown }).inProcess === true
}

function httpAllowed(origin: {
  secFetchSite?: string
  origin?: string
  expectedOrigin: string
}): boolean {
  // Неканонічне власне походження (зокрема "null") не можна порівнювати:
  // таке порівняння пропустило б чужий `Origin: null`.
  if (!isCanonicalOrigin(origin.expectedOrigin)) return false
  if (
    origin.secFetchSite !== undefined &&
    origin.secFetchSite !== "same-origin"
  ) {
    return false
  }
  if (origin.origin !== undefined)
    return origin.origin === origin.expectedOrigin
  // Без `Origin` лишається довіряти лише `Sec-Fetch-Site: same-origin`;
  // без обох заголовків запит відхиляється (fail-closed).
  return origin.secFetchSite === "same-origin"
}

/**
 * Whether `value` is an origin in its canonical form, as `URL.origin` writes
 * it: scheme, host in lower case and a port only when it is not the default
 * one; no path, no trailing slash, no user info. The opaque origin `"null"`
 * is not canonical. {@link checkRequestOrigin} refuses every HTTP request when
 * its `expectedOrigin` is not canonical, so check the configured origin at start.
 */
export function isCanonicalOrigin(value: string): boolean {
  try {
    return new URL(value).origin === value
  } catch {
    return false
  }
}

// Сирий вхід ще не розібраний і може кидати (геттер, Proxy): будь-який виняток
// — відмова, а тип читається один раз, щоб підміна між читаннями не діяла.
function inProcessAllowed(rawRequest: unknown): boolean {
  try {
    const type = (rawRequest as { request: { type: unknown } }).request.type
    return typeof type === "string" && IN_PROCESS_TYPES.has(type)
  } catch {
    return false
  }
}
