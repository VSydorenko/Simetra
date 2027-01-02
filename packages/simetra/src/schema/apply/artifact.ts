import { z } from "zod"
import {
  canonicalize,
  conversionClass,
  DATA_STEP_KINDS,
  promotionRecordSchema,
  serializeCanonical,
  sha256Hex,
  type ConversionClass,
  type PromotionRecord,
} from "simetra/compiler"
import {
  runtimeCatalogSchema,
  type CatalogCompatibility,
  type CatalogModel,
} from "simetra/model"
import {
  ENGINE_ACTION_VERBS,
  ENGINE_PREAMBLE_ALLOWED,
  ENGINE_TRANSACTIONALITIES,
  type EngineDiagnostic,
  type EngineIdentity,
  type EngineScope,
  type EngineSetting,
} from "../engine"
import { applyDiagnostic } from "./diagnostic"
import { DRIFT_REASONS, type DriftReport } from "./drift"
import { FINGERPRINT_SECTIONS, type CatalogFingerprint } from "./fingerprint"
import { PLPGSQL_CHECK_MODES, type PlpgsqlCheckMode } from "./function-checks"
import { OWN_COMPARES, type GroupMove } from "./group-move"
import { INFO_KINDS, ROW_CHECK_KINDS, type GroupRows } from "./group-rows"
import { RULE_KINDS, type LostRule } from "./group-rules"
import { WRITE_ACTIONS, type GroupRules } from "./group-summary"
import {
  TABLE_LOCK_MODES,
  type ImplicitLock,
  type LiveForeignKey,
  type TableLock,
} from "./locks"
import { DATA_TRIGGER_MODES, type DataTable } from "./promotion/data"
import type { ServerFacts } from "./server"
import {
  PERMISSION_KINDS,
  STEP_CLASSES,
  type PermissionItem,
  type PlanStep,
} from "./steps"

/**
 * Форма файлу плану; читач порівнює її з поточною, а не вгадує. Файл
 * старішого формату отримує чесну відмову «формат застарів», а не «це не
 * план»: сплануй знову. Формат несе кроки з походженням і
 * сторожами, блокувань із режимами й преамбули двигуна, шлях ревалідації,
 * факти сервера й голову ledger цілі (спека промоції §8), сигнатури функцій
 * платформи (`platformFunctions`) — раннер виключає їх з `plpgsql_check` і
 * переліку сліпих — кроки копій носіїв (`origin: "carriers"`) та блок `versions`
 * (засів послідовності версій і епоха), кроки засіву передвизначених рядків
 * (`origin: "seeds"`), кроки нумерації (`origin: "numbering"`: реєстр номерів і
 * лічильник), кроки заповнення перед `NOT NULL`
 * (`origin: "backfill"`) з кількістю `NULL` на плані й показаними тригерами
 * та колонки `notNull` кроків, що роблять колонку `NOT NULL` без заповнення,
 * з тим, що рахує сторож (`count`), кроки переходу групи (`origin: "group"`,
 * ознака `data`) і секцію `group` зі звіркою її рядків `groupRows` (вади й `info` — до відома) та переліком її старих правил `groupRules`, хеш змісту `contentHash`, перевірки правила групи `folders` і ключа запису регістра `registers`:
 * раннер старішого формату не знав би
 * їхніх блоків. Межа — лише схеми, переліку замків провайдера немає: файл
 * із ними — старіший формат, а не зіпсований.
 */
export const PLAN_FORMAT = 19

/**
 * Таблиця одиниці, чиї дані план зберігає (спека промоції §7.2): імена до й
 * після, ключ рядка й пари колонок як SQL-вирази, якими заміри порівнюють
 * дані до кроків і після.
 */
export interface PreservedTable {
  /** Старі імена: заміри «до» йдуть до кроків наміру. */
  before: { schema: string; table: string }
  after: { schema: string; table: string }
  /** SQL-вираз ключа рядка до й після. */
  key: { before: string; after: string }
  /**
   * SQL-вирази колонки до й після; `typeChangeStep` — id кроку зміни типу,
   * що його розбіжність називає `apply.type-narrowing`; `dataStep` — крок
   * даних, чий вираз міряє «до» (спека промоції §7.2).
   */
  columns: {
    before: string
    after: string
    typeChangeStep?: string
    dataStep?: string
  }[]
}

