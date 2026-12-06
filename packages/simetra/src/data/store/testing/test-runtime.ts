import {
  ZERO_UUID,
  type CatalogEntry,
  type ClientCatalog,
  type RightsRow,
  type RightsSnapshot,
  type SourceAdapter,
} from "simetra/model"
import { SUBJECT, clientCatalog } from "../../__tests__/support"
import {
  createDataRuntime,
  type DataRuntime,
  type DataRuntimeOptions,
} from "../../runtime/runtime"
import { S, OBJECTS } from "../__tests__/core-support"
import type { FakeSource } from "./fake-source"
import {
  createFakeSignalTransport,
  type FakeSignalTransport,
} from "./fake-signal-transport"
import { serverTransport } from "./server-transport"

/*
 * Фабрика рантайму для тестів хостів: проводку сигналів і прав робить один
 * раз тут, а тест хоста її не бачить. Рантайм, зібраний нею, отримує канал
 * сигналів, знімок прав і міст до фейкового сервера, тож події сервера
 * (`serverEvents`) ідуть тим самим шляхом, що й у застосунку.
 */

/** The user the fake rights snapshot belongs to: a non-null `userId` opens the subscriptions. */
export const TEST_USER = "00000000-0000-4000-8000-0000000000a1"
/** The scope every seeded row of the fake belongs to. */
export const TEST_SCOPE = S

/** What the factory wired around one runtime. */
export interface TestRuntimeParts {
  readonly fake: FakeSource
  readonly signals: FakeSignalTransport
  readonly wire: ReturnType<typeof serverTransport>
  readonly catalog: ClientCatalog
}

const registry = new WeakMap<DataRuntime, TestRuntimeParts>()

/** The wiring of a runtime made by {@link createTestRuntime}. */
export function testRuntimeOf(runtime: DataRuntime): TestRuntimeParts {
  const parts = registry.get(runtime)
  if (parts === undefined) {
    throw new Error("not a runtime made by createTestRuntime")
  }
  return parts
}

/**
 * The client catalog of the host tests: it carries `rightsSnapshot`, so the
 * runtime subscribes to the signal channels. An entry without `rights` stays
 * permissive and is never hidden by a rights change: a test that needs
 * `hidden` passes its entries with `rights: catalogRights()`.
 */
export function testCatalog(
  objects: readonly CatalogEntry[] = OBJECTS
): ClientCatalog {
  return { ...clientCatalog(), rightsSnapshot: true, objects: [...objects] }
}

/** A read grant over the scope for every object of the catalog. */
export function readGrant(
  objects: readonly CatalogEntry[],
  userId: string | null = TEST_USER
): RightsSnapshot {
  const rights: RightsRow[] = objects.map((entry) => ({
    level: "scope",
    levelId: null,
    scope: TEST_SCOPE,
    container: null,
    object: entry.kindLabel,
    action: "read",
    extent: "any",
    dimensionId: null,
  }))
  // Вид скоупа — з каталогу: фабрика не тягне фікстур T0.
  const scopeKind = objects.find((o) => o.scopeKindId !== undefined)
  return {
    userId,
    scopeSets: [
      { scopeKind: scopeKind?.scopeKindId ?? ZERO_UUID, scope: TEST_SCOPE },
    ],
    rights,
    members: [],
    heldContainers: [],
    dimensionValues: [],
  }
}

export interface TestRuntimeInit {
  readonly fake: FakeSource
  /** Default `testCatalog()`; the catalog must carry `rightsSnapshot`. */
  readonly catalog?: ClientCatalog
  /** The adapter the objects read through; default the fake's own. */
  readonly adapter?: (fake: FakeSource) => SourceAdapter
  readonly limits?: DataRuntimeOptions["limits"]
  /** Builds the runtime from the wired options (the shell app does it over its catalog). */
  readonly create?: (
    options: Omit<DataRuntimeOptions, "catalog">
  ) => DataRuntime
}

/**
 * A runtime over the fake server with the signal and rights wiring done once:
 * a signal transport, a read grant of the seeded scope for a non-null user and
 * a wire transport that bridges `read`, `run` and `version` to the fake.
 */
export function createTestRuntime(init: TestRuntimeInit) {
  const { fake } = init
  const catalog = init.catalog ?? testCatalog()
  if (catalog.rightsSnapshot !== true) {
    throw new Error("createTestRuntime: the catalog needs rightsSnapshot")
  }
  if (fake.rightsSnapshot.userId === null) {
    fake.rightsSnapshot = readGrant(catalog.objects)
    fake.rightsVersion = "1".repeat(64)
  }
  const wire = serverTransport(fake)
  const signals = createFakeSignalTransport()
  const options: Omit<DataRuntimeOptions, "catalog"> = {
    transport: wire.transport,
    subject: SUBJECT,
    log: () => {},
    signals: () => signals,
    sources: {
      override: Object.fromEntries(
        catalog.objects.map((entry) => [
          `${entry.kind}.${entry.name}`,
          () => init.adapter?.(fake) ?? fake.adapter,
        ])
      ),
    },
    ...(init.limits === undefined ? {} : { limits: init.limits }),
  }
  const runtime =
    init.create?.(options) ?? createDataRuntime({ ...options, catalog })
  const parts: TestRuntimeParts = { fake, signals, wire, catalog }
  registry.set(runtime, parts)
  return { runtime, ...parts }
}
