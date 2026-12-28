import {
  PLATFORM_ROLES,
  PLATFORM_SCHEMA,
  REGISTER_WRITE_MODE_ACTIONS,
  SIGNAL_MERGE_MODE,
  SIGNAL_MODE_SETTING,
  SIGNAL_OUTBOX,
  TOPIC_UUID_PATTERN,
  ZERO_UUID,
  quoteIdent,
  type PhysicalSnapshot,
} from "simetra/model"
import {
  isSignalObject,
  registerChannelAccess,
  scopeKindSets,
  scopeSetSelect,
} from "../access-units"
import { bodyRequires } from "../catalog-command/units"
import {
  mainTableOf,
  qualified,
  type AccessContract,
  type Contracts,
  tableRights,
} from "../contracts"
import { compareStrings } from "../diagnostics"
import { CURRENT_USER } from "../membership-functions"
import { dollarTag } from "../movement-functions"
import type { RegisterWriteContract } from "../register-write-units"
import { COMMAND_FUNCTIONS } from "../rights/command-units"
import { hasRightsFunctions, uuidLiteral, call } from "../rights/functions"
import {
  renderCondition,
  rowFreeGrants,
  type RightsCondition,
} from "../rights/predicates"
import { opensEveryRow } from "../rights/public-read"
import { executeGrants } from "../sql/execute-grants"
import type { SqlParser } from "../sql/parse"
import type { PlpgsqlParser } from "../sql/plpgsql"
import { generatedUnit, type SqlUnit } from "../sql/units"
import { sqlLiteral } from "../stages/model"
import { SIGNAL_FUNCTIONS } from "./names"

/**
 * The outbox `INSERT` policy of the command role
 * (`docs/architecture/realtime.md` «Outbox і споживач»).
 */
export const SIGNAL_INSERT_POLICY = "signal_outbox_command_insert"

/** Канал змін — рівно три сегменти UUID нижнього регістру, як у `parseTopic`. */
const CHANGES_TOPIC = `^simetra:(${TOPIC_UUID_PATTERN}):(${TOPIC_UUID_PATTERN}):(${TOPIC_UUID_PATTERN})$`

/**
 * Канал прав скоупу (реалтайм «Канали»): вид і скоуп; глобальний — обидва нулі.
 */
const RIGHTS_TOPIC = `^simetra-rights:(${TOPIC_UUID_PATTERN}):(${TOPIC_UUID_PATTERN})$`

/** Канал прав користувача (реалтайм «Канали»): id користувача. */
const USER_TOPIC = `^simetra-user:(${TOPIC_UUID_PATTERN})$`

/** Операції сигналу зміни рядка (схема відправки реалтайм «Формат сигналу»). */
const CHANGE_OPS = ["create", "update", "markDeletion", "delete"] as const

/** Дії контексту ядра запису регістра: за режимами операції `write`. */
const REGISTER_WRITE_ACTIONS = [
  ...new Set(Object.values(REGISTER_WRITE_MODE_ACTIONS)),
]

export interface SignalInput {
  contracts: Pick<
    Contracts,
    | "access"
    | "membership"
    | "registers"
    | "rights"
    | "roles"
    | "users"
    | "membershipSources"
  >
  /** Регістри з ядром запису: лише їхній канал відкрито ролі команд. */
  registerWrites: readonly Pick<
    RegisterWriteContract,
    "objectId" | "kindLabel"
  >[]
  physical: PhysicalSnapshot
  module: string
  /** Одиниці інших генераторів: функції, які кличе тіло, — ребра `requires`. */
  units: readonly Pick<SqlUnit, "class" | "identity">[]
  parse: SqlParser
  plpgsql: PlpgsqlParser
}

/** Факти сигнального об'єкта чи регістра для гілки авторизації каналу. */
interface SignalFacts {
  objectId: string
  /** Вид скоупу; нескоуплений — `ZERO_UUID`, як у каналі. */
  kindId: string
  /** Запит множини скоупів межі тенанта; нескоуплений — немає. */
  scopeSet?: string
  /**
   * `publicRead` відкриває всі рядки (`opensEveryRow`): умовний сигнал не
   * відкриває — id і версії чернеток бачив би кожен, тож канал судить право
   * `read`, як без `publicRead`.
   */
  publicRead: boolean
  /** Безрядкова форма права `read`; без функцій прав чи дії — порожньо. */
  readGrants: RightsCondition[]
  /**
   * Колонка єдиного ключа UUID основної таблиці. Немає — канал регістра
   * (`docs/architecture/registers.md` «Сигнал»): рядкових змін він не несе.
   */
  keyColumn?: string
}

