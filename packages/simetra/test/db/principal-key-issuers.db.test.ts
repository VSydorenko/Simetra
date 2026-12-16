import { createHash, randomBytes, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { SESSION_CLAIMS_SETTING } from "simetra/model"
import {
  GLOBAL_ADMIN_ID,
  GLOBAL_FULL_ID,
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  PROJECT_FILE,
  ROLE_FILE,
  TENANT_ADMIN_ID,
  adoptedSourcesDomain,
  compileRights,
  grant,
  objects,
  policyDomain,
  role,
  tenantSelfService,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import {
  claimsFor,
  commandAs,
  commandSteps,
  setLocalSetting,
  type Refusal,
} from "./connection"
import {
  actorClaims,
  assignmentRow,
  deploy,
  describeTransaction,
  inMaintenance,
  insert,
  principalKey,
  principalsLayer,
  profileLayer,
  serviceUser,
  type Seed,
} from "./rights-seed"

/**
 * Матриця суду ключів принципала в базі (спека ключів §5.3): видавець ключа
 * входу — і на видачі (`principal_key_put`, права початку
 * транзакції), і на вході (`principal_enroll`, живий суд видавця рядка
 * ключа входу); відкликання й журнал іншим актором; межа двох
 * живих постійних ключів самовидачі. Прямий виклик під роллю команд, як
 * сирий SQL повз фазу T3: суд робить сама функція `SECURITY DEFINER`.
 * Ключ входу для суду входу засіває власник з `issued_by` = видавець кейсу:
 * інакше відмова видачі сховала б знятий суд входу. Кожен рядок матриці
 * стоїть поруч з контрольним успіхом носія рівня.
 */

const MEMBER = "org_member"
const ASSIGNMENTS = "org_role_assignments"
const ORG_ROLES = "org_roles"
const GLOBAL_ASSIGNMENTS = "global_role_assignments"

/**
 * Глобальні ролі поверх самообслуговування: `GlobalFull` — носій `fullAccess`
 * глобального рівня, `GlobalAdmin` — `administerRights` глобальних
 * призначень без `fullAccess`. `TenantAdmin` самообслуговування —
 * `administerRights` рівня `org` без `fullAccess`.
 */
const GLOBAL_ROLES: Layer = {
  [ROLE_FILE("GlobalFull")]: role(GLOBAL_FULL_ID, "GlobalFull", "global", {
    fullAccess: true,
  }),
  [ROLE_FILE("GlobalAdmin")]: role(GLOBAL_ADMIN_ID, "GlobalAdmin", "global", {
    fullAccess: false,
    grants: [
      grant(
        objects(["Catalog", "GlobalRoleAssignments"]),
        ["read", "administerRights"],
        "any"
      ),
    ],
  }),
}

const PROJECT: Layer = {
  [PROJECT_FILE]: {
    ...profileLayer()[PROJECT_FILE],
    ...principalsLayer()[PROJECT_FILE],
  },
}

const noRight: Refusal = {
  code: "42501",
  message: "command.forbidden",
  detail: "no-right",
}

describe("principal key judgement matrix", () => {
  const tx = describeTransaction()
  const ids: Seed = {}

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(tenantSelfService(), GLOBAL_ROLES, PROJECT)
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    for (const org of ["A", "B"]) {
      ids[org] = randomUUID()
      await insert(client, "organization", { id: ids[org] })
    }
    /** Учасник `org` з користувачем `user` і призначенням `assignment`. */
    const member = async (
      user: string,
      org: string,
      assignment: Parameters<typeof assignmentRow>[1]
    ) => {
      const id = randomUUID()
      await insert(client, MEMBER, {
        id,
        org_id: ids[org],
        user_id: ids[user],
      })
      await insert(client, ASSIGNMENTS, {
        org_id: ids[org],
        ...assignmentRow(id, assignment),
      })
    }
    for (const user of [
      "root",
      "rootB",
      "admin",
      "adminB",
      "custom",
      "marked",
      "lapsed",
      "gFull",
      "gAdmin",
      "stranger",
    ])
      ids[user] = await signUp(client)
    // Носії `fullAccess` A і B; адміністратори прав без `fullAccess`.
    await member("root", "A", { archetype: ORG_ADMIN_ID })
    await member("rootB", "B", { archetype: ORG_ADMIN_ID })
    await member("admin", "A", { archetype: TENANT_ADMIN_ID })
    await member("adminB", "B", { archetype: TENANT_ADMIN_ID })
    // Кастомна роль на архетипі з `fullAccess` носія не дає: носій —
    // призначення самого архетипу.
    ids.customRole = randomUUID()
    await insert(client, ORG_ROLES, {
      id: ids.customRole,
      org_id: ids.A,
      archetype: ORG_ADMIN_ID,
    })
    await member("custom", "A", { customRole: ids.customRole })
    // Неактивне призначення: позначене на видалення.
    await member("marked", "A", { archetype: ORG_ADMIN_ID, deletionMark: true })
    // Носій A, якого згодом зроблено недійсним (лише суд входу: його сесія
    // вже не дає актора — це `command.unauthenticated` задачі T3).
    await member("lapsed", "A", { archetype: ORG_ADMIN_ID })
    for (const [user, archetype] of [
      ["gFull", GLOBAL_FULL_ID],
      ["gAdmin", GLOBAL_ADMIN_ID],
    ] as const)
      await insert(
        client,
        GLOBAL_ASSIGNMENTS,
        assignmentRow(ids[user]!, { archetype })
      )
    // Службові носії `OrgAdmin` A: системний виконавець і машина з фактом
    // рівня A; системні виконавці з фактом іншого рівня (скоуп B,
    // глобальний) і без рядка `simetra.service_users`. Членство в A не свого
    // рівня досяжне лише в обхід тригерів — засів у режимі обслуговування.
    for (const [key, kind, level] of [
      ["SA", "system", "A"],
      ["MA", "machine", "A"],
      ["SB", "system", "B"],
      ["SG", "system", "global"],
      ["SN", "system", undefined],
    ] as const) {
      const memberId = randomUUID()
      ids[key] = await serviceUser(
        client,
        kind,
        level === "global" || level === undefined
          ? level
          : { kind: ORG_KIND_ID, scope: ids[level]!, member: memberId }
      )
      await inMaintenance(client, () =>
        client.query(
          `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
          [memberId, ids.A, ids[key]]
        )
      )
      await insert(client, ASSIGNMENTS, {
        org_id: ids.A,
        ...assignmentRow(memberId, { archetype: ORG_ADMIN_ID }),
      })
    }
    // `GlobalFull` системному виконавцю глобального рівня (видавець
    // глобального принципала) і рівня A (не видавець: рядок факту — A).
    for (const key of ["SG", "SA"])
      await insert(
        client,
        GLOBAL_ASSIGNMENTS,
        assignmentRow(ids[key]!, { archetype: GLOBAL_FULL_ID })
      )
    // Принципали: P і Q — машини рівня A, PG — машина глобального рівня, N —
    // машина без рядка `simetra.service_users`.
    for (const key of ["P", "Q"])
      ids[key] = await serviceUser(client, "machine", {
        kind: ORG_KIND_ID,
        scope: ids.A!,
        member: randomUUID(),
      })
    ids.PG = await serviceUser(client, "machine", "global")
    ids.N = await serviceUser(client, "machine", undefined)
    await inMaintenance(client, () =>
      client.query("UPDATE public.users SET invalid = true WHERE id = $1", [
        ids.lapsed,
      ])
    )
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  const hash = () => createHash("sha256").update(randomBytes(32)).digest("hex")
  const claimsOf = (actor: string) =>
    actor === "stranger" || !(actor in ids)
      ? claimsFor("user", ids[actor] ?? randomUUID())
      : actorClaims(ids[actor]!)

  const put = (actor: string, principal: string) =>
    commandAs(
      tx.client(),
      claimsOf(actor),
      undefined,
      "SELECT simetra.principal_key_put($1, decode($2, 'hex')) ->> 'kind' AS v",
      { params: [ids[principal], hash()] }
    )

  /**
   * Вхід ключем входу, який засіяв власник від імені `issuer`: функція бере
   * видавця з рядка ключа й судить його живим станом.
   */
  const enroll = async (issuer: string, principal: string) => {
    const client = tx.client()
    await client.query("SAVEPOINT enroll_case")
    try {
      const entry = await principalKey(client, ids[principal]!, {
        kind: "entry",
        issuedBy: ids[issuer]!,
      })
      return await commandAs(
        client,
        {},
        undefined,
        "SELECT simetra.principal_enroll(decode($1, 'hex'), decode($2, 'hex')) ->> 'userId' AS v",
        { params: [entry, hash()] }
      )
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT enroll_case")
    }
  }

  // Видавець ключа входу — дієвий носій `fullAccess` рівня
  // принципала за політикою `keyIssuer`. Та сама матриця на видачі (права
  // початку транзакції) і на вході (живий суд видавця): носій іншого скоупу
  // чи глобального рівня, адміністратор без `fullAccess`, кастомна роль на
  // архетипі з `fullAccess`, неактивне призначення, носій `machine` і
  // службовий без рядка `simetra.service_users` свого рівня (досяжний лише
  // в обхід тригерів) видавцями не є; носій `system` з рядком рівня — є.
  describe.each([
    ["a full-access holder of A", "root", true],
    ["a system executor holding full access at A", "SA", true],
    ["a full-access holder of another scope", "rootB", false],
    ["a full-access holder of the global level", "gFull", false],
    ["a rights administrator of A without full access", "admin", false],
    ["a custom role of A on a full-access archetype", "custom", false],
    ["a deletion-marked full-access assignment of A", "marked", false],
    ["a machine holding full access at A", "MA", false],
    ["a system executor with a service_users row of scope B", "SB", false],
    ["a system executor with a global service_users row", "SG", false],
    ["a system executor without a service_users row", "SN", false],
  ] as const)("issuer: %s", (_, issuer, admitted) => {
    it("issues an entry key to a machine of A only when admitted", async () => {
      expect(await put(issuer, "P")).toEqual(
        admitted ? { rows: [{ v: "entry" }] } : noRight
      )
    })

    it("lets an entry key it issued enroll only when admitted", async () => {
      expect(await enroll(issuer, "P")).toEqual({
        rows: [{ v: admitted ? ids.P : null }],
      })
    })
  })

  // Глобальний принципал: носій глобального рівня — видавець, носій скоупу —
  // ні. Рука рівня береться з рядка `simetra.service_users`, а не з
  // будь-якого рівня актора.
  it.each([
    ["a full-access holder of the global level", "gFull", true],
    ["a full-access holder of A", "root", false],
    ["a global system executor holding GlobalFull", "SG", true],
    ["a system executor of A holding GlobalFull", "SA", false],
  ] as const)(
    "issuer of a global principal: %s",
    async (_, issuer, admitted) => {
      expect(await put(issuer, "PG")).toEqual(
        admitted ? { rows: [{ v: "entry" }] } : noRight
      )
      expect(await enroll(issuer, "PG")).toEqual({
        rows: [{ v: admitted ? ids.PG : null }],
      })
    }
  )

  // Видавець, що втратив дійсність після видачі: вхід судить живий стан.
  it("refuses an enrollment whose issuer became invalid after the issue", async () => {
    expect(await enroll("lapsed", "P")).toEqual({ rows: [{ v: null }] })
  })

  // Принципал без рядка `simetra.service_users` — `no-right` від носія
  // `fullAccess` і від адміністратора прав.
  it("refuses every key function for a principal without a service_users row", async () => {
    expect(await put("root", "N")).toEqual(noRight)
    for (const actor of ["root", "admin"]) {
      expect(await revoke(actor, "N")).toEqual(noRight)
      expect(await keysOf(actor, "N")).toEqual(noRight)
    }
  })

  const revoke = (actor: string, principal: string) =>
    commandAs(
      tx.client(),
      claimsOf(actor),
      undefined,
      "SELECT simetra.principal_key_revoke($1, NULL)::text AS v",
      { params: [ids[principal]] }
    )
  const keysOf = (actor: string, principal: string) =>
    commandAs(
      tx.client(),
      claimsOf(actor),
      undefined,
      "SELECT count(*)::int AS v FROM simetra.principal_keys_of($1)",
      { params: [ids[principal]] }
    )

  // Інший актор відкликає й читає ключі лише з `administerRights`
  // рівня принципала (рівень — з рядка `simetra.service_users`): актор без
  // права, адміністратор іншого скоупу й глобального рівня для принципала
  // рівня скоупу — `no-right`; адміністратор рівня — успіх.
  it.each([
    ["an actor without rights", "stranger", "P", false],
    ["a rights administrator of another scope", "adminB", "P", false],
    ["a global rights administrator, a principal of A", "gAdmin", "P", false],
    ["a rights administrator of A", "admin", "P", true],
    ["a global rights administrator, a global principal", "gAdmin", "PG", true],
    ["a rights administrator of A, a global principal", "admin", "PG", false],
  ] as const)(
    "revocation and the key journal: %s",
    async (_, actor, principal, admitted) => {
      // Журнал кожного принципала засіву має рівно один ключ — постійний
      // ключ сесії від `serviceUser`.
      expect(await keysOf(actor, principal)).toEqual(
        admitted ? { rows: [{ v: 1 }] } : noRight
      )
      expect(await revoke(actor, principal)).toEqual(
        admitted ? { rows: [{ v: "" }] } : noRight
      )
    }
  )

  // Відкликання й журнал знімка прав не знімають, а судять функціями фактів:
  // під чужим заголовком знімка транзакції диспетчер фактів дає порожньо, тож
  // `administerRights` хибне (спека ключів §5.3). Єдина різниця з рядком
  // матриці, де `admin` проходить, — знімок `rights` носія `root`, який зняла
  // видача ключа входу раніше в тій самій транзакції.
  it.each([
    [
      "the key journal",
      "SELECT count(*)::int AS v FROM simetra.principal_keys_of($1)",
    ],
    ["revocation", "SELECT simetra.principal_key_revoke($1, NULL)::text AS v"],
  ] as const)(
    "%s under another actor's snapshot header — no-right",
    async (_, sql) => {
      const outcome = await commandSteps(tx.client(), claimsOf("root"), [
        {
          sql: "SELECT simetra.principal_key_put($1, decode($2, 'hex')) ->> 'kind' AS v",
          params: [ids.P, hash()],
        },
        {
          check: (client) =>
            setLocalSetting(
              client,
              SESSION_CLAIMS_SETTING,
              JSON.stringify(claimsOf("admin"))
            ),
        },
        { sql, params: [ids.P] },
      ])
      expect(outcome.completed[0]).toEqual({
        rows: [{ v: "entry" }],
        rowCount: 1,
      })
      expect(outcome.refusal).toEqual(noRight)
    }
  )

  // Межа двох живих постійних ключів самовидачі (спека ключів §5.3): ключ
  // сесії й ще один живий — третій `principal.key-limit`; сплилі й
  // відкликані ключі межі не займають.
  it.each([
    [
      "refuses a third live permanent key",
      [{}],
      { code: "P0001", message: "principal.key-limit" },
    ],
    [
      "issues a new one beside two expired permanent keys",
      [{ expiresIn: "-1 hour" }, { expiresIn: "-1 hour" }],
      { rows: [{ v: "permanent" }] },
    ],
    [
      "issues a new one beside two revoked permanent keys",
      [{ revoked: true }, { revoked: true }],
      { rows: [{ v: "permanent" }] },
    ],
  ] as const)("self-issue: %s", async (_, others, expected) => {
    const client = tx.client()
    await client.query("SAVEPOINT limit_case")
    try {
      for (const row of others) await principalKey(client, ids.Q!, row)
      expect(
        await commandAs(
          client,
          actorClaims(ids.Q!),
          undefined,
          "SELECT simetra.principal_key_put($1, decode($2, 'hex')) ->> 'kind' AS v",
          { params: [ids.Q, hash()] }
        )
      ).toEqual(expected)
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT limit_case")
    }
  })
})

/**
 * Неактивне членство (рядок матриці видавців): довідник членства платформи
 * поля активності не має, тож активність членства є лише в прийнятому
 * джерелі (`active` джерела `members`). Носій `OrgAdmin` A з неактивним
 * рядком джерела видавцем не є ні на видачі, ні на вході; той самий носій з
 * активним рядком — є.
 */
describe("principal key issuers through an adopted membership source", () => {
  const tx = describeTransaction()
  const ids: Seed = {}

  beforeAll(async () => {
    const result = await compileRights(adoptedSourcesDomain(PROJECT))
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    ids.A = randomUUID()
    await insert(client, "organization", { id: ids.A })
    for (const [user, active] of [
      ["active", true],
      ["inactive", false],
    ] as const) {
      ids[user] = await signUp(client)
      const row = randomUUID()
      await insert(client, "membership", {
        id: row,
        org_id: ids.A,
        user_id: ids[user],
        is_active: active,
      })
      await insert(client, ASSIGNMENTS, {
        org_id: ids.A,
        ...assignmentRow(row, { archetype: ORG_ADMIN_ID }),
      })
    }
    ids.P = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: ids.A,
      member: randomUUID(),
    })
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  const hash = () => createHash("sha256").update(randomBytes(32)).digest("hex")

  it.each([
    ["an active membership row", "active", true],
    ["an inactive membership row", "inactive", false],
  ] as const)(
    "a full-access holder of A with %s",
    async (_, issuer, admitted) => {
      const client = tx.client()
      expect(
        await commandAs(
          client,
          claimsFor("user", ids[issuer]!),
          undefined,
          "SELECT simetra.principal_key_put($1, decode($2, 'hex')) ->> 'kind' AS v",
          { params: [ids.P, hash()] }
        )
      ).toEqual(admitted ? { rows: [{ v: "entry" }] } : noRight)
      await client.query("SAVEPOINT enroll_case")
      try {
        const entry = await principalKey(client, ids.P!, {
          kind: "entry",
          issuedBy: ids[issuer]!,
        })
        expect(
          await commandAs(
            client,
            {},
            undefined,
            "SELECT simetra.principal_enroll(decode($1, 'hex'), decode($2, 'hex')) ->> 'userId' AS v",
            { params: [entry, hash()] }
          )
        ).toEqual({ rows: [{ v: admitted ? ids.P : null }] })
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT enroll_case")
      }
    }
  )
})
