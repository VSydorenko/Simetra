import type { ConditionTree } from "../runtime/read"
import { FORM_IDENTIFIED_TYPES, type FormElement } from "../schemas/form"
import type { MetadataRef } from "../schemas/metadata-ref"
import type { Presentation } from "../schemas/presentation"
import type { VisibleWhen } from "../schemas/visible-when"
import type {
  FoundElementReference,
  FoundReference,
  IdentifiedElement,
  ReferenceRole,
} from "./standard"

/**
 * Факти подання об'єкта (спека UI-1 §5.1) — один власник для всіх видів з
 * фактом реєстру `presentation`: перелік елементів з `id`, посилання на
 * об'єкти й на реквізити за іменем, повтор `field`. Види лише підключають їх.
 */

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const records = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter(isRecord) : []

// Сирий JSON не має меж схеми: глибину обмежено, щоб ворожий файл не
// зациклив обхід до того, як стадія 1 відхилить його за схемою.
const WALK_DEPTH_MAX = 32

/**
 * Елементи з власним `id` у сирому поданні: елементи форми й внесків за
 * переліком типів зі схеми, команди інтерфейсу, стандартні варіанти списку.
 * Працює на файлі, що ще не пройшов схему, тож кожен крок захищений.
 */
export function presentationIdentifiedElements(
  obj: unknown
): IdentifiedElement[] {
  const presentation = isRecord(obj) ? obj.presentation : undefined
  if (!isRecord(presentation)) return []
  const found: IdentifiedElement[] = []
  const walk = (list: unknown, base: string, depth: number) => {
    if (!Array.isArray(list) || depth > WALK_DEPTH_MAX) return
    list.forEach((element: unknown, index) => {
      if (!isRecord(element)) return
      const pointer = `${base}/${index}`
      if (
        typeof element.type === "string" &&
        FORM_IDENTIFIED_TYPES.has(element.type)
      ) {
        found.push({ pointer, element })
      }
      walk(element.children, `${pointer}/children`, depth + 1)
    })
  }
  const form = presentation.form
  if (isRecord(form)) walk(form.elements, "/presentation/form/elements", 1)
  records(presentation.contributions).forEach((contribution, index) => {
    const element = contribution.element
    if (
      isRecord(element) &&
      typeof element.type === "string" &&
      FORM_IDENTIFIED_TYPES.has(element.type)
    ) {
      found.push({
        pointer: `/presentation/contributions/${index}/element`,
        element,
      })
    }
  })
  const list = presentation.list
  if (isRecord(list) && Array.isArray(list.variants)) {
    records(list.variants).forEach((element, index) => {
      found.push({ pointer: `/presentation/list/variants/${index}`, element })
    })
  }
  records(presentation.commands).forEach((element, index) => {
    // Запис `standard` власного id не має (ADR-0174): ні вимоги, ні `fix`.
    if (element.standard !== undefined) return
    found.push({ pointer: `/presentation/commands/${index}`, element })
  })
  return found
}

const BASE = "/presentation"

/** Elements of the form and the contributions in document order, each with its JSON pointer. */
export function formElements(
  presentation: Presentation
): { element: FormElement; pointer: string }[] {
  const found: { element: FormElement; pointer: string }[] = []
  const walk = (list: readonly FormElement[], base: string) => {
    list.forEach((element, index) => {
      const pointer = `${base}/${index}`
      found.push({ element, pointer })
      if ("children" in element) walk(element.children, `${pointer}/children`)
    })
  }
  walk(presentation.form?.elements ?? [], `${BASE}/form/elements`)
  presentation.contributions?.forEach((contribution, index) => {
    found.push({
      element: contribution.element,
      pointer: `${BASE}/contributions/${index}/element`,
    })
  })
  return found
}

/** Leaves of a condition tree in document order, each with its JSON pointer under `pointer`. */
export function conditionLeaves<L extends { attribute: string }>(
  tree: ConditionTree<L>,
  pointer: string
): { leaf: L; pointer: string }[] {
  if ("and" in tree) {
    return tree.and.flatMap((child, i) =>
      conditionLeaves(child, `${pointer}/and/${i}`)
    )
  }
  if ("or" in tree) {
    return tree.or.flatMap((child, i) =>
      conditionLeaves(child, `${pointer}/or/${i}`)
    )
  }
  if ("not" in tree) return conditionLeaves(tree.not, `${pointer}/not`)
  return [{ leaf: tree, pointer }]
}

