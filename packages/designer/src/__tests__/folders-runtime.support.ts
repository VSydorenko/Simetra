import { randomUUID } from "node:crypto"
import pg from "pg"
import { expect } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  type MetadataRef,
  type RuntimeCatalog,
} from "simetra/model"
import {
  TASK_WRITER_ID,
  catalog,
  grant,
  objects,
  role,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  ROLE_FILE,
  attribute,
  policyDomain,
  profileLayer,
  refAttribute,
  uuid,
  withSql,
  writeRoles,
  type HandlerFixture,
} from "../../../simetra/test/support"
import { REQUEST_ROLE } from "./command-runtime.support"
import {
  committed,
  heldResource,
  seedMarker,
  seedMember,
  seedRuntimeActor,
  withModelTarget,
  withRuntimeLogin,
  type RuntimeActor,
  type SeededMember,
} from "./support/db"

/** Довідник з групами над справжнім рантаймом команд. */

export const WARE: MetadataRef = { kind: "Catalog", name: "Ware" }
/** Довідник з групами без власних реквізитів. */
export const SHELF: MetadataRef = { kind: "Catalog", name: "Shelf" }
export const PARTS = "parts"

const KEEPER_ID = uuid(9921)
const OWN_ID = uuid(9922)
const REGION_ID = uuid(9923)

/**
 * Обробники `beforeWrite`: опис рядка каже, що вони присвоять. Так один засів
 * перевіряє всі запобіжники, до яких доходить SQL застосунку.
 */
const handler = (
  n: number,
  object: string,
  assigns: Record<string, string>
): HandlerFixture => {
  const name = `${object}Before`
  const physicalName = `${object.toLowerCase()}_before`
  const body = Object.entries(assigns)
    .map(
      ([word, sql]) => `IF NEW.description = '${word}' THEN NEW.${sql}; END IF;`
    )
    .join(" ")
  return {
    layer: {
      [`event-subscriptions/${name}/${name}.meta.json`]: {
        id: uuid(n),
        kind: "EventSubscription",
        name,
        physicalName,
        sources: objects(["Catalog", object]),
        event: "beforeWrite",
        handler: { schema: "public", name: physicalName },
      },
    },
    sql: {
      [`sql/public/${object.toLowerCase()}-before.sql`]: `CREATE FUNCTION public.${physicalName}() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN ${body} RETURN NEW; END $$;`,
    },
  }
}

const HANDLERS = [
  handler(9931, "Ware", { "h:sku": "sku := 'handler'", "h:qty": "qty := 9" }),
  handler(9932, "Shelf", { "h:flip": "is_folder := NOT NEW.is_folder" }),
]

export interface FolderEnv {
  url: string
  login: string
  catalog: RuntimeCatalog
  owner: pg.Client
  /** Усі дії над `Ware` і `Shelf` своєї організації. */
  all: RuntimeActor
  /** Лише рядки, які створив сам (`createdBy`). */
  own: SeededMember
  /** Лише рядки свого регіону — обсяг за власним реквізитом. */
  regional: SeededMember
  region: string
}

export const heldFolderEnv = () =>
  heldResource<FolderEnv>(async (use) => {
    const wares = objects(["Catalog", "Ware"], ["Catalog", "Shelf"])
    const writes = ["read", "create", "update", "markDeletion"]
    const writer = (
      id: string,
      name: string,
      extent: unknown,
      on: unknown[] = objects(["Catalog", "Ware"])
    ) => ({
      [ROLE_FILE(name)]: role(
        id,
        name,
        { scopeKind: "org" },
        { grants: [grant(on, writes, extent)] }
      ),
    })
    const { model, diagnostics } = await compile(
      withSql(
        policyDomain(
          writeRoles(),
          {
            "catalogs/Ware/Ware.meta.json": catalog(
              uuid(9901),
              "Ware",
              "ware",
              {
                numbering: { autonumber: false },
                hierarchyType: "FoldersAndItems",
                trackAuthor: true,
                ownership: ["createdBy"],
                access: [{ attribute: "region", dimension: "region" }],
                attributes: [
                  attribute("sku", {
                    id: uuid(9902),
                    type: "String",
                    length: 20,
                    required: true,
                  }),
                  attribute("rate", {
                    id: uuid(9903),
                    type: "Integer",
                    required: true,
                    defaultValue: 5,
                  }),
                  attribute("qty", {
                    id: uuid(9904),
                    type: "Integer",
                    defaultValue: 1,
                  }),
                  refAttribute(9905, "region", "region_id", {
                    kind: "Catalog",
                    name: "Region",
                  }),
                ],
                tabularSections: [
                  {
                    id: uuid(9906),
                    name: PARTS,
                    physicalName: "ware_parts",
                    attributes: [
                      attribute("qty", { id: uuid(9907), type: "Integer" }),
                    ],
                  },
                ],
              }
            ),
            "catalogs/Shelf/Shelf.meta.json": catalog(
              uuid(9911),
              "Shelf",
              "shelf",
              {
                numbering: { autonumber: false },
                hierarchyType: "FoldersAndItems",
                trackAuthor: true,
              }
            ),
            ...writer(KEEPER_ID, "WareKeeper", "any", wares),
            ...writer(OWN_ID, "WareOwn", "own"),
            ...writer(REGION_ID, "WareRegion", { dimension: "region" }),
          },
          ...HANDLERS.map((h) => h.layer),
          profileLayer()
        ),
        ...HANDLERS
      )
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const runtimeCatalog = buildRuntimeCatalog(model!)
    await withModelTarget(model!, async (url) => {
      const owner = new pg.Client({ connectionString: url })
      await owner.connect()
      try {
        await seedMarker(owner, runtimeCatalog)
        const all = await seedRuntimeActor(owner, [KEEPER_ID, TASK_WRITER_ID])
        const own = await seedMember(owner, [all.org], [OWN_ID])
        const regional = await seedMember(owner, [all.org], [REGION_ID])
        const region = randomUUID()
        await committed(owner, async () => {
          await owner.query(
            "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
            [region, all.org]
          )
          await owner.query(
            "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
            [all.org, regional.members[0], region]
          )
        })
        await withRuntimeLogin(
          url,
          [PLATFORM_ROLES.command, REQUEST_ROLE],
          (login) =>
            use({
              url,
              login,
              catalog: runtimeCatalog,
              owner,
              all,
              own,
              regional,
              region,
            })
        )
      } finally {
        await owner.end()
      }
    })
  })
