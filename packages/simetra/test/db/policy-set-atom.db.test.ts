import { randomUUID } from "node:crypto"
import pg from "pg"
import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { PROVIDER_API_ROLES } from "simetra/model"
import {
  acceptDebt,
  catalog,
  customTable,
  metaFiles,
  project,
  uuid,
} from "../../src/compiler/__tests__/helpers"
import { pinnedSettingsClause } from "../../src/compiler/sql/head-settings"
import { signUp } from "./auth"
import { asRole, claimsFor, queryAs, withRollback } from "./connection"
import { deploy, insert } from "./rights-seed"

/**
 * Атом множини над носієм посилання (спека декларацій функцій §5.8,
 * ADR-0178): суддя приймає носій у запису й читанні та відмовляє атому над
 * власним ключем у перевірці нового рядка (`checkOwnKey`). Юніт-тести судді
 * доводять вердикт; цей файл — що вердикт безпечний у Postgres: прийнятий
 * варіант розгортається в транзакції тесту, і Postgres — суддя запису (RLS
 * дає `42501` чи пропускає) і прямого виклику функції (ключі ⊆ того, що
 * актор бачить у таблиці функції під RLS). Відмовлений варіант звіряє лише
 * свою причину й не розгортається; під мутацією судді він розгортається, і
 * оракул червоніє. Лише профіль postgres: механізм новий, профіль `supabase`
 * заморожений (ADR-0117).
 */

const USER_ROLE = PROVIDER_API_ROLES.postgres.user
const ACTOR = "(SELECT simetra.current_user_id())"
const SHELL = `LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()}`

const column = (
  n: number,
  physicalName: string,
  { type = "UUID", notNull = true }: { type?: string; notNull?: boolean } = {}
) => ({
  id: uuid(n),
  name: physicalName.replace(/_(.)/g, (_, c: string) => c.toUpperCase()),
  physicalName,
  type,
  notNull,
})

/** FK носія: логічна колонка → ключ `id` прийнятої таблиці `target`. */
const foreignKey = (name: string, columnName: string, target: string) => ({
  name,
  columns: [columnName],
  references: {
    object: { kind: "CustomTable", name: target },
    columns: ["id"],
  },
})

const MEMBERS = customTable("Members", {
  physicalName: "members",
  columns: [
    column(7211, "id"),
    column(7212, "team_id"),
    column(7213, "user_id"),
  ],
  primaryKey: { name: "members_pkey", columns: ["id"] },
})

/** Дослівний борг: «Користувачі» дають функцію поточного користувача. */
const files = (tables: Record<string, unknown>, sql: string) =>
  acceptDebt(
    metaFiles({
      "project.meta.json": project({ database: { provider: "postgres" } }),
      "catalogs/Users/Users.meta.json": catalog("Users", {
        role: "users",
        scope: "none",
      }),
      "custom-tables/Members/Members.meta.json": MEMBERS,
      ...tables,
      "sql/public/policies.sql": sql,
    })
  )

const policy = (name: string, on: string, cmd: string, body: string) =>
  `CREATE POLICY ${name} ON public.${on} FOR ${cmd} TO ${USER_ROLE} ${body};\n`

// ---------------------------------------------------------------------------
// Фікстура носія: C — `docs`, P — `items` з носієм `doc_id` → `docs.id`.

const DOCS = customTable("Docs", {
  physicalName: "docs",
  rowLevelSecurity: "enabled",
  columns: [column(7201, "id"), column(7202, "team_id")],
  primaryKey: { name: "docs_pkey", columns: ["id"] },
})

const ITEMS = customTable("Items", {
  physicalName: "items",
  rowLevelSecurity: "enabled",
  columns: [column(7221, "id"), column(7222, "doc_id", { notNull: false })],
  primaryKey: { name: "items_pkey", columns: ["id"] },
  foreignKeys: [foreignKey("items_doc_fk", "docId", "Docs")],
})

/** `public.f` — документи команд актора. */
const F = `CREATE FUNCTION public.f() RETURNS SETOF uuid ${SHELL} AS $$ SELECT d.id FROM public.docs d JOIN public.members m ON m.team_id = d.team_id WHERE m.user_id = ${ACTOR} $$;\n`

const CARRIER_GRANTS =
  `GRANT SELECT ON TABLE public.docs TO ${USER_ROLE};\n` +
  `GRANT SELECT, INSERT, UPDATE ON TABLE public.items TO ${USER_ROLE};\n`

