import {
  KIND_REGISTRY,
  PLATFORM_SCHEMA,
  makeObjectName,
  PRINCIPAL_KEY_KINDS,
  type PhysicalColumn,
  type PhysicalIndexKey,
  type ObjectOrigin,
  type PhysicalTable,
} from "simetra/model"
import { compareStrings } from "../diagnostics"
import { sqlLiteral } from "../stages/model"
import type { QualifiedName } from "../contracts"
import type { ParsedObject } from "../stages/files"
import type { MineInputs } from "./functions"
import {
  PRINCIPAL_KEYS_TABLE,
  SERVICE_USERS_TABLE,
  serviceKindsSql,
} from "./service-users"

/**
 * Колонки входів `rights_mine` — виходи вхідних CTE `mineBody`: одне
 * місце для таблиць знімка, їхнього заповнення й читання гілкою знімка.
 */
export const INPUT_COLUMNS = {
  typed: [
    ["storage", "text"],
    ["storage_id", "uuid"],
    ["scope_kind_id", "uuid"],
    ["scope", "uuid"],
    ["container", "uuid"],
    ["custom_role", "uuid"],
    ["archetype", "uuid"],
    ["level", "text"],
    ["level_id", "uuid"],
  ],
  containers: [
    ["level_id", "uuid"],
    ["container", "uuid"],
    ["scope_kind_id", "uuid"],
    ["scope", "uuid"],
  ],
  deltas: [
    ["storage", "text"],
    ["storage_id", "uuid"],
    ["custom_role", "uuid"],
    ["scope_key", "uuid"],
    ["effect", "text"],
    ["object", "text"],
    ["action", "text"],
    ["extent", "text"],
    ["dimension_id", "uuid"],
  ],
} as const satisfies Record<keyof MineInputs, readonly [string, string][]>

/**
 * Таблиця маркера кореня (`docs/architecture/rights-administration.md` «Функція
 * гранту»).
 */
export const ROOT_MARKER_TABLE = {
  schema: PLATFORM_SCHEMA,
  name: "rights_tx_root_marker",
} as const satisfies QualifiedName

/** Записи запрошень (спека запрошень §2): учасник, що очікує, і хеш секрету. */
export const INVITATIONS_TABLE = {
  schema: PLATFORM_SCHEMA,
  name: "invitations",
} as const satisfies QualifiedName

/** Журнал запрошень (спека запрошень §2, §6): без секрету й хешу. */
export const INVITATION_JOURNAL_TABLE = {
  schema: PLATFORM_SCHEMA,
  name: "invitation_journal",
} as const satisfies QualifiedName

/**
 * Platform tables that hold hashes of secrets (`secret_hash`). Their rows
 * never leave the database they belong to: a copy of the target carries only
 * their form.
 */
// Ті самі таблиці називає рецепт власної копії (скіл `simetra-metadata`,
// `plan-and-apply.md`): нова тут потрібна й там, тест рецепта не бачить.
export const SECRET_HASH_TABLES: readonly QualifiedName[] = [
  INVITATIONS_TABLE,
  PRINCIPAL_KEYS_TABLE,
]

/** Походження рядка входу й причина журналу функції гранту. */
export const ROOT_CREATOR_REASON = "root-creator"

/**
 * Стан механізму прав належить платформі, а не довіднику застосунку:
 * без FK журнал переживає видалення скоупу, без грантів API його не читає.
 * Походження детерміноване за файлом, як у решти похідних таблиць.
 * Таблиці запрошень — лише коли є вид із запрошеннями (`invitations`): сам
 * ключ без такого виду знімка не змінює. Факт рівня службових користувачів —
 * для кожного проєкту з «Користувачами» (`users`), незалежно від
 * `principals`: службові користувачі й їхні призначення переживають зняття
 * налаштування, тож правила, що читають факт, діють далі (спека М9 §5.2).
 */
