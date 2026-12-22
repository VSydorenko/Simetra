import { createContext, createElement, useContext, type ReactNode } from "react"

import { MESSAGES, type Locale, type MessageKey } from "simetra/ui/model"

export { MESSAGES, type Locale, type MessageKey }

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
