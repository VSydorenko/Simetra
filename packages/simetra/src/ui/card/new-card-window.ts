import {
  createElement,
  useCallback,
  useLayoutEffect,
  useRef,
  type ReactElement,
} from "react"
import type { FormController } from "simetra/ui/model"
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
   * The key of the created record, once its row is read; a window closed after
   * the server confirmed the create gives it too, instead of `onClose` and
   * without waiting for the read. At most once and never after `onClose`. The
   * owner stops rendering the window.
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
  const form = useRef<FormController | null>(null)
  /**
   * Запис уже є: закрите без ключа вікно лишило б поле з «не вибрано», і людина
   * створила б той самий запис удруге. Чи він є, каже сама форма: стадія
   * «перевірка» буває й за невідомої долі.
   */
  const giveCreated = () => {
    const key = form.current?.getState().key
    if (over.current || key === undefined) return
    over.current = true
    latest.current.onCreated(key)
  }
  return createElement(
    HostWindow,
    {
      label: title(`catalog.${object}`, entry.title, entry.name),
      onClose() {
        giveCreated()
        if (over.current) return
        over.current = true
        onClose()
      },
      finalFocus,
      openCard,
      // Без ключа (його дає сервер, а відповідь загубилась) вікно лишається й
      // каже, що запис створено.
      onSaved: giveCreated,
    },
    createElement(HostNewCard, {
      object,
      initial,
      scope,
      inWindow: true,
      formRef: form,
    })
  )
}