/** Посилання подання на об'єкти: `relatedList`, `report` і `component` у формі й внесках. */
export function presentationReferences(obj: unknown): FoundReference[] {
  const presentation = (obj as { presentation?: Presentation }).presentation
  if (presentation === undefined) return []
  const ref = (
    pointer: string,
    target: MetadataRef,
    role: ReferenceRole
  ): FoundReference => ({
    pointer,
    ref: target,
    role,
    pair: false,
    polymorphic: false,
  })
  return formElements(presentation).flatMap(({ element, pointer }) => {
    if (element.type === "relatedList") {
      return [
        ref(`${pointer}/object`, element.object, "presentation.relatedObject"),
      ]
    }
    if (element.type === "report") {
      return [ref(`${pointer}/report`, element.report, "presentation.report")]
    }
    if (element.type === "component") {
      return [
        ref(
          `${pointer}/component`,
          { kind: "InterfaceComponent", name: element.component },
          "presentation.component"
        ),
      ]
    }
    return []
  })
}

/**
 * Посилання подання на реквізити й ТЧ за логічним іменем. Усі `required`:
 * правила, що володіло б полем, у подання немає (спека UI-1 §5.2, «посилання»).
 * Елемент `column` бере контекст ТЧ зі свого батька `table`; `relatedList`
 * називає реквізит у своєму об'єкті.
 */
export function presentationElementReferences(
  obj: unknown
): FoundElementReference[] {
  const presentation = (obj as { presentation?: Presentation }).presentation
  if (presentation === undefined) return []
  const found: FoundElementReference[] = []
  const own = (
    pointer: string,
    name: string,
    role: ReferenceRole,
    extra: Partial<FoundElementReference> = {}
  ) => {
    found.push({ pointer, name, role, required: true, model: true, ...extra })
  }
  const condition = (tree: VisibleWhen | undefined, pointer: string) => {
    if (tree === undefined) return
    for (const { leaf, pointer: at } of conditionLeaves(tree, pointer)) {
      own(`${at}/attribute`, leaf.attribute, "presentation.visibleWhen")
    }
  }

  const walk = (
    list: readonly FormElement[],
    base: string,
    section: string | undefined
  ) => {
    list.forEach((element, index) => {
      visit(element, `${base}/${index}`, section)
    })
  }
  const visit = (
    element: FormElement,
    pointer: string,
    section: string | undefined
  ) => {
    condition(element.visibleWhen, `${pointer}/visibleWhen`)
    switch (element.type) {
      case "field":
        own(`${pointer}/attribute`, element.attribute, "presentation.field")
        break
      case "table":
        own(`${pointer}/section`, element.section, "presentation.table", {
          of: "tabularSection",
        })
        walk(element.children, `${pointer}/children`, element.section)
        break
      case "column":
        // Колонка поза `table` недосяжна за таблицею вкладеності.
        if (section !== undefined) {
          own(
            `${pointer}/attribute`,
            element.attribute,
            "presentation.column",
            { section }
          )
        }
        break
      case "relatedList":
        own(
          `${pointer}/attribute`,
          element.attribute,
          "presentation.relatedAttribute",
          { owner: element.object }
        )
        break
      case "report": {
        // Звіт таблиці не має: імена беруться з його колекцій.
        const named = (
          key: "field" | "variant",
          name: string,
          role: ReferenceRole
        ) =>
          found.push({
            ...{ pointer: `${pointer}/${key}`, name, role },
            owner: element.report,
            among: {
              collections: [`${key}s`],
              unknown: "report.name-unknown",
            },
          })
        named("field", element.field, "presentation.reportField")
        if (element.variant !== undefined)
          named("variant", element.variant, "presentation.reportVariant")
        break
      }
      case "group":
      case "tabs":
      case "tab":
        walk(element.children, `${pointer}/children`, undefined)
        break
      // Ні імені реквізиту, ні дітей; об'єкт `component` — посилання
      // `presentationReferences`.
      case "slot":
      case "component":
      case "text":
        break
      default: {
        // Новий тип елемента (контейнер у FORM_NESTING теж) не пройде мимо обходу мовчки.
        const unhandled: never = element
        return unhandled
      }
    }
  }
  const rootBase = `${BASE}/form/elements`
  walk(presentation.form?.elements ?? [], rootBase, undefined)
  presentation.contributions?.forEach((contribution, index) => {
    visit(
      contribution.element,
      `${BASE}/contributions/${index}/element`,
      undefined
    )
  })

  const listBody = (
    body: {
      columns?: readonly string[]
      sort?: readonly { attribute: string }[]
      groupBy?: string
    },
    base: string
  ) => {
    body.columns?.forEach((name, i) => {
      own(`${base}/columns/${i}`, name, "presentation.listColumn")
    })
    body.sort?.forEach((entry, i) => {
      own(`${base}/sort/${i}/attribute`, entry.attribute, "presentation.sort")
    })
    if (body.groupBy !== undefined) {
      own(`${base}/groupBy`, body.groupBy, "presentation.groupBy")
    }
  }
  // `action` називає лише кастомну дію: невідоме ім'я — помилка стадії 2.
  // `requires` приймає й стандартну дію виду, тож `required` немає: невідоме
  // ім'я звітує перевірка інтерфейсу компілятора.
  presentation.commands?.forEach((command, index) => {
    const at = `${BASE}/commands/${index}`
    if (command.action !== undefined) {
      found.push({
        pointer: `${at}/action`,
        name: command.action,
        role: "presentation.commandAction",
        of: "customAction",
        required: true,
      })
    }
    if (command.requires !== undefined) {
      found.push({
        pointer: `${at}/requires`,
        name: command.requires,
        role: "presentation.commandRequires",
        of: "customAction",
      })
    }
  })
  const list = presentation.list
  if (list !== undefined) {
    const at = `${BASE}/list`
    listBody(list, at)
    list.filterFields?.forEach((name, i) => {
      own(`${at}/filterFields/${i}`, name, "presentation.filterField")
    })
    list.variants?.forEach((variant, i) => {
      listBody(variant, `${at}/variants/${i}`)
      condition(variant.filter, `${at}/variants/${i}/filter`)
    })
  }
  return found
}

