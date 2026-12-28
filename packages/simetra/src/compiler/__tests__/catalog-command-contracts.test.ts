import { beforeAll, describe, expect, it } from "vitest"
import type { CompileResult, CompiledModel } from "simetra/compiler"
import {
  authorColumns,
  deletionMarkColumn,
  predefinedNameColumn,
  serviceDateColumns,
  standardLogicalName,
  versionColumn,
  type PhysicalColumn,
  type PhysicalSnapshot,
} from "simetra/model"
import { bodyRequires } from "../catalog-command/units"
import {
  catalogCommandContracts,
  type CatalogCommandContract,
  type CommandReference,
} from "../catalog-command/contracts"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { handlerAssigns } from "../stages/links"
import { ownerGraphOf } from "../stages/owner-closure"
import { findStandardColumn } from "../standard-column"
import {
  LANGUAGES_TABLE,
  ORGANIZATION_FILE,
  SUBJECT_PRICE_FILE,
  TICKET_FILE,
  USERS_FILE,
  catalog,
  commandCoreLayer,
  compileRights,
  compiledPolicyDomain,
  adminRoles,
  languagesLayer,
  objects,
  periodicRegister,
  policyDomain,
  refAttribute,
  scopeRootCarrier,
  singleTenantRights,
  usersRootCreator,
  withRoles,
  ticketParentHandler,
  writeRoles,
  type Layer,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"
import { uuid } from "./helpers"
import { snakeCaseTwin } from "./fixtures/snake-case"

let parse: SqlParser
let plpgsql: PlpgsqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
  plpgsql = await loadPlpgsqlParser()
})

/** Контракти ядра скомпільованої моделі — з тих самих контрактів, що й гранти. */
function contractsOf(
  model: CompiledModel,
  rights = model.contracts.rights
): CatalogCommandContract[] {
  return catalogCommandContracts({
    access: model.contracts.access,
    rights,
    physical: model.physical,
    objects: model.objects,
    folders: model.folders,
    attributeCase: model.project.naming.attributeCase,
    owners: ownerGraphOf(model.objects, model.project.defaultSchema),
    scopeRootIds: new Set(
      model.scopeKinds.flatMap((k) =>
        "objectId" in k.root ? [k.root.objectId] : []
      )
    ),
    subscriptions: model.contracts.eventSubscriptions,
    units: model.sqlUnits,
    parse,
    plpgsql,
  })
}

async function compiled(
  result: CompileResult | Promise<CompileResult>
): Promise<CompiledModel> {
  const { model, diagnostics } = await result
  expect(diagnostics).toEqual([])
  return model!
}

const contractOf = (
  contracts: readonly CatalogCommandContract[],
  table: string
): CatalogCommandContract => {
  const found = contracts.find((c) => c.table.name === table)
  expect(found, table).toBeDefined()
  return found!
}

const grantOf = (model: CompiledModel, table: string) =>
  model.contracts.access.find((a) => a.table.name === table)!.command!

/** Посилання з іменами таблиць цілей замість знімків. */
const named = (references: readonly CommandReference[]) =>
  references.map((r) =>
    r.form === "single"
      ? { ...r, target: r.target.name }
      : { ...r, targets: r.targets.map((t) => ({ ...t, table: t.table.name })) }
  )

