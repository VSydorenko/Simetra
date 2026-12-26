import { Button as BaseButton } from "@base-ui/react/button"
import { createElement, type ReactElement, type ReactNode } from "react"

export interface ButtonProps {
  variant?: "primary" | "secondary" | "ghost"
  /** An action in flight: the button keeps its width and takes no second press. */
  busy?: boolean
  disabled?: boolean
  /** The button is one of a set and says whether it is the chosen one. */
  pressed?: boolean
  type?: "button" | "submit"
  onClick?(): void
  /** The name of a button that shows only an icon. */
  "aria-label"?: string | undefined
  /** The hint under the mouse; an icon alone does not say what it does. */
  title?: string | undefined
  /** The `id` of the text that says why the button is disabled. */
  "aria-describedby"?: string | undefined
  /** The button opens and closes a part of the screen. */
  "aria-expanded"?: boolean | undefined
  /** The `id` of that part while it is open. */
  "aria-controls"?: string | undefined
  children?: ReactNode
  /** A marker of the application on the element. */
  [marker: `data-${string}`]: string | undefined
}

/**
 * The platform button: any action of a screen. A disabled or busy one is
 * `aria-disabled` and keeps the focus. A disabled `submit` still submits its
 * form natively before hydration, so the form declares `method="post"`. There
 * is no `className` or `style`: the theme tokens change the look.
 */
export function Button(props: ButtonProps): ReactElement {
  const {
    variant = "secondary",
    busy = false,
    disabled = false,
    pressed,
    type = "button",
    onClick,
    children,
    ...rest
  } = props
  // Лише `data-*`: типи пропускають зайву властивість зі змінної чи JSX, а
  // `aria-disabled={false}` сказав би скринрідеру, що вимкнена кнопка діє.
  const markers = Object.fromEntries(
    Object.entries(rest).filter(([name]) => name.startsWith("data-"))
  )
  return createElement(
    BaseButton,
    {
      type,
      // Розкладом: тип Base UI не знає атрибутів `data-*`.
      ...markers,
      ...{ "data-variant": variant },
      className: "simetra-button",
      "aria-busy": busy || undefined,
      "aria-pressed": pressed,
      "aria-label": props["aria-label"],
      title: props.title,
      "aria-describedby": props["aria-describedby"],
      "aria-expanded": props["aria-expanded"],
      "aria-controls": props["aria-controls"],
      disabled: busy || disabled,
      // Рідний `disabled` скинув би фокус на `body`, щойно кнопку вимкнено
      // після власного натиску (спека візуальної мови §5.10).
      focusableWhenDisabled: true,
      onClick,
    },
    children
  )
}
