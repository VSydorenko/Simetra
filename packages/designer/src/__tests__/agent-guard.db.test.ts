import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  CommandFailure,
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
  type Operation,
  type SessionClaims,
} from "simetra/model"
import {
  createAgentToolCatalog,
  fromPgPool,
  type AgentToolCatalog,
} from "simetra/server"
import {
  COMMENT_COUNTER_FILE,
  COUNT_COMMENT_SQL_FILE,
  ORG_SCOPE_KIND,
  PROJECT_FILE,
  ROLE_FILE,
  TASK_FILE,
  catalog,
  grant,
  objects,
  policyDomain,
  refAttribute,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  SCOPE_FUNCTIONS_FILE,
  acceptDebt,
  uuid,
} from "../../../simetra/src/compiler/__tests__/helpers"
import { pinnedSettingsClause } from "../../../simetra/src/compiler/sql/head-settings"
import { profileLayer } from "../../../simetra/test/support"
import {
  setLocalSetting,
  testRoleFor,
} from "../../../simetra/test/db/connection"
import {
  committed,
  seedMember,
  seedUnderMaintenance,
  sessionOf,
} from "./support/db"
import {
  heldLogin,
  heldTarget,
  runtime,
  type Env,
} from "./tenant-creation.support"

/**
 * Запобіжник агента (`docs/architecture/application-sql.md` «Голови», ADR-0208)
 * через вхід агента: сесія з claim `act` не змінює об'єкта, чий обробник
 * читає прийняту таблицю, а людина змінює його, як і без запобіжника. DB-рівень:
 * порядок тригерів, оператор за нуля рядків і каскад вирішує Postgres.
 */

interface ObjectRef {
  kind: string
  name: string
}

const WRITER = uuid(9800)
const TEAM_ID = uuid(9801)
const ref = (kind: string, name: string): ObjectRef => ({ kind, name })
const TASK = ref("Document", "Task")
const SLIP = ref("Document", "Slip")
const MEMO = ref("Document", "Memo")
const COMMENT = ref("Catalog", "TaskComment")
const HOLDER = ref("Catalog", "Holder")
const LEAF = ref("Catalog", "Leaf")
const DATE = "2026-04-01T10:00:00+00:00"

const field = (id: number, name: string, type: string, rest = {}) => ({
  id: uuid(id),
  name,
  physicalName: name,
  type,
  ...rest,
})
const text = (id: number, name: string, rest = {}) =>
  field(id, name, "String", { length: 200, ...rest })

/** Прийнята таблиця без скоупу під RLS. */
const adopted = (id: number, name: string, columns: object[]) => ({
  id: uuid(id),
  kind: "CustomTable",
  name,
  physicalName: name.toLowerCase(),
  kindLabel: name.toLowerCase(),
  scope: "none",
  rowLevelSecurity: "enabled",
  columns: [field(id + 1, "id", "UUID", { notNull: true }), ...columns],
  primaryKey: { name: `${name.toLowerCase()}_pkey`, columns: ["id"] },
})

/** Довідник з режимом обробника й полем, яке обробник змінює. */
const plain = (id: number, name: string, rest = {}) =>
  catalog(uuid(id), name, name.toLowerCase(), {
    numbering: { autonumber: false },
    attributes: [text(id + 1, "mode"), text(id + 2, "note")],
    ...rest,
  })

const subscription = (
  id: number,
  physicalName: string,
  event: string,
  source: ObjectRef,
  handler: string,
  rest = {}
): Layer => ({
  [`event-subscriptions/Sub${id}/Sub${id}.meta.json`]: {
    id: uuid(id),
    kind: "EventSubscription",
    name: `Sub${id}`,
    physicalName,
    sources: [source],
    event,
    handler: { schema: "public", name: handler },
    ...rest,
  },
})

