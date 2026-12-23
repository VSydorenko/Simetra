import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import {
  COMMAND_SETTING,
  PLATFORM_LOGIN_ROLES,
  PLATFORM_ROLES,
  PROVIDER_OWNER_ROLES,
  RIGHTS_MAINTENANCE_SETTING,
  SESSION_CLAIMS_SETTING,
  type CommandContext,
} from "simetra/model"
import { renderDesiredState } from "simetra/schema"
import {
  NOTE_TABLE,
  postingK3Layer,
} from "../../src/compiler/__tests__/fixtures/posting-k3"
import {
  NOTE_LONG,
  NOTE_LONG_WRITER_ID,
  NOTE_WRITER_ID,
  RIGHTS_ADMIN_ID,
  ROLE_FILE,
  SUBJECT_PRICE_FILE,
  SUBJECT_PRICE_TABLE,
  TASK_EDITOR_ID,
  adminRoles,
  authorCarrier,
  compileRights,
  grant,
  objects,
  periodicRegister,
  policyDomain,
  rightsAdminReadingMembers,
  role,
  singleTenantRights,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { signUp } from "./auth"
import {
  type Refusal,
  asSessionLogin,
  claimsFor,
  commandAs,
  withRollback,
  setLocalSetting,
} from "./connection"
import {
  type Seed,
  assignmentRow,
  deploy,
  describeTransaction,
  insert,
  orgDeltaRow,
  profileLayer,
} from "./rights-seed"

/**
 * Згенеровані гранти ролі команд і примушене авторство на справжньому
 * Postgres (`docs/architecture/rights.md` «Політики запису й ядро команди»,
 * `docs/architecture/write-core.md` «Авторство й порядок `BEFORE`-тригерів»,
 * `docs/architecture/cluster-roles.md` «Роль входу рантайму без прав»). Чи
 * відмовляє привілей колонки, у якому порядку спрацьовують `BEFORE`-тригери
 * однакового часу і що бачить RLS, вирішує Postgres: компілятор бачить лише
 * текст. Повного гранту таблиць фікстури тут немає — діють лише згенеровані
 * гранти; `SET LOCAL ROLE` у `commandAs` перевіряє `session_user` —
 * суперкористувача стека на адресі тестів, тож членства власнику в ролі команд
 * не треба.
 */

const NOTES_MODEL = () =>
  compileRights(
    singleTenantRights({ ...authorCarrier(), ...authorCarrier("long") })
  )

/** Відмова саме гранту: текст Postgres без деталі тригера чи політики. */
const GRANT_DENIAL = {
  code: "42501",
  message: expect.stringMatching(/^permission denied for (table|column) /),
} as unknown as Refusal

describe("generated grants of the command role", () => {
  const tx = describeTransaction()
  let ids: Seed = {}

  beforeAll(async () => {
    const result = await NOTES_MODEL()
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    // U і V — автори з різними наставниками (M1, M2): копія носія
    // `createdBy.mentor` розрізняє, чий автор у рядку. H — історичний автор.
    ids = {}
    for (const user of ["U", "V", "H", "M1", "M2"])
      ids[user] = await signUp(client)
    for (const [user, mentor] of [
      ["U", "M1"],
      ["V", "M2"],
    ] as const)
      await client.query(
        "UPDATE public.users SET mentor_id = $1 WHERE id = $2",
        [ids[mentor], ids[user]]
      )
    for (const user of ["U", "V"])
      for (const archetype of [NOTE_WRITER_ID, NOTE_LONG_WRITER_ID])
        await insert(
          client,
          "global_role_assignments",
          assignmentRow(ids[user]!, { archetype })
        )
    // N1 пише власник без контексту: автор лишається тим, кого вказано
    ids.N1 = randomUUID()
    await insert(client, "note", {
      id: ids.N1,
      text: "n",
      created_by_id: ids.U,
      updated_by_id: ids.U,
    })
    ids.L1 = randomUUID()
    await insert(client, "note_lines", {
      id: ids.L1,
      parent_id: ids.N1,
      line_number: 1,
      text: "l",
    })
  })

  afterAll(() => tx.close())

  const key = (name: string) => {
    // Невідомий ключ дав би `NULL` замість id — і зелений кейс без причини
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const claims = (user: string) => claimsFor("user", key(user))
  const ctx = (
    action: string,
    object: string,
    root: string
  ): CommandContext => ({
    action,
    object,
    root,
  })

  /** Запит власника в точці збереження з відкатом. */
  const probe = async <T>(fn: (client: pg.Client) => Promise<T>) => {
    const client = tx.client()
    await client.query("SAVEPOINT probe")
    try {
      return await fn(client)
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT probe")
    }
  }

  // Колонки поза грантом прямий запис не змінює. Деталь відсутня — відмова не
  // від RLS чи тригера (`command.*`), а від привілею, який перевіряє Postgres
  // до політик і тригерів.
  it.each([
    [
      "update version",
      "update",
      "N1",
      "UPDATE public.note SET version = 5 WHERE id = {N1}",
    ],
    [
      "update created_by_id",
      "update",
      "N1",
      "UPDATE public.note SET created_by_id = {V} WHERE id = {N1}",
    ],
    [
      "insert created_by_id",
      "create",
      "new",
      "INSERT INTO public.note (id, text, created_by_id) VALUES ({new}, 'x', {U})",
    ],
    [
      "insert users",
      "create",
      "new",
      "INSERT INTO public.users (id) VALUES ({new})",
    ],
    [
      "delete catalog",
      "markDeletion",
      "N1",
      "DELETE FROM public.note WHERE id = {N1}",
    ],
    ["truncate", "update", "N1", "TRUNCATE public.note_lines"],
  ])("grant-denials: %s", async (_, action, root, sql) => {
    const fresh = randomUUID()
    const fill = (text: string) =>
      text.replace(
        /\{([^}]+)\}/g,
        (_, name: string) => `'${name === "new" ? fresh : key(name)}'`
      )
    const object = sql.includes("public.users") ? "users" : "note"
    const result = await commandAs(
      tx.client(),
      claims("U"),
      ctx(action, object, root === "new" ? fresh : key(root)),
      fill(sql)
    )
    expect(result).toEqual(GRANT_DENIAL)
  })

  // Рядок ТЧ видаляє команда власника: `DELETE` ТЧ є в гранті
  // (`docs/architecture/rights.md` «Політики запису й ядро команди»)
  it("grant-denials: a tabular row delete is granted", async () => {
    const result = await commandAs(
      tx.client(),
      claims("U"),
      ctx("update", "note", key("N1")),
      "DELETE FROM public.note_lines WHERE id = $1 RETURNING id",
      { params: [key("L1")] }
    )
    expect(result).toEqual({ rows: [{ id: key("L1") }] })
  })

  // Під командою автор — поточний користувач. Явний `created_by_id` грант не
  // пропускає, тож вставка без нього.
  it("author-forced", async () => {
    const fresh = randomUUID()
    const created = await commandAs(
      tx.client(),
      claims("U"),
      ctx("create", "note", fresh),
      "INSERT INTO public.note (id, text) VALUES ($1, 'x') RETURNING created_by_id, updated_by_id",
      { params: [fresh] }
    )
    expect(created).toEqual({
      rows: [{ created_by_id: key("U"), updated_by_id: key("U") }],
    })
    const updated = await commandAs(
      tx.client(),
      claims("V"),
      ctx("update", "note", key("N1")),
      "UPDATE public.note SET text = 'y' WHERE id = $1 RETURNING created_by_id, updated_by_id",
      { params: [key("N1")] }
    )
    expect(updated).toEqual({
      rows: [{ created_by_id: key("U"), updated_by_id: key("V") }],
    })
  })

  // Значення за замовчуванням і чужий `BEFORE`-тригер, що сортується раніше
  // за тригер авторства, не перебивають автора: тригер авторства — пізніший
  // за них, і порядок за іменем вирішує Postgres.
  it("author-not-overridden", async () => {
    const written = await probe(async (client) => {
      await client.query(
        "ALTER TABLE public.note ALTER COLUMN created_by_id SET DEFAULT $$" +
          key("H") +
          "$$::uuid"
      )
      await client.query(
        `CREATE FUNCTION public.probe_forge_author() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           NEW.created_by_id := '${key("H")}';
           NEW.updated_by_id := '${key("H")}';
           RETURN NEW;
         END $$`
      )
      await client.query(
        "CREATE TRIGGER note_a_forge BEFORE INSERT ON public.note FOR EACH ROW EXECUTE FUNCTION public.probe_forge_author()"
      )
      const fresh = randomUUID()
      return commandAs(
        client,
        claims("U"),
        ctx("create", "note", fresh),
        "INSERT INTO public.note (id, text) VALUES ($1, 'x') RETURNING created_by_id, updated_by_id",
        { params: [fresh] }
      )
    })
    expect(written).toEqual({
      rows: [{ created_by_id: key("U"), updated_by_id: key("U") }],
    })
  })

  // Без контексту (імпорт, мігратор) авторів пише той, хто пише рядок
  it("author-no-context", async () => {
    const written = await probe(async (client) => {
      const { rows } = await client.query<{ created_by_id: string }>(
        "INSERT INTO public.note (id, text, created_by_id) VALUES ($1, 'x', $2) RETURNING created_by_id",
        [randomUUID(), key("H")]
      )
      return rows
    })
    expect(written).toEqual([{ created_by_id: key("H") }])
  })

  // Копія носія `createdBy.mentor` виводиться з примушеного
  // автора лише тоді, коли тригер авторства спрацьовує раніше за тригер
  // носіїв — на 60-байтній назві теж (порядок за іменем вирішує Postgres).
  it.each([
    ["note", "note"],
    [NOTE_LONG, "note_long"],
  ])("author-carrier: %s", async (table, object) => {
    const fresh = randomUUID()
    const result = await commandAs(
      tx.client(),
      claims("U"),
      ctx("create", object, fresh),
      `INSERT INTO public.${table} (id, text) VALUES ($1, 'x') RETURNING created_by_id_mentor_id`,
      { params: [fresh] }
    )
    expect(result).toEqual({ rows: [{ created_by_id_mentor_id: key("M1") }] })
  })

  // Зміна лише `created_by_id` змінює й копію носія (у U і V
  // різні наставники), тож без колонок авторства в умові `WHEN` тригер
  // ефектів не спрацював би. Грант колонки — лише в цьому кейсі: інакше
  // відмовив би привілей, а не тригер.
  it("author-immutable", async () => {
    const result = await probe(async (client) => {
      await client.query(
        `GRANT UPDATE (created_by_id) ON public.note TO ${PLATFORM_ROLES.command}`
      )
      return commandAs(
        client,
        claims("U"),
        ctx("update", "note", key("N1")),
        "UPDATE public.note SET created_by_id = $1 WHERE id = $2",
        { params: [key("V"), key("N1")] }
      )
    })
    expect(result).toEqual({
      code: "42501",
      message: "command.forbidden",
      detail: "effect",
      column: "created_by_id",
    })
  })
})

const PRICE_WRITER_ID = uuid(6760)
const PRICE_APPENDER_ID = uuid(6761)
const PRICE_READER_ID = uuid(6762)

/**
 * `SubjectPrice` з обсягом виміру `region` і три ролі: усі дії над усім, лише
 * `append` і лише читання свого регіону. Підлеглий регістр `ReportNote` —
 * з шару проведення.
 */
const registerLayer = (): Layer => {
  const PRICE = objects(["InformationRegister", "SubjectPrice"])
  const priceRole = (id: string, name: string, grants: unknown[]) => ({
    [ROLE_FILE(name)]: role(id, name, { scopeKind: "org" }, { grants }),
  })
  return {
    ...priceRole(PRICE_WRITER_ID, "PriceWriter", [
      grant(PRICE, ["read", "append", "write"], "any"),
      grant(objects(["InformationRegister", "ReportNote"]), ["read"], "any"),
    ]),
    ...priceRole(PRICE_APPENDER_ID, "PriceAppender", [
      grant(PRICE, ["append"], "any"),
    ]),
    ...priceRole(PRICE_READER_ID, "PriceReader", [
      grant(PRICE, ["read"], { dimension: "region" }),
    ]),
  }
}

/**
 * Гранти й права незалежного регістра (спека запису регістра §5.4, кейс 13 і
 * частина кейса 24). Привілей колонки судить Postgres до політик: тригера
 * ефектів регістр не має, тож незмінність ключа тримає лише грант.
 */
describe("command role over an independent register", () => {
  const tx = describeTransaction()
  const ids: Seed = {}

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        periodicRegister(),
        {
          [SUBJECT_PRICE_FILE]: {
            access: [{ attribute: "region", dimension: "region" }],
          },
        },
        postingK3Layer(),
        registerLayer(),
        profileLayer()
      )
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    const create = async (
      key: string,
      table: string,
      values: Record<string, unknown> = {}
    ) => {
      ids[key] = randomUUID()
      await insert(client, table, { id: ids[key], ...values })
    }
    await create("A", "organization")
    for (const region of ["r1", "r2"])
      await create(region, "region", { org_id: ids.A })
    // Кастомна роль поверх читача свого регіону: дельта дає запис усього.
    await create("wide", "org_roles", {
      org_id: ids.A,
      archetype: PRICE_READER_ID,
    })
    for (const [line, action] of [
      [1, "append"],
      [2, "write"],
    ] as const)
      await insert(
        client,
        "org_roles_delta",
        orgDeltaRow(ids.A!, ids.wide!, line, [
          "allow",
          SUBJECT_PRICE_TABLE,
          action,
          "any",
        ])
      )
    for (const [user, assignment] of [
      ["writer", { archetype: PRICE_WRITER_ID }],
      ["appender", { archetype: PRICE_APPENDER_ID }],
      ["wideUser", { customRole: ids.wide! }],
    ] as const) {
      ids[user] = await signUp(client)
      await create(`${user}@A`, "org_member", {
        org_id: ids.A,
        user_id: ids[user],
      })
      await insert(client, "org_role_assignments", {
        org_id: ids.A,
        ...assignmentRow(ids[`${user}@A`]!, assignment),
      })
    }
    await insert(client, SUBJECT_PRICE_TABLE, priceRow("r1", 1))
    await insert(client, SUBJECT_PRICE_TABLE, priceRow("r2", 2))
  })

  afterAll(() => tx.close())

  const priceRow = (region: string, price: number) => ({
    org_id: ids.A,
    period: "2026-12-01T00:00:00Z",
    region_id: ids[region],
    subject_type: "region",
    subject_id: ids[region],
    price,
  })
  const run = (user: string, action: string, sql: string, after?: string) =>
    commandAs(
      tx.client(),
      claimsFor("user", ids[user]!),
      { action, object: SUBJECT_PRICE_TABLE, root: randomUUID() },
      sql.replace(/\{(\w+)\}/g, (_, name: string) => {
        if (ids[name] === undefined) throw new Error(`unknown key ${name}`)
        return `'${ids[name]}'`
      }),
      after === undefined ? {} : { after }
    )
  const T = `public.${SUBJECT_PRICE_TABLE}`
  const NEW_ROW = `INSERT INTO ${T} (org_id, period, region_id, subject_type, subject_id, price, comment) VALUES ({A}, '2026-12-02T00:00:00Z', {r2}, 'region', {r2}, 5, 'c')`
  const PRICES = `SELECT price::int AS price FROM ${T} ORDER BY price`
  const prices = (...values: number[]) => values.map((price) => ({ price }))

  // Позитивний контроль: без нього «відмовлено» довела б і таблиця без грантів.
  it.each([
    ["insert of a whole record", NEW_ROW, prices(1, 2, 5)],
    [
      "update of a resource and an attribute",
      `UPDATE ${T} SET price = 7, comment = 'c' WHERE region_id = {r1}`,
      prices(2, 7),
    ],
    ["delete", `DELETE FROM ${T} WHERE region_id = {r1}`, prices(2)],
  ])("grants %s", async (_, sql, after) => {
    expect(await run("writer", "write", sql, PRICES)).toEqual({
      rows: [],
      after,
    })
  })

  it.each([
    ["scope", "org_id = org_id"],
    ["dimension", "region_id = {r2}"],
    ["polymorphic dimension type", "subject_type = 'project'"],
    ["polymorphic dimension id", "subject_id = {r2}"],
    ["period", "period = now()"],
  ])("denies a direct update of the %s", async (_, assignment) => {
    expect(
      await run(
        "writer",
        "write",
        `UPDATE ${T} SET ${assignment} WHERE region_id = {r1}`
      )
    ).toEqual(GRANT_DENIAL)
  })

  // Чому обробнику `beforeWrite` ключ забороняє компілятор
  // (`subscription.handler-assigns-record-key`): грант колонки Postgres звіряє
  // зі списком `SET`, а присвоєння тригера не судить. Тригер ставить власник
  // повз модель, бо модель з таким обробником не компілюється.
  it("a BEFORE trigger moves the key the column grant protects", async () => {
    const client = tx.client()
    const KEYS = `SELECT price::int AS price, region_id FROM ${T} ORDER BY price`
    const update = () =>
      run(
        "writer",
        "write",
        `UPDATE ${T} SET price = 7 WHERE region_id = {r1}`,
        KEYS
      )
    const r2 = { price: 2, region_id: ids.r2 }
    expect(await update()).toEqual({
      rows: [],
      after: [r2, { price: 7, region_id: ids.r1 }],
    })
    await client.query("SAVEPOINT key_trigger")
    try {
      await client.query(
        `CREATE FUNCTION public.move_price_key() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$ BEGIN NEW.region_id := '${ids.r2}'; RETURN NEW; END $$`
      )
      await client.query(
        `CREATE TRIGGER move_price_key BEFORE UPDATE ON ${T} FOR EACH ROW EXECUTE FUNCTION public.move_price_key()`
      )
      expect(await update()).toEqual({
        rows: [],
        after: [r2, { price: 7, region_id: ids.r2 }],
      })
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT key_trigger")
    }
  })

  // Рухи пише лише проведення: ознака запису — форма ядра з даних об'єкта, а
  // не вид регістра.
  it.each([
    [
      "insert",
      `INSERT INTO public.${NOTE_TABLE} (org_id, note) VALUES ({A}, 'x')`,
    ],
    ["update", `UPDATE public.${NOTE_TABLE} SET note = 'x'`],
    ["delete", `DELETE FROM public.${NOTE_TABLE}`],
  ])("denies a direct %s of a subordinate register", async (_, sql) => {
    expect(await run("writer", "write", sql)).toEqual(GRANT_DENIAL)
  })

  it("append adds a record it can neither read, change nor delete", async () => {
    expect(await run("appender", "append", NEW_ROW, PRICES)).toEqual({
      rows: [],
      after: prices(1, 2, 5),
    })
    expect(await run("appender", "append", PRICES)).toEqual({ rows: [] })
    for (const sql of [`UPDATE ${T} SET price = 9`, `DELETE FROM ${T}`])
      expect(await run("appender", "append", sql, PRICES), sql).toEqual({
        rows: [],
        after: prices(1, 2),
      })
  })

  // Дельта бази компілятора не бачить: `write`, ширший за `read`, знімає
  // замикання прав, а `append` без вимоги читання лишається.
  it("the closure drops write wider than read and keeps append", async () => {
    const mine = await run(
      "wideUser",
      "write",
      `SELECT m.action, m.extent FROM simetra.rights_mine() m WHERE m.object = '${SUBJECT_PRICE_TABLE}' ORDER BY m.action`
    )
    expect(mine).toEqual({
      rows: [
        { action: "append", extent: "any" },
        { action: "read", extent: "dimension" },
      ],
    })
  })
})