describe("catalogCommandContracts", () => {
  let model: CompiledModel
  let contracts: CatalogCommandContract[]
  let global: CatalogCommandContract[]
  beforeAll(async () => {
    model = await compiled(
      compileRights(
        policyDomain(
          writeRoles(),
          adminRoles(),
          commandCoreLayer(),
          scopeRootCarrier()
        )
      )
    )
    contracts = contractsOf(model)
    global = contractsOf(await compiled(compileRights(singleTenantRights())))
  })

  // Різниця гранту й ключів — лише колонки переходів і позначка видалення:
  // на звичайному довіднику позначка — сама перехід `markDeletion`, у
  // системних довідниках прав переходу немає, тож вилучено саму позначку.
  it.each([
    ["ticket", "insert", []],
    ["ticket", "update", ["deletion_mark"]],
    ["org_roles", "insert", ["deletion_mark"]],
    ["org_roles", "update", ["deletion_mark"]],
    ["org_role_assignments", "insert", ["deletion_mark"]],
    ["org_role_assignments", "update", ["deletion_mark"]],
  ] as const)("ключі %s = грант %s мінус %j", (table, dml, removed) => {
    const contract = contractOf(contracts, table)
    const keys = dml === "insert" ? contract.createKeys : contract.updateKeys
    const grant = grantOf(model, table)[dml]
    expect(grant.filter((c) => !keys.includes(c))).toEqual(removed)
    expect(keys.filter((c) => !grant.includes(c))).toEqual([])
  })

  const style = "camelCase" as const
  const standardOf = (defs: { logicalName: string }[]) => {
    const names = new Set(defs.map((d) => standardLogicalName(d, style)))
    return (c: PhysicalColumn) => names.has(c.origin.standard ?? "")
  }
  // Кожен рядок спершу доводить, що така колонка в таблиці є: інакше
  // порожній перетин нічого б не доводив.
  it.each([
    ["механіка", standardOf([versionColumn(), ...serviceDateColumns()])],
    ["авторство", standardOf(authorColumns())],
    ["predefined_name", standardOf([predefinedNameColumn()])],
    ["позначка видалення", standardOf([deletionMarkColumn()])],
    ["копії носіїв", (c: PhysicalColumn) => c.origin.copyOf !== undefined],
  ] as const)("ключі не містять колонок: %s", (_, matches) => {
    const keys = (c: CatalogCommandContract) => [
      ...c.createKeys,
      ...c.updateKeys,
    ]
    const tables = ["ticket", "task_comment"].map((t) =>
      contractOf(contracts, t)
    )
    const columns = tables.flatMap((c) => c.table.columns.filter(matches))
    expect(columns).not.toEqual([])
    expect(
      tables.flatMap(keys).filter((k) => columns.some((c) => c.name === k))
    ).toEqual([])
  })

  it.each([
    [
      "звичайний довідник",
      "ticket",
      { create: "create", update: "update", markDeletion: "markDeletion" },
    ],
    [
      "«Ролі»",
      "org_roles",
      {
        create: "administerRights",
        update: "administerRights",
        markDeletion: "administerRights",
      },
    ],
    [
      "«Призначення»",
      "org_role_assignments",
      {
        create: "administerRights",
        update: "administerRights",
        markDeletion: "administerRights",
        delete: "administerRights",
      },
    ],
    ["«Користувачі»", "users", { update: "update" }],
    [
      "корінь скоупу",
      "organization",
      { update: "update", markDeletion: "markDeletion", createRoot: "create" },
    ],
  ])("дії: %s", (_, table, actions) => {
    const contract = contractOf(contracts, table)
    expect(contract.actions).toEqual(actions)
    // Функція є рівно для тих дій, що мають гілку.
    expect(Object.keys(contract.functions).sort()).toEqual(
      [
        "save",
        "admit",
        "lock",
        ...("markDeletion" in actions ? ["markDeletion"] : []),
        ...("delete" in actions ? ["delete"] : []),
        ...("createRoot" in actions ? ["createRoot"] : []),
        // `ticket` ієрархічний, тож має підлеглі рядки.
        ...(table === "ticket" ? ["markTargets"] : []),
      ].sort()
    )
  })

  it("глобальні «Призначення» мають delete; імена — алгоритм імен Postgres", () => {
    expect(contractOf(global, "global_role_assignments").functions).toEqual({
      save: { schema: "public", name: "global_role_assignments_save" },
      markDeletion: {
        schema: "public",
        name: "global_role_assignments_mark_deletion",
      },
      delete: { schema: "public", name: "global_role_assignments_delete" },
      admit: { schema: "public", name: "global_role_assignments_admit" },
      lock: { schema: "public", name: "global_role_assignments_lock" },
    })
  })

  it("ТЧ кореня скоупу: scopeColumn немає, колонки INSERT ТЧ без повторів", () => {
    const [section] = contractOf(contracts, "organization").tabularSections
    expect(section).toBeDefined()
    const { table, references, ...rest } = section!
    expect({ table: table.name, references, ...rest }).toEqual({
      table: "organization_sites",
      key: "id",
      parent: "parent_id",
      lineNumber: "line_number",
      rowKeys: ["label"],
      updateColumns: ["label"],
      references: [],
    })
    const insert = [rest.key, rest.parent, rest.lineNumber, ...rest.rowKeys]
    expect([...new Set(insert)].sort()).toEqual(
      [...grantOf(model, "organization_sites").insert].sort()
    )
  })

  it("ТЧ: rowKeys без key, parent, lineNumber і колонки скоупу", () => {
    const [section] = contractOf(contracts, "ticket").tabularSections
    const { table, references, ...rest } = section!
    expect({ table: table.name, ...rest }).toEqual({
      table: "ticket_checklist",
      key: "id",
      parent: "parent_id",
      lineNumber: "line_number",
      scopeColumn: "org_id",
      rowKeys: ["line_region_id", "related_id", "subject_type", "subject_id"],
      updateColumns: [
        "line_region_id",
        "related_id",
        "subject_type",
        "subject_id",
      ],
    })
    expect(named(references)).toEqual([
      {
        form: "single",
        column: "line_region_id",
        target: "region",
        targetKey: "id",
        array: false,
        scopeHeld: true,
      },
      {
        form: "single",
        column: "related_id",
        target: "ticket",
        targetKey: "id",
        array: false,
        scopeHeld: true,
      },
      {
        form: "pair",
        typeColumn: "subject_type",
        idColumn: "subject_id",
        array: false,
        targets: [
          {
            label: "project",
            table: "project",
            key: "id",
            scopeColumn: "org_id",
          },
          {
            label: "region",
            table: "region",
            key: "id",
            scopeColumn: "org_id",
          },
        ],
      },
    ])
  })

  it("поліморфний Ref — pair з мітками цілей; масив, батько й автори — single", () => {
    const single = (column: string, target: string, array = false) => ({
      form: "single",
      column,
      target,
      targetKey: "id",
      array,
      // Масив FK не має, тож скоуп звіряє ядро
      scopeHeld: !array,
    })
    expect(named(contractOf(contracts, "ticket").references)).toEqual([
      // Без `created_by_id`/`updated_by_id`: їх ставить платформа, не вхід.
      single("parent_id", "ticket"),
      single("assignee_id", "org_member"),
      single("region_id", "region"),
      single("project_id", "project"),
      {
        form: "pair",
        typeColumn: "subject_type",
        idColumn: "subject_id",
        array: false,
        targets: [
          {
            label: "project",
            table: "project",
            key: "id",
            scopeColumn: "org_id",
          },
          {
            label: "region",
            table: "region",
            key: "id",
            scopeColumn: "org_id",
          },
        ],
      },
      single("watchers", "org_member", true),
    ])
  })

  // У кореня скоуп несе ключ, у його ТЧ — `parent_id`: складений FK там є, а
  // зайва звірка порівнювала б тенант цілі з самою собою на кожному записі.
  it("скоуп посилань кореня і його ТЧ тримає складений FK", async () => {
    const region = { kind: "Catalog", name: "Region" }
    const rooted = contractsOf(
      await compiled(
        compileRights(
          policyDomain(writeRoles(), adminRoles(), {
            [ORGANIZATION_FILE]: {
              attributes: [refAttribute(9701, "region", "region_id", region)],
              tabularSections: [
                {
                  id: uuid(9702),
                  name: "offices",
                  physicalName: "organization_offices",
                  attributes: [
                    refAttribute(9703, "region", "region_id", region),
                  ],
                },
              ],
            },
          })
        )
      )
    )
    const root = contractOf(rooted, "organization")
    for (const references of [
      root.references,
      root.tabularSections[0]!.references,
    ])
      expect(references).toMatchObject([
        { column: "region_id", scopeHeld: true },
      ])
  })

  // Кожне стандартне посилання реєстру — посилання ядра (крім колонки
  // скоупу й власника рядка ТЧ): інакше `subject` чи `custom_role`
  // невидимого рядка свого тенанта розрізняли б «є» й «нема» відмовою FK.
  it("стандартні посилання «Призначень» — subject і custom_role, без скоупу", () => {
    const assignments = contractOf(contracts, "org_role_assignments")
    expect(assignments.scopeColumn).toBeDefined()
    expect(named(assignments.references)).toEqual([
      {
        form: "single",
        column: "subject",
        target: "org_member",
        targetKey: "id",
        array: false,
        scopeHeld: true,
      },
      {
        form: "single",
        column: "custom_role",
        target: "org_roles",
        targetKey: "id",
        array: false,
        scopeHeld: true,
      },
    ])
  })

  it("копії носіїв — зв'язки тригера носіїв основної таблиці", () => {
    const links = contractOf(contracts, "task_comment").carrierLinks
    expect(
      links.map((l) => ({
        table: l.table.name,
        source: l.source.name,
        through: l.through,
        copies: l.copies,
      }))
    ).toEqual([
      {
        table: "task_comment",
        source: "task",
        through: "task_id",
        copies: [{ name: expect.any(String), column: "assignee_id" }],
      },
    ])
  })

  it("версія, predefined_name, скоуп і ієрархія — за origin", () => {
    const ticket = contractOf(contracts, "ticket")
    expect({
      key: ticket.key,
      scopeColumn: ticket.scopeColumn,
      versionColumn: ticket.versionColumn,
      predefinedColumn: ticket.predefinedColumn,
      hierarchy: ticket.hierarchy,
      kindLabel: ticket.kindLabel,
    }).toEqual({
      key: "id",
      scopeColumn: "org_id",
      versionColumn: "version",
      predefinedColumn: "predefined_name",
      hierarchy: { parent: "parent_id", lockAlways: false },
      kindLabel: "ticket",
    })
    expect(contractOf(contracts, "region").hierarchy).toBeUndefined()
  })
})

