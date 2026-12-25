import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  addElement,
  addElementInput,
  applyChanges,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import { engineScope, reverseGenerate, type DbConnection } from "simetra/schema"
import {
  PINNED_SESSION_SETTINGS,
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  PROVIDER_OWNER_ROLES,
  quoteIdent,
} from "simetra/model"
import {
  generatedUnit,
  type SqlUnit,
} from "../../../../simetra/src/compiler/sql/units"
import {
  catalog,
  claimSubject,
  metaFiles,
  project,
  superuserClient,
  testRoleFor,
  testRoleName,
  uuid,
} from "../../../../simetra/test/support"
import {
  ENV,
  call,
  freshProject,
  options,
  useDatabaseToolsCleanup,
} from "../../__tests__/database-tools.support"
import { dropRoles } from "../../__tests__/support/db"
import { readMetadataDir } from "../../io/metadata-dir"
import type { OracleShape } from "./fixtures/round-trip-classes"
import {
  describeAdoptionFate,
  describeAdoptionFromScratch,
  describeModelPathInvariants,
} from "./platform-content.support"
import {
  applyAndConverge,
  emptyOfProfile,
  engine,
  errors,
  extractDiagnostics,
  classProperty,
  inTarget,
  parser,
  planSteps,
  portableClassFixtures,
  refusedAdoption,
  roundTripOf,
  schemaPath,
  scopeOf,
  useRoundTrip,
  withClient,
  withoutGained,
  describeReferenceDomain,
  describeRecorderInvariant,
  withPlatformSequence,
} from "./round-trip.support"

/**
 * Повний round-trip (спека П2 §9): ціль — тінь із SQL
 * фікстури → extract → зворотна генерація в порожню теку → компіляція →
 * рендер → звірка з тінню рендера. Порожньої звірки замало:
 * незалежний читач `pg_catalog` мусить бачити властивість класу і в цілі, і
 * в тіні, тож однакова втрата з обох боків extract-у не пройде. Спільна
 * підготовка — `round-trip.support.ts`.
 */

useRoundTrip()
useDatabaseToolsCleanup()

/** Ролі профілю в SQL фікстур: власник (грантор ACL) і анонімна роль API. */
const OWNER = PROVIDER_OWNER_ROLES
const ANON = testRoleFor("anonymous")

/** Один оператор від суперкористувача стека (клієнт закривається одразу). */
async function asStack(sql: string): Promise<void> {
  const client = await superuserClient()
  try {
    await client.query(sql)
  } finally {
    await client.end()
  }
}

describe("class fixtures survive the round trip", () => {
  for (const fixture of portableClassFixtures()) {
    it(fixture.name, async () => {
      const scope = scopeOf(fixture.schemas)
      // Схема за замовчуванням — завжди в межі (§6.9), тож це перша
      // керована схема фікстури, а не вшита `app`
      const project = {
        defaultSchema: fixture.schemas[0]!,
        attributeCase: "snake_case" as const,
      }
      await inTarget(fixture.sql, scope, async (target) => {
        if (fixture.refused !== undefined) {
          const refused = await refusedAdoption(
            target,
            scope,
            project,
            fixture.refused
          )
          expect(await classProperty(fixture, refused.target)).toEqual(
            fixture.expected
          )
          return
        }
        const { gained } = fixture
        const result = await roundTripOf(
          target,
          scope,
          project,
          undefined,
          undefined,
          gained
        )
        const shadow = withoutGained(result.shadow, gained)
        // Властивість класу є в цілі (фікстура її створила) і в тіні
        expect(await classProperty(fixture, result.target)).toEqual(
          fixture.expected
        )
        expect(await classProperty(fixture, shadow)).toEqual(fixture.expected)
        expect(shadow).toEqual(result.target)
        if (gained === undefined) return
        // Понад додане таблиці — лише установка платформи, якої чужа база не має
        const install = await planSteps(target, await emptyOfProfile())
        await applyAndConverge(target, result.model, (steps) =>
          expect(steps.map((s) => s.sql).sort()).toEqual(
            [...install.map((s) => s.sql), ...gained.actions].sort()
          )
        )
      })
    })
  }
})

