import { createContext, createElement, useContext, type ReactNode } from "react"

import { en, uk } from "simetra/ui/model"

export type MessageKey = keyof typeof en

export type Locale = "en" | "uk"

/** UI texts per locale; `en` is the default. */
export const MESSAGES: Record<Locale, Record<MessageKey, string>> = { en, uk }

// Без провайдера — типова локаль: компонент працює й у тесті без обгортки.
const LocaleContext = createContext<Locale>("en")

/** Selects the locale for `useMessage` in the subtree. */
export function MessagesProvider(props: {
  locale: Locale
  children?: ReactNode
}) {
  return createElement(
    LocaleContext.Provider,
    { value: props.locale },
    props.children
  )
}

/** Text for `key` in the current locale (`en` without a provider). */
export function useMessage(key: MessageKey): string {
  return MESSAGES[useContext(LocaleContext)][key]
}
