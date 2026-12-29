import { parseExpression, walkExpr } from "../posting"
import {
  REPORT_STANDARD_FIELDS,
  reportNodeFields,
  reportNodePath,
  reportNodes,
  reportWritten,
} from "../runtime/report"
import {
  REPORT_FORMULA_FORMS,
  reportSchema,
  type Report,
} from "../schemas/report"
import { useAction } from "./actions"
import { conditionLeaves } from "./presentation"
import { rightsDeclarationFacts } from "./rights-set"
import {
  keyOrderOf,
  valueTypeReferences,
  type FoundElementReference,
  type FoundFormula,
  type KindDefinition,
  type ReferenceRole,
} from "./standard"

const among = (...collections: string[]) => ({
  collections,
  unknown: "report.name-unknown" as const,
})
const SOURCES = among("sources")
const FIELDS = among("fields")
/** У варіанті поле — оголошене чи стандартне. */
const USED_FIELDS = { ...FIELDS, standard: REPORT_STANDARD_FIELDS }
const MEMBERS = {
  ...among("fields", "measures"),
  standard: REPORT_STANDARD_FIELDS,
}
const MEASURES = among("measures")

function formulas(obj: unknown): FoundFormula[] {
  return (obj as Report).measures.flatMap((measure, index) =>
    "formula" in measure
      ? [
          {
            pointer: `/measures/${index}/formula`,
            text: measure.formula,
            forms: REPORT_FORMULA_FORMS,
          },
        ]
      : []
  )
}

/**
 * Усі імена звіту: власні джерела, поля й показники, виміри й ресурси
 * регістра-джерела. Ім'я регістра без оголошеного джерела не йде: шукати його
 * ніде, а причину називає посилання на саме джерело.
 */
