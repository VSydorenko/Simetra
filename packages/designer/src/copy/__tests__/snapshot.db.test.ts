import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { connect, createServer, type AddressInfo, type Socket } from "node:net"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TLSSocket } from "node:tls"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { afterAll, beforeAll, expect, it } from "vitest"
import type { PlanArtifact } from "simetra/schema"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  acceptDebt,
  catalog,
  customTable,
  testOwnerLoginUrl,
  testRoleName,
  uuid,
} from "../../../../simetra/test/support"
import {
  INVITATIONS,
  withRoles,
  type Layer,
} from "../../../../simetra/src/compiler/__tests__/fixtures/rights"
import { asSuperuser, dropRoles, query } from "../../__tests__/support/db"
import {
  EMPTY,
  establish,
  inTarget,
  writer,
} from "../../schema-engine/__tests__/build-plan.support"
import {
  cat,
  col,
  ct,
  fromFile,
  idCol,
  moved,
  planGroup,
} from "../../schema-engine/__tests__/move-group.support"
import { copyTarget, type TargetCopy } from "../snapshot"
import {
  containersOf,
  expectGone,
  labelled,
  removeCopies,
  runningCopy,
} from "./copy-container.support"

// DB-рівень: що саме лягає в копію, вирішують `pg_dump`, права й обмеження
// справжнього Postgres. Ціль одна на файл: кожна копія — секунди

/** Чужа роль застосунку: читає людей на цілі й має власний секрет. */
const STRANGER = testRoleName("copy_stranger")
const PERSON = "00000000-0000-4000-8000-0000000000a1"
const UNUSED_PERSON = "00000000-0000-4000-8000-0000000000a2"
/** Є в кожному рядку, що копіюється: за ним проміжний порт упізнає дані. */
const ROW = "synthetic-row"

/** Права й запрошення — заради таблиць платформи з хешами секретів. */
async function compiled(layer: Layer): Promise<CompiledModel> {
  const result = await compile(await acceptDebt(withRoles(INVITATIONS, layer)))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}
const before = () =>
  compiled({
    [ct("Item")]: customTable("Item", {
      id: uuid(7002),
      physicalName: "items",
      kindLabel: "item",
      scope: "none",
      columns: [
        idCol(7020),
        col(7021, "title", "title", { type: "Text", notNull: true }),
        col(7023, "price", "price", { type: "Text" }),
      ],
      primaryKey: { name: "items_pkey", columns: ["id"] },
    }),
  })
const after = () =>
  compiled({
    [cat("Item")]: catalog("Item", {
      id: uuid(7002),
      physicalName: "item",
      scope: "none",
      numbering: false,
      descriptionLength: 100,
      attributes: [
        col(7024, "cost", "cost", {
          type: "Numeric",
          precision: 15,
          scale: 2,
        }),
      ],
    }),
  })
const group = [
  moved(
    "items",
    { id: "id", description: "title", cost: "price::numeric" },
    {},
    "public"
  ),
]

// Як на справжній цілі: таблиці провайдера належать його ролі, а роль плану не
// читає жодної з них
const PROVIDER = `
  do $$ declare t record; begin
    for t in select tablename from pg_tables where schemaname = 'better_auth' loop
      execute format('alter table better_auth.%I owner to simetra_auth', t.tablename);
    end loop;
  end $$;
  alter schema better_auth owner to simetra_auth;
  grant usage on schema better_auth to simetra_owner;
  grant references, trigger on better_auth."user" to simetra_owner;`

// Чистий клон плану цього не відтворює, а копія мусить: з'являється після плану
// й зникає з копії перед планом на ній
const BEYOND_PLAN = `
  alter table public.extra add constraint extra_region foreign key (region) references legacy.regions;
  create extension postgres_fdw with schema extensions;
  create server remote foreign data wrapper postgres_fdw options (host 'remote.example.test');
  create user mapping for simetra_owner server remote options (user 'x', password 'hidden mapping');
  grant usage on foreign data wrapper postgres_fdw to simetra_owner;
  alter server remote owner to simetra_owner;`

