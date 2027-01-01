// Адреса цілі для `pg_dump` у контейнері. Її розбирає той самий `pg`, яким
// designer ходить до цілі: другий розбір дав би інший хост, роль чи TLS.
import type { NetConnectOpts } from "node:net"
import { getCACertificates } from "node:tls"
import type pg from "pg"
import { parse } from "pg-connection-string"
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
  // Дає сам розбирач або на знімок не діють
  "database",
  "client_encoding",
  "application_name",
  "connect_timeout",
])
/** Параметри, які `libpq` читає під тією самою назвою. */
const PASSED = ["sslnegotiation", "channel_binding"]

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
 * Reads the parameters of an address as `pg` does and refuses one that the
 * snapshot cannot pass on.
 */
export function addressParameters(
  url: string
): Readonly<Record<string, unknown>> {
  const parameters = readable(() => parse(url))
  for (const [parameter, value] of Object.entries(parameters))
    if (!PARAMETERS.has(parameter) && value !== undefined && value !== null)
      throw new CopyServerRefused(
        "apply.copy-address-parameter",
        // Після хибного екранування назвою стає шматок пароля
        /^[a-z_]+$/.test(parameter) ? { parameter } : {}
      )
  return parameters
}

/** The target that `client` is connected to, for a tool in the container. */
export function targetAddress(
  client: pg.Client,
  parameters: Readonly<Record<string, unknown>>,
  directory: string
): TargetAddress {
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
          const value = parameters[name]
          return typeof value === "string" ? [[name, value]] : []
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

/** Код Node, TLS чи SQLSTATE: стала, у якій немає нічого з адреси. */
export function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
    ? code
    : undefined
}

/** Розбір адреси: помилка розбирача несе саму адресу чи шлях файла з неї. */
export function readable<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    const reason = codeOf(error)
    throw new CopyServerRefused(
      "apply.copy-address-invalid",
      reason === undefined ? {} : { reason }
    )
  }
}
