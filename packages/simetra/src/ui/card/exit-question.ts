import {
  createElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react"
import { exitAnswer, type ExitRisk } from "simetra/ui/model"
import { useTexts } from "../messages"
import { useNavigation, type ExitBy, type ExitGuard } from "../navigation"
import { Button } from "../primitives/button"

interface StoppedMove {
  readonly proceed: () => void
  readonly by: ExitBy
  /** The card has committed a frame that shows this move. */
  seen?: true
}

/**
 * Guards the exits of a card and returns the question to render, `null`
 * while there is none. `atRisk` answers for the moment of the call and is
 * stable; `purged` — the view of the card was closed.
 */
export function useExitQuestion(
  atRisk: () => ExitRisk,
  purged: boolean
): ReactElement | null {
  // Зупинений перехід — у посиланні, бо сторож відповідає між кадрами; стан
  // лише дає кадр, у якому факт буде прочитано знову.
  const held = useRef<StoppedMove | undefined>(undefined)
  const [stopped, setStopped] = useState<StoppedMove | undefined>(undefined)
  const unmounted = useRef(false)

  const hold = useCallback((move: StoppedMove | undefined) => {
    held.current = move
    setStopped(move)
  }, [])
  // Одноразовість — тут: перехід забуто раніше, ніж його повторено.
  const take = useCallback(() => {
    const move = held.current
    hold(undefined)
    return move
  }, [hold])
  // Втрачати вже нічого: посилання повторюється саме, а «Назад» і «Вперед»
  // забуто — їх відкіт у браузері ще може тривати.
  const release = useCallback(() => {
    const move = take()
    if (move?.by === "link") move.proceed()
  }, [take])
  // Картку закрито: повторюється лише перехід, зупинений у тому самому такті,
  // — це перенаправлення на вхід. Уже показаний питанням чи очікуванням
  // застарів і побіг би поруч із цим перенаправленням.
  const close = useCallback(() => {
    if (held.current?.seen === true) take()
    else release()
  }, [release, take])

  const guard = useMemo<ExitGuard>(
    () => ({
      inApp(proceed, by) {
        // Блокувальник застосунку міг тримати перехід, доки картку
        // розмонтовано: зупинений тут, він не повторився б ніколи.
        if (unmounted.current || exitAnswer(atRisk(), "inApp") === "leave") {
          take()
          return "leave"
        }
        hold({ proceed, by })
        return "stay"
      },
      unload: () => exitAnswer(atRisk(), "unload") !== "leave",
    }),
    [atRisk, hold, take]
  )
  useNavigation().useExitGuard(guard)

  // Кожен кадр, без залежностей: факт міг стати `nothing` між зупинкою й
  // кадром, і порівняння з попереднім кадром цього не побачило б.
  useEffect(() => {
    const move = held.current
    if (move === undefined) return
    if (exitAnswer(atRisk(), "inApp") !== "leave") {
      // Лише перехід, який показав саме цей кадр: перенаправлення на вхід,
      // зупинене між кадром і його ефектом, ще ніхто не бачив.
      if (stopped === move) move.seen = true
    } else if (purged) close()
    else release()
  })
  useEffect(() => {
    unmounted.current = false
    return () => {
      unmounted.current = true
      close()
    }
  }, [close])

  return stopped !== undefined && exitAnswer(atRisk(), "inApp") === "ask"
    ? createElement(ExitDialog, {
        onStay: take,
        onLeave: () => take()?.proceed(),
      })
    : null
}

function ExitDialog(props: { onStay(): void; onLeave(): void }): ReactElement {
  const { onStay, onLeave } = props
  const { message } = useTexts()
  const id = useId()
  const ref = useRef<HTMLDialogElement>(null)
  // `close()` до того, як React прибере елемент: лише він повертає фокус туди,
  // де той був.
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return createElement(
    "dialog",
    {
      ref,
      className: "simetra-dialog",
      "data-region": "exit-question",
      "aria-labelledby": `${id}-title`,
      "aria-describedby": `${id}-text`,
      onCancel: onStay,
      // Браузер може закрити вікно й без `cancel` (повторний Esc): перехід не
      // повинен лишитися зупиненим без питання. Подія власного `close()`
      // під повторним відкриттям ефекту — не відповідь.
      onClose: (event: { currentTarget: HTMLDialogElement }) => {
        if (!event.currentTarget.open) onStay()
      },
    },
    createElement(
      "h2",
      { id: `${id}-title`, className: "simetra-dialog__title" },
      message("exit.title")
    ),
    createElement(
      "p",
      { id: `${id}-text`, className: "simetra-dialog__text" },
      message("exit.text")
    ),
    createElement(
      "div",
      { className: "simetra-dialog__actions" },
      createElement(Button, { onClick: onStay }, message("exit.stay")),
      createElement(Button, { onClick: onLeave }, message("exit.leave"))
    )
  )
}
