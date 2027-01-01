// Знімок цілі в тимчасовий сервер (спека промоції §8.4). Форма — уся база без
// схем провайдера, дані — лише названі таблиці. Ціль лише читається.
//
// Каталог, форма й дані мусять бачити один стан, а це кілька з'єднань: усі
// беруть знімок однієї транзакції, яку тримає designer.
import pg from "pg"
import {
  diagnostic,
  type Diagnostic,
  type DiagnosticParams,
  type RuleCode,
} from "simetra/compiler"
import { PROVIDER_SCHEMAS, quoteIdent } from "simetra/model"
import {
  ApplyDbError,
  differingServerFacts,
  ENGINE_SESSION_TIMEOUTS,
  ensurePostgresCluster,
  postgresClusterSet,
  readLockLimits,
  readServerFacts,
  type ApplyDatabase,
  type ApplyTransaction,
  type EngineScope,
  type ServerFacts,
} from "simetra/schema"
import { CopyServerRefused, startCopyServer, type CopyServer } from "./server"
import { codeOf } from "./target-address"
import { readTarget, type TargetCatalog } from "./target-catalog"
import { openTarget, type TargetSession } from "./target-session"

/** Довше ціль мовчить, лише коли з'єднання мертве чи замок не віддають. */
const IDLE_MS = 60_000

const SQLSTATE = /^(?!E[A-Z]+$)[0-9A-Z]{5}$/

/** Пам'ять контейнера: на диск ні пароль, ні текст застосунку не йде. */
const FILES = "/dev/shm/snapshot"
const SERVICE = `PGSERVICEFILE=${FILES}/service`
/** `ensurePostgresCluster` готує ще й базу, а копія створюється за фактами цілі. */
const BOOTSTRAP_DATABASE = "simetra_copy_bootstrap"

/**
 * `psql`, а не прямий `pg_restore`: лише він називає SQLSTATE. Вивід запитів
 * не потрібен, а весь текст помилок читає тільки {@link failure}.
 */
const PSQL = `${SERVICE} psql -d service=copy -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=verbose >/dev/null`

/** A setting of the target that the copy does not have. */
export interface OmittedSetting {
  /** The role the setting belongs to; `null` — every session of the database. */
  readonly role: string | null
  readonly name: string
}

/** A temporary copy of the target made by {@link copyTarget}. */
export interface TargetCopy {
  /** The copy under the role of the plan. */
  readonly url: string
  /** Names only: a value may be a key of an external service. */
  readonly omittedSettings: readonly OmittedSetting[]
  /** What the copy lacks besides; the rehearsal goes on without it. */
  readonly warnings: readonly Diagnostic[]
  /** Removes the copy with its server; safe to repeat. */
  close(): Promise<void>
}

/**
 * Copies the target into a temporary server on this machine: the form of the
 * whole database, rows of the plan boundary, of the platform schema and of the
 * tables they reference, and keys instead of people. Only reads the target.
 * Throws only {@link CopyServerRefused}, which holds nothing of the address;
 * nothing of the copy is left then. A target silent for `idleMs` ends the work.
 * `signal` stops it until the copy is ready and throws the abort reason.
 */
export async function copyTarget(o: {
  target: string
  scope: EngineScope
  writer: ApplyDatabase
  labels?: Readonly<Record<string, string>>
  idleMs?: number
  signal?: AbortSignal
}): Promise<TargetCopy> {
  const { signal, idleMs = IDLE_MS } = o
  const session = await openTarget(o.target, {
    idleMs,
    directory: FILES,
    signal,
  })
  const { tx } = session
  let step = "read the catalog"
  try {
    await tx.query("BEGIN READ ONLY")
    const lockLimits = await readLockLimits(tx)
    // Образ може тягтися довго, а відкрита транзакція заважала б цілі
    await tx.query("ROLLBACK")
    const server = await startCopyServer({
      lockLimits,
      labels: o.labels,
      signal,
    })
    try {
      await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
      for (const timeout of ENGINE_SESSION_TIMEOUTS)
        await tx.query(`SET LOCAL ${timeout} = 0`)
      // Каталог пише повні назви лише для схем поза шляхом пошуку
      await tx.query("SET LOCAL search_path = pg_catalog, pg_temp")
      const catalog = await readTarget(tx, o.scope)
      step = "restore"
      const copy = await restore(
        { server, session, writer: o.writer, idleMs, signal },
        catalog
      )
      // Перерваний виклик копії не чекає: її ніхто не закрив би
      signal?.throwIfAborted()
      return copy
    } catch (error) {
      // До з'єднання з ціллю: копія з даними людей не чекає на мережу
      await server.close()
      throw error
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof CopyServerRefused) throw error
    const code = codeOf(error)
    throw refused(step, "", new Set(), {
      sqlstate: code !== undefined && SQLSTATE.test(code) ? code : undefined,
      seconds: session.stalled() ? idleMs / 1000 : undefined,
    })
  } finally {
    session.destroy()
  }
}

