/**
 * The names of the application's client code, one union of string literals per
 * list. `compile --out` writes an interface that extends this shape (it also
 * names `icons` and `subsystems`, which register no code) to
 * `interface-names.d.ts`; an empty list is `never`.
 */
export interface InterfaceCodeNames {
  components: string
  handlers: string
  listViews: string
  pages: string
}

/**
 * Lazy import of one piece of client code. The type of the module (a component
 * among them) is not fixed yet, so it is `unknown`.
 */
export type InterfaceCodeImport = () => Promise<unknown>

type CodeKind = keyof InterfaceCodeNames

/**
 * The lazy imports of the application, by list and name: every declared name
 * and no other. An empty list needs no key.
 */
export type InterfaceCodeRegistrations<Names extends InterfaceCodeNames> = {
  // `[…] extends [never]`: без кортежу умова розподіляється по `never`.
  readonly [K in CodeKind as [Names[K]] extends [never] ? never : K]: {
    readonly [N in Names[K]]: InterfaceCodeImport
  }
} & {
  readonly [K in CodeKind as [Names[K]] extends [never] ? K : never]?: Readonly<
    Record<string, never>
  >
}

/** The registered client code of the application. */
export interface InterfaceCode<Names extends InterfaceCodeNames> {
  /**
   * The lazy import registered for `name` in the list `kind`. Throws
   * `TypeError` (`ui.code-not-registered`) for a name without a registration.
   */
  lookup<K extends CodeKind>(kind: K, name: Names[K]): InterfaceCodeImport
}

type Maps = Partial<Record<string, Record<string, InterfaceCodeImport>>>

// Коли якийсь список — весь `string`, жодне ім'я не перевіряється: замість
// реєстрацій параметр чекає на цей текст, і виклик не компілюється. Текст
// короткий: TypeScript обрізає довгий літерал у повідомленні.
type NamesMissing =
  "ui.code-names-missing: plain string names check nothing; use defineInterfaceCode<InterfaceCodeNames>() of interface-names.d.ts"

/**
 * Binds the names of the client code to lazy imports:
 * `defineInterfaceCode<InterfaceCodeNames>()({ handlers: { print: () =>
 * import("./handlers/print") }, … })`, where `InterfaceCodeNames` comes from
 * the generated `interface-names.d.ts`. A missing or an extra name does not
 * typecheck, and neither does a call whose list of names is plain `string`: no
 * type argument, or `InterfaceCodeNames` of `simetra/ui` itself
 * (`ui.code-names-missing`).
 */
export function defineInterfaceCode<Names extends InterfaceCodeNames>() {
  return (
    // Об'єднання всіх списків: `string` у будь-якому поглинає решту.
    code: string extends Names[CodeKind]
      ? NamesMissing
      : InterfaceCodeRegistrations<Names>
  ): InterfaceCode<Names> => ({
    lookup(kind, name) {
      const maps = code as unknown as Maps
      // `hasOwn`: `constructor` і `toString` — допустимі імена коду, а
      // успадковані члени об'єкта реєстрацією не є.
      const map = Object.hasOwn(maps, kind) ? maps[kind] : undefined
      if (map === undefined || !Object.hasOwn(map, name)) {
        throw new TypeError(
          `No code is registered for "${name}" in ${kind}. ` +
            "Every name the metadata declares has one lazy import in defineInterfaceCode, and no other name has one. " +
            "Declare the name (an InterfaceComponent object, or project.interface.handlers, listViews or pages), " +
            `regenerate interface-names.d.ts with "simetra compile --out <dir>" and register it under its list ` +
            "(components, handlers, listViews or pages). " +
            "(ui.code-not-registered)"
        )
      }
      return map[name]!
    },
  })
}
