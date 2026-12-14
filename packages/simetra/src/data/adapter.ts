import {
  CommandFailure,
  wireReadPartsResultSchema,
  type DatabaseProvider,
  type SourceAdapter,
  type WireReadPart,
  type WireReadParts,
} from "simetra/model"
import { runtimeHandleOf, type RuntimeHandle } from "./runtime/handle"
import type { DataRuntime } from "./runtime/runtime"
import type { ServerPort } from "./store/source"

/**
 * The Server Function source adapter (`docs/architecture/data-read.md`
 * «Адаптер джерела»): the parts go through the runtime transport wrapper as one
 * `read` request; a failure of the whole request is a `CommandFailure` of the
 * same code, a failure of a part stays in its item.
 */
export function createServerFunctionAdapter(
  runtime: DataRuntime
): ServerFunctionAdapter {
  return serverFunctionAdapter(runtimeHandleOf(runtime).send)
}

/**
 * The Server Function adapter: besides the parts of its objects it takes the
 * parts without an object (the catalog `version`), which the core source
 * puts in the same request.
 */
export interface ServerFunctionAdapter extends SourceAdapter {
  read(items: readonly WireReadPart[]): Promise<WireReadParts>
}

/**
 * The Server Function adapter over a transport wrapper; `createDataRuntime`
 * builds its default source with it before the runtime handle exists.
 */
export function serverFunctionAdapter(
  send: RuntimeHandle["send"]
): ServerFunctionAdapter {
  return {
    // Сервер повертає `included` сам (`docs/architecture/data-read.md`
    // «Запит читання»).
    capabilities: { include: true },
    async read(items) {
      const value = await send({ type: "read", items: [...items] })
      // Значення — від сервера, а не від ядра: форму перевіряє схема, і
      // хибна відповідь — дефект сервера (`command.internal`), а не
      // `TypeError` на чужому полі. Помилки частин мапить джерело ядра.
      const parsed = wireReadPartsResultSchema.safeParse(value)
      if (!parsed.success) {
        throw new CommandFailure({ code: "command.internal" })
      }
      return parsed.data
    },
  }
}

/**
 * The Server Function side of what never goes through a source adapter
 * (`docs/architecture/data-read.md` «Адаптер джерела»): a `run` request through
 * the transport wrapper, and the `read` of the same adapter, so that the core
 * source can tell the objects it serves and put the catalog `version` in their
 * request.
 */
export function serverFunctionPort(
  send: RuntimeHandle["send"],
  adapter: ServerFunctionAdapter
): ServerPort {
  return {
    run: ({ operation, kernels }) => send({ type: "run", operation, kernels }),
    read: adapter.read,
  }
}

// Таблиця вибору за профілем (читання даних «Адаптер джерела»): новий профіль у
// `DATABASE_PROVIDERS` без рядка тут — помилка типів, тож вибір для нього
// робиться явно. Адаптер PostgREST для `supabase` — рішення блоку B4.
const DEFAULT_SOURCE: Record<DatabaseProvider, "serverFunction"> = {
  supabase: "serverFunction",
  postgres: "serverFunction",
}

/**
 * Picks the source adapter: the application override, otherwise the default
 * of the database profile (Server Function for every profile until B4).
 */
export function selectSource(options: {
  profile: DatabaseProvider
  override?: SourceAdapter
  serverFunction: SourceAdapter
}): SourceAdapter {
  if (options.override !== undefined) return options.override
  return { serverFunction: options.serverFunction }[
    DEFAULT_SOURCE[options.profile]
  ]
}