async function restore(
  o: {
    server: CopyServer
    session: TargetSession
    writer: ApplyDatabase
    idleMs: number
    signal?: AbortSignal
  },
  target: TargetCatalog
): Promise<TargetCopy> {
  const { server, session, writer, idleMs, signal } = o
  const { database, names } = target
  const on = (name: string) => {
    const url = new URL(server.adminUrl)
    url.pathname = `/${encodeURIComponent(name)}`
    return url.toString()
  }
  const copy = { url: on(database) }

  /** Крок самого designer на копії, від суперкористувача. */
  const write = async <T>(
    step: string,
    fn: (tx: ApplyTransaction) => Promise<T>,
    db = copy
  ): Promise<T> => {
    signal?.throwIfAborted()
    return writer
      .transaction(db, "commit", fn)
      .catch((error: unknown) => Promise.reject(ownFailure(step, error, names)))
  }
  const all = (step: string, statements: readonly string[]) =>
    write(step, async (tx) => {
      // Тіло функції може читати те, чого на копії немає
      await tx.query("SET LOCAL check_function_bodies = off")
      for (const sql of statements) await tx.query(sql)
    })

  /** Крок клієнтів Postgres у контейнері. */
  const run = async (
    step: string,
    script: string,
    { input, stalled }: { input?: string; stalled?: () => boolean } = {}
  ): Promise<string> => {
    const result = await server.exec(
      ["bash", "-o", "pipefail", "-c", `umask 077; ${script}`],
      { input, signal }
    )
    if (result.code !== 0)
      throw failure(
        step,
        result.stderr,
        names,
        stalled?.() === true ? idleMs / 1000 : undefined
      )
    return result.stdout
  }
  const put = (name: string, content: string) =>
    run("files", `mkdir -p ${FILES}; cat >${FILES}/${name}`, { input: content })
  /** Крок, що читає ціль: власний прохід і межа мовчання. */
  const dump = async (step: string, script: string) => {
    const passage = await server
      .openPassage(session.address.net, { idleMs })
      .catch((error: unknown) => Promise.reject(ownFailure(step, error, names)))
    try {
      const { username, password } = new URL(server.adminUrl)
      await put(
        "service",
        service("target", {
          ...session.address.service,
          port: String(passage.port),
        }) +
          service("copy", {
            host: "127.0.0.1",
            user: username,
            password: decodeURIComponent(password),
            dbname: database,
            sslmode: "disable",
          })
      )
      await run(step, script, { stalled: passage.stalled })
    } finally {
      passage.close()
    }
  }

  await cluster(writer, server.adminUrl, on, target.server, names)
  await write(
    "roles",
    async (tx) => {
      const present = await tx.query<{ name: string }>(
        "SELECT rolname AS name FROM pg_catalog.pg_roles"
      )
      for (const role of target.roles) {
        const verb = present.some((r) => r.name === role.name)
          ? "ALTER"
          : "CREATE"
        await tx.query(
          `${verb} ROLE ${quoteIdent(role.name)} ${role.attributes}`
        )
      }
      for (const sql of target.memberships) await tx.query(sql)
    },
    { url: server.adminUrl }
  )
  const { encoding, collate, ctype, locale } = target.server
  const maintain = (sql: string) =>
    writer
      .statement({ url: server.adminUrl }, sql)
      .catch((error: unknown) =>
        Promise.reject(ownFailure("database", error, names))
      )
  if (database === "postgres") await maintain("DROP DATABASE postgres")
  await maintain(
    `CREATE DATABASE ${quoteIdent(database)} TEMPLATE template0 OWNER ${quoteIdent(target.owner)}
         ENCODING ${pg.escapeLiteral(encoding)} LC_COLLATE ${pg.escapeLiteral(collate)} LC_CTYPE ${pg.escapeLiteral(ctype)}
         LOCALE_PROVIDER icu ICU_LOCALE ${pg.escapeLiteral(locale ?? "")}`
  )
  await write("extensions", async (tx) => {
    // До першого рядка: на іншому сервері знімок нічого не доводив би
    const facts = differingServerFacts(target.server, await readServerFacts(tx))
    if (facts.length > 0)
      throw new CopyServerRefused("apply.copy-target-unsupported", {
        facts: facts.join(", "),
      })
    for (const sql of target.schemas) await tx.query(sql)
    for (const { name, version, schema } of target.extensions) {
      const [found] = await tx.query(
        "SELECT FROM pg_catalog.pg_available_extension_versions WHERE name = $1 AND version = $2",
        [name, version]
      )
      if (found === undefined)
        throw new CopyServerRefused("apply.copy-target-unsupported", {
          extension: name,
          version,
        })
      await tx.query(
        `CREATE EXTENSION ${quoteIdent(name)} SCHEMA ${quoteIdent(schema)} VERSION ${pg.escapeLiteral(version)}`
      )
    }
  })
  await all("rights and the table of people", [
    ...target.rights,
    ...target.identity,
    ...target.identityRights,
  ])

  for (const [name, content] of Object.entries(session.address.files))
    await put(name, content)
  const from = `${SERVICE} pg_dump -d service=target --snapshot=${pg.escapeLiteral(target.snapshot)}`
  // Форма — файлом: її зміст треба відсіяти, а відновити двома частинами, між
  // якими стають дані. Рядків у ній немає, тож пам'яті досить
  await dump(
    "read the form",
    `${from} --schema-only -Fc -Z0 --no-tablespaces --no-subscriptions --no-large-objects \\
       ${PROVIDER_SCHEMAS.map((s) => `-N ${s}`).join(" ")} >${FILES}/form`
  )
  const skipped = new Set([
    ...target.unverified.map((f) => `2606 ${f.oid}`),
    // Крім `public`: її копія не створювала, тож власника дає лише форма
    ...target.extensions
      .filter((e) => e.schema !== "public")
      .map((e) => `2615 ${e.schemaOid}`),
  ])
  /** Записи змісту форми; `of` — записи, від яких запис залежить, лише з `-v`. */
  const contentsOf = async (options: string) => {
    const contents = await run("form", `pg_restore -l ${options} ${FILES}/form`)
    const found: {
      line: string
      id: string
      object: string
      type: string
      of: string[]
    }[] = []
    for (const line of contents.split("\n")) {
      const of = /^;\s+depends on:((?: \d+)+)$/.exec(line)?.[1]
      if (of !== undefined) found.at(-1)?.of.push(...of.trim().split(" "))
      if (line === "" || line.startsWith(";")) continue
      // `s`: назва може мати й такий кінець рядка, як U+2028
      const [, id, object, type] = /^(\d+); (\d+ \d+) (.*)$/s.exec(line) ?? []
      // Нерозпізнаний запис міг би пронести те, що нижче відсіяно
      if (id === undefined || object === undefined || type === undefined)
        throw refused("read the contents of the form", "", names)
      found.push({ line, id, object, type, of: [] })
    }
    return found
  }
  // Коментар ключа свого oid не має: за відкладеним ключем його видно лише із
  // залежності. Коментар схеми розширення лишається: сама схема вже є. Окремим
  // читанням, бо `-v` друкує всі записи, хоч би яку частину просили
  const whole = await contentsOf("-v")
  const later = new Set(
    whole
      .filter((e) => e.object.startsWith("2606 ") && skipped.has(e.object))
      .map((e) => e.id)
  )
  const comments = new Set(
    whole
      .filter((e) => e.type.startsWith("COMMENT "))
      .filter((e) => e.of.some((id) => later.has(id)))
      .map((e) => e.id)
  )
  /**
   * Записи частини форми. Поділ — лише тут: права й коментарі свого розділу не
   * мають, `pg_restore` бере його від попереднього запису, а в шматку переліку
   * попереднього може не бути.
   */
  const entries = async (section: string) =>
    (await contentsOf(`--section=${section}`)).filter(
      (e) =>
        !skipped.has(e.object) &&
        !comments.has(e.id) &&
        // `USER MAPPING` несе пароль чужого сервера, а свого ключа `pg_dump` для
        // нього не має
        !e.type.startsWith("USER MAPPING ")
    )
  const read = `pg_restore -f - --no-tablespaces -L ${FILES}/contents ${FILES}/form`
  const list = (part: readonly { line: string }[]) =>
    put("contents", part.map((e) => e.line).join("\n"))
  const form = async (step: string, part: readonly { line: string }[]) => {
    await list(part)
    await run(step, `${read} | ${PSQL}`)
  }

  // Чужі сервери й таблиці — по одному, на своєму місці в порядку залежностей:
  // їхній текст іде через designer, який прибирає з нього значення `OPTIONS`
  const before = await entries("pre-data")
  let start = 0
  for (const [i, entry] of before.entries()) {
    const found = target.foreign.find((f) => f.entry === entry.object)
    if (found === undefined) continue
    await form("restore the form before the rows", before.slice(start, i))
    start = i + 1
    await list([entry])
    const sql = withoutOptions(await run("foreign objects", read))
    await run("foreign objects", PSQL, { input: sql }).catch(
      (error: unknown) => {
        if (!(error instanceof CopyServerRefused)) throw error
        const { sqlstate } = error.diagnostic.params ?? {}
        throw new CopyServerRefused("apply.copy-foreign-options", {
          object: found.name,
          ...(sqlstate === undefined ? {} : { sqlstate }),
        })
      }
    )
  }
  await form("restore the form before the rows", before.slice(start))
  // Порожній перелік означав би для `pg_dump` усю базу
  if (target.data.length > 0) {
    await put(
      "tables",
      target.data
        .map(
          (t) => `include table ${quoteIdent(t.schema)}.${quoteIdent(t.name)}\n`
        )
        .join("")
        // У цьому файлі зворотна риска — початок екранування
        .replaceAll("\\", "\\\\")
    )
    await dump(
      "copy the rows",
      `${from} --data-only --strict-names --filter=${FILES}/tables | ${PSQL}`
    )
  }
  // Далі ціль не потрібна, а відкрита транзакція тримала б її прибирання
  await session.end()
  // Люди — до ключів, що на них посилаються, і до тригерів, що діяли б на них
  await all("keys of people", target.people)
  await all("triggers of the table of people", target.triggers)
  await form("restore the form after the rows", await entries("post-data"))
  const warnings: Diagnostic[] = []
  const warn = (code: RuleCode, params: DiagnosticParams) =>
    warnings.push(diagnostic(code, "", "", params))
  const keys: string[] = []
  for (const { key, table, sql } of target.unverified)
    if (sql === null) warn("apply.copy-key-omitted", { key, table })
    else keys.push(sql)
  await all("foreign keys", keys)
  for (const { name, sql } of target.views)
    await writer
      .transaction(copy, "commit", (tx) => tx.query(sql))
      .catch((error: unknown) => {
        // Подання може читати те, чого на копії свідомо немає
        if (!(error instanceof ApplyDbError))
          throw ownFailure("materialized views", error, names)
        warn("apply.copy-view-not-refreshed", {
          view: name,
          sqlstate: error.sqlstate ?? "unknown",
        })
      })
  await run("files", `rm -rf ${FILES}`)
  await write("statistics", (tx) => tx.query("ANALYZE"))
  // Останніми: `role` бази забрав би права в кроків вище
  await write("settings", (tx) => copySettings(tx, database, target.settings))

  const url = new URL(copy.url)
  url.searchParams.set(
    "options",
    `-c role=${target.role.replace(/[\\\s]/g, "\\$&")}`
  )
  return {
    url: url.toString(),
    omittedSettings: target.settings
      .filter((s) => s.value === null)
      .map(({ role, name }) => ({ role, name })),
    warnings,
    close: server.close,
  }
}