/** Вид канонічного імені, яке намір повертає підоб'єкту таблиці. */
export const CANONICAL_NAME_KINDS = ["constraint", "index", "sequence"] as const

/** Таблиця секції промоції в новому імені. */
export interface SectionTable {
  schema: string
  name: string
}

/**
 * Секція промоції артефакту (спека промоції §8). Під `planHash`:
 * дозвіл прийняв саме цей запис і ці перейменування.
 */
export interface PromotionSection {
  /** `promotionRecordHash(record)`: те, що ledger запам'ятає як застосоване. */
  recordHash: string
  record: PromotionRecord
  preservation: PreservedTable[]
  /**
   * Перейменування колонок наміру в порядку його кроків. Таблиця — у новому
   * імені структурним ключем: одиниця може мати
   * таблиці в різних схемах межі.
   */
  columns: { table: SectionTable; from: string; to: string }[]
  /** Канонічні імена підоб'єктів у порядку кроків наміру. */
  canonicalNames: {
    kind: (typeof CANONICAL_NAME_KINDS)[number]
    table: SectionTable
    from: string
    to: string
  }[]
  /** Id кроку → клас конверсії: лише для показу біля кроку. */
  conversions: { step: string; class: ConversionClass }[]
  /**
   * Кроки даних за таблицями: раннер рендерить
   * їхній SQL з цих полів. Порожньо — у записі кроків даних немає.
   */
  data: DataTable[]
}

/** Чому план не судить хости: каталогу «до» немає. */
export const HOST_NOT_JUDGED_REASONS = [
  "fresh",
  "catalog-not-recorded",
] as const

/**
 * Звіт сумісності хостів (ADR-0159): чи стартують після застосування хости з
 * каталогом рантайму попереднього застосування. Суддя бере каталог marker «до»
 * як хост і каталог моделі «після» як застосований. Без каталогу «до» план не
 * судить: `compatible` без доказу ввело б оператора в оману.
 */
export type HostCompatibility =
  | CatalogCompatibility
  | {
      status: "not-judged"
      reason: (typeof HOST_NOT_JUDGED_REASONS)[number]
    }

/**
 * Незмінний артефакт плану (платформна спека §6.10):
 * детермінований, без часу й інших мінливих даних. `planHash` покриває все
 * інше, зокрема кроки разом із `lockedTables`, дрейф і `resultCatalog`.
 */