/**
 * Справжня роль входу рантайму (`docs/architecture/rights-administration.md`
 * «Обслуговування під мігратором»): режим обслуговування судить `session_user`,
 * тож тегована роль нічого не доводить — сесія тут іде від кластерної ролі
 * входу платформи, яку дають ролі стека (`db:pg:start`). Інший вхід у межах
 * транзакції тесту — `asSessionLogin`; модель розгортає власник профілю, роль
 * адреси тестів.
 */
describe("runtime login role", () => {
  const RUNTIME = PLATFORM_LOGIN_ROLES.runtime
  let model: CompiledModel

  beforeAll(async () => {
    const result = await NOTES_MODEL()
    expect(result.diagnostics).toEqual([])
    model = result.model!
  })

  it("has no direct rights and cannot enable maintenance", async () => {
    await withRollback(async (client) => {
      const { rows: present } = await client.query(
        "SELECT 1 FROM pg_roles WHERE rolname = $1",
        [RUNTIME]
      )
      if (present.length === 0)
        throw new Error(
          `role ${RUNTIME} is missing: it comes from the roles of the stack; restart the stack with pnpm db:pg:start`
        )
      await client.query(renderDesiredState(model).sql)
      const subject = await signUp(client)
      await client.query(`CREATE FUNCTION public.probe_maintenance_grant() RETURNS void
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
        BEGIN
          PERFORM set_config('${RIGHTS_MAINTENANCE_SETTING}', 'on', true);
          INSERT INTO public.global_role_assignments (id, subject, archetype)
          VALUES (gen_random_uuid(), '${subject}', '${NOTE_WRITER_ID}');
        END $$`)
      await client.query(
        `GRANT EXECUTE ON FUNCTION public.probe_maintenance_grant() TO ${PLATFORM_ROLES.command}`
      )
      const tables = model.physical.tables.map((t) => `${t.schema}.${t.name}`)

      // (a) Таблиці виду без `SET LOCAL ROLE` закриті
      // (`docs/architecture/cluster-roles.md` «Роль входу рантайму без прав») —
      // каталогом, а не пробою: відмова `USAGE` схеми маскувала б прямі гранти
      // таблиць.
      await asSessionLogin(client, RUNTIME, async () => {
        const { rows } = await client.query<{ object: string }>(
          `SELECT n.nspname || '.' || c.relname AS object
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE (n.nspname || '.' || c.relname = ANY ($1::text[]) OR n.nspname = 'simetra')
              AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND has_table_privilege($2, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
           UNION ALL
           SELECT 'function ' || p.proname
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'simetra' AND has_function_privilege($2, p.oid, 'EXECUTE')
           UNION ALL
           SELECT 'schema simetra' WHERE has_schema_privilege($2, 'simetra', 'USAGE')`,
          [tables, RUNTIME]
        )
        expect(rows).toEqual([])
        // Перелік таблиць справді непорожній: інакше «жодного права» нічого б не довело
        expect(tables).toContain("public.note")
        // Відмова зриває транзакцію: точка збереження дає повернути вхід
        await client.query("SAVEPOINT runtime_read")
        let failure: unknown
        try {
          await client.query("SELECT id FROM public.note")
        } catch (error) {
          failure = error
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT runtime_read")
        }
        expect(failure).toBeInstanceOf(pg.DatabaseError)
        expect(failure).toMatchObject({
          code: "42501",
          message: expect.stringMatching(/^permission denied for /),
        })
      })

      // (b) Режим обслуговування не вмикається для сесії ролі входу
      // платформи; той самий зонд із сесії власника профілю проходить.
      const probe = (login: string, expected?: string) =>
        asSessionLogin(client, login, async () => {
          if (login === RUNTIME)
            await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
          const identity = await client.query<{ login: string }>(
            "SELECT session_user AS login"
          )
          expect(identity.rows[0]?.login).toBe(login)
          // Відмова зриває транзакцію, а `SET CONSTRAINTS` у відпущеній
          // точці збереження пережив би відкат зовнішньої: ця точка
          // відкочується завжди
          await client.query("SAVEPOINT maintenance_login")
          let failure: pg.DatabaseError | undefined
          try {
            await client.query("SELECT public.probe_maintenance_grant()")
            await client.query("SET CONSTRAINTS ALL IMMEDIATE")
          } catch (error) {
            if (!(error instanceof pg.DatabaseError)) throw error
            failure = error
          } finally {
            await client.query("ROLLBACK TO SAVEPOINT maintenance_login")
          }
          if (expected === undefined) expect(failure).toBeUndefined()
          else
            expect(failure).toMatchObject({
              code: "42501",
              message: "command.forbidden",
              detail: expected,
            })
        })
      await probe(RUNTIME, "rights-context")
      await probe(PROVIDER_OWNER_ROLES)
    })
  }, 120_000)

  // Справжня загроза рантайму: роль входу з контекстом команди вмикає режим
  // і самопризначає ширшу роль ядром. Режим судить `session_user`, тож
  // запис іде звичайним шляхом і ⊆ відмовляє `escalation`. Модель — з ядром
  // призначень рівня `org` і адміністратором, що адресує учасника (`read` на
  // членстві); у моделі файлу ні того, ні іншого немає.
  it("the runtime login cannot enable maintenance even with a command context", async () => {
    const result = await compileRights(
      policyDomain(adminRoles(), rightsAdminReadingMembers(), profileLayer())
    )
    expect(result.diagnostics).toEqual([])
    await withRollback(async (client) => {
      // Засів прав — під режимом обслуговування від входу власника
      // функцій: його дає `insert`
      await deploy(client, result.model!)
      const org = randomUUID()
      const member = randomUUID()
      const admin = await signUp(client)
      await insert(client, "organization", { id: org })
      await insert(client, "org_member", {
        id: member,
        org_id: org,
        user_id: admin,
      })
      await insert(client, "org_role_assignments", {
        org_id: org,
        ...assignmentRow(member, { archetype: RIGHTS_ADMIN_ID }),
      })
      // Відкладені запобіжники засіву судяться зараз: далі — лише кейс
      await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      await client.query("SET CONSTRAINTS ALL DEFERRED")

      const failure = await asSessionLogin(client, RUNTIME, async () => {
        await setLocalSetting(
          client,
          SESSION_CLAIMS_SETTING,
          JSON.stringify(claimsFor("user", admin))
        )
        await setLocalSetting(client, RIGHTS_MAINTENANCE_SETTING, "on")
        await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
        const assignment = randomUUID()
        const context: CommandContext = {
          action: "administerRights",
          object: "org_role_assignments",
          root: assignment,
        }
        await setLocalSetting(client, COMMAND_SETTING, JSON.stringify(context))
        // Відмова зриває транзакцію: точка збереження дає повернути вхід
        await client.query("SAVEPOINT runtime_save")
        try {
          await client.query(
            "SELECT public.org_role_assignments_save($1::jsonb, NULL, NULL) AS r",
            [
              JSON.stringify({
                id: assignment,
                org_id: org,
                subject: member,
                archetype: TASK_EDITOR_ID,
              }),
            ]
          )
          // Лише в тесті: `COMMIT` у відкатній транзакції — відкладені
          // запобіжники судять зараз (один оператор ядра без CTE)
          await client.query("SET CONSTRAINTS ALL IMMEDIATE")
          return undefined
        } catch (error) {
          return error
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT runtime_save")
        }
      })
      expect(failure).toBeInstanceOf(pg.DatabaseError)
      expect(failure).toMatchObject({
        code: "42501",
        message: "command.forbidden",
        detail: "escalation",
      })
    })
  }, 120_000)
})
