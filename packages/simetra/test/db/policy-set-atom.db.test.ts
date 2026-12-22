import { randomUUID } from "node:crypto"
import pg from "pg"
import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { PROVIDER_API_ROLES, SQL_DEBT_FILE } from "simetra/model"
import { renderDesiredState } from "simetra/schema"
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
import {
  asRole,
  claimsFor,
  queryAs,
  restoreOwnerRole,
  withRollback,
} from "./connection"
import { deploy, insert } from "./rights-seed"

/**
 * Атом множини над носієм посилання (спека декларацій функцій §5.8): суддя
 * приймає носій у записі й читанні та відмовляє функції політики над власним
 * ключем у перевірці нового рядка (`checkOwnKey`). Юніт-тести судді доводять
 * вердикт; цей файл — що він означає в Postgres: прийнятий варіант
 * розгортається в транзакції тесту, і Postgres — суддя запису (RLS дає `42501`
 * чи пропускає). Прийнятий атом перевіряє лише свою колонку, тож колонку
 * тенанта автор перевіряє сам. Прямий виклик функції — `42501` у кожному варіанті: схема
 * закрита. Відмовлений варіант звіряє лише свою причину й не розгортається;
 * під мутацією судді він розгортається, і оракул червоніє.
 */

const USER_ROLE = PROVIDER_API_ROLES.user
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
      "project.meta.json": project(),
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

/** `sets.f` — документи команд актора. */
const F = `CREATE FUNCTION sets.f() RETURNS SETOF uuid ${SHELL} AS $$ SELECT d.id FROM public.docs d JOIN public.members m ON m.team_id = d.team_id WHERE m.user_id = ${ACTOR} $$;\n`

const CARRIER_GRANTS =
  `GRANT SELECT ON TABLE public.docs TO ${USER_ROLE};\n` +
  `GRANT SELECT, INSERT, UPDATE ON TABLE public.items TO ${USER_ROLE};\n`