export interface PlanArtifact {
  format: typeof PLAN_FORMAT
  platformVersion: string
  engine: EngineIdentity
  fingerprintVersion: number
  /** Хеш знімка, від якого план починається; `null` — перше застосування. */
  fromHash: string | null
  toHash: string
  scope: EngineScope
  targetFingerprint: CatalogFingerprint
  desiredFingerprint: CatalogFingerprint
  steps: PlanStep[]
  /**
   * Токени дозволу: `drift`, коли дрейф є, далі `permissionItems` і id кроків.
   * Лише показ: раннер рахує їх сам.
   */
  requiredPermissions: string[]
  /**
   * Пункти дозволу з тим, що людина переглядає: розширення прав (`access:`,
   * платформна спека §6.6) у кожному плані, а в промоції ще й зміна доступу,
   * `delete:`, `update:`, `remove:`, `repair:` (спека промоції §8). Під
   * `planHash`: раннер рахує дозволи звідси, а не з `requiredPermissions`.
   */
  permissionItems: PermissionItem[]
  /**
   * Дрейф цілі від marker (платформна спека §6.2); `null` — дрейфу немає.
   * Під хешем: дозвіл `drift` прийняв саме цей дрейф, а не будь-який.
   */
  drift: DriftReport | null
  /**
   * Роль сесії (`current_user`), для якої план побудовано: від неї залежать
   * замки, власники й шлях запису, тож застосування іншою роллю — відмова.
   */
  role: string
  /**
   * Факти сервера цілі (`readServerFacts`), прочитані планом тією самою
   * транзакцією READ ONLY, що й стан застосування (спека
   * промоції §8). Під хешем: репетиція й застосування звіряють з ними живу базу
   * (фаза 4e), тож копія на іншому сервері — не копія цієї цілі.
   */
  server: ServerFacts
  /**
   * Голова ledger цілі (`readLedgerHead`) на момент плану; `null` — ledger
   * немає чи він порожній. Фаза 4e звіряє її: копія з тим самим ланцюжком,
   * але окремими застосуваннями, має іншу голову. Для першого застосування
   * пункт нічого не відрізняє — відоме обмеження.
   */
  ledgerHead: string | null
  /**
   * Що раннер блокує до кроків: вихідні імена з режимом, у детермінованому
   * порядку, за слідом кроків (спека промоції §7.2). Рахує `planLocks`.
   */
  locks: TableLock[]
  /**
   * Таблиці сліду, які роль не може заблокувати явно (немає права на
   * `LOCK`): замок бере сам крок `step`. У `locks` їх немає, але вивід плану
   * їх показує — не мовчки. Порядок — схема, потім ім'я.
   */
  implicitLocks: ImplicitLock[]
  /**
   * FK живої цілі, з яких слід кроків узяв замки таблиць поза моделями
   * каталогу (спека промоції §7.2): `subjects` — таблиці сліду у вихідних
   * іменах (`footprintSubjects`), `live` — FK, що торкаються їх в обидва боки
   * (`readLiveForeignKeys`). Під хешем; раннер перед блокуваннями читає FK
   * тих самих таблиць знову, і інший набір — `apply.target-changed`: FK поза
   * межею, доданий після плану, займався б посеред кроків. Поле є завжди;
   * порожні переліки — плану FK цілі не потрібні.
   */
  foreignKeys: {
    subjects: { schema: string; name: string }[]
    live: LiveForeignKey[]
  }
  /**
   * Преамбула двигуна, лише пари з `ENGINE_PREAMBLE_ALLOWED`. Раннер виконує
   * її навколо кроків двигуна разом із їхніми сторожами, такою, як її записав
   * план, а тіла функцій після кроків перевіряє ревалідація
   * (спека промоції §7.2).
   */
  preamble: EngineSetting[]
  /**
   * `search_path` сесії цілі, прочитаний планом (спека промоції §7.2):
   * під ним раннер перевіряє тіла функцій до кроків і після. Під хешем, тож
   * репетиція й застосування перевіряють однаково.
   */
  revalidationSearchPath: string
  /**
   * Як раннер бере `plpgsql_check` у кожній базі (спека промоції §7.2):
   * режим цілі, прочитаний планом. Під хешем: раннер звіряє його з ціллю, а
   * `unavailable` означає, що план уже попередив чи відмовив і перевірки
   * розширенням немає.
   */
  plpgsqlCheck: PlpgsqlCheckMode
  /**
   * Сигнатури функцій платформи бажаного стану
   * (`platformFunctionSignatures`): їх раннер виключає з `plpgsql_check` і
   * переліку сліпих. Під хешем: ознаку дає модель, а раннер моделі не має.
   */
  platformFunctions: string[]
  /**
   * Недійсні обмеження й індекси бажаної тіні (`readInvalidObjects`): раннер
   * після кроків відмовляє лише на недійсному, чого в бажаному стані немає
   * (спека промоції §7.2, фаза 16).
   */
  desiredInvalid: string[]
  /** Секція промоції; `null` — план без промоції. Поле є завжди, як `drift`. */
  promotion: PromotionSection | null
  /**
   * Перехід групи таблиць (спека промоції §5): «стара → нова» назва, доля
   * колонок і відкладене; `null` — план групи не переносить. Репетиція бере
   * відкладені колонки звідси, бо marker ще описує старі таблиці.
   */
  group: GroupMove | null
  /**
   * Звірка рядків групи (спека промоції §8.2); `null` — групи немає. Виведена
   * з `group` і бажаного каталогу, кількостей не несе, тож поза `contentHash`.
   */
  groupRows: GroupRows | null
  /**
   * Старі правила групи (спека промоції §8.1): перелік, що просить
   * `remove:<таблиця>`, і підсумок; `null` — групи немає. Перелік входить до
   * `contentHash`, підсумок — ні: його кількості — факти середовища.
   */
  groupRules: GroupRules | null
  /**
   * Сумісність хостів попереднього застосування з цим планом. Під хешем:
   * оператор погоджує план, бачачи саме цей звіт. Лише показ — план за ним
   * нічого не відмовляє.
   */
  hostCompatibility: HostCompatibility
  resultCatalog: CatalogModel
  /**
   * Хеш змісту плану (`planContentHash`): до нього прив'язана згода, дана на
   * копії бази (спека промоції §8.3). Під `planHash`, що далі охороняє
   * застосування саме до цієї цілі.
   */
  contentHash: string
  planHash: string
}

