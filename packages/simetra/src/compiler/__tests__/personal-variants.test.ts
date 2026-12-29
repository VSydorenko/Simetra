import { describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import { z } from "zod"
import {
  KIND_REGISTRY,
  catalogSchema,
  grantEntrySchema,
  projectSchema,
  sqlFunctionsFileSchema,
} from "simetra/model"
import { isSignalObject } from "../access-units"
import { expandedProjection } from "../rights/functions"
import {
  COMMENT_FILE,
  EVERYONE_ID,
  GRANT_FILE,
  ORG_SCOPE_KIND,
  PROJECT_FILE,
  ROLE_FILE,
  SET_FILE,
  SUPPORT_ID,
  TASK_FILE,
  TASK_ID,
  compileRights,
  deny,
  grant,
  grantAll,
  grantTable,
  grantsSource,
  refAttribute,
  regionDimension,
  rightsSet,
  role,
  withRoles,
  type Layer,
} from "./fixtures/rights"
import {
  VARIANTS,
  VARIANTS_FILE as FILE,
  VARIANTS_ID,
  personalVariants as variants,
} from "./fixtures/personal-variants"
import { metaFiles, project, uuid } from "./helpers"

const EVERYONE_FILE = ROLE_FILE("Everyone")

/** Чотири дії, яких вимагає спека §5.7; літерали, а не факт реєстру. */
const REQUIRED = ["read", "create", "update", "markDeletion"]

const own = (...actions: string[]) => grant([VARIANTS], actions, "own")

/** Проєкт прав із довідником і грантом; шари перевизначають файли за шляхом. */
const compileVariants = (...layers: Layer[]) =>
  compileRights(
    withRoles(
      { [FILE]: variants(), [EVERYONE_FILE]: { grants: [own(...REQUIRED)] } },
      ...layers
    )
  )

type Result = Awaited<ReturnType<typeof compile>>

const errors = (result: Result) =>
  result.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => [d.code, d.file, d.pointer])

const paramsOf = (result: Result, code: string) =>
  result.diagnostics
    .filter((d) => d.code === code)
    .map(({ file, pointer, params }) => ({ file, pointer, params }))

