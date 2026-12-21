import { describe, expect, it } from "vitest"
import { compile, type Diagnostic } from "simetra/compiler"
import { PROVIDER_FUNCTIONS } from "simetra/model"
import { MESSAGES, localize } from "../messages"
import {
  policyDomain,
  promotableTaskNote,
  PROJECT_FILE,
} from "./fixtures/rights"
import { acceptDebt } from "./helpers"

/*
 * Функція сесії іншого профілю в SQL застосунку (спека маршруту §5.5): один
 * код замість загальних відмов виразу, голови й тіла функції.
 */

const EXTRA = "sql/public/extra.sql"
const MODULE = "custom-tables/TaskNote/TaskNote.sql"
const PLACES = [EXTRA, MODULE]

const profile = (provider: "postgres" | "supabase") => ({
  [PROJECT_FILE]: { database: { provider } },
})

async function compiled(
  provider: "postgres" | "supabase",
  file: string,
  sql: string
): Promise<readonly Diagnostic[]> {
  const files = policyDomain(promotableTaskNote(), profile(provider))
  files.set(file, sql)
  return (await compile(await acceptDebt(files))).diagnostics
}

const codes = (diagnostics: readonly Diagnostic[]) =>
  diagnostics.map((d) => d.code)

const policy = (expression: string) =>
  `CREATE POLICY p ON public.task_notes FOR SELECT TO simetra_user USING (${expression});\n`
const view = (expression: string) =>
  `CREATE VIEW public.v AS SELECT ${expression} AS x;\n`
const head = (expression: string) =>
  `CREATE FUNCTION public.can_read(uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT ${expression} $$;\n` +
  policy("public.can_read(id)")
const body = (statement: string) =>
  `CREATE FUNCTION public.f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN ${statement}; END $$;\n`

/** Форми SQL застосунку: вираз, голова функції політики, тіло plpgsql. */
const FORMS: Readonly<Record<string, (call: string) => string>> = {
  "a policy expression": (call) => policy(`${call} IS NOT NULL`),
  "a view expression": (call) => view(call),
  "the head of a policy function": (call) => head(`${call} IS NOT NULL`),
  "a plpgsql body": (call) => body(`PERFORM ${call}`),
}

/** Кожна функція `PROVIDER_FUNCTIONS` supabase, якої `postgres` не має. */
const FOREIGN = PROVIDER_FUNCTIONS.supabase.filter(
  (name) => !PROVIDER_FUNCTIONS.postgres.includes(name)
)

describe("sql.provider-function-foreign (спека маршруту §5.5)", () => {
  it("the foreign list is the list of PROVIDER_FUNCTIONS, three functions today", () => {
    expect(FOREIGN).toEqual(["auth.uid", "auth.jwt", "auth.role"])
  })

  describe.each(FOREIGN)("%s on postgres", (fn) => {
    it.each(
      PLACES.flatMap((file) =>
        Object.entries(FORMS).map(([form, make]) => ({ file, form, make }))
      )
    )(
      "in $form of $file → one provider-function-foreign",
      async ({ file, make }) => {
        const diagnostics = await compiled("postgres", file, make(`${fn}()`))
        expect(codes(diagnostics)).toEqual(["sql.provider-function-foreign"])
        expect(diagnostics[0]!.params).toMatchObject({
          function: fn,
          profile: "supabase",
        })
        expect(diagnostics[0]!.hint).toBeTypeOf("string")
      }
    )

    it.each(Object.entries(FORMS))(
      "the same SQL in %s on supabase has no such diagnostic",
      async (_form, make) => {
        expect(
          codes(await compiled("supabase", EXTRA, make(`${fn}()`)))
        ).not.toContain("sql.provider-function-foreign")
      }
    )
  })

  it("the hint of auth.uid() gives the replacement of the table row", async () => {
    const [d] = await compiled("postgres", EXTRA, policy("auth.uid() = id"))
    expect(d!.hint).toContain("(select simetra.current_user_id())")
  })

  it("the hint of auth.role() names 'service_role' and refuses the IS NULL stand-in", async () => {
    const [d] = await compiled(
      "postgres",
      EXTRA,
      policy("auth.role() = 'service_role'")
    )
    expect(d!.hint).toContain("'service_role'")
    expect(d!.hint).toContain("IS NOT NULL")
    expect(d!.hint).toMatch(/Never replace a 'service_role' check/)
  })

  it("the hint of auth.jwt() names the claims of the profile", async () => {
    const [d] = await compiled(
      "postgres",
      EXTRA,
      policy("auth.jwt() IS NOT NULL")
    )
    expect(d!.hint).toContain("sub")
    expect(d!.hint).toContain("is_anonymous")
  })

  it("a function outside the list of another profile keeps the general code", async () => {
    expect(
      codes(await compiled("postgres", EXTRA, view("auth.email()")))
    ).toEqual(["sql.expression-call-not-allowed"])
    expect(
      codes(await compiled("postgres", EXTRA, body("PERFORM auth.email()")))
    ).toEqual(["sql.function-body-statement"])
  })
})

describe("hints of the general codes (спека маршруту §5.5)", () => {
  const all = Object.values(PROVIDER_FUNCTIONS).flat()
  const hintOf = (code: keyof typeof MESSAGES, locale: "en" | "uk") =>
    localize({ code, params: {} }, locale).hint ?? ""

  it.each(["en", "uk"] as const)(
    "expression-call-not-allowed and head-not-allowed name no provider function without the profile caveat (%s)",
    (locale) => {
      for (const code of [
        "sql.expression-call-not-allowed",
        "sql.head-not-allowed",
      ] as const) {
        const hint = hintOf(code, locale)
        for (const name of all)
          if (hint.includes(name))
            expect(hint, `${code} names ${name}`).toContain(
              "sql.provider-function-foreign"
            )
        expect(hint).toContain("sql.provider-function-foreign")
      }
    }
  )

  it("function-body-statement hint names no provider function", () => {
    for (const name of all)
      expect(hintOf("sql.function-body-statement", "en")).not.toContain(name)
  })
})