describe("the builtin PUBLIC privilege beside a schema ADP", () => {
  const roundTripOptions = {
    defaultSchema: "app",
    attributeCase: "snake_case" as const,
  }
  const publicAcl = (object: string) => (shape: OracleShape) =>
    shape.acls
      .find((a) => a.object === object)
      ?.acl.filter((item) => item.startsWith("="))

  // Маркер двигуна для рядка ADP схеми не означає відкликання: вбудований
  // `EXECUTE`/`USAGE` для `PUBLIC` не має ставати ні `GRANT`, ні `REVOKE`,
  // ні одиницею ADP
  // `GRANT EXECUTE ON FUNCTIONS` у ADP схеми застосунку прийом відмовляє
  // (спека декларацій функцій §5.1): тіні немає, тож витяг і ціль звіряються
  // без неї, а відмова — рівно одна, на одиниці ADP
  it("builtin PUBLIC execute beside a schema ADP writes no PUBLIC unit", async () => {
    const scope = scopeOf(["app"])
    await inTarget(
      `CREATE SCHEMA app;
       ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT EXECUTE ON FUNCTIONS TO ${ANON};
       CREATE FUNCTION app.open() RETURNS int LANGUAGE sql AS $$ select 1 $$;`,
      scope,
      async (target) => {
        const {
          extracted,
          files,
          diagnostics,
          target: shape,
        } = await refusedAdoption(target, scope, roundTripOptions, [
          {
            code: "sql.default-privileges-execute",
            schema: "app",
            name: `defaultPrivileges:${OWNER}:app:function:grant:${ANON}:execute`,
          },
        ])
        expect(
          extracted.model.units.filter((u) => /\bPUBLIC\b/i.test(u.sql))
        ).toEqual([])
        // Відмова — на файлі, де лежить сам ADP
        const [refusal] = errors(diagnostics)
        expect(files.get(refusal!.file)).toMatch(
          /ALTER DEFAULT PRIVILEGES[^;]*IN SCHEMA[^;]*GRANT EXECUTE ON FUNCTIONS/i
        )
        expect(publicAcl("f:app.open()")(shape)).toEqual([`=X/${OWNER}`])
      }
    )
  })

  it("builtin PUBLIC usage on a type beside a schema ADP writes no PUBLIC unit", async () => {
    const scope = scopeOf(["app"])
    await inTarget(
      `CREATE SCHEMA app;
       ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT USAGE ON TYPES TO ${ANON};
       CREATE TYPE app.mood AS ENUM ('ok', 'bad');`,
      scope,
      async (target) => {
        const result = await roundTripOf(target, scope, roundTripOptions)
        expect(
          result.extracted.model.units.filter((u) => /\bPUBLIC\b/i.test(u.sql))
        ).toEqual([])
        const acl = publicAcl("T:app.mood")
        expect(acl(result.target)).toEqual([`=U/${OWNER}`])
        expect(acl(result.shadow)).toEqual([`=U/${OWNER}`])
      }
    )
  })

  it("a schema ADP that grants to PUBLIC is read as a unit, and the compiler refuses it", async () => {
    // Типові привілеї (`docs/architecture/application-sql.md`
    // «Привілеї й типові привілеї»): ADP схеми називає лише ролі API, тож
    // `PUBLIC` відмовлено. Одиниця є у витягу й у теці зворотної генерації, а
    // відмова — рівно одна, кодована, на цій одиниці
    const scope = scopeOf(["app"])
    await inTarget(
      `CREATE SCHEMA app;
       CREATE TABLE app.note (id uuid PRIMARY KEY);
       ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO PUBLIC;`,
      scope,
      async (target) => {
        const identity = `defaultPrivileges:${OWNER}:app:table:grant:public:select`
        const { extracted, diagnostics } = await refusedAdoption(
          target,
          scope,
          roundTripOptions,
          [{ code: "sql.kind-table-verbatim", identity }]
        )
        const units = extracted.model.units.filter(
          (u) => u.class === "defaultPrivileges"
        )
        expect(
          units.map((u) => ({ identity: u.identity, sql: u.sql }))
        ).toEqual([{ identity, sql: expect.stringMatching(/TO PUBLIC/i) }])
        expect(errors(diagnostics).map((d) => d.params)).toEqual([
          {
            identity,
            table: "app.*",
            form: "defaultPrivileges",
            roles: "PUBLIC",
            line: expect.any(Number),
          },
        ])
      }
    )
  })
})

