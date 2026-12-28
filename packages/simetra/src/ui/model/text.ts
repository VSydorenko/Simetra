import type { LocalizedString } from "simetra/model"
import { en, uk, type MessageKey } from "./messages"

/**
 * The text function of the application. `undefined`, or an answer equal to the
 * key, means it has no text for it, so `i18n.t` fits as is.
 */
export type Translate = (
  key: string,
  params?: Readonly<Record<string, string>>
) => string | undefined

/** What a text is resolved for. */
export interface TextOptions {
  /** The interface language; one the platform has no catalog for reads `en`. */
  readonly locale: string
  readonly translate?: Translate
}

const CATALOGS: Readonly<Record<string, Record<MessageKey, string>>> = {
  en,
  uk,
}

// Мова — довільний рядок: лише власні властивості, інакше «constructor» дав би
// прототип.
function own<T>(
  record: Readonly<Record<string, T>>,
  key: string
): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

function translated(
  translate: Translate | undefined,
  key: string,
  params?: Readonly<Record<string, string>>
): string | undefined {
  const text = translate?.(key, params)
  return text === key ? undefined : text
}

// `translate` застосунку дістає `params` і підставляє сам; у тексті платформи це
// робить вона. Місце без параметра лишається: порожнє сховало б пропуск.
const filled = (
  text: string,
  params: Readonly<Record<string, string>> = {}
): string =>
  text.replace(
    /\{(\w+)\}/g,
    (place, name: string) => own(params, name) ?? place
  )

/**
 * A platform message: `translate`, else the platform catalog, else `en`. A
 * `{name}` in a catalog text takes `params.name`.
 */
export function resolveText(
  key: MessageKey,
  options: TextOptions,
  params?: Readonly<Record<string, string>>
): string {
  return (
    translated(options.translate, key, params) ??
    filled((own(CATALOGS, options.locale) ?? en)[key], params)
  )
}

/** A metadata text in the interface language, else in `en`; `undefined` — neither. */
export function localizedText(
  text: LocalizedString | undefined,
  { locale }: Pick<TextOptions, "locale">
): string | undefined {
  return text === undefined
    ? undefined
    : (own<string | undefined>(text, locale) ?? text.en)
}

/**
 * The name of an object, attribute, tabular section or the application: `translate`, else the
 * metadata `title` in the interface language, else `title.en`, else the logical
 * name. `key` is `catalog.<kind>.<name>`, then `.<attribute>`, or `.<section>`
 * and `.<attribute>` for a column of a section, or `.<id>` for a tab, a group or
 * a text of the form, or `.<variant>.<n>` for the n-th table of a variant of a
 * report; `application` — the application
 * itself (its `title` and `name` of the project). The name of one record
 * (`singularTitle` of the interface section) has the key
 * `catalog.<kind>.<name>.$singular`, which no element name can take; resolve it
 * with the resolved object title as `name`.
 */
export function resolveTitle(
  key: string,
  title: LocalizedString | undefined,
  name: string,
  options: TextOptions
): string {
  return (
    translated(options.translate, key) ?? localizedText(title, options) ?? name
  )
}
