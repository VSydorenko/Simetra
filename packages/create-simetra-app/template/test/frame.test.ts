// Рамка в шаблоні: роутер запиту з усією проводкою кореня. Замінено лише межі:
// відповідь Better Auth і транспорт даних.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const pageSession = vi.hoisted(() => vi.fn())
const ssrTransport = vi.hoisted(() => vi.fn())
const request = vi.hoisted(() => ({ cookie: "" }))

vi.mock("../src/server/data-fn", () => ({ dataFn: vi.fn() }))
vi.mock("../src/server/session", async () => {
  const { firstFrameSettings } = await import("simetra/ui")
  return {
    pageSession,
    pageSettings: (subject: string) =>
      firstFrameSettings(request.cookie, subject),
  }
})
vi.mock("../src/server/ssr-transport", () => ({ ssrTransport }))
vi.mock("../src/server/invitation-fn", () => ({ acceptInvitationFn: vi.fn() }))
vi.mock("../src/server/login-methods-fn", () => ({
  loginMethodsFn: () => ({ password: true, emailCode: false, providers: [] }),
}))
// Vitest дає адресі стилів порожній рядок, і React скаржиться на `href`
vi.mock("@fontsource-variable/geist/index.css?url", () => ({ default: "/f" }))
vi.mock("simetra/ui/styles.css?url", () => ({ default: "/p" }))
vi.mock("../src/app.css?url", () => ({ default: "/a" }))
vi.mock("../src/routes/api/auth/$", async () => {
  const { createFileRoute } = await import("@tanstack/react-router")
  return { Route: createFileRoute("/api/auth/$")({}) }
})

import { createMemoryHistory, RouterProvider } from "@tanstack/react-router"
import { attachRouterServerSsrUtils } from "@tanstack/react-start/server"
import { createElement } from "react"
import { renderToString } from "react-dom/server"
import type { DataRequest, DataTransport } from "simetra/model"
import { clientHash } from "../src/app"
import { createClientRuntime } from "../src/host-session"
import { getRouter } from "../src/router"
import { createReadSession } from "../src/server/auth"
import { signIn } from "../src/session-actions"

const A = "0a1b2c3d-0000-4000-8000-00000000000a"
const B = "0a1b2c3d-0000-4000-8000-00000000000b"

const batches: string[][] = []

const typesOf = ({ request }: DataRequest) =>
  request.type === "read"
    ? (request.items as { type: string }[]).map((item) => item.type)
    : [request.type]

/** Право читати лише прибуткові накладні; довідники країн і товарів відкриті. */
const RIGHTS = {
  rightsVersion: "a".repeat(64),
  snapshot: {
    userId: A,
    scopeSets: [],
    rights: [
      {
        level: "global",
        levelId: null,
        scope: null,
        container: null,
        object: "goods_receipt",
        action: "read",
        extent: "any",
        dimensionId: null,
      },
    ],
    members: [],
    heldContainers: [],
    dimensionValues: [],
  },
}

const server: DataTransport = (body) => {
  const types = typesOf(body)
  batches.push(types)
  return Promise.resolve({
    ok: true,
    serverHash: clientHash,
    value: {
      epoch: null,
      items: types.map((type) => ({
        ok: true,
        value: type === "rights" ? RIGHTS : { rows: [] },
      })),
    },
  })
}

const answer = (user: object) => () =>
  createReadSession(() =>
    Promise.resolve({ user: { id: A.toUpperCase(), ...user } })
  )(new Headers())

beforeEach(() => {
  batches.length = 0
  request.cookie = ""
  pageSession.mockReset().mockImplementation(answer({ name: "Ann Lee" }))
  ssrTransport.mockReset().mockReturnValue(server)
})
afterEach(() => vi.unstubAllGlobals())

async function served(path: string) {
  const router = getRouter()
  router.update({
    history: createMemoryHistory({ initialEntries: [path] }),
  } as never)
  attachRouterServerSsrUtils({ router, manifest: undefined })
  await router.load()
  return { router, scope: router.options.context.host, html: render(router) }
}