describe("an owner-only definer function of the application", () => {
  // Р-980-3: ролі API без гранту `EXECUTE` функції не тримають: на `postgres`
  // ні пресет, ні кластер типових привілеїв їм не дають. Так прийом пише
  // definer-функцію, яку не кличе ніхто (`REVOKE … FROM PUBLIC`, гранти
  // ролям API відсутні), і компілятор не вимагає для неї перевірки викликача.
  it("returns without the caller refusal and leaves no ACL row of an API role", async () => {
    const scope = scopeOf(["app"])
    const api = PROVIDER_API_ROLES
    const pinned = PINNED_SESSION_SETTINGS.map(
      (s) => `SET ${s.name} = '${s.value}'`
    ).join(" ")
    await inTarget(
      `CREATE SCHEMA app;
       CREATE FUNCTION app.owner_only() RETURNS int LANGUAGE sql STABLE
         SECURITY DEFINER SET search_path = '' ${pinned}
         AS $$ SELECT 1 $$;
       REVOKE EXECUTE ON FUNCTION app.owner_only() FROM PUBLIC;`,
      scope,
      async (target) => {
        // `roundTripOf` не терпить ні відмов прийому, ні помилок компіляції
        const result = await roundTripOf(target, scope, {
          defaultSchema: "app",
          attributeCase: "snake_case",
        })
        for (const shape of [result.target, result.shadow])
          expect(
            shape.acls
              .find((a) => a.object === "f:app.owner_only()")
              ?.acl.filter((item) =>
                [api.user, api.anonymous].some((role) =>
                  item.startsWith(`${role}=`)
                )
              )
          ).toEqual([])
      }
    )
  })
})

describe("a role of the application's own", () => {
  it("is assumed, and a grant to it survives the round trip", async () => {
    // Роль — інфраструктура кластера (спека §6.9): межа керує грантами на неї,
    // а не нею самою. Роль кластерна, тож видна й тіні поруч із ціллю;
    // прибирається в `finally`
    const role = testRoleName("round_trip_reader")
    // Роль кластерна: її створює суперкористувач стека, бо власник профілю
    // `CREATEROLE` не має
    await asStack(`CREATE ROLE ${role} NOLOGIN`)
    try {
      const scope = scopeOf(["app"])
      await inTarget(
        `CREATE SCHEMA app;
         CREATE TABLE app.report (id uuid PRIMARY KEY, body text);
         GRANT SELECT ON app.report TO ${role};`,
        scope,
        async (target) => {
          const result = await roundTripOf(target, scope, {
            defaultSchema: "app",
            attributeCase: "snake_case",
          })
          expect(
            result.extracted.model.units
              .filter((u) => u.class === "grant")
              .map((u) => u.sql)
          ).toEqual([expect.stringContaining(role)])
          const granted = (shape: OracleShape) =>
            shape.acls
              .find((a) => a.object === "r:app.report")
              ?.acl.filter((item) => item.startsWith(`${role}=`))
          expect(granted(result.target)).toEqual([`${role}=r/${OWNER}`])
          expect(granted(result.shadow)).toEqual([`${role}=r/${OWNER}`])
        }
      )
    } finally {
      await dropRoles(role)
    }
  })
})

// Корпус прийому з нуля й інваріанти «платформне — за вмістом»
describeAdoptionFromScratch()
// Фікстури бази Simetra (спека П2 §9) — лише профіль `postgres`; повнота
// рахує й фікстури корпусу вище, тож реєструється після них
describeAdoptionFate()
describeModelPathInvariants()
describeReferenceDomain()
describeRecorderInvariant()

/**
 * Чужа база (шлях 1, без marker) з поіменними функціями множини скоупу:
 * таблиці без межі тенанта й функції `app.org_ids` / `app.user_ids` —
 * `SECURITY DEFINER` з `EXECUTE` для ролей API, як їх написав би автор бази.
 * Ні `simetra.current_pin`, ні викликів `rights_scope_set` чужа база не має.
 */