const DOCS_READ = policy(
  "docs_read",
  "docs",
  "SELECT",
  "USING (id IN (SELECT sets.f()))"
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
 * `member` — у команді A. У A — документи `docA` і
 * `docA2`, у B — `docB`; рядок `item` P посилається на `docA`.
 */
async function seedCarrier(client: pg.Client) {
  const [teamA, teamB] = [randomUUID(), randomUUID()]
  const ids = {
    member: await signUp(client),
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

/** `sets.g` — вузли команд актора; від `parent_id` не залежить. */
const G = `CREATE FUNCTION sets.g() RETURNS SETOF uuid ${SHELL} AS $$ SELECT n.id FROM public.nodes n JOIN public.members m ON m.team_id = n.team_id WHERE m.user_id = ${ACTOR} $$;\n`

const NODES_READ = policy(
  "nodes_read",
  "nodes",
  "SELECT",
  "USING (id IN (SELECT sets.g()))"
)

const selfFiles = (callers: string) =>
  files(
    { "custom-tables/Nodes/Nodes.meta.json": NODES },
    G +
      callers +
      `GRANT SELECT, INSERT, UPDATE ON TABLE public.nodes TO ${USER_ROLE};\n`
  )

/** Складений ключ `(team_id, id)`: рядок називає `id`. */
const CARDS = customTable("Cards", {
  physicalName: "cards",
  rowLevelSecurity: "enabled",
  columns: [column(7261, "team_id"), column(7262, "id")],
  primaryKey: { name: "cards_pkey", columns: ["teamId", "id"] },
})

/** `sets.g` — картки команд актора. */
const CARD_KEYS = G.replace("public.nodes", "public.cards")

const cardFiles = (callers: string) =>
  files(
    { "custom-tables/Cards/Cards.meta.json": CARDS },
    CARD_KEYS +
      callers +
      `GRANT SELECT, UPDATE ON TABLE public.cards TO ${USER_ROLE};\n`
  )

/**
 * Дитина картки: ключ `(team_id, row_id)`, складений FK на пару батька й
 * колонка без FK.
 */
const DETAILS = customTable("Details", {
  physicalName: "details",
  rowLevelSecurity: "enabled",
  columns: [
    column(7271, "team_id"),
    column(7272, "row_id"),
    column(7273, "card_id"),
    column(7274, "loose_id"),
  ],
  primaryKey: { name: "details_pkey", columns: ["teamId", "rowId"] },
  foreignKeys: [
    {
      ...foreignKey("details_card_fk", "cardId", "Cards"),
      columns: ["teamId", "cardId"],
      references: {
        object: { kind: "CustomTable", name: "Cards" },
        columns: ["teamId", "id"],
      },
    },
  ],
})

/** `sets.t` — команди актора. */
const T = `CREATE FUNCTION sets.t() RETURNS SETOF uuid ${SHELL} AS $$ SELECT m.team_id FROM public.members m WHERE m.user_id = ${ACTOR} $$;\n`

const detailFiles = (fn: string, atom: string) =>
  files(
    {
      "custom-tables/Cards/Cards.meta.json": CARDS,
      "custom-tables/Details/Details.meta.json": DETAILS,
    },
    fn +
      policy(
        "details_upd",
        "details",
        "UPDATE",
        `USING (${atom}) WITH CHECK (${atom})`
      ) +
      `GRANT UPDATE ON TABLE public.details TO ${USER_ROLE};\n`
  )

/** Картка актора в його команді; `foreign` — команда, де його немає. */
async function seedCards(client: pg.Client) {
  const team = randomUUID()
  const ids = {
    member: await signUp(client),
    team,
    card: randomUUID(),
    foreign: randomUUID(),
  }
  await insert(client, "members", {
    id: randomUUID(),
    team_id: team,
    user_id: ids.member,
  })
  await insert(client, "cards", { team_id: team, id: ids.card })
  return ids
}

/**
 * У команді A — корінь `root` (без батька) і `child` під ним, у B — корінь
 * `foreign`: він існує (FK пропускає), але поза `g()` актора.
 */
async function seedSelf(client: pg.Client) {
  const [teamA, teamB] = [randomUUID(), randomUUID()]
  const ids = {
    member: await signUp(client),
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

/** Прямий виклик функції політики `sets.<fn>` від ролі користувача. */
const callAs = (client: pg.Client, actor: string, fn: string) =>
  keysAs(client, actor, `SELECT id FROM sets.${fn}() AS id`)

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
            "WITH CHECK (doc_id IN (SELECT sets.f()))"
          ) +
          policy(
            "items_upd",
            "items",
            "UPDATE",
            "USING (doc_id IN (SELECT sets.f())) WITH CHECK (doc_id IN (SELECT sets.f()))"
          ) +
          policy(
            "items_read",
            "items",
            "SELECT",
            "USING (doc_id IN (SELECT sets.f()))"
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
        direct: await callAs(client, ids.member, "f"),
      }).toEqual({
        insertVisible: 1,
        insertInvisible: "42501",
        insertNull: "42501",
        returning: [ids.returned],
        moveVisible: 1,
        moveInvisible: "42501",
        direct: "42501",
      })
    })
  })

  // Прийнята фікстура FK на себе: читання атомом над ключем, перевірка
  // оновлення — атомом над носієм на себе. `WHERE id` вимагає права читання,
  // тож Postgres перевіряє новий рядок і політикою читання, але вона — над
  // ключем, який перенесення не змінює: відмову дає лише перевірка запису.
  it("accepts a self-carrier atom in a check; the direct call is refused", async () => {
    const result = await compile(
      await selfFiles(
        NODES_READ +
          policy(
            "nodes_upd",
            "nodes",
            "UPDATE",
            "USING (id IN (SELECT sets.g())) WITH CHECK (parent_id IN (SELECT sets.g()))"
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
        direct: await callAs(client, ids.member, "g"),
      }).toEqual({
        moveVisible: 1,
        moveInvisible: "42501",
        direct: "42501",
      })
    })
  })

  it("accepts a carrier that is also a part of a composite foreign key", async () => {
    const teams = `CREATE FUNCTION sets.f() RETURNS SETOF uuid ${SHELL} AS $$ SELECT t.id FROM public.teams t JOIN public.members m ON m.team_id = t.id WHERE m.user_id = ${ACTOR} $$;\n`
    const atom = "team_id IN (SELECT sets.f())"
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
            "USING (id IN (SELECT sets.f()))"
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
        direct: await callAs(client, member, "f"),
        insertOwn: await add(teamA, pageA),
        insertForeign: await add(teamB, pageB),
      }).toEqual({
        pages: [pageA],
        direct: "42501",
        insertOwn: 1,
        insertForeign: "42501",
      })
    })
  })

  // Ремонт `sql.closed-function-call` (спека §5.8) від початку до бази:
  // definer-функція тригера лежала в закритій схемі; автор переніс її у
  // відкриту й задекларував без викликачів. Борг — той самий перелік, що й до
  // перенесення. Право на функцію Postgres звіряє, коли тригер створюють, а не
  // коли він спрацьовує: це вердикт бази.
  it("a trigger function moved out of the closed schema and declared without callers still fires", async () => {
    const files = (schema: string) =>
      selfFiles(
        NODES_READ +
          policy(
            "nodes_ins",
            "nodes",
            "INSERT",
            "WITH CHECK (parent_id IN (SELECT sets.g()))"
          ) +
          // Команду ставить тригер: політики її не судять, а актор не пише.
          `CREATE FUNCTION ${schema}.inherit_team() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$ BEGIN NEW.team_id := COALESCE((SELECT n.team_id FROM public.nodes n WHERE n.id = NEW.parent_id), NEW.team_id); RETURN NEW; END $$;\n` +
          `CREATE TRIGGER nodes_team BEFORE INSERT ON public.nodes FOR EACH ROW EXECUTE FUNCTION ${schema}.inherit_team();\n`
      )
    const before = await files("sets")
    expect(refusals(await compile(before))).toEqual([
      ["sql.closed-function-call", "sets.inherit_team", undefined, undefined],
    ])
    const result = await compile(
      new Map([
        ...(await files("app")),
        [SQL_DEBT_FILE, before.get(SQL_DEBT_FILE)!],
        [
          "sql/public/policies.functions.json",
          JSON.stringify({
            functions: [
              {
                id: uuid(7281),
                function: { schema: "app", name: "inherit_team" },
                callers: [],
              },
            ],
          }),
        ],
      ])
    )
    expect(result.diagnostics).toEqual([])
    expect(renderDesiredState(result.model!).sql).toMatch(
      /REVOKE (?:ALL|EXECUTE) ON FUNCTION app\.inherit_team\(\) FROM PUBLIC/
    )
    await withRollback(async (client) => {
      await deploy(client, result.model!)
      const ids = await seedSelf(client)
      const { rows } = await client.query(
        "SELECT has_function_privilege($1, 'app.inherit_team()', 'EXECUTE') AS execute",
        [USER_ROLE]
      )
      expect(rows).toEqual([{ execute: false }])
      const node = randomUUID()
      await asRole(client, "user", claimsFor("user", ids.member))
      await client.query(
        "INSERT INTO public.nodes (id, parent_id) VALUES ($1, $2)",
        [node, ids.root]
      )
      await restoreOwnerRole(client)
      const inserted = await client.query(
        "SELECT c.team_id = p.team_id AS inherited FROM public.nodes c JOIN public.nodes p ON p.id = c.parent_id WHERE c.id = $1",
        [node]
      )
      expect(inserted.rows).toEqual([{ inherited: true }])
    })
  })

  // Запис атрибута — теж виклик: `(NEW).teams[1]` кличе `teams(NEW)`. Тригер
  // виконує власник, тож закрита функція віддала б акторові команду, якої він
  // не бачить. Іншої відмови варіант не має: під мутацією судді він
  // розгортається, і рядок переїжджає.
  it("a definer trigger calls a closed function as an attribute: refused, or the row stays in its team", async () => {
    const result = await compile(
      await selfFiles(
        NODES_READ +
          policy(
            "nodes_upd",
            "nodes",
            "UPDATE",
            "USING (parent_id IN (SELECT sets.g()))"
          ) +
          `CREATE FUNCTION sets.teams(c public.nodes, extra int DEFAULT 0) RETURNS uuid[] LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT ARRAY(SELECT n.team_id FROM public.nodes n WHERE n.team_id <> c.team_id) $$;\n` +
          "CREATE FUNCTION public.take_team() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = sets AS $$ BEGIN NEW.team_id := (NEW).teams[1]; RETURN NEW; END $$;\n" +
          "CREATE TRIGGER nodes_team BEFORE UPDATE ON public.nodes FOR EACH ROW EXECUTE FUNCTION public.take_team();\n"
      )
    )
    const errors = refusals(result)
    if (errors.length > 0) {
      expect(errors).toEqual([
        ["sql.closed-function-call", "sets.teams", undefined, undefined],
      ])
      return
    }
    await withRollback(async (client) => {
      await deploy(client, result.model!)
      const ids = await seedSelf(client)
      await asRole(client, "user", claimsFor("user", ids.member))
      const written = await client.query(
        "UPDATE public.nodes SET parent_id = $1",
        [ids.root]
      )
      await restoreOwnerRole(client)
      expect(written.rowCount).toBe(1)
      const { rows } = await client.query(
        "SELECT c.team_id = p.team_id AS stays FROM public.nodes c JOIN public.nodes p ON p.id = $1 WHERE c.id = $2",
        [ids.root, ids.child]
      )
      expect(rows).toEqual([{ stays: true }])
    })
  })

  // `checkOwnKey` не доводить, що перевірено колонку тенанта (спека §5.8).
  // Батько з тим самим `id` є і в чужій команді, тож FK перенесення не
  // зупиняє: вирішує лише політика. Близнюк — перенесення у власну команду.
  it.each<{
    name: string
    fn: string
    atom: string
    foreign: number | string
  }>([
    {
      name: "the tenant column: Postgres refuses the move to a foreign team",
      fn: T,
      atom: "team_id IN (SELECT sets.t())",
      foreign: "42501",
    },
    {
      name: "only a column of a composite foreign key: the row moves to a foreign team (known limitation, not wanted)",
      fn: CARD_KEYS,
      atom: "card_id IN (SELECT sets.g())",
      foreign: 1,
    },
    {
      name: "only a column without a foreign key: the row moves to a foreign team (known limitation, not wanted)",
      fn: CARD_KEYS,
      atom: "loose_id IN (SELECT sets.g())",
      foreign: 1,
    },
  ])("accepts an atom over $name", async ({ fn, atom, foreign }) => {
    const result = await compile(await detailFiles(fn, atom))
    expect(refusals(result)).toEqual([])
    await withRollback(async (client) => {
      await deploy(client, result.model!)
      const ids = await seedCards(client)
      const second = randomUUID()
      await insert(client, "members", {
        id: randomUUID(),
        team_id: second,
        user_id: ids.member,
      })
      for (const team_id of [second, ids.foreign])
        await insert(client, "cards", { team_id, id: ids.card })
      await insert(client, "details", {
        team_id: ids.team,
        row_id: randomUUID(),
        card_id: ids.card,
        loose_id: ids.card,
      })
      const move = (team: string) =>
        writeAs(client, ids.member, "UPDATE public.details SET team_id = $1", [
          team,
        ])
      expect({
        own: await move(second),
        foreign: await move(ids.foreign),
      }).toEqual({ own: 1, foreign })
    })
  })

  // Суддя бачить лише definer-функцію, яку політика називає прямо (спека
  // §5.8). `BEGIN ATOMIC` зв'язує ім'я під час створення, тож обгортка працює й
  // без `USAGE`; рядкове тіло роль запиту не виконає.
  it.each<{ name: string; body: string; moved: number | string }>([
    {
      name: "BEGIN ATOMIC hides the key atom and the row moves under a foreign parent (known limitation, not wanted)",
      body: "BEGIN ATOMIC SELECT sets.g(); END",
      moved: 1,
    },
    {
      name: "a text body fails on the schema",
      body: "AS $$ SELECT sets.g() $$",
      moved: "42501",
    },
  ])("an invoker wrapper of a policy function: $name", async (row) => {
    const atom = "id IN (SELECT sets.w())"
    const result = await compile(
      await selfFiles(
        NODES_READ +
          `CREATE FUNCTION sets.w() RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = '' ${row.body};\n` +
          policy(
            "nodes_upd",
            "nodes",
            "UPDATE",
            `USING (${atom}) WITH CHECK (${atom})`
          )
      )
    )
    expect(refusals(result)).toEqual([])
    await withRollback(async (client) => {
      await deploy(client, result.model!)
      const ids = await seedSelf(client)
      expect(
        await writeAs(
          client,
          ids.member,
          "UPDATE public.nodes SET parent_id = $1 WHERE id = $2",
          [ids.foreign, ids.child]
        )
      ).toEqual(row.moved)
    })
  })

  // Варіанти, які суддя відмовляє. Відмова звіряється повністю (з `detail`):
  // друга причина лишила б варіант відмовленим під мутацією першої, і
  // мутація хибно «вижила б». Під мутацією судді варіант розгортається, і
  // перенесення під чужий корінь проходить: атом над ключем бачить той самий
  // ключ на знімку оператора.
  it.each<{ name: string; callers: string; cards?: true }>([
    {
      name: "a key atom beside a self-carrier atom in WITH CHECK",
      callers:
        NODES_READ +
        policy(
          "nodes_upd",
          "nodes",
          "UPDATE",
          "USING (id IN (SELECT sets.g())) WITH CHECK (id IN (SELECT sets.g()) OR parent_id IN (SELECT sets.g()))"
        ),
    },
    {
      name: "a key atom under AND and IS TRUE in WITH CHECK",
      callers:
        NODES_READ +
        policy(
          "nodes_upd",
          "nodes",
          "UPDATE",
          "USING (id IN (SELECT sets.g())) WITH CHECK (team_id IS NOT NULL AND (id IN (SELECT sets.g())) IS TRUE)"
        ),
    },
    {
      name: "FOR ALL USING (<key atom>) without WITH CHECK",
      callers: policy(
        "nodes_all",
        "nodes",
        "ALL",
        "USING (id IN (SELECT sets.g()))"
      ),
    },
    {
      name: "an atom over a part of a composite key",
      cards: true,
      callers:
        policy(
          "cards_read",
          "cards",
          "SELECT",
          "USING (id IN (SELECT sets.g()))"
        ) +
        policy(
          "cards_upd",
          "cards",
          "UPDATE",
          "USING (id IN (SELECT sets.g())) WITH CHECK (id IN (SELECT sets.g()))"
        ),
    },
  ])(
    "$name: refused, or Postgres keeps the write within what the actor sees",
    async ({ callers, cards }) => {
      const result = await compile(
        await (cards === true ? cardFiles : selfFiles)(callers)
      )
      const errors = refusals(result)
      if (errors.length > 0) {
        expect(errors).toEqual([
          ["sql.policy-helper-correlated", "sets.g", "checkOwnKey", undefined],
        ])
        return
      }
      await withRollback(async (client) => {
        await deploy(client, result.model!)
        if (cards === true) {
          const ids = await seedCards(client)
          expect(
            await keysAs(
              client,
              ids.member,
              "UPDATE public.cards SET team_id = $1 WHERE id = $2 RETURNING id",
              [ids.foreign, ids.card]
            )
          ).toEqual("42501")
          return
        }
        const ids = await seedSelf(client)
        expect(
          await keysAs(
            client,
            ids.member,
            "UPDATE public.nodes SET parent_id = $1 WHERE id = $2 RETURNING id",
            [ids.foreign, ids.child]
          )
        ).toEqual("42501")
      })
    }
  )
})
