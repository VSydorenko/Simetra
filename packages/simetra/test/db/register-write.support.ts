import { randomUUID } from "node:crypto"
import type pg from "pg"
import { expect } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  SIGNAL_OUTBOX,
  ZERO_UUID,
  channelTopic,
  type CommandContext,
} from "simetra/model"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { compileWithCodeNames } from "../../src/compiler/__tests__/fixtures/name-scope"
import {
  PROJECT_FILE,
  ROLE_FILE,
  SUBJECT_PRICE_FILE,
  SUBJECT_PRICE_TABLE,
  grant,
  objects,
  periodicRegister,
  policyDomain,
  refAttribute,
  role,
  singletonRegisters,
  withSql,
  type HandlerFixture,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import {
  claimsFor,
  commandAs,
  commandSteps,
  type CommandStep,
  type Refusal,
} from "./connection"
import {
  assignmentRow,
  insert,
  orgDeltaRow,
  profileLayer,
  type Assignment,
  type Delta,
  type Seed,
} from "./rights-seed"

/**
 * Модель і засів ядра набору записів (`register-write`): періодичний регістр
 * `SubjectPrice` з обсягом виміру `region`, полями-посиланнями `project` і `about` (поліморфне) та поясом
 * проєкту, відмінним від UTC, тож обрізання періоду видно на годинах.
 */

const PRICE = objects(["InformationRegister", "SubjectPrice"])
const REGION = { dimension: "region" }

/** Регістри інших форм: значення за замовчуванням, лише виміри, одинак скоупу. */
export const LIMIT_TABLE = "region_limit"
export const TAG_TABLE = "region_tag"
export const BANNER_TABLE = "org_banner"
/** Власна дія регістра цін: у контексті команди вона пишуча, а ядра не має. */
export const APPROVE_ID = uuid(9919)
/** Одинак без скоупу: його ключ порожній. */
export const GLOBAL_BANNER_TABLE = "global_banner"
export const LIMIT_ID = uuid(9930)
export const TAG_ID = uuid(9940)
const GLOBAL_WRITER_ID = uuid(9950)
const OTHERS = objects(
  ["InformationRegister", "RegionLimit"],
  ["InformationRegister", "RegionTag"],
  ["InformationRegister", "OrgBanner"]
)
const otherRegister = (
  n: number,
  name: string,
  table: string,
  rest: object
) => ({
  [`information-registers/${name}/${name}.meta.json`]: {
    id: uuid(n),
    kind: "InformationRegister",
    name,
    physicalName: table,
    kindLabel: table,
    scope: "org",
    ...rest,
  },
})
const regionDimension = (n: number) =>
  refAttribute(n, "region", "region_id", objects(["Catalog", "Region"])[0]!)
const text = (n: number, name: string) => ({
  id: uuid(n),
  name,
  physicalName: name,
  type: "String",
  length: 50,
})
const OTHER_REGISTERS = {
  ...otherRegister(9930, "RegionLimit", LIMIT_TABLE, {
    dimensions: [regionDimension(9931)],
    resources: [
      {
        id: uuid(9932),
        name: "amount",
        physicalName: "amount",
        type: "Integer",
        defaultValue: 3,
      },
      text(9933, "note"),
    ],
  }),
  ...otherRegister(9940, "RegionTag", TAG_TABLE, {
    dimensions: [regionDimension(9941), text(9942, "tag")],
  }),
}

/** Ролі: обсяги `read`, `append`, `write` на регістрі. Проєктів не бачить лише `Blind`. */
const ROLES = {
  /** Усе в цілому скоупі. */
  Writer: [["any", ["read", "append", "write"]]],
  /** Бачить і додає в цілому скоупі, змінює лише свої регіони. */
  Narrow: [
    ["any", ["read", "append"]],
    [REGION, ["write"]],
  ],
  /** Бачить і змінює лише свої регіони, додає всюди. */
  Blind: [
    ["any", ["append"]],
    [REGION, ["read", "write"]],
  ],
  /** Журнал: лише додає у своїх регіонах. */
  Journal: [[REGION, ["append"]]],
} as const

type RoleName = keyof typeof ROLES
const roleIds = Object.fromEntries(
  Object.keys(ROLES).map((name, i) => [name, uuid(9900 + i)])
) as Record<RoleName, string>

/** Обробник підписки на регістр: функція з тілом `body`. */
const priceHandler = (
  n: number,
  event: "beforeWrite" | "onWrite" | "beforeDelete",
  body: string
): HandlerFixture => {
  const name = `Price${event[0]!.toUpperCase()}${event.slice(1)}`
  const fn = `price_${event.toLowerCase()}`
  return {
    layer: {
      [`event-subscriptions/${name}/${name}.meta.json`]: {
        id: uuid(n),
        kind: "EventSubscription",
        name,
        physicalName: fn,
        sources: PRICE,
        event,
        handler: { schema: "public", name: fn },
      },
    },
    sql: {
      [`sql/public/${fn}.sql`]: `CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN ${body} END $$;`,
    },
  }
}

/**
 * Обробники, які вмикає сам коментар запису: `skip` — запис пропущено, `keep` —
 * видалення пропущено, `upper` — обробник сам змінює запис, `duplicate` —
 * чужий `23505`. Без цих слів вони нічого не роблять.
 */
const HANDLERS = [
  priceHandler(
    9920,
    "beforeWrite",
    "IF NEW.comment = 'skip' THEN RETURN NULL; END IF; IF NEW.comment = 'upper' THEN NEW.comment := 'UPPER'; END IF; RETURN NEW;"
  ),
  priceHandler(
    9921,
    "beforeDelete",
    "IF OLD.comment = 'keep' THEN RETURN NULL; END IF; RETURN OLD;"
  ),
  priceHandler(
    9922,
    "onWrite",
    "IF EXISTS (SELECT 1 FROM unnest(ARRAY['duplicate']) AS x(word) WHERE x.word = NEW.comment) THEN RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'handler', CONSTRAINT = 'handler_key'; END IF; RETURN NULL;"
  ),
]

/**
 * Модель набору. `plain` — без полів, що повторюють імена з тіл функцій: сотня
 * зайвих колонок робить паралельні кейси у рази довшими.
 */
export async function registerWriteModel(
  build: "codeNames" | "plain" = "codeNames",
  ...extra: HandlerFixture[]
): Promise<CompiledModel> {
  const price = periodicRegister()[SUBJECT_PRICE_FILE] as {
    attributes: object[]
  }
  const result = await (build === "plain" ? compile : compileWithCodeNames)(
    withSql(
      policyDomain(
        periodicRegister(),
        singletonRegisters(),
        OTHER_REGISTERS,
        {
          [SUBJECT_PRICE_FILE]: {
            access: [{ attribute: "region", dimension: "region" }],
            customActions: [
              {
                id: APPROVE_ID,
                name: "approve",
                effects: { header: ["comment"] },
              },
            ],
            attributes: [
              ...price.attributes,
              refAttribute(
                9910,
                "project",
                "project_id",
                objects(["Catalog", "Project"])[0]!
              ),
              {
                id: uuid(9911),
                name: "about",
                physicalName: "about",
                type: "Ref",
                allowedTypes: objects(
                  ["Catalog", "Project"],
                  ["Catalog", "Region"]
                ),
              },
            ],
          },
          ...Object.fromEntries(
            Object.entries(ROLES).map(([name, grants]) => [
              ROLE_FILE(`Price${name}`),
              role(
                roleIds[name as RoleName],
                `Price${name}`,
                { scopeKind: "org" },
                {
                  grants: [
                    ...grants.map(([extent, actions]) =>
                      grant(PRICE, [...actions], extent)
                    ),
                    ...(name === "Writer"
                      ? [grant(OTHERS, ["read", "append", "write"], "any")]
                      : []),
                    grant(
                      objects(
                        ["Catalog", "Region"],
                        ...(name === "Blind"
                          ? []
                          : [["Catalog", "Project"] as [string, string]])
                      ),
                      ["read"],
                      "any"
                    ),
                  ],
                }
              ),
            ])
          ),
        },
        {
          [ROLE_FILE("GlobalBannerWriter")]: role(
            GLOBAL_WRITER_ID,
            "GlobalBannerWriter",
            "global",
            {
              grants: [
                grant(
                  objects(["InformationRegister", "GlobalBanner"]),
                  ["read", "append", "write"],
                  "any"
                ),
                // Право кореня виду скоупу: під контекстом регістра воно не
                // діє.
                grant(objects(["Catalog", "Organization"]), ["create"], "any"),
              ],
            }
          ),
        },
        profileLayer(),
        { [PROJECT_FILE]: { timezone: "Europe/Kyiv" } },
        ...[...HANDLERS, ...extra].map((h) => h.layer)
      ),
      ...HANDLERS,
      ...extra
    )
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

/**
 * Засів: тенанти A і B, проєкти PA і PB, регіони r1, r2 (A) і rB (B). `w` — Writer в
 * обох тенантах; `n` — Narrow, `b` — Blind, `j` — Journal в A з регіоном r1;
 * `wide` — Blind з дельтою `allow write any`, тобто `write` ширший за `read`;
 * `g` пише одинак без скоупу й може створити організацію.
 */
export async function seedRegisterWrite(client: pg.Client): Promise<Seed> {
  const ids: Seed = {}
  const create = async (
    key: string,
    table: string,
    values: Record<string, unknown> = {}
  ) => {
    ids[key] = randomUUID()
    await insert(client, table, { id: ids[key], ...values })
  }
  const member = async (user: string, org: string, assignment: Assignment) => {
    ids[user] ??= await signUp(client)
    await create(`${user}@${org}`, "org_member", {
      org_id: ids[org],
      user_id: ids[user],
    })
    await insert(client, "org_role_assignments", {
      org_id: ids[org],
      ...assignmentRow(ids[`${user}@${org}`]!, assignment),
    })
  }
  await create("A", "organization")
  await create("B", "organization")
  await create("PA", "project", { org_id: ids.A })
  await create("PB", "project", { org_id: ids.B })
  await create("r1", "region", { org_id: ids.A })
  await create("r2", "region", { org_id: ids.A })
  await create("rB", "region", { org_id: ids.B })
  await create("wideRole", "org_roles", {
    org_id: ids.A,
    archetype: roleIds.Blind,
  })
  const wide: Delta = ["allow", SUBJECT_PRICE_TABLE, "write", "any"]
  await insert(
    client,
    "org_roles_delta",
    orgDeltaRow(ids.A!, ids.wideRole!, 1, wide)
  )
  await member("w", "A", { archetype: roleIds.Writer })
  await member("w", "B", { archetype: roleIds.Writer })
  await member("n", "A", { archetype: roleIds.Narrow })
  await member("b", "A", { archetype: roleIds.Blind })
  await member("j", "A", { archetype: roleIds.Journal })
  await member("wide", "A", { customRole: ids.wideRole })
  ids.g = await signUp(client)
  await insert(
    client,
    "global_role_assignments",
    assignmentRow(ids.g, { archetype: GLOBAL_WRITER_ID })
  )
  for (const user of ["n", "b", "j", "wide"])
    await insert(client, "member_region", {
      org_id: ids.A,
      member_id: ids[`${user}@A`],
      region_id: ids.r1,
    })
  return ids
}

export type Mode = "replace" | "merge" | "keepExisting"

export interface WriteCall {
  filter: unknown
  records: unknown
  expected?: unknown
  /** Рядок поза `Mode` — вхід, який ядро мусить відмовити. */
  mode: Mode | (string & {}) | null
  context?: Partial<CommandContext>
  /** Регістр; типово — ціни. */
  table?: string
}

/** Контекст, оператор і параметри виклику — так, як їх зробить T3. */
export function kernelCall(call: WriteCall) {
  const table = call.table ?? SUBJECT_PRICE_TABLE
  const context: CommandContext = {
    action: call.mode === "keepExisting" ? "append" : "write",
    object: table,
    root: ZERO_UUID,
    ...call.context,
  }
  return {
    context,
    sql: `SELECT public.${table}_write($1::jsonb, $2::jsonb, $3::jsonb, $4)`,
    params: [
      JSON.stringify(call.filter),
      JSON.stringify(call.records),
      call.expected === undefined ? null : JSON.stringify(call.expected),
      call.mode,
    ],
  }
}

export function writeAs(
  client: pg.Client,
  user: string,
  call: WriteCall,
  options: { after?: string } = {}
) {
  const { context, sql, params } = kernelCall(call)
  return commandAs(client, claimsFor("user", user), context, sql, {
    ...options,
    params,
  })
}

export interface SignalRow {
  channel: string
  data: Record<string, unknown>
}

/** Рядок `invalidate` каналу об'єкта: `data` рівно `{ object, op }`. */
export const invalidateRow = (
  scopeKindId: string,
  scope: string,
  object: string
): SignalRow => ({
  channel: channelTopic({ kind: "changes", scopeKindId, scope, object }),
  data: { object, op: "invalidate" },
})

/** Вставка рядка outbox від ролі команд — повз ядро. */
export const outboxInsert = (row: SignalRow): CommandStep => ({
  sql: `INSERT INTO ${SIGNAL_OUTBOX.schema}.${SIGNAL_OUTBOX.name} (method, payload) VALUES ('publish', $1::jsonb)`,
  params: [JSON.stringify(row)],
})

/**
 * Рядки outbox, які дописали виклики ядра однієї команди, без `id` штампа;
 * відмова — нею самою.
 */
export async function signalsOf(
  client: pg.Client,
  user: string,
  ...calls: WriteCall[]
): Promise<SignalRow[] | Refusal> {
  const outbox: CommandStep = {
    check: async (c) =>
      (
        await c.query<SignalRow>(
          `SELECT o.payload ->> 'channel' AS channel, (o.payload -> 'data') - 'id' AS data FROM ${SIGNAL_OUTBOX.schema}.${SIGNAL_OUTBOX.name} o ORDER BY o.id`
        )
      ).rows,
  }
  const { completed, refusal } = await commandSteps(
    client,
    claimsFor("user", user),
    [outbox, ...calls.map(kernelCall), outbox]
  )
  if (refusal !== undefined) return refusal
  const before = completed[0] as SignalRow[]
  return (completed.at(-1) as SignalRow[]).slice(before.length)
}