const FOREIGN_SCOPE_SETS = (() => {
  const api = PROVIDER_API_ROLES
  const callers = [api.user]
  const pinned = PINNED_SESSION_SETTINGS.map(
    (s) => `SET ${s.name} = '${s.value}'`
  ).join(" ")
  return `
    CREATE SCHEMA app;
    CREATE TABLE app.organization (id uuid PRIMARY KEY, name text NOT NULL);
    CREATE TABLE app.item (
      id uuid PRIMARY KEY,
      org_id uuid NOT NULL REFERENCES app.organization (id),
      name text NOT NULL
    );
    CREATE TABLE app.sale (
      id uuid PRIMARY KEY,
      org_id uuid NOT NULL REFERENCES app.organization (id),
      item_id uuid NOT NULL REFERENCES app.item (id),
      qty numeric(15, 3) NOT NULL
    );
    CREATE FUNCTION app.org_ids() RETURNS SETOF uuid LANGUAGE sql STABLE
      SECURITY DEFINER SET search_path = '' ${pinned}
      AS $$ SELECT id FROM app.organization $$;
    CREATE FUNCTION app.user_ids() RETURNS SETOF uuid LANGUAGE sql STABLE
      SECURITY DEFINER SET search_path = '' ${pinned}
      AS $$ SELECT ${claimSubject().sql} $$;
    REVOKE EXECUTE ON FUNCTION app.org_ids() FROM PUBLIC;
    REVOKE EXECUTE ON FUNCTION app.user_ids() FROM PUBLIC;
    ${callers
      .map(
        (r) =>
          `GRANT USAGE ON SCHEMA app TO "${r}";
    GRANT EXECUTE ON FUNCTION app.org_ids() TO "${r}";
    GRANT EXECUTE ON FUNCTION app.user_ids() TO "${r}";`
      )
      .join("\n    ")}
  `
})()

/** Ключ кроку плану: дія й головний об'єкт, а для гранту без об'єкта — його SQL. */
const stepKey = (s: { verb: string; produces: string[]; sql: string }) =>
  s.produces.length > 0 ? `${s.verb} ${s.produces[0]}` : `${s.verb} ${s.sql}`