/**
 * Генератор `signal` (реалтайм «Ядро команди», «Авторизація каналу»): відправка
 * `signal` і `signal_invalidate`, оракул каналу `signal_topic_allowed`, правило
 * форми `signal_payload_allowed` і політика `INSERT` outbox для ролі команд.
 * Лише там, де є функції прав, як ядро команд: без ядра сигналів не шле ніхто,
 * а RLS outbox без політики відхиляє будь-яку вставку ролі команд
 * (fail-closed).
 */
export function buildSignalUnits(input: SignalInput): SqlUnit[] {
  const { contracts } = input
  if (!hasRightsFunctions(contracts)) return []
  const facts = signalFacts(input)
  const kinds = scopeKindSets(contracts.access)
  const unit = (sql: string, requires?: SqlUnit["requires"]): SqlUnit => ({
    ...generatedUnit(sql, PLATFORM_SCHEMA, input.parse),
    module: input.module,
    generator: "signal",
    ...(requires === undefined ? {} : { requires }),
  })
  const topic = topicAllowedFunction(facts, kinds)
  const topicUnit = unit(topic, bodyRequires(topic, input))
  const payload = payloadAllowedFunction(facts, input.registerWrites)
  const payloadUnit = unit(
    payload,
    bodyRequires(payload, { ...input, units: [...input.units, topicUnit] })
  )
  const topicSignature = `${qualified(SIGNAL_FUNCTIONS.topicAllowed)}(text, boolean)`
  const payloadSignature = `${qualified(SIGNAL_FUNCTIONS.payloadAllowed)}(jsonb)`
  // Відправка: форму не перевіряє (реалтайм «Авторизація каналу») — її судить
  // політика `INSERT`, тож `EXECUTE` лише ролі команд (`docs/architecture/realtime.md` «Авторизація каналу»): інша роль
  // дала б тій самій політиці вставку від себе.
  const senders = [
    {
      signature: `${qualified(SIGNAL_FUNCTIONS.signal)}(uuid, uuid, uuid, jsonb, bigint, text)`,
      sql: signalFunction(),
    },
    {
      signature: `${qualified(SIGNAL_FUNCTIONS.invalidate)}(uuid, uuid, uuid)`,
      sql: invalidateFunction(),
    },
  ].flatMap(({ signature, sql }) => [
    unit(sql, bodyRequires(sql, input)),
    ...executeGrants(signature, ["command"]).map((grant) => unit(grant)),
  ])
  // Сигнали прав (реалтайм «Ядро команди»): `EXECUTE` нікому — їх кличе лише
  // definer-тригер сигналу прав від власника; грант дав би будь-якій ролі
  // підробити сигнал.
  const rightsSenders = [
    {
      signature: `${qualified(SIGNAL_FUNCTIONS.rights)}(uuid, uuid)`,
      sql: rightsFunction(),
    },
    {
      signature: `${qualified(SIGNAL_FUNCTIONS.userRights)}(uuid)`,
      sql: userRightsFunction(),
    },
  ].flatMap(({ signature, sql }) => [
    unit(sql, bodyRequires(sql, input)),
    ...executeGrants(signature, []).map((grant) => unit(grant)),
  ])
  return [
    ...senders,
    ...rightsSenders,
    topicUnit,
    // реалтайм «Авторизація каналу»: `PUBLIC` дав би будь-якій ролі з `USAGE`
    // на `simetra` оракул прав; `EXECUTE` — роль, що вставляє в outbox, і роль,
    // що видає токени.
    ...executeGrants(topicSignature, ["user", "command"]).map((grant) =>
      unit(grant)
    ),
    payloadUnit,
    // реалтайм «Авторизація каналу»: інакше правило форми стало б другим входом
    // в оракул.
    ...executeGrants(payloadSignature, ["command"]).map((grant) => unit(grant)),
    unit(
      `CREATE POLICY ${SIGNAL_INSERT_POLICY} ON ${qualified(SIGNAL_OUTBOX)} ` +
        `FOR INSERT TO ${quoteIdent(PLATFORM_ROLES.command)} ` +
        `WITH CHECK (${qualified(SIGNAL_FUNCTIONS.payloadAllowed)}(payload));`
    ),
  ].sort((a, b) => compareStrings(a.identity, b.identity))
}

