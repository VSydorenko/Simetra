import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import pg from "pg"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_OWNER_ROLES,
  SEARCH_PREFIX_CHARS,
} from "simetra/model"
import {
  NO_DEFERRED,
  desiredForApply,
  renderApplyState,
  renderDesiredState,
} from "simetra/schema"
import { afterEach, describe, expect, it, vi } from "vitest"
import { runTool, type CliArgs } from "../cli/command"
import { renderResult } from "../cli/render"
import { databaseResource } from "../io/database"
import { readMetadataDir } from "../io/metadata-dir"
import { createMcpServer } from "../mcp/server"
import { createPgDeltaEngine } from "../schema-engine"
import { readOnlyTransactionPool } from "../schema-engine/read-only"
import type { PlanData } from "../tools/apply-tools"
import type { DiffData } from "../tools/database-tools"
import { toolByName } from "../tools/catalog"
import { invoke } from "../tools/invoke"
import {
  catalog,
  metaFiles,
  project as projectFile,
  testDatabaseUrl,
  testRoleName,
  testSuperuserUrl,
  loginUrl,
  withSessionOptions,
} from "../../../simetra/test/support"
import {
  asSuperuser,
  dropRoles,
  numberingSql,
  outboxSql,
  projectPlatformSql,
  query,
} from "./support/db"
import {
  call,
  ENV,
  errors,
  expectOnlyPlatformInstall,
  freshProject,
  inTarget,
  introspected,
  introspectInput,
  onCleanup,
  options,
  scopeOf,
  SHOP,
  useDatabaseToolsCleanup,
  describeToolPathInvariants,
} from "./database-tools.support"
import { project, snapshotOf, useTmpProjects } from "./helpers/catalog"

/**
 * Інструменти `introspect` і `diff` над живою базою (спека П2 §8.6):
 * ціль — тінь стеку з SQL фікстури; інструменти бачать її лише через ресурс
 * запуску з середовища, як у справжньому запуску.
 */

const engine = createPgDeltaEngine()
const stack = { url: testDatabaseUrl() }

useTmpProjects()

useDatabaseToolsCleanup()

// Спільне з файлом другого профілю: тригер механіки — платформний за вмістом
describeToolPathInvariants()

const clients: Client[] = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()))
})

async function connectMcp(
  dir: string,
  env: NodeJS.ProcessEnv
): Promise<Client> {
  const server = createMcpServer({
    dir,
    readOnly: false,
    database: databaseResource(env, { url: ENV }),
    databaseEnv: ENV,
  })
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test", version: "0.0.0" })
  clients.push(client)
  await server.connect(serverEnd)
  await client.connect(clientEnd)
  return client
}

/** Роль поза членством ролі сесії: її об'єкт двигун не прочитає. */
const STRANGER = testRoleName("db_tools_stranger")

