import {
  formElements,
  KIND_REGISTRY,
  parseStandardElementId,
  reportFieldColumns,
  scalarValueRule,
  takesScalarLiteral,
  type FormElement,
  type InterfaceComponent,
  type JsonScalar,
  type Presentation,
  type ReferenceRole,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
} from "simetra/model"
import type { CompiledModel, SourceObject } from "../compile"
import { diagnostic, toPointer, type Diagnostic } from "../diagnostics"
import { objectEntity } from "../entity-fields"
import { objectTarget } from "../reference-targets"
import { personAttributes, personRowAttributes } from "./person-attributes"
import { present } from "../present"
import {
  dimensionsOf,
  isUnreadRegister,
  type IncomingReference,
} from "./related-lists"

// Перевірки форми (спека UI-1 §5.2). Модель тут уже без помилок: посилання
// розв'язала стадія 2, і імена вдруге ніхто не шукає.

/**
 * Реквізити, які мусить дати людина, без поля в оголошеній формі чи без
 * колонки в таблиці своєї ТЧ, і ті, чиє поле чи колонка лише для читання.
 */
function requiredDiagnostics(
  model: CompiledModel,
  object: SourceObject,
  entry: RuntimeObject,
  elements: readonly { element: FormElement; pointer: string }[]
): Diagnostic[] {
  const target = (at: string, role: ReferenceRole) =>
    objectTarget(object, at, role, model.references)
  const { elements: declared, standard } = objectEntity(model, object)!
  const paramsOf = (id: string, attribute: RuntimeAttribute) => ({
    kind: object.kind,
    object: object.name,
    attribute: attribute.name,
    // Лише обов'язковий при проведенні: решті відмовить уже створення.
    requiredOn:
      attribute.requiredOnPost && !attribute.required ? "posting" : "create",
    // Дату документа сервер ставить і сам: у тексту своя причина.
    ...(attribute.autotime ? { autotime: "yes" } : {}),
    // Стандартний реквізит `filledByCode` не має; вимогу знімає лише
    // налаштування об'єкта, коли вона від нього.
    ...(parseStandardElementId(id) === undefined
      ? {}
      : {
          builtIn: "yes",
          ...present("setting", standard.get(attribute.name)?.requiredBy),
        }),
  })
  const missing = (
    required: ReadonlyMap<string, RuntimeAttribute>,
    shown: ReadonlySet<string>,
    pointer: string,
    params: Record<string, string> = {}
  ) =>
    [...required]
      .filter(([id]) => !shown.has(id))
      .map(([id, attribute]) =>
        diagnostic("form.required-missing", object.file, pointer, {
          ...paramsOf(id, attribute),
          ...params,
        })
      )
  /** Елемент лише для читання, чийого реквізиту ніхто не заповнить. */
  const unfilled = (
    required: ReadonlyMap<string, RuntimeAttribute>,
    id: string | undefined,
    pointer: string,
    params: Record<string, string> = {}
  ): Diagnostic[] => {
    const attribute = id === undefined ? undefined : required.get(id)
    if (id === undefined || attribute === undefined) return []
    const source = declared.get(id)
    // Сталий ключ запису в метаданих — не порада, хоч літерал він і приймає.
    const literal =
      source !== undefined &&
      source.type !== "Ref" &&
      takesScalarLiteral(source)
    return [
      diagnostic(
        "form.read-only-unfilled",
        object.file,
        `${pointer}/readOnly`,
        {
          ...paramsOf(id, attribute),
          ...(literal ? {} : { literal: "none" }),
          ...params,
        }
      ),
    ]
  }

  const fields = new Set(
    model.references
      .filter(
        (r) => r.from.objectId === object.id && r.role === "presentation.field"
      )
      .map((r) => r.to.id)
  )
  const ofPerson = personAttributes(model, object, entry)
  const header = [
    ...missing(ofPerson, fields, "/presentation/form"),
    ...elements.flatMap(({ element, pointer }) =>
      element.type === "field" && element.readOnly === true
        ? unfilled(
            ofPerson,
            target(`${pointer}/attribute`, "presentation.field"),
            pointer
          )
        : []
    ),
  ]

  const rows = elements.flatMap(({ element, pointer }) => {
    // `table` без колонок показує всі.
    if (element.type !== "table" || element.children.length === 0) return []
    const sectionId = target(`${pointer}/section`, "presentation.table")
    const section = entry.tabularSections.find((s) => s.id === sectionId)
    if (section === undefined) return []
    const columns = element.children.map((column, i) => {
      const at = `${pointer}/children/${i}`
      const id = target(`${at}/attribute`, "presentation.column")
      return { column, at, id }
    })
    const required = personRowAttributes(model, object, section)
    const names = { section: section.name }
    return [
      ...missing(
        required,
        new Set(columns.flatMap(({ id }) => id ?? [])),
        pointer,
        names
      ),
      ...columns.flatMap(({ column, at, id }) =>
        column.type === "column" && column.readOnly === true
          ? unfilled(required, id, at, names)
          : []
      ),
    ]
  })
  return [...header, ...rows]
}

