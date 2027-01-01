// Адреса цілі для `pg_dump` у контейнері. Її розбирає той самий `pg`, яким
// designer ходить до цілі: другий розбір дав би інший хост, роль чи TLS.
import type { NetConnectOpts } from "node:net"
import { getCACertificates } from "node:tls"
import pg from "pg"
import { CopyServerRefused } from "./server"

/** Параметри, дію яких несуть поля клієнта `pg` або рядки нижче. */
const PARAMETERS: ReadonlySet<string> = new Set([
  "host",
  "port",
  "user",
  "password",
  "options",
  "ssl",
  "sslmode",
  "sslrootcert",
  "sslcert",
  "sslkey",
  "sslnegotiation",
  "uselibpqcompat",
  "channel_binding",
  // На знімок не діють
  "application_name",
  "connect_timeout",
])
/** Параметри, які `libpq` читає під тією самою назвою. */
const PASSED = ["sslnegotiation", "channel_binding"]

/** Один збіг нічого не доводить, а різний процес видно вже за кілька питань. */
const POOLER_QUESTIONS = 5

export type Tls =
  | boolean
  | {
      ca?: string
      cert?: string
      key?: string
      rejectUnauthorized?: boolean
      checkServerIdentity?: unknown
    }

/** The target as the client tools of the copy server need it. */
export interface TargetAddress {
  /** Where this process dials. */
  readonly net: NetConnectOpts
  /**
   * Settings of a `libpq` service without the port. They hold the password:
   * they go only into a file in the memory of the container.
   */
  readonly service: Readonly<Record<string, string>>
  /** Contents of the files that `service` names, by file name. */
  readonly files: Readonly<Record<string, string>>
}

/**
 * Reads the address of the target and connects to it once: refuses a parameter
 * it cannot pass on and a transaction-mode pooler. Nothing else may run on the
 * target before it.
 */
export async function targetAddress(
  url: string,
  directory: string
): Promise<TargetAddress> {
  const query = new URL(url, "postgres://base").searchParams
  for (const parameter of query.keys())
    if (!PARAMETERS.has(parameter))
      throw new CopyServerRefused("apply.copy-address-parameter", { parameter })
  const client = new pg.Client({ connectionString: url })
  // Обрив дійде до виклику через запит, а необроблена подія зняла б процес
  client.on("error", () => undefined)
  try {
    await client.connect()
    const processes = new Set<unknown>()
    // Поза транзакцією: у ній пулер тримав би одне з'єднання
    for (let i = 0; i < POOLER_QUESTIONS; i++) {
      const { rows } = await client.query<{ pid: number }>(
        "SELECT pg_catalog.pg_backend_pid() AS pid"
      )
      processes.add(rows[0]?.pid)
    }
    if (processes.size > 1) throw new CopyServerRefused("apply.copy-pooler")
  } finally {
    await client.end().catch(() => undefined)
  }

  const { host, port } = client
  const socket = host.startsWith("/")
  const tls = tlsService(client.ssl as Tls, directory)
  const { options } = (
    client as unknown as { connectionParameters: { options?: string } }
  ).connectionParameters
  return {
    net: socket ? { path: `${host}/.s.PGSQL.${port}` } : { host, port },
    service: {
      // Назва — для перевірки сертифіката, а з'єднання йде в прохід
      host: socket ? "localhost" : host,
      hostaddr: "127.0.0.1",
      user: client.user ?? "",
      // `pg` уже додав пароль з `PGPASSWORD` чи `.pgpass`
      ...(client.password ? { password: client.password } : {}),
      dbname: client.database ?? "",
      ...(options ? { options } : {}),
      // Повторне з'єднання іншим способом прохід не пустив би
      gssencmode: "disable",
      ...Object.fromEntries(
        PASSED.flatMap((name) => {
          const value = query.get(name)
          return value === null ? [] : [[name, value]]
        })
      ),
      ...tls.service,
    },
    files: tls.files,
  }
}

/**
 * The check that `pg` really made, in the words of `libpq`. Without a CA of
 * its own the address trusts what Node trusts: the container has another store.
 */
export function tlsService(
  tls: Tls,
  directory: string
): Pick<TargetAddress, "service" | "files"> {
  if (tls === false) return { service: { sslmode: "disable" }, files: {} }
  const { ca, cert, key, rejectUnauthorized, checkServerIdentity } =
    tls === true ? {} : tls
  const verified = rejectUnauthorized !== false
  const files: Record<string, string> = {
    ...(verified
      ? { sslrootcert: ca ?? getCACertificates("default").join("\n") }
      : {}),
    ...(cert === undefined ? {} : { sslcert: cert }),
    ...(key === undefined ? {} : { sslkey: key }),
  }
  return {
    service: {
      sslmode: !verified
        ? "require"
        : checkServerIdentity === undefined
          ? "verify-full"
          : "verify-ca",
      ...Object.fromEntries(
        Object.keys(files).map((name) => [name, `${directory}/${name}`])
      ),
    },
    files,
  }
}