export const hashSchema = z.string().regex(/^[0-9a-f]{64}$/)

/** `ServerFacts` строго: та сама форма в плані й у звіті репетиції. */
export const serverFactsSchema = z.strictObject({
  major: z.number().int(),
  encoding: z.string(),
  collate: z.string(),
  ctype: z.string(),
  localeProvider: z.string(),
  locale: z.string().nullable(),
  collationVersion: z.string().nullable(),
})

const sectionTableSchema = z.strictObject({
  schema: z.string(),
  name: z.string(),
})

/** Тригери таблиці, що їх вимикає запис: секція промоції й крок `versions`. */
const dataTriggers = z.array(
  z.strictObject({
    name: z.string(),
    enabled: z.enum(DATA_TRIGGER_MODES),
  })
)

const promotionSectionSchema = z.strictObject({
  recordHash: hashSchema,
  record: promotionRecordSchema,
  preservation: z.array(
    z.strictObject({
      before: z.strictObject({ schema: z.string(), table: z.string() }),
      after: z.strictObject({ schema: z.string(), table: z.string() }),
      key: z.strictObject({ before: z.string(), after: z.string() }),
      columns: z.array(
        z.strictObject({
          before: z.string(),
          after: z.string(),
          typeChangeStep: z.string().optional(),
          dataStep: z.string().optional(),
        })
      ),
    })
  ),
  columns: z.array(
    z.strictObject({
      table: sectionTableSchema,
      from: z.string(),
      to: z.string(),
    })
  ),
  canonicalNames: z.array(
    z.strictObject({
      kind: z.enum(CANONICAL_NAME_KINDS),
      table: sectionTableSchema,
      from: z.string(),
      to: z.string(),
    })
  ),
  conversions: z.array(
    z.strictObject({ step: z.string(), class: conversionClass })
  ),
  data: z.array(
    z.strictObject({
      temp: z.string(),
      before: z.strictObject({
        schema: z.string(),
        table: z.string(),
        key: z.string(),
      }),
      after: z.strictObject({
        schema: z.string(),
        table: z.string(),
        key: z.string(),
      }),
      columns: z.array(
        z.strictObject({
          step: z.string(),
          column: z.string(),
          type: z.string(),
          expression: z.string(),
          kind: z.enum(DATA_STEP_KINDS),
          guard: z.string(),
        })
      ),
      triggers: dataTriggers,
    })
  ),
})

const renameSchema = z.strictObject({ from: z.string(), to: z.string() })

const groupMoveSchema: z.ZodType<GroupMove> = z.strictObject({
  tables: z.array(
    z.strictObject({
      id: z.string(),
      schema: z.string(),
      from: z.string(),
      to: z.string(),
      primaryKey: z.strictObject({
        from: z.string(),
        to: z.string().nullable(),
      }),
      key: z.array(z.string()),
      kept: z.array(renameSchema),
      deferred: z.array(
        renameSchema.extend({
          type: z.string(),
          collation: z
            .strictObject({ schema: z.string().optional(), name: z.string() })
            .optional(),
          use: z.enum(["taken", "read", "unused"]),
          releases: z.strictObject({
            expression: z.string().optional(),
            identity: z
              .strictObject({
                generation: z.enum(["always", "byDefault"]),
                sequence: z.string(),
                start: z.string(),
                increment: z.string(),
                min: z.string(),
                max: z.string(),
                cache: z.string(),
                cycle: z.boolean(),
              })
              .optional(),
            default: z.string().optional(),
            domain: z.string().optional(),
            notNull: z.literal(true).optional(),
          }),
        })
      ),
      computed: z.array(
        z.strictObject({
          column: z.string(),
          type: z.string(),
          expression: z.string(),
          overRows: z.literal(true).optional(),
          own: z
            .strictObject({
              type: z.string(),
              compare: z.enum(OWN_COMPARES),
            })
            .optional(),
        })
      ),
      joins: z.array(
        z.strictObject({
          alias: z.string(),
          schema: z.string(),
          table: z.string(),
          on: z.array(
            z.strictObject({ column: z.string(), expression: z.string() })
          ),
          readers: z.array(z.string()),
        })
      ),
      ownerScope: z
        .strictObject({
          column: z.string(),
          type: z.string(),
          parent: z.string(),
          owner: z.strictObject({
            schema: z.string(),
            table: z.string(),
            key: z.string(),
            column: z.string(),
          }),
        })
        .optional(),
    })
  ),
})

