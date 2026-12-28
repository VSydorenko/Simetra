// Єдиний засів стенда «користувачі, ролі, рядки» для `pnpm demo` і фікстури
// e2e. Права призначаються лише командами: адміністратор — діє
// `firstGlobalAssignment` інструмента `rights-maintenance` (режим
// обслуговування бази), решта — `create` над `GlobalRoleAssignments` від
// рантайму адміністратора. Жодного SQL призначень ролей у `scripts/`.
// `ClientOwner` — роль `everyUser`: призначень не має, діє на кожного.
import { randomUUID } from "node:crypto"
import type pg from "pg"
import type { SessionClaims } from "simetra/model"
import type { CommandRuntime } from "simetra/server"
import config from "../../template/simetra.config.ts"
import { createDevUser } from "../../template/scripts/dev-user.mjs"
import { seed } from "../../template/scripts/seed.mjs"
import {
  TEMPLATE,
  insertOwnClients,
  simetraOf,
  withClient,
  type AppDsns,
} from "./app-database.mts"

/**
 * Версія складу засіву: входить у мітку готовності бази demo, тож зміна складу
 * (користувачі, ролі, рядки) перестворює стару базу. Піднімається разом зі
 * зміною `DEMO_USERS` чи цього модуля.
 */
export const SEED_VERSION = "5"

/**
 * Рядки користувача: спільні `Country`, `Client`, `Contract`, `Product` і ціни засіву
 * чи власні `Client`.
 */
export type SeedRows =
  | { kind: "shared"; count: number }
  | { kind: "own"; count: number; prefix: string; description: string }

export interface SeedUser {
  email: string
  name: string
  /** Глобальні ролі понад `everyUser`: призначає `create` від адміністратора. */
  roles: readonly string[]
  rows?: SeedRows
}

export interface SeedAdmin {
  email: string
  name: string
  /** Роль, що дає `firstGlobalAssignment`. */
  role: string
}

export interface SeedSpec {
  admin: SeedAdmin
  users: readonly SeedUser[]
}

export interface SeededUser {
  id: string
  email: string
  password: string
}

/** Що засів робить із базою: усе, чого торкається, — через ці порти. */
export interface SeedPorts {
  createUser(user: { email: string; name: string }): Promise<SeededUser>
  firstGlobalAssignment(user: string, role: string): Promise<void>
  grantRole(admin: string, user: string, role: string): Promise<void>
  sharedRows(owner: string, count: number): Promise<void>
  ownRows(
    owner: string,
    rows: { count: number; prefix: string; description: string }
  ): Promise<void>
}

export interface SeedResult {
  admin: SeededUser
  /** За email із опису складу. */
  users: Map<string, SeededUser>
}

/**
 * Порядок: користувачі → перше призначення адміністратора → призначення
 * ролей від його рантайму → рядки. Не ідемпотентний: `firstGlobalAssignment`
 * відмовляє, коли глобальне призначення вже є, тож лише на порожню базу.
 */
export async function seedStand(
  ports: SeedPorts,
  spec: SeedSpec
): Promise<SeedResult> {
  const admin = await ports.createUser(spec.admin)
  const users = new Map<string, SeededUser>()
  for (const user of spec.users)
    users.set(user.email, await ports.createUser(user))
  await ports.firstGlobalAssignment(admin.id, spec.admin.role)
  for (const user of spec.users)
    for (const role of user.roles)
      await ports.grantRole(admin.id, users.get(user.email)!.id, role)
  for (const user of spec.users) {
    const owner = users.get(user.email)!.id
    if (user.rows?.kind === "shared")
      await ports.sharedRows(owner, user.rows.count)
    else if (user.rows?.kind === "own") await ports.ownRows(owner, user.rows)
  }
  return { admin, users }
}

const ASSIGNMENTS = { kind: "Catalog", name: "GlobalRoleAssignments" } as const
const claimsOf = (id: string): SessionClaims => ({
  sub: id,
  is_anonymous: false,
})

function roleId(runtime: CommandRuntime, role: string): string {
  const found = (runtime.catalog.roles ?? []).find((r) => r.name === role)
  if (found === undefined) throw new Error(`the catalog has no role "${role}"`)
  return found.id
}

/** `create` призначення глобальної ролі від рантайму адміністратора. */
export async function grantRole(
  runtime: CommandRuntime,
  admin: string,
  user: string,
  role: string
): Promise<void> {
  await runtime.run(claimsOf(admin), {
    action: "create",
    object: ASSIGNMENTS,
    // Довідник призначень не має `operations.create.root`: ключ задає викликач.
    // `description` не потрібен — колонка має типове `''`
    id: randomUUID(),
    values: { subject: user, archetype: roleId(runtime, role) },
  })
}

/**
 * `delete` призначення «користувач — роль» з `expectedVersion`, прочитаною
 * тим самим рантаймом. Призначень мало, тож читання без фільтра з `limit`.
 */
export async function revokeRole(
  runtime: CommandRuntime,
  admin: string,
  user: string,
  role: string
): Promise<void> {
  const claims = claimsOf(admin)
  const archetype = roleId(runtime, role)
  const { rows } = await runtime.read(claims, {
    object: ASSIGNMENTS,
    limit: 200,
  })
  const row = rows.find(
    (r) =>
      String(r.subject).toLowerCase() === user.toLowerCase() &&
      String(r.archetype).toLowerCase() === archetype
  )
  if (row === undefined)
    throw new Error(`user ${user} has no assignment of the role "${role}"`)
  await runtime.run(claims, {
    action: "delete",
    object: ASSIGNMENTS,
    id: String(row.ref),
    expectedVersion: Number(row.version),
  })
}

/**
 * Справжні порти над базою застосунку. `runtime` — рантайм ролі рантайму
 * (пул закриває викликач); користувачів створює `createDevUser`, ідентифікатор
 * читає суперкористувач. `root` — застосунок, чиї метадані застосовано до
 * бази: типово сам шаблон.
 */
export function databasePorts(o: {
  dsns: AppDsns
  origin: string
  secret: string
  runtime: CommandRuntime
  root?: string
}): SeedPorts {
  const { dsns } = o
  const ownerUrl = dsns.SIMETRA_OWNER_DATABASE_URL
  return {
    async createUser({ email, name }) {
      const created = await createDevUser({
        dsn: dsns.SIMETRA_AUTH_DATABASE_URL,
        email,
        name,
        origin: o.origin,
        secret: o.secret,
      })
      const id = await withClient(
        dsns.SIMETRA_SUPERUSER_DATABASE_URL,
        async (client: pg.Client) =>
          (
            await client.query<{ id: string }>(
              'SELECT id FROM better_auth."user" WHERE email = $1',
              [email]
            )
          ).rows[0]!.id.toLowerCase()
      )
      return { id, email, password: created.password }
    },
    async firstGlobalAssignment(user, role) {
      const runSimetra = await simetraOf(o.root ?? TEMPLATE)
      await runSimetra(
        [
          "rights-maintenance",
          JSON.stringify({ action: "firstGlobalAssignment", user, role }),
          config.metadataDir,
          "--yes",
        ],
        ownerUrl
      )
    },
    grantRole: (admin, user, role) => grantRole(o.runtime, admin, user, role),
    sharedRows: (owner, count) =>
      withClient(ownerUrl, (client) =>
        seed(client, { count, owner, root: o.root })
      ),
    ownRows: (owner, rows) => insertOwnClients(ownerUrl, { owner, ...rows }),
  }
}
