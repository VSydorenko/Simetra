import type { DiagnosticParams, RuleCode } from "simetra/compiler"
import { quoteIdent } from "simetra/model"
import type { EngineDiagnostic } from "../engine"
import type { PlanArtifact } from "./artifact"
import { applyDiagnostic } from "./diagnostic"
import {
  compareFingerprints,
  readFingerprint,
  type CatalogFingerprint,
  type FingerprintSection,
} from "./fingerprint"
import { PLPGSQL_CHECK } from "./function-checks"
import { ApplyDbError, type ApplyTransaction } from "./port"
import {
  differingServerFacts,
  readServerFacts,
  serverVersionRefusal,
  type ServerFacts,
} from "./server"
import { readLedgerHead } from "./state"

/** Settings that size the lock table of a server. */
export type LockLimits = Readonly<
  Record<
    | "max_locks_per_transaction"
    | "max_connections"
    | "max_prepared_transactions",
    number
  >
>

/** Reads the {@link LockLimits} of the server. */
export async function readLockLimits(
  tx: ApplyTransaction
): Promise<LockLimits> {
  const [limits] = await tx.query<LockLimits>(
    `SELECT pg_catalog.current_setting('max_locks_per_transaction')::int AS max_locks_per_transaction,
            pg_catalog.current_setting('max_connections')::int AS max_connections,
            pg_catalog.current_setting('max_prepared_transactions')::int AS max_prepared_transactions`
  )
  return limits!
}

type CopyPlan = Pick<
  PlanArtifact,
  | "scope"
  | "role"
  | "server"
  | "ledgerHead"
  | "targetFingerprint"
  | "plpgsqlCheck"
>

/** What a copy of the target must share with it. */
export interface CopyFacts {
  server: ServerFacts
  role: string
  /** Of the role of the plan, whoever the session is; `null` — no such role. */
  planRole: { superuser: boolean; bypassrls: boolean } | null
  /** `undefined` — the role of the session may not read the ledger. */
  ledgerHead: string | null | undefined
  fingerprint: CatalogFingerprint
  extensions: {
    name: string
    version: string
    schema: string
    relocatable: boolean
    /** Versions the server can install. */
    offered: string[]
    /** Versions `ALTER EXTENSION … UPDATE` reaches from the installed one. */
    updates: string[]
  }[]
  /** Whether the server offers `plpgsql_check`. */
  checkOffered: boolean
  /** Schemas the role of the plan may use. */
  usableSchemas: string[]
  lockLimits: LockLimits
}

async function readCopyFacts(
  tx: ApplyTransaction,
  plan: Pick<CopyPlan, "scope" | "role">
): Promise<CopyFacts> {
  const [session] = await tx.query<{
    role: string
    planRole: CopyFacts["planRole"]
    checkOffered: boolean
    usableSchemas: string[]
  }>(
    // Ролі плану на копії може не бути: тоді вона має лише права PUBLIC
    `SELECT current_user::text AS role,
            (SELECT pg_catalog.json_build_object('superuser', rolsuper, 'bypassrls', rolbypassrls)
               FROM pg_catalog.pg_roles WHERE rolname = $1) AS "planRole",
            EXISTS (SELECT FROM pg_catalog.pg_available_extensions WHERE name = '${PLPGSQL_CHECK}') AS "checkOffered",
            ARRAY(SELECT n.nspname::text FROM pg_catalog.pg_namespace n
                   WHERE pg_catalog.has_schema_privilege(
                     coalesce((SELECT rolname FROM pg_catalog.pg_roles WHERE rolname = $1), 'public'::name), n.oid, 'USAGE')
            ) AS "usableSchemas"`,
    [plan.role]
  )
  return {
    ...session!,
    server: await readServerFacts(tx),
    ledgerHead: await readableLedgerHead(tx),
    fingerprint: await readFingerprint(tx, plan.scope),
    extensions: await tx.query(
      // Без файлів розширення на сервері перелік його шляхів — помилка
      `SELECT e.extname::text AS name, e.extversion AS version, n.nspname::text AS schema,
              e.extrelocatable AS relocatable,
              ARRAY(SELECT v.version FROM pg_catalog.pg_available_extension_versions v
                     WHERE v.name = e.extname) AS offered,
              CASE WHEN EXISTS (SELECT FROM pg_catalog.pg_available_extensions a WHERE a.name = e.extname)
                   THEN ARRAY(SELECT p.target FROM pg_catalog.pg_extension_update_paths(e.extname) p
                               WHERE p.source = e.extversion AND p.path IS NOT NULL)
                   ELSE '{}' END AS updates
         FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
        ORDER BY e.extname`
    ),
    lockLimits: await readLockLimits(tx),
  }
}