describe("personalVariants role: rights facts", () => {
  it.each(["camelCase", "snake_case"])(
    "owns rows by createdBy and has only the own extent (%s)",
    async (attributeCase) => {
      const result = await compileVariants({
        [PROJECT_FILE]: { naming: { attributeCase } },
      })
      expect(errors(result)).toEqual([])
      const contract = result.model!.contracts.rights.find(
        (c) => c.objectId === VARIANTS_ID
      )!
      expect(contract.ownership).toEqual([
        {
          column: "created_by_id",
          value: "created_by_id",
          owner: { users: true },
        },
      ])
      expect(contract.actions.map((a) => [a.action, a.extents])).toEqual(
        [...REQUIRED, "delete"].map((action) => [action, [{ form: "own" }]])
      )
    }
  )

  it("gives fullAccess only own rows and grantAll any none", async () => {
    const auditor = uuid(6501)
    const { model } = await compileVariants({
      [ROLE_FILE("Support")]: { fullAccess: true },
      [ROLE_FILE("Auditor")]: role(auditor, "Auditor", "global", {
        grants: [grantAll("any")],
      }),
    })
    const rows = expandedProjection(model!.contracts).filter(
      (row) => row.objectId === VARIANTS_ID
    )
    const extentsOf = (roleId: string) => [
      ...new Set(rows.filter((r) => r.roleId === roleId).map((r) => r.extent)),
    ]
    expect(extentsOf(SUPPORT_ID)).toEqual(["own"])
    expect(extentsOf(auditor)).toEqual([])
    expect(extentsOf(EVERYONE_ID)).toEqual(["own"])
  })

  it.each([
    ["any", "any"],
    ["a dimension", { dimension: "region" }],
  ])("refuses an explicit grant with %s", async (_, extent) => {
    const result = await compileVariants({
      [PROJECT_FILE]: { accessDimensions: [regionDimension()] },
      [ROLE_FILE("Support")]: { grants: [grant([VARIANTS], ["read"], extent)] },
    })
    expect(paramsOf(result, "rights.extent-unsupported")).toEqual([
      {
        file: ROLE_FILE("Support"),
        pointer: "/grants/0/grant/extent",
        params: {
          object: "PersonalVariants",
          extent: typeof extent === "string" ? extent : extent.dimension,
          roleExtents: "own",
        },
      },
    ])
  })

  it("needs a users catalog", async () => {
    const result = await compile(
      metaFiles({
        [PROJECT_FILE]: project(),
        [FILE]: variants(),
        [EVERYONE_FILE]: role(EVERYONE_ID, "Everyone", "everyUser", {
          grants: [own(...REQUIRED)],
        }),
      })
    )
    expect(paramsOf(result, "users.catalog-missing")).toEqual([
      {
        file: FILE,
        pointer: "/role",
        params: {
          kind: "Catalog",
          name: "PersonalVariants",
          feature: "role personalVariants",
          role: "personalVariants",
        },
      },
    ])
  })

  it("a project without the catalog compiles", async () => {
    const result = await compileRights(withRoles())
    expect(errors(result)).toEqual([])
  })

  it("refuses a second catalog with the role and names the first file", async () => {
    const other = "catalogs/ZVariants/ZVariants.meta.json"
    const result = await compileVariants({
      [other]: variants({
        id: uuid(6502),
        name: "ZVariants",
        physicalName: "z_variants",
        kindLabel: "z_variants",
      }),
    })
    expect(errors(result)).toEqual([["catalog.role-duplicate", other, "/role"]])
    expect(paramsOf(result, "catalog.role-duplicate")).toEqual([
      {
        file: other,
        pointer: "/role",
        params: {
          name: "ZVariants",
          role: "personalVariants",
          firstFile: FILE,
        },
      },
    ])
  })
})

/** Кожен дозволений ключ зі значенням. */
const ALLOWED: Record<string, unknown> = {
  $schema: "../../schemas/catalog.schema.json",
  ...variants(),
  schema: "app",
  title: { uk: "Особисті варіанти", en: "Personal variants" },
  description: { uk: "Документи екранів", en: "Screen documents" },
  standardAttributeOverrides: {
    description: { title: { uk: "Назва", en: "Name" } },
  },
}

/**
 * Решта ключів схеми. Значення — типові чи порожні, де схема їх має: після
 * розбору такий ключ не відрізнити від відсутнього.
 */
const REFUSED: Record<string, unknown> = {
  numerator: { kind: "Numerator", name: "Codes" },
  numbering: false,
  descriptionLength: 150,
  descriptionRequired: false,
  hierarchyType: "None",
  owners: [],
  mainPresentation: "Description",
  predefinedItems: [],
  trackAuthor: false,
  membership: { user: "createdBy" },
  publicRead: "authenticated",
  customActions: [],
  access: [{ attribute: "target", dimension: "region" }],
  ownership: ["createdBy"],
  containerBinding: "target",
  rightsContainer: false,
  attributes: [],
  tabularSections: [],
  indexes: [],
  search: {},
  events: [],
  basedOn: [{ kind: "Catalog", name: "Comment" }],
  saveMode: "autosave",
  presentation: {},
}

