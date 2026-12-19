import { describe, expect, it } from "vitest"
import { causeOf, sqlstateOf, type OperatorCause } from "../../index"
import * as coreRegistry from "../core"
import * as storageRegistry from "../storage"

const bytes = (s: string) => new TextEncoder().encode(s).length
const lonePair = (s: string) =>
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(
    s
  )

describe("sqlstateOf", () => {
  it("returns a real SQLSTATE", () => {
    expect(sqlstateOf({ code: "23505" })).toBe("23505")
    expect(sqlstateOf({ code: "57P01" })).toBe("57P01")
  })

  it.each(["EPERM", "EBUSY", "ECONNRESET", "EPIPE", "ERR_INVALID_URL"])(
    "never mistakes the Node code %s for SQLSTATE",
    (code) => {
      expect(sqlstateOf({ code })).toBeUndefined()
      expect(causeOf({ code, message: "x" }).kind).toBe("exception")
    }
  )

  it.each(["23505", "57P01", "XX000", "P0001", "F0000", "HV000"])(
    "accepts the SQLSTATE %s",
    (code) => {
      expect(sqlstateOf({ code })).toBe(code)
    }
  )

  it.each([
    ["lowercase", { code: "2350a" }],
    ["short", { code: "2350" }],
    ["long", { code: "235055" }],
    ["number", { code: 23505 }],
    ["missing", {}],
    ["null", null],
    ["string", "23505"],
  ])("rejects %s", (_n, v) => {
    expect(sqlstateOf(v)).toBeUndefined()
  })

  it("does not throw on a throwing getter", () => {
    const hostile = {
      get code(): string {
        throw new Error("boom")
      },
    }
    expect(sqlstateOf(hostile)).toBeUndefined()
  })
})

describe("causeOf whitelist", () => {
  it("copies only whitelisted fields of an exception", () => {
    const error = Object.assign(new Error("failed"), {
      authorization: "Bearer SECRET-A",
      token: "SECRET-T",
      config: { headers: { cookie: "SECRET-C" } },
      internalQuery: "SELECT SECRET-Q",
      cause: new Error("SECRET-CAUSE"),
    })
    const cause = causeOf(error)
    const json = JSON.stringify(cause)
    expect(json).not.toMatch(/SECRET/)
    expect(Object.keys(cause).sort()).toEqual(
      ["kind", "message", "name", "stack"].sort()
    )
  })

  it("copies only whitelisted database fields", () => {
    const cause = causeOf({
      code: "23505",
      message: "dup",
      detail: "d",
      hint: "h",
      where: "w",
      schema: "s",
      table: "t",
      column: "c",
      constraint: "k",
      routine: "r",
      internalQuery: "SECRET",
      position: "1",
      internalPosition: "2",
      file: "f.c",
      line: "9",
      dataType: "x",
      severity: "ERROR",
      cause: "SECRET",
      password: "SECRET",
    })
    expect(cause).toEqual({
      kind: "database",
      sqlstate: "23505",
      message: "dup",
      detail: "d",
      hint: "h",
      where: "w",
      schema: "s",
      table: "t",
      column: "c",
      constraint: "k",
      routine: "r",
    })
  })

  it("omits absent optional database fields", () => {
    expect(causeOf({ code: "40001" })).toEqual({
      kind: "database",
      sqlstate: "40001",
      message: "",
    })
  })

  it("does not read the cause chain", () => {
    const cause = causeOf(
      new Error("outer", { cause: { code: "23505", message: "inner" } })
    )
    expect(cause.kind).toBe("exception")
    expect(JSON.stringify(cause)).not.toContain("inner")
  })
})

