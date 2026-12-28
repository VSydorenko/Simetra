import { postAction, recordActions, unpostAction } from "./actions"
import { documentSchema, type Document } from "../schemas/document"
import { NUMBERING_DEFAULTS } from "../schemas/numerator"
import {
  presentationElementReferences,
  presentationIdentifiedElements,
  presentationReferences,
} from "./presentation"
import {
  authorColumns,
  deletionMarkColumn,
  keyColumn,
  keyOrderOf,
  numberingType,
  ownNumbering,
  objectFieldReferences,
  postedColumns,
  refListReferences,
  serviceDateColumns,
  tabularRowColumns,
  versionColumn,
  type FoundReference,
  type EffectiveNumbering,
  type KindDefinition,
  type NumberingAssignment,
  type StandardColumnDef,
  choiceReferences,
  customActionReferences,
  objectEventReferences,
  numeratorReferences,
  accessDimensionReferences,
  accessReferences,
  basedOnReferences,
  bindingReferences,
  ownershipReferences,
} from "./standard"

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
    keyColumn(false),
    {
      logicalName: "number",
      physicalName: "number",
      type: numberingType(settings.type, settings.length),
      notNull: false,
      // Індексу за номером на таблиці шапки немає: унікальність тримає реєстр
      // номерів (`simetra.numbers`), а унікальний індекс шапки блокував би
      // вставку рядків ТЧ (`docs/architecture/numbering.md` «Лічильник і реєстр
      // номерів»). Пошук за номером без власного індексу — так задумано.
      identifier: true,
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
    {
      logicalName: "posted",
      physicalName: "posted",
      type: { type: "Boolean" },
      notNull: true,
      default: "false",
      title: { uk: "Проведений", en: "Posted" },
    },
    ...postedColumns(),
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
  saveMode: "explicit",
  presentation: true,
  defaultIcon: "file-text",
  identifiedElements: presentationIdentifiedElements,
  search: true,
  mainAttribute: () => "number",
  writePattern: "server",
  conditionalPublicRead: false,
  commandKernel: () => "object",
  listOrder: { column: "date", direction: "desc" },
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
  numberingDateColumn: "date",
  tabularSectionColumns: () => tabularRowColumns(false),
  elementReferences: (obj) => [
    ...presentationElementReferences(obj),
    ...objectEventReferences(obj as Document),
    ...customActionReferences(obj as Document),
    ...choiceReferences(obj as Document),
    ...ownershipReferences(obj as Document, standardColumns(obj, undefined)),
    ...bindingReferences(obj as Document, standardColumns(obj, undefined)),
    ...accessReferences(obj as Document, standardColumns(obj, undefined)),
  ],
  projectReferences: (obj) => accessDimensionReferences(obj as Document),
  references(obj) {
    const document = obj as Document
    return [
      ...objectFieldReferences(document),
      ...presentationReferences(obj),
      ...basedOnReferences(document),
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
