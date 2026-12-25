import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../messages"
import type { SettingsDocument } from "./documents"

type Reason = Extract<SettingsDocument, { state: "unreadable" }>["reason"]

const TEXTS: Readonly<Record<Reason, MessageKey>> = {
  "format-unknown": "state.documentNewer",
  damaged: "state.documentDamaged",
}

/**
 * Why a settings document cannot be shown and what the person can do, in the
 * language of `MessagesProvider` (`en` without it): the text of `reason` of an
 * `unreadable` `SettingsDocument`. The properties are the public contract, not
 * the markup.
 */
export function UnreadableText(props: { reason: Reason }) {
  return useTexts().message(TEXTS[props.reason])
}