function signalFacts(input: SignalInput): SignalFacts[] {
  const { contracts, physical } = input
  const model = { physical, contracts }
  const rightsById = new Map(
    tableRights(contracts.rights).map((r) => [r.objectId, r])
  )
  // Вид, межа тенанта й безрядкове право `read` — однаково для об'єкта й
  // регістра: той самий контракт доступу основної таблиці й контракт прав.
  const channel = (
    access: AccessContract,
    main: NonNullable<ReturnType<typeof mainTableOf>>
  ): SignalFacts => {
    const rights = rightsById.get(access.objectId)
    const readable = rights?.actions.some((a) => a.action === "read") === true
    return {
      objectId: access.objectId,
      kindId: access.scope?.scopeKindId ?? ZERO_UUID,
      ...(access.scope === undefined
        ? {}
        : { scopeSet: scopeSetSelect(access.scope) }),
      publicRead: opensEveryRow(access),
      readGrants:
        rights !== undefined && readable
          ? rowFreeGrants(rights, "read", main)
          : [],
    }
  }
  const objects = contracts.access.flatMap((access): SignalFacts[] => {
    const main = mainTableOf(physical, access.objectId)
    if (
      main === undefined ||
      main.schema !== access.table.schema ||
      main.name !== access.table.name ||
      !isSignalObject(model, access.objectId)
    )
      return []
    // `isSignalObject` уже довів: ключ — одна колонка `uuid`.
    return [
      { ...channel(access, main), keyColumn: main.primaryKey!.columns[0]! },
    ]
  })
  // Регістр — окремою гілкою (регістри «Сигнал»): `isSignalObject` його не бере, бо
  // канал регістра несе лише `invalidate`, хоч би яким був ключ.
  const registers = contracts.registers.flatMap((register): SignalFacts[] => {
    const access = registerChannelAccess(contracts.access, register)
    const main = mainTableOf(physical, register.registerId)
    return access === undefined || main === undefined
      ? []
      : [channel(access, main)]
  })
  return [...objects, ...registers].sort((a, b) =>
    compareStrings(a.objectId, b.objectId)
  )
}

/** Умова права без рядка: скоуп каналу замість колонки скоупу рядка. */
function renderGrant(condition: RightsCondition): string {
  return condition.kind === "column"
    ? `v_scope = ANY (ARRAY(SELECT ${call(condition.set.fn, condition.set.args)}))`
    : renderCondition(condition)
}

/** Скоуп каналу в межі тенанта писаря чи читача (`scopeSetSelect`). */
function inScope(fact: SignalFacts): string {
  return fact.scopeSet === undefined
    ? `v_scope = ${uuidLiteral(ZERO_UUID)}`
    : `v_scope = ANY (ARRAY(${fact.scopeSet}))`
}

/**
 * Відправка (реалтайм «Авторизація каналу»): лише скоуп. Право читання писаря
 * не судиться: писар лише з контейнерною роллю має право запису без права
 * каналу, і його сигнал мовчки зник би для всіх.
 */
function sendCondition(fact: SignalFacts): string {
  return inScope(fact)
}

/**
 * Підписка (реалтайм «Авторизація каналу»): скоуп **і** безрядкове право
 * `read`. Лише контейнерне право канал не відкриває: роль на одному контейнері
 * інакше бачила б id і версії рядків усіх контейнерів скоупу. `publicRead` —
 * будь-який дійсний користувач.
 */
function subscribeCondition(fact: SignalFacts): string {
  if (fact.publicRead) {
    return fact.scopeSet === undefined ? inScope(fact) : "true"
  }
  if (fact.readGrants.length === 0) return "false"
  return `${inScope(fact)} AND (${fact.readGrants.map(renderGrant).join(" OR ")})`
}

