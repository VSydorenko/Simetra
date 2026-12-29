import { randomUUID } from "node:crypto"
import pg from "pg"
import { expect } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  type MetadataRef,
  type Operation,
  type RuntimeCatalog,
} from "simetra/model"
import {
  createCommandRuntime,
  fromPgPool,
  type CommandDatabase,
  type CommandRuntime,
  type CommandRuntimeOptions,
} from "simetra/server"
import {
  MARK_KEEPER_ROLE_ID,
  MARK_OWN_DEALS_ROLE_ID,
  markPropagationLayer,
  markRuntimeLayer,
  policyDomain,
  profileLayer,
  type Layer,
} from "../../../simetra/test/support"
import { REQUEST_ROLE } from "./command-runtime.support"
import {
  endPool,
  committed,
  heldResource,
  seedMarker,
  seedMember,
  seedRuntimeActor,
  withModelTarget,
  withRuntimeLogin,
  type RuntimeActor,
  type SeededMember,
} from "./support/db"

/** Спільна база тестів поширення позначки, що йдуть через `run`. */

export const PARTY: MetadataRef = { kind: "Catalog", name: "Party" }
export const DEAL: MetadataRef = { kind: "Catalog", name: "Deal" }
export const LINE: MetadataRef = { kind: "Catalog", name: "Line" }
export const NOTE: MetadataRef = { kind: "Catalog", name: "Note" }
export const ASSIGNMENTS: MetadataRef = {
  kind: "Catalog",
  name: "OrgRoleAssignments",
}
export interface MarkEnv {
  url: string
  login: string
  catalog: RuntimeCatalog
  owner: pg.Client
  /** Має всі права над рядками своєї організації. */
  all: RuntimeActor
  /** Те саме, крім чужих угод: на них прав немає. */
  own: SeededMember
}

export const heldMarkEnv = (...layers: Layer[]) =>
  heldResource<MarkEnv>(async (use) => {
    const { model, diagnostics } = await compile(
      policyDomain(
        markPropagationLayer(),
        markRuntimeLayer(),
        ...layers,
        profileLayer()
      )
    )
    expect(diagnostics).toEqual([])
    const runtimeCatalog = buildRuntimeCatalog(model!)
    await withModelTarget(model!, async (url) => {
      const owner = new pg.Client({ connectionString: url })
      await owner.connect()
      try {
        await seedMarker(owner, runtimeCatalog)
        const all = await seedRuntimeActor(owner, [MARK_KEEPER_ROLE_ID])
        const own = await seedMember(owner, [all.org], [MARK_OWN_DEALS_ROLE_ID])
        await withRuntimeLogin(
          url,
          [PLATFORM_ROLES.command, REQUEST_ROLE],
          (login) =>
            use({ url, login, catalog: runtimeCatalog, owner, all, own })
        )
      } finally {
        await owner.end()
      }
    })
  })

/**
 * Рантайм над власним пулом входу; `name` — `application_name` сесій, за ним
 * спостерігач замків знаходить команду.
 */
export async function withRuntime<T>(
  env: Pick<MarkEnv, "login" | "catalog">,
  fn: (runtime: CommandRuntime) => Promise<T>,
  options: Partial<Omit<CommandRuntimeOptions, "database" | "catalog">> & {
    name?: string
    wrap?: (database: CommandDatabase) => CommandDatabase
  } = {}
): Promise<T> {
  const { name, wrap, ...rest } = options
  const pool = new pg.Pool({
    connectionString: env.login,
    ...(name === undefined ? {} : { application_name: name }),
  })
  try {
    const port = fromPgPool(pool)
    return await fn(
      await createCommandRuntime({
        database: wrap?.(port) ?? port,
        catalog: env.catalog,
        ...rest,
      })
    )
  } finally {
    await endPool(pool)
  }
}

type Table = "party" | "vendor" | "deal" | "aline"
/** Рядок дерева: ключ кейсу, таблиця й колонки; `$K` — id рядка `K`. */
export type Planted = [key: string, table: Table, values?: object]

export interface StoredRow {
  mark: boolean
  version: number
  description: string
}

/** Дерево рядків організації `all`: кожен кейс садить своє. */
export async function plant(
  env: MarkEnv,
  rows: readonly Planted[],
  ids: Record<string, string> = {}
) {
  const id = (key: string) => {
    const found = ids[key]
    if (found === undefined) throw new Error(`unknown row ${key}`)
    return found
  }
  await committed(env.owner, async () => {
    for (const [key, table, values = {}] of rows) {
      ids[key] ??= randomUUID()
      const row = Object.entries({
        id: ids[key],
        org_id: env.all.org,
        // Рядки `Party` у деревах — групи: лише група буває батьком
        ...(table === "party" ? { is_folder: true } : {}),
        ...values,
      }).map(([column, value]): [string, unknown] => [
        column,
        typeof value === "string" && value.startsWith("$")
          ? id(value.slice(1))
          : value,
      ])
      await env.owner.query(
        `INSERT INTO public.${table} (${row.map(([c]) => c).join(", ")}) VALUES (${row.map((_, i) => `$${i + 1}`).join(", ")})`,
        row.map(([, value]) => value)
      )
    }
  })
  /** Стан рядків у базі повз рантайм; видалений рядок у ньому відсутній. */
  const stored = async (): Promise<Record<string, StoredRow>> => {
    const state: Record<string, StoredRow> = {}
    for (const [key, table] of rows) {
      const { rows: found } = await env.owner.query<StoredRow>(
        `SELECT deletion_mark AS mark, version::int AS version, description FROM public.${table} WHERE id = $1`,
        [id(key)]
      )
      if (found[0] !== undefined) state[key] = found[0]
    }
    return state
  }
  /** Ключі рядків, чия позначка стоїть. */
  const marked = async () =>
    Object.entries(await stored())
      .filter(([, row]) => row.mark)
      .map(([key]) => key)
      .sort()
  const names = new Map(Object.entries(ids).map(([key, value]) => [value, key]))
  /** Ключ кейсу за id рядка: так порядок фаз читається. */
  const keyOf = (value: string) => names.get(value) ?? value
  return { id, stored, marked, keyOf }
}

export const markOp = (
  object: MetadataRef,
  id: string,
  expectedVersion: number,
  mark = true
) =>
  ({
    action: "markDeletion",
    object,
    id,
    expectedVersion,
    mark,
  }) satisfies Operation