const NOTE_FILE = "catalogs/TicketNote/TicketNote.meta.json"
const LINK_FILE = "catalogs/TicketLink/TicketLink.meta.json"

/** Підпорядковані довідники: з одним власником і з двома. */
function subordinates(): Layer {
  return {
    [NOTE_FILE]: catalog(uuid(6940), "TicketNote", "ticket_note", {
      owners: objects(["Catalog", "Ticket"]),
    }),
    [LINK_FILE]: catalog(uuid(6941), "TicketLink", "ticket_link", {
      owners: objects(["Catalog", "Ticket"], ["Catalog", "Project"]),
    }),
  }
}

describe("«Користувачі»: рядок тримає провізія", () => {
  it.each([
    ["звичайний довідник", () => policyDomain(), []],
    // Підлеглі рядки є, а позначати нічим: переліку цілей теж немає.
    [
      "ієрархічний довідник",
      () => policyDomain({ [USERS_FILE]: { hierarchyType: "ItemsOnly" } }),
      [],
    ],
    // Корінь виду з творцем — єдине місце, де команда могла б дістати
    // createRoot; творець недосяжний, бо рядок кореня створює провізія.
    // createRoot тримає ще й порожній перелік ключів створення
    // (`catalogCommandContracts`), тож зняття факту провізії сам цей випадок
    // не ловить: його доводять create і markDeletion.
    [
      "корінь скоупу",
      () => withRoles(usersRootCreator()),
      ["rights.root-creator-unreachable"],
    ],
  ])("%s: без create, markDeletion і createRoot", async (_, files, codes) => {
    const { model, diagnostics } = await compileRights(files())
    expect(diagnostics.map((d) => d.code)).toEqual(codes)
    const users = contractOf(contractsOf(model!), "users")
    expect(Object.keys(users.actions)).toEqual(["update"])
    expect(Object.keys(users.functions)).toEqual(["save", "admit", "lock"])
  })
})