describe("introspect", () => {
  it("introspect writes metadata that compiles", async () => {
    await introspected(async (dir) => {
      const compiled = await invoke(
        toolByName("compile")!,
        {},
        {
          dir,
          readOnly: false,
          allowDatabaseWrite: false,
          dryRun: false,
          confirmed: false,
          channel: "cli",
        }
      )
      expect(compiled.ok).toBe(true)
      expect(errors(compiled)).toEqual([])
      expect(existsSync(join(dir, "project.meta.json"))).toBe(true)
      expect(
        existsSync(join(dir, "custom-tables/Orders/Orders.meta.json"))
      ).toBe(true)
    })
  })

  it("introspect into an empty directory writes a project file without a database key", async () => {
    await inTarget(SHOP, ["app"], async (url) => {
      const dir = await freshProject()
      const r = await call(
        "introspect",
        { schemas: ["app"] },
        options(dir, { [ENV]: url })
      )
      expect(errors(r)).toEqual([])
      const written = JSON.parse(
        await readFile(join(dir, "project.meta.json"), "utf8")
      ) as { database?: unknown }
      expect(written).not.toHaveProperty("database")
    })
  })

  it("introspect twice changes nothing", async () => {
    await introspected(async (dir, env) => {
      const before = await snapshotOf(dir)
      const again = await call("introspect", {}, options(dir, env))
      expect(errors(again)).toEqual([])
      expect(again.changes).toEqual([])
      expect(again.written).toBe(false)
      expect(await snapshotOf(dir)).toEqual(before)
    })
  })

  // Відмовляє `plan`; тут — лише попередження, і готові команди з його підказки
  // мають дійти кожним виводом. Межа тут — `app`, тож функція поза нею
  it("introspect warns about a function outside the scope that everyone can execute and writes the folder", async () => {
    await inTarget(
      `${SHOP}
       CREATE SCHEMA ops;
       CREATE FUNCTION ops.f() RETURNS integer LANGUAGE sql AS 'SELECT 1';`,
      ["app"],
      async (url) => {
        const dir = await freshProject()
        const env = { [ENV]: url }
        const r = await call("introspect", introspectInput, options(dir, env))
        expect(r).toMatchObject({ ok: true, written: true })
        expect(existsSync(join(dir, "project.meta.json"))).toBe(true)
        const command = "REVOKE EXECUTE ON ROUTINE ops.f() FROM PUBLIC;"
        expect(
          r.diagnostics
            .filter((d) => d.code === "plan.foreign-function-executable")
            .map((d) => [d.severity, d.hint?.split("\n").includes(command)])
        ).toEqual([["warning", true]])
        for (const format of ["text", "json"] as const)
          expect(
            renderResult(toolByName("introspect")!, r, {
              dir,
              format,
            }).stdout,
            format
          ).toContain(command)
        const mcp = await (
          await connectMcp(dir, env)
        ).callTool({ name: "introspect", arguments: {} })
        expect(JSON.stringify(mcp.structuredContent)).toContain(command)
        expect(JSON.stringify(mcp.content)).toContain(command)
      }
    )
  })

  it("introspect with errors writes nothing", async () => {
    await inTarget(
      `CREATE SCHEMA app;
       CREATE TABLE app.note (id uuid PRIMARY KEY);
       CREATE TABLE app.booking (
         id uuid PRIMARY KEY,
         during tstzrange NOT NULL,
         CONSTRAINT booking_no_overlap EXCLUDE USING gist (during WITH &&)
       );`,
      ["app"],
      async (url) => {
        const dir = await freshProject()
        const r = await call(
          "introspect",
          introspectInput,
          options(dir, { [ENV]: url })
        )
        expect(r.ok).toBe(false)
        expect(r.written).toBe(false)
        expect(r.changes).toEqual([])
        expect(errors(r).map((d) => d.code)).toContain("engine.unrepresentable")
        // Навіть таблиця без вад не записана: помилка зупиняє весь запис
        expect(existsSync(dir)).toBe(false)
      }
    )
  })

  it("introspect reports non-default identity options as an error", async () => {
    // `buildPlan` знижує цей код до попередження (там модель — деталь), а
    // для `introspect` модель і є результатом, тож це помилка
    await inTarget(
      `CREATE SCHEMA app;
       CREATE TABLE app.counter (
         seq bigint GENERATED ALWAYS AS IDENTITY (CACHE 10) PRIMARY KEY
       );`,
      ["app"],
      async (url) => {
        const dir = await freshProject()
        const r = await call(
          "introspect",
          introspectInput,
          options(dir, { [ENV]: url })
        )
        expect(r.ok).toBe(false)
        expect(r.written).toBe(false)
        expect(
          errors(r).filter((d) => d.code === "engine.unrepresentable")
        ).not.toEqual([])
      }
    )
  })

  // Борг прийнятої бази з `currval` у тілі функції — клас ремонту: тека
  // записана, а план застосування заблокований, доки функцію не виправлено.
  it("introspect of a function with currval writes the folder, the plan is blocked until it is fixed", async () => {
    await inTarget(
      `CREATE SCHEMA app;
       CREATE TABLE app.note (id uuid PRIMARY KEY, n bigint);
       CREATE SEQUENCE app.note_seq;
       CREATE FUNCTION app.next_note() RETURNS bigint LANGUAGE plpgsql AS $$
       BEGIN
         PERFORM nextval('app.note_seq');
         RETURN currval('app.note_seq');
       END $$;`,
      ["app"],
      async (url) => {
        const dir = await freshProject()
        const env = { [ENV]: url }
        await call("introspect", introspectInput, options(dir, env))
        const files = await readMetadataDir(dir)
        const sqlPath = [...files.keys()].find((f) => f.endsWith(".sql"))
        expect(sqlPath, "the function is written to a sql file").toBeDefined()
        const compileOptions = {
          dir,
          readOnly: false,
          allowDatabaseWrite: false,
          dryRun: false,
          confirmed: false,
          channel: "cli" as const,
        }
        const blocked = await invoke(toolByName("compile")!, {}, compileOptions)
        expect(blocked.ok).toBe(false)
        const found = errors(blocked).filter(
          (d) => d.code === "sql.function-body-session-builtin"
        )
        expect(found).toHaveLength(1)
        expect(found[0]?.hint).toContain("INSERT … RETURNING")
        expect(found[0]?.hint).not.toContain("advisory")

        const path = join(dir, sqlPath!)
        await writeFile(
          path,
          (await readFile(path, "utf8")).replace(
            "currval('app.note_seq')",
            "42"
          )
        )
        const fixed = await invoke(toolByName("compile")!, {}, compileOptions)
        expect(errors(fixed)).toEqual([])
        expect(fixed.ok).toBe(true)
        // Не лише компіляція: план застосування над прийнятою базою проходить.
        const planned = await invoke(toolByName("plan")!, {}, options(dir, env))
        expect(errors(planned), JSON.stringify(planned.diagnostics)).toEqual([])
        expect(planned.ok).toBe(true)
      }
    )
  })

  it("introspect of a unique index on the derived search column writes the folder, the plan is blocked until the index is rebuilt over the source", async () => {
    await inTarget(
      `CREATE SCHEMA app;
       CREATE TABLE app.notes (
         id uuid PRIMARY KEY,
         note text,
         note_search text GENERATED ALWAYS AS
           (left(lower(note COLLATE "default"), ${SEARCH_PREFIX_CHARS})) STORED
       );
       CREATE INDEX notes_note_search_idx ON app.notes (note_search text_pattern_ops);
       CREATE UNIQUE INDEX notes_note_unique ON app.notes (note_search);`,
      ["app"],
      async (url) => {
        const dir = await freshProject()
        const env = { [ENV]: url }
        const adopted = await call(
          "introspect",
          introspectInput,
          options(dir, env)
        )
        expect(adopted.written).toBe(true)
        const files = await readMetadataDir(dir)
        const path = [...files.keys()].find((f) =>
          f.startsWith("custom-tables/")
        )!
        const data = JSON.parse(files.get(path)!) as {
          search: { fields: string[] }
          indexes: { name: string; unique?: true; keys: { column: string }[] }[]
        }
        expect(data.search.fields).toEqual(["note"])
        const compileOptions = {
          dir,
          readOnly: false,
          allowDatabaseWrite: false,
          dryRun: false,
          confirmed: false,
          channel: "cli" as const,
        }
        const blocked = await invoke(toolByName("compile")!, {}, compileOptions)
        expect(blocked.ok).toBe(false)
        expect(errors(blocked).map((d) => [d.code, d.params?.name])).toEqual([
          ["customTable.index-derived-column", "notes_note_unique"],
        ])
        expect(errors(blocked)[0]?.hint).toContain("source column")
        const refused = await invoke(toolByName("plan")!, {}, options(dir, env))
        expect(refused.ok).toBe(false)
        expect(errors(refused).map((d) => d.code)).toContain(
          "customTable.index-derived-column"
        )

        // Індекс над колонкою-джерелом: обмеження лишається UNIQUE
        const rebuilt = {
          ...data,
          indexes: data.indexes.map((i) =>
            i.name === "notes_note_unique"
              ? { ...i, keys: [{ column: "note" }] }
              : i
          ),
        }
        await writeFile(join(dir, path), JSON.stringify(rebuilt, null, 2))
        const fixed = await invoke(toolByName("compile")!, {}, compileOptions)
        expect(errors(fixed)).toEqual([])
        const planned = await invoke(toolByName("plan")!, {}, options(dir, env))
        expect(errors(planned), JSON.stringify(planned.diagnostics)).toEqual([])
        expect(planned.ok).toBe(true)
        expect(
          (planned.data as PlanData).steps.map((s) => s.sql)
        ).toContainEqual(
          expect.stringMatching(
            /CREATE UNIQUE INDEX "?notes_note_unique"? ON .*\(note\)/
          )
        )
      }
    )
  })

  it("introspect of a unique constraint on the derived search column writes the folder, the plan is blocked until it is rebuilt over the source", async () => {
    await inTarget(
      `CREATE SCHEMA app;
       CREATE TABLE app.notes (
         id uuid PRIMARY KEY,
         note text,
         note_search text GENERATED ALWAYS AS
           (left(lower(note COLLATE "default"), ${SEARCH_PREFIX_CHARS})) STORED,
         CONSTRAINT notes_note_key UNIQUE (note_search)
       );
       CREATE INDEX notes_note_search_idx ON app.notes (note_search text_pattern_ops);`,
      ["app"],
      async (url) => {
        const dir = await freshProject()
        const env = { [ENV]: url }
        const adopted = await call(
          "introspect",
          introspectInput,
          options(dir, env)
        )
        expect(adopted.written).toBe(true)
        const files = await readMetadataDir(dir)
        const path = [...files.keys()].find((f) =>
          f.startsWith("custom-tables/")
        )!
        const data = JSON.parse(files.get(path)!) as {
          uniques: { name: string; columns: string[] }[]
        }
        const compileOptions = {
          dir,
          readOnly: false,
          allowDatabaseWrite: false,
          dryRun: false,
          confirmed: false,
          channel: "cli" as const,
        }
        const blocked = await invoke(toolByName("compile")!, {}, compileOptions)
        expect(errors(blocked).map((d) => [d.code, d.params?.name])).toEqual([
          ["customTable.index-derived-column", "notes_note_key"],
        ])
        const refused = await invoke(toolByName("plan")!, {}, options(dir, env))
        expect(refused.ok).toBe(false)
        expect(errors(refused).map((d) => d.code)).toContain(
          "customTable.index-derived-column"
        )

        // Обмеження над колонкою-джерелом лишається UNIQUE
        const rebuilt = {
          ...data,
          uniques: data.uniques.map((u) =>
            u.name === "notes_note_key" ? { ...u, columns: ["note"] } : u
          ),
        }
        await writeFile(join(dir, path), JSON.stringify(rebuilt, null, 2))
        const fixed = await invoke(toolByName("compile")!, {}, compileOptions)
        expect(errors(fixed)).toEqual([])
        const planned = await invoke(toolByName("plan")!, {}, options(dir, env))
        expect(errors(planned), JSON.stringify(planned.diagnostics)).toEqual([])
        expect(planned.ok).toBe(true)
        expect(
          (planned.data as PlanData).steps.map((s) => s.sql)
        ).toContainEqual(
          expect.stringMatching(/"?notes_note_key"? UNIQUE \(note\)/)
        )
      }
    )
  })

  it("introspect into a fresh dir without schemas is refused", async () => {
    const dir = await freshProject()
    let connects = 0
    const r = await call(
      "introspect",
      {},
      {
        ...options(dir, {}),
        database: {
          describe: "localhost:5432/app",
          connect: () => {
            connects++
            return Promise.reject(new Error("must not connect"))
          },
        },
      }
    )
    expect(r.refusal?.message).toContain("pass schemas")
    expect(connects).toBe(0)
    expect(existsSync(dir)).toBe(false)
  })
})

