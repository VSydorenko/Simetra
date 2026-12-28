import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useMemo,
  type ReactNode,
} from "react"
import {
  scopeFieldOf,
  type CatalogEntry,
  type CatalogEntryRegister,
  type CatalogIndex,
  type Filter,
} from "simetra/model"
import { useCatalogIndex } from "./catalog"

/**
 * The scope the application shows: the logical name of a scope kind → the key
 * of its root, one key per kind. A kind that is not listed narrows nothing.
 */
export type SelectedScope = Readonly<Record<string, string>>

const NOTHING_SELECTED: SelectedScope = {}

// Типове значення — «нічого не вибрано»: застосунок без скоупів провайдера не
// ставить.
const SelectedScopeContext = createContext<SelectedScope>(NOTHING_SELECTED)

/**
 * Names the selected scope once for every host below it. It narrows what is
 * shown and decides no access: that is held by the policies of the server. The
 * application chooses, keeps and restores the value; give a route loader the
 * same one (`SimetraRouterContext.selectedScope`, or `listQuery` in a route of
 * your own). A stored value may name a kind the catalog no longer has: the
 * application removes it before it gives the value, or the provider throws on
 * every route. Needs `CatalogProvider`. Throws `TypeError`
 * `ui.scope-kind-unknown` for a kind no object of the catalog belongs to.
 */
export function SelectedScopeProvider(props: {
  value: SelectedScope
  children?: ReactNode
}) {
  const { value } = props
  const { byRef } = useCatalogIndex()
  const kinds = useMemo(
    () =>
      new Set(
        [...byRef.values()].flatMap((entry) => entry.scopeKindName ?? [])
      ),
    [byRef]
  )
  // Перевірка тут, а не в `listQuery`: той бачить один запис і не відрізнив би
  // помилку в імені від виду, якого об'єкт не має, — список показав би все.
  for (const kind of Object.keys(value)) {
    if (kinds.has(kind)) continue
    throw new TypeError(
      `SelectedScopeProvider: no object of the client catalog belongs to the scope kind "${kind}". ` +
        "Each key of the selected scope is the name of a scope kind (project.scopeKinds) that at least one object of the catalog belongs to; any other key would narrow nothing. " +
        (kinds.size === 0
          ? "This catalog has no such kind: remove the key, or declare the kind, scope an object to it and regenerate the client catalog. "
          : `Use one of: ${[...kinds].sort().join(", ")}; for a kind declared just now, scope an object to it and regenerate the client catalog. `) +
        "(ui.scope-kind-unknown)"
    )
  }
  return createElement(SelectedScopeContext.Provider, { value }, props.children)
}

/** Внутрішній доступ хостів; не публічний API. */
export function useSelectedScope(): SelectedScope {
  return useContext(SelectedScopeContext)
}

/**
 * The one form of the condition «the scope carrier of `entry` equals `value`»,
 * for the selected scope and the scope of an edited row; `undefined` — the
 * catalog has no carrier.
 */
export function scopeKeyCondition(entry: CatalogEntry, value: string) {
  const field = scopeFieldOf(entry)
  return field === undefined
    ? undefined
    : ({ attribute: field, op: "eq", value } as const)
}

/**
 * The condition of the selected scope on the rows of `entry`; `undefined` when
 * it narrows nothing: an object without a scope, a kind that is not selected,
 * or the root of the kind, the list a scope is chosen from.
 */
export function selectedScopeFilter(
  entry: CatalogEntry,
  selected: SelectedScope
): Filter | undefined {
  const scope = selectedScopeOf(entry, selected)
  return scope === undefined ? undefined : scopeKeyCondition(entry, scope)
}

/** Ключ вибраного скоупу, яким звужено `entry`; `undefined` — не звужено. */
export function selectedScopeOf(
  entry: CatalogEntry,
  selected: SelectedScope
): string | undefined {
  const kind = entry.scopeKindName
  // `hasOwn`: `constructor` — допустиме ім'я виду, а не його значення.
  if (kind === undefined || !Object.hasOwn(selected, kind)) return undefined
  return scopeFieldOf(entry) === entry.keyName ? undefined : selected[kind]
}

