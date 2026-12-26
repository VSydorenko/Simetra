import { createElement, type ReactElement, type ReactNode } from "react"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "./messages"
import { Menu, type MenuChoice } from "./primitives/menu"
import { useDeviceSetting } from "./settings/device-settings"
import type { DeviceSettingKey, DeviceSettings } from "./settings/device-store"

export interface UserMenuProps {
  /** The name of the user: the accessible name of the button. */
  name: string
  /** What the button shows. */
  children?: ReactNode
  /** The sign-out runs. */
  busy?: boolean
  onSignOut: () => void
}

/** Ключ, чиї значення людина вибирає зі списку, і назва кожного. */
function useChoice<K extends DeviceSettingKey>(
  key: K,
  label: MessageKey,
  options: readonly (readonly [DeviceSettings[K] & string, MessageKey])[]
): MenuChoice {
  const { message } = useTexts()
  const [value, set] = useDeviceSetting(key)
  return {
    id: key,
    label: message(label),
    value: String(value),
    options: options.map(([one, text]) => ({
      value: one,
      label: message(text),
    })),
    onChange: (next) => {
      const chosen = options.find(([one]) => one === next)
      if (chosen !== undefined) set(chosen[0])
    },
  }
}

/**
 * The menu of the user: the theme, the density and the sign-out. The choices are
 * kept for the signed-in user in this browser, see `useDeviceSetting`.
 */
export function UserMenu(props: UserMenuProps): ReactElement {
  const { name, children, busy = false, onSignOut } = props
  const { message } = useTexts()
  const theme = useChoice("theme", "appearance.theme", [
    ["light", "appearance.light"],
    ["dark", "appearance.dark"],
    ["system", "appearance.system"],
  ])
  const density = useChoice("density", "appearance.density", [
    ["regular", "appearance.regular"],
    ["compact", "appearance.compact"],
  ])
  return createElement(
    Menu,
    {
      label: name,
      busy,
      action: "user-menu",
      wide: true,
      choices: [theme, density],
      items: [
        {
          id: "sign-out",
          label: message("action.signOut"),
          disabled: busy,
          onSelect: onSignOut,
        },
      ],
    },
    children
  )
}