describe("causeOf never throws", () => {
  const revoked = (() => {
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    return proxy
  })()
  const throwingGetters = {
    get message(): string {
      throw new Error("m")
    },
    get name(): string {
      throw new Error("n")
    },
    get stack(): string {
      throw new Error("s")
    },
    get code(): string {
      throw new Error("c")
    },
  }
  const toPrimitive = {
    message: {
      [Symbol.toPrimitive]() {
        throw new Error("p")
      },
    },
  }
  it.each<[string, unknown]>([
    ["revoked proxy", revoked],
    ["throwing getters", throwingGetters],
    ["throwing toPrimitive", toPrimitive],
    ["null", null],
    ["undefined", undefined],
    ["number", 42],
    ["symbol", Symbol("x")],
    ["bigint", 1n],
    ["function", () => 1],
  ])("%s", (_n, v) => {
    const cause = causeOf(v)
    expect(cause.kind).toBe("exception")
    expect((cause as { message: string }).message).toBe("")
    expect((cause as { name: string }).name).toBe("Error")
  })

  it("keeps the other fields when one getter throws", () => {
    const partial = {
      name: "Custom",
      get message(): string {
        throw new Error("m")
      },
      stack: "at x",
    }
    expect(causeOf(partial)).toEqual({
      kind: "exception",
      name: "Custom",
      message: "",
      stack: "at x",
    })
  })

  it("uses the inherited name of a TypeError", () => {
    const cause = causeOf(new TypeError("bad"))
    expect(cause).toMatchObject({ name: "TypeError", message: "bad" })
  })

  it("falls back to Error without a string name", () => {
    expect(causeOf({ name: 5, message: "x" })).toEqual({
      kind: "exception",
      name: "Error",
      message: "x",
    })
  })

  it("takes a thrown string as the message", () => {
    expect(causeOf("plain text")).toEqual({
      kind: "exception",
      name: "Error",
      message: "plain text",
    })
  })
})

describe("causeOf size bounds", () => {
  const msg = (c: OperatorCause) => c.message
  it.each([
    ["ascii", "a"],
    ["cyrillic", "ж"],
    ["emoji", "😀"],
  ])("message of %s is at most 8 KiB UTF-8 without a torn pair", (_n, ch) => {
    const out = msg(causeOf({ message: ch.repeat(20000) }))
    expect(bytes(out)).toBeLessThanOrEqual(8192)
    expect(bytes(out)).toBeGreaterThan(8192 - 4)
    expect(lonePair(out)).toBe(false)
  })

  it("does not tear a pair at the code-unit cut", () => {
    // Різ у кодових одиницях падає між половинками пари.
    const out = msg(causeOf({ message: "a".repeat(8191) + "😀" }))
    expect(lonePair(out)).toBe(false)
    expect(out).toBe("a".repeat(8191))
  })

  it("bounds a thrown string and database fields too", () => {
    expect(bytes(msg(causeOf("ж".repeat(20000))))).toBeLessThanOrEqual(8192)
    const db = causeOf({ code: "23505", detail: "😀".repeat(20000) })
    expect(bytes((db as { detail: string }).detail)).toBeLessThanOrEqual(8192)
  })

  it("stack gets 16 KiB, message and name 8 KiB", () => {
    const cause = causeOf({
      name: "n".repeat(20000),
      message: "m".repeat(20000),
      stack: "s".repeat(40000),
    }) as { name: string; message: string; stack: string }
    expect(cause.stack.length).toBe(16384)
    expect(cause.message.length).toBe(8192)
    expect(cause.name.length).toBe(8192)
  })

  it("keeps short text untouched", () => {
    expect(msg(causeOf({ message: "жж😀" }))).toBe("жж😀")
  })
})

describe("sqlstateOf over the errcodes the platform raises from SQL", () => {
  // Реєстри T0 — джерело власних errcode платформи, що доходять до T3 (T1
  // вшиває їх у SQL, T3 розпізнає за ними відмову). Коди, які SQL ловить сам
  // (`SIMOK` перевірки функцій, `SIACH`/`SIAIS` прийняття запрошення), до T3 не
  // доходять і в реєстри не входять. Код з нового класу, не знаний шаблону,
  // зробив би відмову «без SQLSTATE» і знищив би з'єднання (спека журналу §5.1).
  const collect = (value: unknown, found: Set<string>): Set<string> => {
    if (typeof value === "object" && value !== null) {
      for (const [key, inner] of Object.entries(value)) {
        if (key === "errcode" && typeof inner === "string") found.add(inner)
        else collect(inner, found)
      }
    }
    return found
  }
  const errcodes = [
    ...collect([coreRegistry, storageRegistry], new Set<string>()),
  ]

  it("finds the registered errcodes", () => {
    expect(errcodes).toEqual(expect.arrayContaining(["22023", "SF001"]))
  })

  it.each(errcodes)("accepts the errcode %s", (code) => {
    expect(sqlstateOf({ code })).toBe(code)
  })

  it("does not list codes caught inside SQL: they never reach T3", () => {
    // `function-checks.ts` ловить `SIMOK`, `invitation-accept-units.ts` —
    // `SIACH`/`SIAIS` у `WHEN SQLSTATE` усередині підтранзакції: до порту вони
    // не доходять і класу не потребують.
    for (const code of ["SIMOK", "SIACH", "SIAIS"]) {
      expect(errcodes).not.toContain(code)
    }
  })
})
