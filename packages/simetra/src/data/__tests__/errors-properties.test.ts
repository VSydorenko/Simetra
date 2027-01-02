// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"
import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CommandFailure,
  type CatalogEntry,
  type ClientCatalog,
  type FillChange,
} from "simetra/model"
import {
  DATA_ERROR_TEXT,
  DataError,
  ident,
  isDataCallerCode,
  what,
  type DataCallerCode,
  type DataErrorCode,
} from "../errors"
import type { FillRequest } from "../fill"
import { useRows } from "../react/use-rows"
import { createRuntimeHolder } from "../runtime/holder"
import { createDataRuntime } from "../runtime/runtime"
import { writerOf } from "../data-writer"
import { failureOf } from "../store/attempts"
import { createBatcher } from "../store/batcher"
import { createCore } from "../store/core"
import { createFillCall } from "../store/fill-call"
import { mutationStatus, onMutationStatus } from "../store/mutation-status"
import { type CoreSource } from "../store/source"
import { errorOf } from "../store/subsets"
import { createFakeSource } from "../store/testing/fake-source"
import type { Mutation, MutationResult } from "../store/types"
import {
  noFill,
  OBJECTS,
  ROOT_OBJECTS,
  ORG,
  POSTING_OBJECTS,
  isCard,
  mutationOf,
  taskValues,
  TASK,
  key,
  orgMember,
  seed,
  settle,
  setup,
  task,
  watch,
} from "../store/__tests__/core-support"
import {
  K,
  cardOf,
  harness,
  mounted,
  rowOf,
  shown,
  type Harness,
} from "../store/__tests__/overlay-harness"
import {
  DAY,
  FILTER,
  RATES,
  READ_ONLY,
  rates,
  readOnly,
} from "../store/__tests__/register-write-support"
import { DEAL, byClient, dealSetup } from "../store/__tests__/foreign-support"
import { SUBJECT, answeringTransport, clientCatalog, ok } from "./support"

/*
 * Властивості повідомлень T4:
 *  - форма — над ключами `DATA_ERROR_TEXT`, без переліку випадків;
 *  - сторож — над таблицею `Record<DataErrorCode, Scenario[]>`:
 *    сценарій на кожне місце побудови коду викликає справжній API з тим самим
 *    значенням-сторожем у кожному каналі, який бере виклик, і сторожа немає в
 *    повідомленні;
 *  - прив'язка «місце → сценарій» рахує місця в коді;
 *  - код викликача ніколи не осідає в стані.
 * Повноту кодів тримає тип таблиці сценаріїв: прибраний код ламає typecheck.
 *
 * Відоме обмеження (рішення архітекторки 20.12, клас — #899): гейт ловить
 * випадкову регресію, а не навмисний обхід. Поза ним: (1) доставку сторожа
 * перевіряє заборона `void` перед викликом пробника, а не поведінка — збережене й не передане
 * значення (`const taken = p.key(...)`) проходить; (2) набір помічників
 * `HELPERS` — перелік: `refuseUnwritable` у ньому немає, тож новий його виклик
 * лічбу не змінить; (3) виклик помічника з аргументом-змінною
 * (`bad(w)`, де `w` зібрано з `ident(String(...))`) вважається літералом.
 * Ціль #899 — походження імені доводить тип; до неї ці форми судить лінза
 * безпеки рев'ю.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const CODES = Object.keys(DATA_ERROR_TEXT) as DataErrorCode[]

// ---------------------------------------------------------------- форма

describe("the shape of the text of every code", () => {
  it.each(CODES)(
    "%s: the row is one English sentence each, no milestones",
    (code) => {
      const { rule, fix } = DATA_ERROR_TEXT[code]
      expect(code).toMatch(/^data\.[a-z]+(-[a-z]+)*$/)
      for (const part of [rule, fix]) {
        // Одне речення в рядок, англійською, без внутрішніх віх і переносів.
        expect(part).toMatch(/^[A-Za-z<"`].*[.>)}"`]$/)
        expect(part).not.toMatch(/\n|\s{2}|[^\x20-\x7e…]/)
        expect(part).not.toMatch(/#\d+|\b[A-ZА-Я]-\d+/)
        expect(part).not.toMatch(/\[object/)
      }
      expect(rule.endsWith(".")).toBe(true)
    }
  )

  it.each(CODES)(
    "%s: the message is `what. rule fix (code)` with a non-empty one-line what",
    (code) => {
      const text = what`At the call site of ${ident("Catalog.Task")}`
      const message = new DataError(code, text).message
      const { rule, fix } = DATA_ERROR_TEXT[code]
      expect(message).toBe(`${text}. ${rule} ${fix} (${code})`)
      expect(message.split(code)).toHaveLength(2)
      expect(message.endsWith(`(${code})`)).toBe(true)
      expect(message).not.toMatch(/\n/)
    }
  )

  it("the codes and their channels agree with the guard", () => {
    for (const code of CODES)
      expect(isDataCallerCode(code)).toBe(
        DATA_ERROR_TEXT[code].channel === "caller"
      )
  })
})

// ------------------------------------------------------------ сценарії

/** Значення-сторож: його не повинно бути в жодному повідомленні. */
const GUARD = {
  text: "SENTINEL-5e17",
  key: "5e17e117-5e17-4e17-8e17-5e17e1175e17",
}
// Усі шматки сторожів.
const FRAGMENTS = ["5e17"]

type Channel =
  | "values"
  | "baseValues"
  | "creatorMember"
  | "payload"
  | "operand"
  | "rowKey"
  | "name"
  | "snapshot"
  | "option"

/** Видає сторожа й пам'ятає, у який канал його дали. */
class Probe {
  readonly used = new Set<Channel>()
  text(channel: Channel): string {
    this.used.add(channel)
    return GUARD.text
  }
  key(channel: Channel): string {
    this.used.add(channel)
    return GUARD.key
  }
}

type Delivery = "thrown" | "settled"

interface Scenario {
  /** Файл (від `src/data`), де стоїть місце побудови коду. */
  readonly site: string
  /** Канали, які бере виклик; `"none"` — вхідних значень немає. */
  readonly channels: readonly [Channel, ...Channel[]] | "none"
  /** Як помилка дійшла до викликача: кинута чи осіла в стані. */
  readonly delivery: Delivery
  /** Викликає справжній API; кидає помилку чи повертає її (або мутацію). */
  readonly run: (p: Probe) => unknown
}

const quiet = <T>(fn: () => T): T => {
  const log = console.error
  console.error = () => {}
  try {
    return fn()
  } finally {
    console.error = log
  }
}

const settledError = async (m: Mutation): Promise<unknown> => {
  const result: MutationResult = await m.settled
  if (result.ok) throw new Error("the mutation was not refused")
  return result.error
}

/** Ядро над каталогом і засіяним сервером. */
const coreOf = (objects: readonly CatalogEntry[] = OBJECTS) =>
  setup({ objects })