const DOCS_READ = policy(
  "docs_read",
  "docs",
  "SELECT",
  "USING (id IN (SELECT public.f()))"
)

const carrierFiles = (callers: string) =>
  files(
    {
      "custom-tables/Docs/Docs.meta.json": DOCS,
      "custom-tables/Items/Items.meta.json": ITEMS,
    },
    F + callers + CARRIER_GRANTS
  )

/**
 * `member` — у команді A, `outsider` — ні в якій. У A — документи `docA` і
 * `docA2`, у B — `docB`; рядок `item` P посилається на `docA`.
 */
async function seedCarrier(client: pg.Client) {
  const [teamA, teamB] = [randomUUID(), randomUUID()]
  const ids = {
    member: await signUp(client),
    outsider: await signUp(client),
    docA: randomUUID(),
    docA2: randomUUID(),
    docB: randomUUID(),
    item: randomUUID(),
    returned: randomUUID(),
  }
  await insert(client, "members", {
    id: randomUUID(),
    team_id: teamA,
    user_id: ids.member,
  })
  for (const [id, team] of [
    [ids.docA, teamA],
    [ids.docA2, teamA],
    [ids.docB, teamB],
  ] as const)
    await insert(client, "docs", { id, team_id: team })
  await insert(client, "items", { id: ids.item, doc_id: ids.docA })
  return ids
}

// ---------------------------------------------------------------------------
// Фікстура FK на себе: C = P = `nodes`, носій `parent_id` → `nodes.id`.

const NODES = customTable("Nodes", {
  physicalName: "nodes",
  rowLevelSecurity: "enabled",
  columns: [
    column(7231, "id"),
    column(7232, "team_id"),
    column(7233, "parent_id", { notNull: false }),
  ],
  primaryKey: { name: "nodes_pkey", columns: ["id"] },
  foreignKeys: [foreignKey("nodes_parent_fk", "parentId", "Nodes")],
})

/** `public.g` — вузли команд актора; від `parent_id` не залежить. */
const G = `CREATE FUNCTION public.g() RETURNS SETOF uuid ${SHELL} AS $$ SELECT n.id FROM public.nodes n JOIN public.members m ON m.team_id = n.team_id WHERE m.user_id = ${ACTOR} $$;\n`

const NODES_READ = policy(
  "nodes_read",
  "nodes",
  "SELECT",
  "USING (id IN (SELECT public.g()))"
)

const selfFiles = (callers: string) =>
  files(
    { "custom-tables/Nodes/Nodes.meta.json": NODES },
    G +
      callers +
      `GRANT SELECT, INSERT, UPDATE ON TABLE public.nodes TO ${USER_ROLE};\n`
  )

/**
 * У команді A — корінь `root` (без батька) і `child` під ним, у B — корінь
 * `foreign`: він існує (FK пропускає), але поза `g()` актора.
 */
async function seedSelf(client: pg.Client) {
  const [teamA, teamB] = [randomUUID(), randomUUID()]
  const ids = {
    member: await signUp(client),
    outsider: await signUp(client),
    root: randomUUID(),
    child: randomUUID(),
    foreign: randomUUID(),
  }
  await insert(client, "members", {
    id: randomUUID(),
    team_id: teamA,
    user_id: ids.member,
  })
  await insert(client, "nodes", { id: ids.root, team_id: teamA })
  await insert(client, "nodes", {
    id: ids.child,
    team_id: teamA,
    parent_id: ids.root,
  })
  await insert(client, "nodes", { id: ids.foreign, team_id: teamB })
  return ids
}

// ---------------------------------------------------------------------------
// Фікстура складеного FK: C — `teams`, P — `pages`; `team_id` — носій на
// `teams` і водночас частина `(team_id, parent_id)` → `pages (team_id, id)`,
// який забороняє батька з чужої команди.

const TEAMS = customTable("Teams", {
  physicalName: "teams",
  rowLevelSecurity: "enabled",
  columns: [column(7241, "id")],
  primaryKey: { name: "teams_pkey", columns: ["id"] },
})

