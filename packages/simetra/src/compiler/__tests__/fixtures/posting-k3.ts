import {
  type HandlerFixture,
  PROJECT_FILE,
  ORG_SCOPE_KIND,
  ROLE_FILE,
  TASK_FILE,
  TASK_HOURS_FILE,
  TASK_REPORT_FILE,
  catalog,
  grant,
  objects,
  refAttribute,
  role,
  systemCatalog,
  type Layer,
} from "./rights"
import { uuid } from "../helpers"

/**
 * Фікстура «Оболонка проведення» поверх домену політик і
 * ядра команд (`policyDomain(writeRoles(), commandCoreLayer(), …)`).
 * Реєстратор — `TaskReport`: ТЧ `lines` з обов'язковим при проведенні
 * реквізитом, носії прав зі шляху `task.assignee` (копії в шапці й ТЧ),
 * автонумерації немає (DB-кейси не тестують нумерацію). Рухи пише в регістр
 * залишків `TaskHours` (рядок ТЧ — рух: ключ — `region` рядка), оборотний
 * `TaskTurnover` і підпорядкований регістр відомостей `ReportNote` (рядок
 * шапки з `text` довшим за реквізит регістра відмовляє `22001`): значення
 * рухів ідуть з даних документа, тож кейси керують ключем,
 * місяцем і кількістю рядків. Роль `ReportController` додає `unpost`. Вид `org` каскадує видалення кореня; документ
 * `Crew` — корінь власного виду скоупу `crew`. Роль `ReportWriter` має
 * `update` і `post`, але не `unpost`. Кейси ядер і рантайму проведення беруть
 * цей самий шар.
 */

const ref = (kind: string, name: string) => ({ kind, name })

export const REPORT_LINES_TABLE = "task_report_lines"
export const TURNOVER_TABLE = "task_turnover"
export const NOTE_TABLE = "report_note"
export const MEMO_TABLE = "memo"
export const MEMO_ROWS_TABLE = "memo_rows"
export const CREW_TABLE = "crew"
export const CREW_LINES_TABLE = "crew_lines"
export const REPORT_WRITER_ID = uuid(9801)
export const REPORT_CONTROLLER_ID = uuid(9803)
export const CREW_KIND_ID = uuid(9802)

const TURNOVER_FILE =
  "accumulation-registers/TaskTurnover/TaskTurnover.meta.json"
export const NOTE_FILE = "information-registers/ReportNote/ReportNote.meta.json"
const MEMO_FILE = "documents/Memo/Memo.meta.json"
const CREW_FILE = "documents/Crew/Crew.meta.json"

const reportRecorder = [ref("Document", "TaskReport")]

const REGION = refAttribute(
  6531,
  "region",
  "region_id",
  ref("Catalog", "Region")
)
const GRADE = {
  id: uuid(9815),
  name: "grade",
  physicalName: "grade",
  type: "Numeric",
  precision: 12,
  scale: 2,
}

const HOURS_MOVEMENT = {
  register: ref("AccumulationRegister", "TaskHours"),
  source: { tabularSection: "lines" },
  movementType: "Receipt",
  fields: {
    hours: "row.spent",
    region: "row.region",
    grade: "row.grade",
  },
}
const TURNOVER_MOVEMENT = {
  register: ref("AccumulationRegister", "TaskTurnover"),
  source: { tabularSection: "lines" },
  fields: { hours: "row.spent" },
}
const NOTE_MOVEMENT = {
  register: ref("InformationRegister", "ReportNote"),
  source: "document",
  fields: { note: "doc.text" },
}

