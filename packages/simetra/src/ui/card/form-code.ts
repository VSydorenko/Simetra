import { createElement, useEffect, useState, type ReactElement } from "react"
import type { DataWriter } from "simetra/data"
import type { FillSource } from "simetra/model"
import { useFormCodeLog, useWriter } from "simetra/data/react"
import {
  loadObjectForm,
  objectFormChange,
  type FillPorts,
  type FormController,
  type FormFill,
  type ObjectForm,
} from "simetra/ui/model"
import { useObjectFormLoader } from "../catalog"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Notice } from "../primitives/notice"
import { RefusalText } from "../refusal"

/** The port `fill` of a controller over the writer of the runtime. */
const fillPort =
  (
    writer: DataWriter,
    object: string,
    scope: string | undefined,
    source: FillSource | undefined
  ): NonNullable<FillPorts["fill"]> =>
  ({ key, cause, content }, options) =>
    writer.fill(
      {
        object,
        target:
          key === undefined
            ? { new: true, ...(scope === undefined ? {} : { scope }) }
            : { id: key },
        cause,
        // Джерело судить лише відкриття: далі змінює вже людина.
        ...(source === undefined || cause.type !== "new" ? {} : { source }),
        content,
      },
      options
    )

/**
 * The ports of the dependent values for a controller: the form code of the
 * object, when it has one, and the values the server fills in. `scope` — that of
 * a new record.
 */
export function useFormCodePorts(
  object: string,
  scope?: string,
  source?: FillSource
): FillPorts & {
  handler?: () => ObjectForm["change"] | undefined
  onHandlerError?: (error: unknown) => void
} {
  const loader = useObjectFormLoader(object)
  const log = useFormCodeLog()
  const writer = useWriter()
  return {
    fill: fillPort(writer, object, scope, source),
    ...(loader === undefined
      ? {}
      : {
          handler: () => objectFormChange(loader),
          onHandlerError: (error) => log({ object, phase: "change", error }),
        }),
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
  const log = useFormCodeLog()
  const [attempt, setAttempt] = useState(0)
  // Лише з ефекту: сервер і перший кадр браузера показують одне й те саме.
  const [failure, setFailure] = useState<{ attempt: number; code?: string }>()
  useEffect(() => {
    if (loader === undefined) return
    let mounted = true
    void loadObjectForm(object, loader).then(
      () => {
        if (!mounted) return
        setFailure(undefined)
        form.handlerReady()
      },
      (error: unknown) => {
        if (!mounted) return
        const code = codeOf(error)
        setFailure({ attempt, ...(code === undefined ? {} : { code }) })
        log({ object, phase: "load", error })
      }
    )
    return () => void (mounted = false)
  }, [object, loader, form, attempt, log])
  return (
    failure && {
      code: failure.code,
      busy: failure.attempt !== attempt,
      retry: () => setAttempt((last) => last + 1),
    }
  )
}

/**
 * Says that the dependent values may be old, so the person checks them.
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
            `${message(what)} ${message("form.valuesMayBeOld")}`
          )
        )
  )
}

/**
 * Says that the server did not fill the values in. While it does, the status of
 * the card says so. The region stands always, as in {@link FormCodeNotice}.
 */
export function FormFillNotice(props: {
  fill: FormFill
  /** The new record has a source: opens the form without it. */
  onWithoutSource?: (() => void) | undefined
}): ReactElement {
  const { error, opening, retry, dropped } = props.fill
  const { onWithoutSource } = props
  // Відмову про саму ціль сервер називає операцією, про джерело — ні.
  const lost =
    opening &&
    onWithoutSource !== undefined &&
    error?.code === "command.forbidden" &&
    error.operation === undefined
  const { message } = useTexts()
  return createElement(
    "div",
    { "aria-live": "polite" },
    error === undefined
      ? null
      : createElement(
          "div",
          { className: "simetra-card__form-code", "data-form-fill": "failed" },
          createElement(
            Notice,
            {
              tone: "warning",
              code: error.code,
              actions: [
                lost &&
                  createElement(
                    Button,
                    {
                      key: "without",
                      "data-action": "without-source",
                      onClick: onWithoutSource,
                    },
                    message("form.withoutSource")
                  ),
                createElement(
                  Button,
                  { key: "retry", onClick: () => void retry?.() },
                  message("action.retry")
                ),
              ],
            },
            lost
              ? message("form.sourceUnavailable")
              : [
                  `${message(opening ? "form.openingFailed" : "form.fillFailed")} `,
                  createElement(RefusalText, { key: "why", error }),
                  dropped ? ` ${message("state.notSaved")}` : null,
                ]
          )
        )
  )
}
