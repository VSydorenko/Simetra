import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { CommandContext } from "simetra/model"
import {
  VARIANTS,
  VARIANTS_FILE,
  VARIANTS_TABLE,
  personalVariants,
} from "../../src/compiler/__tests__/fixtures/personal-variants"
import {
  EVERYONE_ID,
  ROLE_FILE,
  TICKET_TABLE,
  adminRoles,
  commandCoreLayer,
  compileRights,
  grant,
  policyDomain,
  role,
  ticketTree,
  writeRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import { asRole, claimsFor, commandAs, type Refusal } from "./connection"
import {
  OUTSIDE_COLUMN,
  OUTSIDE_MARK,
  addOutsideColumn,
  wholeRowSql,
} from "./outside-column.support"
import { bodyErrors } from "./plpgsql-check"
import {
  MEMO_TABLE,
  NOTICE_PUBLISHER_ID,
  NOTICE_TABLE,
  publicReadPublishedLayer,
} from "./public-read-published.support"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  insert,
  profileLayer,
  seedCommandCore,
  type Seed,
} from "./rights-seed"

/**
 * `<t>_lock` (ADR-0204) на справжньому Postgres: замок наявного рядка й суд
 * права до коду застосунку. Рівень DB, бо відповідь складають політики,
 * множини прав і порівняння значень у базі. Порядок замків між сесіями —
 * `command-lock-concurrency.db.test.ts` у designer.
 */

const INVALID = (detail: string): Refusal => ({
  code: "22023",
  message: "command.invalid",
  detail,
})
const NO_RIGHT: Refusal = {
  code: "42501",
  message: "command.forbidden",
  detail: "no-right",
}
const CONTEXT: Refusal = {
  code: "42501",
  message: "command.context",
  detail: "phase",
}
const CONFLICT = (detail: string, hint: string): Refusal => ({
  code: "P0001",
  message: "command.conflict",
  detail,
  hint,
})
const NO_VERSION = INVALID("p_expected_version")
const NO_FIELDS = INVALID("p_expected_values")

type Row = Record<string, unknown>

interface LockCall {
  table?: string
  action: string | null
  id: string
  /** Немає — `NULL`. */
  version?: string
  values?: unknown
  keys?: (string | null)[]
  /** Типово — дія й рядок виклику. */
  context?: Partial<CommandContext>
  claims?: Record<string, unknown>
}

