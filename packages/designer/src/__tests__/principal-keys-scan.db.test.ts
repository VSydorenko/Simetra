import { createHash, randomUUID } from "node:crypto"
import { inspect } from "node:util"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  CommandFailure,
  SIGNAL_OUTBOX,
  type MetadataRef,
  type Operation,
  type SessionClaims,
} from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import {
  PROJECT_FILE,
  leaksSecret,
  policyDomain,
  profileLayer,
  tenantSelfService,
  type InvitationSecret,
} from "../../../simetra/test/support"
import { asSuperuser, sessionOf } from "./support/db"
import {
  createOrganization,
  heldLogin,
  heldTarget,
  objectOf,
  runtime,
  user,
  type Env,
} from "./tenant-creation.support"

/**
 * Ключ принципала лежить лише в результаті (спека ключів §5.3).
 * Після кожного кроку життя ключа — видача, вхід, сесія, самовидача,
 * відмови й відкликання — текст кожного рядка кожної таблиці бази (outbox
 * сигналів теж) не несе ні ключа входу, ні постійного ключа в жодному
 * кодуванні; журнал рантайму й відмови — теж. Хеш ключа лежить законно лише
 * в `simetra.principal_keys`: у кожній іншій таблиці скан шукає і його
 * (хеш не потрапляє ні в сигнал, ні в журнал прав), а в `principal_keys`
 * бачить — контроль, що скан читає й колонки `bytea`. DB, бо ключ генерує
 * T3, а лягти він чи його хеш могли б у будь-яку таблицю, яку пишуть
 * Postgres-функції й тригери; порт-фейк цього не доводить.
 */

const MEMBER: MetadataRef = { kind: "Catalog", name: "OrgMember" }
const USERS: MetadataRef = { kind: "Catalog", name: "Users" }
const PRINCIPALS = { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 }

const target = heldTarget(
  () =>
    policyDomain(tenantSelfService(), profileLayer(), {
      [PROJECT_FILE]: { principals: PRINCIPALS },
      "catalogs/Organization/Organization.meta.json": {
        numbering: { autonumber: false },
      },
    }),
  async () => ({})
)
let url = ""
const login = heldLogin(() => url, "principal_keys_scan")
let env: Env
let scanner: pg.Client

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  scanner = new pg.Client({ connectionString: asSuperuser(url) })
  await scanner.connect()
}, 180_000)
afterAll(async () => {
  try {
    await scanner?.end()
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

/** Ключ у формі пошуку `leaksSecret`: байти після `smk_`, текст і хеш. */
const secretOf = (key: string): InvitationSecret => ({
  bytes: Buffer.from(key.slice("smk_".length), "base64url"),
  text: key,
  hash: createHash("sha256").update(key).digest(),
})

/**
 * Кодування ключа, у яких його шукає скан бази: текст, текст як `bytea`
 * (hex UTF-8) і 32 байти після префікса в hex, base64 і base64url. Хешу
 * тут немає: його скан шукає окремо, поза `simetra.principal_keys`.
 */
const keyForms = (key: string): string[] => {
  const bytes = Buffer.from(key.slice("smk_".length), "base64url")
  return [
    key,
    Buffer.from(key).toString("hex"),
    ...(["hex", "base64", "base64url"] as const).map((e) => bytes.toString(e)),
  ]
}

/** Текст рядків кожної таблиці бази цілі (поза каталогами Postgres). */
async function databaseText(): Promise<Map<string, string>> {
  const { rows: tables } = await scanner.query<{ name: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name
       FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\\_toast%'
        AND n.nspname NOT LIKE 'pg\\_temp%'
      ORDER BY 1`
  )
  expect(tables.map((t) => t.name)).toEqual(
    expect.arrayContaining([PRINCIPAL_KEYS, OUTBOX])
  )
  const parts = new Map<string, string>()
  for (const { name } of tables) {
    const { rows } = await scanner.query<{ t: string | null }>(
      `SELECT string_agg(r::text, E'\\n') AS t FROM ${name} r`
    )
    parts.set(name, rows[0]?.t ?? "")
  }
  return parts
}

const OUTBOX = `${SIGNAL_OUTBOX.schema}.${SIGNAL_OUTBOX.name}`
const PRINCIPAL_KEYS = "simetra.principal_keys"

/** Hex `sha256` ключа — форма, у якій `bytea` хешу дає текст рядка. */
const hashHex = (key: string) => createHash("sha256").update(key).digest("hex")

const keys: string[] = []
const exposed: unknown[] = []

/**
 * Скан після кроку: жодного ключа в базі й жодного хешу ключа поза
 * `simetra.principal_keys`; хеш останнього ключа в ній — є.
 */
async function expectNoKeyInDatabase(step: string): Promise<void> {
  const tables = await databaseText()
  const outside = [...tables]
    .filter(([name]) => name !== PRINCIPAL_KEYS)
    .map(([name, rows]) => `${name}: ${rows}`)
    .join("\n")
  // Outbox сигналів скан читає з даними: пакет реєстрації пише сигнали
  // учасника, тож порожня таблиця означала б, що скан її не бачить.
  expect(tables.get(OUTBOX), `${step}: the signal outbox holds rows`).not.toBe(
    ""
  )
  // Мітка кроку — у тексті очікування: червоний прогін не друкує ключа.
  const found = keys.flatMap((key, i) => [
    ...(keyForms(key).some((form) =>
      [...tables.values()].some((rows) => rows.includes(form))
    )
      ? [`key#${i}`]
      : []),
    ...(outside.includes(hashHex(key)) ? [`hash#${i}`] : []),
  ])
  expect({ step, found }).toEqual({ step, found: [] })
  expect(
    tables.get(PRINCIPAL_KEYS)!.includes(hashHex(keys.at(-1)!)),
    `${step}: the scan reads the hash column of ${PRINCIPAL_KEYS}`
  ).toBe(true)
}

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (error) {
    exposed.push(error)
    if (error instanceof CommandFailure) return error.error.code
    throw error
  }
  throw new Error("expected a CommandFailure")
}