const PAGES = customTable("Pages", {
  physicalName: "pages",
  rowLevelSecurity: "enabled",
  columns: [
    column(7251, "id"),
    column(7252, "team_id"),
    column(7253, "parent_id", { notNull: false }),
  ],
  primaryKey: { name: "pages_pkey", columns: ["id"] },
  uniques: [{ name: "pages_team_key", columns: ["teamId", "id"] }],
  foreignKeys: [
    foreignKey("pages_team_fk", "teamId", "Teams"),
    {
      ...foreignKey("pages_parent_fk", "parentId", "Pages"),
      columns: ["teamId", "parentId"],
      references: {
        object: { kind: "CustomTable", name: "Pages" },
        columns: ["teamId", "id"],
      },
    },
  ],
})

// ---------------------------------------------------------------------------

/** Ключі (`id`) запиту від ролі користувача з `sub` актора, або код відмови. */
async function keysAs(
  client: pg.Client,
  actor: string,
  sql: string,
  params: unknown[] = []
): Promise<string[] | string> {
  const result = await queryAs(
    client,
    "user",
    claimsFor("user", actor),
    sql,
    params
  )
  if ("code" in result) return result.code
  return (result.rows as { id: string }[]).map((r) => r.id).sort()
}

/**
 * Число рядків запису від ролі користувача з `sub` актора, або код відмови.
 * Без `RETURNING` і без колонок у `WHERE` запис не потребує права читання,
 * тож Postgres не додає політику `SELECT` до перевірки нового рядка:
 * відмову дає лише перевірка політики запису.
 */
async function writeAs(
  client: pg.Client,
  actor: string,
  sql: string,
  params: unknown[]
): Promise<number | string> {
  await client.query("SAVEPOINT write_as")
  try {
    await asRole(client, "user", claimsFor("user", actor))
    return (await client.query(sql, params)).rowCount ?? 0
  } catch (error) {
    if (error instanceof pg.DatabaseError && typeof error.code === "string")
      return error.code
    throw error
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT write_as")
  }
}

/**
 * Ключі прямого виклику `fn`, яких актор не бачить у `table` під RLS; якщо
 * котрийсь запит відмовлено — обидві відповіді (оракул підмножини тоді не
 * застосовний, і рядок червоніє з видимою причиною).
 */
async function unseen(
  client: pg.Client,
  actor: string,
  fn: string,
  table: string
): Promise<string[] | { shown: string[] | string; called: string[] | string }> {
  const shown = await keysAs(client, actor, `SELECT id FROM public.${table}`)
  const called = await keysAs(
    client,
    actor,
    `SELECT id FROM public.${fn}() AS id`
  )
  if (!Array.isArray(shown) || !Array.isArray(called)) return { shown, called }
  return called.filter((k) => !shown.includes(k))
}

/** Помилки компіляції як (код, функція, причина, деталь). */
function refusals(result: Awaited<ReturnType<typeof compile>>) {
  return result.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => [
      d.code,
      d.params?.function,
      d.params?.reason,
      d.params?.detail,
    ])
}