describe("довідник ролі «мови»: ключі ядра — колонки гранту (Р-B2-3)", () => {
  it("створення без is_primary і state, зміна без is_primary і code, без позначки й видалення", async () => {
    const model = await compiled(compileRights(policyDomain(languagesLayer())))
    const contract = contractOf(contractsOf(model), LANGUAGES_TABLE)
    expect([contract.createKeys, contract.updateKeys]).toEqual([
      ["id", "code", "description"],
      ["description", "state"],
    ])
    expect(contract.actions).toEqual({ create: "create", update: "update" })
    // Ядро пише рівно ці колонки: `INSERT` і `SET` — з ключів контракту.
    const save = model.sqlUnits.find(
      (u) =>
        u.identity ===
        `function:public.${LANGUAGES_TABLE}_save(jsonb,int8,jsonb)`
    )!
    expect(save.sql).toContain(
      `INSERT INTO public.${LANGUAGES_TABLE} (id, code, description) VALUES`
    )
    expect(save.sql).toMatch(
      new RegExp(
        `UPDATE public\\.${LANGUAGES_TABLE} r SET description = [^;]*, state = [^;]* WHERE r\\.id = v_in\\.id`
      )
    )
    expect(save.sql).not.toMatch(/ SET [^;]*\b(code|is_primary) = /)
  })
})

