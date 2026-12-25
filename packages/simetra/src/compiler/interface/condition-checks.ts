import {
  CommandFailure,
  FILTER_OPERATORS,
  ORDER_BY_MAX,
  attributeGroupable,
  compareRows,
  compileFilter,
  conditionLeaves,
  fieldInfoOf,
  filterOperatorAllowed,
  formElements,
  type CommandError,
  type FieldDescriptor,
  type FieldInfo,
  type Filter,
  type FilterCondition,
  type FilterCollator,
  type ListDeclaration,
  type Presentation,
  type RuntimeObject,
} from "simetra/model"
import type { SourceObject } from "../compile"
import { diagnostic, type Diagnostic } from "../diagnostics"

// Умови, типове сортування й групування (спека UI-1 §5.2). Судять ті самі
// функції T0, що й клієнт із сервером: власних правил про оператор, літерал,
// лінивість і порядок тут немає, тож оголошення, яке пройшло компіляцію,
// читання не відхилить. Дескриптор поля читає лише текст діагностики.

type Sort = NonNullable<ListDeclaration["sort"]>
type ListBody = Pick<ListDeclaration, "sort" | "groupBy">

/** Відмова обчислювача чи компаратора; інший виняток — дефект, а не вхід. */
function refusalOf(judge: () => unknown): CommandError | undefined {
  try {
    judge()
    return undefined
  } catch (error) {
    if (error instanceof CommandFailure) return error.error
    throw error
  }
}

// Ім'я розв'язала стадія 2, тож невідоме поле тут — розрив між нею й
// каталогом: мовчки пропустити його означало б відмову під час читання.
function fieldOf(fields: FieldInfo, name: string): FieldDescriptor {
  const field = fields.get(name)
  if (field === undefined) {
    throw new Error(`internal: field ${name} is not in the catalog entry`)
  }
  return field
}

const typeOf = (field: FieldDescriptor): string =>
  field.attribute?.array === true ? `${field.type}[]` : field.type

/** Яку форму літерала радить підказка. */
function valueForm(field: FieldDescriptor): Record<string, string> {
  const { attribute } = field
  if (attribute?.enumValues !== undefined) {
    return {
      form: "enum",
      values: attribute.enumValues.map((v) => v.name).join(", "),
    }
  }
  return attribute?.pair === undefined ? {} : { form: "pair" }
}

/** Відмови листів дерева тим самим суддею, що й читання. */
export function conditionProblems(
  object: SourceObject,
  fields: FieldInfo,
  collator: FilterCollator,
  tree: Filter,
  pointer: string
): Diagnostic[] {
  // Кожен лист судиться як власна умова: форму й межі дерева вже перевірила
  // схема, тож видно кожен хибний лист, а не лише перший.
  return conditionLeaves<FilterCondition>(tree, pointer).flatMap(
    ({ leaf, pointer: at }) => {
      // Обчислювач розбирає лист суворою схемою, тож дістає лише поля контракту.
      const { attribute, op, value } = leaf
      const refusal = refusalOf(() =>
        compileFilter({ attribute, op, value }, fields, collator)
      )
      if (refusal === undefined) return []
      const field = fieldOf(fields, leaf.attribute)
      const params = {
        kind: object.kind,
        object: object.name,
        attribute: leaf.attribute,
        type: typeOf(field),
      }
      // `where.value.0` → `…/value/0`.
      const path = refusal.path!.split(".").slice(1)
      const found = `${at}/${path.join("/")}`
      switch (path[0]) {
        case "attribute":
          if (refusal.reason !== "lazy") break
          return [
            diagnostic("interface.condition-lazy", object.file, found, params),
          ]
        case "op":
          return [
            diagnostic("interface.condition-operator", object.file, found, {
              ...params,
              op: leaf.op,
              reason: refusal.reason!,
              operators: FILTER_OPERATORS.filter((op) =>
                filterOperatorAllowed(field.attribute ?? field, op)
              ).join(", "),
            }),
          ]
        case "value":
          return [
            diagnostic("interface.condition-value", object.file, found, {
              ...params,
              ...valueForm(field),
            }),
          ]
      }
      throw new Error(`internal: unexpected refusal at ${refusal.path}`)
    }
  )
}

// Порядок судиться списком цілком: місце ключа й кількість реквізитів — теж
// відмови читання. Звітується перша, як у читання.
function sortProblems(
  object: SourceObject,
  entry: RuntimeObject,
  fields: FieldInfo,
  collator: FilterCollator,
  sort: Sort,
  pointer: string
): Diagnostic[] {
  const refusal = refusalOf(() =>
    compareRows(sort, fields, entry.keyName, collator)
  )
  if (refusal === undefined) return []
  const names = { kind: object.kind, object: object.name }
  const [, index, part] = refusal.path!.split(".")
  if (index === undefined) {
    return [
      diagnostic("interface.sort-field", object.file, pointer, {
        ...names,
        reason: "too-many",
        max: ORDER_BY_MAX,
      }),
    ]
  }
  const { attribute } = sort[Number(index)]!
  return [
    diagnostic(
      "interface.sort-field",
      object.file,
      `${pointer}/${index}/attribute`,
      {
        ...names,
        attribute,
        type: typeOf(fieldOf(fields, attribute)),
        // Без `.attribute` у шляху компаратор відмовляє лише місцю ключа.
        reason: part === undefined ? "key-not-last" : refusal.reason!,
      }
    ),
  ]
}

// Правило групування — предикат T0, той самий, що в читання: оголошене
// групування не може розійтися з тим, що прийме сервер.
function groupProblems(
  object: SourceObject,
  fields: FieldInfo,
  name: string,
  pointer: string
): Diagnostic[] {
  const field = fieldOf(fields, name)
  if (attributeGroupable(field.attribute)) return []
  return [
    diagnostic("interface.group-field", object.file, pointer, {
      kind: object.kind,
      object: object.name,
      attribute: name,
      type: typeOf(field),
    }),
  ]
}

/** Діагностики `visibleWhen`, фільтрів варіантів, сортування й групування. */
export function conditionDiagnostics(
  object: SourceObject,
  entry: RuntimeObject | undefined,
  collator: FilterCollator
): Diagnostic[] {
  const presentation = (object.data as { presentation?: Presentation })
    .presentation
  // Без запису каталогу об'єкт не йде до клієнта: полів судити нема з чим.
  if (presentation === undefined || entry === undefined) return []
  const fields = fieldInfoOf(entry)
  const found = formElements(presentation).flatMap(({ element, pointer }) =>
    element.visibleWhen === undefined
      ? []
      : conditionProblems(
          object,
          fields,
          collator,
          element.visibleWhen,
          `${pointer}/visibleWhen`
        )
  )

  const listBody = (body: ListBody, at: string) => {
    if (body.sort !== undefined) {
      found.push(
        ...sortProblems(
          object,
          entry,
          fields,
          collator,
          body.sort,
          `${at}/sort`
        )
      )
    }
    if (body.groupBy !== undefined) {
      found.push(
        ...groupProblems(object, fields, body.groupBy, `${at}/groupBy`)
      )
    }
  }
  const { list } = presentation
  if (list === undefined) return found
  listBody(list, "/presentation/list")
  list.variants?.forEach((variant, i) => {
    const at = `/presentation/list/variants/${i}`
    listBody(variant, at)
    if (variant.filter !== undefined) {
      found.push(
        ...conditionProblems(
          object,
          fields,
          collator,
          variant.filter,
          `${at}/filter`
        )
      )
    }
  })
  return found
}
