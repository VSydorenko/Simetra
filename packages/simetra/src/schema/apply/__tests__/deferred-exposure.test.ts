import { beforeAll, describe, expect, it } from "vitest"
import { loadSqlParser } from "simetra/compiler"
import { PLATFORM_ROLES, PROVIDER_API_ROLES } from "simetra/model"
import { readDeferredDependents, readersOf } from "../deferred-exposure"
import type { ObjectRights } from "../fingerprint"
import type { ApplyTransaction } from "../port"

/** Читачі об'єкта з прав бажаної тіні (спека промоції §6). */
const object = (
  kind: ObjectRights["objects"][number]["kind"],
  ident: string,
  name: string
) => ({
  kind,
  ident,
  schema: "app",
  name,
  relation: kind === "column" ? `app.${name}` : null,
})
const right = (
  kind: ObjectRights["rights"][number]["kind"],
  ident: string,
  grantee: string,
  privilege: string
) => ({ kind, ident, grantee, privilege, grantable: false })

const RIGHTS: ObjectRights = {
  objects: [
    object("function", "app.open()", "open"),
    object("function", "app.many(character varying,integer[])", "many"),
    object("function", "app.many(uuid)", "many"),
    object("function", "app.closed()", "closed"),
    object("function", "app.ext(extensions.citext)", "ext"),
    object("function", "app.ext(text)", "ext"),
    object("relation", "app.v", "v"),
    object("column", "app.v.id", "v"),
    object("relation", "app.bare", "bare"),
    object("relation", "app.written", "written"),
  ],
  rights: [
    right("function", "app.open()", "=owner", "EXECUTE"),
    right("function", "app.open()", "public", "EXECUTE"),
    right("function", "app.many(uuid)", "reader", "EXECUTE"),
    right("function", "app.ext(extensions.citext)", "reader", "EXECUTE"),
    ...Object.values(PLATFORM_ROLES).map((r) =>
      right("function", "app.closed()", r, "EXECUTE")
    ),
    right("relation", "app.v", PROVIDER_API_ROLES.user, "SELECT"),
    right("column", "app.v.id", PROVIDER_API_ROLES.anonymous, "SELECT"),
    right("relation", "app.bare", "=owner", "SELECT"),
    right("relation", "app.written", "reader", "INSERT"),
  ],
}
let readers: ReturnType<typeof readersOf>
beforeAll(async () => {
  readers = readersOf(RIGHTS, await loadSqlParser())
})

describe("readersOf", () => {
  it.each([
    [
      "PUBLIC of a function without an ACL",
      "function",
      "open",
      "()",
      ["PUBLIC"],
    ],
    ["a grant on this overload", "function", "many", "(uuid)", ["reader"]],
    [
      "nobody of a closed overload",
      "function",
      "many",
      '("varchar",int4[])',
      [],
    ],
    [
      "every reader of the name when the signature is unknown",
      "function",
      "ext",
      "(citext)",
      ["reader"],
    ],
    ["no role of the platform", "function", "closed", "()", []],
    [
      "the user of the relation and the guest of its column",
      "relation",
      "v",
      "",
      [PROVIDER_API_ROLES.user, PROVIDER_API_ROLES.anonymous],
    ],
    ["nobody of a view without grants", "relation", "bare", "", []],
    ["nobody who only writes", "relation", "written", "", []],
    [
      "an object without rights data",
      "function",
      "lost",
      "()",
      ["an unknown role"],
    ],
  ] as const)("finds %s", (_name, space, name, args, expected) => {
    const key = `app.${name}${args}`
    expect(readers({ space, schema: "app", name, key })).toEqual(expected)
  })
})

it("asks the shadow only when there are deferred columns", async () => {
  const asked: string[] = []
  const tx = {
    query: (sql: string) => {
      asked.push(sql)
      return Promise.resolve([])
    },
  } as unknown as ApplyTransaction
  expect(await readDeferredDependents(tx, [])).toEqual([])
  expect(asked).toEqual([])
  // Контроль: з колонкою запит справді йде
  const column = { name: "simetra_old_x", type: "text", notNull: false }
  await readDeferredDependents(tx, [{ schema: "app", table: "t", column }])
  expect(asked.length).toBeGreaterThan(0)
})
