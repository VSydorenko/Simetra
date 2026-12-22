import { createElement } from "react"
import type { CommandError } from "simetra/model"
import type { DataError } from "simetra/data"
import { consequenceText } from "simetra/ui/model"
import { useTexts } from "./messages"

/** A refusal a host shows: of a command or of the data runtime. */
type Refused = CommandError | DataError

/** Текст наслідку помилки мовою піддерева замість її коду (UI-3а). */
export function RefusalText(props: { error: Refused }) {
  const { key, params } = consequenceText(props.error)
  return useTexts().message(key, params)
}

/**
 * «Скопіювати код» для підтримки: самого коду на сторінці немає (UI-3а,
 * Р-475а-11).
 */
export function CopyCodeButton(props: { code: string }) {
  const { message } = useTexts()
  return createElement(
    "button",
    {
      type: "button",
      onClick: () => {
        // У небезпечному контексті `clipboard` немає: дія мовчки нічого не
        // робить, як і відмова браузера.
        void navigator.clipboard?.writeText(props.code).catch(() => {})
      },
    },
    message("action.copyCode")
  )
}