const groupRowsSchema: z.ZodType<GroupRows> = z.strictObject({
  checks: z.array(
    z.strictObject({
      kind: z.enum(ROW_CHECK_KINDS),
      table: z.strictObject({ schema: z.string(), name: z.string() }),
      columns: z.array(z.string()),
      rule: z.string().optional(),
      period: z
        .strictObject({ periodicity: z.string(), timezone: z.string() })
        .optional(),
      length: z.number().int().optional(),
      data: z.enum(["compute", "write"]),
      sql: z.string(),
      rest: z.string().nullable(),
    })
  ),
  info: z.array(
    z.strictObject({
      kind: z.enum(INFO_KINDS),
      table: z.strictObject({ schema: z.string(), name: z.string() }),
      columns: z.array(z.string()),
      owner: z.string().optional(),
      sql: z.string(),
      rest: z.string(),
    })
  ),
  byRow: z.array(z.string()),
})

const ruleRefShape = {
  kind: z.enum(RULE_KINDS),
  schema: z.string(),
  table: z.string(),
  name: z.string(),
  column: z.string().optional(),
  domain: z.string().optional(),
}
const ruleRefSchema = z.strictObject(ruleRefShape)
const keyAction = z.enum(["a", "r", "c", "n", "d"])
const count = z.number().int().nonnegative()
const overColumns = z.array(z.string()).optional()

const keyLinkSchema = z.strictObject({
  columns: z.array(z.string()),
  to: z.strictObject({ schema: z.string(), table: z.string() }),
})

const lostRuleSchema: z.ZodType<LostRule> = z.discriminatedUnion(
  "consequence",
  [
    z.strictObject({
      ...ruleRefShape,
      definition: z.string(),
      consequence: z.enum([
        "ruleGone",
        "mayBeEmpty",
        "notComputed",
        "anyValue",
        "elementsNotProven",
      ]),
    }),
    z.strictObject({
      ...ruleRefShape,
      definition: z.string(),
      consequence: z.enum(["rowsMayRepeat", "valuesMayRepeat"]),
      exit: z.union([
        z.strictObject({
          over: overColumns,
          form: z.enum(["unique", "withinOwner"]),
          column: z.string(),
          ignoreCase: z.literal(true).optional(),
          stricter: z.literal(true).optional(),
        }),
        z.strictObject({
          over: overColumns,
          form: z.enum(["scope", "withinParent"]),
          column: z.string(),
          ignoreCase: z.literal(true).optional(),
        }),
        z.strictObject({
          over: overColumns,
          form: z.literal("none"),
          cause: z
            .union([
              z.strictObject({
                reason: z.enum(["computed", "otherType"]),
                column: z.string(),
              }),
              z.strictObject({
                reason: z.enum(["function", "columns", "nullsNotDistinct"]),
              }),
            ])
            .optional(),
        }),
      ]),
    }),
    z.strictObject({
      ...ruleRefShape,
      definition: z.string(),
      consequence: z.literal("linkLost"),
      link: keyLinkSchema,
    }),
    z.strictObject({
      ...ruleRefShape,
      definition: z.string(),
      consequence: z.literal("actionChanged"),
      link: keyLinkSchema,
      changes: z.array(
        z.strictObject({
          on: z.enum(["delete", "update"]),
          was: keyAction,
          now: keyAction,
        })
      ),
    }),
    z.strictObject({
      ...ruleRefShape,
      definition: z.string(),
      consequence: z.literal("reactionLost"),
      reaction: z.string(),
    }),
  ]
)