export function postingK3Layer(): Layer {
  return {
    [PROJECT_FILE]: {
      scopeKinds: [
        { ...ORG_SCOPE_KIND, onRootDelete: "cascade" },
        {
          id: CREW_KIND_ID,
          name: "crew",
          physicalName: "crew_id",
          root: { object: ref("Document", "Crew") },
          setFunction: { name: "crew_ids" },
        },
      ],
    },
    [TASK_FILE]: { numbering: { autonumber: false } },
    [TASK_REPORT_FILE]: {
      numbering: { autonumber: false },
      attributes: [
        refAttribute(6541, "task", "task_id", ref("Document", "Task")),
        {
          id: uuid(9812),
          name: "text",
          physicalName: "text",
          type: "String",
          length: 300,
        },
      ],
      tabularSections: [
        {
          id: uuid(9810),
          name: "lines",
          physicalName: REPORT_LINES_TABLE,
          attributes: [
            {
              id: uuid(9811),
              name: "spent",
              physicalName: "spent",
              type: "Numeric",
              precision: 12,
              scale: 4,
              required: true,
            },
            refAttribute(9813, "region", "region_id", ref("Catalog", "Region")),
            // Точніше за вимір регістра `grade` (приведення до типу колонки)
            {
              id: uuid(9814),
              name: "grade",
              physicalName: "grade",
              type: "Numeric",
              precision: 12,
              scale: 4,
            },
          ],
        },
      ],
      registerMovements: [
        ref("AccumulationRegister", "TaskHours"),
        ref("AccumulationRegister", "TaskTurnover"),
        ref("InformationRegister", "ReportNote"),
      ],
      posting: {
        movements: [HOURS_MOVEMENT, TURNOVER_MOVEMENT, NOTE_MOVEMENT],
      },
    },
    // Вимір `grade` — число з масштабом 2: два значення, що різняться лише
    // далі масштабу, мають дати один ключ
    [TASK_HOURS_FILE]: {
      recorderTypes: reportRecorder,
      dimensions: [REGION, GRADE],
    },
    [TURNOVER_FILE]: {
      id: uuid(9820),
      kind: "AccumulationRegister",
      name: "TaskTurnover",
      physicalName: TURNOVER_TABLE,
      kindLabel: TURNOVER_TABLE,
      scope: "org",
      registerType: "Turnover",
      recorderTypes: reportRecorder,
      resources: [
        {
          id: uuid(9821),
          name: "hours",
          physicalName: "hours",
          type: "Numeric",
          precision: 10,
          scale: 2,
        },
      ],
    },
    [NOTE_FILE]: {
      id: uuid(9830),
      kind: "InformationRegister",
      name: "ReportNote",
      physicalName: NOTE_TABLE,
      kindLabel: NOTE_TABLE,
      scope: "org",
      writeMode: "RecorderSubordinate",
      recorderTypes: reportRecorder,
      resources: [
        {
          id: uuid(9831),
          name: "note",
          physicalName: "note",
          type: "String",
          length: 200,
        },
      ],
    },
    // Документ без носіїв прав: рядок його ТЧ не читає шапку під `FOR SHARE`,
    // тож замок збереження (К3-29) видно без носіїв
    [MEMO_FILE]: {
      id: uuid(9860),
      kind: "Document",
      name: "Memo",
      physicalName: MEMO_TABLE,
      kindLabel: MEMO_TABLE,
      scope: "org",
      numbering: { autonumber: false },
      tabularSections: [
        {
          id: uuid(9861),
          name: "rows",
          physicalName: MEMO_ROWS_TABLE,
          attributes: [
            {
              id: uuid(9862),
              name: "text",
              physicalName: "text",
              type: "String",
              length: 50,
            },
          ],
        },
      ],
    },
    [CREW_FILE]: {
      id: uuid(9840),
      kind: "Document",
      name: "Crew",
      physicalName: CREW_TABLE,
      kindLabel: CREW_TABLE,
      scope: "crew",
      numbering: { autonumber: false },
      tabularSections: [
        {
          id: uuid(9841),
          name: "lines",
          physicalName: CREW_LINES_TABLE,
          attributes: [
            {
              id: uuid(9842),
              name: "note",
              physicalName: "note",
              type: "String",
              length: 50,
            },
          ],
        },
      ],
    },
    [ROLE_FILE("ReportWriter")]: role(
      REPORT_WRITER_ID,
      "ReportWriter",
      { scopeKind: "org" },
      {
        grants: [
          grant(
            objects(["Document", "TaskReport"], ["Document", "Memo"]),
            ["read", "create", "update", "post"],
            "any"
          ),
        ],
      }
    ),
    [ROLE_FILE("ReportController")]: role(
      REPORT_CONTROLLER_ID,
      "ReportController",
      { scopeKind: "org" },
      {
        grants: [
          grant(
            objects(["Document", "TaskReport"]),
            ["read", "update", "post", "unpost"],
            "any"
          ),
        ],
      }
    ),
  }
}