const render = (router: ReturnType<typeof getRouter>) =>
  renderToString(createElement(RouterProvider, { router }))

/** Об'єкти меню; без рамки — `undefined`. */
function menuOf(html: string) {
  const menu = /<aside.*?<\/aside>/s.exec(html)?.[0]
  return menu && [...menu.matchAll(/data-object="(.*?)"/g)].map(([, o]) => o)
}

const userOf = (html: string) => / data-user="">(.*?)</.exec(html)?.[1]

const ALLOWED = ["Catalog.Country", "Catalog.Product", "Document.GoodsReceipt"]

describe("the frame in the server HTML", () => {
  it.each([
    ["the home page", "/"],
    ["a list", "/countries"],
  ])("%s has the menu by the rights", async (_, path) => {
    const { html } = await served(path)
    expect(menuOf(html)).toEqual(ALLOWED)
    expect(userOf(html)).toBe("Ann Lee")
  })

  it("a list page sends one batch: the rights with its rows", async () => {
    await served("/countries")
    expect(batches).toHaveLength(1)
    expect(batches[0]).toContain("rights")
    expect(batches[0]).toContain("query")
  })

  it("a failed read of the rights still gives the page, without the objects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    ssrTransport.mockReturnValue(() => Promise.reject(new Error("down")))
    const { router, html } = await served("/")
    expect(router.state.matches.every((m) => m.status === "success")).toBe(true)
    expect(html).toContain("<h1>Template application</h1>")
    expect(menuOf(html)).toEqual([])
    expect(warn.mock.calls.map(([, entry]) => entry)).toContainEqual({
      kind: "rights-failed",
    })
    warn.mockRestore()
  })

  it.each(["/login", "/accept-invitation"])(
    "%s has no frame and reads no rights, also with a session",
    async (path) => {
      const { html } = await served(path)
      expect(html).toContain("<h1>Template application</h1>")
      expect(menuOf(html)).toBeUndefined()
      expect(batches).toEqual([])
    }
  )

  it("the home page without a session offers only the sign-in", async () => {
    pageSession.mockResolvedValue(null)
    const { html } = await served("/")
    expect(menuOf(html)).toBeUndefined()
    expect(html.match(/<a /g)).toHaveLength(1)
    expect(html).toContain('href="/login"')
  })
})

describe("the name of the user", () => {
  it("comes with the session and stays out of the claims", async () => {
    const { router } = await served("/")
    expect(ssrTransport.mock.calls).toEqual([[{ sub: A, is_anonymous: false }]])
    expect(await router.options.dehydrate?.()).toMatchObject({
      user: { subject: A, name: "Ann Lee" },
    })
  })

  it("an empty name gives the email", async () => {
    pageSession.mockImplementation(answer({ name: " ", email: "ann@e2e.test" }))
    expect(userOf((await served("/")).html)).toBe("ann@e2e.test")
  })

  it("reaches the browser with the snapshot", async () => {
    const { router } = await served("/")
    const state = JSON.parse(JSON.stringify(await router.options.dehydrate?.()))
    const client = getRouter()
    vi.stubGlobal("document", { hidden: true })
    await client.options.hydrate?.(state)
    const { host } = client.options.context
    expect(host.user).toEqual({ subject: A, name: "Ann Lee" })
    host.holder.current()?.dispose()
  })

  it("a rejected snapshot brings no name", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const client = getRouter()
    vi.stubGlobal("document", { hidden: true })
    await client.options.hydrate?.({
      data: { meta: {} },
      user: { subject: A, name: "Ann Lee" },
    })
    expect(client.options.context.host.user).toBeUndefined()
    expect(JSON.stringify(error.mock.calls)).not.toContain("Ann Lee")
    error.mockRestore()
  })

  it("is never shown in the runtime of another person", async () => {
    const { router, scope } = await served("/")
    const inBrowser = async (step: () => unknown) => {
      vi.stubGlobal("document", { hidden: true })
      await step()
      vi.unstubAllGlobals()
    }
    await inBrowser(() => scope.holder.replace(createClientRuntime(scope, B)))
    expect(scope.user?.subject).toBe(A)
    const stale = render(router)
    expect(menuOf(stale)).toBeDefined()
    expect(userOf(stale)).toBeUndefined()
    expect(stale).not.toContain("Ann Lee")

    // Ім'я вже на місці, коли екран дізнається про нового користувача
    const seen: unknown[] = []
    scope.holder.subscribe(() => seen.push(scope.user?.name))
    await inBrowser(() => {
      const user = { id: B.toUpperCase(), name: "Bob Ray", email: "b@e2e.test" }
      vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ user })))
      return signIn(scope, "b@e2e.test", "pw")
    })
    expect(seen).toEqual(["Bob Ray"])
    expect(userOf(render(router))).toBe("Bob Ray")
    scope.holder.current()?.dispose()
  })

  it.each(["signed-out", "session-changed", "disposed"] as const)(
    "goes with the runtime: %s",
    async (reason) => {
      const { scope } = await served("/")
      expect(scope.user).toBeDefined()
      scope.holder.replace(undefined, reason)
      expect(scope.user).toBeUndefined()
    }
  )
})