/** Чужа роль на копії ledger не читає, а перелік мусить дійти до кінця. */
async function readableLedgerHead(
  tx: ApplyTransaction
): Promise<string | null | undefined> {
  await tx.query("SAVEPOINT simetra_copy_ledger")
  try {
    return await readLedgerHead(tx)
  } catch (error) {
    if (!(error instanceof ApplyDbError) || error.sqlstate !== "42501")
      throw error
    await tx.query("ROLLBACK TO SAVEPOINT simetra_copy_ledger")
    return undefined
  }
}

/** Нечитний чужій ролі ledger нічого не каже про саму базу. */
const ledgerDiffers = (
  plan: Pick<CopyPlan, "role">,
  expected: string | null | undefined,
  facts: CopyFacts
): boolean =>
  facts.ledgerHead !== expected &&
  (facts.ledgerHead !== undefined || facts.role === plan.role)

function sectionsOf(
  a: CatalogFingerprint,
  b: CatalogFingerprint,
  owner: boolean
): FingerprintSection[] {
  const comparison = compareFingerprints(a, b, { owner })
  if (!comparison.comparable)
    throw new Error("the plan holds a fingerprint of another version")
  return comparison.differing
}

/**
 * Reads the target of a group plan before a copy of it is made or judged. A
 * target that is no longer the one of the plan is refused here: otherwise its
 * own changes would look like defects of the copy. Only reads.
 */
export async function readPlanTarget(
  tx: ApplyTransaction,
  plan: CopyPlan
): Promise<
  | { ok: true; facts: CopyFacts }
  | { ok: false; diagnostics: EngineDiagnostic[] }
> {
  const unsupported = await serverVersionRefusal(tx)
  if (unsupported !== undefined)
    return { ok: false, diagnostics: [unsupported] }
  const facts = await readCopyFacts(tx, plan)
  const changed = (sections: string) =>
    applyDiagnostic("apply.target-changed", "error", { sections })
  const sections = sectionsOf(plan.targetFingerprint, facts.fingerprint, true)
  const diagnostics = [
    ...(facts.role === plan.role
      ? []
      : [
          applyDiagnostic("apply.role-mismatch", "error", {
            plan: plan.role,
            current: facts.role,
          }),
        ]),
    ...(differingServerFacts(plan.server, facts.server).length === 0
      ? []
      : [changed("server")]),
    ...(ledgerDiffers(plan, plan.ledgerHead, facts) ? [changed("ledger")] : []),
    ...(sections.length === 0 ? [] : [changed(sections.join(", "))]),
  ]
  return diagnostics.length === 0
    ? { ok: true, facts }
    : { ok: false, diagnostics }
}

/**
 * Takes a random lock on the target and returns its key for {@link checkCopy}.
 * Advisory locks live within one database, so a copy that cannot take the same
 * key is the target itself, whatever its address says.
 */
export async function holdCopyProbe(tx: ApplyTransaction): Promise<string> {
  const key = String(crypto.getRandomValues(new BigInt64Array(1))[0])
  await tx.query("SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)", [key])
  return key
}

/**
 * Judges a copy of the target before the rehearsal: every difference at once,
 * one diagnostic with the fix for each; empty — the copy is good. `key` comes
 * from {@link holdCopyProbe}, whose transaction on the target is still open.
 */
