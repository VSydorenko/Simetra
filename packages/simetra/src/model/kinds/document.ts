import { postAction, recordActions, unpostAction } from "./actions"
import type { PeriodUnit } from "../physical/period"
import { documentSchema, type Document } from "../schemas/document"
import {
  NUMBERING_DEFAULTS,
  type NumberPeriodicity,
} from "../schemas/numerator"
import {
  authorColumns,
  deletionMarkColumn,
  keyColumn,
  keyOrderOf,
  numberingType,
  ownNumbering,
  objectFieldReferences,
  refListReferences,
  serviceDateColumns,
  tabularRowColumns,
  versionColumn,
  type FoundReference,
  type EffectiveNumbering,
  type KindDefinition,
  type NumberingAssignment,
  type StandardColumnDef,
  customActionReferences,
  numeratorReferences,
  accessDimensionReferences,
  accessReferences,
  bindingReferences,
  ownershipReferences,
} from "./standard"

const periodUnits = {
  Year: "year",
  Quarter: "quarter",
  Month: "month",
  Day: "day",
} as const satisfies Record<Exclude<NumberPeriodicity, "None">, PeriodUnit>

function numbering(obj: unknown): NumberingAssignment {
  const document = obj as Document
  return document.numerator === undefined
    ? {
        form: "own",
        settings: ownNumbering(document.numbering, NUMBERING_DEFAULTS.Document),
      }
    : { form: "shared", ref: document.numerator }
}

function standardColumns(
  obj: unknown,
  effective: EffectiveNumbering | undefined
): StandardColumnDef[] {
  const document = obj as Document
  // Без ефективного нумератора колонки читають лише імена: тоді — власні
  // налаштування об'єкта.
  const settings =
    effective ?? ownNumbering(document.numbering, NUMBERING_DEFAULTS.Document)
  return [
    // Серверний патерн: ключ призначає база.
    keyColumn(true),
    {
      logicalName: "number",
      physicalName: "number",
      type: numberingType(settings.type, settings.length),
      notNull: false,
      // Окремого індексу немає: UNIQUE нумерації веде пошук за номером у межах
      // періоду (він починається з `number_period`). Глобального пошуку за
      // одним номером індекс не обслуговує — так задумано.
      title: { uk: "Номер", en: "Number" },
    },
    {
      logicalName: "date",
      physicalName: "date",
      type: { type: "DateTime" },
      notNull: true,
      indexed: true,
      title: { uk: "Дата", en: "Date" },
    },
    ...(settings.periodicity === "None"
      ? []
      : [
          {
            logicalName: "numberPeriod",
            physicalName: "number_period",
            type: { type: "Date" as const },
            notNull: true,
            // Номер унікальний у межах періоду, а період рахує база, щоб
            // жоден клієнт не міг його розійтися з датою.
            generated: {
              truncate: {
                column: "date",
                unit: periodUnits[settings.periodicity],
              },
            },
            title: { uk: "Період номера", en: "Number period" },
          },
        ]),
    {
      logicalName: "posted",
      physicalName: "posted",
      type: { type: "Boolean" },
      notNull: true,
      default: "false",
      title: { uk: "Проведений", en: "Posted" },
    },
    deletionMarkColumn(),
    versionColumn(),
    ...serviceDateColumns(),
    ...(document.trackAuthor ? authorColumns() : []),
  ]
}

function postingReferences(document: Document): FoundReference[] {
  if (document.posting === undefined) return []
  return [
    ...document.posting.movements.map((movement, index) => ({
      pointer: `/posting/movements/${index}/register`,
      ref: movement.register,
      role: "posting.register" as const,
      pair: false,
      polymorphic: false,
    })),
  ]
}

export const documentKind: KindDefinition = {
  kind: "Document",
  dir: "documents",
  schema: documentSchema,
  keyOrder: keyOrderOf(documentSchema),
  referenceable: true,
  compositeIndexes: true,
  search: { defaultFields: () => ["number"] },
  writePattern: "server",
  actions: () => [
    ...recordActions(documentKind.tabularSectionColumns !== undefined),
    postAction,
    unpostAction,
  ],
  rightsExtents: ["any", "own", "dimension"],
  rightsBinding: true,
  sqlModule: "closed",
  materializes: "table",
  rowLevelSecurity: "enabled",
  authorTracking: true,
  scope: "required",
  declared: false,
  kindLabel: true,
  requiredOnPost: true,
  columnFields: ["attributes"],
  idElementFields: ["customActions"],
  valueElements: false,
  standardColumns,
  numbering,
  numberingColumn: "number",
  numberingPeriodColumn: "numberPeriod",
  numberingDateColumn: "date",
  tabularSectionColumns: () => tabularRowColumns(true),
  elementReferences: (obj) => [
    ...customActionReferences(obj as Document),
    ...ownershipReferences(obj as Document, standardColumns(obj, undefined)),
    ...bindingReferences(obj as Document, standardColumns(obj, undefined)),
    ...accessReferences(obj as Document, standardColumns(obj, undefined)),
  ],
  projectReferences: (obj) => accessDimensionReferences(obj as Document),
  references(obj) {
    const document = obj as Document
    return [
      ...objectFieldReferences(document),
      ...numeratorReferences(document),
      ...refListReferences(
        document.registerMovements,
        "/registerMovements",
        "document.registerMovement",
        false
      ),
      ...postingReferences(document),
    ]
  },
}