describe("diff", () => {
  it("diff of an introspected database is exactly the platform install", async () => {
    await introspected(async (dir, env) => {
      // Платформну установку (outbox сигналів) має кожен проєкт; базу без
      // стану застосування доповнить перше застосування — інших
      // відмінностей немає
      await expectOnlyPlatformInstall(await diffData(dir, env), dir)
      const r = await runTool(
        toolByName("diff")!,
        { _: [dir] },
        undefined,
        process.cwd(),
        env
      )
      expect(r.stdout).toContain("signal_outbox")
      // Непорожня звірка — код 1: CI чекає порожньої (cli/command.ts)
      expect(r.exitCode).toBe(1)
    })
  })

  it("diff refuses an object of a role the session is not a member of", async () => {
    // Двигун не будує витягу цілі з таким об'єктом (відмова «capability»):
    // без передперевірки власників `diff` давав би безликий `database.failed`
    await introspected(async (dir, env, url) => {
      await query(testSuperuserUrl(), `CREATE ROLE ${STRANGER} NOLOGIN;`)
      // Роль кластерна: знімається після бази цілі, яку прибирає порт
      onCleanup(() => dropRoles(STRANGER))
      await query(
        asSuperuser(url),
        `CREATE TABLE app.stray (id int);
         ALTER TABLE app.stray OWNER TO ${STRANGER};`
      )
      const r = await runTool(
        toolByName("diff")!,
        { _: [dir] },
        undefined,
        process.cwd(),
        env
      )
      expect(r.exitCode).toBe(1)
      expect(r.stdout).toContain("engine.owner-not-member")
      expect(r.stdout).toContain(
        `relation app.stray (owner ${STRANGER}, whose privileges ${PROVIDER_OWNER_ROLES} does not have)`
      )
      expect(r.stdout).toContain("ALTER … OWNER TO <role>")
      expect(`${r.stdout}${r.stderr}`).not.toMatch(/\n\s+at /)
      expect(r.stdout).not.toContain(url)
    })
  })

  it("diff names a dropped index in cli and mcp structured output", async () => {
    await introspected(async (dir, env, url) => {
      await query(url, "DROP INDEX app.orders_customer_idx")
      const cli = await runTool(
        toolByName("diff")!,
        { _: [dir] },
        undefined,
        process.cwd(),
        env
      )
      expect(cli.exitCode).toBe(1)
      expect(cli.stdout).toContain("orders_customer_idx")

      const json = await runTool(
        toolByName("diff")!,
        { _: [dir], format: "json" },
        undefined,
        process.cwd(),
        env
      )
      const parsed = JSON.parse(json.stdout) as DiffData
      expect(parsed.empty).toBe(false)
      expect(parsed.plan.map((a) => a.sql).join("\n")).toContain(
        "orders_customer_idx"
      )

      const mcp = await (
        await connectMcp(dir, env)
      ).callTool({
        name: "diff",
        arguments: {},
      })
      // Відмінності — не помилка виклику
      expect(mcp.isError).not.toBe(true)
      const data = mcp.structuredContent as unknown as DiffData
      expect(data.empty).toBe(false)
      expect(data.plan.some((a) => a.sql.includes("orders_customer_idx"))).toBe(
        true
      )
      expect(
        data.differences.some((d) => d.path.includes("orders_customer_idx"))
      ).toBe(true)
    })
  })

  it("diff tables filter", async () => {
    await introspected(async (dir, env, url) => {
      // FK замовлення посилається на клієнта, але його дія належить
      // замовленню: фільтр клієнта її не бачить
      await query(
        url,
        `DROP INDEX app.orders_customer_idx;
         ALTER TABLE app.orders DROP CONSTRAINT orders_customer_id_fkey;`
      )
      const narrowed = async (tables: string[]) =>
        (await call("diff", { tables }, options(dir, env))).data as DiffData

      const other = await narrowed(["app.customer"])
      expect(other).toMatchObject({ plan: [], differences: [], empty: true })

      const own = await narrowed(["orders"])
      expect(own.empty).toBe(false)
      expect(own.plan.length).toBeGreaterThan(0)
      expect(own.differences.length).toBeGreaterThan(0)

      const unknown = await call(
        "diff",
        { tables: ["app.nope"] },
        options(dir, env)
      )
      expect(unknown.refusal?.message).toContain("app.nope")
    })
  })
})