/**
 * Підписка на канал прав скоупу (реалтайм «Авторизація каналу»): глобальний —
 * обидва нулі, будь-який дійсний користувач; скоуп — лише вид скоупу моделі й
 * скоуп у межі тенанта виду (`scopeSetSelect`). Змішані нулі й чужий вид —
 * `false`: нульовий вид має лише гілку обох нулів, а нульового скоупу множина
 * не містить. Гілки — з відступом 6, щоб не змішатися з гілками об'єктів.
 */
function rightsDecision(
  kinds: readonly [kindId: string, set: string][]
): string[] {
  const zero = uuidLiteral(ZERO_UUID)
  return [
    "    RETURN COALESCE(CASE v_kind",
    `      WHEN ${zero} THEN v_scope = ${zero}`,
    ...kinds.map(
      ([kindId, set]) =>
        `      WHEN ${uuidLiteral(kindId)} THEN v_scope = ANY (ARRAY(${set}))`
    ),
    "      ELSE false",
    "    END, false);",
  ]
}

/**
 * `simetra.signal_topic_allowed(p_topic, p_send)` — оракул каналу (реалтайм
 * «Авторизація каналу»). `SECURITY DEFINER`: функції множин і прав кличе від
 * власника, а роль, що питає, обмежує `EXECUTE` (Р10). Гілка — лише для
 * сигнального об'єкта й регістра з каналом (`registerChannelAccess`);
 * несигнальний і чужий формат — `false`. Канали прав і користувача відкриває
 * лише підписка: сигнали прав шле definer-код власника (реалтайм
 * «Сигнали прав»), а роль команд інакше підробляла б їх.
 */
function topicAllowedFunction(
  facts: readonly SignalFacts[],
  kinds: readonly [kindId: string, set: string][]
): string {
  const branches = facts.map(
    (fact) =>
      `    WHEN ${uuidLiteral(fact.objectId)} THEN v_kind = ${uuidLiteral(fact.kindId)} AND CASE WHEN p_send THEN ${sendCondition(fact)} ELSE ${subscribeCondition(fact)} END`
  )
  const decision =
    branches.length === 0
      ? ["  RETURN false;"]
      : [
          "  RETURN COALESCE(CASE v_parts[3]::uuid",
          ...branches,
          "    ELSE false",
          "  END, false);",
        ]
  return plpgsqlFunction(
    `${qualified(SIGNAL_FUNCTIONS.topicAllowed)}(p_topic text, p_send boolean)`,
    "SECURITY DEFINER",
    [
      "DECLARE",
      "  v_parts text[];",
      "  v_kind uuid;",
      "  v_scope uuid;",
      "BEGIN",
      `  IF ${CURRENT_USER} IS NULL THEN`,
      "    RETURN false;",
      "  END IF;",
      `  v_parts := regexp_match(p_topic, ${sqlLiteral(USER_TOPIC)});`,
      "  IF v_parts IS NOT NULL THEN",
      `    RETURN NOT p_send AND v_parts[1]::uuid = ${CURRENT_USER};`,
      "  END IF;",
      `  v_parts := regexp_match(p_topic, ${sqlLiteral(RIGHTS_TOPIC)});`,
      "  IF v_parts IS NOT NULL THEN",
      "    IF p_send THEN",
      "      RETURN false;",
      "    END IF;",
      "    v_kind := v_parts[1]::uuid;",
      "    v_scope := v_parts[2]::uuid;",
      ...rightsDecision(kinds),
      "  END IF;",
      `  v_parts := regexp_match(p_topic, ${sqlLiteral(CHANGES_TOPIC)});`,
      "  IF v_parts IS NULL THEN",
      "    RETURN false;",
      "  END IF;",
      "  v_kind := v_parts[1]::uuid;",
      "  v_scope := v_parts[2]::uuid;",
      ...decision,
      "END",
    ]
  )
}