const scoped = (changes: Partial<CatalogEntry>): readonly CatalogEntry[] =>
  OBJECTS.map((o) => (o.name === "Task" ? { ...o, ...changes } : o))

// `title` не змінюється, `notes` не вставляється: кожен грант окремо.
const grants = scoped({
  attributes: task.attributes.map((a) =>
    a.name === "title"
      ? { ...a, update: false }
      : a.name === "notes"
        ? { ...a, insert: false }
        : a
  ),
})

// Довідник членства з реквізитом, якого вставка не бере.
const memberGrants = ROOT_OBJECTS.map((o) =>
  o.name === orgMember.name
    ? {
        ...o,
        attributes: o.attributes.map((a) =>
          a.name === "user" ? { ...a, insert: false } : a
        ),
      }
    : o
)

const transportOf = () => answeringTransport(ok(null)).transport

const runtimeWith = (
  options: Record<string, unknown> = {},
  catalog?: ClientCatalog
) =>
  createDataRuntime({
    catalog: catalog ?? clientCatalog(),
    transport: transportOf(),
    subject: SUBJECT,
    log: () => {},
    ...options,
  } as Parameters<typeof createDataRuntime>[0])

const EMPTY_CORE = {
  ...{ format: 1, objects: {}, sections: {} },
  ...{ subsets: [], results: [] },
}

/** Знімок SSR: рядок із ключем-сторожем, який тримає ядро над сервером. */
const rendered = async (
  k: string,
  objects: readonly CatalogEntry[] = OBJECTS
) => {
  const h = coreOf(objects)
  h.fake.insert(TASK, {
    ref: k,
    org: "00000000-0000-4000-8000-0000000000b1",
    title: "t",
    notes: "n",
  })
  watch(h.core.view({ kind: "keys", object: TASK, keys: [k] }))
  await settle()
  return JSON.parse(JSON.stringify(h.core.dehydrate())) as {
    objects: Record<string, { slots: unknown[] }>
  }
}

const freshCore = () => coreOf().core

/** Рантайм, який залишився б чужим: інший суб'єкт. */
const otherRuntime = (subject: string) =>
  createDataRuntime({
    catalog: clientCatalog(),
    transport: transportOf(),
    subject,
    log: () => {},
  })

const performOn =
  (action: string, target: unknown, payload?: unknown, object: string = TASK) =>
  () =>
    freshCore().perform(object, action, target as never, payload as never)

/** Створення рядка з ключем-сторожем і рядками ТЧ. */
const createWith = (p: Probe, tabularSections: unknown) =>
  performOn(
    "create",
    { new: true, key: p.key("rowKey") },
    { tabularSections }
  )()

/** Ядро-обв'язка журналу з рядком, чий ключ — сторож. */
async function mountedAt(h: Harness, k: string) {
  h.fake.insert(TASK, taskValues(1, { ref: k }))
  const card = cardOf(h.core, k)
  watch(card)
  await settle()
  return { card, version: shown(rowOf(card)).version }
}

/** Список тримає ключ, чиє ліниве поле застаріло: старт мусить перечитати його. */
async function staleLazy(k: string) {
  const h = harness(undefined, { beforeWrite: [TASK] })
  h.fake.insert(TASK, taskValues(1, { ref: k }))
  const list = h.core.view({ kind: "keys", object: TASK, keys: [k] })
  watch(list)
  const card = cardOf(h.core, k)
  const unsubscribe = card.subscribe(() => {})
  await settle()
  unsubscribe()
  h.fake.edit(TASK, k, { notes: "theirs" })
  list.refresh()
  await settle()
  return { h, list, current: shown(rowOf(list)).version }
}

/** Заповнення рядка `rowKey` з набраним `payload`; решту хибить випадок. */
const fillWith = (
  p: Probe,
  more: {
    readonly object?: string
    readonly changed?: FillChange
    readonly target?: FillRequest["target"]
    readonly values?: unknown
  }
) => {
  const { core, fake } = setup({ strict: true })
  const fill = createFillCall({
    core,
    index: fake.index,
    send: noFill,
    timeoutMs: 1_000,
  })
  return fill({
    object: more.object ?? TASK,
    target: more.target ?? { id: p.key("rowKey") },
    cause: {
      type: "change",
      changed: [more.changed ?? { attribute: "title" }],
    },
    content: {
      values: (more.values ?? {
        title: p.text("payload"),
      }) as FillRequest["content"]["values"],
    },
  })
}

/** Запис курсів операціями, які тип не пропустив би. */
const writeRates = (operations: unknown, register = RATES) =>
  setup({ registers: [rates, readOnly] }).core.writeRecords(
    register,
    operations as never
  )

