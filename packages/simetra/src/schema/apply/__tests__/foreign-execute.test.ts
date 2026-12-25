import { localize } from "simetra/compiler"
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
      { memberships: "REVOKE staff FROM app GRANTED BY admin;" },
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
  ])("groups the way out of %s", (_name, row, expected) => {
    expect(paramsOf(row)).toMatchObject({ ...EMPTY, ...expected })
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

  it("never offers DROP and shows only the ways out the census needs", () => {
    const d = foreignExecuteDiagnostic([fn({ source: "grant" })], "error")!
    for (const locale of ["en", "uk"] as const) {
      const { hint } = localize(
        { code: "plan.foreign-function-executable", params: d.params },
        locale
      )
      expect(hint).toContain("REVOKE EXECUTE ON ROUTINE ops.f() FROM app;")
      expect(hint).not.toMatch(/DROP|ALTER OPERATOR|OWNER TO|undefined/)
    }
  })
})
