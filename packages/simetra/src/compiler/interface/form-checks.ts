import {
  formElements,
  KIND_REGISTRY,
  parseStandardElementId,
  scalarValueRule,
  takesScalarLiteral,
  type FormElement,
  type InterfaceComponent,
  type JsonScalar,
  type Presentation,
  type RuntimeObject,
} from "simetra/model"
import type { CompiledModel, SourceObject } from "../compile"
import { diagnostic, toPointer, type Diagnostic } from "../diagnostics"
import { objectEntity } from "../entity-fields"
import { objectTarget } from "../reference-targets"
import type { IncomingReference } from "./related-lists"

// Перевірки форми (спека UI-1 §5.2). Модель тут уже без помилок: посилання
// розв'язала стадія 2, і імена вдруге ніхто не шукає.

/**
 * Обов'язкові реквізити, які людина мусить дати при створенні чи до
 * проведення й для яких оголошена форма не має поля. Обов'язковий при
 * проведенні реквізит у схемі nullable, тож `required` каталогу його не несе:
 * факт `requiredOnPost` є лише в записі рантайму.
 */
function missingRequired(
  model: CompiledModel,
  object: SourceObject,
  entry: RuntimeObject
): Diagnostic[] {
  const shown = new Set(
    model.references
      .filter(
        (r) => r.from.objectId === object.id && r.role === "presentation.field"
      )
      .map((r) => r.to.id)
  )
  const elements = objectEntity(model, object)!.elements
  // Номер з автонумерацією заповнює тригер, хоч би колонка й була NOT NULL
  // (прийнята таблиця).
  const numbered = model.contracts.numbering.find(
    (n) => n.objectId === object.id && n.autonumber
  )?.column
  return entry.attributes.flatMap((attribute): Diagnostic[] => {
    const { id, name, column } = attribute
    const declared = id === undefined ? undefined : elements.get(id)
    if (
      !(attribute.required || attribute.requiredOnPost) ||
      // За оголошенням: заповнення `fill` каталог рантайму не несе.
      declared?.defaultValue !== undefined ||
      column === numbered ||
      // Носій скоупу — не елемент моделі: його веде платформа.
      id === undefined ||
      shown.has(id) ||
      declared?.filledByCode === true
    ) {
      return []
    }
    return [
      diagnostic("form.required-missing", object.file, "/presentation/form", {
        kind: object.kind,
        object: object.name,
        attribute: name,
        // `required` — уже при створенні; інакше відмовить лише проведення.
        requiredOn: attribute.required ? "create" : "posting",
        // Стандартний реквізит `filledByCode` не має: порада — лише поле.
        ...(parseStandardElementId(id) === undefined ? {} : { builtIn: "yes" }),
      }),
    ]
  })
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
 * `relatedList` форми й внесків, чий реквізит на об'єкт форми не посилається.
 * Судиться тим самим виведенням, що дає списки типовій формі, але
 * `offerToUser: false` лише не пропонує списку, а оголосити його можна.
 */
export function relatedListDiagnostics(
  model: CompiledModel,
  object: SourceObject,
  entry: RuntimeObject | undefined,
  incoming: ReadonlyMap<string, readonly IncomingReference[]>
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
    const fitting = (incoming.get(object.id) ?? []).filter(
      (reference) => reference.object === source
    )
    if (fitting.some((reference) => reference.attribute === attribute)) {
      return []
    }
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
        }
      ),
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
    found.push(...missingRequired(model, object, entry))
  }
  return found
}