describe("personalVariants role: closed file", () => {
  it("accepts a file with every allowed key", async () => {
    expect(errors(await compileVariants({ [FILE]: ALLOWED }))).toEqual([])
  })

  it.each(Object.entries(REFUSED))("refuses %s", async (key, value) => {
    const result = await compileVariants({ [FILE]: { [key]: value } })
    expect(
      paramsOf(result, "catalog.role-file-key").map((d) => [
        d.file,
        d.pointer,
        d.params?.key,
        d.params?.expected,
      ])
    ).toEqual([[FILE, `/${key}`, key, undefined]])
  })

  it("judges every key of the catalog schema", () => {
    // `storage` поруч із будь-якою роллю відмовляє вже схема.
    expect(
      [...Object.keys(ALLOWED), ...Object.keys(REFUSED), "storage"].sort()
    ).toEqual(Object.keys(catalogSchema.shape).sort())
  })

  it("refuses a scope other than none", async () => {
    const result = await compileVariants({ [FILE]: { scope: "org" } })
    expect(
      paramsOf(result, "catalog.role-file-key").map((d) => [
        d.pointer,
        d.params?.expected,
      ])
    ).toEqual([["/scope", "none"]])
  })

  it("does not close the file of another catalog", async () => {
    const result = await compileVariants({
      [COMMENT_FILE]: { trackAuthor: true, ownership: ["createdBy"] },
    })
    expect(errors(result)).toEqual([])
  })
})

const variantRef = refAttribute(6510, "variant", "variant_id", VARIANTS)
const HANDLER_SQL =
  "CREATE FUNCTION app.watch() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;"

const externalFk = (schema: string) => ({
  name: "role_grant_variant_fk",
  columns: ["projectId"],
  references: {
    external: { schema, table: "personal_variants", columns: ["id"] },
  },
})

