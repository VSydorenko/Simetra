import { describe, expect, it } from "vitest"
import {
  foreignExecuteDiagnostic,
  type ForeignExecuteRow,
  type ForeignFunctionRow,
} from "../foreign-execute"

const fn = (over: Partial<ForeignFunctionRow> = {}): ForeignFunctionRow => ({
  kind: "function",
  function: "ops.f()",
  owner: "boss",
  definer: false,
  subject: "app",
  source: "public",
  via: null,
  grantor: "boss",
  ...over,
})

const EMPTY = {
  public: "",
  grants: "",
  memberships: "",
  owners: "",
  definers: "",
  superusers: "",
  underived: "",
  ranges: "",
  operators: "",
  casts: "",
  manual: "",
}

const paramsOf = (...rows: ForeignExecuteRow[]) =>
  foreignExecuteDiagnostic(rows, "error")!.params!

describe("foreignExecuteDiagnostic", () => {
  it("is absent for an empty census, and takes the severity of the caller", () => {
    expect(foreignExecuteDiagnostic([], "error")).toBeUndefined()
    expect(foreignExecuteDiagnostic([fn()], "warning")).toMatchObject({
      code: "plan.foreign-function-executable",
      severity: "warning",
    })
  })

  it.each<[string, ForeignExecuteRow, Partial<typeof EMPTY>]>([
    [
      "PUBLIC: first the grant, then the revoke",
      fn(),
      {
        public:
          "GRANT EXECUTE ON ROUTINE ops.f() TO <role of that program>;\nREVOKE EXECUTE ON ROUTINE ops.f() FROM PUBLIC;",
      },
    ],
    [
      "a grant",
      fn({ source: "grant" }),
      { grants: "REVOKE EXECUTE ON ROUTINE ops.f() FROM app;" },
    ],
    [
      "a grant by another role than the owner",
      fn({ source: "grant", grantor: "deputy" }),
      {
        grants:
          "SET ROLE deputy; REVOKE EXECUTE ON ROUTINE ops.f() FROM app; RESET ROLE;",
      },
    ],
    [
      "a membership",
      fn({ source: "membership", via: "staff", grantor: "admin" }),
      {
        memberships:
          "REVOKE INHERIT OPTION FOR staff FROM app GRANTED BY admin;",
      },
    ],
    [
      "a grant to pg_database_owner",
      fn({ source: "pg_database_owner" }),
      { grants: "REVOKE EXECUTE ON ROUTINE ops.f() FROM pg_database_owner;" },
    ],
    [
      "a function owned by pg_database_owner",
      fn({ source: "pg_database_owner", owner: "pg_database_owner" }),
      { owners: "ALTER ROUTINE ops.f() OWNER TO <new owner>;" },
    ],
    [
      "an owner of a definer function",
      fn({ source: "owner", owner: "app", definer: true }),
      {
        owners: "ALTER ROUTINE ops.f() OWNER TO <new owner>;",
        definers: "ops.f()",
      },
    ],
    [
      "a superuser",
      fn({ source: "superuser", grantor: null }),
      { superusers: "app" },
    ],
    [
      "a right with no derived source",
      fn({ source: "underived", grantor: null }),
      { underived: "ops.f()" },
    ],
    [
      "a range",
      { kind: "range", object: "ops.r", owner: "boss", function: "ops.d()" },
      { ranges: "ops.r" },
    ],
    [
      "an operator",
      {
        kind: "operator",
        object: "ops.=(integer,integer)",
        owner: "boss",
        function: "ops.eq()",
      },
      {
        operators:
          "ALTER OPERATOR ops.=(integer,integer) SET (RESTRICT = NONE, JOIN = NONE);",
      },
    ],
    [
      "a cast",
      {
        kind: "cast",
        object: "(ops.lvl AS integer)",
        owner: "boss",
        function: "ops.f(ops.lvl)",
      },
      { casts: "DROP CAST (ops.lvl AS integer);" },
    ],
  ])("groups the way out of %s", (_name, row, expected) => {
    expect(paramsOf(row)).toMatchObject({ ...EMPTY, ...expected })
  })

  // Назву вибирає автор об'єкта: перенос рядка в ній зробив би з решти назви
  // окрему команду в тексті, який виконує суперкористувач
  it.each<[string, string, ForeignExecuteRow]>([
    ["a function", "public", fn({ function: 'ops."a\nGRANT x;"()' })],
    ["a grantee", "grants", fn({ source: "grant", subject: '"a\rb"' })],
    [
      "a role of the membership",
      "memberships",
      fn({ source: "membership", via: '"a\u2028b"' }),
    ],
    ["an owner", "owners", fn({ source: "owner", owner: '"a\u0085b"' })],
    [
      "an operator",
      "operators",
      { kind: "operator", object: '"a\nb".=', owner: "boss", function: "f()" },
    ],
    [
      "a cast",
      "casts",
      {
        kind: "cast",
        object: '("a\nb" AS integer)',
        owner: "boss",
        function: "f()",
      },
    ],
  ])(
    "prints no command for a control character in the name of %s",
    (_name, group, row) => {
      const { objects, manual, ...rest } = paramsOf(row)
      expect(rest[group]).toBe("")
      expect(manual).not.toBe("")
      for (const text of [objects, manual])
        expect(text).not.toMatch(/[\p{Cc}\u2028]/u)
      expect(objects).toMatch(/\\u(000a|000d|2028|0085)/)
      // Сусідній об'єкт зі звичайною назвою команду має
      const both = paramsOf(row, fn({ function: "ops.g()" }))
      expect(both.public).toContain("ON ROUTINE ops.g() FROM PUBLIC;")
    }
  )

  it("escapes a control character in the groups without commands", () => {
    const name = '"a\nb"'
    const params = paramsOf(
      fn({ source: "superuser", subject: name, grantor: null }),
      fn({ source: "underived", function: name, grantor: null }),
      { kind: "range", object: name, owner: "boss", function: "ops.a()" }
    )
    for (const group of ["superusers", "underived", "ranges"])
      expect(params[group], group).toBe('"a\\u000ab"')
    // Команди ці групи не мають і для звичайної назви, тож складати нічого
    expect(params.manual).toBe("")
  })

  it("warns about a definer function whose name has a control character", () => {
    const name = '"a\nb"'
    for (const over of [
      { source: "owner" },
      { source: "pg_database_owner", owner: "pg_database_owner" },
    ] as const)
      expect(
        paramsOf(fn({ ...over, function: name, definer: true }))
      ).toMatchObject({
        owners: "",
        definers: '"a\\u000ab"',
        manual: '"a\\u000ab"',
      })
  })

  it("puts one object on one line and one command once for many subjects", () => {
    const params = paramsOf(
      fn(),
      fn({ subject: "web" }),
      fn({ subject: "web", source: "membership", via: "staff" }),
      { kind: "range", object: "ops.r", owner: "boss", function: "ops.a()" },
      { kind: "range", object: "ops.r", owner: "boss", function: "ops.b()" }
    )
    expect(params.count).toBe(2)
    expect(params.objects).toBe(
      "FUNCTION ops.f() OWNER boss: app (PUBLIC), web (PUBLIC), web (MEMBERSHIP staff)\nRANGE ops.r OWNER boss: ops.a(), ops.b()"
    )
    expect(params.public).toBe(paramsOf(fn()).public)
  })
})