/** Документ `name` і регістр його рухів `<name>Moves`. */
const documentWithRegister = (id: number, name: string): Layer => {
  const table = name.toLowerCase()
  const register = ref("AccumulationRegister", `${name}Moves`)
  return {
    [`documents/${name}/${name}.meta.json`]: {
      id: uuid(id),
      kind: "Document",
      name,
      physicalName: table,
      kindLabel: table,
      scope: "org",
      numbering: { autonumber: false },
      attributes: [field(id + 1, "qty", "Integer")],
      registerMovements: [register],
      posting: { movements: [] },
    },
    [`accumulation-registers/${register.name}/${register.name}.meta.json`]: {
      id: uuid(id + 2),
      kind: "AccumulationRegister",
      name: register.name,
      physicalName: `${table}_moves`,
      kindLabel: `${table}_moves`,
      scope: "org",
      registerType: "Balance",
      recorderTypes: [ref("Document", name)],
      resources: [field(id + 3, "qty", "Integer")],
    },
  }
}

/** Документ `Fact` і регістр відомостей `FactNotes`, підлеглий йому. */
const documentWithNotes: Layer = {
  "documents/Fact/Fact.meta.json": {
    id: uuid(9885),
    kind: "Document",
    name: "Fact",
    physicalName: "fact",
    kindLabel: "fact",
    scope: "org",
    numbering: { autonumber: false },
    attributes: [text(9886, "note")],
    registerMovements: [ref("InformationRegister", "FactNotes")],
    posting: {
      movements: [
        {
          register: ref("InformationRegister", "FactNotes"),
          source: "document",
          fields: { note: "doc.note" },
        },
      ],
    },
  },
  "information-registers/FactNotes/FactNotes.meta.json": {
    id: uuid(9887),
    kind: "InformationRegister",
    name: "FactNotes",
    physicalName: "fact_notes",
    kindLabel: "fact_notes",
    scope: "org",
    writeMode: "RecorderSubordinate",
    recorderTypes: [ref("Document", "Fact")],
    resources: [text(9888, "note")],
  },
}

const WRITTEN = ["Parcel", "Shelf", "Early", "Late", "Gate", "Holder", "Box"]
const ON_NOTE = { whenChanged: ["note"] }