/**
 * Ролі профілю й запечатаний шаблон тіней. Саме до ролей цілі: чуже членство в
 * ролі платформи тут — відмова, а на цілі воно буває.
 */
async function cluster(
  writer: ApplyDatabase,
  admin: string,
  on: (name: string) => string,
  facts: ServerFacts,
  names: ReadonlySet<string>
): Promise<void> {
  // Профіль має лише бази ICU: з іншою і шаблон тіней був би не той
  if (facts.localeProvider !== "i" || facts.locale === null)
    throw new CopyServerRefused("apply.copy-target-unsupported", {
      facts: "localeProvider",
    })
  const set = postgresClusterSet(BOOTSTRAP_DATABASE, facts.locale)
  const result = await ensurePostgresCluster(
    writer,
    {
      maintenance: { url: admin },
      target: { url: on(set.database) },
      template: { url: on(set.template) },
    },
    set
  ).catch((error: unknown) =>
    Promise.reject(ownFailure("platform roles", error, names))
  )
  if (!result.ok) {
    const [first] = result.error
    throw new CopyServerRefused(first!.code, first!.params)
  }
}

/**
 * Текст `pg_dump` без значень `OPTIONS`: там лежать ключі чужих серверів.
 * Рядки, назви й коментарі йдуть як є, тож те саме слово в них не збиває.
 */
