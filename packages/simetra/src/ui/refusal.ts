import { createElement, useState } from "react"
import type { MetadataRef } from "simetra/model"
import {
  applicationReason,
  consequenceText,
  refusalPlaces,
  refusalReasons,
  type CardWriteError,
} from "simetra/ui/model"
import { useKnownCatalog } from "./catalog"
import { inputRefusalText } from "./fields/input-refusal"
import { useTextOptions, useTexts } from "./messages"
import { Button } from "./primitives/button"
import { toldWithoutPlace, usePlaceWords } from "./refusal-place"

type RefusalError = Parameters<typeof consequenceText>[0]

/**
 * The text of an error for a person, in the language of `MessagesProvider`
 * (`en` without it), never its code. The reason an application gave in
 * `ctx.reject` stands as it is, instead of the text of the code and of
 * `translate`, in whatever language there is. Of several reasons it says the
 * first one, with the title of its place under a `CatalogProvider`, and how many
 * more there are; `refusalReasons` of `simetra/ui/model` gives each of them.
 * Needs no session and no data runtime.
 * The properties are the public contract, not the markup.
 */
export function RefusalText(props: {
  /** A refusal of a command or of the data runtime; `fate` of a write decides before the code. */
  error: RefusalError
  /** The object of the form that sent the write: a conflict of another object then has its own text. */
  object?: MetadataRef
}) {
  const { message } = useTexts()
  const options = useTextOptions()
  const catalog = useKnownCatalog()
  const wordsOf = usePlaceWords()
  const textOf = (error: RefusalError): string => {
    const reason = applicationReason(error, options)
    if (reason !== undefined) return reason
    const { key, params } = consequenceText(error, props.object)
    // Відмову вводу дає саме поле: порад команди вона не потребує.
    const own = inputRefusalText(error)
    if (own === undefined) return message(key, params)
    // Межу числа каже саме поле.
    const { detail } = error as { readonly detail?: string }
    return detail === undefined
      ? message(own, params)
      : `${message(own)} ${detail}.`
  }
  const [first = props.error, ...rest] = refusalReasons(props.error)
  // Відмові з однією причиною місце називає той, хто її показує.
  if (first === props.error) return textOf(first)
  const object = first.object ?? props.object
  const entry = object && catalog?.byRef.get(`${object.kind}.${object.name}`)
  const [at] =
    entry === undefined ? [] : refusalPlaces(first as CardWriteError, entry)
  const place = entry && at && wordsOf(entry, at)
  const said =
    place === undefined
      ? textOf(toldWithoutPlace(first))
      : `${place}: ${textOf(first)}`
  // З кількох проблем одного місця лишилась одна причина.
  if (rest.length === 0) return said
  // Обрізаний перелік справжнього числа не знає.
  const more =
    "problemsTruncated" in first && first.problemsTruncated === true
      ? "refusal.moreThan"
      : "refusal.more"
  // Слова застосунку крапки в кінці можуть не мати.
  return `${/[.!?…]$/.test(said) ? said : `${said}.`} ${message(more, { count: String(rest.length) })}`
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