const layer: Layer = {
  [PROJECT_FILE]: {
    scopeKinds: [
      ORG_SCOPE_KIND,
      {
        id: TEAM_ID,
        name: "team",
        physicalName: "team_id",
        root: { object: ref("Catalog", "Team") },
        // Дослівна функція множини читає прийняту таблицю
        setFunction: { schema: "public", name: "team_ids" },
        onRootDelete: "cascade",
      },
    ],
  },
  "custom-tables/Vault/Vault.meta.json": adopted(9810, "Vault", [
    text(9812, "secret"),
  ]),
  "custom-tables/Hollow/Hollow.meta.json": adopted(9815, "Hollow", []),
  "custom-tables/Seat/Seat.meta.json": adopted(9820, "Seat", [
    field(9822, "team", "UUID"),
    field(9823, "person", "UUID"),
  ]),
  [COMMENT_COUNTER_FILE]: { rowLevelSecurity: "enabled" },
  [TASK_FILE]: { numbering: { autonumber: false } },
  "catalogs/Team/Team.meta.json": plain(9830, "Team", { scope: "team" }),
  "catalogs/Crate/Crate.meta.json": plain(9835, "Crate", { scope: "team" }),
  "catalogs/Parcel/Parcel.meta.json": plain(9840, "Parcel"),
  "catalogs/Shelf/Shelf.meta.json": plain(9845, "Shelf"),
  "catalogs/Early/Early.meta.json": plain(9850, "Early"),
  "catalogs/Late/Late.meta.json": plain(9855, "Late"),
  "catalogs/Gate/Gate.meta.json": plain(9860, "Gate"),
  // Обов'язкове посилання на прийняту таблицю без скоупу, без обробника
  "catalogs/Box/Box.meta.json": plain(9865, "Box", {
    attributes: [
      text(9866, "note"),
      {
        ...refAttribute(9867, "vault", "vault_id", ref("CustomTable", "Vault")),
        required: true,
      },
    ],
  }),
  ...documentWithRegister(9870, "Slip"),
  ...documentWithRegister(9880, "Memo"),
  // Регістр, підлеглий реєстратору: його пише лише проведення, а читання
  // рантайму він не має
  ...documentWithNotes,
  // Підлеглий довідник з обробником: позначка власника доходить до нього
  "catalogs/Holder/Holder.meta.json": plain(9890, "Holder"),
  "catalogs/Leaf/Leaf.meta.json": plain(9893, "Leaf", {
    owners: objects(["Catalog", "Holder"]),
    ownership: ["assignee"],
    attributes: [
      refAttribute(
        9894,
        "assignee",
        "assignee_id",
        ref("Catalog", "OrgMember")
      ),
    ],
  }),
  // Ім'я `a_…` — раніше за ім'я запобіжника: рядковий запобіжник ішов би після
  // обробника, і відповів би сам обробник
  ...subscription(
    9901,
    "a_fill",
    "beforeWrite",
    ref("Catalog", "Parcel"),
    "fill"
  ),
  ...subscription(
    9902,
    "z_empty",
    "beforeWrite",
    ref("Catalog", "Shelf"),
    "empty"
  ),
  // Обробник, що діє лише на зміну `note`: за неї він спрацьовує сам чи слідом
  // за чужим обробником, який її змінив. Умова запобіжника зміни не читає, тож
  // він відмовляє в обох випадках. Форми тригера (рядок чи оператор) ці кейси
  // не розрізняють: її доводять власна відмова обробника й нуль рядків
  ...subscription(
    9903,
    "a_revert",
    "beforeWrite",
    ref("Catalog", "Early"),
    "revert",
    ON_NOTE
  ),
  ...subscription(
    9904,
    "y_touch",
    "beforeWrite",
    ref("Catalog", "Late"),
    "touch"
  ),
  ...subscription(
    9905,
    "z_revert",
    "beforeWrite",
    ref("Catalog", "Late"),
    "revert",
    ON_NOTE
  ),
  ...subscription(
    9906,
    "a_gone",
    "beforeDelete",
    ref("Catalog", "Crate"),
    "gone"
  ),
  ...subscription(
    9907,
    "a_scope",
    "beforeWrite",
    ref("Catalog", "Gate"),
    "scope_count"
  ),
  ...subscription(
    9908,
    "a_slip",
    "onDelete",
    ref("AccumulationRegister", "SlipMoves"),
    "gone"
  ),
  ...subscription(
    9909,
    "a_memo",
    "onWrite",
    ref("AccumulationRegister", "MemoMoves"),
    "look"
  ),
  ...subscription(
    9910,
    "a_notes",
    "onWrite",
    ref("InformationRegister", "FactNotes"),
    "look"
  ),
  ...subscription(9911, "a_leaf", "beforeWrite", LEAF, "look"),
  [ROLE_FILE("ProbeWriter")]: role(
    WRITER,
    "ProbeWriter",
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(
            ...WRITTEN.map((name): [string, string] => ["Catalog", name]),
            ["Document", "Task"]
          ),
          ["read", "create", "update", "markDeletion"],
          "any"
        ),
        // Лише власні: на рядок іншого виконавця права немає
        grant(
          objects(["Catalog", "Leaf"]),
          ["read", "create", "update", "markDeletion"],
          "own"
        ),
        // Виконавець задачі мусить бути видимий
        grant(objects(["Catalog", "OrgMember"]), ["read"], "any"),
        grant(
          objects(
            ["Document", "Slip"],
            ["Document", "Memo"],
            ["Document", "Fact"]
          ),
          ["read", "create", "update", "post"],
          "any"
        ),
      ],
    }
  ),
}

const handler = (name: string, body: string, result = "NEW") =>
  `CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $f$ DECLARE v text; BEGIN ${body} RETURN ${result}; END $f$;`