describe("власник підпорядкованого довідника — посилання ядра", () => {
  it.each([
    [
      "один власник — single",
      "ticket_note",
      {
        form: "single",
        column: "owner_id",
        target: "ticket",
        targetKey: "id",
        array: false,
        scopeHeld: true,
      },
    ],
    [
      "кілька — pair",
      "ticket_link",
      {
        form: "pair",
        typeColumn: "owner_type",
        idColumn: "owner_id",
        array: false,
        targets: [
          {
            label: "ticket",
            table: "ticket",
            key: "id",
            scopeColumn: "org_id",
          },
          {
            label: "project",
            table: "project",
            key: "id",
            scopeColumn: "org_id",
          },
        ],
      },
    ],
  ])("%s", async (_, table, owner) => {
    const model = await compiled(
      compileRights(policyDomain(commandCoreLayer(), subordinates()))
    )
    expect(named(contractOf(contractsOf(model), table).references)).toEqual([
      owner,
    ])
  })
})

describe("замок ієрархії від обробника beforeWrite (спека П4 §6.6)", () => {
  it.each([
    ["присвоює parent_id", "NEW.parent_id := NULL;", true, ["parent_id"]],
    ["не присвоює", "NEW.description := 'x';", false, ["description"]],
    ["нічого не присвоює", "NULL;", false, undefined],
  ])("обробник %s → lockAlways %s", async (_, body, lockAlways, assigned) => {
    const handler = ticketParentHandler(body)
    const model = await compiled(
      compiledPolicyDomain(handler.sql, [commandCoreLayer(), handler.layer])
    )
    const { hierarchy, handlerColumns } = contractOf(
      contractsOf(model),
      "ticket"
    )
    expect(hierarchy).toEqual({ parent: "parent_id", lockAlways })
    expect(handlerColumns).toEqual(assigned)
  })

  // Через `compile` нерозбірний обробник недосяжний
  // (`subscription.handler-not-closed`), тож fail-closed — тут.
  it("нерозбірний обробник — «присвоює»", () => {
    const failing: PlpgsqlParser = () => ({ ok: false, message: "stub" })
    expect(
      handlerAssigns(
        Object.values(ticketParentHandler("").sql)[0]!,
        new Set(["parent_id"]),
        parse,
        failing
      )
    ).toBe(true)
  })
})

// Контракт за `origin`, не за іменем: близнюк моделі в `snake_case`
// (`snakeCaseTwin`) дає ті самі фізичні ключі, позначку, ТЧ і контракт загалом.
describe("обидва стилі: контракт за origin, не за іменем", () => {
  const files = () => policyDomain(writeRoles(), commandCoreLayer())
  const styles = [
    ["camelCase", () => files()],
    ["snake_case", () => snakeCaseTwin(files())],
  ] as const

  it.each(styles)("%s: ключі й колонки з гранту", async (attributeCase, f) => {
    const model = await compiled(compileRights(f()))
    expect(model.project.naming.attributeCase).toBe(attributeCase)
    const ticket = contractOf(contractsOf(model), "ticket")
    const [section] = ticket.tabularSections
    // `is_folder` — лише у вставці: група чи елемент — вибір під час створення
    expect({
      grant: grantOf(model, "ticket"),
      createKeys: ticket.createKeys,
      updateKeys: ticket.updateKeys,
      deletionMark: findStandardColumn(
        ticket.table,
        deletionMarkColumn(),
        attributeCase
      )?.name,
      section: [section!.parent, section!.lineNumber, ...section!.rowKeys],
    }).toEqual({
      grant: {
        insert: [
          "id",
          "org_id",
          "code",
          "description",
          "parent_id",
          "is_folder",
          "assignee_id",
          "region_id",
          "project_id",
          "subject_type",
          "subject_id",
          "watchers",
          "external_key",
        ],
        update: [
          "code",
          "description",
          "deletion_mark",
          "parent_id",
          "assignee_id",
          "region_id",
          "project_id",
          "subject_type",
          "subject_id",
          "watchers",
          "external_key",
        ],
        delete: false,
      },
      createKeys: [
        "id",
        "org_id",
        "code",
        "description",
        "parent_id",
        "is_folder",
        "assignee_id",
        "region_id",
        "project_id",
        "subject_type",
        "subject_id",
        "watchers",
        "external_key",
      ],
      updateKeys: [
        "code",
        "description",
        "parent_id",
        "assignee_id",
        "region_id",
        "project_id",
        "subject_type",
        "subject_id",
        "watchers",
        "external_key",
      ],
      deletionMark: "deletion_mark",
      section: [
        "parent_id",
        "line_number",
        "line_region_id",
        "related_id",
        "subject_type",
        "subject_id",
      ],
    })
  })

  // Таблиці знімка несуть `origin.standard` у стилі проєкту, тож порівнюється
  // контракт із таблицями, згорнутими до фізичного імені.
  it("контракт snake_case-близнюка дорівнює camelCase за фізичними іменами", async () => {
    const [camel, snake] = await Promise.all(
      styles.map(async ([, f]) =>
        physicalOf(contractsOf(await compiled(compileRights(f()))))
      )
    )
    expect(snake).toEqual(camel)
  })
})