/**
 * `simetra.signal_payload_allowed(p_payload)` — умова політики `INSERT` outbox
 * (реалтайм «Авторизація каналу», Р15): канал за оракулом у режимі відправки,
 * точна форма `data` за `op`, `object` = об'єкт топіка, рівно один ключ з ім'ям
 * колонки ключа об'єкта й UUID; канал регістра — лише `invalidate` з ядра
 * запису цього регістра, а без ядра — відмова (регістри «Сигнал»). Правило
 * форми — лише тут. `id` у `data` ставить тригер штампа до перевірки політики,
 * а звіряє з рядком `CHECK` таблиці, тож тут він не судиться. `SECURITY INVOKER`: імена колонок — сталі компіляції, прав власника
 * не треба.
 */
function payloadAllowedFunction(
  facts: readonly SignalFacts[],
  registerWrites: SignalInput["registerWrites"]
): string {
  const keyed = facts.flatMap((fact) =>
    fact.keyColumn === undefined
      ? []
      : [{ objectId: fact.objectId, keyColumn: fact.keyColumn }]
  )
  const labels = new Map(registerWrites.map((w) => [w.objectId, w.kindLabel]))
  const registers = facts.filter((fact) => fact.keyColumn === undefined)
  const privileged = registers.filter((fact) => !labels.has(fact.objectId))
  const written = registers.flatMap((fact) => {
    const label = labels.get(fact.objectId)
    return label === undefined ? [] : [{ objectId: fact.objectId, label }]
  })
  const keyColumn =
    keyed.length === 0
      ? "NULL"
      : [
          "CASE v_parts[3]::uuid",
          ...keyed.map(
            (fact) =>
              `WHEN ${uuidLiteral(fact.objectId)} THEN ${sqlLiteral(fact.keyColumn)}`
          ),
          "END",
        ].join(" ")
  const exact = (keys: readonly string[]) => {
    const array = `ARRAY[${[...keys].sort(compareStrings).map(sqlLiteral).join(", ")}]`
    return `v_data ?& ${array} AND v_data - ${array} = '{}'::jsonb`
  }
  return plpgsqlFunction(
    `${qualified(SIGNAL_FUNCTIONS.payloadAllowed)}(p_payload jsonb)`,
    "SECURITY INVOKER",
    [
      "DECLARE",
      "  v_parts text[];",
      "  v_data jsonb;",
      "  v_keys jsonb;",
      "  v_key text;",
      ...(written.length === 0 ? [] : ["  v_register text;"]),
      "BEGIN",
      "  IF jsonb_typeof(p_payload -> 'channel') IS DISTINCT FROM 'string'",
      "    OR jsonb_typeof(p_payload -> 'data') IS DISTINCT FROM 'object' THEN",
      "    RETURN false;",
      "  END IF;",
      `  IF ${qualified(SIGNAL_FUNCTIONS.topicAllowed)}(p_payload ->> 'channel', true) IS NOT TRUE THEN`,
      "    RETURN false;",
      "  END IF;",
      `  v_parts := regexp_match(p_payload ->> 'channel', ${sqlLiteral(CHANGES_TOPIC)});`,
      // Канал регістра без ядра запису — до гілки `invalidate`, яка інакше
      // пропустила б `{ object, op }`: його пише лише функція рухів від
      // власника, а роль команд його не підробляє (регістри «Сигнал»).
      ...(privileged.length === 0
        ? []
        : [
            `  IF v_parts[3]::uuid IN (${privileged.map((fact) => uuidLiteral(fact.objectId)).join(", ")}) THEN`,
            "    RETURN false;",
            "  END IF;",
          ]),
      "  v_data := (p_payload -> 'data') - 'id';",
      "  IF jsonb_typeof(v_data -> 'object') IS DISTINCT FROM 'string'",
      "    OR (v_data ->> 'object') IS DISTINCT FROM v_parts[3]",
      "    OR jsonb_typeof(v_data -> 'op') IS DISTINCT FROM 'string' THEN",
      "    RETURN false;",
      "  END IF;",
      // Регістр з ядром: сигнал шле лише команда запису цього самого регістра.
      // `command_current`, а не сувора поверхня: без контексту це звичайна
      // відмова політики.
      ...(written.length === 0
        ? []
        : [
            `  v_register := CASE v_parts[3]::uuid ${written.map((w) => `WHEN ${uuidLiteral(w.objectId)} THEN ${sqlLiteral(w.label)}`).join(" ")} END;`,
            "  IF v_register IS NOT NULL THEN",
            `    IF (v_data ->> 'op') <> 'invalidate' OR NOT EXISTS (SELECT 1 FROM ${qualified(COMMAND_FUNCTIONS.current)}() AS c WHERE c.object = v_register AND c.action IN (${REGISTER_WRITE_ACTIONS.map(sqlLiteral).join(", ")})) THEN`,
            "      RETURN false;",
            "    END IF;",
            "  END IF;",
          ]),
      "  IF (v_data ->> 'op') = 'invalidate' THEN",
      `    RETURN ${exact(["object", "op"])};`,
      "  END IF;",
      `  IF (v_data ->> 'op') <> ALL (ARRAY[${CHANGE_OPS.map(sqlLiteral).join(", ")}])`,
      `    OR NOT (${exact(["keys", "object", "op", "row_ver"])}) THEN`,
      "    RETURN false;",
      "  END IF;",
      // Версія — ціле додатне число з послідовності (`docs/architecture/client-write.md` «Версія рядка»).
      "  IF jsonb_typeof(v_data -> 'row_ver') IS DISTINCT FROM 'number'",
      "    OR (v_data ->> 'row_ver')::numeric < 1",
      "    OR (v_data ->> 'row_ver')::numeric % 1 <> 0 THEN",
      "    RETURN false;",
      "  END IF;",
      "  v_keys := v_data -> 'keys';",
      `  v_key := ${keyColumn};`,
      // Два окремі правила: рівно один ключ і саме колонка ключа об'єкта з UUID
      // — інакше сигнал ніс би значення інших полів рядка (реалтайм
      // «Формат сигналу»).
      "  IF jsonb_typeof(v_keys) IS DISTINCT FROM 'object'",
      "    OR (SELECT count(*) FROM jsonb_object_keys(v_keys)) <> 1 THEN",
      "    RETURN false;",
      "  END IF;",
      "  RETURN jsonb_typeof(v_keys -> v_key) IS NOT DISTINCT FROM 'string'",
      `    AND (v_keys ->> v_key) ~ ${sqlLiteral(`^${TOPIC_UUID_PATTERN}$`)};`,
      "END",
    ]
  )
}

