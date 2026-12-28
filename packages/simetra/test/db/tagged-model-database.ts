import pg from "pg"
import {
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_OWNER_ROLES,
  quoteIdent,
} from "simetra/model"
import { identityGrantSql } from "../../src/schema/apply/postgres-cluster"
import { authLoginRole } from "./auth"
import { migrateBetterAuth } from "./better-auth"
import {
  superuserClient,
  testDatabaseName,
  testDatabaseUrl,
  testSuperuserUrl,
  withSessionOptions,
} from "./connection"
import { dropTestDatabase } from "./drop-database"

/**
 * Run-tagged database of the postgres profile for a scenario of two sessions:
 * the model there is committed, which the shared test database must not get.
 * Owned by the profile owner, with the Better Auth identity schema the way
 * the stack `roles` grants it; the superuser only creates, prepares and drops
 * it.
 */
export function taggedModelDatabase(label: string) {
  const database = testDatabaseName(label)
  let created = false
  /** Test address (superuser with the owner role) to the tagged database. */
  const ownerUrl = () => {
    const url = new URL(testDatabaseUrl())
    url.pathname = `/${database}`
    return url.toString()
  }
  return {
    database,
    async connect(): Promise<pg.Client> {
      const client = new pg.Client({ connectionString: ownerUrl() })
      await client.connect()
      return client
    },
    /** For code that opens its own connections; the caller ends the pool. */
    pool: () => new pg.Pool({ connectionString: ownerUrl() }),
    async create(): Promise<void> {
      const owner = PROVIDER_OWNER_ROLES
      const identity = PROVIDER_IDENTITY_SOURCES.table
      const auth = authLoginRole()
      const admin = await superuserClient()
      try {
        await admin.query(
          `CREATE DATABASE ${quoteIdent(database)} OWNER ${quoteIdent(owner)}`
        )
        created = true
      } finally {
        await admin.end()
      }
      const inDatabase = await superuserClient(database)
      try {
        await inDatabase.query(
          `CREATE SCHEMA ${quoteIdent(identity.schema)} AUTHORIZATION ${quoteIdent(auth)}`
        )
        const url = new URL(testSuperuserUrl())
        url.pathname = `/${database}`
        await migrateBetterAuth(
          withSessionOptions(url.toString(), `-c role=${auth}`)
        )
        const grants = identityGrantSql(owner, identity)
        await inDatabase.query(grants.usage)
        await inDatabase.query(grants.table)
      } finally {
        await inDatabase.end()
      }
    },
    async drop(): Promise<void> {
      if (!created) return
      const admin = await superuserClient()
      try {
        await dropTestDatabase(admin, database)
      } finally {
        await admin.end()
      }
    },
  }
}
