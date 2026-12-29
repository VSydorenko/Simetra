import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { MetadataRef, ObjectModule, Operation } from "simetra/model"
import type { CommandRuntime } from "simetra/server"
import { refusal } from "./command-runtime.support"
import {
  PARTS,
  SHELF,
  WARE,
  heldFolderEnv,
  type FolderEnv,
} from "./folders-runtime.support"
import { withRuntime } from "./mark-propagation.support"
import { committed, query, sessionOf } from "./support/db"

/**
 * Правила групи довідника через справжній рантайм і прямим SQL: їх тримають
 * `CHECK`, тригери, гранти й RLS, а шлях відмови дають `TABLE` і `COLUMN`
 * справжньої помилки — порт-фейк цього не доводить.
 */

const target = heldFolderEnv()
let env: FolderEnv
beforeAll(async () => {
  env = await target.open()
}, 180_000)
afterAll(() => target.close(), 60_000)

const all = () => sessionOf(env.all.user)

const create = (
  values: Record<string, unknown>,
  o: { object?: MetadataRef; id?: string; parts?: object[] } = {}
) =>
  ({
    action: "create",
    object: o.object ?? WARE,
    id: o.id ?? randomUUID(),
    values: { description: "Ware", org: env.all.org, ...values },
    ...(o.parts === undefined
      ? {}
      : { tabularSections: { [PARTS]: o.parts as never } }),
  }) satisfies Operation

/** Зміна за версією рядка в базі. */
async function update(
  id: string,
  values: Record<string, unknown>,
  o: { object?: MetadataRef; parts?: object[] } = {}
) {
  const object = o.object ?? WARE
  const { rows } = await env.owner.query<{ version: number }>(
    `SELECT version::int AS version FROM public.${object.name.toLowerCase()} WHERE id = $1`,
    [id]
  )
  return {
    action: "update",
    object,
    id,
    expectedVersion: rows[0]!.version,
    values,
    ...(o.parts === undefined
      ? {}
      : { tabularSections: { [PARTS]: o.parts as never } }),
  } satisfies Operation
}

const part = () => ({ ref: randomUUID(), qty: 1 })

const stored = async (id: string) =>
  (
    await env.owner.query(
      `SELECT is_folder, parent_id, sku, rate, qty, region_id,
         (SELECT count(*)::int FROM public.ware_parts p WHERE p.parent_id = w.id) AS parts
       FROM public.ware w WHERE id = $1`,
      [id]
    )
  ).rows[0] as Record<string, unknown> | undefined

/** Рядок прямим SQL власника: значень за правилами команд не дає. */
async function seed(
  table: "ware" | "shelf",
  row: { folder?: boolean; parent?: string } = {}
): Promise<string> {
  const id = randomUUID()
  const own =
    table === "shelf"
      ? ["", ""]
      : row.folder === true
        ? [", rate, qty", ", NULL, NULL"]
        : [", sku", ", 's'"]
  await env.owner.query(
    `INSERT INTO public.${table} (id, org_id, is_folder, parent_id${own[0]}) VALUES ($1, $2, $3, $4${own[1]})`,
    [id, env.all.org, row.folder === true, row.parent ?? null]
  )
  return id
}

const run = <T>(
  fn: (runtime: CommandRuntime) => Promise<T>,
  objectModules?: Record<string, ObjectModule<object>>
) =>
  withRuntime(
    env,
    fn,
    objectModules === undefined ? {} : { objectModules, name: "folders" }
  )

const refused = (reason: string, path: string, object: MetadataRef = WARE) => ({
  code: "command.invalid",
  reason,
  path,
  pathKind: "attribute",
  object,
  fate: "not_applied",
})
const empty = (path: string) => ({
  code: "command.constraint",
  kind: "notNull",
  attributes: [path],
  path,
  pathKind: "attribute",
  object: WARE,
  fate: "not_applied",
})

