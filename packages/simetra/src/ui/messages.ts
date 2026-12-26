import {
  createContext,
  createElement,
  useContext,
  useMemo,
  type ReactNode,
} from "react"

import {
  resolveText,
  resolveTitle,
  type MessageKey,
  type TextOptions,
  type Translate,
} from "simetra/ui/model"
import type { LocalizedString } from "simetra/model"

// Без провайдера — типова мова: компонент працює й у тесті без обгортки.
const TextContext = createContext<TextOptions>({ locale: "en" })

/**
 * Sets the interface language of the hosts in the subtree and, optionally, the
 * text function of the application (see `resolveText` of `simetra/ui/model`).
 */
export function MessagesProvider(props: {
  locale: string
  translate?: Translate
  children?: ReactNode
}) {
  const { locale, translate } = props
  const value = useMemo(() => ({ locale, translate }), [locale, translate])
  return createElement(TextContext.Provider, { value }, props.children)
}

/** Мова й переклад піддерева для функцій без React; не публічний API. */
export const useTextOptions = (): TextOptions => useContext(TextContext)

/** Тексти хостів у мові піддерева; не публічний API. */
export function useTexts() {
  const options = useContext(TextContext)
  return useMemo(
    () => ({
      message: (key: MessageKey, params?: Readonly<Record<string, string>>) =>
        resolveText(key, options, params),
      title: (key: string, title: LocalizedString | undefined, name: string) =>
        resolveTitle(key, title, name, options),
    }),
    [options]
  )
}
