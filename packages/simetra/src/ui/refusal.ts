import { createElement } from "react"
import { consequenceText } from "simetra/ui/model"
import { useTexts } from "./messages"

/**
 * The text of an error for a person, in the language of `MessagesProvider`
 * (`en` without it), never its code. Needs no session and no data runtime.
 * The properties are the public contract, not the markup: the interface
 * primitives will replace the look (#492).
 */
export function RefusalText(props: {
  /** A refusal of a command or of the data runtime; `fate` of a write decides before the code. */
  error: Parameters<typeof consequenceText>[0]
}) {
  const { key, params } = consequenceText(props.error)
  return useTexts().message(key, params)
}

/**
 * A button that copies the error code for support: the page itself does not
 * show it. Its label is in the language of `MessagesProvider` (`en` without
 * it). Needs no session and no data runtime. The properties are the public
 * contract, not the markup: the interface primitives will replace the look
 * (#492).
 */
export function CopyCodeButton(props: {
  /** The code as it came, also one the platform does not know. */
  code: string
}) {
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