/** Посилання інших метаданих на довідник: роль в індексі, шар, файл, місце. */
const REFERENCES: [role: string, layer: Layer, file: string, at: string][] = [
  [
    "attribute.ref",
    { [COMMENT_FILE]: { attributes: [variantRef] } },
    COMMENT_FILE,
    "/attributes/0/ref",
  ],
  [
    "attribute.allowedType",
    {
      [COMMENT_FILE]: {
        attributes: [
          {
            id: uuid(6511),
            name: "subject",
            physicalName: "subject",
            type: "Ref",
            allowedTypes: [{ kind: "Document", name: "Task" }, VARIANTS],
          },
        ],
      },
    },
    COMMENT_FILE,
    "/attributes/0/allowedTypes/1",
  ],
  [
    "constant.ref",
    {
      "constants/Shared/Shared.meta.json": {
        id: uuid(6512),
        kind: "Constant",
        name: "Shared",
        physicalName: "shared",
        kindLabel: "shared",
        scope: "none",
        type: "Ref",
        ref: VARIANTS,
      },
    },
    "constants/Shared/Shared.meta.json",
    "/ref",
  ],
  [
    "catalog.owner",
    { [COMMENT_FILE]: { owners: [VARIANTS] } },
    COMMENT_FILE,
    "/owners/0",
  ],
  [
    "customTable.foreignKey",
    {
      [GRANT_FILE]: grantTable({
        foreignKeys: [
          {
            name: "role_grant_variant_fk",
            columns: ["projectId"],
            references: { object: VARIANTS, key: "ref" },
          },
        ],
      }),
    },
    GRANT_FILE,
    "/foreignKeys/0/references/object",
  ],
  [
    // FK за фізичним іменем: схема довідника — типова схема проєкту.
    "external",
    { [GRANT_FILE]: grantTable({ foreignKeys: [externalFk("public")] }) },
    GRANT_FILE,
    "/foreignKeys/0/references/external",
  ],
  [
    "external",
    {
      [FILE]: { schema: "app" },
      [GRANT_FILE]: grantTable({ foreignKeys: [externalFk("app")] }),
    },
    GRANT_FILE,
    "/foreignKeys/0/references/external",
  ],
  [
    "external",
    {
      [PROJECT_FILE]: {
        scopeKinds: [
          ORG_SCOPE_KIND,
          {
            id: uuid(6530),
            name: "person",
            physicalName: "person_id",
            root: {
              external: {
                schema: "public",
                table: "personal_variants",
                column: "id",
              },
            },
            setFunction: { name: "person_ids" },
          },
        ],
      },
    },
    PROJECT_FILE,
    "/scopeKinds/1/root/external",
  ],
  [
    "scopeKind.root",
    {
      [PROJECT_FILE]: {
        scopeKinds: [
          {
            id: uuid(6001),
            name: "org",
            physicalName: "org_id",
            root: { object: VARIANTS },
            setFunction: "membership",
          },
        ],
      },
    },
    PROJECT_FILE,
    "/scopeKinds/0/root/object",
  ],
  [
    "dimension.target",
    {
      [PROJECT_FILE]: {
        accessDimensions: [{ ...regionDimension(), target: VARIANTS }],
      },
    },
    PROJECT_FILE,
    "/accessDimensions/0/target",
  ],
  [
    "dimension.relationObject",
    {
      [PROJECT_FILE]: {
        accessDimensions: [
          {
            ...regionDimension(),
            values: {
              relation: {
                object: VARIANTS,
                subject: "createdBy",
                value: "updatedBy",
              },
            },
          },
        ],
      },
    },
    PROJECT_FILE,
    "/accessDimensions/0/values/relation/object",
  ],
  [
    "role.container",
    { [ROLE_FILE("ProjectLead")]: { assignedOn: { container: VARIANTS } } },
    ROLE_FILE("ProjectLead"),
    "/assignedOn/container",
  ],
  [
    "source.container",
    {
      [GRANT_FILE]: grantTable(),
      [PROJECT_FILE]: {
        assignmentSources: [
          grantsSource({ assignedOn: { container: VARIANTS } }),
        ],
      },
    },
    PROJECT_FILE,
    "/assignmentSources/0/assignedOn/container",
  ],
  [
    "eventSubscription.source",
    {
      "event-subscriptions/Watch/Watch.meta.json": {
        id: uuid(6513),
        kind: "EventSubscription",
        name: "Watch",
        physicalName: "watch",
        sources: [VARIANTS],
        event: "onWrite",
        handler: { schema: "app", name: "watch" },
      },
    },
    "event-subscriptions/Watch/Watch.meta.json",
    "/sources/0",
  ],
  [
    "component.readQuery",
    {
      "interface-components/Panel/Panel.meta.json": {
        id: uuid(6514),
        kind: "InterfaceComponent",
        name: "Panel",
        readQueries: [{ object: VARIANTS, keyAttribute: "createdBy" }],
      },
    },
    "interface-components/Panel/Panel.meta.json",
    "/readQueries/0/object",
  ],
  [
    "presentation.relatedObject",
    {
      [TASK_FILE]: {
        presentation: {
          form: {
            elements: [
              {
                type: "relatedList",
                id: uuid(6515),
                object: VARIANTS,
                attribute: "createdBy",
              },
            ],
          },
        },
      },
    },
    TASK_FILE,
    "/presentation/form/elements/0/object",
  ],
]