describe("<t>_lock", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }

  beforeAll(async () => {
    const { model, diagnostics } = await compileRights(
      policyDomain(
        writeRoles(),
        adminRoles(),
        commandCoreLayer(),
        ticketTree(),
        publicReadPublishedLayer(),
        {
          [VARIANTS_FILE]: personalVariants(),
          [ROLE_FILE("Everyone")]: role(EVERYONE_ID, "Everyone", "everyUser", {
            grants: [
              grant(
                [VARIANTS],
                ["read", "create", "update", "markDeletion"],
                "own"
              ),
            ],
          }),
        },
        profileLayer()
      )
    )
    expect(diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, model!)
    Object.assign(ids, await seedCommandCore(client))
    // `tw` пише тікети, а сповіщення лише публікує й позначає.
    await insert(client, "org_role_assignments", {
      org_id: key("A"),
      ...assignmentRow(key("tw@A"), { archetype: NOTICE_PUBLISHER_ID }),
    })
    ids.N = randomUUID()
    await insert(client, NOTICE_TABLE, { id: ids.N, org_id: key("A") })
    ids.V = randomUUID()
    await insert(client, VARIANTS_TABLE, {
      id: ids.V,
      description: "V",
      document_kind: "defaultVariant",
      target_id: randomUUID(),
      body: JSON.stringify({ kind: "defaultVariant", format: 1 }),
      created_by_id: key("tw"),
    })
  }, 120_000)

  afterAll(() => tx.close())

  const versionOf = async (id: string, table = TICKET_TABLE) =>
    (
      await tx
        .client()
        .query<{ v: string }>(
          `SELECT version::text AS v FROM public.${table} WHERE id = $1`,
          [id]
        )
    ).rows[0]!.v

  const answer = (result: { rows: { r: string }[] } | Refusal) =>
    "rows" in result ? (JSON.parse(result.rows[0]!.r) as Row) : result

  const lock = async (
    user: string,
    {
      table = TICKET_TABLE,
      action,
      id,
      version,
      values,
      keys,
      ...call
    }: LockCall
  ) =>
    answer(
      await commandAs<{ r: string }>(
        tx.client(),
        { ...claimsFor("user", key(user)), ...call.claims },
        {
          action: action ?? "update",
          object: table,
          root: id,
          ...call.context,
        },
        `SELECT public.${table}_lock($1::text, $2::uuid, $3::bigint, $4::jsonb, $5::text[]) AS r`,
        {
          params: [
            action,
            id,
            version ?? null,
            values === undefined ? null : JSON.stringify(values),
            keys ?? null,
          ],
        }
      )
    )

  /** Замок зміни `K1` за версією — вхід, від якого відступає кейс. */
  const byVersion = async (change: Partial<LockCall> = {}) =>
    lock("tw", {
      action: "update",
      id: key("K1"),
      version: await versionOf(key("K1")),
      keys: ["id", "description"],
      ...change,
    })

  it("every body passes plpgsql_check", async () => {
    const { names, failed } = await bodyErrors(tx.client(), "_lock")
    expect(names).toEqual(
      expect.arrayContaining([
        `${NOTICE_TABLE}_lock`,
        "task_lock",
        `${TICKET_TABLE}_lock`,
        `${VARIANTS_TABLE}_lock`,
      ])
    )
    expect(failed).toEqual([])
  })

  // `RETURN NULL` обробника спиняє вставку: змінна рядка порожня, і `to_jsonb`
  // такої змінної дав би об'єкт із порожніх полів, а не `NULL`. Об'єкт без
  // сигналу: сигнал порожнього рядка відмовив би раніше.
  it("a create stopped by a beforeWrite handler answers with empty fields", async () => {
    const client = tx.client()
    const id = randomUUID()
    const save = () =>
      commandAs(
        client,
        claimsFor("user", key("tw")),
        { action: "create", object: VARIANTS_TABLE, root: id },
        `SELECT public.${VARIANTS_TABLE}_save($1::jsonb, NULL, NULL) AS r`,
        {
          params: [
            JSON.stringify({
              id,
              description: "V",
              document_kind: "defaultVariant",
              target_id: randomUUID(),
              body: { kind: "defaultVariant", format: 1 },
            }),
          ],
        }
      )
    // Контроль: без обробника той самий виклик віддає рядок.
    const row = answer((await save()) as Refusal)
    expect(row).toMatchObject({ id })
    await client.query("SAVEPOINT stopped")
    try {
      await client.query(
        "CREATE FUNCTION public.variant_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;" +
          `CREATE TRIGGER zz_stop BEFORE INSERT ON public.${VARIANTS_TABLE} FOR EACH ROW EXECUTE FUNCTION public.variant_stop()`
      )
      expect(answer((await save()) as Refusal)).toEqual(
        Object.fromEntries(Object.keys(row).map((name) => [name, null]))
      )
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT stopped")
    }
  })

  // Форма публікації та сама в ядрі дії й у замку перед нею.
  it("a publish and its lock answer without a column outside the model", async () => {
    const client = tx.client()
    const id = key("N")
    await client.query("SAVEPOINT outside_column")
    try {
      await addOutsideColumn(client, NOTICE_TABLE)
      const after = `SELECT ${await wholeRowSql(client, NOTICE_TABLE)} AS row, r.${OUTSIDE_COLUMN} AS mark FROM public.${NOTICE_TABLE} r WHERE id = '${id}'`
      for (const call of [
        "_publish($1::uuid, $2::bigint)",
        "_lock('publish', $1::uuid, $2::bigint, NULL, NULL)",
      ]) {
        const result = await commandAs<{ r: string }>(
          client,
          claimsFor("user", key("tw")),
          { action: "publish", object: NOTICE_TABLE, root: id },
          `SELECT public.${NOTICE_TABLE}${call} AS r`,
          { params: [id, await versionOf(id, NOTICE_TABLE)], after }
        )
        if (!("rows" in result)) throw new Error(JSON.stringify(result))
        const [stored] = result.after!
        expect(stored!.mark, call).toBe(OUTSIDE_MARK)
        expect(JSON.parse(result.rows[0]!.r), call).toEqual(stored!.row)
      }
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT outside_column")
    }
  })

  it("answers the row as it is and changes nothing", async () => {
    const version = await versionOf(key("K1"))
    expect(await byVersion()).toMatchObject({
      id: key("K1"),
      org_id: key("A"),
      description: "",
      version,
    })
    expect(await versionOf(key("K1"))).toBe(version)
  })

  describe("the same input gets the same verdict from the lock and from the save", () => {
    interface Case {
      user?: string
      id?: () => string
      /** Зміна без ключа; `tabular` — як у `p_item`. */
      item: Row
      /** База полів; немає — звірка за версією `version`. */
      expected?: unknown
      version?: string
      claims?: Record<string, unknown>
    }
    const both = async ({
      user = "tw",
      id = () => key("K1"),
      item,
      expected,
      version = "999",
    }: Case) => {
      const root = id()
      const values = expected === undefined ? null : JSON.stringify(expected)
      const saved = answer(
        await commandAs<{ r: string }>(
          tx.client(),
          claimsFor("user", key(user)),
          { action: "update", object: TICKET_TABLE, root },
          `SELECT public.${TICKET_TABLE}_save($1::jsonb, $2::bigint, $3::jsonb) AS r`,
          { params: [JSON.stringify({ id: root, ...item }), version, values] }
        )
      )
      const locked = await lock(user, {
        action: "update",
        id: root,
        ...(expected === undefined ? { version } : { values: expected }),
        keys: ["id", ...Object.keys(item)],
      })
      return { saved, locked }
    }

    it.each<[string, Case, (current: string) => Refusal]>([
      [
        "another version",
        { item: { description: "x" } },
        (v) => CONFLICT("version", v),
      ],
      [
        "the same field changed",
        { item: { description: "x" }, expected: { description: "old" } },
        (v) => CONFLICT("fields", v),
      ],
      [
        "one of two fields changed",
        {
          item: { description: "x", code: "y" },
          expected: { description: "", code: "old" },
        },
        (v) => CONFLICT("fields", v),
      ],
      [
        "a field without an expected value",
        {
          item: { description: "x", code: "y" },
          expected: { description: "" },
        },
        () => NO_FIELDS,
      ],
      [
        "an expected value without a field",
        {
          item: { description: "x" },
          expected: { description: "", code: null },
        },
        () => NO_FIELDS,
      ],
      [
        "fields together with tabular rows",
        {
          item: { description: "x", tabular: {} },
          expected: { description: "" },
        },
        () => NO_FIELDS,
      ],
      ["no fields at all", { item: {}, expected: {} }, () => NO_FIELDS],
      [
        "expected values that are not an object",
        { item: {}, expected: [] },
        () => NO_FIELDS,
      ],
      [
        "an expected value of a wrong type",
        { item: { parent_id: null }, expected: { parent_id: "not a uuid" } },
        () => NO_FIELDS,
      ],
      [
        "an expected value of a column the command does not write",
        { item: { version: "1" }, expected: { version: "1" } },
        () => NO_FIELDS,
      ],
      // Зміст рядка не розкривається тому, кому дія не дозволена.
      [
        "a reader with a wrong base",
        {
          user: "rd",
          item: { description: "x" },
          expected: { description: "old" },
        },
        () => NO_RIGHT,
      ],
      [
        "a reader with a wrong version",
        { user: "rd", item: { description: "x" } },
        () => NO_RIGHT,
      ],
      [
        "a row of another tenant",
        {
          id: () => key("KB"),
          item: { description: "x" },
          expected: { description: "old" },
        },
        () => NO_RIGHT,
      ],
      [
        "a row that does not exist",
        {
          id: randomUUID,
          item: { description: "x" },
          expected: { description: "old" },
        },
        () => NO_RIGHT,
      ],
    ])("%s", async (_, input, expected) => {
      const { saved, locked } = await both(input)
      const refusal = expected(await versionOf(key("K1")))
      // `p_item` зі службовою колонкою `save` називає колонкою входу.
      if (!("version" in input.item)) expect(saved).toEqual(refusal)
      expect(locked).toEqual(refusal)
    })

    it("a change of other fields passes in both, and both name the version before", async () => {
      const client = tx.client()
      await client.query("SAVEPOINT foreign_change")
      try {
        await client.query(
          `UPDATE public.${TICKET_TABLE} SET code = 'Z9' WHERE id = $1`,
          [key("K1")]
        )
        const current = await versionOf(key("K1"))
        const { saved, locked } = await both({
          item: { description: "x" },
          expected: { description: "" },
        })
        expect(saved).toMatchObject({ previousVersion: current })
        expect(locked).toMatchObject({ version: current, code: "Z9" })
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT foreign_change")
      }
    })
  })

  it.each<[string, Partial<LockCall>, Refusal]>([
    ["neither a version nor fields", { version: undefined }, NO_VERSION],
    ["both a version and fields", { values: { description: "" } }, NO_FIELDS],
    ["no list of the input columns", { keys: undefined }, INVALID("p_keys")],
    [
      "a nameless column next to fields",
      {
        version: undefined,
        values: { description: "" },
        keys: ["id", "description", null],
      },
      NO_FIELDS,
    ],
  ])("update refuses %s", async (_, change, refusal) => {
    // Контроль: без зміни той самий виклик проходить.
    expect(await byVersion()).toMatchObject({ id: key("K1") })
    expect(await byVersion(change)).toEqual(refusal)
  })

  it.each([null, "", "UPDATE", "create", "post", "delete", "publish"])(
    "refuses the action %j, which the object does not have",
    async (action) => {
      expect(await byVersion({ action })).toEqual(INVALID("p_action"))
    }
  )

  // Права тут ні до чого: вхід судиться до контексту й рядка.
  it.each<[string, string, Refusal | "row"]>([
    [TICKET_TABLE, "markDeletion", "row"],
    ["region", "markDeletion", NO_VERSION],
    ["task", "markDeletion", NO_VERSION],
    ["task", "update", NO_VERSION],
    [NOTICE_TABLE, "markDeletion", NO_VERSION],
    [NOTICE_TABLE, "publish", NO_VERSION],
    [NOTICE_TABLE, "unpublish", NO_VERSION],
    [MEMO_TABLE, "publish", NO_VERSION],
  ])(
    "no version: %s %s — only a mark that can be a target takes it",
    async (table, action, expected) => {
      const id = key(table === NOTICE_TABLE ? "N" : "K1")
      const call = { table, action, id, keys: ["id"] }
      const answered = await lock("tw", call)
      if (expected === "row") expect(answered).toMatchObject({ id })
      else expect(answered).toEqual(expected)
    }
  )

  it("fields come only with an update", async () => {
    for (const [table, action, id] of [
      [TICKET_TABLE, "markDeletion", key("K1")],
      [NOTICE_TABLE, "publish", key("N")],
      [NOTICE_TABLE, "unpublish", key("N")],
    ] as const) {
      const call = { table, action, id, version: await versionOf(id, table) }
      expect(await lock("tw", call), action).toMatchObject({ id })
      expect(
        await lock("tw", { ...call, values: { description: "" } }),
        action
      ).toEqual(NO_FIELDS)
      expect(await lock("tw", { ...call, version: "999" }), action).toEqual(
        CONFLICT("version", call.version)
      )
    }
  })

  // Право судить дія виклику: `tw` сповіщення публікує, але не змінює.
  it("each action is judged by its own right", async () => {
    const id = key("N")
    const version = await versionOf(id, NOTICE_TABLE)
    const call = { table: NOTICE_TABLE, id, version, keys: ["id"] }
    for (const action of ["publish", "unpublish", "markDeletion"])
      expect(await lock("tw", { ...call, action }), action).toMatchObject({
        id,
      })
    expect(await lock("tw", { ...call, action: "update" })).toEqual(NO_RIGHT)
    for (const action of ["publish", "unpublish", "markDeletion", "update"])
      expect(await lock("rd", { ...call, action }), action).toEqual(NO_RIGHT)
  })

  it.each<[string, Partial<CommandContext>]>([
    ["of another action", { action: "markDeletion" }],
    ["of another row", { root: randomUUID() }],
    ["of another object", { object: "region" }],
  ])("refuses the command context %s", async (_, context) => {
    expect(await byVersion({ context })).toEqual(CONTEXT)
  })

  // Хибний вхід поруч: відмова агентові — перша, тож не залежить ні від входу,
  // ні від рядка (його сховала б і політика).
  it("an object closed to agents refuses before it reads the input", async () => {
    const call = {
      table: VARIANTS_TABLE,
      action: "update",
      id: key("V"),
      version: await versionOf(key("V"), VARIANTS_TABLE),
      keys: ["id"],
    }
    const act = { claims: { act: { sub: "agent" } } }
    expect(await lock("tw", call)).toMatchObject({ id: key("V") })
    expect(await lock("tw", { ...call, version: undefined })).toEqual(
      NO_VERSION
    )
    expect(await lock("tw", { ...call, ...act })).toEqual(NO_RIGHT)
    expect(await lock("tw", { ...call, ...act, version: undefined })).toEqual(
      NO_RIGHT
    )
  })

  it("is closed to the API roles", async () => {
    const client = tx.client()
    for (const purpose of ["user", "anonymous"] as const) {
      await client.query("SAVEPOINT api_role")
      try {
        await asRole(client, purpose, claimsFor("user", key("tw")))
        await expect(
          client.query(
            "SELECT public.ticket_lock('update', $1, 1, NULL, '{}')",
            [key("K1")]
          )
        ).rejects.toMatchObject({
          code: "42501",
          message: "permission denied for function ticket_lock",
        })
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT api_role")
      }
    }
  })
})