function withoutOptions(sql: string): string {
  const quoted = `'(?:[^']|'')*'|"(?:[^"]|"")*"`
  const name = `(?:"(?:[^"]|"")*"|[^\\s"'])+`
  const options = `OPTIONS \\((?:${quoted}|[^'")])*\\)`
  return sql.replace(
    new RegExp(
      // Оператор, що дає колонці лише `OPTIONS`, зникає цілим
      `(ALTER FOREIGN TABLE ONLY ${name} ALTER COLUMN ${name} ${options};|\\b${options})|--[^\\n]*|${quoted}`,
      "g"
    ),
    (text, removed: string | undefined) => (removed === undefined ? text : "")
  )
}

async function copySettings(
  tx: ApplyTransaction,
  database: string,
  settings: TargetCatalog["settings"]
): Promise<void> {
  const db = `DATABASE ${quoteIdent(database)}`
  for (const { role, name, value, here } of settings) {
    if (value === null) continue
    const owner =
      role === null ? db : `ROLE ${quoteIdent(role)}${here ? ` IN ${db}` : ""}`
    if (name === "role") {
      await tx.query(`ALTER ${owner} SET role TO ${pg.escapeLiteral(value)}`)
      continue
    }
    // Список (`search_path`) лежить уже в лапках: один літерал зробив би з
    // нього одну схему
    await tx.query("SELECT pg_catalog.set_config($1, $2, true)", [name, value])
    await tx.query(`ALTER ${owner} SET ${quoteIdent(name)} FROM CURRENT`)
  }
}