describe("the own attributes of a folder", () => {
  it("a folder is created without the required attribute and without defaults, an item with them", async () => {
    const [folder, item] = [randomUUID(), randomUUID()]
    await run(async (runtime) => {
      await runtime.run(all(), create({ isFolder: true }, { id: folder }))
      await runtime.run(all(), create({ sku: "a" }, { id: item, parts: [] }))
    })
    expect(await stored(folder)).toMatchObject({
      is_folder: true,
      sku: null,
      rate: null,
      qty: null,
    })
    expect(await stored(item)).toMatchObject({ sku: "a", rate: 5, qty: 1 })
  })

  it("beforeWrite sees a folder without the defaults of an item", async () => {
    const seen: Record<string, unknown>[] = []
    const looks: ObjectModule<object> = {
      beforeWrite({ draft, candidate }) {
        seen.push(candidate.values as Record<string, unknown>)
        return draft
      },
    }
    await run(
      async (runtime) => {
        await runtime.run(all(), create({ isFolder: true }))
        await runtime.run(all(), create({ sku: "a" }, { parts: [] }))
      },
      { "Catalog.Ware": looks }
    )
    const [folder, item] = seen
    expect(folder).toMatchObject({ isFolder: true })
    for (const name of ["rate", "qty"]) expect(folder).not.toHaveProperty(name)
    expect(item).toMatchObject({ rate: 5, qty: 1 })
  })

  it("an explicit value is refused by its attribute in create and in update, null is not", async () => {
    const folder = await seed("ware", { folder: true })
    await run(async (runtime) => {
      for (const [name, value] of [
        ["sku", "a"],
        ["rate", 5],
        ["qty", 1],
        ["region", env.region],
      ] as const) {
        const at = refused("folder.attribute", name)
        expect(
          await refusal(
            runtime.run(all(), create({ isFolder: true, [name]: value }))
          )
        ).toEqual(at)
        expect(
          await refusal(
            runtime.run(all(), await update(folder, { [name]: value }))
          )
        ).toEqual(at)
      }
      await runtime.run(all(), create({ isFolder: true, sku: null }))
      await runtime.run(
        all(),
        await update(folder, { qty: null, description: "g" })
      )
    })
    expect(await stored(folder)).toMatchObject({ sku: null, qty: null })
  })

  it("a value of the object module is refused too, a value of an SQL handler is caught by the CHECK", async () => {
    const fills: ObjectModule<object> = {
      beforeWrite: ({ draft }) => ({
        ...draft,
        values: { ...draft.values, qty: 3 },
      }),
    }
    await run(
      async (runtime) => {
        expect(
          await refusal(runtime.run(all(), create({ isFolder: true })))
        ).toEqual(refused("folder.attribute", "qty"))
      },
      { "Catalog.Ware": fills }
    )
    await run(async (runtime) => {
      expect(
        await refusal(
          runtime.run(all(), create({ isFolder: true, description: "h:qty" }))
        )
      ).toEqual({
        code: "command.constraint",
        kind: "check",
        attributes: ["qty"],
        object: WARE,
        fate: "not_applied",
      })
    })
  })

  it("an item without a required attribute is refused by it, unless a handler fills it", async () => {
    const item = await seed("ware")
    await run(async (runtime) => {
      expect(await refusal(runtime.run(all(), create({})))).toEqual(
        empty("sku")
      )
      expect(
        await refusal(runtime.run(all(), create({ sku: "a", rate: null })))
      ).toEqual(empty("rate"))
      expect(
        await refusal(runtime.run(all(), await update(item, { sku: null })))
      ).toEqual(empty("sku"))
      // Рядок з пробілів — порушення умови, а не порожнє поле, як і без груп
      expect(
        await refusal(runtime.run(all(), await update(item, { sku: "  " })))
      ).toMatchObject({ code: "command.constraint", kind: "check" })
      const id = randomUUID()
      await runtime.run(all(), create({ description: "h:sku" }, { id }))
      expect(await stored(id)).toMatchObject({ sku: "handler" })
    })
  })
})

describe("the folder flag", () => {
  it("never changes: a command, an SQL handler and plain SQL are refused", async () => {
    const folder = await seed("shelf", { folder: true })
    const item = await seed("shelf")
    await run(async (runtime) => {
      expect(
        await refusal(
          runtime.run(
            all(),
            await update(item, { isFolder: true }, { object: SHELF })
          )
        )
      ).toStrictEqual({
        // Без `reason`: ключа зміни не має вхід команди, тож до тригера не дійшло
        code: "command.invalid",
        path: "isFolder",
        pathKind: "attribute",
        object: SHELF,
        fate: "not_applied",
      })
      for (const id of [folder, item])
        expect(
          await refusal(
            runtime.run(
              all(),
              await update(id, { description: "h:flip" }, { object: SHELF })
            )
          )
        ).toEqual(refused("folder.fixed", "isFolder", SHELF))
    })
    for (const id of [folder, item])
      await expect(
        query(
          env.url,
          "UPDATE public.shelf SET is_folder = NOT is_folder WHERE id = $1",
          [id]
        )
      ).rejects.toMatchObject({ code: "P0001", message: "folder.fixed" })
  })

  it("is judged before the isolation level of the transaction", async () => {
    const item = await seed("shelf")
    await env.owner.query("BEGIN ISOLATION LEVEL REPEATABLE READ")
    try {
      await expect(
        env.owner.query(
          "UPDATE public.shelf SET is_folder = true WHERE id = $1",
          [item]
        )
      ).rejects.toMatchObject({ message: "folder.fixed" })
    } finally {
      await env.owner.query("ROLLBACK")
    }
  })
})