export const CREW_STOCK_TABLE = "crew_stock"
export const CREW_STOCK_ID = uuid(9890)
export const CREW_KEEPER_ID = uuid(9895)

/**
 * Документ-корінь `Crew` — реєстратор регістра залишків `CrewStock` свого
 * виду скоупу (`docs/architecture/posting.md` «Події й читання для контролю»):
 * носій рухів, звуження `balance_check` і скоуп `invalidate` — id самого
 * документа. Вид `crew` отримує членство (`CrewMember`) і системні довідники
 * прав, а роль `CrewKeeper` — проведення `Crew` і читання `CrewStock`, тож
 * корінь проводить користувач через ядро.
 */
export function crewStockLayer(): Layer {
  const crewStock = ref("AccumulationRegister", "CrewStock")
  return {
    [PROJECT_FILE]: {
      scopeKinds: [
        { ...ORG_SCOPE_KIND, onRootDelete: "cascade" },
        {
          id: CREW_KIND_ID,
          name: "crew",
          physicalName: "crew_id",
          root: { object: ref("Document", "Crew") },
          setFunction: "membership",
        },
      ],
    },
    "accumulation-registers/CrewStock/CrewStock.meta.json": {
      id: CREW_STOCK_ID,
      kind: "AccumulationRegister",
      name: "CrewStock",
      physicalName: CREW_STOCK_TABLE,
      kindLabel: CREW_STOCK_TABLE,
      scope: "crew",
      registerType: "Balance",
      recorderTypes: [ref("Document", "Crew")],
      resources: [
        {
          id: uuid(9891),
          name: "qty",
          physicalName: "qty",
          type: "Numeric",
          precision: 10,
          scale: 2,
        },
      ],
    },
    [CREW_FILE]: {
      registerMovements: [crewStock],
      posting: {
        movements: [
          {
            register: crewStock,
            source: "document",
            movementType: "Receipt",
            fields: { qty: "1" },
          },
        ],
      },
    },
    "catalogs/CrewMember/CrewMember.meta.json": catalog(
      uuid(9892),
      "CrewMember",
      "crew_member",
      {
        scope: "crew",
        membership: { user: "user" },
        attributes: [
          refAttribute(9896, "user", "user_id", ref("Catalog", "Users")),
        ],
      }
    ),
    "catalogs/CrewRoles/CrewRoles.meta.json": systemCatalog(
      uuid(9893),
      "CrewRoles",
      "crew_roles",
      "rightsRoles",
      "crew"
    ),
    "catalogs/CrewRoleAssignments/CrewRoleAssignments.meta.json": systemCatalog(
      uuid(9894),
      "CrewRoleAssignments",
      "crew_role_assignments",
      "roleAssignments",
      "crew"
    ),
    [ROLE_FILE("CrewKeeper")]: role(
      CREW_KEEPER_ID,
      "CrewKeeper",
      { scopeKind: "crew" },
      {
        grants: [
          grant(
            objects(["Document", "Crew"]),
            ["read", "update", "post", "unpost"],
            "any"
          ),
          grant(
            objects(["AccumulationRegister", "CrewStock"]),
            ["read"],
            "any"
          ),
        ],
      }
    ),
  }
}

/** Дата `Task`, на якій обробник застосунку править проведену шапку. */
export const EDIT_SENTINEL = "2001-01-01T00:00:00+00:00"

/**
 * Підписка `beforeWrite` на `Task`: коли проведена шапка зберігається з датою
 * `EDIT_SENTINEL`, обробник зсуває дату. Це змістова правка проведеного, яку
 * бачить лише тригер, що спрацьовує після обробників застосунку (К3-12).
 * Ім'я підписки — з кінця алфавіту: BEFORE-тригери йдуть за іменем, і обробник
 * має стояти після правила стану, якщо те помилково стало BEFORE.
 */