const setup = (database: string) => `
  create role ${STRANGER} nologin;
  grant simetra_user to ${STRANGER};
  grant usage on schema better_auth to ${STRANGER};
  grant select on better_auth."user" to ${STRANGER};

  insert into better_auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
    values ('${PERSON}', 'Hidden Person', 'hidden@example.test', true, now(), now());
  alter table better_auth."user" disable trigger user;
  insert into better_auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
    values ('${UNUSED_PERSON}', 'Hidden Unused', 'unused@example.test', true, now(), now());
  alter table better_auth."user" enable trigger user;

  insert into better_auth.account (id, "accountId", "providerId", "userId", password, "updatedAt")
    values (gen_random_uuid(), 'x', 'credential', '${PERSON}', 'hidden password', now());
  insert into better_auth.session (id, token, "userId", "expiresAt", "updatedAt")
    values (gen_random_uuid(), 'hidden token', '${PERSON}', now(), now());

  create schema hooks authorization simetra_owner;
  create table hooks.calls (at timestamptz);
  create function hooks.person_added() returns trigger language plpgsql
    as $$ begin insert into hooks.calls values (now()); return new; end $$;
  revoke execute on function hooks.person_added() from public;
  create trigger external_person_added after insert on better_auth."user"
    for each row execute function hooks.person_added();

  create function better_auth.noted() returns trigger language plpgsql as $$ begin return new; end $$;
  revoke execute on function better_auth.noted() from public;
  create trigger provider_noted after delete on better_auth."user"
    for each row execute function better_auth.noted();
  alter table better_auth."user" disable trigger provider_noted;

  create schema legacy authorization simetra_owner;
  create table legacy.countries (id int primary key, name text);
  create table legacy.regions (id int primary key, country int not null references legacy.countries, name text);
  create table legacy.letters (body text);
  create table public.extra (id int primary key, region int,
    person uuid references better_auth."user", note text);
  alter table legacy.countries owner to simetra_owner;
  alter table legacy.regions owner to simetra_owner;
  alter table legacy.letters owner to simetra_owner;
  alter table hooks.calls owner to simetra_owner;
  alter table public.extra owner to simetra_owner;
  grant select on public.extra to ${STRANGER};
  insert into legacy.countries values (1, '${ROW}');
  insert into legacy.regions values (1, 1, '${ROW}');
  insert into legacy.letters values ('hidden letter');
  insert into public.extra values (1, 1, '${PERSON}', '${ROW}');
  insert into public.items (id, title, price)
    select gen_random_uuid(), '${ROW} ' || g, (g / 7.0)::numeric(12, 2)::text from generate_series(1, 4000) g;

  insert into simetra.principal_keys (id, user_id, kind, secret_hash, issued_by, issued_at, expires_at)
    select gen_random_uuid(), '${PERSON}', enum, sha256('hidden key'), '${PERSON}', now(), now()
    from (select substring(pg_get_constraintdef(oid) from '''([^'']+)''') enum from pg_constraint
          where conname = 'principal_keys_kind_check') k;
  insert into simetra.invitations (member, scope_kind_id, scope, secret_hash, assignments, issued_by, expires_at)
    values (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), sha256('hidden invitation'), '[]', '${PERSON}', now());

  create publication copy_pub for table public.items;
  alter publication copy_pub owner to simetra_owner;

  alter database "${database}" set app.api_key = 'hidden setting';
  alter database "${database}" set search_path = public, "$user";
  alter role ${STRANGER} set app.token = 'hidden setting';
  alter role ${STRANGER} set timezone = 'Europe/Kyiv';
  analyze;`

/** Кожен рядок і кожен об'єкт каталогу цілі; `xmin` видає й переписаний рядок. */
const state = (url: string) =>
  query(
    url,
    `select (select count(*) || md5(string_agg(i::text, '' order by id)) from public.items i) items,
            (select md5(string_agg(u::text, '' order by id)) from better_auth."user" u) people,
            (select md5(string_agg(c.oid::text || c.relname || c.xmin::text || coalesce(c.relacl::text, ''), '' order by c.oid))
               from pg_class c where relnamespace::regnamespace::text not in ('pg_catalog', 'pg_toast')) catalog,
            (select md5(string_agg(s::text, '' order by s::text)) from pg_db_role_setting s
              where setdatabase = (select oid from pg_database where datname = current_database())) settings`
  )

let certificate: { dir: string; ca: string; cert: string; key: string }
let su: string
let model: { before: CompiledModel; after: CompiledModel }
let artifact: PlanArtifact
let release: () => void
let target: Promise<void>