export async function checkCopy(
  tx: ApplyTransaction,
  plan: CopyPlan,
  target: CopyFacts,
  o: { key: string; temporary: boolean }
): Promise<EngineDiagnostic[]> {
  const [probe] = await tx.query<{ free: boolean }>(
    "SELECT pg_catalog.pg_try_advisory_xact_lock($1::bigint) AS free",
    [o.key]
  )
  if (probe?.free !== true)
    return [applyDiagnostic("apply.copy-is-target", "error")]
  const old = await serverVersionRefusal(tx)
  // Каталог старішого сервера має іншу форму: решти не прочитати
  if (old !== undefined)
    return [
      applyDiagnostic("apply.copy-server-differs", "error", {
        fact: "major",
        target: target.server.major,
        copy: old.params!.version!,
        ...madeBy(o.temporary),
      }),
    ]
  return copyDifferences(
    plan,
    target,
    await readCopyFacts(tx, plan),
    o.temporary
  )
}

/** Поради про команди на копії не мають сенсу, коли її робила платформа. */
const madeBy = (temporary: boolean): DiagnosticParams =>
  temporary ? { made: "temporary" } : {}

const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`

const PROVIDERS: Readonly<Record<string, string>> = {
  c: "libc",
  i: "icu",
  b: "builtin",
}

/** Факти, які база дістає лише при створенні; решта — факти сервера. */
const DATABASE_FACTS: ReadonlySet<keyof ServerFacts> = new Set([
  "encoding",
  "collate",
  "ctype",
  "localeProvider",
  "locale",
])

/**
 * Усі властивості бази цілі для `CREATE DATABASE`. Неназвану взяла б база
 * `template0` того сервера, а вона в нього своя.
 */
const databaseOptions = (s: ServerFacts): string =>
  [
    `ENCODING ${literal(s.encoding)}`,
    `LC_COLLATE ${literal(s.collate)}`,
    `LC_CTYPE ${literal(s.ctype)}`,
    `LOCALE_PROVIDER ${PROVIDERS[s.localeProvider] ?? s.localeProvider}`,
    ...(s.locale === null
      ? []
      : [
          `${s.localeProvider === "i" ? "ICU_LOCALE" : "BUILTIN_LOCALE"} ${literal(s.locale)}`,
        ]),
  ].join(" ")

const roleAttributes = (r: NonNullable<CopyFacts["planRole"]>): string =>
  `${r.superuser ? "" : "NO"}SUPERUSER ${r.bypassrls ? "" : "NO"}BYPASSRLS`

type CopyExtension = CopyFacts["extensions"][number]

/**
 * Команди, що роблять розширення копії таким, як на цілі; `null` — сервер копії
 * такої версії не має.
 */
function extensionFix(
  target: CopyExtension,
  copy: CopyExtension
): string | null {
  const name = quoteIdent(target.name)
  const schema = quoteIdent(target.schema)
  const moves = target.schema !== copy.schema
  const create =
    // Схему `pg_catalog` Postgres не створює навіть з IF NOT EXISTS
    moves && target.schema !== "pg_catalog"
      ? [`CREATE SCHEMA IF NOT EXISTS ${schema};`]
      : []
  const current = target.version === copy.version
  if (
    (current || copy.updates.includes(target.version)) &&
    (!moves || copy.relocatable)
  )
    return [
      ...create,
      ...(current
        ? []
        : [`ALTER EXTENSION ${name} UPDATE TO ${literal(target.version)};`]),
      ...(moves ? [`ALTER EXTENSION ${name} SET SCHEMA ${schema};`] : []),
    ].join(" ")
  return copy.offered.includes(target.version)
    ? [
        ...create,
        `DROP EXTENSION ${name};`,
        `CREATE EXTENSION ${name} SCHEMA ${schema} VERSION ${literal(target.version)};`,
      ].join(" ")
    : null
}

/** Скільки замків уміщає таблиця замків сервера. */
const slots = (l: LockLimits): number =>
  l.max_connections + l.max_prepared_transactions

/** Every difference between a copy and the target of the plan; pure. */
export function copyDifferences(
  plan: Pick<CopyPlan, "role" | "plpgsqlCheck">,
  target: CopyFacts,
  copy: CopyFacts,
  temporary: boolean
): EngineDiagnostic[] {
  const found: EngineDiagnostic[] = []
  const differs = (code: RuleCode, params: DiagnosticParams) =>
    found.push(
      applyDiagnostic(code, "error", { ...params, ...madeBy(temporary) })
    )

  const facts = differingServerFacts(target.server, copy.server)
  const ofDatabase = facts.filter((f) => DATABASE_FACTS.has(f))
  // Версію дає колація, тож судити її можна лише в базі з тією самою
  const ofServer = facts.filter(
    (f) =>
      !DATABASE_FACTS.has(f) &&
      (f !== "collationVersion" || ofDatabase.length === 0)
  )
  for (const fact of ofServer)
    differs("apply.copy-server-differs", {
      fact,
      target: target.server[fact] ?? "none",
      copy: copy.server[fact] ?? "none",
    })
  if (ofDatabase.length > 0)
    differs("apply.copy-database-differs", {
      facts: ofDatabase.join(", "),
      target: ofDatabase.map((f) => target.server[f] ?? "none").join(", "),
      copy: ofDatabase.map((f) => copy.server[f] ?? "none").join(", "),
      options: databaseOptions(target.server),
      ...(facts.includes("collationVersion") &&
      target.server.collationVersion !== null
        ? { collationVersion: target.server.collationVersion }
        : {}),
    })

  const installed = new Map(copy.extensions.map((e) => [e.name, e]))
  for (const extension of target.extensions) {
    const { name, version, schema } = extension
    const own = installed.get(name)
    const params = { extension: name, version, schema }
    if (own === undefined) differs("apply.copy-extension-missing", params)
    else if (own.version !== version || own.schema !== schema) {
      const commands = extensionFix(extension, own)
      differs("apply.copy-extension-differs", {
        ...params,
        copyVersion: own.version,
        copySchema: own.schema,
        ...(commands === null ? {} : { commands }),
      })
    }
  }
  // Ціль бере його тимчасово, тож серед її розширень його немає
  if (
    plan.plpgsqlCheck === "transient" &&
    !installed.has(PLPGSQL_CHECK) &&
    !copy.checkOffered
  )
    differs("apply.extension-unavailable", { extension: PLPGSQL_CHECK })

  // За схемою цілі, а не копії: без розширення право там теж потрібне
  for (const schema of new Set(target.extensions.map((e) => e.schema)))
    if (
      target.usableSchemas.includes(schema) &&
      !copy.usableSchemas.includes(schema)
    )
      differs("apply.copy-schema-usage", { schema, role: plan.role })

  if (copy.role !== plan.role)
    differs("apply.copy-role", { plan: plan.role, current: copy.role })
  const was = target.planRole
  const now = copy.planRole
  // Суперкористувачеві обхід RLS нічого не додає
  if (
    was !== null &&
    now !== null &&
    (was.superuser !== now.superuser ||
      (!was.superuser && was.bypassrls !== now.bypassrls))
  )
    differs("apply.copy-role-attributes", {
      role: plan.role,
      target: roleAttributes(was),
      copy: roleAttributes(now),
    })
  if (ledgerDiffers(plan, target.ledgerHead, copy))
    differs("apply.copy-stale", { part: "ledger" })

  const sections = sectionsOf(target.fingerprint, copy.fingerprint, false)
  const owners = sectionsOf(
    target.fingerprint,
    copy.fingerprint,
    true
  ).includes("owner")
  // ACL пишеться відносно власника, тож сам він різниться через власників
  if (owners && sections.length > 0 && sections.every((s) => s === "acl"))
    differs("apply.copy-owners", { role: plan.role })
  else if (sections.length > 0)
    differs("apply.copy-stale", {
      part: "catalog",
      sections: sections.join(", "),
    })

  const needed =
    target.lockLimits.max_locks_per_transaction * slots(target.lockLimits)
  const has = copy.lockLimits.max_locks_per_transaction * slots(copy.lockLimits)
  if (has < needed)
    differs("apply.copy-lock-limits", {
      target: needed,
      copy: has,
      value: Math.ceil(needed / slots(copy.lockLimits)),
    })
  return found
}