const issue = (principal: string): Operation => ({
  action: "issuePrincipalKey",
  object: USERS,
  id: principal,
})

describe("principal keys leave no trace outside the result", () => {
  it("scans every table, the log and the refusals after every step of a key's life", async () => {
    const commands: CommandRuntime = await runtime(
      env,
      fromPgPool(env.direct),
      {
        diagnostics: (records) => {
          exposed.push(...records)
        },
      }
    )
    const founder = await user(env)
    const organization = objectOf(env, {
      kind: "Catalog",
      name: "Organization",
    })
    const created = await commands.run(sessionOf(founder), createOrganization())
    const org = created.operations[0]!.row![organization.keyName] as string
    const member = randomUUID()
    const principal = randomUUID()
    const registered = await commands.run(sessionOf(founder), [
      {
        action: "create",
        object: MEMBER,
        id: member,
        values: { description: "Member", org },
      },
      {
        action: "provisionPrincipal",
        object: MEMBER,
        id: member,
        user: principal,
        kind: "machine",
        description: "Robot",
      },
      issue(principal),
    ])
    const entry = (registered.operations[2]!.row as { key: string }).key
    keys.push(entry)
    exposed.push(registered.changes)
    await expectNoKeyInDatabase("issue")

    const enrolled = await commands.principalEnroll(entry)
    keys.push(enrolled.key)
    await expectNoKeyInDatabase("enroll")

    const claims: SessionClaims = await commands.principalSession(enrolled.key)
    await expectNoKeyInDatabase("session")

    const second = await commands.run(claims, issue(principal))
    const own = second.operations[0]!.row as { keyId: string; key: string }
    keys.push(own.key)
    exposed.push(second.changes)
    await expectNoKeyInDatabase("self-issue")

    // Відмови з ключем у вході: спожитий ключ входу й постійний ключ замість
    // ключа входу.
    expect(await refusal(commands.principalEnroll(entry))).toBe(
      "principal.invalid-key"
    )
    expect(await refusal(commands.principalEnroll(own.key))).toBe(
      "principal.invalid-key"
    )
    await expectNoKeyInDatabase("refusals")

    await commands.run(claims, {
      action: "revokePrincipalKey",
      object: USERS,
      id: principal,
      key: own.keyId,
    })
    await commands.run(sessionOf(founder), {
      action: "revokePrincipalKey",
      object: USERS,
      id: principal,
    })
    expect(await refusal(commands.principalSession(enrolled.key))).toBe(
      "principal.invalid-key"
    )
    await expectNoKeyInDatabase("revoke")

    expect(exposed.length).toBeGreaterThan(0)
    expect(
      leaksSecret(inspect(exposed, { depth: 10 }), keys.map(secretOf))
    ).toBe(false)
  }, 180_000)
})