/**
 * Ціль поза цією машиною: порт, що приймає лише TLS зі своїм сертифікатом.
 * `hold` — текст, на якому відповіді цілі завмирають, як при обриві зв'язку;
 * `onConnection` іде перед кожним з'єднанням і дістає його номер.
 */
async function remoteTarget({
  hold,
  onConnection = () => Promise.resolve(),
}: {
  hold?: string
  onConnection?: (n: number) => Promise<unknown>
}) {
  const stack = new URL(testOwnerLoginUrl())
  const sockets = new Set<Socket>()
  let connections = 0
  let reached: () => void
  const held = new Promise<void>((resolve) => (reached = resolve))
  const server = createServer((raw) => {
    sockets.add(raw)
    raw.on("error", () => undefined)
    raw.once("data", async (request: Buffer) => {
      // Лише `SSLRequest`: відкритий текст ціль не приймає
      if (request.length !== 8) return raw.destroy()
      await onConnection(++connections)
      raw.write("S")
      const secure = new TLSSocket(raw, {
        isServer: true,
        cert: certificate.cert,
        key: certificate.key,
      })
      const upstream = connect(Number(stack.port), stack.hostname)
      sockets.add(upstream)
      for (const s of [secure, upstream]) s.on("error", () => undefined)
      secure.once("close", () => upstream.destroy())
      upstream.once("close", () => secure.end())
      secure.pipe(upstream)
      upstream.on("data", (chunk: Buffer) => {
        if (hold !== undefined && chunk.includes(hold)) {
          upstream.pause()
          return reached()
        }
        secure.write(chunk)
      })
    })
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const url = new URL(stack)
  url.hostname = "localhost"
  url.port = String((server.address() as AddressInfo).port)
  url.pathname = new URL(su).pathname
  url.searchParams.set("sslmode", "verify-full")
  url.searchParams.set("sslrootcert", certificate.ca)
  return {
    url: url.toString(),
    held,
    close() {
      server.close()
      for (const socket of sockets) socket.destroy()
    },
  }
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "simetra-copy-"))
  const at = (name: string) => join(dir, name)
  await promisify(execFile)("openssl", [
    ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
    ...["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
    ...["-keyout", at("key"), "-out", at("cert")],
  ])
  certificate = {
    dir,
    ca: at("cert"),
    cert: await readFile(at("cert"), "utf8"),
    key: await readFile(at("key"), "utf8"),
  }
  model = { before: await before(), after: await after() }
  await new Promise<void>((ready, failed) => {
    target = inTarget(EMPTY, async (url) => {
      su = asSuperuser(url)
      await query(su, PROVIDER)
      await establish(url, model.before)
      await query(su, setup(new URL(url).pathname.slice(1)))
      await new Promise<void>((resolve) => {
        release = resolve
        ready()
      })
    })
    target.catch(failed)
  })
  artifact = fromFile(
    await planGroup(withDatabase(testOwnerLoginUrl(), su), model.after, group)
  )
  await query(su, BEYOND_PLAN)
}, 120_000)

afterAll(async () => {
  release?.()
  await target
  await dropRoles(STRANGER)
  await removeCopies()
  await rm(certificate.dir, { recursive: true, force: true })
}, 60_000)

const withDatabase = (url: string, of: string) => {
  const changed = new URL(url)
  changed.pathname = new URL(of).pathname
  return changed.toString()
}

const copyOf = (url: string, labels: Record<string, string>) =>
  copyTarget({
    target: url,
    scope: artifact.scope,
    writer,
    labels,
  })
const refusalOf = (copy: Promise<TargetCopy>) =>
  copy.then(
    async (made) => {
      await made.close()
      throw new Error("the copy was made")
    },
    (error: unknown) => {
      if (!(error instanceof Error) || !("diagnostic" in error)) throw error
      return error.diagnostic
    }
  )