function elementReferences(obj: unknown): FoundElementReference[] {
  const report = obj as Report
  const found: FoundElementReference[] = []
  const add = (
    pointer: string,
    name: string,
    role: ReferenceRole,
    names: FoundElementReference["among"],
    extra: Pick<FoundElementReference, "owner" | "span"> = {}
  ) => {
    found.push({ pointer, name, role, among: names, ...extra })
  }
  const objectOf = (source: string) =>
    report.sources.find((s) => s.name === source)?.object

  /** Вимір і реквізити далі за посиланнями, кожне ім'я на своєму місці. */
  const addPath = (
    pointer: string,
    path: readonly string[],
    owner: NonNullable<ReturnType<typeof objectOf>>
  ) => {
    const [dimension, ...attributes] = path
    // Порожній шлях схема відхиляє.
    if (dimension === undefined) return
    add(
      `${pointer}/0`,
      dimension,
      "report.dimension",
      {
        collections: ["dimensions"],
        scopeCarrier: "refused",
        unknown: "report.field-unknown",
      },
      { owner }
    )
    attributes.forEach((name, i) => {
      found.push({
        pointer: `${pointer}/${i + 1}`,
        name,
        role: "report.targetAttribute",
        model: true,
        required: "report.field-unknown",
        through: path.slice(0, i + 1),
        owner,
      })
    })
  }

  report.fields.forEach((field, index) => {
    // Джерело у звіту одне, тож код його не називає.
    const source = report.sources[0]?.object
    if (field.computed !== undefined && source !== undefined)
      addPath(`/fields/${index}/computed/of`, field.computed.of, source)
    for (const [source, from] of Object.entries(field.from ?? {})) {
      const pointer = `/fields/${index}/from/${source}`
      add(pointer, source, "report.fieldSource", SOURCES)
      const owner = objectOf(source)
      if (owner === undefined) continue
      if (typeof from !== "string") {
        addPath(pointer, from, owner)
        continue
      }
      add(
        pointer,
        from,
        "report.dimension",
        {
          collections: ["dimensions"],
          scopeCarrier: true,
          unknown: "report.field-unknown",
        },
        { owner, span: { start: 0, end: from.length } }
      )
    }
  })
  report.measures.forEach((measure, index) => {
    if ("formula" in measure) return
    const at = `/measures/${index}`
    add(`${at}/source`, measure.source, "report.measureSource", SOURCES)
    const owner = objectOf(measure.source)
    if (owner !== undefined) {
      add(
        `${at}/resource`,
        measure.resource,
        "report.resource",
        among("resources"),
        { owner }
      )
    }
    measure.onlyBy?.forEach((name, i) => {
      add(`${at}/onlyBy/${i}`, name, "report.onlyBy", FIELDS)
    })
  })
  for (const { pointer, text, forms } of formulas(report)) {
    const parsed = parseExpression(text, forms)
    // Формула, що не розбирається, має власну діагностику перевірок звіту.
    if (!parsed.ok) continue
    walkExpr(parsed.expr, (node) => {
      if (node.type !== "name") return
      add(pointer, node.name, "report.formulaMeasure", MEASURES, {
        span: node.nameSpan,
      })
    })
  }
  report.variants.forEach((variant, index) => {
    const at = `/variants/${index}`
    variant.parts.forEach((part, p) => {
      for (const side of ["rows", "cols"] as const) {
        for (const { node, chain } of reportNodes(part[side])) {
          const own = [at, "parts", p, side, ...reportNodePath(node)]
          for (const { field, at: inNode } of reportNodeFields(chain.at(-1)!))
            add(
              [...own, ...inNode].join("/"),
              field,
              "report.group",
              USED_FIELDS
            )
        }
      }
    })
    for (const written of reportWritten(variant)) {
      const own = [at, ...written.at].join("/")
      written.measures?.forEach((name, i) => {
        add(`${own}/measures/${i}`, name, "report.variantMeasure", MEASURES)
      })
      written.filters?.forEach(({ where }, i) => {
        for (const { leaf, pointer } of conditionLeaves(
          where,
          `${own}/filters/${i}/where`
        )) {
          add(`${pointer}/attribute`, leaf.attribute, "report.filter", MEMBERS)
        }
      })
      written.order?.forEach(({ by }, i) => {
        add(`${own}/order/${i}/by`, by, "report.order", MEMBERS)
      })
      written.format?.forEach(({ when }, i) => {
        add(
          `${own}/format/${i}/when/attribute`,
          when.attribute,
          "report.format",
          MEMBERS
        )
      })
    }
    variant.screen?.forEach((name, i) => {
      add(`${at}/screen/${i}`, name, "report.screen", USED_FIELDS)
    })
  })
  return found
}

/**
 * Звіт — вид без сховища (спека звітів §5.1): факти «без таблиці» спільні з
 * деклараціями прав, але скоуп обов'язковий і є мітка виду, за якою тримаються
 * гранти. Дія одна — `use` (§6).
 */
export const reportKind: KindDefinition = {
  ...rightsDeclarationFacts,
  kind: "Report",
  dir: "reports",
  schema: reportSchema,
  keyOrder: keyOrderOf(reportSchema),
  scope: "required",
  actions: () => [useAction],
  // Рядків звіт не має, тож власності й виміру доступу — теж (§6).
  rightsExtents: ["any"],
  report: true,
  kindLabel: true,
  // Елементи без колонок і фізичної мітки: у даних їх називає `id`.
  idElementFields: ["sources", "fields", "measures", "variants"],
  // Без посилання в індексі канонічний знімок не збирається, а перейменування
  // регістра не бачить звіту. Який вид годиться джерелом, судять перевірки
  // звіту.
  references: (obj) => [
    ...(obj as Report).sources.map((source, index) => ({
      pointer: `/sources/${index}/object`,
      ref: source.object,
      role: "report.source" as const,
      pair: false,
      polymorphic: false,
    })),
    ...(obj as Report).fields.flatMap(({ computed }, index) =>
      valueTypeReferences(
        computed?.type ?? {},
        `/fields/${index}/computed/type`,
        { ref: "report.computedRef", allowedType: "report.computedRef" },
        false
      )
    ),
  ],
  elementReferences,
  formulas,
}
