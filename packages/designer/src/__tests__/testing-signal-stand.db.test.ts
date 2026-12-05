import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog } from "simetra/compiler"
import {
  channelTopic,
  type MetadataRef,
  type RuntimeCatalog,
  type SessionClaims,
} from "simetra/model"
import { createCentrifugoTokens } from "simetra/server/signals"
import {
  ORG_KIND_ID,
  policyDomain,
  profileLayer,
  runTag,
  tenantSelfService,
} from "../../../simetra/test/support"
import {
  closeAllClients,
  connectSignals,
} from "../../../simetra/test/db/signal-stand"
import { createTestUser } from "../testing/identity"
import {
  compileProject,
  createRunDatabase,
  prepareRunTemplate,
  type RunDatabase,
  type RunTemplate,
} from "../testing/run-database"
import { createTestRuntime } from "../testing/runtime"
import {
  SIGNAL_STAND_LABEL,
  startSignalStand,
  type SignalStand,
} from "../testing/signal-stand"
import {
  ADMIN,
  APP_ORIGIN,
  appFactory,
  logins,
  refusal,
  resetFlag,
} from "./support/testing-entry"

// DB-рівень: доставку сигналу запису з outbox бази прогону й відмову токена
// з чужим `aud`/`iss` вирішує справжній Centrifugo в контейнері, а ознаку
// бази — сама база

const ORGANIZATION: MetadataRef = { kind: "Catalog", name: "Organization" }

let project: string
let projectName: string
let catalog: RuntimeCatalog
let template: RunTemplate

beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), "simetra-signal-stand-test-"))
  project = join(root, "metadata")
  for (const [path, content] of policyDomain(
    tenantSelfService(),
    profileLayer()
  )) {
    await mkdir(dirname(join(project, path)), { recursive: true })
    await writeFile(join(project, path), content)
  }
  const model = await compileProject(project)
  projectName = model.project.name
  catalog = buildRuntimeCatalog(model)
  template = await prepareRunTemplate({
    adminUrl: ADMIN,
    project,
    auth: appFactory,
    tag: runTag(),
    logins: logins(),
  })
}, 180_000)

afterAll(async () => {
  closeAllClients()
  await template?.drop()
  if (project !== undefined)
    await rm(dirname(project), { recursive: true, force: true })
})

async function withRunDatabase(fn: (db: RunDatabase) => Promise<void>) {
  const db = await createRunDatabase({
    adminUrl: ADMIN,
    template: template.name,
    tag: runTag(),
    logins: logins(),
  })
  try {
    await fn(db)
  } finally {
    await db.drop()
  }
}

const docker = (args: string[]) =>
  new Promise<string>((resolve, reject) =>
    execFile(
      "docker",
      args,
      { encoding: "utf8", timeout: 30_000 },
      (error, stdout, stderr) =>
        error === null ? resolve(stdout) : reject(new Error(stderr))
    )
  )

const lines = (out: string) => out.split("\n").filter((l) => l !== "")

/** Контейнери стенда бази `db`, і живі, і зупинені. */
const standContainers = async (db: RunDatabase) =>
  lines(
    await docker([
      "ps",
      "-aq",
      "--filter",
      `label=${SIGNAL_STAND_LABEL}=${db.name}`,
    ])
  )

/**
 * Спроба старту стенда, що має відмовити: помилка й події `create` контейнера
 * стенда бази `db` за час спроби — прибирання після збою стирає сам контейнер,
 * а подію ні. Стенд, що всупереч очікуванню стартував, зупиняється тут же.
 */
async function refusedStart(
  db: RunDatabase,
  options: Parameters<typeof startSignalStand>[0]
) {
  const since = new Date(Date.now() - 1_000).toISOString()
  let error: unknown
  await startSignalStand(options).then(
    (stand) => stand.stop(),
    (e: unknown) => {
      error = e
    }
  )
  const until = new Date(Date.now() + 1_000).toISOString()
  const created = lines(
    await docker([
      "events",
      "--since",
      since,
      "--until",
      until,
      "--filter",
      "type=container",
      "--filter",
      "event=create",
      "--filter",
      `label=${SIGNAL_STAND_LABEL}=${db.name}`,
      "--format",
      "{{.Actor.Attributes.name}}",
    ])
  )
  return { error, created }
}