it("copies the form, the rows of the boundary and keys of people, and the plan on the copy is the same", async () => {
  // Друге з'єднання — перший `pg_dump`: знімок уже взято, тож рядок, доданий
  // зараз, належить пізнішому стану цілі
  const remote = await remoteTarget({
    onConnection: async (n) => {
      if (n === 2)
        await query(
          su,
          "insert into public.extra (id, note) values (7, 'late')"
        )
    },
  })
  const was = await state(su)
  const { attempt, labels } = labelled()
  const copy = await copyOf(remote.url, labels)
  try {
    expect(await state(su)).toEqual(was)
    expect(
      await query(su, "delete from public.extra where id = 7 returning id")
    ).toEqual([{ id: 7 }])
    // Суперкористувач копії: та сама адреса без ролі плану
    const admin = new URL(copy.url)
    admin.searchParams.set("options", " ")
    const on = <R extends Record<string, unknown>>(sql: string) =>
      query<R>(admin.toString(), sql)
    const as = (role: string, sql: string) =>
      on(`begin; set local role ${role}; ${sql}; commit`).then(
        () => "done",
        (error: unknown) => (error as { code: string }).code
      )

    const [rows] = await on(
      `select (select count(*)::int from public.items) items, (select count(*)::int from public.users) users,
              (select count(*)::int from public.extra) extra, (select count(*)::int from legacy.regions) regions,
              (select count(*)::int from legacy.countries) countries, (select count(*)::int from legacy.letters) letters,
              (select count(*)::int from hooks.calls) calls,
              (select count(*)::int from simetra.principal_keys) keys,
              (select count(*)::int from simetra.invitations) invitations,
              (select count(*)::int from pg_user_mapping) mappings,
              (select count(*)::int from pg_foreign_server) servers,
              to_regclass('better_auth.session') is null and to_regclass('better_auth.account') is null as provider_absent,
              current_setting('shared_preload_libraries') preload`
    )
    expect(rows).toEqual({
      items: 4000,
      users: 1,
      extra: 1,
      regions: 1,
      countries: 0,
      letters: 0,
      calls: 0,
      keys: 0,
      invitations: 0,
      mappings: 0,
      servers: 1,
      provider_absent: true,
      preload: "",
    })

    // Люди: лише ключі, на які посилаються рядки копії
    const people = await on(
      `select (jsonb_each_text(jsonb_strip_nulls(to_jsonb(u)))).* from better_auth."user" u`
    )
    expect(people).toEqual([{ key: "id", value: PERSON }])
    for (const role of ["simetra_auth", STRANGER]) {
      expect(await as(role, `select id from better_auth."user"`)).toBe("done")
      expect(await as(role, `select email from better_auth."user"`)).toBe(
        "42501"
      )
    }
    // Ключ на людину діє на копії так само: перевірка йде від власника таблиці
    const extra = (id: number, person: string) =>
      as(
        "simetra_owner",
        `insert into public.extra (id, person) values (${id}, '${person}')`
      )
    expect(await extra(2, PERSON)).toBe("done")
    expect(await extra(3, UNUSED_PERSON)).toBe("23503")

    const form = (url: string) =>
      query(
        url,
        `select (select jsonb_agg(pg_get_triggerdef(oid) || tgenabled::text order by tgname) from pg_trigger
                  where tgrelid = 'better_auth."user"'::regclass and not tgisinternal) triggers,
                (select jsonb_agg(attname::text || format_type(atttypid, atttypmod) order by attnum) from pg_attribute
                  where attrelid = 'better_auth."user"'::regclass and attnum > 0 and not attisdropped) columns,
                (select jsonb_agg(pubname::text) from pg_publication) publications,
                (select jsonb_agg(extname::text || extversion order by extname) from pg_extension) extensions,
                (select relacl::text from pg_class where oid = 'public.extra'::regclass) grants,
                (select jsonb_agg(conname::text || contype::text order by conrelid::regclass::text, conname) from pg_constraint
                  where connamespace::regnamespace::text in ('public', 'simetra', 'legacy')) constraints,
                pg_has_role('${STRANGER}', 'simetra_user', 'member') member`
      )
    const onCopy = await form(admin.toString())
    expect(onCopy).toEqual(await form(su))
    // Зокрема той, чия функція лежить у схемі провайдера, і вимкнений, як на цілі
    for (const trigger of [/external_person_added .*O$/, /provider_noted .*D$/])
      expect(onCopy[0]!.triggers).toContainEqual(expect.stringMatching(trigger))

    // Налаштування: дозволені — зі значенням, решта — лише назвою
    const settings = await on<{ setconfig: string[] }>(
      `select setconfig from pg_db_role_setting
        where setdatabase = (select oid from pg_database where datname = current_database()) or setrole = '${STRANGER}'::regrole order by setdatabase`
    )
    expect(settings.map((s) => s.setconfig)).toEqual([
      ["TimeZone=Europe/Kyiv"],
      ['search_path=public, "$user"'],
    ])
    const own = copy.omittedSettings.filter(
      (s) => s.role === null || s.role === STRANGER
    )
    expect(own).toEqual([
      { role: null, name: "app.api_key" },
      { role: STRANGER, name: "app.token" },
    ])
    expect(JSON.stringify(copy.omittedSettings)).not.toContain("hidden")

    await on(
      "drop extension postgres_fdw cascade; alter table public.extra drop constraint extra_region"
    )
    const planOnCopy = fromFile(await planGroup(copy.url, model.after, group))
    expect(planOnCopy.planHash).toBe(artifact.planHash)
  } finally {
    await copy.close()
    remote.close()
  }
  expect(await containersOf(attempt)).toEqual([])
}, 120_000)