const SCENARIOS: Record<DataErrorCode, readonly Scenario[]> = {
  "data.version-required": [
    {
      site: "store/overlay.ts",
      channels: ["rowKey", "values"],
      delivery: "thrown",
      run: (p) =>
        freshCore().update(
          TASK,
          p.key("rowKey"),
          { title: p.text("values") },
          { expectedVersion: 0 }
        ),
    },
    {
      site: "store/overlay.ts",
      channels: ["rowKey"],
      delivery: "thrown",
      run: (p) =>
        freshCore().markDeletion(TASK, p.key("rowKey"), true, {
          expectedVersion: 0,
        }),
    },
    {
      site: "store/command-package.ts",
      channels: ["rowKey", "payload"],
      delivery: "thrown",
      run: (p) =>
        freshCore().perform(
          TASK,
          "update",
          { key: p.key("rowKey"), expectedVersion: 0 },
          { values: { title: p.text("payload") } }
        ),
    },
    // Не-епоха викликача: її значення в тексті теж немає.
    {
      site: "store/overlay.ts",
      channels: ["rowKey", "values"],
      delivery: "thrown",
      run: (p) =>
        freshCore().markDeletion(TASK, p.key("rowKey"), true, {
          expectedVersion: 1,
          versionEpoch: p.text("values"),
        }),
    },
    {
      site: "store/command-package.ts",
      channels: ["rowKey", "payload"],
      delivery: "thrown",
      run: (p) =>
        freshCore().perform(
          TASK,
          "update",
          {
            key: p.key("rowKey"),
            expectedVersion: 1,
            versionEpoch: p.text("payload"),
          },
          { values: {} }
        ),
    },
  ],
  "data.full-too-large": [
    {
      site: "store/readers.ts",
      channels: ["operand"],
      delivery: "settled",
      run: async (p) => {
        const { core, fake } = setup({ strict: true, limits: { fullLimit: 2 } })
        seed(fake, 1, 5)
        const handle = core.view({
          kind: "full",
          object: TASK,
          where: { attribute: "title", op: "ne", value: p.text("operand") },
        })
        watch(handle)
        await settle()
        return handle.getSnapshot().error
      },
    },
  ],
  "data.views-limit": [
    {
      site: "store/subsets.ts",
      channels: ["rowKey"],
      delivery: "thrown",
      run: (p) => {
        const { core, fake } = setup({ limits: { viewsMax: 1 } })
        seed(fake, 1, 2)
        watch(core.view({ kind: "keys", object: TASK, keys: [key(1)] }))
        return core
          .view({ kind: "keys", object: TASK, keys: [p.key("rowKey")] })
          .subscribe(() => {})
      },
    },
  ],
  "data.journal-full": [
    ...(["update", "markDeletion", "create"] as const).map(
      (action): Scenario => ({
        site: "store/overlay.ts",
        channels:
          action === "update"
            ? ["rowKey", "values"]
            : action === "markDeletion"
              ? ["rowKey"]
              : ["values"],
        delivery: "settled",
        run: async (p) => {
          const h = harness({ journalMax: 1 })
          await mounted(h)
          h.port.hold = true
          h.core.update(TASK, K, { title: "a" }, { expectedVersion: 1 })
          const refused =
            action === "update"
              ? h.core.update(
                  TASK,
                  p.key("rowKey"),
                  { title: p.text("values") },
                  { expectedVersion: 1 }
                )
              : action === "markDeletion"
                ? h.core.markDeletion(TASK, p.key("rowKey"), true, {
                    expectedVersion: 1,
                  })
                : h.core.create(TASK, { title: p.text("values") })
          try {
            return await settledError(refused)
          } finally {
            h.port.release()
            await settle()
          }
        },
      })
    ),
  ],
  "data.mutation-erased": [
    // Запис черги стерто до старту: ключ зник зі скоупу (`erased`).
    {
      site: "store/overlay.ts",
      channels: ["rowKey", "values"],
      delivery: "settled",
      run: async (p) => {
        const h = harness()
        const { card, version } = await mountedAt(h, p.key("rowKey"))
        h.port.hold = true
        const k = p.key("rowKey")
        h.core.update(TASK, k, { title: "a" }, { expectedVersion: version })
        const second = h.core.update(
          TASK,
          k,
          { title: p.text("values") },
          { expectedVersion: version }
        )
        h.fake.setVisibleScopes([])
        card.refresh()
        await settle()
        expect(rowOf(card).state).toBe("removed")
        try {
          return await settledError(second)
        } finally {
          h.port.release()
          await settle()
        }
      },
    },
    // Скасовано до читання підтвердження бази (`confirm`, до відправки).
    {
      site: "store/overlay.ts",
      channels: ["rowKey", "values"],
      delivery: "settled",
      run: async (p) => {
        const { h, list, current } = await staleLazy(p.key("rowKey"))
        h.fake.setVisibleScopes([])
        list.refresh()
        await settle()
        let cancelled = false
        list.subscribe(() => {
          const m = mutationOf(rowOf(list))
          if (!cancelled && m?.cancel !== undefined) {
            cancelled = true
            m.cancel()
          }
        })
        const m = h.core.update(
          TASK,
          p.key("rowKey"),
          { notes: p.text("values") },
          { expectedVersion: current, baseValues: { notes: "body 1" } }
        )
        await settle()
        return settledError(m)
      },
    },
    // Скасовано, поки читання підтвердження висить (`confirm`, на відповіді).
    {
      site: "store/overlay.ts",
      channels: ["rowKey", "values"],
      delivery: "settled",
      run: async (p) => {
        const { h, list, current } = await staleLazy(p.key("rowKey"))
        h.fake.hold = (read) => isCard(read)
        const m = h.core.update(
          TASK,
          p.key("rowKey"),
          { notes: p.text("values") },
          { expectedVersion: current, baseValues: { notes: "body 1" } }
        )
        await settle()
        h.fake.setVisibleScopes([])
        list.refresh()
        await settle()
        mutationOf(rowOf(list))!.cancel!()
        h.fake.hold = undefined
        h.fake.deliverAll()
        return settledError(m)
      },
    },
    // Скасовано до відправки `run` (`dispatch`).
    {
      site: "store/overlay.ts",
      channels: ["rowKey", "values"],
      delivery: "settled",
      run: async (p) => {
        const h = harness()
        const { card, version } = await mountedAt(h, p.key("rowKey"))
        h.fake.setVisibleScopes([])
        card.refresh()
        await settle()
        let cancelled = false
        card.subscribe(() => {
          const m = mutationOf(rowOf(card))
          if (!cancelled && m?.cancel !== undefined) {
            cancelled = true
            m.cancel()
          }
        })
        const m = h.core.update(
          TASK,
          p.key("rowKey"),
          { title: p.text("values") },
          { expectedVersion: version }
        )
        await settle()
        return settledError(m)
      },
    },
  ],
  "data.not-a-mutation": (["mutationStatus", "onMutationStatus"] as const).map(
    (call): Scenario => ({
      site: "store/mutation-status.ts",
      channels: ["values", "rowKey"],
      delivery: "thrown",
      run: (p) => {
        const foreign = {
          id: p.text("values"),
          key: p.key("rowKey"),
          settled: Promise.resolve({
            ok: true,
            key: GUARD.key,
            rows: [],
            writtenVersions: [],
          }),
        } as unknown as Mutation
        return call === "mutationStatus"
          ? mutationStatus(foreign)
          : onMutationStatus(foreign, () => {})
      },
    })
  ),
  "data.unknown-object": [
    {
      site: "store/fill-call.ts",
      channels: ["name", "rowKey", "payload"],
      delivery: "thrown",
      run: (p) => fillWith(p, { object: p.text("name") }),
    },
    {
      site: "store/register-write.ts",
      channels: ["name"],
      delivery: "thrown",
      run: (p) => writeRates([], p.text("name")),
    },
    {
      site: "store/result-view.ts",
      channels: ["name"],
      delivery: "thrown",
      run: (p) =>
        freshCore().result({
          ...{ kind: "result", object: p.text("name") },
          ...{ source: "movements" },
        }),
    },
    {
      site: "store/core.ts",
      channels: ["name", "rowKey", "values"],
      delivery: "thrown",
      run: (p) =>
        freshCore().update(
          p.text("name"),
          p.key("rowKey"),
          { title: p.text("values") },
          { expectedVersion: 1 }
        ),
    },
    {
      site: "store/perform.ts",
      channels: ["name", "rowKey"],
      delivery: "thrown",
      run: (p) =>
        freshCore().perform(
          p.text("name"),
          "markDeletion",
          { key: p.key("rowKey"), expectedVersion: 1 },
          { mark: true }
        ),
    },
    {
      site: "runtime/runtime.ts",
      channels: ["name"],
      delivery: "thrown",
      run: (p) =>
        runtimeWith({
          sources: { override: { [p.text("name")]: () => ({}) } },
        }),
    },
    {
      site: "runtime/runtime.ts",
      channels: ["name"],
      delivery: "thrown",
      run: (p) => runtimeWith({ residency: { [p.text("name")]: "full" } }),
    },
  ],
  "data.unknown-section": [
    {
      site: "store/fill-call.ts",
      channels: ["name", "rowKey", "payload"],
      delivery: "thrown",
      run: (p) =>
        fillWith(p, { changed: { section: p.text("name"), attribute: "qty" } }),
    },
    {
      site: "store/forms.ts",
      channels: ["name", "rowKey"],
      delivery: "thrown",
      run: (p) =>
        freshCore().view({
          kind: "section",
          object: TASK,
          owner: p.key("rowKey"),
          section: p.text("name"),
        }),
    },
    {
      site: "store/command-package.ts",
      channels: ["name", "rowKey", "payload"],
      delivery: "thrown",
      run: (p) =>
        createWith(p, {
          [p.text("name")]: [{ ref: p.key("rowKey"), qty: p.text("payload") }],
        }),
    },
  ],
  "data.view-spec-invalid": [
    {
      site: "store/forms.ts",
      channels: ["name", "rowKey"],
      delivery: "thrown",
      run: (p) =>
        freshCore().view({
          kind: p.text("name"),
          object: TASK,
          key: p.key("rowKey"),
        } as never),
    },
  ],
  "data.page-size-invalid": [
    {
      site: "store/forms.ts",
      channels: ["name"],
      delivery: "thrown",
      run: (p) =>
        freshCore().view({
          kind: "window",
          object: TASK,
          pageSize: p.text("name"),
        } as never),
    },
  ],
  "data.full-foreign-order": [
    {
      site: "store/forms.ts",
      channels: "none",
      delivery: "thrown",
      run: () =>
        dealSetup().core.view({
          kind: "full",
          object: DEAL,
          orderBy: byClient(),
        }),
    },
  ],
  "data.unknown-attribute": [
    {
      site: "store/fill-call.ts",
      channels: ["name", "rowKey", "payload"],
      delivery: "thrown",
      run: (p) => fillWith(p, { changed: { attribute: p.text("name") } }),
    },
    {
      site: "store/command-package.ts",
      channels: ["name", "values"],
      delivery: "thrown",
      run: (p) =>
        writeRates([
          {
            ...{ mode: "keepExisting", filter: FILTER },
            records: [{ [p.text("name")]: p.text("values") }],
          },
        ]),
    },
    {
      site: "store/overlay.ts",
      channels: ["name", "values", "rowKey"],
      delivery: "thrown",
      run: (p) =>
        freshCore().update(
          TASK,
          p.key("rowKey"),
          { [p.text("name")]: p.text("values") },
          { expectedVersion: 1 }
        ),
    },
    {
      site: "store/overlay.ts",
      channels: ["name", "values"],
      delivery: "thrown",
      run: (p) =>
        freshCore().create(TASK, { [p.text("name")]: p.text("values") }),
    },
    {
      site: "store/command-package.ts",
      channels: ["name", "rowKey", "payload"],
      delivery: "thrown",
      run: (p) =>
        createWith(p, {
          lines: [
            { ref: p.key("rowKey"), [p.text("name")]: p.text("payload") },
          ],
        }),
    },
  ],
  "data.include-not-ref": [
    {
      site: "store/include.ts",
      channels: ["name", "rowKey"],
      delivery: "thrown",
      run: (p) =>
        freshCore().view({
          kind: "full",
          object: TASK,
          where: { attribute: "title", op: "ne", value: p.key("rowKey") },
          include: [p.text("name")],
        }),
    },
    {
      // Ціль `Ref` без контракту поза клієнтським каталогом.
      site: "store/include.ts",
      channels: ["rowKey"],
      delivery: "thrown",
      run: (p) => {
        const attribute = task.attributes.find((a) => a.ref !== undefined)!
        return setup({ objects: [task] }).core.view({
          kind: "full",
          object: TASK,
          where: { attribute: "title", op: "ne", value: p.key("rowKey") },
          include: [attribute.name],
        })
      },
    },
  ],
  "data.field-not-writable": [
    {
      site: "store/overlay.ts",
      channels: ["values", "rowKey"],
      delivery: "thrown",
      run: (p) =>
        coreOf(grants).core.update(
          TASK,
          p.key("rowKey"),
          { title: p.text("values") },
          { expectedVersion: 1 }
        ),
    },
    {
      site: "store/overlay.ts",
      channels: ["values"],
      delivery: "thrown",
      run: (p) => coreOf(grants).core.create(TASK, { notes: p.text("values") }),
    },
    {
      site: "store/overlay.ts",
      channels: ["creatorMember"],
      delivery: "thrown",
      run: (p) =>
        coreOf(memberGrants).core.create(
          ORG,
          {},
          { creatorMember: { user: p.key("creatorMember") } }
        ),
    },
  ],
  "data.base-values-incomplete": [
    {
      site: "store/command-package.ts",
      channels: ["values", "baseValues"],
      delivery: "thrown",
      run: (p) =>
        writeRates([
          {
            ...{ mode: "merge", filter: FILTER },
            records: [{ period: DAY, rate: p.text("values") }],
            expected: [{ period: DAY, note: p.text("baseValues") }],
          },
        ]),
    },
    {
      site: "store/overlay.ts",
      channels: ["values", "baseValues", "rowKey"],
      delivery: "thrown",
      run: (p) =>
        freshCore().update(
          TASK,
          p.key("rowKey"),
          { title: p.text("values") },
          { expectedVersion: 1, baseValues: { notes: p.text("baseValues") } }
        ),
    },
  ],
  "data.value-not-copyable": [
    {
      site: "data-writer.ts",
      channels: ["values", "baseValues"],
      delivery: "thrown",
      run: (p) =>
        writerOf(runtimeWith()).writeRecords(RATES, [
          {
            mode: "merge",
            filter: FILTER,
            records: [{ rate: p.text("values") }],
            expected: [{ rate: [new Set([p.text("baseValues")])] }],
          },
        ]),
    },
    {
      site: "data-writer.ts",
      channels: ["values", "baseValues", "rowKey"],
      delivery: "thrown",
      run: (p) =>
        writerOf(runtimeWith()).update(
          TASK,
          p.key("rowKey"),
          { title: p.text("values") },
          {
            expectedVersion: 1,
            baseValues: { title: [new Set([p.text("baseValues")])] },
          }
        ),
    },
    {
      site: "data-writer.ts",
      channels: ["creatorMember"],
      delivery: "thrown",
      run: (p) =>
        writerOf(runtimeWith()).create(
          ORG,
          {},
          { creatorMember: { user: new Set([p.key("creatorMember")]) } }
        ),
    },
    {
      site: "data-writer.ts",
      channels: ["rowKey", "payload"],
      delivery: "thrown",
      run: (p) =>
        writerOf(runtimeWith()).perform(
          TASK,
          "create",
          { new: true, key: p.key("rowKey") },
          {
            tabularSections: {
              lines: [
                { ref: p.key("rowKey"), qty: new Set([p.text("payload")]) },
              ],
            },
          }
        ),
    },
  ],
  "data.creator-member-not-taken": [
    {
      site: "store/overlay.ts",
      channels: ["creatorMember"],
      delivery: "thrown",
      run: (p) =>
        freshCore().create(
          TASK,
          {},
          { creatorMember: { user: p.key("creatorMember") } }
        ),
    },
  ],
  "data.create-key-invalid": [
    {
      site: "store/overlay.ts",
      channels: ["rowKey"],
      delivery: "thrown",
      run: (p) => freshCore().create(TASK, {}, { key: p.text("rowKey") }),
    },
  ],
  "data.create-key-busy": [
    {
      site: "store/overlay.ts",
      channels: ["rowKey"],
      delivery: "thrown",
      run: (p) => {
        const core = freshCore()
        const key = p.key("rowKey")
        void core.create(TASK, {}, { key })
        return core.create(TASK, {}, { key })
      },
    },
  ],
  "data.residency-invalid": [
    {
      site: "runtime/runtime.ts",
      channels: ["option"],
      delivery: "thrown",
      run: (p) => runtimeWith({ residency: { [TASK]: p.text("option") } }),
    },
  ],
  "data.limit-invalid": [
    {
      site: "runtime/runtime.ts",
      channels: ["option"],
      delivery: "thrown",
      run: (p) => runtimeWith({ fullLimit: p.text("option") }),
    },
    {
      site: "store/core.ts",
      channels: ["option"],
      delivery: "thrown",
      run: (p) => runtimeWith({ limits: { viewsMax: p.text("option") } }),
    },
    {
      site: "store/core.ts",
      channels: ["name"],
      delivery: "thrown",
      run: (p) => runtimeWith({ limits: { [p.text("name")]: 0 } }),
    },
    ...(
      [
        ["fullPageSize", 10 ** 9],
        ["windowPage", 10 ** 9],
        ["keysPerRequest", 10 ** 9],
        ["readTimeoutMs", 2 ** 31],
      ] as const
    ).map(([name, over]): Scenario => ({
      site: "store/core.ts",
      channels: "none",
      delivery: "thrown",
      run: () => runtimeWith({ limits: { [name]: over } }),
    })),
  ],
  "data.limit-order": [
    {
      site: "store/core.ts",
      channels: "none",
      delivery: "thrown",
      run: () =>
        runtimeWith({
          limits: { resumeMinIntervalMs: 20_000, revalidateIntervalMs: 10_000 },
        }),
    },
  ],
  "data.snapshot-invalid": [
    {
      // Ключ словника об'єктів знімка.
      site: "store/ssr.ts",
      channels: ["snapshot"],
      delivery: "thrown",
      run: (p) =>
        freshCore().hydrate({
          ...EMPTY_CORE,
          objects: { [p.text("snapshot")]: { epoch: null, slots: [] } },
        } as never),
    },
    {
      // Ключ словника ТЧ знімка і її власник.
      site: "store/ssr.ts",
      channels: ["snapshot"],
      delivery: "thrown",
      run: (p) =>
        freshCore().hydrate({
          ...EMPTY_CORE,
          sections: { [p.text("snapshot")]: [{ section: p.text("snapshot") }] },
        } as never),
    },
    {
      site: "store/ssr.ts",
      channels: ["snapshot"],
      delivery: "thrown",
      run: (p) =>
        freshCore().hydrate({
          ...EMPTY_CORE,
          sections: {
            [TASK]: [
              {
                section: p.text("snapshot"),
                owner: p.key("snapshot"),
                lines: [],
                ownerVersion: 1,
                epoch: null,
                complete: true,
                scope: null,
              },
            ],
          },
        } as never),
    },
    {
      // Ключ рядка двічі в групі об'єкта: ключ-сторож у слотах.
      site: "store/ssr.ts",
      channels: ["rowKey"],
      delivery: "thrown",
      run: async (p) => {
        const snapshot = await rendered(p.key("rowKey"))
        const group = snapshot.objects[TASK]
        group.slots.push(group.slots[0])
        return freshCore().hydrate(snapshot as never)
      },
    },
    {
      // Вигляд з об'єктом і ключем, яких нема.
      site: "store/ssr.ts",
      channels: ["name", "rowKey"],
      delivery: "thrown",
      run: (p) =>
        freshCore().hydrate({
          ...EMPTY_CORE,
          subsets: [
            {
              spec: {
                kind: "card",
                object: p.text("name"),
                key: p.key("rowKey"),
              },
              layout: [],
              unshown: [],
            },
          ],
        } as never),
    },
    {
      site: "runtime/runtime.ts",
      channels: ["snapshot"],
      delivery: "thrown",
      run: (p) =>
        runtimeWith().hydrate({
          meta: { subject: { [p.text("snapshot")]: p.text("snapshot") } },
          core: EMPTY_CORE,
        } as never),
    },
    {
      site: "runtime/holder.ts",
      channels: ["snapshot"],
      delivery: "thrown",
      run: (p) =>
        createRuntimeHolder().hydrateFrom(
          {
            meta: { subject: { [p.text("snapshot")]: p.text("snapshot") } },
            core: EMPTY_CORE,
          } as never,
          () => runtimeWith()
        ),
    },
  ],
  "data.snapshot-subject-mismatch": [
    {
      site: "runtime/runtime.ts",
      channels: ["snapshot"],
      delivery: "thrown",
      run: (p) =>
        runtimeWith().hydrate({
          meta: { subject: p.text("snapshot") },
          core: EMPTY_CORE,
        } as never),
    },
    {
      // Знімок прав іншого користувача, ніж той, що ядро вже тримає.
      site: "store/core.ts",
      channels: ["snapshot"],
      delivery: "thrown",
      run: async (p) => {
        const rights = (userId: string) => ({
          userId,
          scopeSets: [],
          rights: [],
          members: [],
          heldContainers: [],
          dimensionValues: [],
        })
        const make = async (userId: string) => {
          const h = setup({ rightsSnapshot: true })
          h.fake.rightsSnapshot = rights(userId)
          h.fake.rightsVersion = "1".repeat(64)
          h.core.requestRights()
          await settle()
          return h.core
        }
        const server = await make(p.key("snapshot"))
        const snapshot = JSON.parse(JSON.stringify(server.dehydrate()))
        const client = await make("00000000-0000-4000-8000-0000000000a9")
        return client.hydrate(snapshot)
      },
    },
  ],
  "data.hydrate-factory-invalid": [
    {
      site: "runtime/holder.ts",
      channels: ["snapshot"],
      delivery: "thrown",
      run: (p) => {
        const held = runtimeWith()
        return createRuntimeHolder(held).hydrateFrom(
          { meta: { subject: p.text("snapshot") }, core: EMPTY_CORE } as never,
          () => held
        )
      },
    },
    {
      site: "runtime/holder.ts",
      channels: ["snapshot"],
      delivery: "thrown",
      run: (p) =>
        createRuntimeHolder().hydrateFrom(
          { meta: { subject: p.text("snapshot") }, core: EMPTY_CORE } as never,
          (subject) => {
            const dead = otherRuntime(subject)
            dead.dispose()
            return dead
          }
        ),
    },
    {
      site: "runtime/holder.ts",
      channels: ["snapshot"],
      delivery: "thrown",
      run: (p) =>
        createRuntimeHolder().hydrateFrom(
          { meta: { subject: p.text("snapshot") }, core: EMPTY_CORE } as never,
          () => runtimeWith()
        ),
    },
  ],
  "data.hydrate-not-fresh": [
    {
      site: "store/core.ts",
      channels: ["snapshot"],
      delivery: "thrown",
      run: (p) => {
        const { core } = coreOf()
        watch(core.view({ kind: "keys", object: TASK, keys: [key(1)] }))
        return core.hydrate({
          ...EMPTY_CORE,
          objects: { [p.text("snapshot")]: {} },
        } as never)
      },
    },
  ],
  "data.dehydrate-closed": [
    {
      site: "store/core.ts",
      channels: "none",
      delivery: "thrown",
      run: () => {
        const { core } = coreOf()
        core.close("disposed")
        return core.dehydrate()
      },
    },
  ],
  "data.dehydrate-after-write": [
    {
      site: "store/core.ts",
      channels: ["rowKey", "values"],
      delivery: "thrown",
      run: (p) => {
        const { core } = coreOf()
        core.update(
          TASK,
          p.key("rowKey"),
          { title: p.text("values") },
          { expectedVersion: 1 }
        )
        return core.dehydrate()
      },
    },
  ],
  "data.provider-missing": [
    {
      site: "react/provider.ts",
      channels: "none",
      delivery: "thrown",
      run: () =>
        quiet(() =>
          renderToString(
            createElement(() => {
              useRows({ object: TASK })
              return null
            })
          )
        ),
    },
  ],
  "data.not-a-runtime": [
    {
      site: "runtime/handle.ts",
      channels: ["values"],
      delivery: "thrown",
      run: (p) =>
        writerOf({ subject: p.text("values") } as unknown as ReturnType<
          typeof runtimeWith
        >),
    },
  ],
  "data.catalog-invalid": [
    {
      site: "runtime/runtime.ts",
      channels: ["option"],
      delivery: "thrown",
      run: (p) => {
        const catalog = clientCatalog()
        const [first, ...rest] = catalog.objects
        return runtimeWith({}, {
          ...catalog,
          snapshotHash: p.text("option"),
          objects: [
            { ...first!, scopeColumn: p.text("option"), [p.text("option")]: 1 },
            ...rest,
          ],
        } as never)
      },
    },
  ],
  "data.perform-unknown-action": [
    {
      site: "store/command-package.ts",
      channels: ["name", "rowKey"],
      delivery: "thrown",
      run: (p) =>
        performOn(p.text("name"), {
          key: p.key("rowKey"),
          expectedVersion: 1,
        })(),
    },
  ],
  "data.perform-delete-pending": [
    {
      site: "store/command-package.ts",
      channels: ["rowKey"],
      delivery: "thrown",
      run: (p) =>
        performOn("delete", { key: p.key("rowKey"), expectedVersion: 1 })(),
    },
  ],
  "data.perform-not-performable": [
    {
      site: "store/command-package.ts",
      channels: ["values"],
      delivery: "thrown",
      run: (p) =>
        writeRates(
          [{ mode: "keepExisting", records: [{ note: p.text("values") }] }],
          READ_ONLY
        ),
    },
    {
      site: "store/command-package.ts",
      channels: ["rowKey"],
      delivery: "thrown",
      run: (p) =>
        performOn("read", { key: p.key("rowKey"), expectedVersion: 1 })(),
    },
    {
      site: "store/perform.ts",
      channels: ["rowKey"],
      delivery: "thrown",
      run: (p) =>
        performOn("post", { key: p.key("rowKey"), expectedVersion: 1 })(),
    },
  ],
  "data.key-busy": [
    {
      site: "store/overlay.ts",
      channels: ["rowKey", "values"],
      delivery: "settled",
      run: async (p) => {
        const h = harness({}, { objects: POSTING_OBJECTS })
        await mounted(h)
        h.port.hold = true
        const key = p.key("rowKey")
        const row = { key, expectedVersion: 1 }
        h.core.update(TASK, key, { title: "a" }, { expectedVersion: 1 })
        const values = { title: p.text("values") }
        const refused = h.core.perform(TASK, "post", row, { values })
        try {
          return await settledError(refused)
        } finally {
          h.port.release()
          await settle()
        }
      },
    },
  ],
  "data.perform-target-mismatch": [
    {
      site: "store/command-package.ts",
      channels: ["rowKey", "payload"],
      delivery: "thrown",
      run: (p) =>
        performOn(
          "create",
          { key: p.key("rowKey"), expectedVersion: 1 },
          { values: { title: p.text("payload") } }
        )(),
    },
  ],
  "data.perform-mark-required": [
    {
      site: "store/command-package.ts",
      channels: ["rowKey", "payload"],
      delivery: "thrown",
      run: (p) =>
        performOn(
          "markDeletion",
          { key: p.key("rowKey"), expectedVersion: 1 },
          { mark: p.text("payload") }
        )(),
    },
  ],
  "data.perform-payload-invalid": [
    {
      site: "store/command-package.ts",
      channels: ["payload"],
      delivery: "thrown",
      run: (p) => writeRates([{ mode: p.text("payload"), filter: FILTER }]),
    },
    {
      site: "store/command-package.ts",
      channels: ["values", "baseValues"],
      delivery: "thrown",
      run: (p) =>
        writeRates([
          {
            ...{ mode: "replace", records: [] },
            filter: { ...FILTER, currency: p.text("values") },
            expected: [{ currency: `${p.text("baseValues")} b`, rate: "41" }],
          },
        ]),
    },
    {
      site: "store/command-package.ts",
      channels: ["rowKey", "payload"],
      delivery: "thrown",
      run: (p) =>
        performOn("update", { key: p.key("rowKey"), expectedVersion: 1 }, [
          p.text("payload"),
        ])(),
    },
    {
      site: "store/command-package.ts",
      channels: ["rowKey", "payload"],
      delivery: "thrown",
      run: (p) => createWith(p, [p.text("payload")]),
    },
    {
      site: "store/command-package.ts",
      channels: ["rowKey", "payload"],
      delivery: "thrown",
      run: (p) => createWith(p, { lines: [p.text("payload")] }),
    },
  ],
  "data.perform-root-tabular-sections": [
    {
      site: "store/command-package.ts",
      channels: ["payload"],
      delivery: "thrown",
      run: (p) =>
        coreOf(ROOT_OBJECTS).core.perform(
          ORG,
          "create",
          { new: true },
          { tabularSections: { lines: [{ comment: p.text("payload") }] } }
        ),
    },
  ],
  // Випадки: ключа немає, не UUID малими літерами, повтор у ТЧ.
  "data.fill-request-invalid": [
    {
      site: "store/fill-call.ts",
      channels: ["name", "payload"],
      delivery: "thrown",
      run: (p) => fillWith(p, { target: { new: true, scope: p.text("name") } }),
    },
    {
      site: "store/fill-call.ts",
      channels: ["name", "rowKey"],
      delivery: "thrown",
      run: (p) => fillWith(p, { values: [p.text("name")] }),
    },
  ],
  "data.line-key-invalid": [
    {
      site: "store/fill-call.ts",
      channels: ["name", "rowKey", "payload"],
      delivery: "thrown",
      run: (p) =>
        fillWith(p, {
          changed: { section: "lines", attribute: p.text("name") },
        }),
    },
    {
      site: "store/command-package.ts",
      channels: ["rowKey", "payload"],
      delivery: "thrown",
      run: (p) => createWith(p, { lines: [{ comment: p.text("payload") }] }),
    },
    {
      site: "store/command-package.ts",
      channels: ["rowKey", "payload"],
      delivery: "thrown",
      run: (p) => createWith(p, { lines: [{ ref: p.text("payload") }] }),
    },
    {
      site: "store/command-package.ts",
      channels: ["rowKey"],
      delivery: "thrown",
      run: (p) => {
        const line = { ref: p.key("rowKey") }
        return createWith(p, { lines: [line, line] })
      },
    },
  ],
}