/**
 * Канал змін `channelTopic` (T0) у SQL: `uuid::text` — нижній регістр, як
 * вимагає `parseTopic`.
 */
const CHANNEL =
  "'simetra:' || p_scope_kind::text || ':' || p_scope::text || ':' || p_object::text"

/** Вставка сигналу в outbox: `id` і ключ ідемпотентності ставить тригер штампа. */
function outboxInsert(data: string): string {
  return (
    `  INSERT INTO ${qualified(SIGNAL_OUTBOX)} (method, payload) VALUES ('publish', ` +
    `jsonb_build_object('channel', ${CHANNEL}, 'data', ${data}));`
  )
}

/**
 * `simetra.signal(…)` (реалтайм «Ядро команди»): рядок outbox зміни рядка в
 * транзакції команди. Режим злиття гасить сигнал лише точним значенням
 * (реалтайм «Злиття»: режим відкритий за замовчуванням): будь-яке інше
 * значення, як і відсутнє налаштування, лишає сигнал на фазу.
 * `SECURITY INVOKER`: вставку судить політика outbox ролі команд, а не права
 * власника.
 */
function signalFunction(): string {
  return plpgsqlFunction(
    `${qualified(SIGNAL_FUNCTIONS.signal)}(p_object uuid, p_scope_kind uuid, p_scope uuid, p_keys jsonb, p_version bigint, p_operation text)`,
    "SECURITY INVOKER",
    [
      "BEGIN",
      `  IF current_setting(${sqlLiteral(SIGNAL_MODE_SETTING)}, true) = ${sqlLiteral(SIGNAL_MERGE_MODE)} THEN`,
      "    RETURN;",
      "  END IF;",
      outboxInsert(
        "jsonb_build_object('object', p_object, 'op', p_operation, 'keys', p_keys, 'row_ver', p_version)"
      ),
      "END",
    ],
    { returns: "void", volatility: "VOLATILE" }
  )
}

/**
 * `simetra.signal_invalidate(…)` (реалтайм «Ядро команди»): `invalidate` пари
 * (скоуп, об'єкт). Його кличе T3 саме в режимі злиття, тож режиму не
 * перевіряє.
 */