function paramDiagnostics(
  model: CompiledModel,
  object: SourceObject,
  element: Extract<FormElement, { type: "component" }>,
  pointer: string
): Diagnostic[] {
  const target = objectTarget(
    object,
    `${pointer}/component`,
    "presentation.component",
    model.references
  )
  const component = model.objects.find((o) => o.id === target)
  if (component === undefined) return []
  const parameters = (component.data as InterfaceComponent).parameters ?? {}
  const params = element.params ?? {}
  const found: Diagnostic[] = []

  for (const key of Object.keys(params)) {
    if (Object.hasOwn(parameters, key)) continue
    found.push(
      diagnostic(
        "form.component-param-unknown",
        object.file,
        `${pointer}/params${toPointer([key])}`,
        {
          component: component.name,
          param: key,
          declared: Object.keys(parameters).join(", "),
        }
      )
    )
  }

  for (const [name, parameter] of Object.entries(parameters)) {
    const value: JsonScalar = Object.hasOwn(params, name) ? params[name]! : null
    const names = { component: component.name, param: name }
    const literal: Record<string, string> = takesScalarLiteral(parameter)
      ? {}
      : { literal: "none" }
    // `null` — «без значення».
    if (value === null) {
      if (parameter.required && (parameter.defaultValue ?? null) === null) {
        found.push(
          diagnostic(
            "form.component-param-missing",
            object.file,
            `${pointer}/params`,
            { ...names, ...literal, type: parameter.type }
          )
        )
      }
      continue
    }
    const values = enumValuesOf(model, component, name)
    if (
      scalarValueRule(parameter, value) === undefined &&
      (values === undefined || values.includes(String(value)))
    ) {
      continue
    }
    found.push(
      diagnostic(
        "form.component-param-invalid",
        object.file,
        `${pointer}/params/${name}`,
        {
          ...names,
          ...literal,
          type: parameter.type,
          ...(values === undefined ? {} : { values: values.join(", ") }),
        }
      )
    )
  }
  return found
}

/** Імена значень перерахування-цілі параметра; `undefined` — ціль інша. */
function enumValuesOf(
  model: CompiledModel,
  component: SourceObject,
  parameter: string
): string[] | undefined {
  const target = objectTarget(
    component,
    `/parameters/${parameter}/ref`,
    "component.parameterRef",
    model.references
  )
  const object = model.objects.find((o) => o.id === target)
  if (object === undefined || !KIND_REGISTRY[object.kind].valueElements) {
    return undefined
  }
  return (object.data as { values: { name: string }[] }).values.map(
    (v) => v.name
  )
}

/**
 * `relatedList` форми й внесків, чий реквізит чи вимір регістра на об'єкт форми
 * не посилається, і регістр, якого клієнт не читає.
 * Типова форма пропонує вужчий набір (`offered`), а оголосити можна список за
 * кожним одиночним посиланням.
 */
