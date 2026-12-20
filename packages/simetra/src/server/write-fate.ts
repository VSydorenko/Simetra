import {
  CommandFailure,
  WRITE_FATES,
  type CommandError,
  type WireCommandError,
  type WireWriteError,
  type WriteFate,
} from "simetra/model"
import type { TransactionState } from "./call-scope"

// Модуль долі запису (спека журналу «Сервер» §5.3, Р-880-2, Р-880-11): одне
// місце, де сервер вирішує, чи стоїть запитаний ефект. Небезпечне лише хибне
// `not_applied` (клієнт повторить — дубль), тож його дає тільки гілка з
// доказом; решта — `unknown`.

/**
 * Клас методу рантайму для долі: `write` — метод режиму запису з одним
 * запитаним ефектом; `write-refusal-after-commit` — такий самий, але його
 * оголошена відмова за контрактом іде після коміту, що запитаного ефекту не
 * фіксує (`acceptInvitation`, `principalEnroll`); `outside` — поза моделлю
 * (читання, `reconcileFiles`, прив'язка сховища): помилки поля не несуть.
 */
export type MethodFate = "write" | "write-refusal-after-commit" | "outside"

/** Що межа знає про транзакції виклику: сирий стан останньої й стала ознака коміту запису. */
export interface CallFacts {
  /** Сирий стан останньої транзакції, як його пише кінець оболонки. */
  raw: TransactionState
  /** У виклику зафіксовано транзакцію запису; наступна транзакція її не скидає. */
  writeCommitted: boolean
}

// Кінці, після яких невідомого `COMMIT` немає: `BEGIN` не йшов, `COMMIT` не
// надіслано, відомий відкат чи тег `COMMIT`.
const SETTLED: ReadonlySet<TransactionState> = new Set([
  "none",
  "begun",
  "rolled_back",
  "committed",
])

/**
 * Доля помилки методу запису за станом виклику. `declared` — оголошена
 * відмова (`CommandFailure`, кинута методом), а не виняток, який межа
 * перетворила на `command.internal`.
 */
export function callFate(
  method: Exclude<MethodFate, "outside">,
  facts: CallFacts,
  declared: boolean
): WriteFate {
  if (SETTLED.has(facts.raw)) {
    // Після коміту запису `not_applied` — лише відмова за контрактом методу:
    // такий коміт запитаного ефекту не фіксує (§5.3, «Обсяг моделі»).
    if (facts.writeCommitted) {
      return declared && method === "write-refusal-after-commit"
        ? "not_applied"
        : "applied"
    }
    return "not_applied"
  }
  // Без доказу (`COMMIT` надіслано без кінця, обрив на `COMMIT`) — лише `unknown`.
  return "unknown"
}

/**
 * Доля, яку помилка вже несе, і виведена межею: однакові — лишається; різні —
 * `unknown`. Модуль ніколи не послаблює долі до `not_applied` чи `applied`.
 */
export function keptFate(
  existing: WriteFate | undefined,
  computed: WriteFate
): WriteFate {
  return existing === undefined || existing === computed ? computed : "unknown"
}

/**
 * Fate of a value a write method rejected with, after the request was handed
 * to it: the `fate` of a `CommandFailure` when it is a member of
 * `WRITE_FATES`, otherwise `unknown` — the write may stand. Never throws: a
 * revoked `Proxy` or a getter that throws reads as `unknown`.
 */
export function thrownFate(error: unknown): WriteFate {
  try {
    const fate: unknown =
      error instanceof CommandFailure ? error.error.fate : undefined
    return (WRITE_FATES as readonly unknown[]).includes(fate)
      ? (fate as WriteFate)
      : "unknown"
  } catch {
    return "unknown"
  }
}

/** Помилка без поля `fate`: методи поза моделлю його не несуть. */
export function withoutFate(error: CommandError): CommandError {
  const rest = { ...error }
  delete rest.fate
  return rest
}

/**
 * Whether a raw data envelope asks for a write (`request.type === "run"`).
 * Never throws: a getter that throws or a revoked `Proxy` reads as not a write.
 */
export function isWriteEnvelope(envelope: unknown): boolean {
  try {
    const request = (envelope as { request?: { type?: unknown } } | null)
      ?.request
    return request?.type === "run"
  } catch {
    return false
  }
}

/**
 * The refusal of a host boundary before the runtime method was called (origin,
 * session, envelope): for a write envelope it carries `fate: "not_applied"` —
 * nothing was sent to the database, so a repeat is safe where the code allows
 * it; for a read it stays without the field (the read error refuses it).
 */
export function refusedBeforeCall(
  envelope: unknown,
  error: WireCommandError
): WireCommandError | WireWriteError {
  return isWriteEnvelope(envelope) ? { ...error, fate: "not_applied" } : error
}
