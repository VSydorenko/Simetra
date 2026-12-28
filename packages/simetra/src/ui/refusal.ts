import { createElement, useState } from "react"
import type { MetadataRef } from "simetra/model"
import { applicationReason, consequenceText } from "simetra/ui/model"
import { inputRefusalText } from "./fields/input-refusal"
import { useTextOptions, useTexts } from "./messages"
import { Button } from "./primitives/button"

/**
 * The text of an error for a person, in the language of `MessagesProvider`
 * (`en` without it), never its code. The reason an application gave in
 * `ctx.reject` stands as it is, instead of the text of the code and of
 * `translate`, in whatever language there is. Needs no session and no data runtime.
 * The properties are the public contract, not the markup.
 */
export function RefusalText(props: {
  /** A refusal of a command or of the data runtime; `fate` of a write decides before the code. */
  error: Parameters<typeof consequenceText>[0]
  /** The object of the form that sent the write: a conflict of another object then has its own text. */
  object?: MetadataRef
}) {
  const { key, params } = consequenceText(props.error, props.object)
  // Відмову вводу дає саме поле: порад команди вона не потребує.
  const { message } = useTexts()
  const reason = applicationReason(props.error, useTextOptions())
  if (reason !== undefined) return reason
  const own = inputRefusalText(props.error)
  if (own === undefined) return message(key, params)
  // Межу числа каже саме поле.
  const { detail } = props.error as { readonly detail?: string }
  return detail === undefined
    ? message(own, params)
    : `${message(own)} ${detail}.`
}

/**
 * A button that copies the error code for support: the page itself does not
 * show it. After a successful copy it says so in the same width. Its label is
 * in the language of `MessagesProvider` (`en` without it). Needs no session
 * and no data runtime. The properties are the public contract, not the markup.
 */
export function CopyCodeButton(props: {
  /** The code as it came, also one the platform does not know. */
  code: string
}) {
  const { message } = useTexts()
  // Скопійований код, а не прапорець: інший код ще не скопійовано.
  const [copied, setCopied] = useState<string>()
  // Дві назви в одній комірці ґратки: ширину тримає довша, а прихована не
  // входить у доступне ім'я. Стиль — у розмітці, бо кнопка працює й без
  // файлу стилів.
  const label = (text: string, hidden: boolean) =>
    createElement(
      "span",
      {
        "aria-hidden": hidden || undefined,
        style: { gridArea: "1 / 1", visibility: hidden ? "hidden" : undefined },
      },
      text
    )
  return createElement(
    Button,
    {
      variant: "ghost",
      onClick: () => {
        // У небезпечному контексті `clipboard` немає: дія мовчки нічого не
        // робить, як і відмова браузера.
        void navigator.clipboard?.writeText(props.code).then(
          () => setCopied(props.code),
          () => setCopied(undefined)
        )
      },
    },
    copied === props.code
      ? createElement(
          "span",
          { style: { display: "inline-grid" } },
          label(message("action.copyCode"), true),
          label(message("state.copied"), false)
        )
      : message("action.copyCode")
  )
}