export function relatedListDiagnostics(
  model: CompiledModel,
  object: SourceObject,
  entry: RuntimeObject | undefined,
  incoming: ReadonlyMap<string, readonly IncomingReference[]>,
  { registers = [] }: RuntimeCatalog
): Diagnostic[] {
  const presentation = (object.data as { presentation?: Presentation })
    .presentation
  // Без запису каталогу посилань не вивести: об'єкт не йде до клієнта.
  if (presentation === undefined || entry === undefined) return []
  return formElements(presentation).flatMap(({ element, pointer }) => {
    if (element.type !== "relatedList") return []
    const target = (key: "object" | "attribute") =>
      objectTarget(
        object,
        `${pointer}/${key}`,
        key === "object"
          ? "presentation.relatedObject"
          : "presentation.relatedAttribute",
        model.references
      )
    const source = target("object")
    const attribute = target("attribute")
    const known = new Set(registers.map(({ id }) => id))
    if (isUnreadRegister(model, source, known))
      return [
        diagnostic(
          "form.related-list-register-unread",
          object.file,
          `${pointer}/object`,
          { kind: element.object.kind, name: element.object.name }
        ),
      ]
    const register = registers.find(({ id }) => id === source)
    const fitting =
      register === undefined
        ? (incoming.get(object.id) ?? [])
            .filter((reference) => reference.object === source)
            .map(({ attribute: id, name }) => ({ id, name }))
        : dimensionsOf(register, object)
    if (fitting.some(({ id }) => id === attribute)) return []
    return [
      diagnostic(
        "form.related-list-target",
        object.file,
        `${pointer}/attribute`,
        {
          kind: object.kind,
          object: object.name,
          sourceKind: element.object.kind,
          source: element.object.name,
          attribute: element.attribute,
          attributes: fitting.map(({ name }) => name).join(", "),
          ...(register === undefined ? {} : { register: "yes" }),
        }
      ),
    ]
  })
}

/**
 * `report` форми й внесків, чиє поле закріпити записом форми не можна: у якомусь
 * джерелі воно не посилання на об'єкт форми або має ще й інші види цілі.
 */
export function reportElementDiagnostics(
  model: CompiledModel,
  object: SourceObject,
  { reports = [], registers = [], objects }: RuntimeCatalog
): Diagnostic[] {
  const presentation = (object.data as { presentation?: Presentation })
    .presentation
  if (presentation === undefined) return []
  return formElements(presentation).flatMap(({ element, pointer }) => {
    if (element.type !== "report") return []
    const target = (key: "report" | "field", role: ReferenceRole) =>
      objectTarget(object, `${pointer}/${key}`, role, model.references)
    const report = reports.find(
      ({ id }) => id === target("report", "presentation.report")
    )
    if (report === undefined) return []
    // Колонка поля, а не виміру: значення поля через посилання — реквізит цілі.
    const columns = reportFieldColumns(
      report,
      // Джерело одне до Р4б; регістр і функцію гарантує схема каталогу.
      registers.find(({ id }) => id === report.sources[0]!.register)!,
      objects
    )
    const fitting = report.fields.filter(
      ({ id }) => columns.get(id)?.ref?.object === object.id
    )
    const field = target("field", "presentation.reportField")
    if (fitting.some(({ id }) => id === field)) return []
    return [
      diagnostic("form.report-field-target", object.file, `${pointer}/field`, {
        kind: object.kind,
        object: object.name,
        report: report.name,
        field: element.field,
        fields: fitting.map(({ name }) => name).join(", "),
      }),
    ]
  })
}

/** Діагностики форми й внесків одного об'єкта. */
export function formDiagnostics(
  model: CompiledModel,
  object: SourceObject,
  entry: RuntimeObject | undefined
): Diagnostic[] {
  const presentation = (object.data as { presentation?: Presentation })
    .presentation
  if (presentation === undefined) return []
  const found: Diagnostic[] = []
  const elements = formElements(presentation)
  const names = { kind: object.kind, object: object.name }
  const slots = new Map<string, string>()

  for (const { element, pointer } of elements) {
    if (element.pinned === true && element.visibleWhen !== undefined) {
      found.push(
        diagnostic("form.pinned-conditional", object.file, `${pointer}/pinned`)
      )
    }
    if (element.type === "component") {
      found.push(...paramDiagnostics(model, object, element, pointer))
    }
    if (element.type !== "slot") continue
    const first = slots.get(element.key)
    if (first === undefined) {
      slots.set(element.key, pointer)
    } else {
      found.push(
        diagnostic("form.slot-duplicate", object.file, `${pointer}/key`, {
          key: element.key,
          first,
        })
      )
    }
  }

  presentation.contributions?.forEach(({ slot }, index) => {
    if (slots.has(slot)) return
    found.push(
      diagnostic(
        "form.contribution-slot-unknown",
        object.file,
        `/presentation/contributions/${index}/slot`,
        {
          ...names,
          slot,
          ...(presentation.form === undefined
            ? { declared: "no-form" }
            : { slots: [...slots.keys()].join(", ") }),
        }
      )
    )
  })

  // Типову форму будує компілятор і сам ставить усі поля; без запису каталогу
  // об'єкт не йде до клієнта.
  if (presentation.form !== undefined && entry !== undefined) {
    found.push(...requiredDiagnostics(model, object, entry, elements))
  }
  return found
}
