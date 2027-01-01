// Одне з'єднання designer з ціллю на весь знімок. Сокет тут свій, а не той,
// що робить порт: лише так мовчання мережі має межу на кожному кроці, від
// входу до `ROLLBACK`, і з'єднання можна обірвати, не чекаючи відповіді.
import { Socket } from "node:net"
import pg from "pg"
import type { ApplyTransaction } from "simetra/schema"
import { CopyServerRefused } from "./server"
import {
  addressParameters,
  codeOf,
  readable,
  targetAddress,
  type TargetAddress,
} from "./target-address"

/** Один збіг нічого не доводить, а різний процес видно вже за кілька питань. */
const POOLER_QUESTIONS = 5

/** The connection of this process to the target made by {@link openTarget}. */
export interface TargetSession {
  readonly address: TargetAddress
  readonly tx: ApplyTransaction
  /** Whether the connection was cut because the target kept silent. */
  stalled(): boolean
  /** Ends the transaction on the target; never fails. */
  end(): Promise<void>
  /** Cuts the connection without waiting for the target; safe to repeat. */
  destroy(): void
}

/**
 * Connects to the target. Refuses an address it cannot read or pass on, a
 * target that does not let in, and a transaction-mode pooler; a refusal holds
 * nothing of the address. A target silent for `idleMs` is cut off. `signal`
 * cuts the connection too.
 */
export async function openTarget(
  url: string,
  {
    idleMs,
    directory,
    signal,
  }: { idleMs: number; directory: string; signal?: AbortSignal }
): Promise<TargetSession> {
  signal?.throwIfAborted()
  const parameters = addressParameters(url)
  const socket = new Socket()
  let stalled = false
  socket.setTimeout(idleMs, () => {
    stalled = true
    socket.destroy()
  })
  const client = readable(
    () => new pg.Client({ connectionString: url, stream: () => socket })
  )
  // Обрив дійде до виклику через запит, а необроблена подія зняла б процес
  client.on("error", () => undefined)

  let pending = 0
  let last: Promise<unknown> = Promise.resolve()
  // По одному: `pg` не приймає запиту поверх незавершеного
  const query = async (
    sql: string,
    params?: readonly unknown[]
  ): Promise<Record<string, unknown>[]> => {
    pending++
    const result = last.then(() =>
      client.query<Record<string, unknown>>(sql, params as unknown[])
    )
    last = result.catch(() => undefined).finally(() => pending--)
    return (await result).rows
  }
  // Поки йдуть рядки, це з'єднання мовчить: питання тримає його живим для
  // балансувальника й показує, чи жива ціль
  const beat = setInterval(() => {
    if (pending === 0) void query("SELECT 1").catch(() => undefined)
  }, idleMs / 2)
  const destroy = () => {
    clearInterval(beat)
    signal?.removeEventListener("abort", destroy)
    socket.destroy()
  }
  signal?.addEventListener("abort", destroy)

  try {
    pending++
    await client.connect()
    pending--
    const processes = new Set<unknown>()
    // Поза транзакцією: у ній пулер тримав би одне з'єднання
    for (let i = 0; i < POOLER_QUESTIONS; i++)
      processes.add(
        (await query("SELECT pg_catalog.pg_backend_pid() AS pid"))[0]?.pid
      )
    if (processes.size > 1) throw new CopyServerRefused("apply.copy-pooler")
  } catch (error) {
    destroy()
    signal?.throwIfAborted()
    if (error instanceof CopyServerRefused) throw error
    const reason = codeOf(error)
    // Сама помилка несе роль, хост чи шлях, тож далі йде лише її код
    throw new CopyServerRefused("apply.copy-target-unreachable", {
      ...(stalled ? { seconds: idleMs / 1000 } : {}),
      ...(reason === undefined ? {} : { reason }),
    })
  }

  return {
    address: targetAddress(client, parameters, directory),
    tx: {
      query: async <R extends Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[]
      ) => (await query(sql, params)) as R[],
      extract: () =>
        Promise.reject(new Error("the snapshot does not extract a catalog")),
    },
    stalled: () => stalled,
    async end() {
      clearInterval(beat)
      await client.end().catch(() => undefined)
      destroy()
    },
    destroy,
  }
}