const groupRulesSchema: z.ZodType<GroupRules> = z.strictObject({
  lost: z.array(lostRuleSchema),
  summary: z.strictObject({
    replaced: z.array(
      z.strictObject({
        ...ruleRefShape,
        narrowed: z.array(z.string()).optional(),
        by: z.literal("lineNumber").optional(),
      })
    ),
    unclaimed: z.array(ruleRefSchema),
    inactive: z.array(ruleRefSchema),
    outsideKeys: z.array(
      z.strictObject({
        ...ruleRefShape,
        toSchema: z.string(),
        toTable: z.string(),
        onDelete: keyAction,
        onUpdate: keyAction,
      })
    ),
    widened: z.array(
      z.strictObject({
        schema: z.string(),
        table: z.string(),
        column: z.string(),
        was: z.string(),
        now: z.string(),
      })
    ),
    removed: z.strictObject({
      indexes: count,
      defaults: count,
      comments: count,
      publications: count,
      replicaIdentities: count,
      sequences: count,
    }),
    deferred: z.array(
      z.strictObject({
        schema: z.string(),
        table: z.string(),
        column: z.string(),
        to: z.string(),
        use: z.enum(["taken", "read", "unused"]),
      })
    ),
    filled: z.array(
      z.strictObject({
        schema: z.string(),
        table: z.string(),
        column: z.string(),
        default: z.string(),
      })
    ),
    rights: z.array(
      z.strictObject({
        schema: z.string(),
        table: z.string(),
        policies: count,
        grants: count,
        access: z.array(
          z.strictObject({
            role: z.string(),
            read: z.boolean(),
            write: z.array(z.enum(WRITE_ACTIONS)),
          })
        ),
      })
    ),
    unforced: z.array(
      z.strictObject({ schema: z.string(), table: z.string(), to: z.string() })
    ),
  }),
})

const fingerprintSchema = z.strictObject({
  version: z.number().int(),
  sections: z.record(z.enum(FINGERPRINT_SECTIONS), z.string()),
})

const objectRefSchema = z.strictObject({
  kind: z.string(),
  schema: z.string(),
  table: z.string().optional(),
  name: z.string(),
})

const tableNameSchema = z.strictObject({
  schema: z.string(),
  name: z.string(),
})

const registerTargetSchema = z.strictObject({
  table: z.string(),
  show: z.string().optional(),
})

const stepSchema = z.strictObject({
  id: z.string(),
  origin: z.enum([
    "intent",
    "group",
    "engine",
    "backfill",
    "numbering",
    "carriers",
    "versions",
    "seeds",
  ]),
  sql: z.string(),
  verb: z.enum(ENGINE_ACTION_VERBS),
  class: z.enum(STEP_CLASSES),
  lockClass: z.string(),
  transactionality: z.enum(ENGINE_TRANSACTIONALITIES),
  newSegmentBefore: z.boolean(),
  lockedTables: z.array(
    z.strictObject({ schema: z.string(), name: z.string() })
  ),
  produces: z.array(z.string()),
  consumes: z.array(z.string()),
  destroys: z.array(z.string()),
  produced: z.array(objectRefSchema),
  destroyed: z.array(objectRefSchema),
  consumed: z.array(objectRefSchema),
  dataLoss: z.boolean(),
  rewriteRisk: z.boolean(),
  guards: z.array(z.string()),
  data: z.enum(["compute", "write"]).optional(),
  triggers: dataTriggers.optional(),
  backfill: z
    .strictObject({
      table: z.strictObject({ schema: z.string(), name: z.string() }),
      column: z.string(),
      rowsAtPlan: z.number().int().nonnegative(),
      permission: z.boolean(),
      default: z.string(),
      triggers: dataTriggers,
      folder: z
        .strictObject({
          column: z.string(),
          rows: z.enum(["items", "folders"]),
          uncounted: z.literal(true).optional(),
        })
        .optional(),
    })
    .optional(),
  folders: z
    .array(
      z.strictObject({
        when: z.enum(["before", "after"]),
        check: z.discriminatedUnion("count", [
          z.strictObject({
            table: tableNameSchema,
            column: z.string(),
            key: z.string(),
            count: z.enum(["folderValues", "itemEmpty"]),
            columns: z.array(
              z.strictObject({
                name: z.string(),
                from: z.string().optional(),
                value: z.string().optional(),
              })
            ),
            where: z.string(),
          }),
          z.strictObject({
            table: tableNameSchema,
            column: z.string(),
            key: z.string(),
            count: z.enum(["itemParent", "folderLines"]),
            owner: z.strictObject({
              table: tableNameSchema,
              key: z.string(),
              folder: z.string().optional(),
            }),
          }),
        ]),
      })
    )
    .optional(),
  registers: z
    .array(
      z.discriminatedUnion("count", [
        z.strictObject({
          table: tableNameSchema,
          subordinate: z.boolean(),
          target: registerTargetSchema,
          count: z.literal("untruncated"),
          column: z.string(),
          expression: z.string(),
          periodicity: z.string(),
          timezone: z.string(),
        }),
        z.strictObject({
          table: tableNameSchema,
          subordinate: z.boolean(),
          target: registerTargetSchema,
          count: z.literal("duplicates"),
          columns: z.array(z.string()),
        }),
      ])
    )
    .optional(),
  notNull: z
    .array(
      z.discriminatedUnion("count", [
        z.strictObject({
          table: z.strictObject({ schema: z.string(), name: z.string() }),
          column: z.string(),
          count: z.enum(["nulls", "rows"]),
        }),
        z.strictObject({
          table: z.strictObject({ schema: z.string(), name: z.string() }),
          column: z.string(),
          count: z.literal("expression"),
          expression: z.string(),
        }),
      ])
    )
    .optional(),
})