const VAULT = "SELECT max(x.secret) INTO v FROM public.vault x;"
const HANDLERS = [
  handler(
    "fill",
    `${VAULT} IF NEW.mode = 'stop' AND v IS NOT NULL THEN RAISE EXCEPTION 'stop'; END IF;`
  ),
  handler(
    "empty",
    "IF EXISTS (SELECT 1 FROM public.hollow) THEN RAISE EXCEPTION 'not empty'; END IF;"
  ),
  handler(
    "revert",
    `${VAULT} IF TG_OP = 'UPDATE' AND v IS NULL THEN NEW.note := OLD.note; END IF;`
  ),
  handler("touch", "IF TG_OP = 'UPDATE' THEN NEW.note := 'touched'; END IF;"),
  handler("gone", VAULT, "OLD"),
  handler("look", VAULT),
  handler(
    "scope_count",
    `SELECT count(*)::text INTO v FROM simetra.rights_scope_set('${TEAM_ID}'::uuid); NEW.note := v;`
  ),
].join("\n")

const ROLES = ["simetra_anon", "simetra_command", "simetra_user"].join(", ")
/** Політика автора відкриває все кожній ролі: рядка вона не тримає. */
const open = (table: string, rights = "SELECT, INSERT, UPDATE, DELETE") =>
  `CREATE POLICY ${table}_open ON public.${table} AS PERMISSIVE FOR ALL TO ${ROLES} USING (true) WITH CHECK (true);\n` +
  `GRANT ${rights} ON TABLE public.${table} TO ${ROLES};\n`

/** Рухи документа; без кількості рухів немає. */
const movements = (name: string) => `-- @movements ${name}Moves
SELECT d.date, 'Receipt', d.qty FROM public.${name.toLowerCase()} d WHERE d.id = p_document_id AND d.qty IS NOT NULL ORDER BY 1
-- @end
`

const files = () => {
  const out = policyDomain(profileLayer(), layer)
  out.set(
    "sql/public/adopted.sql",
    // `seat` — джерело фактів прав: команда його не пише
    open("vault") + open("hollow") + open("seat", "SELECT")
  )
  out.set("sql/public/handlers.sql", HANDLERS)
  out.set(COUNT_COMMENT_SQL_FILE, handler("count_comment", VAULT))
  out.set(
    SCOPE_FUNCTIONS_FILE,
    `CREATE FUNCTION public.team_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT s.team FROM public.seat s WHERE s.person = (SELECT simetra.current_user_id()) $$;`
  )
  out.set("documents/Slip/Slip.sql", movements("Slip"))
  out.set("documents/Memo/Memo.sql", movements("Memo"))
  return acceptDebt(out)
}

const target = heldTarget(
  files,
  async (owner) => {
    const org = randomUUID()
    const team = randomUUID()
    const teamWithout = randomUUID()
    await seedUnderMaintenance(owner, async () => {
      await owner.query("INSERT INTO public.organization (id) VALUES ($1)", [
        org,
      ])
    })
    const actor = await seedMember(owner, [org], [WRITER])
    const other = await seedMember(owner, [org], [WRITER])
    await committed(owner, async () => {
      await owner.query(
        "INSERT INTO public.vault (id, secret) VALUES (gen_random_uuid(), 'seen')"
      )
      await owner.query("INSERT INTO public.team (id) VALUES ($1), ($2)", [
        team,
        teamWithout,
      ])
      await owner.query(
        "INSERT INTO public.seat (id, team, person) VALUES (gen_random_uuid(), $1, $3), (gen_random_uuid(), $2, $3)",
        [team, teamWithout, actor.user]
      )
      await owner.query(
        "INSERT INTO public.crate (id, team_id) VALUES ($1, $1)",
        [team]
      )
    })
    return {
      org,
      user: actor.user,
      member: actor.members[0]!,
      otherMember: other.members[0]!,
      team,
      teamWithout,
    }
  },
  ["rights.scope-kind-unread", "sql.definer-reads-rls"]
)