describe("adoption from scratch with named scope set functions", () => {
  // Прийом чужої бази дає теку класу ремонту: обидві функції множини —
  // definer-функції з `EXECUTE` для ролей API без `check`
  // (`sql.declaration-check-missing`). Політик, що кличуть їх, у базі немає,
  // тож `sql.policy-helper-correlated` не буває. Теку лагодять дві мутації
  // `add` (Р8): вид `org` зі `scopes` — `app.org_ids` стає формою платформи й
  // губить декларацію (`toPlatformForms`), потім вид `user` (зовнішній
  // корінь, таблиць не має) — так само для `app.user_ids`. План проти бази
  // після них не порожній, і це правильно: промоція чужої бази у види скоупу
  // ставить установку платформи (вона — з плану порожнього проєкту профілю на
  // чистій базі з тим самим доповненням, не перелік тут: функції чужої бази
  // поза межею порожнього проєкту, і перепис `EXECUTE` такий план спинив би),
  // одиниці закріплення (Р-F1-3:
  // `current_pin()`, закрита обгортка `rights_scope_set(uuid)` з грантами) і
  // відкликає `EXECUTE` на функції множини, який роль запиту мала в чужій базі
  // (§5.1: він лише власнику; `USAGE` схеми — дослівний грант автора, тож
  // лишається), — рівно це, і жодної політики: `CustomTable` межі тенанта не
  // має. Після застосування наступний план
  // порожній (збіжність).
  it("foreign scope set functions: the add of scope kinds org and user installs the platform and the pin units, revokes EXECUTE on the set functions, and the next plan is empty", async () => {
    const scope = scopeOf(["app"])
    const project = {
      defaultSchema: "app",
      attributeCase: "snake_case" as const,
    }
    await inTarget(FOREIGN_SCOPE_SETS, scope, async (target) => {
      const { files: kept } = await refusedAdoption(target, scope, project, [
        {
          code: "sql.declaration-check-missing",
          schema: "app",
          name: "org_ids",
        },
        {
          code: "sql.declaration-check-missing",
          schema: "app",
          name: "user_ids",
        },
      ])
      const org = await addElement(
        kept,
        addElementInput.parse({
          target: { kind: "Project" },
          collection: "scopeKinds",
          element: {
            name: "org",
            root: { object: { kind: "CustomTable", name: "Organization" } },
            setFunction: { name: "org_ids" },
          },
          scopes: {
            Organization: { scope: "org" },
            Item: { scope: "org", scopeColumn: "org_id" },
            Sale: { scope: "org", scopeColumn: "org_id" },
          },
        }),
        { schemaPath, newId: () => randomUUID() }
      )
      // `app.org_ids` стала формою платформи й декларації не має; лишається
      // лише відмова класу ремонту для `app.user_ids` — її знімає наступний `add`
      expect(
        errors(org.diagnostics).map((d) => ({
          code: d.code,
          function: d.params?.function,
        }))
      ).toEqual([
        { code: "sql.declaration-check-missing", function: "app.user_ids" },
      ])
      expect(org.written).toBe(true)
      const withOrg = applyChanges(kept, org.changes)
      const user = await addElement(
        withOrg,
        addElementInput.parse({
          target: { kind: "Project" },
          collection: "scopeKinds",
          element: {
            name: "user",
            root: {
              external: { schema: "auth", table: "users", column: "id" },
            },
            setFunction: { name: "user_ids" },
          },
        }),
        { schemaPath, newId: () => randomUUID() }
      )
      expect(errors(user.diagnostics)).toEqual([])
      expect(user.ok).toBe(true)
      const repaired = applyChanges(withOrg, user.changes)
      expect(
        [...repaired.keys()].filter((path) => path.endsWith(".functions.json"))
      ).toEqual([])
      const compiled = await compile(repaired)
      expect(errors(compiled.diagnostics)).toEqual([])
      const empty = await emptyOfProfile()
      const install = await inTarget("SELECT 1;", scope, async (clean) => {
        await withPlatformSequence(clean)
        return (await planSteps(clean, empty)).map(stepKey)
      })
      const command = PLATFORM_ROLES.command
      const anon = testRoleFor("anonymous")
      const userRole = testRoleFor("user")
      await applyAndConverge(target, compiled.model!, (steps) => {
        expect(
          steps.filter(
            (s) =>
              s.produces.some((p) => p.startsWith("policy:")) ||
              /\bPOLICY\b|ROW LEVEL SECURITY/.test(s.sql)
          )
        ).toEqual([])
        expect(steps.map(stepKey).sort()).toEqual(
          [
            ...install,
            "create function:simetra.current_pin()",
            "create acl:(function:simetra.current_pin()).PUBLIC",
            `create GRANT EXECUTE ON FUNCTION "simetra"."current_pin"() TO "${anon}", "${command}", "${userRole}"`,
            "create function:simetra.rights_scope_set(uuid)",
            "create acl:(function:simetra.rights_scope_set(uuid)).PUBLIC",
            `create GRANT EXECUTE ON FUNCTION "simetra"."rights_scope_set"(uuid) TO "${command}", "${userRole}"`,
            `drop REVOKE ALL ON FUNCTION "app"."org_ids"() FROM "${userRole}"`,
            `drop REVOKE ALL ON FUNCTION "app"."user_ids"() FROM "${userRole}"`,
          ].sort()
        )
      })
    })
  })
})