/**
 * Строгий верхній рівень, кроки, відбитки, межа й ідентичність двигуна.
 * `resultCatalog` — непрозорий JSON-об'єкт (`z.record(z.string(), z.unknown())`
 * з приведенням до `CatalogModel`): Zod-схеми моделі каталогу в T0 немає, а
 * дзеркальна схема в T2 продублювала б T0. Цілість тримає `planHash`.
 * Так само `readApplyState` читає `marker.catalog`.
 */
export const planArtifactSchema: z.ZodType<PlanArtifact> = z.strictObject({
  // Ранній вихід `parsePlan` дає іншому формату власну відмову; літерал
  // тримає ту саму гарантію і в схемі, і в типі для будь-якого читача
  format: z.literal(PLAN_FORMAT),
  platformVersion: z.string(),
  engine: z.strictObject({ name: z.string(), version: z.string() }),
  fingerprintVersion: z.number().int(),
  fromHash: z.string().nullable(),
  toHash: z.string(),
  scope: z.strictObject({ schemas: z.array(z.string()) }),
  targetFingerprint: fingerprintSchema,
  desiredFingerprint: fingerprintSchema,
  steps: z.array(stepSchema),
  requiredPermissions: z.array(z.string()),
  permissionItems: z.array(
    z.strictObject({
      token: z.templateLiteral([z.enum(PERMISSION_KINDS), z.string()]),
      summary: z.array(z.string()),
    })
  ),
  drift: z
    .strictObject({
      reason: z.enum(DRIFT_REASONS),
      sections: z.array(z.enum(FINGERPRINT_SECTIONS)),
      paths: z.array(z.string()),
    })
    .nullable(),
  role: z.string(),
  server: serverFactsSchema,
  ledgerHead: z.string().nullable(),
  locks: z.array(
    z.strictObject({
      schema: z.string(),
      name: z.string(),
      mode: z.enum(TABLE_LOCK_MODES),
    })
  ),
  implicitLocks: z.array(
    z.strictObject({
      schema: z.string(),
      name: z.string(),
      mode: z.enum(TABLE_LOCK_MODES),
      step: z.string(),
    })
  ),
  foreignKeys: z.strictObject({
    subjects: z.array(z.strictObject({ schema: z.string(), name: z.string() })),
    live: z.array(
      z.strictObject({
        schema: z.string(),
        table: z.string(),
        columns: z.array(z.string()),
        references: z.strictObject({
          schema: z.string(),
          table: z.string(),
          columns: z.array(z.string()),
        }),
      })
    ),
  }),
  // Пара поза переліком — не план цієї платформи: раннер її не виконав би
  preamble: z.array(
    z
      .strictObject({ name: z.string(), value: z.string() })
      .refine(isAllowedSetting, {
        message: "preamble setting is not on the allowed list",
      })
  ),
  revalidationSearchPath: z.string(),
  plpgsqlCheck: z.enum(PLPGSQL_CHECK_MODES),
  platformFunctions: z.array(z.string()),
  desiredInvalid: z.array(z.string()),
  promotion: promotionSectionSchema.nullable(),
  group: groupMoveSchema.nullable(),
  groupRows: groupRowsSchema.nullable(),
  groupRules: groupRulesSchema.nullable(),
  hostCompatibility: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("compatible") }),
    z.strictObject({
      status: z.literal("incompatible"),
      section: runtimeCatalogSchema.keyof(),
      id: z.string().optional(),
    }),
    z.strictObject({
      status: z.literal("not-judged"),
      reason: z.enum(HOST_NOT_JUDGED_REASONS),
    }),
  ]),
  resultCatalog: z
    .record(z.string(), z.unknown())
    .transform((catalog) => catalog as unknown as CatalogModel),
  contentHash: hashSchema,
  planHash: hashSchema,
})