export function rightsAdminTables(
  objects: readonly ParsedObject[],
  invitations: boolean,
  users: boolean
): PhysicalTable[] {
  if (!objects.some((o) => KIND_REGISTRY[o.kind].rightsDeclaration === "role"))
    return []
  const owner = objects
    .filter(
      (o) => KIND_REGISTRY[o.kind].rightsSystem?.(o.data) === "roleAssignments"
    )
    .sort((a, b) => compareStrings(a.file, b.file))[0]
  if (owner === undefined) return []
  const column = (
    name: string,
    type: string,
    notNull = true,
    extra: Partial<PhysicalColumn> = {}
  ): PhysicalColumn => ({ name, type, notNull, origin: {}, ...extra })
  const table = (
    name: string,
    part: ObjectOrigin["part"],
    columns: PhysicalColumn[],
    key?: string[],
    indexes: (
      PhysicalIndexKey[] | { keys: PhysicalIndexKey[]; where: string }
    )[] = [],
    constraints: Pick<PhysicalTable, "uniques" | "checks"> = {
      uniques: [],
      checks: [],
    }
  ): PhysicalTable => ({
    schema: PLATFORM_SCHEMA,
    name,
    origin: { objectId: owner.id!, part },
    rowLevelSecurity: "off",
    columns,
    ...(key === undefined
      ? {}
      : {
          primaryKey: {
            name: makeObjectName(name, undefined, "pkey"),
            columns: key,
          },
        }),
    ...constraints,
    foreignKeys: [],
    indexes: indexes.map((index) => {
      const { keys, where } = Array.isArray(index)
        ? { keys: index, where: undefined }
        : index
      return {
        name: makeObjectName(
          name,
          keys.map((k) => ("column" in k ? k.column : "")).join("_"),
          "idx"
        ),
        unique: false,
        method: "btree",
        keys,
        include: [],
        ...(where === undefined ? {} : { where }),
        nullsNotDistinct: false,
      }
    }),
  })
  const inputColumns = (
    input: keyof typeof INPUT_COLUMNS
  ): PhysicalColumn[] => [
    column("xid", "bigint"),
    ...INPUT_COLUMNS[input].map(([name, type]) => column(name, type, false)),
  ]
  const asc = (...columns: string[]): PhysicalIndexKey[] =>
    columns.map((column) => ({ column }))
  const desc = (column: string): PhysicalIndexKey => ({
    column,
    order: "desc",
  })
  return [
    table(
      "rights_versions",
      "rightsVersions",
      [
        column("scope_kind_id", "uuid"),
        column("scope", "uuid"),
        column("version", "bigint", true, { default: "0" }),
      ],
      ["scope_kind_id", "scope"]
    ),
    table(
      "rights_journal",
      "rightsJournal",
      [
        column("id", "uuid", true, { default: "gen_random_uuid()" }),
        column("seq", "bigint", true, {
          identity: {
            generation: "always",
            sequence: "rights_journal_seq_seq",
          },
        }),
        column("xid", "bigint"),
        column("at", "timestamp with time zone", true, { default: "now()" }),
        column("scope_kind_id", "uuid"),
        column("scope", "uuid"),
        column("actor", "uuid", false),
        column("reason", "text"),
        column("action", "text", false),
        column("object", "text"),
        column("relation", "text"),
        column("operation", "text"),
        column("row_id", "uuid"),
        column("parent_id", "uuid", false),
        column("before", "jsonb", false),
        column("after", "jsonb", false),
      ],
      ["id"],
      [
        // Перший образ рядка в транзакції.
        asc("xid", "relation", "row_id", "seq"),
        // Журнал скоупу новіші першими (`rights_journal_of`) — без
        // повного перебору з сортуванням.
        [...asc("scope_kind_id", "scope"), desc("at"), desc("seq")],
      ]
    ),
    // Знімок фактів актора (`docs/architecture/rights-administration.md`
    // «Знімок прав актора»): заголовок факту окремо від рядків, бо серед рядків
    // прав його шукали б перебором.
    table(
      "rights_tx_header",
      "rightsTxHeader",
      [
        column("xid", "bigint"),
        column("fact", "text"),
        column("actor", "uuid", false),
      ],
      ["xid", "fact"]
    ),
    // Входи факту `rights` — рядки вхідних CTE `rights_mine`, а не її
    // вихід: вихід множить скоупи на проєкцію ролі, а входи ∝ призначенням і
    // дельтам актора. Індекси — ключі з'єднань `held` і гілки `allow`.
    // `provenance` і `assignment` — лише в DDL, не в `INPUT_COLUMNS`:
    // їх пишуть функція гранту творцю кореня й прийняття запрошення, а знімок
    // і читання входів їх не бачать. Частковий індекс — для `EXISTS` причини
    // журналу призначень: без нього кожен рядок журналу перебирав би всі
    // рядки `typed` актора.
    table(
      "rights_tx_typed",
      "rightsTxTyped",
      [
        ...inputColumns("typed"),
        column("provenance", "text", false),
        column("assignment", "uuid", false),
      ],
      undefined,
      [
        asc("xid"),
        { keys: asc("xid", "assignment"), where: "provenance IS NOT NULL" },
      ]
    ),
    table(
      "rights_tx_containers",
      "rightsTxContainers",
      inputColumns("containers"),
      undefined,
      [asc("xid", "level_id", "container")]
    ),
    table(
      "rights_tx_deltas",
      "rightsTxDeltas",
      inputColumns("deltas"),
      undefined,
      [asc("xid", "storage", "custom_role", "scope_key")]
    ),
    table(
      "rights_tx_holders",
      "rightsTxHolders",
      [
        column("xid", "bigint"),
        column("level", "text", false),
        column("level_id", "uuid", false),
        column("scope", "uuid", false),
      ],
      undefined,
      [asc("xid")]
    ),
    // Кеш прав початку на COMMIT: одна повна оцінка над входами на
    // транзакцію, а не на кожну перевірку черги. Рядок-маркер без рівня
    // відрізняє «закешовано порожні права» від «ще не рахували». Індекс —
    // ключі покриття ескалації за рівнем (`escalationSql`); окремий індекс
    // `(xid)` зайвий: читання лише за транзакцією бере префікс цього.
    table(
      "rights_tx_start",
      "rightsTxStart",
      [
        column("xid", "bigint"),
        column("level", "text", false),
        column("level_id", "uuid", false),
        column("scope", "uuid", false),
        column("container", "uuid", false),
        column("object", "text", false),
        column("action", "text", false),
        column("extent", "text", false),
        column("dimension_id", "uuid", false),
        column("full_access", "boolean"),
      ],
      undefined,
      [asc("xid", "level", "level_id", "scope")]
    ),
    // `catalog` — рядок довідника членства: функції членства виду читають
    // лише такі. Індекс зі `scope` — для точкового `_my_member(p_scope)`.
    table(
      "rights_tx_scopes",
      "rightsTxScopes",
      [
        column("xid", "bigint"),
        column("scope_kind_id", "uuid"),
        column("scope", "uuid"),
        column("member", "uuid"),
        column("catalog", "boolean"),
      ],
      undefined,
      [asc("xid", "scope_kind_id", "scope")]
    ),
    // `value` — `NULL`, коли його дала дослівна функція виміру: факт —
    // рівно вихід живого варіанта.
    table(
      "rights_tx_values",
      "rightsTxValues",
      [
        column("xid", "bigint"),
        column("dimension_id", "uuid"),
        column("value", "uuid", false),
      ],
      undefined,
      [asc("xid", "dimension_id")]
    ),
    table(
      "rights_tx_scope_sets",
      "rightsTxScopeSets",
      [
        column("xid", "bigint"),
        column("scope_kind_id", "uuid"),
        column("scope", "uuid", false),
      ],
      undefined,
      [asc("xid", "scope_kind_id")]
    ),
    table(
      "rights_tx_pending",
      "rightsTxPending",
      [
        column("xid", "bigint"),
        column("kind", "text"),
        column("key", "uuid"),
        column("scope_kind_id", "uuid"),
        column("scope", "uuid", false),
        column("maintenance", "boolean"),
      ],
      ["xid", "kind", "scope_kind_id", "key"]
    ),
    // Маркер кореня (`docs/architecture/rights-administration.md` «Функція
    // гранту»): вставку кореня виду з `rootCreator` мусить спожити функція
    // гранту в тій самій транзакції, інакше відкладена перевірка відмовляє —
    // корінь без творця не з'являється (fail-closed). Актор — той, чиє право
    // `create` судила вставка.
    table(
      ROOT_MARKER_TABLE.name,
      "rightsTxRootMarker",
      [
        column("xid", "bigint"),
        column("scope_kind_id", "uuid"),
        column("root", "uuid"),
        column("actor", "uuid"),
      ],
      ["xid", "scope_kind_id", "root"]
    ),
    ...(invitations ? invitationTables() : []),
    ...(users ? [serviceUsersTable(), principalKeysTable()] : []),
  ]

  // Ключі принципала (спека ключів §5.3) — з «Користувачами», незалежно від
  // `principals`, як факт рівня: службові користувачі переживають зняття
  // налаштування, а відкликані й спожиті рядки — журнал ключів. Без FK, як
  // решта стану механізму платформи. Унікальний хеш — і пошук ключа сесії, і
  // гарантія, що один ключ не належить двом принципалам; частковий індекс —
  // живі ключі принципала за видом (межі й відкликання «всіх»).
  function principalKeysTable(): PhysicalTable {
    const name = PRINCIPAL_KEYS_TABLE.name
    const timestamp = "timestamp with time zone"
    return table(
      name,
      "principalKeys",
      [
        column("id", "uuid"),
        column("user_id", "uuid"),
        column("kind", "text"),
        column("secret_hash", "bytea"),
        column("issued_by", "uuid"),
        column("entry_key_id", "uuid", false),
        column("issued_at", timestamp),
        column("expires_at", timestamp),
        column("revoked_by", "uuid", false),
        column("revoked_at", timestamp, false),
      ],
      ["id"],
      [{ keys: asc("user_id", "kind"), where: "revoked_at IS NULL" }],
      {
        uniques: [
          {
            name: makeObjectName(name, "secret_hash", "key"),
            columns: ["secret_hash"],
            nullsNotDistinct: false,
          },
        ],
        checks: [
          {
            name: makeObjectName(name, "kind", "check"),
            expression: `kind IN (${PRINCIPAL_KEY_KINDS.map(sqlLiteral).join(", ")})`,
          },
          // `sha256` — рівно 32 байти: інший рядок не міг прийти від видачі.
          {
            name: makeObjectName(name, "secret_hash", "check"),
            expression: "octet_length(secret_hash) = 32",
          },
        ],
      }
    )
  }

  // Рівень провізії службового користувача (спека М9 §5.2): незмінний рядок
  // без FK — на рядок «Користувачів» посилаються журнали, і він не
  // видаляється. Рівень скоупу — три колонки разом, глобальний — жодної.
  function serviceUsersTable(): PhysicalTable {
    const name = SERVICE_USERS_TABLE.name
    return table(
      name,
      "serviceUsers",
      [
        column("user_id", "uuid"),
        column("kind", "text"),
        column("scope_kind_id", "uuid", false),
        column("scope", "uuid", false),
        column("member", "uuid", false),
      ],
      ["user_id"],
      [],
      {
        uniques: [],
        checks: [
          {
            name: makeObjectName(name, "kind", "check"),
            expression: `kind IN (${serviceKindsSql()})`,
          },
          {
            name: makeObjectName(name, "level", "check"),
            expression:
              "(scope_kind_id IS NULL AND scope IS NULL AND member IS NULL) OR (scope_kind_id IS NOT NULL AND scope IS NOT NULL AND member IS NOT NULL)",
          },
        ],
      }
    )
  }

  // Стан запрошень (спека запрошень §2): без FK на дані застосунку — запис
  // прибирають тригери існування довідника членства, а журнал переживає і
  // учасника, і скоуп. Без грантів ролям застосунку: пишуть лише функції
  // платформи від власника, читає журнал лише функція з гейтом.
  function invitationTables(): PhysicalTable[] {
    const timestamp = "timestamp with time zone"
    return [
      table(
        INVITATIONS_TABLE.name,
        "invitations",
        [
          column("member", "uuid"),
          column("scope_kind_id", "uuid"),
          column("scope", "uuid"),
          column("secret_hash", "bytea"),
          column("assignments", "jsonb"),
          column("issued_by", "uuid"),
          column("issued_at", timestamp, true, { default: "now()" }),
          column("expires_at", timestamp),
        ],
        ["member"],
        [],
        {
          // Унікальний хеш — і пошук секрету при прийнятті, і гарантія, що
          // один секрет не відкриває двох учасників.
          uniques: [
            {
              name: makeObjectName(
                INVITATIONS_TABLE.name,
                "secret_hash",
                "key"
              ),
              columns: ["secret_hash"],
              nullsNotDistinct: false,
            },
          ],
          // `sha256` — рівно 32 байти: інший рядок не міг прийти від видачі.
          checks: [
            {
              name: makeObjectName(
                INVITATIONS_TABLE.name,
                "secret_hash",
                "check"
              ),
              expression: "octet_length(secret_hash) = 32",
            },
          ],
        }
      ),
      table(
        INVITATION_JOURNAL_TABLE.name,
        "invitationJournal",
        [
          column("id", "uuid", true, { default: "gen_random_uuid()" }),
          column("seq", "bigint", true, {
            identity: {
              generation: "always",
              sequence: "invitation_journal_seq_seq",
            },
          }),
          column("at", timestamp, true, { default: "now()" }),
          column("event", "text"),
          // Невдала спроба з невідомим секретом не має ні скоупу, ні
          // учасника, а режим обслуговування — актора.
          column("reason", "text", false),
          column("scope_kind_id", "uuid", false),
          column("scope", "uuid", false),
          column("member", "uuid", false),
          column("actor", "uuid", false),
        ],
        ["id"],
        [
          // Ліміт спроб (спека запрошень §6): невдалі спроби користувача за
          // ковзну годину без перебору журналу.
          { keys: asc("actor", "at"), where: "event = 'failed'" },
          // Журнал скоупу новіші першими (`invitation_journal_of`), як у
          // журналу прав.
          [...asc("scope_kind_id", "scope"), desc("at"), desc("seq")],
        ]
      ),
    ]
  }
}