/** Модель теки, як її бачить `diff`. */
async function modelOf(dir: string): Promise<CompiledModel> {
  const compiled = await compile(await readMetadataDir(dir))
  expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return compiled.model!
}

const SEQUENCE_ID = "sequence:simetra.row_version"

/**
 * Послідовність версій і її відкликання: одиниці механіки моделі, які
 * `renderApplyState` не несе. Повний стан застосування — це й вони.
 */
const sequenceSql = (model: CompiledModel): string => {
  const units = model.sqlUnits.filter(
    (u) =>
      u.identity === SEQUENCE_ID ||
      u.identity.startsWith("grant:revoke:sequence:simetra.row_version:")
  )
  // Відкликання йдуть після створення, а не в алфавітному порядку ідентичностей
  return [
    ...units.filter((u) => u.identity === SEQUENCE_ID),
    ...units.filter((u) => u.identity !== SEQUENCE_ID),
  ]
    .map((u) => u.sql)
    .join("\n")
}

/** Бажаний SQL моделі без об'єкта стану, послідовності версій. */
const withoutSequence = (model: CompiledModel): string =>
  `${renderDesiredState(model).sql}\n\nDROP SEQUENCE simetra.row_version;`

/** Повний стан застосування: схема, таблиці, функції й послідовність версій. */
async function applyComplete(url: string, model: CompiledModel): Promise<void> {
  await query(url, renderApplyState(model))
  await query(url, sequenceSql(model))
  // Повне застосування створює й таблиці нумерації, outbox сигналів та платформний шар проєкту
  // (функцію порожності `RichText` з грантами), що є в кожному проєкті
  await query(url, outboxSql(model))
  await query(url, numberingSql(model))
  await query(url, projectPlatformSql(model))
}