describe("the parent", () => {
  it("is a folder in a create and in a move; an absent one is refused by the foreign key", async () => {
    const [folder, item, moved] = [
      await seed("shelf", { folder: true }),
      await seed("shelf"),
      await seed("shelf"),
    ]
    const at = refused("folder.parent", "parent", SHELF)
    await run(async (runtime) => {
      expect(
        await refusal(
          runtime.run(all(), create({ parent: item }, { object: SHELF }))
        )
      ).toEqual(at)
      expect(
        await refusal(
          runtime.run(
            all(),
            await update(moved, { parent: item }, { object: SHELF })
          )
        )
      ).toEqual(at)
      await runtime.run(
        all(),
        await update(moved, { parent: folder }, { object: SHELF })
      )
    })
    await expect(
      query(env.url, "UPDATE public.shelf SET parent_id = $2 WHERE id = $1", [
        moved,
        item,
      ])
    ).rejects.toMatchObject({ code: "P0001", message: "folder.parent" })
    await expect(
      query(env.url, "UPDATE public.shelf SET parent_id = $2 WHERE id = $1", [
        moved,
        randomUUID(),
      ])
    ).rejects.toMatchObject({ code: "23503" })
  })

  it("two commands at once under one item are both refused", async () => {
    const [folder, item, moved] = [
      await seed("shelf", { folder: true }),
      await seed("shelf"),
      await seed("shelf", {}),
    ]
    const at = refused("folder.parent", "parent", SHELF)
    await run(async (runtime) => {
      // Третя сесія тримає замок ієрархії, тож обидві команди справді разом
      let both: Promise<unknown[]> | undefined
      await committed(env.owner, async () => {
        await env.owner.query(
          "UPDATE public.shelf SET parent_id = $2 WHERE id = $1",
          [await seed("shelf"), folder]
        )
        both = Promise.all([
          refusal(
            runtime.run(all(), create({ parent: item }, { object: SHELF }))
          ),
          refusal(
            runtime.run(
              all(),
              await update(moved, { parent: item }, { object: SHELF })
            )
          ),
        ])
        await expect
          .poll(
            async () =>
              (
                await query<{ n: number }>(
                  env.url,
                  `SELECT count(*)::int AS n FROM pg_locks
                   WHERE locktype = 'advisory' AND NOT granted
                     AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
                )
              )[0]!.n,
            { timeout: 10_000 }
          )
          .toBe(2)
      })
      expect(await both).toEqual([at, at])
    })
    expect(
      await query(
        env.url,
        "SELECT count(*)::int AS n FROM public.shelf WHERE parent_id = $1",
        [item]
      )
    ).toEqual([{ n: 0 }])
  })
})

describe("the lines of a folder", () => {
  it("are refused by a command, an empty array is not", async () => {
    const folder = await seed("ware", { folder: true })
    const id = randomUUID()
    await run(async (runtime) => {
      const at = refused("folder.lines", PARTS)
      expect(
        await refusal(
          runtime.run(all(), create({ isFolder: true }, { parts: [part()] }))
        )
      ).toEqual(at)
      expect(
        await refusal(
          runtime.run(all(), await update(folder, {}, { parts: [part()] }))
        )
      ).toEqual(at)
      await runtime.run(all(), create({ isFolder: true }, { id, parts: [] }))
      await runtime.run(all(), await update(folder, {}, { parts: [] }))
    })
    expect(await stored(id)).toMatchObject({ parts: 0 })
  })

  it("are refused by plain SQL: an insert of many owners and a change of the owner", async () => {
    const [folder, item, other] = [
      await seed("ware", { folder: true }),
      await seed("ware"),
      await seed("ware"),
    ]
    const insert = (...owners: string[]) =>
      query(
        env.url,
        `INSERT INTO public.ware_parts (id, org_id, parent_id, line_number)
         SELECT gen_random_uuid(), $1, o.id, 1 FROM unnest($2::uuid[]) AS o(id)`,
        [env.all.org, owners]
      )
    const error = { code: "P0001", message: "folder.lines" }
    await expect(insert(item, folder)).rejects.toMatchObject(error)
    await insert(item, other)
    await expect(
      query(
        env.url,
        "UPDATE public.ware_parts SET parent_id = $2 WHERE parent_id = $1",
        [item, folder]
      )
    ).rejects.toMatchObject(error)
    expect(await stored(item)).toMatchObject({ parts: 1 })
    expect(await stored(folder)).toMatchObject({ parts: 0 })
  })
})

describe("the rights over a folder", () => {
  it("a role by an own attribute does not see folders, `any` and `own` by the author do", async () => {
    const [folder, mine] = [randomUUID(), randomUUID()]
    const item = await seed("ware")
    // Регіон роль команд прочитати не може, тож реквізит ставить засів
    await env.owner.query(
      "UPDATE public.ware SET region_id = $2 WHERE id = $1",
      [item, env.region]
    )
    const own = sessionOf(env.own.user)
    const regional = sessionOf(env.regional.user)
    await run(async (runtime) => {
      await runtime.run(all(), create({ isFolder: true }, { id: folder }))
      await runtime.run(own, create({ isFolder: true }, { id: mine }))
      expect(
        await refusal(runtime.run(regional, create({ isFolder: true })))
      ).toMatchObject({ code: "command.forbidden" })

      const seen = async (session: ReturnType<typeof sessionOf>) => {
        const found: string[] = []
        for (const id of [folder, item, mine]) {
          const { rows } = await runtime.read(session, { object: WARE, id })
          found.push(...rows.map((r) => r.ref as string))
        }
        return found
      }
      // Стан: елемент свого регіону роль бачить, тож група схована правом
      expect(await seen(regional)).toEqual([item])
      expect(await seen(own)).toEqual([mine])
      expect(await seen(all())).toEqual([folder, item, mine])
    })
  })
})
