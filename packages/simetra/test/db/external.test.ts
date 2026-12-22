import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createRunBucket,
  deleteRunBucket,
  type Exec,
  type Fetch,
  nodeExec,
  removeEmptyRunBucket,
  removeRunResources,
  runBuckets,
  runContainerLabels,
  runContainers,
} from "./external"
import { garageAdminToken, PROVIDER_ENV, profileStack } from "./profile"
import { sweepRun } from "./sweep"

// Підставна база: недосяжна на з'єднанні, із запитом, що ніколи не повертається,
// чи порожня. Прибиральник мусить дійти до зовнішніх ресурсів у кожному разі
const db = vi.hoisted(() => ({
  mode: "refuse" as "refuse" | "hang" | "empty",
}))
vi.mock("pg", () => {
  class Client {
    connect(): Promise<void> {
      return db.mode === "refuse"
        ? Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:54422"))
        : Promise.resolve()
    }
    query(): Promise<{ rows: never[] }> {
      // Без реакції й на `end()`: межу мусить тримати сам прибиральник
      return db.mode === "hang"
        ? new Promise(() => {})
        : Promise.resolve({ rows: [] })
    }
    end(): Promise<void> {
      return Promise.resolve()
    }
  }
  return { default: { Client } }
})

const TAG = "abc123"
const OTHER_TAG = "zzz999"
const postgres = profileStack("postgres")

type FakeContainer = { name: string; tag: string; stack: string }

/**
 * Підставний docker: `ps` фільтрує контейнери за переданими `--filter`, як
 * справжній, а `rm` видаляє їх зі стану й пише виклик.
 */
function fakeDocker(containers: FakeContainer[]): {
  exec: Exec
  calls: string[][]
  alive: () => string[]
} {
  const state = [...containers]
  const calls: string[][] = []
  const exec: Exec = (file, args) => {
    calls.push([file, ...args])
    if (args[0] === "ps") {
      const filters = args.flatMap((a, i) =>
        args[i - 1] === "--filter" ? [a.replace(/^label=/, "")] : []
      )
      const matches = (c: FakeContainer): boolean =>
        filters.every((f) => {
          const [key, value] = f.split("=")
          const labels: Record<string, string> = {
            "simetra-run": c.tag,
            "simetra-stack": c.stack,
          }
          const label = labels[key ?? ""]
          return label !== undefined && (value === undefined || label === value)
        })
      return Promise.resolve(
        state
          .filter(matches)
          .map((c) => `${c.name}\t${c.tag}\n`)
          .join("")
      )
    }
    if (args[0] === "rm") {
      for (const name of args.slice(3)) {
        const i = state.findIndex((c) => c.name === name)
        if (i >= 0) state.splice(i, 1)
      }
      return Promise.resolve("")
    }
    return Promise.reject(new Error(`unexpected docker ${args.join(" ")}`))
  }
  return { exec, calls, alive: () => state.map((c) => c.name) }
}

type FakeBucket = { id: string; alias: string; objects: number }

/** Підставна адмінка Garage v2: маршрути й форми відповідей звірено з v2.5.0. */
function fakeGarage(
  buckets: FakeBucket[],
  o: {
    hang?: (endpoint: string) => boolean
    status?: number
    // Справжній Garage не видаляє непорожній бакет
    nonEmpty?: (alias: string) => boolean
  } = {}
): { fetch: Fetch; requests: Request[]; buckets: () => FakeBucket[] } {
  const state = [...buckets]
  const requests: Request[] = []
  const fetch: Fetch = (input, init) => {
    const request = new Request(input, init)
    requests.push(request)
    const url = new URL(request.url)
    const endpoint = url.pathname.replace(/^\/v2\//, "")
    if (o.hang?.(endpoint) === true)
      // Як справжній fetch: висить, доки сигнал не перерве
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason)
        )
      })
    const json = (body: unknown, status = 200): Promise<Response> =>
      Promise.resolve(Response.json(body, { status }))
    if (o.status !== undefined) return json({ code: "InternalError" }, o.status)
    const id = url.searchParams.get("id")
    const bucket = state.find((b) => b.id === id)
    if (endpoint === "ListBuckets")
      return json(state.map((b) => ({ id: b.id, globalAliases: [b.alias] })))
    if (endpoint === "GetBucketInfo")
      return bucket === undefined
        ? json({ code: "NoSuchBucket" }, 404)
        : json({ id: bucket.id, objects: bucket.objects })
    if (endpoint === "DeleteBucket") {
      if (bucket === undefined) return json({ code: "NoSuchBucket" }, 404)
      if (o.nonEmpty?.(bucket.alias) === true)
        return json({ code: "BucketNotEmpty" }, 409)
      state.splice(state.indexOf(bucket), 1)
      return json(null)
    }
    if (endpoint === "CreateBucket") return json({ id: "new-id" })
    if (endpoint === "AllowBucketKey") return json({ id: "new-id" })
    return json({ code: "NotFound" }, 404)
  }
  return { fetch, requests, buckets: () => state }
}

