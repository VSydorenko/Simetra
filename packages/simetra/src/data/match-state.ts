/*
 * Повнота станів хоста від компілятора (спека станів хоста §5.7): обробник на
 * кожен член union і жодного зайвого, гілки «інше» немає. Тип обробників
 * виводиться з union значення, тож новий стан у T4 ламає хост на `tsc`.
 */

/** A value `matchState` takes: a union member with a `state`, or a closed string union. */
export type Matchable = string | { readonly state: string }

/** The state a member stands in: the string itself or its `state`. */
export type StateOf<V extends Matchable> = V extends string
  ? V
  : V extends { readonly state: infer S extends string }
    ? S
    : never

/** The member of `V` in state `K`: the string itself or the narrowed object. */
export type MemberOf<V extends Matchable, K extends string> = V extends string
  ? K
  : V extends { readonly state: infer S }
    ? K extends S
      ? V & { readonly state: K }
      : never
    : never

/** One handler per state of `V`, each getting its narrowed member. */
export type StateHandlers<V extends Matchable> = {
  readonly [K in StateOf<V>]: (member: MemberOf<V, K>) => unknown
}

/** A member of a refusal state that tells who resolves it (`FieldMutation`). */
export type Resolvable = { readonly resolve: string }

/** One handler per `resolve` of `V`, each getting its narrowed member. */
export type ResolveHandlers<V extends Resolvable> = {
  readonly [K in V["resolve"]]: (
    member: Extract<V, { readonly resolve: K }>
  ) => unknown
}

// Зайвий ключ — у обмеженні `H`: тип члена-зайвого — рядок, що називає ключ,
// тож помилка компілятора показує його ім'я, ловить і не-літеральний об'єкт,
// а виведення типів параметрів обробників лишається (на відміну від
// `H & Record<…, never>`).
type NoExtra<H, Allowed extends string, Label extends string> = {
  readonly [K in Exclude<keyof H, Allowed>]: `${Label}: ${K & string}`
}

type Results<H> = {
  [K in keyof H]: H[K] extends (...args: never[]) => infer R ? R : never
}[keyof H]

/**
 * Matches a state: calls the handler of `value` (a string, or the `state` of
 * a member) with the member narrowed to that state. A missing or an extra
 * handler is a compiler error naming the state (an extra one reads
 * `unknown state: <key>`); there is no default branch.
 * Fix: add a handler for every state of the value's type, and none for a
 * state it does not have.
 */
export function matchState<
  V extends Matchable,
  H extends StateHandlers<V> & NoExtra<H, StateOf<V>, "unknown state">,
>(value: V, handlers: H): Results<H>
/**
 * Matches who resolves a refusal (`FieldMutation.resolve`: `"field"` or
 * `"row"`): calls the handler of `value.resolve` with the member narrowed.
 * Same completeness as the form over `state`; an extra handler reads
 * `unknown resolve: <key>`.
 */
export function matchState<
  V extends Resolvable,
  H extends ResolveHandlers<V> & NoExtra<H, V["resolve"], "unknown resolve">,
>(value: V, by: "resolve", handlers: H): Results<H>
export function matchState(
  value: Matchable | Resolvable,
  second: "resolve" | Record<string, (member: unknown) => unknown>,
  third?: Record<string, (member: unknown) => unknown>
): unknown {
  if (second === "resolve") {
    const key = (value as Resolvable).resolve
    return (third as Record<string, (member: unknown) => unknown>)[key]!(value)
  }
  const key =
    typeof value === "string" ? value : (value as { state: string }).state
  return second[key]!(value)
}
