import type { CommandError, RuntimeObject } from "simetra/model"
import { NUMBERING_ERRORS } from "simetra/model"

const REFUSED: CommandError = {
  code: "command.invalid",
  reason: NUMBERING_ERRORS.prefix.reason,
}

/**
 * Перевірка префікса номера до бази (`docs/architecture/numbering.md`
 * «Префікс»): `undefined` — префікс допустимий, інакше `command.invalid`
 * `reason: "number-prefix"`. Відмова: префікс у числового нумератора, не
 * коротший за довжину номера (місця лишається хоч на одну цифру) чи такий,
 * що закінчується цифрою (розбір «кінцеві цифри — число, решта — префікс»
 * тоді неоднозначний). Порожній префікс допустимий завжди; об'єкт без
 * нумерації префікса не читає, тож перевіряти нічого. Довжину тригер рахує в
 * символах Postgres, тож тут — у кодових точках, а не в одиницях UTF-16.
 */
export function checkNumberPrefix(
  object: RuntimeObject,
  prefix: string
): CommandError | undefined {
  if (prefix === "" || object.numbering === undefined) return undefined
  const number = object.attributes.find(
    (a) => a.name === object.numbering?.attribute
  )
  // Каталог перевірено схемою T0: реквізит номера в ньому є.
  if (number === undefined) {
    throw new Error(`numbering attribute is missing in ${object.name}`)
  }
  if (number.type !== "String") return REFUSED
  if (/\d$/u.test(prefix)) return REFUSED
  if (
    number.maxLength !== undefined &&
    [...prefix].length >= number.maxLength
  ) {
    return REFUSED
  }
  return undefined
}