export function postedEditHandler(): HandlerFixture {
  return {
    layer: {
      "event-subscriptions/ZzPostedEdit/ZzPostedEdit.meta.json": {
        id: uuid(9850),
        kind: "EventSubscription",
        name: "ZzPostedEdit",
        physicalName: "zz_posted_edit",
        sources: objects(["Document", "Task"]),
        event: "beforeWrite",
        handler: { schema: "public", name: "zz_posted_edit" },
      },
    },
    sql: {
      "sql/public/zz-posted-edit.sql": `CREATE FUNCTION public.zz_posted_edit() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN IF TG_OP = 'UPDATE' AND OLD.posted AND NEW.posted AND NEW.date = timestamptz '${EDIT_SENTINEL}' THEN NEW.date := NEW.date + interval '1 day'; END IF; RETURN NEW; END $$;`,
    },
  }
}

/**
 * Запит рухів `ReportNote` блоком SQL замість конструктора (К3-4): запит читає
 * `task`, якого користувач-реєстратор не бачить, тож лише виконання повз RLS
 * дає повний рахунок. Порожній `text` — порожній запит. Шар переписує перелік
 * рухів документа без `ReportNote`: блок і конструктор того самого регістра
 * не співіснують.
 */
export function reportNoteBlock(): HandlerFixture {
  return {
    layer: {
      [TASK_REPORT_FILE]: {
        posting: { movements: [HOURS_MOVEMENT, TURNOVER_MOVEMENT] },
      },
    },
    sql: {
      "documents/TaskReport/TaskReport.sql": `-- @movements ReportNote
SELECT d.text || ':' || (SELECT count(*) FROM public.task)
FROM public.task_report d
WHERE d.id = p_document_id AND d.text IS NOT NULL
ORDER BY 1
-- @end
`,
    },
  }
}

/**
 * Запит рухів `TaskHours` блоком SQL, що повертає вимір з іншого тенанта
 * (К3-2): скоуп руху бере шапка, а не запит, тож ключ чужого тенанта тримає
 * складений FK виміру. Рядки ТЧ у запиті не беруть участі; без чужого
 * довідника вимір порожній. Шар лишає `TaskTurnover` і `ReportNote`
 * конструктором: файл блоків документа — той самий, що в `reportNoteBlock`,
 * тож цей шар йде після нього.
 */
export function foreignRegionBlock(): HandlerFixture {
  return {
    layer: {
      [TASK_REPORT_FILE]: {
        posting: { movements: [TURNOVER_MOVEMENT, NOTE_MOVEMENT] },
      },
    },
    sql: {
      "documents/TaskReport/TaskReport.sql": `-- @movements TaskHours
SELECT d.date, 'Receipt', (SELECT r.id FROM public.region r WHERE r.org_id <> d.org_id ORDER BY r.id LIMIT 1), NULL::numeric, 1::numeric
FROM public.task_report d
WHERE d.id = p_document_id
ORDER BY 1
-- @end
`,
    },
  }
}

export const HOLDER_RATE_TABLE = "holder_rate"
export const HOLDER_READER_ID = uuid(98650)

/**
 * Вимір-пара `holder` у регістрі залишків `TaskHours`, оборотному `TaskTurnover`
 * і періодичному регістрі відомостей `HolderRate`: разом — кожна віртуальна
 * таблиця з поліморфним ключем. Порядок міток під `"C"` — `org2`,
 * `org_member`, `orga` — інший, ніж під glibc (`orga` друга) і під ICU
 * (`org_member` перша). Рухи документа лишають пару
 * порожньою. Решта вимірів `TaskHours` названа псевдонімами, міткою блоку й
 * змінними `balance_check`: його колонки — теж змінні plpgsql. Роль
 * `HolderReader` читає всі три регістри.
 */