it("leaves no server when the tool is killed in the middle of the rows", async () => {
  const remote = await remoteTarget({ hold: ROW })
  const { attempt, labels } = labelled()
  const require = createRequire(import.meta.url)
  const holder = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(require.resolve("tsx")).href,
      fileURLToPath(new URL("./snapshot-holder.ts", import.meta.url)),
      JSON.stringify({ target: remote.url, scope: artifact.scope, labels }),
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  )
  let errors = ""
  holder.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()))
  try {
    await Promise.race([
      remote.held,
      once(holder, "exit").then(() => {
        throw new Error(`the tool ended before the rows: ${errors}`)
      }),
    ])
    const { volume } = await runningCopy(attempt)
    holder.kill("SIGKILL")
    await once(holder, "exit")
    await expectGone(attempt, volume)
  } finally {
    holder.kill("SIGKILL")
    remote.close()
  }
}, 60_000)

it("names the step, the SQLSTATE and the object of a failed restore, never the row", async () => {
  // Рядок, якого ключ не пустив би: так псує базу й вимкнена перевірка
  const broken = (sql: string) =>
    query(
      su,
      `begin; set local session_replication_role = replica; ${sql}; commit`
    )
  await broken(`insert into public.extra (id, region) values (9, 7654321)`)
  const { attempt, labels } = labelled()
  try {
    const refusal = await refusalOf(
      copyOf(withDatabase(testOwnerLoginUrl(), su), labels)
    )
    expect(refusal).toMatchObject({
      code: "apply.copy-snapshot-failed",
      params: {
        step: "restore the form after the rows",
        sqlstate: "23503",
        object: "extra",
      },
    })
    expect(JSON.stringify(refusal)).not.toContain("7654321")
  } finally {
    await broken("delete from public.extra where id = 9")
  }
  expect(await containersOf(attempt)).toEqual([])
}, 60_000)

it.each([
  [
    "an extension that the image does not have",
    "update pg_extension set extversion = '0.0' where extname = 'postgres_fdw'",
    "update pg_extension set extversion = '1.1' where extname = 'postgres_fdw'",
    { extension: "postgres_fdw", version: "0.0" },
  ],
  [
    "a fact of the server that the image does not share",
    "update pg_database set datcollversion = '0' where datname = current_database()",
    "update pg_database set datcollversion = pg_database_collation_actual_version(oid) where datname = current_database()",
    { facts: "collationVersion" },
  ],
])(
  "names %s",
  async (_, change, back, params) => {
    const inCatalog = (sql: string) =>
      query(su, `begin; set local allow_system_table_mods = on; ${sql}; commit`)
    await inCatalog(change)
    const { attempt, labels } = labelled()
    try {
      expect(
        await refusalOf(copyOf(withDatabase(testOwnerLoginUrl(), su), labels))
      ).toMatchObject({ code: "apply.copy-target-unsupported", params })
    } finally {
      await inCatalog(back)
    }
    expect(await containersOf(attempt)).toEqual([])
  },
  60_000
)

it("copies no rows when the boundary has no tables", async () => {
  await inTarget(EMPTY, async (url) => {
    await query(
      asSuperuser(url),
      `create table public.letters (body text); alter table public.letters owner to simetra_owner;
       insert into public.letters values ('hidden letter')`
    )
    const copy = await copyTarget({
      target: withDatabase(testOwnerLoginUrl(), url),
      scope: { schemas: ["shop"] },
      writer,
      labels: labelled().labels,
    })
    try {
      expect(await query(copy.url, "select from public.letters")).toEqual([])
    } finally {
      await copy.close()
    }
  })
}, 60_000)
