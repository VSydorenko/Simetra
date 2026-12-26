import {
  createElement,
  useCallback,
  type ReactElement,
  type ReactNode,
} from "react"
import { ChosenDocument, type ChosenDocumentChoice } from "./chosen-document"
import type { ChosenAnswer, ChosenState } from "./chosen-document-rules"

/** What is known of the default variant of the target. */
export type DefaultVariantState =
  | { readonly state: "ready"; readonly variant: string }
  | Exclude<ChosenState, { state: "ready" }>

/** How `set` and `clear` ended; `error` is for `RefusalText`. */
export type DefaultVariantAnswer = ChosenAnswer

/** Which variant opens by default for the target, and the choice of it. */
export type DefaultVariantChoice =
  | {
      /** The application keeps no personal documents: offer no choice. */
      readonly available: false
      readonly current: { readonly state: "none" }
    }
  | {
      readonly available: true
      /**
       * - `reading` — not read yet, also for a moment after an own `set`;
       * - `ready` — `variant` is the id given to `set`; the variant itself may
       *   be gone by now: when its document is `absent`, open the standard one;
       * - `none` — nothing is chosen, open the standard variant; with a
       *   `reason` (see `SettingsDocument`) there is a choice nobody can read;
       * - `failed` — the read failed; without `retry` only reloading helps.
       */
      readonly current: DefaultVariantState
      /** Makes the variant the default one of the person for the target. */
      set(variant: string): Promise<DefaultVariantAnswer>
      /**
       * Leaves the target without a default variant. After a refusal the
       * default variant is the one it was, except with `error.fate`
       * `"unknown"`: then it may be cleared already. Show the error and offer a
       * repeat.
       */
      clear(): Promise<DefaultVariantAnswer>
    }

export interface DefaultVariantProps {
  /** The id of the object or the report the variants belong to. */
  target: string
  /** Draws what depends on the default variant. */
  children(choice: DefaultVariantChoice): ReactNode
}

/**
 * The default variant of the person for one target: reads it, sets it and
 * clears it. Take `current` once to open the screen, and then only to show
 * which variant is the default one: it goes through `reading` after an own
 * `set`. Keep the component at the level of the screen, not of a menu that
 * closes on a click: `set` and `clear` read the list before they write, and one
 * whose component is gone before that reading ends with a refusal. Gone later,
 * it may still write and resolve with `ok`. They go one at a time, in the
 * order of the calls; the promise resolves with the refusal too. A choice made
 * in another tab comes with the next reading. Needs `CatalogProvider` and
 * `DataRuntimeProvider`.
 *
 * ```tsx
 * function DefaultToggle(props: { report: string; variant: string }) {
 *   const [error, setError] = useState<CommandError | DataError>()
 *   return (
 *     <DefaultVariant target={props.report}>
 *       {(choice) => {
 *         if (!choice.available) return null
 *         const { current } = choice
 *         if (current.state === "failed")
 *           return (
 *             <>
 *               <RefusalText error={current.error} />
 *               {current.retry && <Button onClick={current.retry}>Retry</Button>}
 *             </>
 *           )
 *         const isDefault =
 *           current.state === "ready" && current.variant === props.variant
 *         const toggle = async () => {
 *           const done = await (isDefault
 *             ? choice.clear()
 *             : choice.set(props.variant))
 *           setError(done.ok ? undefined : done.error)
 *         }
 *         return (
 *           <>
 *             <Button disabled={current.state === "reading"} onClick={toggle}>
 *               {isDefault ? "Do not open by default" : "Open by default"}
 *             </Button>
 *             {error && <RefusalText error={error} />}
 *           </>
 *         )
 *       }}
 *     </DefaultVariant>
 *   )
 * }
 * ```
 */
export function DefaultVariant(props: DefaultVariantProps): ReactNode {
  const { target, children } = props
  return createElement(ChosenDocument<"defaultVariant">, {
    kind: "defaultVariant",
    target,
    anew: true,
    children: (choice) =>
      createElement(Offered, { choice, children }) as ReactNode,
  })
}

/** The choice in the words of a variant. */
function Offered({
  choice,
  children,
}: {
  choice: ChosenDocumentChoice<"defaultVariant">
  children: DefaultVariantProps["children"]
}): ReactElement {
  const set = choice.available ? choice.set : undefined
  // Дія стала, доки сталий вибір: хост кладе її в залежності ефектів.
  const setVariant = useCallback(
    (variant: string) => set!({ kind: "defaultVariant", format: 1, variant }),
    [set]
  )
  if (!choice.available) return children(choice) as ReactElement
  const { current, clear } = choice
  return children({
    available: true,
    current:
      current.state === "ready"
        ? { state: "ready", variant: current.body.variant }
        : current,
    set: setVariant,
    clear,
  }) as ReactElement
}
