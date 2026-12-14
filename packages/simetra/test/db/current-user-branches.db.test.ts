import { createHash, randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  PROVIDER_IDENTITY_SOURCES,
  SESSION_CLAIMS_SETTING,
} from "simetra/model"
import {
  adoptedSourcesDomain,
  compileRights,
  policyDomain,
  withoutUsers,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import { claimsFor, queryAs, setLocalSetting } from "./connection"
import { testProvider } from "./profile"
import {
  deploy,
  describeTransaction,
  identityOf,
  inMaintenance,
  principalKey,
  principalsLayer,
  profileLayer,
  type Seed,
  serviceUser,
} from "./rights-seed"

/**
 * Гілки `simetra.current_user_id()` (спека ключів §5.4, І-ПМ2-1…І-ПМ2-7):
 * `?`, `->`, `decode`, `now()` і порівняння рядків виконує лише Postgres, а
 * компілятор бачить текст. Кожен випадок `NULL` відрізняється від контролю,
 * що дає id, одним фактом: інакше мутація однієї умови лишилася б зеленою за
 * іншою. Claims — сирим текстом: число з 64 цифр JSON.stringify не передасть.
 */

const ANONYMOUS = PROVIDER_IDENTITY_SOURCES[testProvider()].anonymousClaim!

type Claims = Record<string, unknown>

/** Id, який `current_user_id()` дає під роллю запиту на claims `claims`. */
async function currentUser(
  tx: ReturnType<typeof describeTransaction>,
  claims: Claims
): Promise<string | null> {
  const result = await queryAs<{ v: string | null }>(
    tx.client(),
    "user",
    claims,
    "SELECT simetra.current_user_id() AS v"
  )
  if (!("rows" in result)) throw new Error(`query refused: ${result.code}`)
  return result.rows[0]!.v
}

/**
 * Число JSON дослівним текстом (`JSON.rawJSON`, Node 21+; у `lib` ES2022
 * його ще немає): 64 цифри `JSON.stringify` інакше округлив би.
 */
const jsonNumber = (text: string): unknown =>
  (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(text)

/** Claims людської сесії провайдера, як `claimsFor("user", sub)`. */
const human = (sub: string, extra: Claims = {}): Claims => ({
  ...claimsFor("user", sub),
  ...extra,
})
/** Claims сесії принципала-машини (спека ключів §5.4). */
const machine = (sub: string, hash: unknown, extra: Claims = {}): Claims => ({
  sub,
  principal_key: hash,
  [ANONYMOUS]: false,
  ...extra,
})
/** Claims сесії системного виконавця (спека ключів §5.4). */
const system = (sub: string, extra: Claims = {}): Claims => ({
  sub,
  system: true,
  [ANONYMOUS]: false,
  ...extra,
})

/** 64 десяткові цифри — hex `sha256`, який JSON може нести й числом. */
// Перша цифра не нуль: JSON не приймає числа з провідним нулем.
const digits = () =>
  String(1 + Math.floor(Math.random() * 9)) +
  Array.from({ length: 63 }, () => Math.floor(Math.random() * 10)).join("")

/** Позначка недійсності — від власника в режимі обслуговування. */
const invalidate = (client: pg.Client, user: string) =>
  inMaintenance(client, () =>
    client.query("UPDATE public.users SET invalid = true WHERE id = $1", [user])
  )

describe("current_user_id branches with principals", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(profileLayer(), principalsLayer())
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    ids.H = await signUp(client)
    ids.kH = await principalKey(client, key("H"))
    ids.M = await serviceUser(client, "machine", undefined)
    ids.kM = await principalKey(client, key("M"))
    ids.kRevoked = await principalKey(client, key("M"), { revoked: true })
    ids.kExpired = await principalKey(client, key("M"), {
      expiresIn: "-1 second",
    })
    ids.kEntry = await principalKey(client, key("M"), { kind: "entry" })
    ids.kDigits = await principalKey(client, key("M"), { hash: digits() })
    ids.M2 = await serviceUser(client, "machine", undefined)
    await principalKey(client, key("M2"))
    ids.Y = await serviceUser(client, "system", undefined)
    ids.Mi = await serviceUser(client, "machine", undefined)
    ids.kMi = await principalKey(client, key("Mi"))
    ids.Yi = await serviceUser(client, "system", undefined)
    ids.Hi = await signUp(client)
    // Службові рядки з ідентичністю провайдера, яку вставив власник.
    ids.Mx = await serviceUser(client, "machine", undefined)
    ids.Yx = await serviceUser(client, "system", undefined)
    for (const user of ["Mx", "Yx"]) await identityOf(client, key(user))
    for (const user of ["Mi", "Yi", "Hi"]) await invalidate(client, key(user))
  }, 120_000)
  afterAll(() => tx.close())

  /** Випадок: claims і очікуваний ключ засіву, `null` — `NULL`. */
  const cases: [string, () => Claims, string | null][] = [
    // Контролі: кожен `NULL` нижче відрізняється від одного з них одним фактом.
    ["machine: a live permanent key", () => machine(key("M"), key("kM")), "M"],
    ["system: a system executor", () => system(key("Y")), "Y"],
    ["human: an identity of the provider", () => human(key("H")), "H"],
    [
      "machine: a hash of digits as a JSON string",
      () => machine(key("M"), key("kDigits")),
      "M",
    ],
    // І-ПМ2-1: лише живий постійний ключ.
    ["machine: a revoked key", () => machine(key("M"), key("kRevoked")), null],
    ["machine: an expired key", () => machine(key("M"), key("kExpired")), null],
    ["machine: an entry key", () => machine(key("M"), key("kEntry")), null],
    [
      "machine: an unknown hash",
      () =>
        machine(
          key("M"),
          createHash("sha256").update(randomUUID()).digest("hex")
        ),
      null,
    ],
    // І-ПМ2-2: `sub` — інший принципал із власним живим ключем.
    [
      "machine: the key of another machine",
      () => machine(key("M2"), key("kM")),
      null,
    ],
    // І-ПМ2-3: вид рядка «Користувачів» не той, що в гілки.
    [
      "machine: a live key of a human",
      () => machine(key("H"), key("kH")),
      null,
    ],
    ["system: the subject of a human", () => system(key("H")), null],
    ["system: the subject of a machine", () => system(key("M")), null],
    ["human: a machine with an identity", () => human(key("Mx")), null],
    ["human: a system executor with an identity", () => human(key("Yx")), null],
    // І-ПМ2-4: claims, яких службова сесія не несе.
    [
      "machine: with act",
      () => machine(key("M"), key("kM"), { act: { sub: "agent-1" } }),
      null,
    ],
    [
      "machine: with pin",
      () => machine(key("M"), key("kM"), { pin: randomUUID() }),
      null,
    ],
    [
      "machine: anonymous",
      () => machine(key("M"), key("kM"), { [ANONYMOUS]: true }),
      null,
    ],
    [
      "system: with act",
      () => system(key("Y"), { act: { sub: "agent-1" } }),
      null,
    ],
    ["system: with pin", () => system(key("Y"), { pin: randomUUID() }), null],
    ["system: anonymous", () => system(key("Y"), { [ANONYMOUS]: true }), null],
    [
      "both service keys",
      () => machine(key("M"), key("kM"), { system: true }),
      null,
    ],
    // І-ПМ2-5: недійсний користувач — у кожній гілці.
    ["machine: invalid", () => machine(key("Mi"), key("kMi")), null],
    ["system: invalid", () => system(key("Yi")), null],
    ["human: invalid", () => human(key("Hi")), null],
    // І-ПМ2-6: нерозібрана гілка — `NULL`, а не людська гілка.
    [
      "principal_key null with the subject of a human",
      () => human(key("H"), { principal_key: null }),
      null,
    ],
    [
      "principal_key a number with the subject of a human",
      () => human(key("H"), { principal_key: 123 }),
      null,
    ],
    [
      "principal_key not hex with the subject of a human",
      () => human(key("H"), { principal_key: "z".repeat(64) }),
      null,
    ],
    [
      "machine: the hash in upper case",
      () => machine(key("M"), key("kM").toUpperCase()),
      null,
    ],
    [
      "machine: a hash of digits as a JSON number",
      () => machine(key("M"), jsonNumber(key("kDigits"))),
      null,
    ],
    [
      "system false with the subject of a human",
      () => human(key("H"), { system: false }),
      null,
    ],
    // Значення `system` не `true` — `NULL` і для справжнього системного.
    [
      "system: false with the subject of a system executor",
      () => system(key("Y"), { system: false }),
      null,
    ],
    [
      "system: a string with the subject of a system executor",
      () => system(key("Y"), { system: "true" }),
      null,
    ],
    [
      "system as a string with the subject of a human",
      () => human(key("H"), { system: "true" }),
      null,
    ],
    // `sub` не uuid чи без `sub` — `NULL`, а не помилка приведення, що
    // звалила б увесь запит.
    ["system: a subject that is not a uuid", () => system("not-a-uuid"), null],
    [
      "system: without a subject",
      () => ({ system: true, [ANONYMOUS]: false }),
      null,
    ],
  ]

  it.each(cases)("%s", async (_, claims, expected) => {
    expect(await currentUser(tx, claims())).toBe(
      expected === null ? null : key(expected)
    )
  })
})