describe("personalVariants role: references", () => {
  it.each(REFERENCES)("refuses %s", async (reference, layer, file, pointer) => {
    const files = withRoles(
      { [FILE]: variants(), [EVERYONE_FILE]: { grants: [own(...REQUIRED)] } },
      layer
    )
    if (reference === "eventSubscription.source") {
      files.set("sql/app/watch.sql", HANDLER_SQL)
    }
    expect(
      paramsOf(await compileRights(files), "catalog.role-reference")
    ).toEqual([
      {
        file,
        pointer,
        params: {
          name: "PersonalVariants",
          role: "personalVariants",
          reference,
          pointer,
        },
      },
    ])
  })

  it("accepts grants of a rights set and an item of a subsystem", async () => {
    const result = await compileVariants({
      [SET_FILE("Personal")]: rightsSet(uuid(6516), "Personal", {
        grants: [own("read")],
      }),
      "subsystems/Desk/Desk.meta.json": {
        id: uuid(6517),
        kind: "Subsystem",
        name: "Desk",
        items: [{ type: "object", object: VARIANTS }],
      },
    })
    expect(errors(result)).toEqual([])
  })

  it("accepts a table of the same name in another schema", async () => {
    const result = await compileVariants({
      [GRANT_FILE]: grantTable({ foreignKeys: [externalFk("legacy")] }),
    })
    expect(paramsOf(result, "catalog.role-reference")).toEqual([])
    expect(errors(result)).toEqual([])
  })

  it("refuses a rights check declared for an SQL function", async () => {
    const compileChecked = (
      object: { kind: string; name: string },
      label: string
    ) => {
      const files = withRoles({
        [FILE]: variants(),
        [EVERYONE_FILE]: { grants: [own(...REQUIRED)] },
      })
      files.set(
        "sql/public/fns.sql",
        `CREATE FUNCTION public.f(p_row uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$BEGIN PERFORM simetra.rights_require('read', '${label}', p_row); END$$;`
      )
      files.set(
        "sql/public/fns.functions.json",
        JSON.stringify({
          functions: [
            {
              id: uuid(6531),
              function: { schema: "public", name: "f" },
              callers: ["user"],
              check: { action: "read", object, row: "p_row" },
            },
          ],
        })
      )
      return compileRights(files)
    }
    expect(
      paramsOf(
        await compileChecked(VARIANTS, "personal_variants"),
        "catalog.role-reference"
      )
    ).toEqual([
      {
        file: "sql/public/fns.functions.json",
        pointer: "/functions/0/check/object",
        params: {
          name: "PersonalVariants",
          role: "personalVariants",
          reference: "function.check",
          pointer: "/functions/0/check/object",
        },
      },
    ])
    const other = await compileChecked(
      { kind: "Document", name: "Task" },
      "task"
    )
    expect(errors(other)).toEqual([])
  })

  /**
   * Опис схем: де метадані називають таблицю фізично (`schema` і `table`
   * поруч). Нове місце цієї форми червоніє тут, доки його не внесено до суду
   * й до переліку. Файл, що називає об'єкт поза індексом посилань іншою
   * формою, тест не бачить.
   */
  it("knows every place of the schemas that names a table physically", () => {
    const places = new Set<string>()
    const walk = (node: unknown, at: string) => {
      if (Array.isArray(node)) return node.forEach((item) => walk(item, at))
      if (typeof node !== "object" || node === null) return
      const { properties, ...rest } = node as {
        properties?: Record<string, unknown>
      }
      if (properties?.schema !== undefined && properties.table !== undefined)
        places.add(at)
      for (const [key, value] of Object.entries(properties ?? {}))
        walk(value, `${at}/${key}`)
      for (const value of Object.values(rest)) walk(value, at)
    }
    const schemas = {
      project: projectSchema,
      functions: sqlFunctionsFileSchema,
      ...Object.fromEntries(
        Object.entries(KIND_REGISTRY).map(([kind, def]) => [kind, def.schema])
      ),
    }
    for (const [name, schema] of Object.entries(schemas))
      walk(
        z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }),
        name
      )
    expect([...places].sort()).toEqual([
      "CustomTable/foreignKeys/references/external",
      "project/scopeKinds/root/external",
    ])
  })

  it("lets selfSignUpAccepted accept the mandatory grant", async () => {
    const compileAccepting = (actions: string[]) =>
      compileVariants({
        [PROJECT_FILE]: {
          selfSignUp: true,
          selfSignUpAccepted: {
            grants: [
              {
                role: { kind: "Role", name: "Everyone" },
                object: VARIANTS,
                actions,
                extent: "own",
              },
            ],
          },
        },
      })
    const partial = await compileAccepting(["read", "create", "update"])
    expect(errors(partial)).toEqual([])
    expect(
      paramsOf(partial, "project.self-sign-up").map((d) => d.params?.roles)
    ).toEqual(["Everyone: PersonalVariants.markDeletion (own)"])
    const full = await compileAccepting(REQUIRED)
    expect(errors(full)).toEqual([])
    expect(paramsOf(full, "project.self-sign-up")).toEqual([])
    expect(paramsOf(full, "project.self-sign-up-stale")).toEqual([])
  })
})