describe("startSignalStand", () => {
  it("delivers a write signal to a client with a token of its keys, refuses a wrong aud or iss, and stop() removes the container", async () => {
    await withRunDatabase(async (db) => {
      const a = await createTestUser(db, {
        auth: appFactory,
        email: "a@example.test",
      })
      const rt = await createTestRuntime({ db, catalog })
      let stand: SignalStand | undefined
      try {
        const created = await rt.as(a).run({
          action: "create",
          object: ORGANIZATION,
          creatorMember: {},
        })
        const org = created.rows[0]!.ref as string
        stand = await startSignalStand({
          db,
          project,
          origin: APP_ORIGIN,
          tag: runTag(),
        })
        expect(stand.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
        expect(stand.wsUrl).toBe(
          `${stand.url.replace("http:", "ws:")}/connection/websocket`
        )
        expect(await standContainers(db)).toHaveLength(1)

        const claims: SessionClaims = {
          sub: a.id.toLowerCase(),
          is_anonymous: false,
        }
        const channel = channelTopic({
          kind: "changes",
          scopeKindId: ORG_KIND_ID,
          scope: org,
          object: catalog.objects.find((o) => o.name === "Organization")!.id,
        })
        const grant = await rt.runtime.authorizeChannels(claims, [channel])
        expect(grant.channels).toEqual([channel])
        const portOf = (audience: string, issuer: string) =>
          createCentrifugoTokens({ keys: stand!.keys, audience, issuer })

        // Токен з чужим `aud` чи `iss` Centrifugo відкидає, як у production
        for (const [audience, issuer] of [
          ["centrifugo:another-project", APP_ORIGIN],
          [`centrifugo:${projectName}`, "http://elsewhere.test"],
        ] as const) {
          const wrong = await portOf(audience, issuer)
          const outcome = await connectSignals(stand, {
            token: (await wrong.connectionToken(grant)).token,
          })
          expect(outcome.state).toBe("refused")
        }

        const tokens = await portOf(`centrifugo:${projectName}`, APP_ORIGIN)
        const outcome = await connectSignals(stand, {
          token: (await tokens.connectionToken(grant)).token,
        })
        if (outcome.state !== "connected")
          throw new Error(`connect refused: ${JSON.stringify(outcome)}`)
        const [token] = await tokens.channelTokens(grant)
        const subscribed = await outcome.client.subscribe(channel, {
          token: token!.token,
        })
        if (subscribed.state !== "subscribed")
          throw new Error(`subscribe refused: ${JSON.stringify(subscribed)}`)
        const updated = await rt.as(a).run({
          action: "update",
          object: ORGANIZATION,
          id: org,
          expectedVersion: created.rows[0]!.version as number,
          values: {},
        })
        const signal = await subscribed.subscription.next(
          (d) => (d.keys as { id?: string } | undefined)?.id === org
        )
        expect(signal.data).toMatchObject({
          op: "update",
          keys: { id: org },
          row_ver: updated.rows[0]!.version,
        })
        outcome.client.disconnect()

        await stand.stop()
        expect(await standContainers(db)).toEqual([])
        // Повтор — без помилки
        await stand.stop()
      } finally {
        await stand?.stop()
        await rt.close()
      }
    })
  }, 120_000)

  it("refuses a run database without the development flag before any container is created", async () => {
    await withRunDatabase(async (db) => {
      await resetFlag(db.name)
      const { error, created } = await refusedStart(db, {
        db,
        project,
        origin: APP_ORIGIN,
      })
      expect(error).toMatchObject(refusal("testing.not-development"))
      expect(created).toEqual([])
      expect(await standContainers(db)).toEqual([])
    })
  }, 60_000)

  it("refuses a signals DSN off this machine before connecting or creating a container", async () => {
    await withRunDatabase(async (db) => {
      const remote = new URL(db.urls.signals)
      // DSN прогону несе хост параметром запиту (`runDatabaseDsn`)
      // Ім'я `.invalid` не розв'язується одразу: без ранньої перевірки хоста
      // спроба впала б іншою помилкою, а не зависла до тайм-ауту
      remote.searchParams.set("host", "db.example.invalid")
      const { error, created } = await refusedStart(db, {
        db: { ...db, urls: { ...db.urls, signals: remote.toString() } },
        project,
        origin: APP_ORIGIN,
      })
      expect(error).toMatchObject(refusal("testing.not-local"))
      expect(created).toEqual([])
    })
  }, 60_000)
})