export function holderDimensionLayer(): Layer {
  const holder = (n: number) => ({
    id: uuid(n),
    name: "holder",
    physicalName: "holder",
    type: "Ref",
    allowedTypes: objects(
      ["Catalog", "OrgMember"],
      ["Catalog", "Org2"],
      ["Catalog", "Orga"]
    ),
  })
  const internals = ["s", "b", "shell", "p_id", "v_codes", "v_old"].map(
    (physicalName, i) => ({
      id: uuid(98660 + i),
      name: `internal${i}`,
      physicalName,
      type: "Integer",
    })
  )
  return {
    "catalogs/Org2/Org2.meta.json": catalog(uuid(98651), "Org2", "org2"),
    "catalogs/Orga/Orga.meta.json": catalog(uuid(98657), "Orga", "orga"),
    [TASK_HOURS_FILE]: {
      dimensions: [holder(98652), REGION, GRADE, ...internals],
    },
    [TURNOVER_FILE]: { dimensions: [holder(98653)] },
    "information-registers/HolderRate/HolderRate.meta.json": {
      id: uuid(98654),
      kind: "InformationRegister",
      name: "HolderRate",
      physicalName: HOLDER_RATE_TABLE,
      kindLabel: HOLDER_RATE_TABLE,
      scope: "org",
      periodicity: "Day",
      dimensions: [holder(98655)],
      resources: [
        { ...GRADE, id: uuid(98656), name: "rate", physicalName: "rate" },
      ],
    },
    [ROLE_FILE("HolderReader")]: role(
      HOLDER_READER_ID,
      "HolderReader",
      { scopeKind: "org" },
      {
        grants: [
          grant(
            objects(
              ["AccumulationRegister", "TaskHours"],
              ["AccumulationRegister", "TaskTurnover"],
              ["InformationRegister", "HolderRate"]
            ),
            ["read"],
            "any"
          ),
        ],
      }
    ),
  }
}

/**
 * Поля `TaskHours` з довільними фізичними іменами: імена дає застосунок, тож
 * вони можуть збігтися з параметром, змінною чи псевдонімом згенерованої
 * функції. Рух задає виміру його номер у `dimensions`, починаючи з 1; реквізит
 * лишається порожнім. Рухи `ReportNote` дає блок SQL сесії (`reportNoteBlock`).
 */
export function namedFields(
  dimensions: readonly string[],
  attributes: readonly string[]
): HandlerFixture {
  const field = (physicalName: string, i: number) => ({
    id: uuid(98700 + i),
    name: `named${i}`,
    physicalName,
    type: "Integer",
  })
  const keys = dimensions.map((name, i) => field(name, i + 1))
  return {
    layer: {
      [TASK_HOURS_FILE]: {
        dimensions: [
          refAttribute(6531, "region", "region_id", ref("Catalog", "Region")),
          ...keys,
        ],
        attributes: attributes.map((name, i) =>
          field(name, dimensions.length + i + 1)
        ),
      },
      [TASK_REPORT_FILE]: {
        posting: {
          movements: [
            {
              ...HOURS_MOVEMENT,
              fields: {
                hours: "row.spent",
                region: "row.region",
                ...Object.fromEntries(
                  keys.map((d, i) => [d.name, String(i + 1)])
                ),
              },
            },
            TURNOVER_MOVEMENT,
          ],
        },
      },
    },
    sql: {},
  }
}

/**
 * Значення `Json` у рухах (рядок рухів збирається за іменем без
 * реінтерпретації JSON): вимір-масив `payload` з елементами-масивами різної
 * довжини, JSON `null` в обов'язковому вимірі `meta`. Запит `TaskHours` —
 * блок SQL, що повертає ці значення; `TaskTurnover` і `ReportNote` лишаються
 * конструктором.
 */
export function jsonValuesBlock(): HandlerFixture {
  return {
    layer: {
      [TASK_HOURS_FILE]: {
        attributes: [
          {
            id: uuid(9816),
            name: "payload",
            physicalName: "payload",
            type: "Json",
            array: true,
          },
          {
            id: uuid(9817),
            name: "meta",
            physicalName: "meta",
            type: "Json",
            required: true,
          },
        ],
      },
      [TASK_REPORT_FILE]: {
        posting: { movements: [TURNOVER_MOVEMENT, NOTE_MOVEMENT] },
      },
    },
    sql: {
      "documents/TaskReport/TaskReport.sql": `-- @movements TaskHours
SELECT d.date, 'Receipt', NULL::uuid, NULL::numeric, 1::numeric, ARRAY['[1,2]'::jsonb, '[3]'::jsonb, 'null'::jsonb], 'null'::jsonb
FROM public.task_report d
WHERE d.id = p_document_id
ORDER BY 1
-- @end
`,
    },
  }
}
