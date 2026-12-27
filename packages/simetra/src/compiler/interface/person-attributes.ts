import type {
  RuntimeAttribute,
  RuntimeObject,
  RuntimeSection,
} from "simetra/model"
import type { CompiledModel, SourceObject } from "../compile"
import { objectEntity } from "../entity-fields"

/**
 * Обов'язкові реквізити шапки, які мусить дати людина при створенні чи до
 * проведення, за id: без типового значення, без ознаки `filledByCode` і не
 * номер з автонумерацією. Поле такого реквізиту форма мусить мати, і воно
 * закріплене (спека UI-1 §5.1). Обов'язковий при проведенні реквізит і
 * обов'язковий реквізит елемента довідника з групами у схемі nullable, тож
 * `required` каталогу їх не несе: про них кажуть `requiredOnPost` і
 * `requiredForItem`. Дату документа `required` теж не несе, бо порожню заповнює
 * база, але поле її форма мусить мати: день документа обирає людина.
 */
export function personAttributes(
  model: CompiledModel,
  object: SourceObject,
  entry: RuntimeObject
): ReadonlyMap<string, RuntimeAttribute> {
  // Номер з автонумерацією заповнює тригер, хоч би колонка й була NOT NULL
  // (прийнята таблиця). Колонка номера — шапкова: рядок ТЧ з тим самим іменем
  // колонки людина вводить.
  const numbered = model.contracts.numbering.find(
    (n) => n.objectId === object.id && n.autonumber
  )?.column
  return requiredOfPerson(model, object, entry.attributes, numbered)
}

/**
 * Те саме правило для реквізитів табличної частини: їх людина вводить
 * колонками таблиці. Ключа рядка, номера рядка й посилання на власника в
 * `attributes` секції немає.
 */
export function personRowAttributes(
  model: CompiledModel,
  object: SourceObject,
  section: RuntimeSection
): ReadonlyMap<string, RuntimeAttribute> {
  return requiredOfPerson(model, object, section.attributes)
}

function requiredOfPerson(
  model: CompiledModel,
  object: SourceObject,
  attributes: readonly RuntimeAttribute[],
  numbered?: string
): ReadonlyMap<string, RuntimeAttribute> {
  const elements = objectEntity(model, object)!.elements
  const found = new Map<string, RuntimeAttribute>()
  for (const attribute of attributes) {
    const { id, column } = attribute
    if (!(
      attribute.required ||
      attribute.autotime ||
      attribute.requiredOnPost ||
      attribute.requiredForItem
    ))
      continue
    // Носій скоупу й колонки стандартної ТЧ — не елементи моделі: перший веде
    // платформа, у таблиці других колонок не буває.
    if (id === undefined || column === numbered) continue
    const declared = elements.get(id)
    // За оголошенням: заповнення `fill` каталог рантайму не несе.
    if (declared?.defaultValue !== undefined) continue
    if (declared?.filledByCode === true) continue
    found.set(id, attribute)
  }
  return found
}