describe("personalVariants role: everyUser grant", () => {
  const everyone = (...grants: unknown[]): Layer => ({
    [EVERYONE_FILE]: { grants },
  })
  const SECOND_FILE = ROLE_FILE("Second")
  const second = (level: string, ...grants: unknown[]): Layer => ({
    [SECOND_FILE]: role(uuid(6520), "Second", level, { grants }),
  })

  it.each<[string, Layer[], string]>([
    ["no grant", [everyone()], "read, create, update, markDeletion"],
    [
      "one action is not granted",
      [everyone(own("read", "create"))],
      "update, markDeletion",
    ],
    [
      "only a global role grants",
      [everyone(), second("global", own(...REQUIRED))],
      "read, create, update, markDeletion",
    ],
    [
      "deny takes an action back",
      [everyone(own(...REQUIRED), deny([VARIANTS], ["update"], "own"))],
      "update",
    ],
    [
      "deny without an extent takes an action back",
      [everyone(own(...REQUIRED), deny([VARIANTS], ["markDeletion"]))],
      "markDeletion",
    ],
  ])("is missing when %s", async (_, layers, actions) => {
    const result = await compileVariants(...layers)
    expect(errors(result)).toEqual([
      ["rights.role-grant-missing", FILE, "/role"],
    ])
    const { params } = paramsOf(result, "rights.role-grant-missing")[0]!
    expect(params).toMatchObject({ actions, extent: "own" })
  })

  it.each<[string, Layer[]]>([
    [
      "two everyUser roles give the actions together",
      [
        everyone(own("read", "create")),
        second("everyUser", own("read", "update", "markDeletion")),
      ],
    ],
    [
      "one everyUser role denies what another gives",
      [
        everyone(own(...REQUIRED)),
        second("everyUser", own("read"), deny([VARIANTS], ["update"], "own")),
      ],
    ],
    ["grantAll own gives them", [everyone(grantAll("own"))]],
    [
      "a rights set gives them",
      [
        {
          [SET_FILE("Personal")]: rightsSet(uuid(6521), "Personal", {
            grants: [own(...REQUIRED)],
          }),
          [EVERYONE_FILE]: {
            grants: [],
            include: [{ kind: "RightsSet", name: "Personal" }],
          },
        },
      ],
    ],
  ])("is present when %s", async (_, layers) => {
    expect(errors(await compileVariants(...layers))).toEqual([])
  })

  it("its fix is a ready entry of the role", async () => {
    const before = await compileVariants(everyone(own("read")))
    const { params } = paramsOf(before, "rights.role-grant-missing")[0]!
    const entry = grantEntrySchema.parse(JSON.parse(String(params!.entry)))
    expect(entry).toEqual(own("create", "update", "markDeletion"))
    expect(errors(await compileVariants(everyone(own("read"), entry)))).toEqual(
      []
    )
  })
})