let url = ""
const login = heldLogin(() => url, "agent_guard")
let env: Env
let tools: AgentToolCatalog

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  tools = createAgentToolCatalog({
    runtime: await runtime(env, fromPgPool(env.direct)),
  })
}, 180_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

const id = (key: string) => env.users[key]!
const human = () => sessionOf(id("user"))
const agent = (): SessionClaims => ({ ...human(), act: { sub: "guard-agent" } })

/** Уся відповідь входу агента: успіх — `"done"`, відмова — помилка цілком. */
async function run(session: SessionClaims, operation: object) {
  try {
    await tools.execute(session, [operation as unknown as Operation])
    return "done"
  } catch (error) {
    if (error instanceof CommandFailure) return error.error
    throw error
  }
}
const refusal = (object: ObjectRef) => ({
  code: "command.forbidden",
  reason: "handler-reads-adopted",
  object,
  fate: "not_applied",
})

const SUBORDINATE = {
  code: "command.forbidden",
  reason: "subordinate",
  operation: "markDeletion",
  fate: "not_applied",
}

/** Рядок цілком очима власника: його читання жодна межа не звужує. */
const rowOf = async (table: string, key: string) =>
  (await env.owner.query(`SELECT * FROM public.${table} WHERE id = $1`, [key]))
    .rows[0] as Record<string, unknown> | undefined

const create = (object: ObjectRef, key: string, values: object = {}) => ({
  action: "create",
  object,
  id: key,
  values: {
    org: id("org"),
    // Найменування має довідник; у документа такого реквізиту немає.
    ...(object.kind === "Catalog" ? { description: object.name } : {}),
    ...values,
  },
})
/** Операція над наявним рядком з його нинішньою версією. */
const on = async (object: ObjectRef, key: string, action: object) => ({
  object,
  id: key,
  expectedVersion: Number(
    (await rowOf(object.name.toLowerCase(), key))!.version
  ),
  ...action,
})
/** Рядок, який створила людина. */
async function seeded(object: ObjectRef, values: object = {}) {
  const key = randomUUID()
  expect(await run(human(), create(object, key, values))).toBe("done")
  return key
}

/**
 * Прямий оператор власника із claims сесії: команда рядків не видаляє, а під
 * роллю запиту нестача гранту дала б той самий `42501`, що й запобіжник. Нічого
 * не лишає.
 */
async function direct(session: SessionClaims, sql: string, key: string) {
  await env.owner.query("BEGIN")
  try {
    await setLocalSetting(
      env.owner,
      SESSION_CLAIMS_SETTING,
      JSON.stringify(session)
    )
    return (await env.owner.query(sql, [key])).rowCount
  } catch (error) {
    if (!(error instanceof pg.DatabaseError)) throw error
    const { code, message, detail, table } = error
    return { code, message, detail, table }
  } finally {
    await env.owner.query("ROLLBACK")
  }
}

type SessionPurpose = "anonymous" | "command" | "user"

/**
 * Прямий оператор під роллю сесії на новому з'єднанні: налаштування claims, яке
 * з'єднання вже мало, після транзакції лишається порожнім рядком, а не
 * незаданим. Нічого не лишає.
 */
async function rowsAs(
  purpose: SessionPurpose,
  claims: SessionClaims | "" | undefined,
  sql: string
): Promise<number | null | { code?: string; message: string }> {
  const client = new pg.Client({ connectionString: env.url })
  await client.connect()
  try {
    await client.query("BEGIN")
    if (claims !== undefined)
      await setLocalSetting(
        client,
        SESSION_CLAIMS_SETTING,
        claims === "" ? "" : JSON.stringify(claims)
      )
    const { rows } = await client.query<{ claims: string | null }>(
      "SELECT current_setting($1, true) AS claims",
      [SESSION_CLAIMS_SETTING]
    )
    expect(rows[0]!.claims).toBe(
      claims === undefined ? null : claims === "" ? "" : JSON.stringify(claims)
    )
    await client.query(
      purpose === "command"
        ? `SET LOCAL ROLE ${PLATFORM_ROLES.command}`
        : `SET LOCAL ROLE ${testRoleFor(purpose)}`
    )
    return (await client.query(sql)).rowCount
  } catch (error) {
    if (!(error instanceof pg.DatabaseError)) throw error
    return { code: error.code, message: error.message }
  } finally {
    await client.end()
  }
}

