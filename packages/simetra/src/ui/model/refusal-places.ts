import {
  FILL_REQUIRED,
  FILL_REQUIRED_ON_POST,
  isAboutAnother,
  type CatalogEntry,
  type CatalogEntryRegister,
  type Problem,
  type WriteFate,
} from "simetra/model"
import type { CardWriteError } from "./draft"
import { isTabularTooLarge } from "./outcomes"

/** What of an object a refusal may name. */
export type RefusalTarget = Pick<
  CatalogEntry,
  "kind" | "name" | "keyName" | "versionName" | "attributes" | "tabularSections"
>

/** What of a register a refusal of its record may name. */
export type RefusalRegister = Pick<
  CatalogEntryRegister,
  "kind" | "name" | "records"
>

/**
 * A place a refusal is about: a field of the header, or a tabular section, its
 * line and the field of it. `line` counts from zero in the order the server
 * saw: a hook that reorders the lines makes it another line than the user's
 * (#1256).
 */
export type RefusalPlace =
  | {
      readonly field: string
      readonly section?: undefined
      readonly line?: undefined
    }
  | {
      readonly section: string
      readonly line?: number
      readonly field?: string
    }

const NUMBER = /^\d+$/

/**
 * The reasons without the «required» of the platform where the application
 * says in its own words what is wrong with the same place.
 */
function toldReasons(problems: readonly Problem[]): readonly Problem[] {
  const told = new Set(
    problems.flatMap(({ path, message }) =>
      path === undefined || message === undefined ? [] : [path]
    )
  )
  return problems.filter(
    ({ code, path, message }) =>
      message !== undefined ||
      path === undefined ||
      !told.has(path) ||
      (code !== FILL_REQUIRED && code !== FILL_REQUIRED_ON_POST)
  )
}

/**
 * The reasons of a refusal, each as a refusal of its own with one problem: so a
 * place and a text are read alike for one reason and for many. A refusal with
 * at most one problem is its own only reason, as is one whose fate matters more
 * than its reasons. A place the application gave its own words for has no
 * «required» of the platform beside them.
 */
export function refusalReasons<
  E extends { readonly code: string; readonly fate?: WriteFate },
>(refusal: E): readonly E[] {
  const problems =
    "problems" in refusal ? (refusal.problems as readonly Problem[]) : []
  return problems.length < 2 ||
    (refusal.fate ?? "not_applied") !== "not_applied"
    ? [refusal]
    : toldReasons(problems).map((problem) => ({
        ...refusal,
        reason: problem.code,
        problems: [problem],
      }))
}

/**
 * Where a refusal of a write belongs in the form of `entry`: several places
 * when a data rule covers several attributes or a refusal gives several
 * reasons, none when it names nothing of this object. In the form of a record
 * of a register a place is an attribute of the key or a field; a refusal of the
 * whole record, of the whole `filter` or of `expected`, which the user did not
 * enter, has none.
 *
 * The one parser of a refusal path in the interface tier.
 */
export function refusalPlaces(
  failure: CardWriteError | undefined,
  entry: RefusalTarget | RefusalRegister
): readonly RefusalPlace[] {
  if (failure === undefined) return []
  // Хук пише й інші об'єкти, а шлях рахується від об'єкта відмови: однойменне
  // поле цієї форми ні до чого.
  if (isAboutAnother("object" in failure ? failure.object : undefined, entry))
    return []
  // Місця цієї відмови несуть лише її причини, а шлях кожної — реквізит об'єкта.
  const reasons =
    failure.code !== "command.rejected"
      ? undefined
      : ("problems" in failure ? (failure.problems ?? []) : []).flatMap(
          ({ path = [] }) => path
        )
  if (!("tabularSections" in entry)) {
    const { pathKind, path = "" } = "path" in failure ? failure : {}
    const [head, ...rest] = pathKind === "record" ? path.split(".") : []
    const named =
      reasons ??
      (head === "filter"
        ? rest.slice(0, 1)
        : head === "records"
          ? rest.slice(1, 2)
          : "attributes" in failure
            ? (failure.attributes ?? [])
            : [])
    // Не `fields`: періоду й носія скоупу там немає.
    const columns = entry.records?.columns ?? []
    return named
      .filter((name) => columns.some((column) => column.name === name))
      .map((field) => ({ field }))
  }
  const isSection = (name: string) =>
    entry.tabularSections.some((s) => s.name === name)
  const isField = (name: string) =>
    name === entry.keyName ||
    name === entry.versionName ||
    entry.attributes.some((a) => a.name === name)

  const at = (path: string): RefusalPlace[] => {
    const [head = "", ...rest] = path.split(".")
    // ТЧ може мати ім'я реквізиту: тоді голий шлях — про поле, хіба що причина
    // буває лише в ТЧ.
    if (
      isSection(head) &&
      (rest.length > 0 || !isField(head) || isTabularTooLarge(failure))
    ) {
      const inLine = NUMBER.test(rest[0] ?? "")
      const field = rest[inLine ? 1 : 0]
      return [
        {
          section: head,
          ...(inLine ? { line: Number(rest[0]) } : {}),
          ...(field === undefined ? {} : { field }),
        },
      ]
    }
    return rest.length === 0 ? [{ field: head }] : []
  }

  if (reasons !== undefined) return reasons.flatMap(at)
  if ("path" in failure && failure.path !== undefined) {
    if (failure.pathKind === "attribute") return at(failure.path)
    // Структурний шлях веде до ТЧ лише з номером рядка: інакше це голова
    // конверта з тим самим іменем.
    if (failure.pathKind === "structural") {
      const [head = "", line = ""] = failure.path.split(".")
      if (NUMBER.test(line) && isSection(head))
        return [{ section: head, line: Number(line) }]
    }
  }
  // Обмеження бази шляху шапки не має, а називає реквізити.
  return "attributes" in failure ? (failure.attributes ?? []).flatMap(at) : []
}
