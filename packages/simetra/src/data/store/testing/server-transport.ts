import {
  CommandFailure,
  type DataRequest,
  type DataResponse,
  type DataTransport,
  type WireCommandError,
} from "simetra/model"
import { failed, failedWrite, ok } from "../../__tests__/support"
import type { FakeSource } from "./fake-source"

/*
 * Міст транспорту рантайму до фейкового сервера ядра для тестів хостів:
 * читання йдуть адаптером-перевизначенням, а запис (`run`) і `version` —
 * справжньою обгорткою `send` рантайму, як у застосунку. Тест сам вирішує,
 * коли сервер відповідає (`hold`), і може підставити відповідь (`replies`).
 */
export function serverTransport(fake: FakeSource) {
  const calls: DataRequest[] = []
  // Наступні відповіді замість сервера; `Error` — збій транспорту.
  const replies: (DataResponse | Error)[] = []
  const held: (() => void)[] = []
  const state = { hold: false }
  const answer = async (body: DataRequest): Promise<DataResponse> => {
    const reply = replies.shift()
    if (reply instanceof Error) throw reply
    if (reply !== undefined) return reply
    const { request } = body
    try {
      const value =
        request.type === "run"
          ? await fake.server.run(
              request as Parameters<FakeSource["server"]["run"]>[0]
            )
          : await fake.server.read(
              request.items as Parameters<FakeSource["server"]["read"]>[0]
            )
      return ok(value)
    } catch (error) {
      if (error instanceof CommandFailure) {
        const refusal = error.error as WireCommandError
        // Фейк відмовляє в транзакції з відкатом: запис не стався. Відповідь
        // `run` без `fate` рантайм читав би як не-конверт (П4-B §7.3).
        return request.type === "run"
          ? failedWrite({ ...refusal, fate: "not_applied" })
          : failed(refusal)
      }
      throw error
    }
  }
  const transport: DataTransport = (body) => {
    calls.push(body)
    if (!state.hold) return answer(body)
    return new Promise((resolve, reject) =>
      held.push(() => void answer(body).then(resolve, reject))
    )
  }
  return {
    transport,
    calls,
    replies,
    /** Holds every request until {@link release}. */
    set hold(value: boolean) {
      state.hold = value
    },
    release() {
      state.hold = false
      for (const go of held.splice(0)) go()
    },
  }
}

/** The `version` part answers a foreign kernel hash for `objectId`: the object turns stale-client. */
export function staleKernel(fake: FakeSource, objectId: string) {
  fake.kernelHashes[objectId] = "1".repeat(64)
}