/** Помилка сценарію: кинута, чи повернута (також осіла в стані). */
async function outcomeOf(
  scenario: Scenario,
  probe: Probe
): Promise<{ error: unknown; thrown: boolean }> {
  let got: unknown
  try {
    got = await scenario.run(probe)
  } catch (error) {
    return { error, thrown: true }
  }
  return { error: got, thrown: false }
}

const ALL = CODES.flatMap((code) =>
  SCENARIOS[code].map((scenario, at) => ({ code, at, scenario }))
)

describe("the sentinel property: no value of any channel is in the text of any code", () => {
  it.each(
    ALL.map((x) => [`${x.code} #${x.at + 1} (${x.scenario.site})`, x] as const)
  )("%s", async (_, { code, scenario }) => {
    const probe = new Probe()
    const { error, thrown } = await outcomeOf(scenario, probe)
    expect(error).toBeInstanceOf(DataError)
    const failure = error as DataError
    expect(failure.code).toBe(code)
    // Код викликача кидається, код стану осідає (чи кидається, як предикат).
    expect(thrown).toBe(scenario.delivery === "thrown")
    if (isDataCallerCode(code)) expect(scenario.delivery).toBe("thrown")
    // Заявлені канали — ті, у які сценарій справді поклав сторожа.
    expect([...probe.used].sort()).toEqual(
      scenario.channels === "none" ? [] : [...scenario.channels].sort()
    )
    for (const fragment of FRAGMENTS)
      expect(failure.message).not.toContain(fragment)
    // Форма виробленого повідомлення — та сама, що в таблиці.
    const { rule, fix } = DATA_ERROR_TEXT[code]
    expect(failure.message).toMatch(
      new RegExp(`\\. ${escape(rule)} ${escape(fix)} \\(${escape(code)}\\)$`)
    )
    const head = failure.message.slice(0, failure.message.indexOf(`. ${rule}`))
    expect(head.length).toBeGreaterThan(0)
    expect(head).not.toMatch(/\n|undefined|NaN|\[object/)
  })
})

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// ------------------------------------------------- місце → сценарій

const DATA = join(import.meta.dirname, "..")

const productionFiles = readdirSync(DATA, {
  recursive: true,
  withFileTypes: true,
})
  .filter((e) => e.isFile() && /\.tsx?$/.test(e.name))
  .map((e) => join(e.parentPath, e.name))
  .filter((f) => !f.includes("/__tests__/") && !f.includes("/testing/"))

/**
 * Помічники, що будують код за `what`/ідентифікаторами виклику: код, чи
 * сидить `new DataError` у самому помічнику (`own`) — тоді місце побудови
 * замінюють його виклики.
 */
const HELPERS: Record<
  string,
  { code: DataErrorCode; own: boolean; builds: boolean }
> = {
  // `builds`: помічник сам будує `what` з ідентифікаторів — кожен виклик місце.
  erasedError: { code: "data.mutation-erased", own: true, builds: true },
  refusedNew: { code: "data.journal-full", own: false, builds: true },
  unknownAttribute: { code: "data.unknown-attribute", own: true, builds: true },
  sourceOf: { code: "data.not-a-mutation", own: true, builds: true },
  // Інакше `what` дає виклик: місце лише з інтерполяцією.
  journalFull: { code: "data.journal-full", own: true, builds: false },
  bad: { code: "data.snapshot-invalid", own: true, builds: false },
  parseRuns: { code: "data.snapshot-invalid", own: false, builds: false },
}

/** Аргументи виклику від відкритої дужки до парної закритої. */
function argsFrom(text: string, open: number): string {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++
    else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i)
  }
  throw new Error("unbalanced call")
}

