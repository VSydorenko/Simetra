import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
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
  nodeExec,
  runContainerLabels,
  runContainers,
} from "../../../simetra/test/db/external"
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
import { startSignalStand, type SignalStand } from "../testing/signal-stand"
import { SIGNAL_CONSUMER_ENV } from "../tools/signals-config"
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

// Мітка однієї спроби старту: оракул бачить лише свій стенд, а не стенди
// інших файлів того самого прогону
const ATTEMPT_LABEL = "simetra-test-attempt"

/**
 * Мітки стенда: мітки прогону, за якими сторож стека шукає контейнери
 * (`runContainerLabels` дає аргументи `--label k=v`), і мітка спроби.
 */
function standLabels(attempt: string): Record<string, string> {
  const args = runContainerLabels(runTag())
  const labels: Record<string, string> = { [ATTEMPT_LABEL]: attempt }
  for (let i = 1; i < args.length; i += 2) {
    const [key, value] = args[i]!.split("=", 2) as [string, string]
    labels[key] = value
  }
  return labels
}

/** Імена контейнерів спроби `attempt`, і живих, і зупинених. */
const attemptContainers = async (attempt: string) =>
  lines(
    await docker([
      "ps",
      "-a",
      "--filter",
      `label=${ATTEMPT_LABEL}=${attempt}`,
      "--format",
      "{{.Names}}",
    ])
  )

/**
 * Спроба старту стенда, що має відмовити: помилка й події `create` контейнера
 * з міткою цієї спроби — прибирання після збою стирає сам контейнер, а подію
 * ні. Стенд, що всупереч очікуванню стартував, зупиняється тут же.
 */