/** Чи дозволена пара преамбули; власні ключі, не ланцюжок прототипів. */
export function isAllowedSetting(s: EngineSetting): boolean {
  return (
    Object.hasOwn(ENGINE_PREAMBLE_ALLOWED, s.name) &&
    ENGINE_PREAMBLE_ALLOWED[s.name] === s.value
  )
}

/** Артефакт без хешів: обидва рахує `stampPlan`. */
export type PlanDraft = Omit<PlanArtifact, "contentHash" | "planHash">

/**
 * Хеш змісту (спека промоції §8.3) — hex SHA-256 канонічної форми складників,
 * які людина погоджує: перехід групи, перелік її старих правил, що зникають, і
 * кроки. З кроку — лише походження й SQL: решта полів несе факти бази
 * (кількість `NULL`, живі тригери), а вони на копії й на цілі різні.
 */
function planContentHash({
  group,
  groupRules,
  steps,
}: {
  group: GroupMove | null
  groupRules: GroupRules | null
  steps: readonly Pick<PlanStep, "origin" | "sql">[]
}): Promise<string> {
  return sha256Hex(
    canonicalize({
      group,
      lostRules: groupRules?.lost ?? null,
      steps: steps.map(({ origin, sql }) => ({ origin, sql })),
    })
  )
}

/** `planHash` — hex SHA-256 канонічної форми артефакту без самого хешу. */
export async function stampPlan(draft: PlanDraft): Promise<PlanArtifact> {
  const content = { ...draft, contentHash: await planContentHash(draft) }
  return { ...content, planHash: await sha256Hex(canonicalize(content)) }
}

export async function verifyPlanHash(artifact: PlanArtifact): Promise<boolean> {
  const { planHash, ...draft } = artifact
  return (await sha256Hex(canonicalize(draft))) === planHash
}

/** Файл плану — канонічна форма з відступом 2 і `\n` наприкінці. */
export function serializePlan(artifact: PlanArtifact): string {
  return serializeCanonical(artifact)
}

export type ParsedPlan =
  | { ok: true; artifact: PlanArtifact }
  /** План іншого формату: його будують наново, а не лагодять. */
  | {
      ok: false
      reason: "format"
      message: string
      diagnostic: EngineDiagnostic
    }
  | { ok: false; reason: "invalid"; message: string }

/**
 * Строгий розбір файлу плану. `format` читається до строгої схеми: план
 * іншого формату має інші поля, і строга схема назвала б його зіпсованим
 * файлом, хоча правда — «побудуй наново». Шиму для старих форматів немає.
 */
export function parsePlan(text: string): ParsedPlan {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (error) {
    return {
      ok: false,
      reason: "invalid",
      message: error instanceof Error ? error.message : String(error),
    }
  }
  const format =
    typeof json === "object" && json !== null && !Array.isArray(json)
      ? (json as Record<string, unknown>).format
      : undefined
  if (typeof format === "number" && format !== PLAN_FORMAT) {
    const diagnostic = applyDiagnostic("apply.plan-format", "error", {
      found: format,
      supported: PLAN_FORMAT,
    })
    return {
      ok: false,
      reason: "format",
      message: diagnostic.message,
      diagnostic,
    }
  }
  const result = planArtifactSchema.safeParse(json)
  return result.success
    ? { ok: true, artifact: result.data }
    : {
        ok: false,
        reason: "invalid",
        message: z.prettifyError(result.error),
      }
}

/**
 * `<from12>-<to12>.plan.json`: інстанси різних версій приходять до одного
 * знімка з різних, тож ім'я лише за `to` колізувало б (§6.10).
 */
export function planFileName(fromHash: string | null, toHash: string): string {
  return `${planFileStem(fromHash, toHash)}.plan.json`
}

/**
 * Спільний префікс файлів переходу `from → to`: плану й звіту його
 * репетиції (`rehearsalFileName`), щоб вони лежали поруч і не розходились.
 */
export function planFileStem(fromHash: string | null, toHash: string): string {
  const from = fromHash === null ? "initial" : fromHash.slice(0, 12)
  return `${from}-${toHash.slice(0, 12)}`
}