describe("a database applied before EXECUTE on the set function was owner-only", () => {
  const FN = "scopes.org_ids()"
  const ROLES = [testRoleFor("user"), PLATFORM_ROLES.command]

  /** Модель, яку застосувала попередня версія платформи: `EXECUTE` на функцію
   * множини ролям запиту й команд і похідний `USAGE` її схеми. */
  const beforeOwnerOnly = (
    model: CompiledModel,
    roles: readonly string[] = ROLES
  ): CompiledModel => {
    const granted = roles
      .flatMap((role) => [
        `GRANT EXECUTE ON FUNCTION ${FN} TO ${quoteIdent(role)};`,
        `GRANT USAGE ON SCHEMA scopes TO ${quoteIdent(role)};`,
      ])
      .map((sql): SqlUnit => ({
        ...generatedUnit(sql, "scopes", parser()),
        module: model.project.name,
        generator: sql.includes("SCHEMA") ? "schemaUsage" : "functionExecute",
      }))
      // Дослівний грант автора з тією самою ідентичністю лишається його
      .filter((u) => !model.sqlUnits.some((m) => m.identity === u.identity))
    const replaced = new Set([
      ...granted.map((u) => u.identity),
      ...roles.map((r) => `grant:revoke:function:${FN}:${r}:execute`),
    ])
    return {
      ...model,
      sqlUnits: [
        ...model.sqlUnits.filter((u) => !replaced.has(u.identity)),
        ...granted,
      ],
      creationOrder: [
        ...model.creationOrder.filter(
          (n) => n.type !== "unit" || !replaced.has(n.identity)
        ),
        ...granted.map((u) => ({
          type: "unit" as const,
          identity: u.identity,
        })),
      ],
    }
  }

  const privileges = (target: DbConnection, roles: readonly string[] = ROLES) =>
    withClient(target, async (c) => {
      const { rows } = await c.query<Record<string, unknown>>(
        "SELECT r AS role, has_function_privilege(r, $1, 'EXECUTE') AS execute, has_schema_privilege(r, 'scopes', 'USAGE') AS usage FROM unnest($2::text[]) WITH ORDINALITY AS t(r, n) ORDER BY n",
        [FN, roles]
      )
      return rows
    })
  const each = (granted: boolean) =>
    ROLES.map((role) => ({ role, execute: granted, usage: granted }))

  /** Тека з видом `org` і функцією множини `scopes.org_ids`. */
  const orgScopesFiles = (extra: Record<string, string> = {}) =>
    metaFiles({
      "project.meta.json": project({
        scopeKinds: [
          {
            id: uuid(9001),
            name: "org",
            physicalName: "org_id",
            root: { object: { kind: "Catalog", name: "Organization" } },
            setFunction: { schema: "scopes", name: "org_ids" },
          },
        ],
      }),
      "catalogs/Organization/Organization.meta.json": catalog("Organization", {
        scope: "org",
      }),
      ...extra,
    })

  const modelOf = async (
    files: ReadonlyMap<string, string>
  ): Promise<CompiledModel> => {
    const compiled = await compile(files)
    expect(errors(compiled.diagnostics)).toEqual([])
    return compiled.model!
  }
  const orgScopesModel = (extra: Record<string, string> = {}) =>
    modelOf(orgScopesFiles(extra))

  // DB-рівень: для ролі команд згенерованого `REVOKE` немає, її старі права
  // бачить лише витяг живої бази, а крок відкликання складає двигун.
  it("plan and apply revoke the old EXECUTE of both roles and the schema USAGE derived from it, and the next plan is empty", async () => {
    const model = await orgScopesModel()
    const { scope } = await engineScope(model)
    await inTarget("SELECT 1;", scope, async (target) => {
      await applyAndConverge(target, beforeOwnerOnly(model), () => {})
      expect(await privileges(target)).toEqual(each(true))

      await applyAndConverge(target, model, (steps) => {
        expect(steps.map((s) => s.sql).sort()).toEqual(
          ROLES.flatMap((role) => [
            `REVOKE ALL ON FUNCTION "scopes"."org_ids"() FROM "${role}"`,
            `REVOKE ALL ON SCHEMA "scopes" FROM "${role}"`,
          ]).sort()
        )
      })
      expect(await privileges(target)).toEqual(each(false))
    })
  })

  it("the upgrade keeps the schema USAGE the author granted verbatim to the query role", async () => {
    const [userRole, command] = ROLES
    const model = await orgScopesModel({
      "sql/scopes/grants.sql": `GRANT USAGE ON SCHEMA scopes TO ${quoteIdent(userRole!)};\n`,
      // Грант ролі платформи — борг, як його записує `introspect`
      "sql-debt.json": JSON.stringify({
        units: [`grant:grant:schema:scopes:${userRole}:usage`],
      }),
    })
    const { scope } = await engineScope(model)
    await inTarget("SELECT 1;", scope, async (target) => {
      await applyAndConverge(target, beforeOwnerOnly(model), () => {})
      expect(await privileges(target)).toEqual(each(true))

      await applyAndConverge(target, model, (steps) => {
        expect(steps.map((s) => s.sql).sort()).toEqual(
          [
            ...ROLES.map(
              (role) =>
                `REVOKE ALL ON FUNCTION "scopes"."org_ids"() FROM "${role}"`
            ),
            `REVOKE ALL ON SCHEMA "scopes" FROM "${command}"`,
          ].sort()
        )
      })
      expect(await privileges(target)).toEqual([
        { role: userRole, execute: false, usage: true },
        { role: command, execute: false, usage: false },
      ])
    })
  })

  // DB-рівень: факти `EXECUTE` і гранти `introspect` читає з живого каталогу,
  // а відкликає план. `USAGE` схеми лишається: спершу `introspect`, потім
  // `apply` — відоме обмеження §5.5, похідний `USAGE` лягає в теку як авторський.
  it("introspect writes the folder over the old grants, twice, and the plan revokes EXECUTE of every role", async () => {
    const roles = [...ROLES, ANON]
    const files = orgScopesFiles()
    const model = await modelOf(files)
    const { scope } = await engineScope(model)
    await inTarget("SELECT 1;", scope, async (target) => {
      await applyAndConverge(target, beforeOwnerOnly(model, roles), () => {})
      expect(await privileges(target, roles)).toEqual(
        roles.map((role) => ({ role, execute: true, usage: true }))
      )

      const dir = await freshProject()
      for (const [path, text] of files) {
        await mkdir(dirname(join(dir, path)), { recursive: true })
        await writeFile(join(dir, path), text)
      }
      const introspect = async () => {
        const result = await call(
          "introspect",
          {},
          options(dir, { [ENV]: target.url })
        )
        expect(errors(result.diagnostics)).toEqual([])
        expect(
          result.diagnostics
            .filter((d) => d.code === "introspect.execute-narrowed")
            .map((d) => [d.params?.function, d.params?.role])
            .sort()
        ).toEqual(roles.map((role) => ["scopes.org_ids", role]).sort())
        return { written: result.written, files: await readMetadataDir(dir) }
      }
      const first = await introspect()
      expect(first.written).toBe(true)
      expect(
        [...first.files.values()].filter((text) =>
          /GRANT EXECUTE ON (FUNCTION|ROUTINE)/i.test(text)
        )
      ).toEqual([])
      const second = await introspect()
      expect(second.files).toEqual(first.files)

      await applyAndConverge(target, await modelOf(second.files), (steps) => {
        expect(steps.map((s) => s.sql).sort()).toEqual(
          roles
            .map(
              (role) =>
                `REVOKE ALL ON FUNCTION "scopes"."org_ids"() FROM "${role}"`
            )
            .sort()
        )
      })
      expect(await privileges(target, roles)).toEqual(
        roles.map((role) => ({ role, execute: false, usage: true }))
      )
    })
  }, 180_000)
})

