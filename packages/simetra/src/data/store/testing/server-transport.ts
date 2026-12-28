import {
  CommandFailure,
  errorToWire,
  type DataRequest,
  type DataResponse,
  type DataTransport,
  type WireCommandError,
  type WireFillRequest,
  type WireWriteError,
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
  const state = {
    hold: false,
    fill: undefined as
      ((request: WireFillRequest) => Promise<unknown>) | undefined,
  }
  const answer = async (body: DataRequest): Promise<DataResponse> => {
    const reply = replies.shift()
    if (reply instanceof Error) throw reply
    if (reply !== undefined) return reply
    const { request } = body
    // Звіту й заповнення фейк не рахує: їхню відповідь тест кладе в `replies`.
    if (request.type === "fill" && state.fill !== undefined)
      return state.fill(request).then(ok, (error: unknown) => {
        if (error instanceof CommandFailure)
          return failed(
            errorToWire(fake.index, error.error) as WireCommandError
          )
        throw error
      })
    if (request.type === "report" || request.type === "fill")
      throw new Error(
        `the fake server answers no ${request.type}: put a reply first`
      )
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
        // Долю відмови `run` ставить сервер фейка; відмова без неї —
        // не-конверт, як і в застосунку (`docs/architecture/client-write.md` «Помилки»).
        // Об'єкт відмови на дроті — UUID, як його кодує обробник даних.
        const wire = errorToWire(fake.index, error.error)
        return request.type === "run"
          ? failedWrite(wire as WireWriteError)
          : failed(wire as WireCommandError)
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
    /** Answers `fill` as the application would: the value, or a `CommandFailure`. */
    set fill(answer: NonNullable<typeof state.fill>) {
      state.fill = answer
    },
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