const diffData = async (
  dir: string,
  env: NodeJS.ProcessEnv
): Promise<DiffData> =>
  (await call("diff", {}, options(dir, env))).data as DiffData

/** Тека проєкту з довідником «Користувачі»: модель має платформний шар. */
async function usersProject(): Promise<{ dir: string; model: CompiledModel }> {
  const dir = await freshProject()
  const files = metaFiles({
    "project.meta.json": projectFile({}),
    "catalogs/Users/Users.meta.json": catalog("Users", {
      role: "users",
      scope: "none",
    }),
  })
  for (const [path, content] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  return { dir, model: await modelOf(dir) }
}

describe("diff and the apply state", () => {
  it("a database without the apply state matches its metadata but for the platform install", async () => {
    await introspected(async (dir, env) => {
      await expectOnlyPlatformInstall(await diffData(dir, env), dir)
      const cli = await runTool(
        toolByName("diff")!,
        { _: [dir] },
        undefined,
        process.cwd(),
        env
      )
      expect(cli.exitCode).toBe(1)
    })
  })

  it("a complete apply state matches, a partial one is a difference", async () => {
    await introspected(async (dir, env, url) => {
      await applyComplete(url, await modelOf(dir))
      expect(await diffData(dir, env)).toMatchObject({
        empty: true,
        applyState: "present",
      })
      await query(url, "DROP TABLE simetra.ledger")
      const partial = await diffData(dir, env)
      expect(partial.empty).toBe(false)
      expect(partial.applyState).toBe("present")
      expect(partial.plan.map((a) => a.sql).join("\n")).toContain("ledger")
    })
  })

  it("a complete apply state without the version sequence is a partial state", async () => {
    // Послідовність — об'єкт стану: без неї застосування ще не завершене, і
    // це відмінність, а не мовчання
    await introspected(async (dir, env, url) => {
      await query(url, renderApplyState(await modelOf(dir)))
      const data = await diffData(dir, env)
      expect(data.applyState).toBe("present")
      expect(data.empty).toBe(false)
      expect(data.plan.map((a) => a.sql).join("\n")).toContain(
        'CREATE SEQUENCE "simetra"."row_version"'
      )
    })
  })

  it("the version sequence alone is a partial state, not silence", async () => {
    // Схему тут дає платформний шар, тож без послідовності в умові `absent`
    // база з шаром і послідовністю, але без таблиць і функцій стану, вважалася
    // б відсутнім станом, і різниця зникала б мовчки
    const { dir, model } = await usersProject()
    const { scope } = await desiredForApply(model, NO_DEFERRED)
    await inTarget(renderDesiredState(model).sql, [...scope.schemas], (url) =>
      diffData(dir, { [ENV]: url }).then((data) => {
        expect(data.applyState).toBe("present")
        expect(data.empty).toBe(false)
      })
    )
  })

  it("a bare simetra schema is a partial apply state", async () => {
    // Порожню схему без грантів модель каталогу не несе: відсутність схеми
    // видно лише з плану, і без цього її поява лишилася б непоміченою
    await introspected(async (dir, env, url) => {
      await query(url, "CREATE SCHEMA simetra")
      const data = await diffData(dir, env)
      expect(data.applyState).toBe("present")
      expect(data.empty).toBe(false)
    })
  })

  it("a changed marker table is a difference", async () => {
    await introspected(async (dir, env, url) => {
      await applyComplete(url, await modelOf(dir))
      await query(url, "ALTER TABLE simetra.marker ADD COLUMN x int")
      const data = await diffData(dir, env)
      expect(data.empty).toBe(false)
      expect(data.applyState).toBe("present")
      expect(
        data.differences.some((d) => d.path.startsWith("tables.simetra.marker"))
      ).toBe(true)
    })
  })

  it("a deployed platform layer without the apply state matches", async () => {
    const { dir, model } = await usersProject()
    const { scope } = await desiredForApply(model, NO_DEFERRED)
    // Послідовність версій — об'єкт стану застосування, тож «без стану» її
    // теж немає
    await inTarget(withoutSequence(model), [...scope.schemas], (url) =>
      diffData(dir, { [ENV]: url }).then((data) =>
        expect(data).toMatchObject({
          plan: [],
          differences: [],
          empty: true,
          applyState: "absent",
        })
      )
    )
  })

  it("the filter never hides the platform layer", async () => {
    const { dir, model } = await usersProject()
    const { scope } = await desiredForApply(model, NO_DEFERRED)
    await inTarget(
      `${withoutSequence(model)}\n\nDROP TABLE simetra.identities;`,
      [...scope.schemas],
      async (url) => {
        const data = await diffData(dir, { [ENV]: url })
        expect(data.applyState).toBe("absent")
        expect(data.empty).toBe(false)
        const sql = data.plan.map((a) => a.sql).join("\n")
        expect(sql).toContain("identities")
        expect(sql).not.toContain("marker")
        expect(
          data.differences.some((d) => d.path === "tables.simetra.identities")
        ).toBe(true)
      }
    )
  })
})

describe("introspect and the platform schema", () => {
  it("introspect never reads the apply state into metadata", async () => {
    const { dir, model } = await usersProject()
    const desired = await desiredForApply(model, NO_DEFERRED)
    await inTarget(desired.sql, [...desired.scope.schemas], async (url) => {
      const r = await call("introspect", {}, options(dir, { [ENV]: url }))
      expect(errors(r)).toEqual([])
      expect((r.data as { schemas: string[] }).schemas).not.toContain("simetra")
      expect(r.changes.filter((c) => /marker|ledger/i.test(c.path))).toEqual([])
    })
  })
})

describe("sessions", () => {
  it("target session is read-only", async () => {
    await inTarget(SHOP, ["app"], async (url) => {
      const pool = readOnlyTransactionPool(url)
      try {
        await expect(
          pool.query("CREATE TABLE app.intruder (id int)")
        ).rejects.toMatchObject({ code: "25006" })
      } finally {
        await pool.end()
      }
    })
  })

  it("shadow session is not read-only", async () => {
    // Завантаження бажаного стану пише в тінь, поки ціль лише читається
    await inTarget(SHOP, ["app"], async (url) => {
      const outcome = await engine.withDesiredShadow(
        { target: { url } },
        `${SHOP} CREATE TABLE app.extra (id int);`,
        scopeOf(["app"]),
        async (_shadow, plan) => plan
      )
      expect(outcome.status).toBe("loaded")
      if (outcome.status === "loaded")
        expect(
          outcome.value.actions.some((a) =>
            a.produces.includes("table:app.extra")
          )
        ).toBe(true)
    })
  })
})

describe("credentials never leak", () => {
  const USER = "leaky_user_q7x"
  const PASSWORD = "Wr0ng-pa55-Kx81"
  const badPassword = loginUrl(stack.url, USER, PASSWORD)
  const unreachable = `postgresql://${USER}:${PASSWORD}@127.0.0.1:1/app_db`
  const secrets = [USER, PASSWORD, badPassword, unreachable]
  const leaks = (text: string) => secrets.filter((s) => text.includes(s))

  for (const [name, url] of [
    ["bad password", badPassword],
    ["unreachable host", unreachable],
  ] as const) {
    it(`${name} is redacted in text, structuredContent and stderr`, async () => {
      const printed: string[] = []
      const capture = (...args: unknown[]) => {
        printed.push(args.map(String).join(" "))
      }
      const spies = [
        vi.spyOn(console, "error").mockImplementation(capture),
        vi.spyOn(console, "warn").mockImplementation(capture),
        vi.spyOn(console, "log").mockImplementation(capture),
      ]
      try {
        const fresh = await freshProject()
        // `diff` доходить до бази лише з текою, що компілюється
        const reference = await project()
        const env = { [ENV]: url }
        const channels: string[] = []
        const cases: ["introspect" | "diff", CliArgs][] = [
          ["introspect", { _: [fresh], schemas: "app" }],
          ["diff", { _: [reference] }],
        ]
        for (const [tool, argv] of cases) {
          const r = await runTool(
            toolByName(tool)!,
            argv,
            undefined,
            process.cwd(),
            env
          )
          expect(r.exitCode, tool).toBe(2)
          expect(r.stderr, tool).toMatch(
            name === "bad password"
              ? /Authentication to the database at .* failed/
              : /is unreachable \(ECONNREFUSED\)/
          )
          channels.push(r.stdout, r.stderr)
        }

        for (const [tool, dir, args] of [
          ["introspect", fresh, { schemas: ["app"] }],
          ["diff", reference, {}],
        ] as const) {
          const client = await connectMcp(dir, env)
          const r = await client.callTool({ name: tool, arguments: args })
          expect(r.isError, tool).toBe(true)
          channels.push(
            JSON.stringify(r.content),
            JSON.stringify(r.structuredContent ?? null)
          )
          const direct = await call(tool, args, options(dir, env))
          expect(direct.refusal, tool).toBeDefined()
          channels.push(JSON.stringify(direct))
        }
        expect(channels.join("\n")).toContain(new URL(url).hostname)
        expect(leaks([...channels, ...printed].join("\n"))).toEqual([])
      } finally {
        for (const s of spies) s.mockRestore()
      }
    })
  }
})

describe("pools", () => {
  /**
   * Клієнтські сесії цілі — їх лишив би незакритий пул. Службові процеси
   * сервера (autovacuum, паралельні виконавці) приходять і йдуть самі, тож у
   * лічбу не входять. Сесія лічби — з базою стеку, не цілі.
   */
  async function sessions(url: string): Promise<number> {
    const client = new pg.Client({ connectionString: stack.url })
    await client.connect()
    try {
      const { rows } = await client.query<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity
          where datname = $1 and backend_type = 'client backend'`,
        [new URL(url).pathname.slice(1)]
      )
      return rows[0]!.n
    } finally {
      await client.end()
    }
  }

  /**
   * Межа очікування, поки сесії закритого пулу зникнуть із
   * `pg_stat_activity`: процес сервера завершується вже після того, як
   * клієнт закрив з'єднання, і під навантаженням це помітно довше за мить.
   * Межа нижча за `idleTimeoutMillis` пулу `pg` (типово 10 с): інакше
   * незакритий пул сам закрив би простійні з'єднання, і тест пройшов би хибно.
   */
  const SETTLE_MS = 6_000

  /**
   * Клієнтських сесій цілі не лишилося. Порівняння — з нулем, а не зі
   * знімком «до»: знімок одразу після попереднього виклику ще бачив би його
   * сесії, що закриваються, і порівняння ставало б перегонами (флейк у обидва
   * боки: «до» з сесіями, що потім зникли, чи без тих, що ще не зникли). Між
   * викликами ціль сесій не має: порт тіні з'єднань із нею не тримає.
   */
  async function settled(url: string): Promise<number> {
    const deadline = Date.now() + SETTLE_MS
    let n = await sessions(url)
    while (n !== 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
      n = await sessions(url)
    }
    return n
  }

  it("no pool is left open after a refused or failed call", async () => {
    await introspected(async (dir, env, url) => {
      expect(await settled(url)).toBe(0)
      // Відмова після читання бази: невідома таблиця фільтра
      const refused = await call(
        "diff",
        { tables: ["app.nope"] },
        options(dir, env)
      )
      expect(refused.refusal).toBeDefined()
      expect(await settled(url)).toBe(0)
      // Відмова до бази: схема провайдера не читається
      const failed = await call(
        "introspect",
        { schemas: [PROVIDER_IDENTITY_SOURCES.table.schema] },
        options(dir, env)
      )
      expect(failed.refusal).toBeDefined()
      expect(await settled(url)).toBe(0)
      // Схема платформи теж не читається
      const platform = await call(
        "introspect",
        { schemas: ["simetra"] },
        options(dir, env)
      )
      expect(platform.refusal?.message).toContain("belongs to the platform")
      expect(await settled(url)).toBe(0)
    })
  })

  it("no pool is left open after a failure in the middle of the database work", async () => {
    await introspected(async (dir, env, url) => {
      expect(await settled(url)).toBe(0)
      // Підключення вдається, а запити двигуна падають за таймаутом
      // (57014): збій роботи з базою, а не відмова підключення
      // Дописати до `options`, а не перезаписати: стартова роль адреси
      // лишається, і рушій з CLI не йдуть суперкористувачем
      const slow = withSessionOptions(url, "-c statement_timeout=1")
      for (const tool of ["introspect", "diff"] as const) {
        const r = await call(tool, {}, options(dir, { [ENV]: slow }))
        expect(r.refusal, tool).toBeUndefined()
        expect(r.ok, tool).toBe(false)
        expect(
          r.diagnostics.filter((d) => d.code === "database.failed"),
          tool
        ).toEqual([
          expect.objectContaining({
            params: expect.objectContaining({ tool, sqlstate: "57014" }),
          }),
        ])
        expect(await settled(url), tool).toBe(0)
      }
      const cli = await runTool(
        toolByName("diff")!,
        { _: [dir] },
        undefined,
        process.cwd(),
        { [ENV]: slow.toString() }
      )
      expect(cli.exitCode).toBe(1)
      expect(cli.stdout).toContain("database.failed")
    })
  })

  it("no pool is left open after introspect with errors", async () => {
    await inTarget(
      `CREATE SCHEMA app;
       CREATE TABLE app.booking (
         id uuid PRIMARY KEY,
         during tstzrange NOT NULL,
         CONSTRAINT booking_no_overlap EXCLUDE USING gist (during WITH &&)
       );`,
      ["app"],
      async (url) => {
        expect(await settled(url)).toBe(0)
        const r = await call(
          "introspect",
          introspectInput,
          options(await freshProject(), { [ENV]: url })
        )
        expect(r.ok).toBe(false)
        expect(await settled(url)).toBe(0)
      }
    )
  })
})
