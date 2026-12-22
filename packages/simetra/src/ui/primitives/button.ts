import { Button as BaseButton } from "@base-ui/react/button"
import {
  createElement,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react"

export interface ButtonProps {
  variant?: "primary" | "secondary" | "ghost"
  /** An action in flight: the button keeps its width and takes no second press. */
  busy?: boolean
  disabled?: boolean
  type?: "button" | "submit"
  onClick?(): void
  ref?: Ref<HTMLButtonElement>
  children?: ReactNode
}

/**
 * The platform button. A disabled or busy one is `aria-disabled` and keeps the
 * focus.
 */
export function Button(props: ButtonProps): ReactElement {
  const { variant = "secondary", busy = false, type = "button" } = props
  return createElement(
    BaseButton,
    {
      ref: props.ref,
      type,
      className: "simetra-button",
      // Розкладом: тип Base UI не знає атрибутів `data-*`.
      ...{ "data-variant": variant },
      "aria-busy": busy || undefined,
      disabled: busy || props.disabled === true,
      // Рідний `disabled` скинув би фокус на `body`, щойно кнопку вимкнено
      // після власного натиску (спека візуальної мови §5.10).
      focusableWhenDisabled: true,
      onClick: props.onClick,
    },
    props.children
  )
}