const VAULT_SQL = {
  select: "SELECT 1 FROM public.vault",
  insert:
    "INSERT INTO public.vault (id, secret) VALUES (gen_random_uuid(), 'new')",
  // Без `WHERE` і `RETURNING`: з ними Postgres застосував би й політику
  // читання, і межа лише на читання пройшла б непоміченою
  update: "UPDATE public.vault SET secret = 'changed'",
  delete: "DELETE FROM public.vault",
}

describe.each(["anonymous", "command", "user"] as const)(
  "the boundary under the role %s",
  (purpose) => {
    const vault = async () =>
      (await env.owner.query("SELECT * FROM public.vault ORDER BY id")).rows

    it.each([
      ["act", () => agent()],
      ["act and pin", () => ({ ...agent(), pin: id("org") })],
    ])("a session with %s neither reads nor writes", async (_, claims) => {
      const before = await vault()
      expect(before.length).toBeGreaterThan(0)
      const as = (sql: string) => rowsAs(purpose, claims(), sql)
      expect(await as(VAULT_SQL.select)).toBe(0)
      expect(await as(VAULT_SQL.insert)).toEqual({
        code: "42501",
        message:
          'new row violates row-level security policy "vault_act_closed" for table "vault"',
      })
      expect(await as(VAULT_SQL.update)).toBe(0)
      expect(await as(VAULT_SQL.delete)).toBe(0)
      expect(await vault()).toEqual(before)
    })

    it.each([
      ["claims without act", () => human()],
      ["pin only", () => ({ ...human(), pin: id("org") })],
      ["an empty setting", () => "" as const],
      ["the setting not set", () => undefined],
    ])("a session with %s does both", async (_, claims) => {
      for (const [name, sql] of Object.entries(VAULT_SQL))
        expect(await rowsAs(purpose, claims(), sql), name).toBeGreaterThan(0)
    })
  }
)

describe("a reference to an adopted table", () => {
  const BOX = ref("Catalog", "Box")
  const vaultRow = async () =>
    (await env.owner.query<{ id: string }>("SELECT id FROM public.vault"))
      .rows[0]!.id

  it("the agent gets one answer for an existing row and an invented key", async () => {
    const existing = await vaultRow()
    const make = (vault: string) => create(BOX, randomUUID(), { vault })
    const refused = await run(agent(), make(existing))
    expect(refused).toMatchObject({ code: "command.invalid", path: "vault" })
    expect(await run(agent(), make(randomUUID()))).toEqual(refused)
    expect(await run(human(), make(existing))).toBe("done")
  })

  it("the agent changes a row whose reference stays, but not the reference", async () => {
    const vault = await vaultRow()
    const other = randomUUID()
    await env.owner.query(
      "INSERT INTO public.vault (id, secret) VALUES ($1, 'other')",
      [other]
    )
    try {
      const key = await seeded(BOX, { vault })
      const update = async (values: object) =>
        run(agent(), await on(BOX, key, { action: "update", values }))
      expect(await update({ note: "a" })).toBe("done")
      expect(await update({ note: "b", vault })).toBe("done")
      expect(await rowOf("box", key)).toMatchObject({ note: "b" })
      expect(await update({ note: "c", vault: other })).toMatchObject({
        code: "command.invalid",
        path: "vault",
      })
      expect(await rowOf("box", key)).toMatchObject({
        note: "b",
        vault_id: vault,
      })
    } finally {
      await env.owner.query("DELETE FROM public.vault WHERE id = $1", [other])
    }
  })
})