/**
 * Виклик помічника — місце зі своїм сценарієм, коли його `what` чи
 * ідентифікатор не літерал: `${…}` або `ident(x)`/`count(x)` не від рядка чи
 * числа. Літерал без інтерполяції витікти не може, тож поза лічбою.
 */
const interpolated = (args: string): boolean =>
  /\$\{/.test(args) || /\b(?:ident|count)\(\s*(?!["'`\d])/.test(args)

interface Scan {
  /** Місця за файлом і кодом: побудови й виклики-з-інтерполяцією. */
  readonly sites: Map<string, Map<DataErrorCode, number>>
  /** Усі знайдені виклики помічника (для контролю сканера). */
  readonly calls: Map<string, number>
  /** `new DataError(` з нелітеральним кодом: сканер їх не бачить. */
  readonly opaque: string[]
}

function constructed(): Scan {
  const sites = new Map<string, Map<DataErrorCode, number>>()
  const calls = new Map<string, number>()
  const opaque: string[] = []
  const add = (file: string, code: DataErrorCode, n: number) => {
    const rel = relative(DATA, file)
    const byCode = sites.get(rel) ?? new Map<DataErrorCode, number>()
    // Запис з нулем лишається: файл будує код, хоч місць у ньому немає.
    byCode.set(code, (byCode.get(code) ?? 0) + n)
    sites.set(rel, byCode)
  }
  for (const file of productionFiles) {
    if (file === join(DATA, "errors.ts")) continue
    const text = readFileSync(file, "utf8")
    const literal = [...text.matchAll(/new DataError\(\s*"(data\.[a-z-]+)"/g)]
    for (const m of literal) add(file, m[1] as DataErrorCode, 1)
    const all = [...text.matchAll(/new DataError\(/g)].length
    if (all !== literal.length) opaque.push(relative(DATA, file))
    for (const [name, { code, own, builds }] of Object.entries(HELPERS)) {
      const defined = new RegExp(`(?:const|function)\\s+${name}\\b`).test(text)
      // Помічник буває спільний для кількох файлів ядра.
      const imported = new RegExp(
        `import \\{[^}]*\\b${name}\\b[^}]*\\} from "\\./`
      ).test(text)
      if (!defined && !imported) continue
      if (own && defined) add(file, code, -1)
      for (const m of text.matchAll(
        new RegExp(`(?<!function )\\b${name}\\(`, "g")
      )) {
        calls.set(name, (calls.get(name) ?? 0) + 1)
        if (builds || interpolated(argsFrom(text, m.index + name.length)))
          add(file, code, 1)
        else add(file, code, 0)
      }
    }
  }
  return { sites, calls, opaque }
}

describe("every site that builds a code has a scenario", () => {
  const { sites, calls, opaque } = constructed()

  it("the scan sees the sites it must see", () => {
    // Контроль: сканер мовчить не через зламаний регекс.
    expect(sites.get("store/overlay.ts")?.get("data.field-not-writable")).toBe(
      1
    )
    expect(sites.get("store/core.ts")?.get("data.limit-invalid")).toBe(5)
    expect(sites.get("store/overlay.ts")?.get("data.unknown-attribute")).toBe(2)
    expect(sites.get("store/overlay.ts")?.get("data.mutation-erased")).toBe(2)
    expect(calls.get("erasedError")).toBe(2)
    expect(calls.get("bad")).toBeGreaterThan(30)
    for (const name of Object.keys(HELPERS))
      expect(calls.get(name), name).toBeGreaterThan(0)
  })

  it("every new DataError names its code as a literal, so the scan sees it", () => {
    expect(opaque).toEqual([])
  })

  it("the helper calls outside the count pass only literals", () => {
    // `bad` і `parseRuns` у ssr.ts і result-view.ts беруть літеральний `what`: їх не лічать.
    for (const file of ["store/ssr.ts", "store/result-view.ts"])
      expect(sites.get(file)?.get("data.snapshot-invalid"), file).toBe(0)
  })

  it("the table holds no value of a channel handed out without reaching the call", () => {
    const source = readFileSync(import.meta.filename, "utf8")
    expect(source).not.toMatch(/void p\./)
  })

  it.each(
    [...sites].flatMap(([file, byCode]) =>
      [...byCode].map(
        ([code, n]) => [`${file} ${code}`, file, code, n] as const
      )
    )
  )("%s: a scenario per site", (_, file, code, n) => {
    const here = SCENARIOS[code].filter((s) => s.site === file)
    expect(here.length).toBeGreaterThanOrEqual(n)
  })

  it("a scenario names a file that builds its code", () => {
    for (const code of CODES)
      for (const s of SCENARIOS[code])
        expect(sites.get(s.site)?.has(code), `${code} in ${s.site}`).toBe(true)
  })

  it("a code with no site in the code of T4 has no scenario slot to hide behind", () => {
    const built = new Set<DataErrorCode>()
    for (const byCode of sites.values())
      for (const c of byCode.keys()) built.add(c)
    // Код таблиці без жодного місця побудови — мертвий рядок таблиці.
    expect(CODES.filter((c) => !built.has(c))).toEqual([])
  })
})

// ------------------------------------------- код викликача не осідає

const CALLER_CODES = CODES.filter(isDataCallerCode) as DataCallerCode[]
const callerError = (code: DataErrorCode) =>
  new DataError(code, what`Caller error ${ident(code)}`)

/** Джерело ядра, чиї читання й запуски відхиляються прямо. */
const rejecting = (reason: unknown): CoreSource => ({
  read: () => Promise.reject(reason),
  run: () => Promise.reject(reason),
  close: () => {},
})

describe("a code of the caller never settles into a state", () => {
  it.each(CALLER_CODES)(
    "%s: a rejected read is command.internal, a rejected run too",
    async (code) => {
      const fake = createFakeSource({ objects: OBJECTS })
      seed(fake, 1, 1)
      const core = createCore({
        subject: "u1",
        sortLanguage: "en-US",
        timezone: "UTC",
        source: rejecting(callerError(code)),
        index: fake.index,
        log: () => {},
      })
      const view = core.view({ kind: "keys", object: TASK, keys: [key(1)] })
      watch(view)
      await settle()
      expect(view.getSnapshot().error).toEqual({ code: "command.internal" })
      const mutation = core.update(
        TASK,
        key(1),
        { title: "x" },
        { expectedVersion: 1 }
      )
      const result = await mutation.settled
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error).not.toBeInstanceOf(DataError)
      expect(mutationStatus(mutation)).not.toMatchObject({
        error: expect.any(DataError),
      })
    }
  )

  it.each(CALLER_CODES)(
    "%s: the classifiers take it as any other exception",
    (code) => {
      const error = callerError(code)
      expect(failureOf(error)).toEqual({ error: "command.internal" })
      expect(errorOf(error)).toEqual({ code: "command.internal" })
    }
  )

  it.each(CALLER_CODES)(
    "%s: the batcher does not re-read a caller error one by one",
    async (code) => {
      const reads: number[] = []
      const source: CoreSource = {
        read: (parts) => {
          reads.push(parts.length)
          return Promise.reject(callerError(code))
        },
        run: () => Promise.reject(new Error("unexpected run")),
        close: () => {},
      }
      const batcher = createBatcher(source, { sleep: () => Promise.resolve() })
      const part = (n: number) =>
        ({
          type: "query",
          query: { object: { kind: "Catalog", name: "Task" }, id: key(n) },
        }) as const
      const results = await Promise.allSettled([
        batcher.read([part(1)]),
        batcher.read([part(2)]),
      ])
      expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"])
      // Спільний виклик, без повторів по одному: код викликача — не відмова відображення.
      expect(reads).toEqual([2])
    }
  )

  it("the state codes settle as they are (the positive control)", () => {
    const error = new DataError(
      "data.full-too-large",
      what`A filter holds more rows than the full limit`
    )
    expect(failureOf(error)).toEqual({ error: "data.full-too-large" })
    expect(errorOf(error)).toBe(error)
  })

  it("the wire refusal of the mapping still settles as the code of the command", () => {
    const failure = new CommandFailure({ code: "command.unavailable" })
    expect(failureOf(failure)).toEqual({ error: "command.unavailable" })
  })
})