describe("the look of the first frame", () => {
  const cookieOf = (subject: string, theme = "dark") =>
    `simetra-interface=${encodeURIComponent(
      JSON.stringify({
        format: 1,
        subject,
        theme,
        density: "compact",
        menuCollapsed: true,
      })
    )}`
  const rootTag = (html: string) => /<html[^>]*>/.exec(html)![0]
  const collapsed = (html: string) =>
    /data-region="frame-menu"[^>]*data-collapsed/.test(html)

  it("the server HTML has the theme, the density and the collapsed menu of the user", async () => {
    request.cookie = cookieOf(A)
    const { router, html } = await served("/")
    expect(rootTag(html)).toContain('data-theme="dark"')
    expect(rootTag(html)).toContain('data-density="compact"')
    expect(collapsed(html)).toBe(true)
    // Те саме значення доходить до клієнта: його перший кадр повторює HTML.
    const state = JSON.parse(JSON.stringify(await router.options.dehydrate?.()))
    const client = getRouter()
    vi.stubGlobal("document", { hidden: true })
    await client.options.hydrate?.(state)
    const { host } = client.options.context
    expect(host.settings).toEqual({
      theme: "dark",
      density: "compact",
      menuCollapsed: true,
    })
    host.holder.current()?.dispose()
  })

  it.each([
    ["of another user", cookieOf(B)],
    ["with a raw value", cookieOf(A, '"><script>')],
    ["absent", ""],
  ])("a cookie %s gives no theme", async (_, cookie) => {
    request.cookie = cookie
    const { html } = await served("/")
    expect(rootTag(html)).not.toContain("data-theme")
    expect(html).not.toContain('"><script>')
  })

  it("without a session the page has the look of the system", async () => {
    pageSession.mockResolvedValue(null)
    request.cookie = cookieOf(A)
    const { html } = await served("/login")
    expect(rootTag(html)).not.toMatch(/data-(theme|density)/)
  })

  // `<html>` малює корінь і тоді, коли сторінки немає: вигляду може не бути, а
  // винятку — ні.
  it.each<[string, () => unknown, string]>([
    [
      "the session read fails",
      () => pageSession.mockRejectedValue(new Error("no database")),
      "/clients",
    ],
    [
      "the runtime fails",
      () =>
        ssrTransport.mockImplementation(() => {
          throw new Error("no transport")
        }),
      "/clients",
    ],
    ["the address is unknown", () => undefined, "/nowhere"],
  ])("%s: there is still a document in the language", async (_, fail, path) => {
    request.cookie = cookieOf(A)
    fail()
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const { html } = await served(path)
    expect(rootTag(html)).toContain('lang="')
    error.mockRestore()
  })
})