describe("an agent does not change an object whose handler reads an adopted table", () => {
  it.each([
    ["a table with rows", "Parcel"],
    ["an empty table", "Shelf"],
  ])("create, update and mark: the handler reads %s", async (_, name) => {
    const object = ref("Catalog", name)
    const table = name.toLowerCase()
    const fresh = randomUUID()
    expect(await run(agent(), create(object, fresh, { note: "x" }))).toEqual(
      refusal(object)
    )
    expect(await rowOf(table, fresh)).toBeUndefined()

    const key = await seeded(object, { note: "old" })
    for (const action of [
      { action: "update", values: { note: "new" } },
      { action: "markDeletion", mark: true },
    ]) {
      const before = await rowOf(table, key)
      const change = await on(object, key, action)
      expect(await run(agent(), change)).toEqual(refusal(object))
      expect(await rowOf(table, key)).toEqual(before)
      // Людина: та сама дія над тим самим рядком
      expect(await run(human(), change)).toBe("done")
    }
    expect(await rowOf(table, key)).toMatchObject({
      note: "new",
      deletion_mark: true,
    })
  })

  it("the refusal comes before the handler's own refusal", async () => {
    const parcel = ref("Catalog", "Parcel")
    const key = randomUUID()
    // Обробник забороняє запис за рядком прийнятої таблиці
    const stop = create(parcel, key, { mode: "stop" })
    expect(await run(human(), stop)).toMatchObject({ code: "command.internal" })
    expect(await run(agent(), stop)).toEqual(refusal(parcel))
    expect(await rowOf("parcel", key)).toBeUndefined()
  })

  it.each([
    [
      "reads the table before the name of the guard",
      "Early",
      { note: "new" },
      "new",
    ],
    [
      "reads it after another handler changed the attribute",
      "Late",
      { mode: "x" },
      "touched",
    ],
  ])("a handler that %s", async (_, name, values, note) => {
    const object = ref("Catalog", name)
    const table = name.toLowerCase()
    const key = await seeded(object, { note: "old" })
    const before = await rowOf(table, key)
    const change = await on(object, key, { action: "update", values })
    expect(await run(agent(), change)).toEqual(refusal(object))
    expect(await rowOf(table, key)).toEqual(before)
    expect(await run(human(), change)).toBe("done")
    expect(await rowOf(table, key)).toMatchObject({ note })
  })

  it("a direct delete and a cascade, also when the cascade meets no rows", async () => {
    const row = "DELETE FROM public.crate WHERE id = $1"
    const root = "DELETE FROM public.team WHERE id = $1"
    for (const [sql, key] of [
      [row, "team"],
      [root, "team"],
      [root, "teamWithout"],
    ] as const) {
      expect(await direct(agent(), sql, id(key)), `${sql} ${key}`).toEqual({
        code: "42501",
        message: "command.forbidden",
        detail: "handler-reads-adopted",
        table: "crate",
      })
      expect(await direct(human(), sql, id(key)), `${sql} ${key}`).toBe(1)
    }
  })
})

