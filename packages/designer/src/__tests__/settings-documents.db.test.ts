import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildClientCatalog } from "simetra/compiler"
import { cardReader, createDataRuntime, writerOf } from "simetra/data"
import {
  DOCUMENT_BODY_SCHEMAS,
  catalogIndex,
  type DocumentBody,
  type MetadataRef,
  type ReadQuery,
} from "simetra/model"
import {
  createCommandRuntime,
  createDataHandler,
  fromPgPool,
  type CommandRuntime,
} from "simetra/server"
import { VARIANTS } from "../../../simetra/src/compiler/__tests__/fixtures/personal-variants"
import { documentActions } from "../../../simetra/src/ui/settings/actions"
import {
  documentFields,
  documentsQuery,
  openedDocument,
  type SettingsBodyBase,
} from "../../../simetra/src/ui/settings/documents"
import { sessionOf } from "./support/db"
import {
  heldPersonalVariants,
  type PersonalVariantsEnv,
} from "./personal-variants.support"

/**
 * Порт особистих документів (#1406) проти справжнього сервера: дії й правила
 * порту без React над клієнтом даних. DB-рівень: чужий рядок ховає RLS, версію
 * й службові дати ставить тригер, а фейк сервера їх не має.
 */

const REF: MetadataRef = { kind: "Catalog", name: VARIANTS.name }
const OBJECT = `${REF.kind}.${REF.name}`
const KIND = "defaultVariant"
/** Запис пускають лише з браузера того самого джерела. */
const BROWSER = {
  origin: "https://app.test",
  expectedOrigin: "https://app.test",
  secFetchSite: "same-origin",
}

const target = heldPersonalVariants()
let env: PersonalVariantsEnv
let commands: CommandRuntime

beforeAll(async () => {
  env = await target.open()
  commands = await createCommandRuntime({
    database: fromPgPool(env.pool),
    catalog: env.catalog,
  })
}, 120_000)
const open: (() => void)[] = []
afterAll(async () => {
  for (const close of open) close()
  await target.close()
}, 60_000)

const body = (variant: string, extra: object = {}) =>
  ({ kind: KIND, format: 1, variant, ...extra }) as DocumentBody

/** Одна вкладка людини; `lose` губить відповіді, доки ввімкнено. */
function tab(user: string) {
  const session = sessionOf(user)
  const handler = createDataHandler(commands)
  const port = { lose: false }
  const catalog = buildClientCatalog(env.catalog, env.model)
  const data = createDataRuntime({
    catalog,
    subject: session.sub,
    log: () => {},
    transport: async (request) => {
      const response = await handler(session, request, BROWSER)
      if (port.lose) throw new Error("the answer is lost")
      return response
    },
  })
  open.push(() => data.dispose())
  const fields = documentFields(catalogIndex(catalog.objects))!
  const writer = writerOf(data)
  return {
    port,
    fields,
    writer,
    actions: documentActions({
      fields,
      schemas: DOCUMENT_BODY_SCHEMAS,
      writer,
      open: (input) => cardReader(data, input),
    }),
    /** Читає документ наново й дає те, що показав би екран. */
    async read(id: string) {
      const reader = cardReader(data, { object: OBJECT, id })
      const release = reader.subscribe(() => {})
      expect(await reader.reread()).toBe("read")
      const doc = openedDocument(
        reader.getSnapshot(),
        fields,
        KIND,
        DOCUMENT_BODY_SCHEMAS,
        () => {}
      )
      release()
      return doc
    },
  }
}
type Tab = ReturnType<typeof tab>

const ready = async (from: Tab, id: string) => {
  const doc = await from.read(id)
  if (doc.state !== "ready") throw new Error(`the document is ${doc.state}`)
  return doc
}

const make = async (from: Tab, variant: string, to: string = randomUUID()) => {
  const key = randomUUID()
  // Екран уже прочитав перелік: епоху версій клієнт дістає лише читанням, а
  // без неї створення не знає бази.
  expect(await from.read(key)).toEqual({ state: "absent" })
  const created = await from.actions.create({
    key,
    target: to,
    name: "Mine",
    body: body(variant),
  })
  expect(created).toMatchObject({ ok: true, base: { bodySeen: true } })
  return { key, base: (created as { base: SettingsBodyBase }).base }
}

const conflict = { ok: false, error: { code: "command.conflict" } }