function invalidateFunction(): string {
  return plpgsqlFunction(
    `${qualified(SIGNAL_FUNCTIONS.invalidate)}(p_object uuid, p_scope_kind uuid, p_scope uuid)`,
    "SECURITY INVOKER",
    [
      "BEGIN",
      outboxInsert(
        "jsonb_build_object('object', p_object, 'op', 'invalidate')"
      ),
      "END",
    ],
    { returns: "void", volatility: "VOLATILE" }
  )
}

/**
 * Відмова форми сигналу прав (реалтайм «Сигнали прав»): `22023` — недійсне
 * значення аргументу.
 */
function invalidArgument(message: string): string {
  return `    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = ${sqlLiteral(message)};`
}

/**
 * Рядок outbox сигналу прав: `data` рівно `{ op: "rights" }`, `id` ставить
 * тригер штампа (реалтайм «Формат сигналу»).
 */
function rightsOutboxInsert(channel: string): string {
  return (
    `  INSERT INTO ${qualified(SIGNAL_OUTBOX)} (method, payload) VALUES ('publish', ` +
    `jsonb_build_object('channel', ${channel}, 'data', jsonb_build_object('op', 'rights')));`
  )
}

/**
 * `simetra.signal_rights(p_scope_kind, p_scope)` (реалтайм «Сигнали прав»):
 * сигнал прав скоупу чи глобальний (обидва нулі). Кличе лише тригер від
 * власника, для якого outbox без `FORCE` політики не судить, тож форму
 * перевіряє сама функція — кожне правило окремо. Режим злиття сигналів прав не
 * гасить.
 */
function rightsFunction(): string {
  const zero = uuidLiteral(ZERO_UUID)
  return plpgsqlFunction(
    `${qualified(SIGNAL_FUNCTIONS.rights)}(p_scope_kind uuid, p_scope uuid)`,
    "SECURITY INVOKER",
    [
      "BEGIN",
      "  IF p_scope_kind IS NULL THEN",
      invalidArgument("signal_rights: the scope kind is null"),
      "  END IF;",
      "  IF p_scope IS NULL THEN",
      invalidArgument("signal_rights: the scope is null"),
      "  END IF;",
      `  IF (p_scope_kind = ${zero}) <> (p_scope = ${zero}) THEN`,
      invalidArgument(
        "signal_rights: the scope kind and the scope are zero only together"
      ),
      "  END IF;",
      rightsOutboxInsert(
        "'simetra-rights:' || p_scope_kind::text || ':' || p_scope::text"
      ),
      "END",
    ],
    { returns: "void", volatility: "VOLATILE" }
  )
}

/**
 * `simetra.signal_user_rights(p_user)` (реалтайм «Сигнали прав»): сигнал прав
 * одного користувача; форма — як у `signal_rights`, у самій функції.
 */
function userRightsFunction(): string {
  return plpgsqlFunction(
    `${qualified(SIGNAL_FUNCTIONS.userRights)}(p_user uuid)`,
    "SECURITY INVOKER",
    [
      "BEGIN",
      "  IF p_user IS NULL THEN",
      invalidArgument("signal_user_rights: the user is null"),
      "  END IF;",
      `  IF p_user = ${uuidLiteral(ZERO_UUID)} THEN`,
      invalidArgument("signal_user_rights: the user is the zero id"),
      "  END IF;",
      rightsOutboxInsert("'simetra-user:' || p_user::text"),
      "END",
    ],
    { returns: "void", volatility: "VOLATILE" }
  )
}

function plpgsqlFunction(
  signature: string,
  security: "SECURITY DEFINER" | "SECURITY INVOKER",
  body: readonly string[],
  head: { returns: "boolean" | "void"; volatility: "STABLE" | "VOLATILE" } = {
    returns: "boolean",
    volatility: "STABLE",
  }
): string {
  const text = body.join("\n")
  const tag = dollarTag(text)
  return (
    `CREATE OR REPLACE FUNCTION ${signature}\n` +
    `RETURNS ${head.returns}\n` +
    `LANGUAGE plpgsql ${head.volatility} ${security}\n` +
    `SET search_path = ''\n` +
    `AS ${tag}\n${text}\n${tag};`
  )
}