describe("a change of A that reaches B names B, though B has no rows", () => {
  /** Задача без коментарів і зміна її виконавця: копію в коментарях — оновити. */
  async function reassigned() {
    const key = await seeded(TASK, { date: DATE, assignee: id("member") })
    const { rowCount } = await env.owner.query(
      "SELECT 1 FROM public.task_comment"
    )
    expect(rowCount).toBe(0)
    const change = await on(TASK, key, {
      action: "update",
      values: { assignee: id("otherMember") },
    })
    return { key, change }
  }

  it("a kind: the spread of carrier copies", async () => {
    const { key, change } = await reassigned()
    const before = await rowOf("task", key)
    expect(await run(agent(), change)).toEqual(refusal(COMMENT))
    expect(await rowOf("task", key)).toEqual(before)
    expect(await run(human(), change)).toBe("done")
    // Контроль: зміна, що копій не чіпає, до B не доходить
    const date = { date: "2026-05-01T10:00:00+00:00" }
    expect(
      await run(
        agent(),
        await on(TASK, key, { action: "update", values: date })
      )
    ).toBe("done")
  })

  it.each([
    [
      "deletes the old movements",
      SLIP,
      ref("AccumulationRegister", "SlipMoves"),
      {},
    ],
    [
      "writes movements",
      MEMO,
      ref("AccumulationRegister", "MemoMoves"),
      { qty: 3 },
    ],
    ["writes no movements", MEMO, ref("AccumulationRegister", "MemoMoves"), {}],
    [
      "writes a register subordinate to the recorder",
      ref("Document", "Fact"),
      ref("InformationRegister", "FactNotes"),
      { note: "x" },
    ],
  ] as const)(
    "a register: posting %s",
    async (_, document, register, values) => {
      const key = await seeded(document, {
        date: DATE,
        ...values,
      })
      const table = document.name.toLowerCase()
      const before = await rowOf(table, key)
      const post = await on(document, key, { action: "post" })
      expect(await run(agent(), post)).toEqual(refusal(register))
      expect(await rowOf(table, key)).toEqual(before)
      expect(await run(human(), post)).toBe("done")
      expect(await rowOf(table, key)).toMatchObject({ posted: true })
    }
  )

  // Право на підлеглий рядок судять раніше за запобіжник: без нього агент
  // дізнається рівно те, що й людина
  it.each([
    ["the user may mark the row", "member", refusal(LEAF), "done"],
    ["the user may not mark it", "otherMember", SUBORDINATE, SUBORDINATE],
  ])(
    "a subordinate row of a marked owner: %s",
    async (_, assignee, forAgent, forHuman) => {
      const holder = await seeded(HOLDER)
      const leaf = randomUUID()
      await committed(env.owner, async () => {
        await env.owner.query(
          "INSERT INTO public.leaf (id, org_id, owner_id, assignee_id) VALUES ($1, $2, $3, $4)",
          [leaf, id("org"), holder, id(assignee)]
        )
      })
      const rows = async () => [
        await rowOf("holder", holder),
        await rowOf("leaf", leaf),
      ]
      const before = await rows()
      const mark = await on(HOLDER, holder, {
        action: "markDeletion",
        mark: true,
      })
      expect(await run(agent(), mark)).toEqual(forAgent)
      expect(await rows()).toEqual(before)
      expect(await run(human(), mark)).toEqual(forHuman)
    }
  )

  it("the tool result names B and the way out", async () => {
    const { change } = await reassigned()
    expect(
      await tools.call(agent(), "write", { operations: [change] })
    ).toMatchObject({
      code: "command.forbidden",
      message:
        "command.forbidden (handler-reads-adopted) at Catalog.TaskComment",
      hint: expect.stringContaining("adopted table"),
      outcome: "ask_user",
      fate: "not_applied",
      error: refusal(COMMENT),
    })
  })
})

describe("a handler that reads the adopted table only through a rights function", () => {
  // Суддя голів у тіло функції множини не заходить, тож запобіжника тут немає.
  // Функція читає таблицю від власника бази, тож межа агента її не порожнить.
  it("answers the agent as it answers the human, also under the boundary", async () => {
    const gate = ref("Catalog", "Gate")
    expect(
      env.model.sqlUnits
        .map((u) => u.identity)
        .filter((i) => i.startsWith("trigger:public.gate.gate_simetra_agent"))
    ).toEqual([])
    const noteOf = async (session: SessionClaims) => {
      const key = randomUUID()
      expect(await run(session, create(gate, key))).toBe("done")
      return (await rowOf("gate", key))!.note
    }
    expect([await noteOf(human()), await noteOf(agent())]).toEqual(["2", "2"])
    // Рядки `seat` самому агентові закрито: їх читає лише власник функції
    expect(await rowsAs("user", agent(), "SELECT 1 FROM public.seat")).toBe(0)
    expect(await rowsAs("user", human(), "SELECT 1 FROM public.seat")).toBe(2)
  })
})