describe("personal settings documents over the real server", () => {
  it("another tab of the person reads what was saved, and of two saves the older one is a conflict", async () => {
    const [a, b] = [tab(env.user), tab(env.user)]
    const { key, base } = await make(a, "one")
    expect(
      await a.actions.save({ id: key, base, body: body("two") })
    ).toMatchObject({ ok: true })

    const seen = await ready(b, key)
    expect(seen).toMatchObject({ name: "Mine", body: body("two") })
    const mine = await ready(a, key)
    expect(
      await a.actions.save({ id: key, base: mine.base, body: body("three") })
    ).toMatchObject({ ok: true })
    expect(
      await b.actions.save({ id: key, base: seen.base, body: body("lost?") })
    ).toMatchObject(conflict)
    expect((await ready(b, key)).body).toEqual(body("three"))
  })

  it("the list query of the port gives the documents of the target, the latest changed first", async () => {
    const a = tab(env.user)
    const to = randomUUID()
    const first = await make(a, "one", to)
    const second = await make(a, "two", to)
    const gone = await make(a, "three", to)
    await make(a, "elsewhere")
    await a.actions.remove({ id: gone.key, base: gone.base })
    await a.actions.rename({ id: first.key, base: first.base, name: "Newest" })
    const { rows } = (await commands.read(sessionOf(env.user), {
      object: REF,
      limit: 50,
      ...documentsQuery(a.fields, KIND, to),
    } as ReadQuery)) as { rows: { ref: string }[] }
    expect(rows.map((row) => row.ref)).toEqual([first.key, second.key])
  })

  it("another person neither reads nor writes the document", async () => {
    const [mine, foreign] = [tab(env.user), tab(env.other)]
    const { key, base } = await make(mine, "one")
    expect(await foreign.read(key)).toEqual({ state: "absent" })
    // Права в неї ті самі, тож відмовляє саме чужий рядок.
    const own = await make(foreign, "theirs")
    expect((await ready(foreign, own.key)).body).toEqual(body("theirs"))
    // Версію рядка чужа людина знати не мала б; навіть із нею запису немає.
    for (const result of [
      await foreign.actions.save({ id: key, base, body: body("theirs") }),
      await foreign.actions.rename({ id: key, base, name: "Theirs" }),
      await foreign.actions.remove({ id: key, base }),
      await foreign.actions.create({
        key,
        target: randomUUID(),
        name: "Theirs",
        body: body("theirs"),
      }),
    ])
      expect(result).toMatchObject({
        ok: false,
        error: { code: "command.forbidden", reason: "no-right" },
      })
    expect(await ready(mine, key)).toMatchObject({
      name: "Mine",
      body: body("one"),
      base,
    })
  })

  it("a create whose answers were lost: the later body wins, unless the document was changed since", async () => {
    const a = tab(env.user)
    const lost = async () => {
      const key = randomUUID()
      const input = { key, target: randomUUID(), name: "Mine" }
      a.port.lose = true
      expect(
        await a.actions.create({ ...input, body: body("one") })
      ).toMatchObject({ ok: false, error: { fate: "unknown" } })
      a.port.lose = false
      return input
    }
    const own = await lost()
    expect(await a.actions.create({ ...own, body: body("two") })).toMatchObject(
      { ok: true }
    )
    expect((await ready(a, own.key)).body).toEqual(body("two"))

    const touched = await lost()
    const b = tab(env.user)
    const { base } = await ready(b, touched.key)
    await b.actions.save({ id: touched.key, base, body: body("other tab") })
    expect(
      await a.actions.create({ ...touched, body: body("two") })
    ).toMatchObject(conflict)
    expect((await ready(a, touched.key)).body).toEqual(body("other tab"))
  })

  it.each<[string, DocumentBody]>([
    ["an unknown field", body("x", { color: 1 })],
    ["an unknown format", body("x", { format: 2 })],
    ["a body over the limit", body("x".repeat(70_000))],
  ])("the port refuses %s as the server does", async (_, bad) => {
    const a = tab(env.user)
    const key = randomUUID()
    const to = randomUUID()
    const mine = await a.actions.create({
      key,
      target: to,
      name: "n",
      body: bad,
    })
    const theirs = await a.writer.create(OBJECT, {
      [a.fields.name.name]: "n",
      [a.fields.kind]: KIND,
      [a.fields.target]: to,
      [a.fields.body.name]: bad,
    }).settled
    if (mine.ok || theirs.ok) throw new Error("the body was accepted")
    const { object, ...server } = theirs.error as { object?: unknown }
    expect(object).toEqual(REF)
    expect(mine.error).toEqual(server)
  })
})
