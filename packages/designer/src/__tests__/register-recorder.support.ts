import type { MetadataRef } from "simetra/model"
import {
  ROLE_FILE,
  grant,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"

/**
 * Модель тестів періоду «за реєстратором»: підлеглі регістри відомостей і
 * документи, що в них пишуть. Період `Prices` — параметр: зміну періодичності
 * перевіряє окремий файл, бо план не стає, доки є роль входу рантайму.
 */

export const PRICES: MetadataRef = {
  kind: "InformationRegister",
  name: "Prices",
}
export const NEWEST: MetadataRef = {
  kind: "InformationRegister",
  name: "Newest",
}
/**
 * Документи й мітки їхніх видів. За `"C"` велика літера раніша за малу, за
 * мовою бази — навпаки, тож порядок міток відрізняє одну колляцію від іншої.
 */
export const LABELS = { Quote: "quote", Recall: "Recall" } as const
export type Kind = keyof typeof LABELS
export const KINDS = Object.keys(LABELS) as Kind[]
/** Нескоуплений документ нескоупленого регістра: скоупи мусять збігатися. */
export const NOTICE = "Notice"
export const document = (
  name: Kind | typeof NOTICE | typeof TARIFF
): MetadataRef => ({
  kind: "Document",
  name,
})
export const WRITER = uuid(99401)
export const NOTICE_WRITER = uuid(99402)
/** Проводить документи, але регістра `Prices` не читає. */
export const BLIND_WRITER = uuid(99405)
export const INDEXER = uuid(99406)
const ACTIONS = ["read", "create", "update", "post", "unpost"]

const field = (n: number, name: string) => ({
  id: uuid(n),
  name,
  physicalName: name,
  type: "Integer",
})

export const REGION_PRICES: MetadataRef = {
  kind: "InformationRegister",
  name: "RegionPrices",
}
/** Документ, чий рух несе вимір обсягу права. */
export const TARIFF = "Tariff"
const REGION: MetadataRef = { kind: "Catalog", name: "Region" }
export const REGION_WRITER = uuid(99403)
/** Читає `RegionPrices` лише за членством у регіоні. */
export const REGION_NARROW = uuid(99404)

const regionField = (n: number) => ({
  id: uuid(n),
  name: "region",
  physicalName: "region_id",
  type: "Ref",
  ref: REGION,
})

export const pricesLayer = (periodicity = "Recorder"): Layer => {
  const register = (
    n: number,
    { name }: MetadataRef,
    table: string,
    rest: object
  ) => ({
    [`information-registers/${name}/${name}.meta.json`]: {
      id: uuid(n),
      kind: "InformationRegister",
      name,
      physicalName: table,
      kindLabel: table,
      periodicity: "Recorder",
      writeMode: "RecorderSubordinate",
      resources: [field(n + 2, "amount")],
      ...rest,
    },
  })
  const recorder = (n: number, name: Kind) => ({
    [`documents/${name}/${name}.meta.json`]: {
      id: uuid(n),
      kind: "Document",
      name,
      physicalName: name.toLowerCase(),
      kindLabel: LABELS[name],
      scope: "org",
      numbering: { autonumber: false },
      attributes: [
        field(n + 1, "item"),
        field(n + 2, "other"),
        field(n + 3, "amount"),
      ],
      registerMovements: [PRICES],
      posting: {
        // Два рухи одного документа: однакові `item` і `other` — той самий ключ
        movements: ["item", "other"].map((source) => ({
          register: PRICES,
          source: "document",
          fields: { item: `doc.${source}`, amount: "doc.amount" },
        })),
      },
    },
  })
  return {
    ...register(99410, PRICES, "prices", {
      periodicity,
      scope: "org",
      recorderTypes: KINDS.map(document),
      dimensions: [field(99411, "item")],
    }),
    ...register(99460, REGION_PRICES, "region_prices", {
      scope: "org",
      access: [{ attribute: "region", dimension: "region" }],
      recorderTypes: [document(TARIFF)],
      dimensions: [regionField(99461)],
    }),
    [`documents/${TARIFF}/${TARIFF}.meta.json`]: {
      id: uuid(99470),
      kind: "Document",
      name: TARIFF,
      physicalName: "tariff",
      kindLabel: "tariff",
      scope: "org",
      numbering: { autonumber: false },
      attributes: [regionField(99471), field(99472, "amount")],
      registerMovements: [REGION_PRICES],
      posting: {
        movements: [
          {
            register: REGION_PRICES,
            source: "document",
            fields: { region: "doc.region", amount: "doc.amount" },
          },
        ],
      },
    },
    [ROLE_FILE("RegionPriceWriter")]: role(
      REGION_WRITER,
      "RegionPriceWriter",
      { scopeKind: "org" },
      {
        grants: [
          grant([document(TARIFF)], ACTIONS, "any"),
          grant([REGION, REGION_PRICES], ["read"], "any"),
        ],
      }
    ),
    [ROLE_FILE("RegionPriceReader")]: role(
      REGION_NARROW,
      "RegionPriceReader",
      { scopeKind: "org" },
      { grants: [grant([REGION_PRICES], ["read"], { dimension: "region" })] }
    ),
    // Без скоупу й вимірів: увесь регістр — один ключ
    ...register(99420, NEWEST, "newest", {
      scope: "none",
      recorderTypes: [document(NOTICE)],
    }),
    [`documents/${NOTICE}/${NOTICE}.meta.json`]: {
      id: uuid(99450),
      kind: "Document",
      name: NOTICE,
      physicalName: "notice",
      kindLabel: "notice",
      scope: "none",
      numbering: { autonumber: false },
      attributes: [field(99451, "amount")],
      registerMovements: [NEWEST],
      posting: {
        movements: [
          {
            register: NEWEST,
            source: "document",
            fields: { amount: "doc.amount" },
          },
        ],
      },
    },
    [ROLE_FILE("NoticeWriter")]: role(NOTICE_WRITER, "NoticeWriter", "global", {
      grants: [grant([document(NOTICE)], ACTIONS, "any")],
    }),
    ...recorder(99430, "Quote"),
    ...recorder(99440, "Recall"),
    [ROLE_FILE("BlindWriter")]: role(
      BLIND_WRITER,
      "BlindWriter",
      { scopeKind: "org" },
      { grants: [grant(KINDS.map(document), ACTIONS, "any")] }
    ),
    [ROLE_FILE("PriceWriter")]: role(
      WRITER,
      "PriceWriter",
      { scopeKind: "org" },
      {
        grants: [
          grant(KINDS.map(document), ACTIONS, "any"),
          grant([PRICES], ["read"], "any"),
        ],
      }
    ),
  }
}

/** Документ, чий запит рухів читає ціну до себе й пише збільшену. */
export const INDEXATION = "Indexation"

export const indexationLayer = (): Layer => ({
  "information-registers/Prices/Prices.meta.json": {
    recorderTypes: [...KINDS, INDEXATION].map((name) => ({
      kind: "Document",
      name,
    })),
  },
  [`documents/${INDEXATION}/${INDEXATION}.meta.json`]: {
    id: uuid(99480),
    kind: "Document",
    name: INDEXATION,
    physicalName: "indexation",
    kindLabel: "indexation",
    scope: "org",
    numbering: { autonumber: false },
    attributes: [field(99481, "item"), field(99482, "percent")],
    registerMovements: [PRICES],
    posting: { movements: [] },
  },
  [ROLE_FILE("PriceIndexer")]: role(
    INDEXER,
    "PriceIndexer",
    { scopeKind: "org" },
    {
      grants: [grant([{ kind: "Document", name: INDEXATION }], ACTIONS, "any")],
    }
  ),
})
/** Зріз регістра з обрізаним періодом межі за документом не має. */
export const indexationSql = (periodicity = "Recorder"): [string, string] => [
  `documents/${INDEXATION}/${INDEXATION}.sql`,
  `-- @movements Prices
SELECT d.date, d.item, r.amount + r.amount * d.percent / 100
FROM public.indexation d
CROSS JOIN LATERAL (
  SELECT s.amount
  FROM public.prices_slice_last(d.date${periodicity === "Recorder" ? ", 'indexation', d.id" : ""}) s
  WHERE s.org_id = d.org_id AND s.item = d.item
  LIMIT 1
) r
WHERE d.id = p_document_id
ORDER BY d.item
-- @end
`,
]