// Референсний домен має довідник «Користувачі», тож база несе платформний
// шар у схемі `simetra`. Прийом такої бази з нуля не визначений (спека
// користувачів §12): свіжий introspect розклав би `simetra` у метадані
// застосунку, а схема зарезервована. Тому домен проходить round-trip поверх
// власної теки: шар і види 1С описані в ній, генератор їх не дублює.

describe("what the round trip cannot carry is loud", () => {
  it("an exclusion constraint is unrepresentable by name", async () => {
    const diagnostics = await extractDiagnostics(
      `CREATE SCHEMA app;
       CREATE TABLE app.booking (
         id uuid PRIMARY KEY,
         during tstzrange NOT NULL,
         CONSTRAINT booking_no_overlap EXCLUDE USING gist (during WITH &&)
       );`,
      ["app"]
    )
    // Модель каталогу не має поля для EXCLUDE, тож до генератора воно не
    // доходить: гучно його називає вже extract, і `introspect` не пише нічого
    const messages = diagnostics
      .filter((d) => d.code === "engine.unrepresentable")
      .map((d) => d.message)
    expect(messages).toEqual([
      expect.stringMatching(/booking_no_overlap.*exclusion/),
    ])
    expect(messages[0]).toContain("app.booking")
  })

  it("an owner other than the session role is unrepresentable by name", async () => {
    // Таблицю ролі провайдера (роль API) політика двигуна виключає, і
    // її ловить перепис; власника поза ролями провайдера двигун читає ребром
    // `owner`, якого модель не має. Роль кластерна — прибирається в `finally`
    const role = testRoleName("round_trip_owner")
    // Роль кластерна, а членство власника в ній видає суперкористувач стека:
    // власник профілю не має ні `CREATEROLE`, ні `ADMIN` на неї, а сам він
    // `NOINHERIT`, тож права ролі успадковує лише явне `INHERIT`
    await asStack(`CREATE ROLE ${role} NOLOGIN`)
    await asStack(`GRANT ${role} TO ${OWNER} WITH INHERIT TRUE, SET TRUE`)
    try {
      const diagnostics = await extractDiagnostics(
        `CREATE SCHEMA app;
         CREATE TABLE app.ledger (id uuid PRIMARY KEY);
         GRANT CREATE ON SCHEMA app TO ${role};
         ALTER TABLE app.ledger OWNER TO ${role};`,
        ["app"]
      )
      // Сама роль — припущена інфраструктура кластера, не помилка: гучна
      // лише таблиця з чужим власником
      expect(
        diagnostics
          .filter((d) => d.code === "engine.unrepresentable")
          .map((d) => d.message)
      ).toEqual([
        `table:app.ledger: property owner cannot be represented in the catalog model: owner role:${role} is not the default owner`,
      ])
    } finally {
      await dropRoles(role)
    }
  })

  it("a cast is an unmodeled class", async () => {
    const diagnostics = await extractDiagnostics(
      `CREATE SCHEMA app;
       CREATE TYPE app.pair AS (a int, b int);
       CREATE CAST (app.pair AS text) WITH INOUT;`,
      ["app"]
    )
    expect(
      diagnostics
        .filter((d) => d.code === "engine.unmodeled-class")
        .map((d) => d.message)
    ).toEqual([expect.stringMatching(/^1 object\(s\) of class cast /)])
  })
})