// І-ПМ2-7: без `principals` службових гілок немає, хоч таблиця ключів є й
// живий ключ у ній лежить.
describe("current_user_id branches without principals", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }

  beforeAll(async () => {
    const result = await compileRights(policyDomain(profileLayer()))
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    expect(result.model!.project.principals).toBeUndefined()
    const client = await tx.open()
    await deploy(client, result.model!)
    ids.H = await signUp(client)
    ids.M = await serviceUser(client, "machine", undefined)
    ids.kM = await principalKey(client, key("M"))
    ids.Y = await serviceUser(client, "system", undefined)
  }, 120_000)
  afterAll(() => tx.close())

  it.each([
    ["human: an identity of the provider", () => human(key("H")), "H"],
    ["machine: a live permanent key", () => machine(key("M"), key("kM")), null],
    ["system: a system executor", () => system(key("Y")), null],
    [
      "principal_key with the subject of a human",
      () => human(key("H"), { principal_key: key("kM") }),
      null,
    ],
    [
      "system with the subject of a human",
      () => human(key("H"), { system: true }),
      null,
    ],
  ] as [string, () => Claims, string | null][])(
    "%s",
    async (_, claims, expected) => {
      expect(await currentUser(tx, claims())).toBe(
        expected === null ? null : key(expected)
      )
    }
  )
})

