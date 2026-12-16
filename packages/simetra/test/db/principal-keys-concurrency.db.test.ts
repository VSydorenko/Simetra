import { createHash, randomBytes, randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PLATFORM_ROLES, SESSION_CLAIMS_SETTING } from "simetra/model"
import {
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  PROJECT_FILE,
  compileRights,
  policyDomain,
  tenantSelfService,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import {
  claimsFor,
  restoreOwnerRole,
  setLocalSetting,
  superuserClient,
  waitForLock,
  type Refusal,
} from "./connection"
import { taggedModelDatabase } from "./tagged-model-database"
import {
  actorClaims,
  assignmentRow,
  deploy,
  insert,
  principalKey,
  principalsLayer,
  profileLayer,
  serviceUser,
  type Seed,
} from "./rights-seed"

/**
 * Паралельність ключів принципала (спека ключів §5.3): замок рядка
 * `simetra.service_users` серіалізує видачі, вхід і відкликання одного
 * принципала, а актор і споживання ключа входу читаються після замка.
 * Дві сесії бачать лише закомічену модель — окрема база з міткою прогону.
 * Кожен кейс бере власного принципала: закомічений стан одного кейсу не
 * торкається іншого. Друга сесія чекає саме на першу (`pg_blocking_pids`),
 * а оракул — точна відповідь і живі ключі після обох `COMMIT`, а не саме
 * очікування.
 */

const MEMBER = "org_member"
const ASSIGNMENTS = "org_role_assignments"

const PROJECT: Layer = {
  [PROJECT_FILE]: {
    ...profileLayer()[PROJECT_FILE],
    ...principalsLayer()[PROJECT_FILE],
  },
}

const PUT =
  "SELECT simetra.principal_key_put($1, decode($2, 'hex')) ->> 'kind' AS r"
const REVOKE_ALL = "SELECT simetra.principal_key_revoke($1, NULL)::text AS r"
const ENROLL =
  "SELECT simetra.principal_enroll(decode($1, 'hex'), decode($2, 'hex')) ->> 'userId' AS r"

const unauthenticated: Refusal = {
  code: "P0001",
  message: "command.unauthenticated",
}

describe("principal keys: concurrency on the principal lock", () => {
  const db = taggedModelDatabase("principal_keys")
  const ids: Seed = {}
  let first: pg.Client
  let second: pg.Client
  let observer: pg.Client
  let firstPid = 0
  let secondPid = 0

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(tenantSelfService(), PROJECT)
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    await db.create()
    const client = await db.connect()
    try {
      await client.query("BEGIN")
      await deploy(client, result.model!)
      ids.A = randomUUID()
      await insert(client, "organization", { id: ids.A })
      // Носій `fullAccess` A — видавець ключів входу й той, хто відкликає.
      ids.root = await signUp(client)
      const rootMember = randomUUID()
      await insert(client, MEMBER, {
        id: rootMember,
        org_id: ids.A,
        user_id: ids.root,
      })
      await insert(client, ASSIGNMENTS, {
        org_id: ids.A,
        ...assignmentRow(rootMember, { archetype: ORG_ADMIN_ID }),
      })
      await client.query("COMMIT")
    } finally {
      await client.end()
    }
    first = await db.connect()
    second = await db.connect()
    observer = await superuserClient(db.database)
    const pidOf = async (c: pg.Client) =>
      (await c.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
        .rows[0]!.pid
    firstPid = await pidOf(first)
    secondPid = await pidOf(second)
  }, 120_000)

  afterAll(async () => {
    for (const c of [first, second]) {
      await c?.query("ROLLBACK").catch(() => undefined)
      await c?.end()
    }
    await observer?.end()
    await db.drop()
  }, 60_000)

  const hash = () => createHash("sha256").update(randomBytes(32)).digest("hex")

  /**
   * Свіжий принципал-машина рівня A з живим постійним ключем сесії
   * (`serviceUser`), закомічений; `entry` — ще й ключ входу від `root`.
   */
  async function principal(): Promise<{ id: string; entry: string }> {
    const client = await db.connect()
    try {
      await client.query("BEGIN")
      const id = await serviceUser(client, "machine", {
        kind: ORG_KIND_ID,
        scope: ids.A!,
        member: randomUUID(),
      })
      const entry = await principalKey(client, id, {
        kind: "entry",
        issuedBy: ids.root!,
      })
      await client.query("COMMIT")
      return { id, entry }
    } finally {
      await client.end()
    }
  }

  /** Ще один живий постійний ключ принципала від власника; id рядка. */
  async function committedKey(user: string): Promise<string> {
    const client = await db.connect()
    try {
      await client.query("BEGIN")
      const hex = await principalKey(client, user)
      const { rows } = await client.query<{ id: string }>(
        "SELECT id FROM simetra.principal_keys WHERE secret_hash = decode($1, 'hex')",
        [hex]
      )
      await client.query("COMMIT")
      return rows[0]!.id
    } finally {
      await client.end()
    }
  }

  /** Транзакція команди з claims `claims` під роллю команд. */
  const begin = async (
    client: pg.Client,
    claims: Record<string, unknown>,
    isolation = "READ COMMITTED"
  ) => {
    await client.query(`BEGIN ISOLATION LEVEL ${isolation}`)
    await setLocalSetting(
      client,
      SESSION_CLAIMS_SETTING,
      JSON.stringify(claims)
    )
    await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
  }
  const root = () => claimsFor("user", ids.root!)

  const answer = (client: pg.Client, sql: string, params: unknown[]) =>
    client.query<{ r: string | null }>(sql, params).then(
      ({ rows }) => ({ r: rows[0]!.r }),
      (error: unknown) => refusalOf(error)
    )
  const refusalOf = (error: unknown): Refusal => {
    if (!(error instanceof pg.DatabaseError)) throw error
    return {
      code: error.code!,
      message: error.message,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    }
  }

  /**
   * Сесія `first` уже тримає замок; `second` запускає `call` і мусить чекати
   * саме на `first`. Після `COMMIT` першої — відповідь другої, потім її
   * `COMMIT`. Чи друга чекала — частина оракула: без очікування вона
   * відповіла б раніше, ніж `first` закомітила.
   */
  async function contend(call: () => Promise<unknown>) {
    const settled = call()
    let waited: unknown
    let outcome: unknown
    try {
      waited = await Promise.race([
        waitForLock(observer, secondPid).then(async () => {
          const { rows } = await observer.query<{ blockers: number[] }>(
            "SELECT pg_blocking_pids($1) AS blockers",
            [secondPid]
          )
          return rows[0]!.blockers
        }),
        settled.then(() => "answered without waiting"),
      ])
      await first.query("COMMIT")
      outcome = await settled
      await second.query("COMMIT")
    } finally {
      await first.query("ROLLBACK").catch(() => undefined)
      await settled.catch(() => undefined)
      await second.query("ROLLBACK").catch(() => undefined)
    }
    expect(waited).toEqual([firstPid])
    return outcome
  }

  /** Живі ключі принципала: вид і hex хешу, відсортовані. */
  const live = async (user: string) =>
    (
      await observer.query<{ kind: string; hash: string }>(
        "SELECT kind, encode(secret_hash, 'hex') AS hash FROM simetra.principal_keys WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY kind, 2",
        [user]
      )
    ).rows

  // І-ПМ2-11: два входи одним ключем — споживання атомарне після замка,
  // друга сесія бачить ключ спожитим: рівно один постійний ключ.
  it("two concurrent enrollments with one entry key give one permanent key", async () => {
    const p = await principal()
    const [mine, theirs] = [hash(), hash()]
    await begin(first, {})
    expect(await answer(first, ENROLL, [p.entry, mine])).toEqual({ r: p.id })
    await begin(second, {})
    expect(
      await contend(() => answer(second, ENROLL, [p.entry, theirs]))
    ).toEqual({ r: null })
    expect(await live(p.id)).toEqual([{ kind: "permanent", hash: mine }])
  }, 30_000)

  // І-ПМ2-11: відкликання всіх закомічене, поки вхід чекав, — вхід `NULL`,
  // постійного ключа з відкликаного ключа входу немає.
  it("an enrollment waiting behind revoke-all gets nothing", async () => {
    const p = await principal()
    await begin(first, root())
    expect(await answer(first, REVOKE_ALL, [p.id])).toEqual({ r: "" })
    await begin(second, {})
    expect(
      await contend(() => answer(second, ENROLL, [p.entry, hash()]))
    ).toEqual({ r: null })
    expect(await live(p.id)).toEqual([])
  }, 30_000)

  // І-ПМ2-11, зворотний порядок: відкликання всіх, що чекало на вхід, бачить
  // його новий постійний ключ і відкликає й його.
  it("revoke-all waiting behind an enrollment revokes the new permanent key too", async () => {
    const p = await principal()
    await begin(first, {})
    expect(await answer(first, ENROLL, [p.entry, hash()])).toEqual({
      r: p.id,
    })
    await begin(second, root())
    expect(await contend(() => answer(second, REVOKE_ALL, [p.id]))).toEqual({
      r: "",
    })
    expect(await live(p.id)).toEqual([])
  }, 30_000)

  // І-ПМ2-11: нова видача ключа входу відкликає попередній; вхід
  // попереднім, що чекав на неї, — `NULL`, живий лише новий ключ входу.
  it("an enrollment waiting behind a new entry key gets nothing", async () => {
    const p = await principal()
    const next = hash()
    const session = (await live(p.id)).find((k) => k.kind === "permanent")
    await begin(first, root())
    expect(await answer(first, PUT, [p.id, next])).toEqual({ r: "entry" })
    await begin(second, {})
    expect(
      await contend(() => answer(second, ENROLL, [p.entry, hash()]))
    ).toEqual({ r: null })
    expect(await live(p.id)).toEqual([{ kind: "entry", hash: next }, session])
  }, 30_000)

  // Видача/видача: дві самовидачі при одному живому ключі — друга після
  // замка бачить два живі: межа тримається.
  it("two concurrent self-issues keep the limit of two", async () => {
    const p = await principal()
    const own = actorClaims(p.id)
    await begin(first, own)
    expect(await answer(first, PUT, [p.id, hash()])).toEqual({
      r: "permanent",
    })
    await begin(second, own)
    expect(await contend(() => answer(second, PUT, [p.id, hash()]))).toEqual({
      code: "P0001",
      message: "principal.key-limit",
    })
    expect(
      (await live(p.id)).filter((k) => k.kind === "permanent")
    ).toHaveLength(2)
  }, 30_000)

  // Видача/видача: два ключі входу — друга видача після замка відкликає
  // перший: живий лише один ключ входу.
  it("two concurrent entry key issues leave one live entry key", async () => {
    const p = await principal()
    const later = hash()
    await begin(first, root())
    expect(await answer(first, PUT, [p.id, hash()])).toEqual({ r: "entry" })
    await begin(second, root())
    expect(await contend(() => answer(second, PUT, [p.id, later]))).toEqual({
      r: "entry",
    })
    expect((await live(p.id)).filter((k) => k.kind === "entry")).toEqual([
      { kind: "entry", hash: later },
    ])
  }, 30_000)

  // І-ПМ2-14: самовидача, що чекала на відкликання всіх, після замка бачить
  // свою сесію мертвою — `command.unauthenticated`, живого ключа немає.
  it("a self-issue waiting behind revoke-all is unauthenticated", async () => {
    const p = await principal()
    await begin(first, root())
    expect(await answer(first, REVOKE_ALL, [p.id])).toEqual({ r: "" })
    await begin(second, actorClaims(p.id))
    expect(await contend(() => answer(second, PUT, [p.id, hash()]))).toEqual(
      unauthenticated
    )
    expect(await live(p.id)).toEqual([])
  }, 30_000)

  // І-ПМ2-14: те саме за перев'язки входом — ключ сесії відкликано, живий
  // лише постійний ключ входу.
  it("a self-issue waiting behind an enrollment is unauthenticated", async () => {
    const p = await principal()
    const rebound = hash()
    await begin(first, {})
    expect(await answer(first, ENROLL, [p.entry, rebound])).toEqual({
      r: p.id,
    })
    await begin(second, actorClaims(p.id))
    expect(await contend(() => answer(second, PUT, [p.id, hash()]))).toEqual(
      unauthenticated
    )
    expect(await live(p.id)).toEqual([{ kind: "permanent", hash: rebound }])
  }, 30_000)

  // І-ПМ2-14, відкликання: актор після замка. Сам принципал відкликає свій
  // інший постійний ключ, поки відкликання всіх тримає замок: після замка
  // його сесія мертва — `command.unauthenticated`, а не тиха відповідь.
  it("a principal's own revoke waiting behind revoke-all is unauthenticated", async () => {
    const p = await principal()
    const other = await committedKey(p.id)
    await begin(first, root())
    expect(await answer(first, REVOKE_ALL, [p.id])).toEqual({ r: "" })
    await begin(second, actorClaims(p.id))
    expect(
      await contend(() =>
        answer(
          second,
          "SELECT simetra.principal_key_revoke($1, $2)::text AS r",
          [p.id, other]
        )
      )
    ).toEqual(unauthenticated)
    expect(await live(p.id)).toEqual([])
  }, 30_000)

  // І-ПМ2-14, зворотний порядок: відкликання всіх, що чекало на видачу
  // (самовидачу чи ключ входу), відкликає й виданий ключ.
  it.each([
    ["a self-issue", (id: string) => actorClaims(id), "permanent"],
    ["an entry key issue", () => claimsFor("user", ids.root!), "entry"],
  ] as const)(
    "revoke-all waiting behind %s leaves no live key",
    async (_, issuer, kind) => {
      const p = await principal()
      await begin(first, issuer(p.id))
      expect(await answer(first, PUT, [p.id, hash()])).toEqual({ r: kind })
      await begin(second, root())
      expect(await contend(() => answer(second, REVOKE_ALL, [p.id]))).toEqual({
        r: "",
      })
      expect(await live(p.id)).toEqual([])
    },
    30_000
  )

  // Замок серіалізує ключі лише в `READ COMMITTED`: після очікування
  // наступний оператор бачить закомічене. У `REPEATABLE READ` знімок
  // фіксований, тож писарі ключів відмовляють до замка; та сама функція в
  // `READ COMMITTED` проходить.
  it.each<
    [
      string,
      (
        id: string,
        entry: string
      ) => [string, unknown[], Record<string, unknown>],
    ]
  >([
    ["principal_key_put", (id) => [PUT, [id, hash()], root()]],
    ["principal_key_revoke", (id) => [REVOKE_ALL, [id], root()]],
    ["principal_enroll", (_, entry) => [ENROLL, [entry, hash()], {}]],
  ])(
    "%s refuses outside READ COMMITTED",
    async (_, call) => {
      const p = await principal()
      const [sql, params, claims] = call(p.id, p.entry)
      try {
        await begin(first, claims, "REPEATABLE READ")
        expect(await answer(first, sql, params)).toEqual({
          code: "0A000",
          message: "principal-key.isolation",
        })
        await first.query("ROLLBACK")
        await begin(first, claims)
        expect(await answer(first, sql, params)).not.toHaveProperty("code")
      } finally {
        await first.query("ROLLBACK").catch(() => undefined)
      }
    },
    30_000
  )

  // Ролі застосунку рядка `simetra.service_users` не бачать і не замикають
  // (спека ключів §5.3): відкрита транзакція принципала, навіть із замком
  // його рядка «Користувачів», відкликання всіх не блокує. `lock_timeout`
  // перетворює блокування на відмову, а не на зависання.
  it("an open transaction of the principal does not block revoke-all", async () => {
    const p = await principal()
    let outcome: unknown
    try {
      await begin(first, actorClaims(p.id))
      expect(
        (await first.query("SELECT simetra.current_user_id()::text AS v")).rows
      ).toEqual([{ v: p.id }])
      // Найсильніший замок рядка принципала — від власника в тій самій
      // транзакції: його ролі принципал узяти не може.
      await restoreOwnerRole(first)
      await first.query("SELECT 1 FROM public.users WHERE id = $1 FOR UPDATE", [
        p.id,
      ])
      await first.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
      await begin(second, root())
      await second.query("SET LOCAL lock_timeout = '5s'")
      outcome = await answer(second, REVOKE_ALL, [p.id])
      await second.query("COMMIT")
      // Наступний оператор відкритої транзакції бачить відкликання.
      expect(
        (await first.query("SELECT simetra.current_user_id()::text AS v")).rows
      ).toEqual([{ v: null }])
    } finally {
      await second.query("ROLLBACK").catch(() => undefined)
      await first.query("ROLLBACK").catch(() => undefined)
    }
    expect(outcome).toEqual({ r: "" })
    expect(await live(p.id)).toEqual([])
  }, 30_000)
})
