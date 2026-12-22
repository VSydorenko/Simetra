import { useState } from "react"
import { consequenceText, errorCodeOf, resolveText } from "simetra/ui/model"
import { acceptFromFragment, type AcceptResult } from "./accept-invitation"
import { CopyCodeButton } from "./root-view"
import { acceptInvitationFn } from "./server/invitation-fn"

/**
 * Відмова прийняття: текст наслідку, де доля `unknown` чи `applied` старша за
 * код, — порада коду «спробуйте ще раз» тоді дала б дубль.
 */
export function InvitationRefusal({
  refusal,
}: {
  refusal: Pick<Extract<AcceptResult, { ok: false }>, "code" | "fate">
}) {
  const { key, params } = consequenceText({
    code: errorCodeOf(refusal.code),
    fate: refusal.fate,
  })
  return (
    <>
      <p role="alert">{resolveText(key, { locale: "en" }, params)}</p>
      <CopyCodeButton code={refusal.code} />
    </>
  )
}

/**
 * Сторінка прийняття запрошення. Секрет у фрагменті адреси читається лише
 * після натискання кнопки (спека запрошень §5): відкриття посилання, префетч чи попередній
 * перегляд пошти нічого не приймають.
 */
export function AcceptInvitationView({
  accept = () =>
    acceptFromFragment({
      hash: () => window.location.hash,
      call: (request) => acceptInvitationFn(request),
      clearFragment: () =>
        window.history.replaceState(
          null,
          "",
          window.location.pathname + window.location.search
        ),
    }),
}: {
  accept?: () => Promise<AcceptResult>
}) {
  const [result, setResult] = useState<AcceptResult | undefined>()
  const [busy, setBusy] = useState(false)

  async function onAccept() {
    setBusy(true)
    setResult(await accept())
    setBusy(false)
  }

  return (
    <main>
      <h1>Invitation</h1>
      {result?.ok === true ? (
        <p data-accepted>Invitation accepted.</p>
      ) : (
        <>
          <button type="button" disabled={busy} onClick={() => void onAccept()}>
            Accept invitation
          </button>
          {result !== undefined && <InvitationRefusal refusal={result} />}
        </>
      )}
    </main>
  )
}
