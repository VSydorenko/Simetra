import type { CatalogEntryAttribute, CommandError } from "simetra/model"
import { vi } from "vitest"
import { failedWrite } from "../../../data/__tests__/support"
import { CommandFailure } from "../../../model/runtime"
import { SECTION_ID } from "../../../model/runtime/__tests__/entries"
import type { createTestRuntime } from "../../../data/store/testing/test-runtime"

/*
 * Сервер нового запису з ТЧ `lines` для тестів форми над справжнім ядром:
 * заповнює колонки, яких запис не дав (`DEFAULT` або NULL), виконує `beforeWrite` над рядками й
 * губить запит чи відповідь. Оракул — записи на дроті й рядки фейка.
 */

type Line = Record<string, unknown>

/** Операція запису, як її несе дріт. */
interface WrittenOperation {
  readonly action: string
  readonly object: string
  readonly id?: string
  readonly values: Record<string, unknown>
  readonly tabularSections?: Record<string, Line[]>
}

export const LOST: CommandError = {
  code: "command.unavailable",
  fate: "unknown",
}

/** Пакет дроту: запис документа першим, далі його проведення. */
const operationsOf = (request: object) => {
  const { batch, operation } = request as {
    batch?: readonly [WrittenOperation, ...WrittenOperation[]]
    operation: WrittenOperation
  }
  return batch ?? ([operation] as const)
}

export function documentServer(
  { fake, wire }: Pick<ReturnType<typeof createTestRuntime>, "fake" | "wire">,
  /** Логічне ім'я об'єкта, який створює форма. */
  object: string,
  /** `DEFAULT` колонок ТЧ: літерали тесту, а не правило клієнта. */
  lineDefaults: Line = {}
) {
  const entry = fake.index.byRef.get(object)!
  const section = entry.tabularSections.find(({ id }) => id === SECTION_ID)
  // Колонка без `DEFAULT`, якої запис не дав, у базі — NULL, а не відсутня.
  const empty = (attributes: readonly CatalogEntryAttribute[] = []) =>
    Object.fromEntries(
      attributes.flatMap(({ column, pair }) => [
        [column, null],
        ...(pair === undefined ? [] : [[pair.typeColumn, null]]),
      ])
    )
  // Фейк, як сервер, відмовляє рядку з колонкою поза правом вставки.
  const lineEmpty = empty(section?.attributes.filter((a) => a.insert))
  const served = fake.server.run.bind(fake.server)
  type Run = typeof fake.server.run
  let written = 0
  let beforeWrite = (lines: readonly Line[]): readonly Line[] => lines
  const run: Run = async (request) => {
    // Поле, якого не дали, база заповнює сама; фейк колонок не знає.
    const [operation, ...later] = operationsOf(request)
    const lines = beforeWrite(
      operation.tabularSections?.[SECTION_ID] ?? []
    ).map((line) => ({
      ...lineEmpty,
      ...lineDefaults,
      ...line,
    }))
    const filled =
      operation.object === entry.id
        ? {
            ...operation,
            values: {
              // Зміна чужих колонок не чіпає.
              ...(operation.action === "create" ? empty(entry.attributes) : {}),
              ...operation.values,
            },
            ...(lines.length === 0
              ? {}
              : { tabularSections: { [SECTION_ID]: lines } }),
          }
        : operation
    const value = await served({
      ...request,
      ...(later.length === 0
        ? { operation: filled }
        : { batch: [filled, ...later] }),
    } as unknown as Parameters<Run>[0])
    written++
    return value
  }
  fake.server.run = run
  const once = (answer: Run) =>
    vi.spyOn(fake.server, "run").mockImplementationOnce(answer)
  const runs = () =>
    wire.calls.flatMap(({ request }) =>
      request.type === "run" ? [operationsOf(request)[0]] : []
    )
  return {
    /** Що `beforeWrite` застосунку робить із рядками, колонками бази. */
    hook: (change: typeof beforeWrite) => void (beforeWrite = change),
    runs,
    /** Рядки ТЧ, які несла кожна спроба. */
    sent: () => runs().map((run) => run.tabularSections?.[SECTION_ID]),
    /** Документи сервера з ключами всіх спроб: другий ключ дав би другий. */
    rows: () =>
      [...new Set(runs().map(({ id }) => id!))].flatMap(
        (id) => fake.row(object, id) ?? []
      ),
    /** Рядки єдиного документа на сервері. */
    lines: () => fake.linesOf(object, runs()[0]!.id!, "lines"),
    /** Скільки записів виконав сервер: ключ кореня клієнт не шле. */
    written: () => written,
    /** Сервер записав, а відповідь загубилась. */
    loseAnswer: () =>
      once(async (request) => {
        await run(request)
        throw new CommandFailure(LOST)
      }),
    /** Загубився сам запит. */
    loseRequest: () =>
      once(async () => {
        throw new CommandFailure(LOST)
      }),
    refuse: (error: Parameters<typeof failedWrite>[0]) =>
      wire.replies.push(failedWrite(error)),
  }
}
