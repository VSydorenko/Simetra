import { describe, expect, it } from "vitest"
import type { ObjectRight, ObjectRights, RightsObject } from "../fingerprint"
import { rightsDifference, widenedRights } from "../rights-widening"

/**
 * Об'єкти за видом та ідентичністю і їхні права рядком
 * `<одержувач> <право>`; `*` наприкінці — `GRANT OPTION`. Порожній перелік —
 * наявний об'єкт без жодного права.
 */
type Rights = Record<string, string[]>

const object = (key: string): RightsObject => {
  const [kind, ident] = [
    key.slice(0, key.indexOf(" ")),
    key.slice(key.indexOf(" ") + 1),
  ]
  const [schema, name] = ident.replace(/\(.*$/, "").split(".")
  return {
    kind: kind as RightsObject["kind"],
    ident,
    schema: schema!,
    name: kind === "schema" ? null : name!,
    relation: kind === "column" ? `${schema}.${name}` : null,
  }
}

const state = (rights: Rights): ObjectRights => ({
  objects: Object.keys(rights).map(object),
  rights: Object.entries(rights).flatMap(([key, rows]) =>
    rows.map((row): ObjectRight => {
      const { kind, ident } = object(key)
      const [grantee, privilege] = row.replace("*", "").split(" ")
      return {
        kind,
        ident,
        grantee: grantee!,
        privilege: privilege!,
        grantable: row.endsWith("*"),
      }
    })
  ),
})

const widened = (target: Rights, desired: Rights) =>
  widenedRights(state(target), state(desired)).map((i) => [
    i.token,
    ...i.summary,
  ])

const F = "function app.f(integer)"
const T = "relation app.t"
const C = "column app.t.c"

describe("widenedRights", () => {
  it.each<{ name: string; target: Rights; desired: Rights; items: string[][] }>(
    [
      {
        name: "a function opened to PUBLIC",
        target: { [F]: ["r EXECUTE"] },
        desired: { [F]: ["r EXECUTE", "public EXECUTE"] },
        items: [
          [
            "access:function:app.f",
            "grants EXECUTE on function app.f(integer) to public",
          ],
        ],
      },
      {
        name: "an existing function with no right at all",
        target: { [F]: [] },
        desired: { [F]: ["r EXECUTE"] },
        items: [
          [
            "access:function:app.f",
            "grants EXECUTE on function app.f(integer) to r",
          ],
        ],
      },
      {
        name: "a table right of another role and another privilege",
        target: { [T]: ["r SELECT", "q INSERT"] },
        desired: { [T]: ["r SELECT", "r INSERT", "q SELECT"] },
        items: [
          [
            "access:app.t",
            "grants INSERT on relation app.t to r",
            "grants SELECT on relation app.t to q",
          ],
        ],
      },
      {
        name: "the grant option of a held right",
        target: { [T]: ["r SELECT", "public SELECT"] },
        desired: { [T]: ["r SELECT*"] },
        items: [
          [
            "access:app.t",
            "grants SELECT on relation app.t to r with grant option",
          ],
        ],
      },
      {
        name: "a column right on an existing column",
        target: { [T]: ["r INSERT"], [C]: [] },
        desired: { [T]: ["r INSERT"], [C]: ["r UPDATE"] },
        items: [["access:app.t", "grants UPDATE on column app.t.c to r"]],
      },
      {
        name: "a table right where only a column had it",
        target: { [T]: [], [C]: ["r SELECT"] },
        desired: { [T]: ["r SELECT"], [C]: [] },
        items: [["access:app.t", "grants SELECT on relation app.t to r"]],
      },
      {
        name: "a schema and a type",
        target: { "schema app": [], "type app.hue": [] },
        desired: { "schema app": ["r USAGE"], "type app.hue": ["r USAGE"] },
        items: [
          ["access:schema:app", "grants USAGE on schema app to r"],
          ["access:type:app.hue", "grants USAGE on type app.hue to r"],
        ],
      },
      {
        name: "overloads under one token",
        target: { [F]: [], "function app.f(text)": [] },
        desired: {
          [F]: ["r EXECUTE"],
          "function app.f(text)": ["r EXECUTE"],
        },
        items: [
          [
            "access:function:app.f",
            "grants EXECUTE on function app.f(integer) to r",
            "grants EXECUTE on function app.f(text) to r",
          ],
        ],
      },
      {
        name: "a successor wider than the overload it replaces",
        target: { [F]: ["r EXECUTE"] },
        desired: { "function app.f(text)": ["r EXECUTE", "public EXECUTE"] },
        items: [
          [
            "access:function:app.f",
            "grants EXECUTE on function app.f(text) to public",
          ],
        ],
      },
      {
        name: "a successor of two overloads, one of them closed",
        target: { [F]: ["public EXECUTE"], "function app.f(date)": [] },
        desired: { "function app.f(text)": ["r EXECUTE"] },
        items: [
          [
            "access:function:app.f",
            "grants EXECUTE on function app.f(text) to r",
          ],
        ],
      },
    ]
  )("widens: $name", ({ target, desired, items }) => {
    expect(widened(target, desired)).toEqual(items)
  })

  it.each<{ name: string; target: Rights; desired: Rights }>([
    {
      name: "an explicit grant PUBLIC already covered",
      target: { [F]: ["public EXECUTE"] },
      desired: { [F]: ["r EXECUTE"] },
    },
    {
      name: "a narrowing",
      target: { [T]: ["r SELECT", "r INSERT"] },
      desired: { [T]: ["r SELECT"] },
    },
    {
      name: "a dropped grant option",
      target: { [T]: ["r SELECT*"] },
      desired: { [T]: ["r SELECT"] },
    },
    {
      name: "a column right the role had on the table",
      target: { [T]: ["r SELECT*"], [C]: [] },
      desired: { [T]: [], [C]: ["r SELECT*"] },
    },
    {
      name: "a column right PUBLIC had on the table",
      target: { [T]: ["public SELECT"], [C]: [] },
      desired: { [T]: [], [C]: ["r SELECT"] },
    },
    {
      name: "a right of the owner",
      target: { [F]: [] },
      desired: { [F]: ["=owner EXECUTE"] },
    },
    {
      name: "a new object",
      target: {},
      desired: { [F]: ["public EXECUTE"], [T]: ["r SELECT"] },
    },
    {
      name: "a new column of an existing table",
      target: { [T]: ["r SELECT"] },
      desired: { [T]: ["r SELECT"], [C]: ["r UPDATE"] },
    },
    {
      name: "a new overload next to the kept one",
      target: { [F]: [] },
      desired: { [F]: [], "function app.f(text)": ["public EXECUTE"] },
    },
    {
      name: "a function of the same name in another schema",
      target: { "function lib.f(integer)": [] },
      desired: { [F]: ["public EXECUTE"] },
    },
    {
      name: "a successor with the right of every replaced overload",
      target: {
        [F]: ["public EXECUTE"],
        "function app.f(date)": ["r EXECUTE"],
      },
      desired: { "function app.f(text)": ["r EXECUTE"] },
    },
  ])("does not widen: $name", ({ target, desired }) => {
    expect(widened(target, desired)).toEqual([])
  })

  it("quotes names of the token like the promotion items", () => {
    const table: RightsObject = {
      kind: "relation",
      ident: 'app."orders.v2"',
      schema: "app",
      name: "orders.v2",
      relation: null,
    }
    const right = {
      kind: table.kind,
      ident: table.ident,
      grantee: "r",
      privilege: "SELECT",
      grantable: false,
    }
    expect(
      widenedRights(
        { objects: [table], rights: [] },
        { objects: [table], rights: [right] }
      ).map((i) => i.token)
    ).toEqual(['access:app."orders.v2"'])
  })
})

describe("rightsDifference", () => {
  it("is empty for the same rights in another order", () => {
    expect(
      rightsDifference(
        state({ [F]: ["r EXECUTE", "q EXECUTE"], [T]: [] }),
        state({ [T]: [], [F]: ["q EXECUTE", "r EXECUTE"] })
      )
    ).toEqual([])
  })

  it("names a missing object without rights and a right on either side", () => {
    expect(
      rightsDifference(
        state({ [F]: [], [T]: ["r SELECT*"] }),
        state({ [T]: ["r SELECT", "public SELECT"] })
      )
    ).toEqual([
      "extra grants SELECT on relation app.t to public",
      "extra grants SELECT on relation app.t to r",
      "missing function app.f(integer)",
      "missing grants SELECT on relation app.t to r with grant option",
    ])
  })
})