afterEach(() => {
  vi.unstubAllEnvs()
  db.mode = "refuse"
})

describe("runContainers", () => {
  it("parses name and tag, skips a line without a tag, filters by stack", async () => {
    const docker = fakeDocker([
      { name: "simetra-run-abc123-a", tag: TAG, stack: "postgres" },
      { name: "untagged", tag: "", stack: "postgres" },
    ])
    expect(await runContainers("postgres", docker.exec)).toEqual([
      { name: "simetra-run-abc123-a", tag: TAG },
    ])
    expect(docker.calls[0]).toEqual(
      expect.arrayContaining(["--filter", "label=simetra-stack=postgres"])
    )
  })

  // Review Focus 1: прогони двох стеків одночасно не бачать контейнерів одне одного
  it("container of another stack is not a leak", async () => {
    const docker = fakeDocker([
      { name: "pg-run", tag: TAG, stack: "postgres" },
      { name: "second-run", tag: OTHER_TAG, stack: "postgres-2" },
    ])
    expect(await runContainers("postgres", docker.exec)).toEqual([
      { name: "pg-run", tag: TAG },
    ])
  })
})

// Інваріант 5: мітка стека — ключ стека на обох боках, не профіль
describe("stack key label (invariant 5)", () => {
  it("write side: runContainerLabels carries the key of the stack", () => {
    vi.stubEnv("SIMETRA_STACK", "2")
    expect(runContainerLabels(TAG, "postgres")).toEqual([
      "--label",
      `simetra-run=${TAG}`,
      "--label",
      "simetra-stack=postgres-2",
    ])
    vi.stubEnv("SIMETRA_STACK", undefined)
    expect(runContainerLabels(TAG, "postgres")).toContain(
      "simetra-stack=postgres"
    )
  })

  it("filter side: runContainers filters by the key, not by the profile", async () => {
    vi.stubEnv("SIMETRA_STACK", "2")
    const docker = fakeDocker([
      { name: "on-two", tag: TAG, stack: "postgres-2" },
      { name: "on-one", tag: TAG, stack: "postgres" },
    ])
    expect(await runContainers("postgres", docker.exec)).toEqual([
      { name: "on-two", tag: TAG },
    ])
    expect(docker.calls[0]).toEqual(
      expect.arrayContaining(["--filter", "label=simetra-stack=postgres-2"])
    )
  })

  it("a container written with the label and read by the filter round-trips per stack", async () => {
    vi.stubEnv("SIMETRA_STACK", "3")
    const labels = runContainerLabels(TAG, "postgres")
    const stack = labels[labels.length - 1]!.replace("simetra-stack=", "")
    const docker = fakeDocker([{ name: "mine", tag: TAG, stack }])
    expect(await runContainers("postgres", docker.exec)).toHaveLength(1)
    vi.stubEnv("SIMETRA_STACK", "1")
    expect(await runContainers("postgres", docker.exec)).toHaveLength(0)
  })

  it("the docker ps hint carries SIMETRA_STACK and the key for N other than 1, unchanged for 1", async () => {
    const failing: Exec = () => Promise.reject(new Error("docker is down"))
    const hint = async (): Promise<string> =>
      (
        await removeRunResources(TAG, "postgres", {
          exec: failing,
          fetch: fakeGarage([]).fetch,
          deadlineMs: 5_000,
        })
      ).cleanup[0]!
    vi.stubEnv("SIMETRA_STACK", "2")
    expect(await hint()).toBe(
      `SIMETRA_STACK=2 docker ps -a --filter label=simetra-run=${TAG} --filter label=simetra-stack=postgres-2  # then docker rm -f -v each`
    )
    vi.stubEnv("SIMETRA_STACK", undefined)
    expect(await hint()).toBe(
      `docker ps -a --filter label=simetra-run=${TAG} --filter label=simetra-stack=postgres  # then docker rm -f -v each`
    )
  })

  it("Garage admin calls go to the admin port of the selected stack", async () => {
    vi.stubEnv("SIMETRA_STACK", "2")
    const urls: string[] = []
    const fetcher: Fetch = (input) => {
      urls.push(String(input))
      return Promise.resolve(new Response("[]"))
    }
    await runBuckets(profileStack("postgres"), fetcher, 1_000)
    expect(urls[0]).toMatch(/^http:\/\/127\.0\.0\.1:3913\//)
  })
})

describe("runBuckets", () => {
  it("keeps only run-<tag> buckets, counts objects and sends the token", async () => {
    const garage = fakeGarage([
      { id: "b1", alias: `run-${TAG}`, objects: 2 },
      { id: "b2", alias: "simetra-dev", objects: 0 },
      { id: "b3", alias: "run-not-a-tag", objects: 0 },
    ])
    expect(await runBuckets(postgres, garage.fetch, 1_000)).toEqual([
      { id: "b1", name: `run-${TAG}`, tag: TAG, objects: 2 },
    ])
    for (const request of garage.requests)
      expect(request.headers.get("authorization")).toBe(
        `Bearer ${garageAdminToken()}`
      )
  })
})

// Review Focus 5: порожній перелік через недоступний docker чи Garage сховав би витік
describe("lister failure fails the run", () => {
  it("throws when docker fails", async () => {
    const exec: Exec = () => Promise.reject(new Error("docker: not found"))
    await expect(runContainers("postgres", exec)).rejects.toThrow(/docker/)
  })

  // Завислий демон docker: справжній процес, що не виходить, — межу тримає
  // `nodeExec`, а не тест
  it("throws before the deadline when docker exec hangs", async () => {
    const hung: Exec = (_file, _args, opts) =>
      nodeExec(process.execPath, ["-e", "setInterval(() => {}, 1000)"], opts)
    const started = Date.now()
    await expect(runContainers("postgres", hung, 300)).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it("throws when the Garage admin API answers 500", async () => {
    const garage = fakeGarage([], { status: 500 })
    await expect(runBuckets(postgres, garage.fetch, 1_000)).rejects.toThrow(
      /500/
    )
  })
})

describe("removeRunResources", () => {
  it("removes the tag's containers and its empty bucket, nothing else", async () => {
    const docker = fakeDocker([
      { name: "mine", tag: TAG, stack: "postgres" },
      { name: "other-run", tag: OTHER_TAG, stack: "postgres" },
      { name: "other-stack", tag: TAG, stack: "postgres-2" },
    ])
    const garage = fakeGarage([
      { id: "mine", alias: `run-${TAG}`, objects: 0 },
      { id: "theirs", alias: `run-${OTHER_TAG}`, objects: 0 },
    ])
    const result = await removeRunResources(TAG, "postgres", {
      exec: docker.exec,
      fetch: garage.fetch,
      deadlineMs: 5_000,
    })
    expect(result).toEqual({
      removed: ["container mine", `bucket run-${TAG}`],
      left: [],
      cleanup: [],
    })
    expect(docker.alive()).toEqual(["other-run", "other-stack"])
    expect(garage.buckets().map((b) => b.id)).toEqual(["theirs"])
    expect(docker.calls).toContainEqual(["docker", "rm", "-f", "-v", "mine"])
  })

  it("leaves a Garage bucket with objects and reports it: no object is deleted", async () => {
    const mine = `run-${TAG}`
    const garage = fakeGarage([{ id: "full", alias: mine, objects: 5 }])
    const result = await removeRunResources(TAG, "postgres", {
      exec: fakeDocker([]).exec,
      fetch: garage.fetch,
      deadlineMs: 5_000,
    })
    expect(result).toEqual({
      removed: [],
      left: [`bucket ${mine} (5 object(s))`],
      cleanup: [`bucket ${mine}: empty and delete in Garage`],
    })
    expect(garage.buckets().map((b) => b.id)).toEqual(["full"])
    expect(garage.requests.some((r) => r.url.includes("DeleteBucket"))).toBe(
      false
    )
  })

  // І13: прибиральник адресує рівно бакет свого тегу
  it("touches only the bucket named by its own tag", async () => {
    const mine = `run-${TAG}`
    const theirs = `run-${OTHER_TAG}`
    const garage = fakeGarage([
      { id: "m", alias: mine, objects: 0 },
      { id: "t", alias: theirs, objects: 0 },
      { id: "d", alias: "simetra-dev", objects: 0 },
    ])
    await removeRunResources(TAG, "postgres", {
      exec: fakeDocker([]).exec,
      fetch: garage.fetch,
      deadlineMs: 5_000,
    })
    expect(garage.buckets().map((b) => b.id)).toEqual(["t", "d"])
  })

  it("an admin API failure is a report line, not a throw", async () => {
    const mine = `run-${TAG}`
    const result = await removeRunResources(TAG, "postgres", {
      exec: fakeDocker([]).exec,
      fetch: fakeGarage([], { status: 500 }).fetch,
      deadlineMs: 5_000,
    })
    expect(result.left).toEqual([
      expect.stringMatching(new RegExp(`^bucket ${mine} \\(.*500`)),
    ])
  })

  it("sweep keeps its deadline when every Garage call never answers", async () => {
    const mine = `run-${TAG}`
    const garage = fakeGarage([{ id: "b1", alias: mine, objects: 1 }], {
      hang: () => true,
    })
    const deadlineMs = 500
    const started = Date.now()
    const result = await removeRunResources(TAG, "postgres", {
      exec: fakeDocker([]).exec,
      fetch: garage.fetch,
      deadlineMs,
    })
    expect(Date.now() - started).toBeLessThan(deadlineMs + 1_000)
    expect(result.left).toEqual([expect.stringContaining(`bucket ${mine}`)])
  })
})

describe("createRunBucket", () => {
  it("creates the bucket and lets the dev key use it", async () => {
    const garage = fakeGarage([])
    expect(await createRunBucket(TAG, postgres, garage.fetch)).toBe("new-id")
    const [create, allow] = garage.requests
    expect(new URL(create!.url).pathname).toBe("/v2/CreateBucket")
    expect(await create!.json()).toEqual({ globalAlias: `run-${TAG}` })
    expect(new URL(allow!.url).pathname).toBe("/v2/AllowBucketKey")
    expect(await allow!.json()).toEqual({
      bucketId: "new-id",
      accessKeyId: expect.stringMatching(/^GK/),
      permissions: { read: true, write: true, owner: false },
    })
  })
})

describe("deleteRunBucket (a test's own teardown)", () => {
  it("deletes the emptied bucket of its own tag", async () => {
    const garage = fakeGarage([
      { id: "m", alias: `run-${TAG}`, objects: 0 },
      { id: "t", alias: `run-${OTHER_TAG}`, objects: 0 },
    ])
    expect(await deleteRunBucket(TAG, postgres, { fetch: garage.fetch })).toBe(
      true
    )
    expect(garage.buckets().map((b) => b.id)).toEqual(["t"])
  })

  it("is false for an absent bucket and refuses a non-empty one without deleting", async () => {
    expect(
      await deleteRunBucket(TAG, postgres, { fetch: fakeGarage([]).fetch })
    ).toBe(false)
    const garage = fakeGarage([{ id: "m", alias: `run-${TAG}`, objects: 1 }], {
      nonEmpty: () => true,
    })
    await expect(
      deleteRunBucket(TAG, postgres, { fetch: garage.fetch })
    ).rejects.toThrow(/409/)
    expect(garage.buckets().map((b) => b.id)).toEqual(["m"])
  })
})

describe("removeEmptyRunBucket", () => {
  it("is absent for a bucket that is not there", async () => {
    expect(
      await removeEmptyRunBucket(TAG, postgres, {
        fetch: fakeGarage([]).fetch,
      })
    ).toEqual({ status: "absent" })
  })

  // Тег перевіряється до першого виклику Garage: інакше нічого не стримало б
  // адресу `run-` чи `run-<будь-що>`
  it.each(["", "x", "ABC123", "abc/12"])(
    "refuses the tag %j before any Garage call",
    async (tag) => {
      const garage = fakeGarage([
        { id: "bare", alias: "run-", objects: 0 },
        { id: "bad", alias: `run-${tag}`, objects: 0 },
      ])
      await expect(
        removeEmptyRunBucket(tag, postgres, { fetch: garage.fetch })
      ).rejects.toThrow(/not a run tag/)
      await expect(
        removeRunResources(tag, "postgres", {
          exec: fakeDocker([]).exec,
          fetch: garage.fetch,
          deadlineMs: 1_000,
        })
      ).rejects.toThrow(/not a run tag/)
      expect(garage.requests).toEqual([])
    }
  )

  it("a test that left bytes: its bucket is reported and not deleted", async () => {
    const mine = `run-${TAG}`
    const garage = fakeGarage([{ id: "g", alias: mine, objects: 1 }])
    expect(
      await removeEmptyRunBucket(TAG, postgres, { fetch: garage.fetch })
    ).toEqual({ status: "non-empty", objects: 1 })
    expect(garage.buckets()).toHaveLength(1)
  })
})

describe("sweepRun", () => {
  const sweep = (docker: ReturnType<typeof fakeDocker>, deadlineMs: number) => {
    vi.stubEnv(PROVIDER_ENV, "postgres")
    return sweepRun(TAG, {
      deadlineMs,
      exec: docker.exec,
      fetch: fakeGarage([]).fetch,
    })
  }

  it("DB unreachable still removes containers", async () => {
    const docker = fakeDocker([{ name: "mine", tag: TAG, stack: "postgres" }])
    const result = await sweep(docker, 10_000)
    expect(result.dropped).toContain("container mine")
    expect(docker.alive()).toEqual([])
    // Невдала DB-фаза не мовчить: її причина — у `left`, ручний SQL — у `cleanup`
    expect(result.left).toEqual([expect.stringMatching(/ECONNREFUSED/)])
    expect(result.cleanup).toEqual([expect.stringContaining("DROP DATABASE")])
  })

  // DB-фаза отримує дедлайн мінус 5 с бюджету зовнішніх ресурсів: з
  // дедлайном 6 с зависла база тримає прибиральника ~1 с, а не 6
  it("a query that never returns does not take the external budget", async () => {
    db.mode = "hang"
    const docker = fakeDocker([{ name: "mine", tag: TAG, stack: "postgres" }])
    const started = Date.now()
    const result = await sweep(docker, 6_000)
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(900)
    expect(elapsed).toBeLessThan(2_000)
    expect(result.dropped).toEqual(["container mine"])
    expect(result.left).toEqual([expect.stringMatching(/database phase/)])
  })

  it("removes containers after the database pass finds nothing", async () => {
    db.mode = "empty"
    const docker = fakeDocker([{ name: "mine", tag: TAG, stack: "postgres" }])
    expect(await sweep(docker, 10_000)).toEqual({
      dropped: ["container mine"],
      left: [],
      cleanup: [],
    })
  })
})