describe("function volatility is read under the extraction search_path", () => {
  // Ідентичність двигуна кваліфікує типи аргументів, бо витяг іде під
  // `search_path = pg_catalog`; факт волатильності під типовим шляхом сесії
  // дав би некваліфікований тип зі схеми на шляху, і функція мовчки лишилася б
  // без явної VOLATILE — тобто боргом закритої оболонки
  it.each([
    [
      "public",
      `CREATE TYPE public.mood AS ENUM ('ok', 'bad');
       CREATE FUNCTION app.rate(a public.mood) RETURNS integer
         LANGUAGE sql VOLATILE AS $$ SELECT 1 $$;`,
    ],
  ])(
    "a VOLATILE function over a type in %s gets explicit VOLATILE and is not debt",
    async (_schema, sql) => {
      const scope = scopeOf(["app", "public"])
      await inTarget(`CREATE SCHEMA app;\n${sql}`, scope, async (target) => {
        const extracted = await engine.extract(target, scope)
        expect(errors(extracted.diagnostics)).toEqual([])
        const unit = extracted.model.units.find(
          (u) => u.class === "function" && u.name === "rate"
        )
        expect(unit?.volatility).toBe("volatile")
        const reversed = await reverseGenerate(extracted.model, {
          project: {
            name: "RoundTrip",
            defaultSchema: "app",
            attributeCase: "snake_case",
          },
          existing: new Map(),
          newId: () => randomUUID(),
          schemaPath,
          parse: parser(),
        })
        expect(errors(reversed.diagnostics)).toEqual([])
        const text = [...reversed.files].find(([path]) =>
          path.includes("/rate")
        )?.[1]
        expect(text).toMatch(/\bVOLATILE\b/)
        const debt = JSON.parse(
          reversed.files.get("sql-debt.json") ?? "{}"
        ) as { units?: string[] }
        expect(debt.units ?? []).not.toContain(unit!.identity)
      })
    }
  )
})