describe("set atoms over a reference carrier in Postgres", () => {
  // Прийнята фікстура носія: запис і читання P атомом над носієм на C,
  // читання C атомом над ключем C. Кожен `42501` має близнюка, що
  // відрізняється лише значенням носія й проходить: відмова — від перевірки
  // політики, не від гранту.
  it("accepts carrier atoms; Postgres lets the actor write P only under visible rows of C", async () => {
    const result = await compile(
      await carrierFiles(
        DOCS_READ +
          policy(
            "items_ins",
            "items",
            "INSERT",
            "WITH CHECK (doc_id IN (SELECT public.f()))"
          ) +
          policy(
            "items_upd",
            "items",
            "UPDATE",
            "USING (doc_id IN (SELECT public.f())) WITH CHECK (doc_id IN (SELECT public.f()))"
          ) +
          policy(
            "items_read",
            "items",
            "SELECT",
            "USING (doc_id IN (SELECT public.f()))"
          )
      )
    )
    expect(refusals(result)).toEqual([])
    await withRollback(async (client) => {
      await deploy(client, result.model!)
      const ids = await seedCarrier(client)
      const add = (doc: string | null) =>
        writeAs(
          client,
          ids.member,
          "INSERT INTO public.items (id, doc_id) VALUES ($1, $2)",
          [randomUUID(), doc]
        )
      // Без `WHERE`: оновлення бачить лише рядок `item` (USING над носієм).
      const move = (doc: string) =>
        writeAs(client, ids.member, "UPDATE public.items SET doc_id = $1", [
          doc,
        ])
      expect({
        insertVisible: await add(ids.docA),
        insertInvisible: await add(ids.docB),
        insertNull: await add(null),
        // `RETURNING` проходить окрему політику читання P над носієм.
        returning: await keysAs(
          client,
          ids.member,
          "INSERT INTO public.items (id, doc_id) VALUES ($1, $2) RETURNING id",
          [ids.returned, ids.docA]
        ),
        moveVisible: await move(ids.docA2),
        moveInvisible: await move(ids.docB),
        member: await keysAs(
          client,
          ids.member,
          "SELECT id FROM public.f() AS id"
        ),
        memberUnseen: await unseen(client, ids.member, "f", "docs"),
        outsiderUnseen: await unseen(client, ids.outsider, "f", "docs"),
      }).toEqual({
        insertVisible: 1,
        insertInvisible: "42501",
        insertNull: "42501",
        returning: [ids.returned],
        moveVisible: 1,
        moveInvisible: "42501",
        member: [ids.docA, ids.docA2].sort(),
        memberUnseen: [],
        outsiderUnseen: [],
      })
    })
  })

  // Прийнята фікстура FK на себе: читання атомом над ключем, перевірка
  // оновлення — атомом над носієм на себе. `WHERE id` вимагає права читання,
  // тож Postgres перевіряє новий рядок і політикою читання, але вона — над
  // ключем, який перенесення не змінює: відмову дає лише перевірка запису.
  it("accepts a self-carrier atom in a check; the call returns only visible keys", async () => {
    const result = await compile(
      await selfFiles(
        NODES_READ +
          policy(
            "nodes_upd",
            "nodes",
            "UPDATE",
            "USING (id IN (SELECT public.g())) WITH CHECK (parent_id IN (SELECT public.g()))"
          )
      )
    )
    expect(refusals(result)).toEqual([])
    await withRollback(async (client) => {
      await deploy(client, result.model!)
      const ids = await seedSelf(client)
      const move = (parent: string) =>
        keysAs(
          client,
          ids.member,
          "UPDATE public.nodes SET parent_id = $1 WHERE id = $2 RETURNING id",
          [parent, ids.child]
        ).then((r) => (Array.isArray(r) ? r.length : r))
      expect({
        moveVisible: await move(ids.root),
        moveInvisible: await move(ids.foreign),
        member: await keysAs(
          client,
          ids.member,
          "SELECT id FROM public.g() AS id"
        ),
        memberUnseen: await unseen(client, ids.member, "g", "nodes"),
        outsiderUnseen: await unseen(client, ids.outsider, "g", "nodes"),
      }).toEqual({
        moveVisible: 1,
        moveInvisible: "42501",
        member: [ids.root, ids.child].sort(),
        memberUnseen: [],
        outsiderUnseen: [],
      })
    })
  })

  // `f` звужує `h` — функцію читання `docs` — і власного атома в політиці
  // читання не має: `EXECUTE` дає доказ включенням, а Postgres — суддя, що
  // прямий виклик лишається в межах видимого.
  it("accepts a function that narrows the reading one; the call returns only visible keys", async () => {
    const reading = F.replace("public.f(", "public.h(")
    const narrowed = `CREATE FUNCTION public.f() RETURNS SETOF uuid ${SHELL} AS $$ SELECT d.id FROM public.docs d JOIN public.items i ON i.doc_id = d.id WHERE d.id IN (SELECT public.h()) $$;\n`
    const result = await compile(
      await files(
        {
          "custom-tables/Docs/Docs.meta.json": DOCS,
          "custom-tables/Items/Items.meta.json": ITEMS,
        },
        reading +
          narrowed +
          policy(
            "docs_read",
            "docs",
            "SELECT",
            "USING (id IN (SELECT public.h()))"
          ) +
          policy(
            "items_ins",
            "items",
            "INSERT",
            "WITH CHECK (doc_id IN (SELECT public.f()))"
          ) +
          CARRIER_GRANTS
      )
    )
    expect(refusals(result)).toEqual([])
    await withRollback(async (client) => {
      await deploy(client, result.model!)
      const ids = await seedCarrier(client)
      // Рядок під `docB`: без включення `f` віддала б і чужий ключ.
      await insert(client, "items", { id: randomUUID(), doc_id: ids.docB })
      const add = (doc: string) =>
        writeAs(
          client,
          ids.member,
          "INSERT INTO public.items (id, doc_id) VALUES ($1, $2)",
          [randomUUID(), doc]
        )
      expect({
        member: await keysAs(
          client,
          ids.member,
          "SELECT id FROM public.f() AS id"
        ),
        memberUnseen: await unseen(client, ids.member, "f", "docs"),
        outsider: await keysAs(
          client,
          ids.outsider,
          "SELECT id FROM public.f() AS id"
        ),
        insertNarrowed: await add(ids.docA),
        // Видимий документ поза звуженням і невидимий документ.
        insertVisibleOnly: await add(ids.docA2),
        insertInvisible: await add(ids.docB),
      }).toEqual({
        member: [ids.docA],
        memberUnseen: [],
        outsider: [],
        insertNarrowed: 1,
        insertVisibleOnly: "42501",
        insertInvisible: "42501",
      })
    })
  })

  it("accepts a carrier that is also a part of a composite foreign key; the atom is not wider than C", async () => {
    const teams = `CREATE FUNCTION public.f() RETURNS SETOF uuid ${SHELL} AS $$ SELECT t.id FROM public.teams t JOIN public.members m ON m.team_id = t.id WHERE m.user_id = ${ACTOR} $$;\n`
    const atom = "team_id IN (SELECT public.f())"
    const result = await compile(
      await files(
        {
          "custom-tables/Teams/Teams.meta.json": TEAMS,
          "custom-tables/Pages/Pages.meta.json": PAGES,
        },
        teams +
          policy(
            "teams_read",
            "teams",
            "SELECT",
            "USING (id IN (SELECT public.f()))"
          ) +
          policy("pages_read", "pages", "SELECT", `USING (${atom})`) +
          policy("pages_ins", "pages", "INSERT", `WITH CHECK (${atom})`) +
          `GRANT SELECT ON TABLE public.teams TO ${USER_ROLE};\n` +
          `GRANT SELECT, INSERT ON TABLE public.pages TO ${USER_ROLE};\n`
      )
    )
    expect(refusals(result)).toEqual([])
    await withRollback(async (client) => {
      await deploy(client, result.model!)
      const [teamA, teamB, pageA, pageB] = [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ]
      const member = await signUp(client)
      for (const id of [teamA, teamB]) await insert(client, "teams", { id })
      await insert(client, "members", {
        id: randomUUID(),
        team_id: teamA,
        user_id: member,
      })
      await insert(client, "pages", { id: pageA, team_id: teamA })
      await insert(client, "pages", { id: pageB, team_id: teamB })
      const add = (team: string, parent: string) =>
        writeAs(
          client,
          member,
          "INSERT INTO public.pages (id, team_id, parent_id) VALUES ($1, $2, $3)",
          [randomUUID(), team, parent]
        )
      expect({
        pages: await keysAs(client, member, "SELECT id FROM public.pages"),
        teamsUnseen: await unseen(client, member, "f", "teams"),
        insertOwn: await add(teamA, pageA),
        insertForeign: await add(teamB, pageB),
      }).toEqual({
        pages: [pageA],
        teamsUnseen: [],
        insertOwn: 1,
        insertForeign: "42501",
      })
    })
  })

  // Варіанти, які суддя відмовляє. Відмова звіряється повністю (з `detail`):
  // друга причина лишила б варіант відмовленим під мутацією першої, і
  // мутація хибно «вижила б». Під мутацією судді варіант розгортається, і
  // оракул Postgres червоніє:
  // - «a sole self-carrier read policy» — мутація `readsDirectly` «будь-який
  //   атом чи виклик у USING» (інваріант 6): прямий виклик `g` дає корінь, що
  //   актор не бачить (видима дитина, невидимий батько);
  // - «a key atom beside a self-carrier atom in WITH CHECK» — мутація
  //   `checkOwnKey` `every` замість `some` (інваріант 4, варіант б):
  //   перенесення під чужий корінь проходить — атом над ключем бачить той
  //   самий ключ на знімку оператора;
  // - «FOR ALL USING (<key atom>) without WITH CHECK» — мутація «лише
  //   синтаксичний with_check» (інваріант 4): перенесення проходить;
  // - «a role that only writes P with a carrier atom» — мутація «пропустити
  //   policyRoles для ролей політик іншої таблиці» (інваріант 7): роль
  //   отримує `EXECUTE`, а в C не бачить нічого;
  // - «a nested atom over a self-carrier» — мутація «вкладений атом над
  //   будь-якою колонкою T»: прямий виклик `k` дає дитину видимого вузла з
  //   чужої команди, якої актор не бачить.
  it.each<{
    name: string
    fixture: "self" | "carrier" | "nested"
    callers: string
    fn: string
    reason: string
    moves: boolean
  }>([
    {
      name: "a sole self-carrier read policy",
      fixture: "self",
      callers: policy(
        "nodes_read",
        "nodes",
        "SELECT",
        "USING (parent_id IN (SELECT public.g()))"
      ),
      fn: "g",
      reason: "policyRoles",
      moves: false,
    },
    {
      name: "a key atom beside a self-carrier atom in WITH CHECK",
      fixture: "self",
      callers:
        NODES_READ +
        policy(
          "nodes_upd",
          "nodes",
          "UPDATE",
          "USING (id IN (SELECT public.g())) WITH CHECK (id IN (SELECT public.g()) OR parent_id IN (SELECT public.g()))"
        ),
      fn: "g",
      reason: "checkOwnKey",
      moves: true,
    },
    {
      name: "FOR ALL USING (<key atom>) without WITH CHECK",
      fixture: "self",
      callers: policy(
        "nodes_all",
        "nodes",
        "ALL",
        "USING (id IN (SELECT public.g()))"
      ),
      fn: "g",
      reason: "checkOwnKey",
      moves: true,
    },
    {
      name: "a role that only writes P with a carrier atom",
      fixture: "carrier",
      callers: policy(
        "items_ins",
        "items",
        "INSERT",
        "WITH CHECK (doc_id IN (SELECT public.f()))"
      ),
      fn: "f",
      reason: "policyRoles",
      moves: false,
    },
    {
      name: "a nested atom over a self-carrier",
      fixture: "nested",
      callers:
        NODES_READ +
        `CREATE FUNCTION public.k() RETURNS SETOF uuid ${SHELL} AS $$ SELECT n.id FROM public.nodes n WHERE n.parent_id IN (SELECT public.g()) $$;\n` +
        policy(
          "nodes_upd",
          "nodes",
          "UPDATE",
          "USING (id IN (SELECT public.k())) WITH CHECK (parent_id IN (SELECT public.g()))"
        ),
      fn: "k",
      reason: "policyRoles",
      moves: false,
    },
  ])(
    "$name: refused, or Postgres keeps the call and the write within what the actor sees",
    async ({ fixture, callers, fn, reason, moves }) => {
      const result = await compile(
        await (fixture === "carrier" ? carrierFiles : selfFiles)(callers)
      )
      const errors = refusals(result)
      if (errors.length > 0) {
        expect(errors).toEqual([
          ["sql.policy-helper-correlated", `public.${fn}`, reason, undefined],
        ])
        return
      }
      await withRollback(async (client) => {
        await deploy(client, result.model!)
        if (fixture === "carrier") {
          const ids = await seedCarrier(client)
          // Без ключа для актора підмножина була б порожньою істиною.
          expect({
            called: await keysAs(
              client,
              ids.member,
              "SELECT id FROM public.f() AS id"
            ),
            unseen: await unseen(client, ids.member, "f", "docs"),
          }).toEqual({ called: [ids.docA, ids.docA2].sort(), unseen: [] })
          return
        }
        const ids = await seedSelf(client)
        if (fixture === "nested") {
          await client.query(
            "UPDATE public.nodes SET parent_id = $1 WHERE id = $2",
            [ids.root, ids.foreign]
          )
          expect(await unseen(client, ids.member, "k", "nodes")).toEqual([])
          return
        }
        expect({
          called: await keysAs(
            client,
            ids.member,
            "SELECT id FROM public.g() AS id"
          ),
          unseen: await unseen(client, ids.member, "g", "nodes"),
          ...(moves
            ? {
                moveInvisible: await keysAs(
                  client,
                  ids.member,
                  "UPDATE public.nodes SET parent_id = $1 WHERE id = $2 RETURNING id",
                  [ids.foreign, ids.child]
                ),
              }
            : {}),
        }).toEqual({
          called: [ids.root, ids.child].sort(),
          unseen: [],
          ...(moves ? { moveInvisible: "42501" } : {}),
        })
      })
    }
  )
})