/** The kind of scope of a register and the attribute of its records that carries it. */
export function registerCarrier(
  register: CatalogEntryRegister,
  catalog: Pick<CatalogIndex, "byId">
): { readonly attribute: string; readonly kind: string } | undefined {
  const { scopeKind } = register
  if (scopeKind === undefined) return undefined
  // Назву виду знає кожен його об'єкт: кореня в каталозі може не бути.
  const kind = [...catalog.byId.values()].find(
    (one) => one.scopeKindId === scopeKind
  )?.scopeKindName
  // Носій у записі регістра посилання не має; копія прав — теж службова.
  const carrier = (register.records ?? register.movements)?.columns.find(
    ({ service, copy }) => service === true && copy !== true
  )
  return kind === undefined || carrier === undefined
    ? undefined
    : { attribute: carrier.name, kind }
}

/** The scope a person selected, for the rows of a scoped register. */
export function registerScope(
  register: CatalogEntryRegister,
  catalog: CatalogIndex,
  selected: SelectedScope
):
  | {
      readonly attribute: string
      readonly kind: string
      readonly value: string
    }
  | undefined {
  const carrier = registerCarrier(register, catalog)
  return carrier === undefined || !Object.hasOwn(selected, carrier.kind)
    ? undefined
    : { ...carrier, value: selected[carrier.kind]! }
}

/**
 * The question «which scope does the list of this object show now»: the key of
 * the scope selected in the nearest `SelectedScopeProvider`, or `undefined`
 * when the selection does not narrow the object. Ask the right to read the
 * object in the same scope. A register of the catalog is asked about alike.
 */
export function useObjectScope(): (
  entry: CatalogEntry | CatalogEntryRegister
) => string | undefined {
  const selected = useSelectedScope()
  const catalog = useCatalogIndex()
  return useCallback(
    (entry) =>
      "virtualTables" in entry
        ? registerScope(entry, catalog, selected)?.value
        : selectedScopeOf(entry, selected),
    [selected, catalog]
  )
}

/** Where a new record of an object goes. */
export interface NewRecordScope {
  /** The selected scope; `undefined` — not selected, or the object has none. */
  readonly scope: string | undefined
  /** The object to choose a row of first, when a scope is needed but none is selected. */
  readonly missing: Pick<CatalogEntry, "kind" | "name" | "title"> | undefined
}

/**
 * The scope a new record of `entry` would get now: `given` by the caller, or
 * the selected one. A scope kind root and an object without a scope need none.
 */
export function useNewRecordScope(
  entry: CatalogEntry,
  given?: string
): NewRecordScope {
  const scopeOf = useNewRecordScopes()
  return useMemo(() => scopeOf(entry, given), [scopeOf, entry, given])
}

/**
 * {@link useNewRecordScope} as a function, for many objects at once. A new
 * record of a register follows the same rule.
 */
export function useNewRecordScopes(): (
  entry: CatalogEntry | CatalogEntryRegister,
  given?: string
) => NewRecordScope {
  const selected = useSelectedScope()
  const { byId, byRef } = useCatalogIndex()
  return useCallback(
    (entry, given) => {
      const isRegister = "virtualTables" in entry
      const scopeKindId = isRegister ? entry.scopeKind : entry.scopeKindId
      const kind = isRegister
        ? registerCarrier(entry, { byId })?.kind
        : entry.scopeKindName
      if (
        scopeKindId === undefined ||
        (!isRegister && scopeFieldOf(entry) === entry.keyName)
      )
        return { scope: undefined, missing: undefined }
      if (given !== undefined) return { scope: given, missing: undefined }
      // Власний ключ: `constructor` — допустиме ім'я виду.
      const scope =
        kind !== undefined && Object.hasOwn(selected, kind)
          ? selected[kind]
          : undefined
      if (scope !== undefined) return { scope, missing: undefined }
      const root = [...byRef.values()].find(
        (one) =>
          one.scopeKindId === scopeKindId && scopeFieldOf(one) === one.keyName
      )
      // Кореня немає в каталозі клієнта: називаємо сам об'єкт, а не мовчимо.
      return { scope: undefined, missing: root ?? entry }
    },
    [selected, byId, byRef]
  )
}