// І-ПМ2-7: без «Користувачів» `sub` — id користувача (С8), а службовий
// ключ claims його не пропускає.
describe("current_user_id without users", () => {
  const tx = describeTransaction()
  const subject = randomUUID()

  beforeAll(async () => {
    const result = await compileRights(
      adoptedSourcesDomain(withoutUsers(), profileLayer())
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    expect(result.model!.contracts.users).toBeUndefined()
    const client = await tx.open()
    await deploy(client, result.model!)
  }, 120_000)
  afterAll(() => tx.close())

  it.each([
    ["a subject", {}, subject],
    ["a subject with system", { system: true }, null],
    ["a subject with principal_key", { principal_key: "a".repeat(64) }, null],
  ] as [string, Claims, string | null][])("%s", async (_, extra, expected) => {
    // Від власника: без «Користувачів» `USAGE` схеми `simetra` ролям дає
    // стан застосування, а не розгортання моделі; функція — `SECURITY
    // DEFINER`, тож роль виклику відповіді не змінює.
    const client = tx.client()
    await client.query("SAVEPOINT subject_user")
    try {
      await setLocalSetting(
        client,
        SESSION_CLAIMS_SETTING,
        JSON.stringify({ sub: subject, [ANONYMOUS]: false, ...extra })
      )
      const { rows } = await client.query<{ v: string | null }>(
        "SELECT simetra.current_user_id() AS v"
      )
      expect(rows).toEqual([{ v: expected }])
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT subject_user")
    }
  })
})