/**
 * Повтор `field` одного реквізиту, `table` однієї ТЧ у формі й `column` однієї
 * колонки в одній `table` (спека UI-1 §5.2): адреса елемента в шарі — id елемента моделі, тож дубль
 * зробив би її неоднозначною. Повертає pointer на `attribute` кожного повтору
 * (другого й далі) і перший pointer, на який посилається діагностика.
 */
export function presentationDuplicateElements(obj: unknown): {
  pointer: string
  attribute: string
  first: string
  element: "field" | "column" | "table"
}[] {
  const presentation = (obj as { presentation?: Presentation }).presentation
  if (presentation === undefined) return []
  const duplicates: ReturnType<typeof presentationDuplicateElements> = []
  const seen =
    (scope: Map<string, string>, kind: "field" | "column" | "table") =>
    (pointer: string, attribute: string) => {
      const first = scope.get(attribute)
      if (first === undefined) scope.set(attribute, pointer)
      else duplicates.push({ pointer, attribute, first, element: kind })
    }
  const fields = seen(new Map(), "field")
  const tables = seen(new Map(), "table")
  const walk = (list: readonly FormElement[], base: string) => {
    list.forEach((element, index) => {
      const pointer = `${base}/${index}`
      if (element.type === "field") {
        fields(`${pointer}/attribute`, element.attribute)
      } else if (element.type === "table") {
        tables(`${pointer}/section`, element.section)
        const columns = seen(new Map(), "column")
        element.children.forEach((child, i) => {
          if (child.type === "column") {
            columns(`${pointer}/children/${i}/attribute`, child.attribute)
          }
        })
      } else if ("children" in element) {
        walk(element.children, `${pointer}/children`)
      }
    })
  }
  walk(presentation.form?.elements ?? [], `${BASE}/form/elements`)
  presentation.contributions?.forEach((contribution, index) => {
    if (contribution.element.type === "field") {
      fields(
        `${BASE}/contributions/${index}/element/attribute`,
        contribution.element.attribute
      )
    }
  })
  return duplicates
}