describe("personalVariants role: generated SQL", () => {
  const policiesOf = (model: CompiledModel) =>
    model.sqlUnits
      .filter((u) => u.identity.endsWith("_act_closed"))
      .map((u) => u.sql)

  it("closes the table for act with one restrictive policy of every command, and no other table", async () => {
    const result = await compileVariants()
    expect(errors(result)).toEqual([])
    const condition =
      "(SELECT NOT coalesce(nullif(current_setting('request.jwt.claims'::text, true), ''::text)::jsonb ? 'act'::text, false))"
    expect(policiesOf(result.model!)).toEqual([
      `CREATE POLICY personal_variants_act_closed ON public.personal_variants AS RESTRICTIVE FOR ALL TO simetra_command, simetra_user USING (${condition}) WITH CHECK (${condition});`,
    ])
  })

  it.each(["camelCase", "snake_case"])(
    "judges only a changed body in the format trigger (%s)",
    async (attributeCase) => {
      const { model } = await compileVariants({
        [PROJECT_FILE]: { naming: { attributeCase } },
      })
      const sql = (identity: string) =>
        model!.sqlUnits.find((u) => u.identity === identity)?.sql
      expect(
        sql("trigger:public.personal_variants.personal_variants_simetra_format")
      ).toBe(
        "CREATE TRIGGER personal_variants_simetra_format BEFORE UPDATE ON public.personal_variants FOR EACH ROW EXECUTE FUNCTION public.personal_variants_simetra_format();"
      )
      expect(
        sql("function:public.personal_variants_simetra_format()")
      ).toContain(
        [
          "BEGIN",
          "  IF NEW.body IS DISTINCT FROM OLD.body AND ((NEW.body -> 'format') >= (OLD.body -> 'format')) IS NOT TRUE THEN",
          "    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'command.invalid', DETAIL = 'format-older';",
          "  END IF;",
          "  RETURN NEW;",
          "END",
        ].join("\n")
      )
    }
  )

  it("is not a signal object, unlike an object with own beside other extents", async () => {
    const result = await compileVariants({
      [TASK_FILE]: { trackAuthor: true, ownership: ["createdBy"] },
    })
    expect(errors(result)).toEqual([])
    const { model } = result
    const task = model!.contracts.rights.find((c) => c.objectId === TASK_ID)!
    // Передумова: `own` в об'єкта є, але не єдиний.
    expect(
      new Set(task.actions.flatMap((a) => a.extents.map((e) => e.form)))
    ).toEqual(new Set(["any", "own"]))
    expect(isSignalObject(model!, TASK_ID)).toBe(true)
    expect(isSignalObject(model!, VARIANTS_ID)).toBe(false)
  })
})

describe("personalVariants role: catalogs", () => {
  const catalogsOf = async (attributeCase = "camelCase") => {
    const { model } = await compileVariants({
      [PROJECT_FILE]: { naming: { attributeCase } },
    })
    const runtime = buildRuntimeCatalog(model!)
    const client = buildClientCatalog(runtime, model!)
    return { runtime, client }
  }
  const objectOf = <T extends { id: string }>(objects: readonly T[]) =>
    objects.find((o) => o.id === VARIANTS_ID)!

  it.each(["camelCase", "snake_case"])(
    "name the role and the body in both catalogs (%s)",
    async (attributeCase) => {
      const { runtime, client } = await catalogsOf(attributeCase)
      for (const object of [
        objectOf(runtime.objects),
        objectOf(client.objects),
      ]) {
        expect(object.role).toBe("personalVariants")
        const attribute = (name: string) =>
          object.attributes.find((a) => a.name === name)
        expect(attribute("body")).toMatchObject({
          load: "lazy",
          maxBytes: 65_536,
          required: true,
        })
        expect(attribute("sharing")).toMatchObject({
          defaultValue: "personal",
          required: false,
        })
      }
      expect(objectOf(runtime.objects).documentBody).toEqual({
        attribute: "body",
      })
      // Клієнт тіло не судить: факт суду лишається в рантаймі.
      expect(objectOf(client.objects)).not.toHaveProperty("documentBody")
    }
  )

  it("keeps the database default of sharing", async () => {
    const { model } = await compileVariants()
    const table = model!.physical.tables.find(
      (t) => t.name === "personal_variants"
    )!
    expect(table.columns.find((c) => c.name === "sharing")?.default).toBe(
      "'personal'"
    )
  })

  it("name the role of every system catalog and none of an ordinary one", async () => {
    const { runtime, client } = await catalogsOf()
    const rolesOf = (objects: readonly { name: string; role?: string }[]) =>
      Object.fromEntries(objects.map((o) => [o.name, o.role]))
    const roles = rolesOf(runtime.objects)
    expect(rolesOf(client.objects)).toEqual(roles)
    expect(roles.Users).toBe("users")
    expect(roles.PersonalVariants).toBe("personalVariants")
    expect(Object.values(roles)).toContain(undefined)
  })
})