/** One entry of a `libpq` service file. */
export function service(
  name: string,
  settings: Readonly<Record<string, string>>
): string {
  // Новий рядок у паролі чи назві бази став би окремим параметром
  if (Object.values(settings).some((value) => /[\r\n\0]/.test(value)))
    throw new CopyServerRefused("apply.copy-address-invalid")
  return [
    `[${name}]`,
    ...Object.entries(settings).map(([k, v]) => `${k}=${v}`),
    "",
  ].join("\n")
}

/** Збій кроку самого designer: текст помилки далі не йде. */
function ownFailure(
  step: string,
  error: unknown,
  names: ReadonlySet<string>
): CopyServerRefused {
  if (error instanceof CopyServerRefused) return error
  return error instanceof ApplyDbError
    ? refused(step, error.message, names, { sqlstate: error.sqlstate })
    : refused(step, "", names)
}

/**
 * Turns the output of a failed tool into a refusal. The output holds values of
 * rows (`DETAIL`, `CONTEXT`, the message itself), so only two things leave
 * here: the SQLSTATE and a name that the catalog of the target has.
 */
export function failure(
  step: string,
  stderr: string,
  names: ReadonlySet<string>,
  seconds?: number
): CopyServerRefused {
  return refused(step, stderr, names, {
    sqlstate: /^(?:psql:\S+ )?ERROR: {2}([0-9A-Z]{5}): /m.exec(stderr)?.[1],
    seconds,
  })
}

function refused(
  step: string,
  text: string,
  names: ReadonlySet<string>,
  params: { sqlstate?: string; seconds?: number } = {}
): CopyServerRefused {
  const object = text
    .match(/[\p{L}_][\p{L}\p{N}_$]*/gu)
    ?.find((w) => names.has(w))
  const known: [string, string | number | undefined][] = Object.entries({
    step,
    object,
    ...params,
  })
  return new CopyServerRefused(
    "apply.copy-snapshot-failed",
    Object.fromEntries(
      known.filter(([, value]) => value !== undefined)
    ) as DiagnosticParams
  )
}
