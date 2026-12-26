import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { exitAnswer, type ExitRisk } from "simetra/ui/model"
import {
  useNavigation,
  type ExitBy,
  type ExitGuard,
  type ProceedExit,
} from "./navigation"
import { useReportUnsaved } from "./unsaved"

/** What {@link useExitQuestion} asks its screen; both are read at the moment of the call. */
export interface ExitQuestionInput {
  /**
   * What leaving would lose now. It runs at the moment of the exit, between
   * frames: read the fact from a ref or a store, not from state captured by
   * the last render. It need not be stable.
   */
  atRisk(): ExitRisk
  /**
   * Whether the view was closed for good, as at the end of a session: once
   * nothing is at risk, a stopped exit is then forgotten, not repeated.
   */
  closed?(): boolean
}

/** The question to draw and its answers. The functions are stable. */
export interface ExitQuestion {
  /** Whether to show the question. */
  readonly asking: boolean
  /** Forgets the stopped exit; also the answer when the dialog closes without one (Esc). */
  stay(): void
  /** Leaves: repeats the stopped exit, at most once. */
  leave(): void
  /**
   * An exit that keeps the address, such as closing a dialog or a preview.
   * `proceed` only closes the view, at most once: at once when nothing is at
   * risk, by itself after a save in flight succeeds, or on {@link leave}.
   * Unmounting forgets a stopped exit. A close that changes the address needs
   * no `exit`: the navigation guards it.
   */
  exit(proceed: () => void): void
}

interface StoppedExit {
  readonly proceed: ProceedExit
  readonly by: ExitBy
}

/**
 * Guards the exits of a record screen and says when to ask the user; draw the
 * question with your own components. Call it once per screen, under a
 * `NavigationProvider`. The next stopped exit replaces the previous one.
 *
 * The risk is judged again on every render of the calling component, so a
 * change of the risk must render it:
 *
 * ```ts
 * const risk = useRef<ExitRisk>("nothing")
 * const [, render] = useReducer((n: number) => n + 1, 0)
 * const setRisk = (next: ExitRisk) => {
 *   risk.current = next
 *   render()
 * }
 * const question = useExitQuestion({ atRisk: () => risk.current })
 * ```
 */
export function useExitQuestion(input: ExitQuestionInput): ExitQuestion {
  // Сторож відповідає між кадрами, а функції входу нові щокадру. У фазі
  // коміту: незакомічений кадр не судить виходу показаного.
  const latest = useRef(input)
  useLayoutEffect(() => {
    latest.current = input
  })
  // Зупинений вихід — у посиланні з тієї самої причини; стан лише дає кадр,
  // у якому факт буде прочитано знову.
  const held = useRef<StoppedExit | undefined>(undefined)
  const [stopped, setStopped] = useState<StoppedExit | undefined>(undefined)
  const unmounted = useRef(false)

  const hold = useCallback((move: StoppedExit | undefined) => {
    held.current = move
    setStopped(move)
  }, [])
  // Одноразовість — тут: вихід забуто раніше, ніж його повторено.
  const take = useCallback(() => {
    const move = held.current
    hold(undefined)
    return move
  }, [hold])

  const guard = useMemo<ExitGuard>(
    () => ({
      inApp(proceed, by) {
        // Блокувальник застосунку міг тримати перехід, доки екран
        // розмонтовано: зупинений тут, він не повторився б ніколи.
        if (
          unmounted.current ||
          exitAnswer(latest.current.atRisk(), "inApp") === "leave"
        ) {
          take()
          return "leave"
        }
        hold({ proceed, by })
        return "stay"
      },
      unload: () => exitAnswer(latest.current.atRisk(), "unload") !== "leave",
    }),
    [hold, take]
  )
  useNavigation().useExitGuard(guard)
  // Позначка в рамці: той самий ризик, що й у сторожа. `saving` нею не є.
  useReportUnsaved(() => latest.current.atRisk() === "unsaved")

  // Кожен кадр, без залежностей: факт міг стати `nothing` між зупинкою й
  // кадром, і порівняння з попереднім кадром цього не побачило б.
  useEffect(() => {
    if (held.current === undefined) return
    if (exitAnswer(latest.current.atRisk(), "inApp") !== "leave") return
    const move = take()
    // Вигляд закрито: зупинений вихід застарів і побіг би поруч із
    // перенаправленням на вхід, яке сторож уже не зупиняє.
    if (latest.current.closed?.()) return
    // Втрачати вже нічого: посилання повторюється саме, а «Назад» і «Вперед»
    // забуто — їх відкіт у браузері ще може тривати.
    if (move?.by === "link") move.proceed("saved")
  })
  useEffect(() => {
    unmounted.current = false
    return () => {
      unmounted.current = true
      take()
    }
  }, [take])

  const stay = useCallback(() => void take(), [take])
  const leave = useCallback(() => take()?.proceed(), [take])
  const exit = useCallback(
    (proceed: () => void) => {
      if (guard.inApp(proceed, "link") === "leave") proceed()
    },
    [guard]
  )
  return {
    asking:
      stopped !== undefined && exitAnswer(input.atRisk(), "inApp") === "ask",
    stay,
    leave,
    exit,
  }
}
