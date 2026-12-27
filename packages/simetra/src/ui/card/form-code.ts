import { createElement, useEffect, useState, type ReactElement } from "react"
import {
  loadObjectForm,
  objectFormChange,
  type FormController,
  type ObjectForm,
} from "simetra/ui/model"
import { useObjectFormLoader } from "../catalog"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Notice } from "../primitives/notice"

/** A failure of the form code of an object: it did not load, or it threw. */
export interface FormCodeFailure {
  readonly object: string
  readonly phase: "load" | "change"
}

const untold = () => {}

/**
 * The one place that hears of every {@link FormCodeFailure}, for the journal.
 */
// Журналу рантайм даних T5 ще не дає: запис під'єднують тут, і лише тут.
export const useFormCodeFailed = (): ((failure: FormCodeFailure) => void) =>
  untold

/** The ports of the form code for a controller; none for an object without it. */
export function useFormCodePorts(object: string): {
  handler?: () => ObjectForm["change"] | undefined
  onHandlerError?: () => void
} {
  const loader = useObjectFormLoader(object)
  const failed = useFormCodeFailed()
  return loader === undefined
    ? {}
    : {
        handler: () => objectFormChange(loader),
        onHandlerError: () => failed({ object, phase: "change" }),
      }
}

/** The load of the form code that did not succeed. */
interface LoadFailure {
  /** The stable code of the failure, when it has one. */
  readonly code: string | undefined
  /** The module is being asked for again. */
  readonly busy: boolean
  retry(this: void): void
}

const codeOf = (error: unknown): string | undefined => {
  const { code } = (error ?? {}) as { code?: unknown }
  return typeof code === "string" ? code : undefined
}

/**
 * Loads the form code of `object` for a mounted form and runs what the person
 * has completed meanwhile. A page has loaded it already; a window and a page
 * that came as the HTML of the server load it here.
 */
export function useFormCode(
  object: string,
  form: FormController
): LoadFailure | undefined {
  const loader = useObjectFormLoader(object)
  const failed = useFormCodeFailed()
  const [attempt, setAttempt] = useState(0)
  // Лише з ефекту: сервер і перший кадр браузера показують одне й те саме.
  const [failure, setFailure] = useState<{ attempt: number; code?: string }>()
  useEffect(() => {
    // Форма, яка обробника не кличе, і коду не чекає.
    if (loader === undefined || form.handlerReady === undefined) return
    let mounted = true
    void loadObjectForm(object, loader).then(
      () => {
        if (!mounted) return
        setFailure(undefined)
        form.handlerReady?.()
      },
      (error: unknown) => {
        if (!mounted) return
        const code = codeOf(error)
        setFailure({ attempt, ...(code === undefined ? {} : { code }) })
        failed({ object, phase: "load" })
      }
    )
    return () => void (mounted = false)
  }, [object, loader, form, attempt, failed])
  return (
    failure && {
      code: failure.code,
      busy: failure.attempt !== attempt,
      retry: () => setAttempt((last) => last + 1),
    }
  )
}

/**
 * Says that the dependent values on the screen may be old and who counts them.
 * The region stands always: a screen reader announces a change of its content.
 */
export function FormCodeNotice(props: {
  load: LoadFailure | undefined
  /** `handlerFailed` of the form. */
  handlerFailed: boolean
}): ReactElement {
  const { load, handlerFailed } = props
  const { message } = useTexts()
  const what =
    load !== undefined
      ? "form.codeNotLoaded"
      : handlerFailed
        ? "form.codeFailed"
        : undefined
  return createElement(
    "div",
    { "aria-live": "polite" },
    what === undefined
      ? null
      : createElement(
          "div",
          {
            className: "simetra-card__form-code",
            "data-form-code": load === undefined ? "change" : "load",
          },
          createElement(
            Notice,
            {
              tone: "warning",
              ...(load?.code === undefined ? {} : { code: load.code }),
              actions:
                load === undefined
                  ? null
                  : createElement(
                      Button,
                      { onClick: load.retry, busy: load.busy },
                      message("action.retry")
                    ),
            },
            `${message(what)} ${message("form.serverCounts")}`
          )
        )
  )
}