function physicalOf(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_, v: unknown) =>
      typeof v === "object" &&
      v !== null &&
      "schema" in v &&
      "name" in v &&
      "columns" in v
        ? `${String(v.schema)}.${String(v.name)}`
        : v
    )
  )
}

it.each(["ticket_save", "ticket_mark_targets", "ticket_admit", "ticket_lock"])(
  "ім'я %s довідника, зайняте дослівною функцією, — physical.function-duplicate",
  async (name) => {
    const { diagnostics } = await compiledPolicyDomain(
      {
        "sql/public/clash.sql": `CREATE FUNCTION public.${name}() RETURNS integer LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT 1 $$;`,
      },
      [commandCoreLayer()]
    )
    expect(
      diagnostics
        .filter((d) => d.code === "physical.function-duplicate")
        .map((d) => ({ file: d.file, name: d.params?.name }))
    ).toEqual([{ file: TICKET_FILE, name }])
  }
)

// Ядро набору записів має одну функцію, `<регістр>_write`: імена ядра об'єкта
// лишаються застосункові. Без форми з даних резерв дістав би й підлеглий регістр.
it.each([
  ["subject_price_write", [SUBJECT_PRICE_FILE]],
  ["subject_price_save", []],
  ["subject_price_mark_deletion", []],
  ["subject_price_create_root", []],
  ["report_note_write", []],
])("the register function name %s is reserved in %j", async (name, files) => {
  const { diagnostics } = await compiledPolicyDomain(
    {
      "sql/public/clash.sql": `CREATE FUNCTION public.${name}() RETURNS integer LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT 1 $$;`,
    },
    [periodicRegister(), postingK3Layer()]
  )
  expect(
    diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => [d.code, d.file, d.params?.name])
  ).toEqual(files.map((file) => ["physical.function-duplicate", file, name]))
})

// Контракт відсіює ще й відсутність дії `update`, тож форму ядра доводить лише
// регістр, якому цю дію дали: інакше другий фільтр ховав би зняття першого.
it("the object kernel contract takes the object form only", async () => {
  const model = await compiled(
    compileRights(policyDomain(writeRoles(), periodicRegister()))
  )
  const update = model.contracts.rights
    .flatMap((r) => r.actions)
    .find((a) => a.action === "update")!
  const rights = model.contracts.rights.map((r) =>
    r.kindLabel === "subject_price"
      ? { ...r, actions: [...r.actions, update] }
      : r
  )
  const objects = (from?: typeof rights) =>
    contractsOf(model, from).map((c) => c.kindLabel)
  expect(objects()).toContain("task")
  expect(objects(rights)).toEqual(objects())
})

// Ребра тіла — ідентичності за правилом `identity.ts` (спека П2 §3): функція й
// таблиця з ім'ям у лапках мають своє ребро, а однойменна в нижньому
// регістрі — інший об'єкт.
describe("bodyRequires: names in quotes", () => {
  it("links the function and the table named in quotes", () => {
    const sql =
      'CREATE FUNCTION simetra.core() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM public."F"(1); PERFORM 1 FROM public."T"; END $$;'
    const units = [
      { class: "function" as const, identity: 'function:public."F"(int4)' },
      { class: "function" as const, identity: "function:public.f(int4)" },
    ]
    const physical = {
      tables: [
        { schema: "public", name: "T" },
        { schema: "public", name: "t" },
      ],
    } as unknown as PhysicalSnapshot
    expect(bodyRequires(sql, { physical, units, parse, plpgsql })).toEqual([
      { type: "unit", identity: 'function:public."F"(int4)' },
      { type: "table", schema: "public", name: "T" },
    ])
  })
})