async function refusedStart(
  options: Omit<Parameters<typeof startSignalStand>[0], "labels">
) {
  const attempt = randomUUID()
  const since = new Date(Date.now() - 1_000).toISOString()
  let error: unknown
  await startSignalStand({ ...options, labels: standLabels(attempt) }).then(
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
      `label=${ATTEMPT_LABEL}=${attempt}`,
      "--format",
      "{{.Actor.Attributes.name}}",
    ])
  )
  return { error, created, containers: await attemptContainers(attempt) }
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
          values: { description: "Org" },
          creatorMember: {},
        })
        const org = created.operations[0]!.row!.ref as string
        const attempt = randomUUID()
        stand = await startSignalStand({
          db,
          project,
          origin: APP_ORIGIN,
          labels: standLabels(attempt),
        })
        expect(stand.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
        expect(stand.wsUrl).toBe(
          `${stand.url.replace("http:", "ws:")}/connection/websocket`
        )
        const [container] = await attemptContainers(attempt)
        // Сторож стека бачить стенд за парою міток прогону й стека
        expect(await runContainers(nodeExec)).toContainEqual({
          name: container,
          tag: runTag(),
        })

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
          expectedVersion: created.operations[0]!.row!.version as number,
          values: {},
        })
        const signal = await subscribed.subscription.next(
          (d) => (d.keys as { id?: string } | undefined)?.id === org
        )
        expect(signal.data).toMatchObject({
          op: "update",
          keys: { id: org },
          row_ver: updated.operations[0]!.row!.version,
        })
        outcome.client.disconnect()

        await stand.stop()
        expect(await attemptContainers(attempt)).toEqual([])
        // Повтор — без помилки
        await stand.stop()
      } finally {
        await stand?.stop()
        await rt.close()
      }
    })
  }, 120_000)

  // DB-рівень: розбіжність видно лише між `pg` перевірки й pgx контейнера,
  // тож оракул — середовище справжнього контейнера
  it("hands the container the checked database even when the DSN names another one in ?dbname=", async () => {
    await withRunDatabase(async (db) => {
      const conflicting = new URL(db.urls.signals)
      // Бази з таким ім'ям немає: споживач з сирим DSN нічого не зачепить
      conflicting.searchParams.set("dbname", `simetra_absent_${runTag()}`)
      const attempt = randomUUID()
      let stand: SignalStand | undefined
      try {
        stand = await startSignalStand({
          db: { ...db, urls: { ...db.urls, signals: conflicting.toString() } },
          project,
          origin: APP_ORIGIN,
          labels: standLabels(attempt),
        })
        const [container] = await attemptContainers(attempt)
        const env = JSON.parse(
          await docker(["inspect", "-f", "{{json .Config.Env}}", container!])
        ) as string[]
        // pgx бере `dbname` із запиту поверх шляху: база контейнера — шлях
        // лише без `dbname`. Поля, а не рядок: diff не друкує пароль
        const consumed = [
          SIGNAL_CONSUMER_ENV.dsn,
          SIGNAL_CONSUMER_ENV.notificationDsn,
        ].map((variable) => {
          const value = env.find((e) => e.startsWith(`${variable}=`))
          const url = new URL(value!.slice(variable.length + 1))
          return {
            variable,
            path: url.pathname,
            dbname: url.searchParams.getAll("dbname"),
          }
        })
        expect(consumed).toEqual([
          {
            variable: SIGNAL_CONSUMER_ENV.dsn,
            path: `/${db.name}`,
            dbname: [],
          },
          {
            variable: SIGNAL_CONSUMER_ENV.notificationDsn,
            path: `/${db.name}`,
            dbname: [],
          },
        ])
      } finally {
        await stand?.stop()
      }
    })
  }, 60_000)

  it("refuses a run database without the development flag before any container is created", async () => {
    await withRunDatabase(async (db) => {
      await resetFlag(db.name)
      const { error, created, containers } = await refusedStart({
        db,
        project,
        origin: APP_ORIGIN,
      })
      expect(error).toMatchObject(refusal("testing.not-development"))
      expect(created).toEqual([])
      expect(containers).toEqual([])
    })
  }, 60_000)

  it("refuses a signals DSN off this machine before connecting or creating a container", async () => {
    await withRunDatabase(async (db) => {
      const remote = new URL(db.urls.signals)
      // DSN прогону несе хост параметром запиту (`runDatabaseDsn`)
      // Ім'я `.invalid` не розв'язується одразу: без ранньої перевірки хоста
      // спроба впала б іншою помилкою, а не зависла до тайм-ауту
      remote.searchParams.set("host", "db.example.invalid")
      const { error, created } = await refusedStart({
        db: { ...db, urls: { ...db.urls, signals: remote.toString() } },
        project,
        origin: APP_ORIGIN,
      })
      expect(error).toMatchObject(refusal("testing.not-local"))
      expect(created).toEqual([])
    })
  }, 60_000)

  // DB-рівень: до кроку Docker стенд доходить лише після перевірки ознаки
  // на справжній базі
  it("frees its config dir and JWKS server when Docker is unavailable and the cleanup `rm` fails too", async () => {
    await withRunDatabase(async (db) => {
      const scratch = await mkdtemp(join(tmpdir(), "simetra-stand-tmp-"))
      const servers = () =>
        process.getActiveResourcesInfo().filter((r) => r === "TCPServerWrap")
          .length
      const before = servers()
      const saved = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR }
      // Без `docker` у PATH падають і `run`, і прибиральний `rm`; TMPDIR —
      // власний, тож залишений каталог конфігу видно
      process.env.PATH = scratch
      process.env.TMPDIR = scratch
      let error: unknown
      try {
        await startSignalStand({ db, project, origin: APP_ORIGIN }).then(
          (stand) => stand.stop(),
          (e: unknown) => {
            error = e
          }
        )
      } finally {
        process.env.PATH = saved.PATH
        if (saved.TMPDIR === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = saved.TMPDIR
      }
      try {
        expect(String(error)).toMatch(/^Error: docker run: /)
        expect(await readdir(scratch)).toEqual([])
        expect(servers()).toBe(before)
      } finally {
        await rm(scratch, { recursive: true, force: true })
      }
    })
  }, 60_000)
})
