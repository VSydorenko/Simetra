// Перевірка бази розробника — одна реалізація для входу `testing`, запобіжника
// даних designer (`io/data.ts`) і підкоманди `simetra dev-check`, якою її
// кличуть скрипти шаблону. Індекс входу не імпортується: він кидає
// `testing.production` під час імпорту, а CLI й MCP мають працювати й там.
import pg from "pg"
import { quoteIdent } from "simetra/model"
import { DEVELOPMENT_DATABASE_SQL, type ApplyDatabase } from "simetra/schema"
import { TestingError } from "./errors"

const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/**
 * Хост, який візьме `pg`, — машина розробника: `localhost`, петля IPv4
 * `127.0.0.0/8`, `::1` чи шлях unix-сокета. DNS не розв'язується: ім'я, що
 * лише вказує на петлю, — уже не «ця машина» за формою рядка.
 */
export function isLocalHost(host: string | undefined): boolean {
  if (host === undefined || host === "") return false
  if (host.startsWith("/")) return true
  const h = host.toLowerCase()
  if (h === "localhost" || h === "::1") return true
  const m = IPV4_LOOPBACK.exec(h)
  return m !== null && m.slice(1).every((octet) => Number(octet) <= 255)
}

const notLocal = () =>
  new TestingError(
    "testing.not-local",
    "Refused: the database host is not loopback or a unix socket; only a development database on this machine is allowed. Nothing changed."
  )

/**
 * Refuses a connection string whose host is not this machine (loopback or a
 * unix socket), before any connection is opened. The host is the one `pg`
 * would use (a `host` query parameter, a repeated one, `PGHOST`). Throws
 * {@link TestingError} `testing.not-local`; an unparsable string is refused
 * the same way, without quoting it.
 */
export function assertLocalHost(dsn: string): void {
  let host: string | undefined
  try {
    // Розбирає сам `pg`, а не `URL`: повторний `host`, `socket:` чи
    // закодований шлях `URL` прочитав би інакше. З'єднання конструктор не
    // відкриває
    host = new pg.Client({ connectionString: dsn }).host
  } catch {
    // Без `cause`: помилка розбору несе сам рядок разом із паролем
    throw notLocal()
  }
  if (!isLocalHost(host)) throw notLocal()
}

/**
 * A connected client to check: its `host` and one query on that very
 * connection. `pg.Client` and a client taken from `pg.Pool` fit.
 */
export interface DevelopmentClient {
  readonly host?: string | undefined
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>
}

function assertFlagged(row: unknown): void {
  const { development, database } = (row ?? {}) as {
    development?: unknown
    database?: unknown
  }
  if (development === true) return
  // Ознаку ставить лише людина: loopback може бути тунелем до чужої бази, тож
  // команда йде разом з умовою, а скрипти її не виконують
  const name = String(database)
  throw new TestingError(
    "testing.not-development",
    `Refused: the database ${name} does not carry the database-level flag simetra.environment = 'development', and only a flagged database is treated as a development one. Nothing changed. If this database really is yours to change (a loopback address can be a tunnel), run once as a superuser: ALTER DATABASE ${quoteIdent(name)} SET simetra.environment = 'development';`
  )
}

/**
 * Refuses unless `client` is connected to this machine and the database
 * carries the database-level flag `simetra.environment = 'development'`. The
 * flag is read from the catalog on the same connection, so a session option
 * (`options=-c …`) or a role setting does not pass. Without `database` the
 * current database of the connection is checked; with it, the named database
 * of the same cluster (for a database one cannot connect to, such as a
 * template). Throws {@link TestingError} `testing.not-local` before any query,
 * or `testing.not-development`.
 */
export async function assertDevelopmentDatabase(
  client: DevelopmentClient,
  options: { database?: string } = {}
): Promise<void> {
  if (!isLocalHost(client.host)) throw notLocal()
  const { rows } = await client.query(DEVELOPMENT_DATABASE_SQL, [
    options.database ?? null,
  ])
  assertFlagged(rows[0])
}

/**
 * Порт apply, що пише лише в базу розробника. Рушій apply і
 * `runRightsMaintenance` відкривають власні з'єднання, тож перевірка — на
 * `tx` тієї самої транзакції, першим запитом, і лише тоді тіло. Хост — до
 * з'єднання. `statement` відмовляє: це DDL кластера поза транзакцією, і
 * перевірити ознаку на тому самому з'єднанні він не дає; писач плану й
 * обслуговування прав ним не користуються.
 */
export function developmentApplyDatabase(inner: ApplyDatabase): ApplyDatabase {
  return {
    async transaction(db, end, fn) {
      assertLocalHost(db.url)
      return inner.transaction(db, end, async (tx) => {
        assertFlagged((await tx.query(DEVELOPMENT_DATABASE_SQL, [null]))[0])
        return fn(tx)
      })
    },
    statement() {
      return Promise.reject(
        new Error(
          "The development apply port runs transactions only; a statement outside a transaction cannot be checked on its own connection."
        )
      )
    },
  }
}
