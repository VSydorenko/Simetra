import { useState } from "react"
import { acceptFromFragment, type AcceptResult } from "./accept-invitation"
import { acceptInvitationFn } from "./server/invitation-fn"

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
          {result !== undefined && <p role="alert">{result.code}</p>}
        </>
      )}
    </main>
  )
}
