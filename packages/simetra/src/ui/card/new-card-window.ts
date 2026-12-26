import {
  createElement,
  useCallback,
  useLayoutEffect,
  useRef,
  type ReactElement,
} from "react"
import { useCatalogEntry } from "../catalog"
import { useTexts } from "../messages"
import { useNavigation, type NavigationAdapter } from "../navigation"
import type { DialogProps } from "../primitives/dialog"
import { HostWindow } from "./host-window"
import { HostNewCard, type HostNewCardProps } from "./new-card-host"

export interface NewCardWindowProps
  extends
    Pick<HostNewCardProps, "object" | "initial" | "scope">,
    Pick<DialogProps, "onClose" | "finalFocus"> {
  /**
   * The record is created and its row is read: its key, at most once and never
   * after `onClose`, also when a close waited for the save. The owner stops
   * rendering the window.
   */
  onCreated(this: void, key: string): void
}

/**
 * The standard card of a new record in a modal window, open while it is
 * rendered. `Esc`, a press outside and «Close» go through the exit guard of the
 * form. Needs what `NewCardHost` needs; not exported from `simetra/ui`.
 */
export function NewCardWindow(props: NewCardWindowProps): ReactElement {
  const { object, initial, scope, onClose, finalFocus } = props
  const entry = useCatalogEntry(object)
  const { title } = useTexts()
  const outer = useNavigation()
  const latest = useRef(props)
  useLayoutEffect(() => {
    latest.current = props
  })
  // Вікно скінчилось чимось одним: власник прибирає його не в ту саму мить, а
  // форма доти жива й може перейти ще раз.
  const over = useRef(false)
  const openCard = useCallback<NavigationAdapter["openCard"]>(
    (target, key, options) => {
      // Без `still` картку відкриває сама людина — посиланням у рухах щойно
      // проведеного: той ключ — не ключ створеного.
      if (target !== object || options?.still === undefined)
        return outer.openCard(target, key, options)
      if (over.current || !options.still()) return
      over.current = true
      latest.current.onCreated(key)
    },
    [object, outer]
  )
  return createElement(
    HostWindow,
    {
      label: title(`catalog.${object}`, entry.title, entry.name),
      onClose() {
        over.current = true
        onClose()
      },
      finalFocus,
      openCard,
      // Запис уже є: закрите тут вікно не віддало б його ключа, і людина
      // створила б той самий запис удруге.
      staysOnceSaved: true,
    },
    createElement(HostNewCard, { object, initial, scope, inWindow: true })
  )
}
