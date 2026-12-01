import {
  ZERO_UUID,
  channelTopic,
  type CatalogEntry,
  type RightsRow,
  type RightsSnapshot,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  catalogEntry,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import {
  canSubscribe,
  deniesSomePair,
  readAllowed,
  readNarrowed,
} from "../rights"

const KIND = "00000000-0000-4000-8000-0000000000c1"
const SCOPE = "00000000-0000-4000-8000-0000000000c2"
const OTHER = "00000000-0000-4000-8000-0000000000c3"
const OBJECT = "00000000-0000-4000-8000-0000000000c4"
const PLAIN = "00000000-0000-4000-8000-0000000000c5"
const USER = "00000000-0000-4000-8000-0000000000c6"
const LABEL = "task"

const scoped = (over: Partial<CatalogEntry> = {}): CatalogEntry =>
  catalogEntry({
    id: OBJECT,
    kindLabel: LABEL,
    scopeKindId: KIND,
    signal: true,
    rights: catalogRights(),
    ...over,
  })
const unscoped = (over: Partial<CatalogEntry> = {}): CatalogEntry => {
  // Контракт нескоупленого: без межі тенанта й множини скоупів.
  const rights = catalogRights({ readBoundary: [] })
  delete rights.scopeSet
  const entry: CatalogEntry = { ...scoped({ id: PLAIN, rights }), ...over }
  delete entry.scopeKindId
  delete entry.scopeColumn
  return entry
}

const row = (over: Partial<RightsRow> = {}): RightsRow => ({
  level: "scope",
  levelId: null,
  scope: SCOPE,
  container: null,
  object: LABEL,
  action: "read",
  extent: "any",
  dimensionId: null,
  ...over,
})
const snap = (
  rights: RightsRow[],
  scopeSets = [{ scopeKind: KIND, scope: SCOPE }],
  userId: string | null = USER,
  heldContainers: RightsSnapshot["heldContainers"] = []
): RightsSnapshot => ({
  userId,
  scopeSets,
  rights,
  members: [],
  heldContainers,
  dimensionValues: [],
})

const CONTAINER = "00000000-0000-4000-8000-0000000000c7"
const CONTAINER_2 = "00000000-0000-4000-8000-0000000000c8"
/** Контейнер мітки об'єкта, де актор має дієве контейнерне призначення. */
const held = (
  over: Partial<RightsSnapshot["heldContainers"][number]> = {}
) => ({ object: LABEL, container: CONTAINER, scope: SCOPE, ...over })
/** Знімок лише з контейнерами: роль без грантів рядків `read` не дає. */
const holder = (
  containers: RightsSnapshot["heldContainers"],
  rights: RightsRow[] = [],
  scopeSets = [{ scopeKind: KIND, scope: SCOPE }]
) => snap(rights, scopeSets, USER, containers)

const topic = (object = OBJECT, scope = SCOPE, kind = KIND) =>
  channelTopic({ kind: "changes", scopeKindId: kind, scope, object })

describe("canSubscribe", () => {
  const catalog = { objects: [scoped(), unscoped()] }
  const cases: [string, RightsSnapshot, string, boolean][] = [
    ["свій скоуп з правом", snap([row()]), topic(), true],
    ["обсяг own", snap([row({ extent: "own" })]), topic(), true],
    [
      "обсяг виміру",
      snap([row({ extent: "dimension", dimensionId: OTHER })]),
      topic(),
      true,
    ],
    ["учасник без read", snap([row({ action: "update" })]), topic(), false],
    ["право на чужу мітку", snap([row({ object: "other" })]), topic(), false],
    ["чужий скоуп", snap([row()]), topic(OBJECT, OTHER), false],
    ["скоуп поза scopeSets, але рядок є", snap([row()], []), topic(), false],
    [
      "scopeSets іншого виду",
      snap([row()], [{ scopeKind: OTHER, scope: SCOPE }]),
      topic(),
      false,
    ],
    [
      "рядок права чужого скоупу",
      snap([row({ scope: OTHER })]),
      topic(),
      false,
    ],
    [
      "лише контейнер, скоуплений",
      snap([row({ level: "container", container: OTHER })]),
      topic(),
      false,
    ],
    [
      "роль рівня global на скоупленому",
      snap([row({ level: "global", scope: null })]),
      topic(),
      false,
    ],
    [
      "роль everyUser на скоупленому",
      snap([row({ level: "everyUser", scope: null })]),
      topic(),
      false,
    ],
    [
      "нескоуплений з global",
      snap([row({ level: "global", scope: null })], []),
      topic(PLAIN, ZERO_UUID, ZERO_UUID),
      true,
    ],
    [
      "нескоуплений з everyUser",
      snap([row({ level: "everyUser", scope: null })], []),
      topic(PLAIN, ZERO_UUID, ZERO_UUID),
      true,
    ],
    [
      "нескоуплений з own",
      snap([row({ level: "global", scope: null, extent: "own" })], []),
      topic(PLAIN, ZERO_UUID, ZERO_UUID),
      true,
    ],
    [
      "нескоуплений з роллю рівня скоупу",
      snap([row()], []),
      topic(PLAIN, ZERO_UUID, ZERO_UUID),
      true,
    ],
    [
      "нескоуплений лише контейнер",
      snap([row({ level: "container", container: OTHER })], []),
      topic(PLAIN, ZERO_UUID, ZERO_UUID),
      false,
    ],
    [
      "нескоуплений, скоуп не нульовий",
      snap([row()], []),
      topic(PLAIN, SCOPE, ZERO_UUID),
      false,
    ],
    [
      "нескоуплений, вид не нульовий",
      snap([row()], []),
      topic(PLAIN, ZERO_UUID, KIND),
      false,
    ],
    [
      "вид топіка ≠ вид об'єкта",
      snap([row()]),
      topic(OBJECT, SCOPE, OTHER),
      false,
    ],
    ["невідомий об'єкт", snap([row()]), topic(OTHER), false],
    [
      "верхній регістр",
      snap([row()]),
      `simetra:${KIND.toUpperCase()}:${SCOPE.toUpperCase()}:${OBJECT.toUpperCase()}`,
      false,
    ],
    ["userId null", snap([row()], undefined, null), topic(), false],
    // Канали прав (Р11 плану B6-2, перенесено в B6-1): межа тенанта без
    // умови права, глобальний — дійсному, користувача — лише свій.
    [
      "канал прав свого скоупу без прав",
      snap([]),
      channelTopic({ kind: "rights", scopeKindId: KIND, scope: SCOPE }),
      true,
    ],
    [
      "канал прав скоупу поза scopeSets",
      snap([row()]),
      channelTopic({ kind: "rights", scopeKindId: KIND, scope: OTHER }),
      false,
    ],
    [
      "канал прав виду поза scopeSets",
      snap([row()]),
      channelTopic({ kind: "rights", scopeKindId: OTHER, scope: SCOPE }),
      false,
    ],
    [
      "канал прав з нульовим лише видом",
      snap([row()]),
      channelTopic({ kind: "rights", scopeKindId: ZERO_UUID, scope: SCOPE }),
      false,
    ],
    [
      "канал прав з нульовим лише скоупом",
      snap([row()]),
      channelTopic({ kind: "rights", scopeKindId: KIND, scope: ZERO_UUID }),
      false,
    ],
    [
      "глобальний канал прав без членства",
      snap([], []),
      channelTopic({
        kind: "rights",
        scopeKindId: ZERO_UUID,
        scope: ZERO_UUID,
      }),
      true,
    ],
    [
      "глобальний канал прав, userId null",
      snap([], [], null),
      channelTopic({
        kind: "rights",
        scopeKindId: ZERO_UUID,
        scope: ZERO_UUID,
      }),
      false,
    ],
    [
      "канал прав свого скоупу, userId null",
      snap([row()], undefined, null),
      channelTopic({ kind: "rights", scopeKindId: KIND, scope: SCOPE }),
      false,
    ],
    [
      "свій канал користувача",
      snap([]),
      channelTopic({ kind: "user", userId: USER }),
      true,
    ],
    [
      "чужий канал користувача",
      snap([row()]),
      channelTopic({ kind: "user", userId: OTHER }),
      false,
    ],
    ["чужий формат", snap([row()]), `other:${KIND}:${SCOPE}:${OBJECT}`, false],
    // І5: неявне читання контейнера каналу змін не відкриває (спека прав
    // контейнера §1) — підписку судить лише рядок права.
    ["лише контейнер з heldContainers", holder([held()]), topic(), false],
    [
      "нескоуплений лише з heldContainers",
      holder([held({ scope: null })], [], []),
      topic(PLAIN, ZERO_UUID, ZERO_UUID),
      false,
    ],
  ]
  it.each(cases)("%s", (_name, snapshot, channel, expected) => {
    expect(canSubscribe(snapshot, channel, catalog)).toBe(expected)
  })

  describe("корінь виду скоупу", () => {
    // Корінь несе скоуп у власному id: топік скоупу — id рядка кореня.
    const root = { objects: [scoped({ scopeColumn: "id" })] }
    it("свій корінь", () => {
      expect(canSubscribe(snap([row()]), topic(OBJECT, SCOPE), root)).toBe(true)
    })
    it("чужий корінь", () => {
      expect(canSubscribe(snap([row()]), topic(OBJECT, OTHER), root)).toBe(
        false
      )
    })
  })

  it("несигнальний об'єкт", () => {
    const users = { objects: [scoped({ signal: false })] }
    expect(canSubscribe(snap([row()]), topic(), users)).toBe(false)
  })

  it("publicRead скоупленого: без скоупу й права, лише користувач", () => {
    const open = { objects: [scoped({ publicRead: "anon" })] }
    expect(canSubscribe(snap([], []), topic(OBJECT, OTHER), open)).toBe(true)
    expect(canSubscribe(snap([], [], null), topic(OBJECT, OTHER), open)).toBe(
      false
    )
    // Вид топіка все одно мусить збігтися.
    expect(canSubscribe(snap([]), topic(OBJECT, SCOPE, OTHER), open)).toBe(
      false
    )
  })

  it("publicRead нескоупленого: лише нульовий скоуп", () => {
    const open = { objects: [unscoped({ publicRead: "authenticated" })] }
    expect(
      canSubscribe(snap([], []), topic(PLAIN, ZERO_UUID, ZERO_UUID), open)
    ).toBe(true)
    expect(
      canSubscribe(snap([], []), topic(PLAIN, SCOPE, ZERO_UUID), open)
    ).toBe(false)
  })
})

describe("readAllowed", () => {
  const pair = { scope: SCOPE }
  const cases: [string, RightsSnapshot, boolean][] = [
    ["скоуплений: рядок scope", snap([row()]), true],
    ["скоуплений: обсяг own", snap([row({ extent: "own" })]), true],
    [
      "скоуплений: контейнерний рядок цього скоупу",
      snap([row({ level: "container", container: OTHER })]),
      true,
    ],
    [
      "скоуплений: контейнерний рядок чужого скоупу",
      snap([row({ level: "container", container: OTHER, scope: OTHER })]),
      false,
    ],
    [
      "скоуплений: global зі скоупом у рядку не відкриває",
      snap([row({ level: "global" })]),
      false,
    ],
    [
      "скоуплений: everyUser зі скоупом у рядку не відкриває",
      snap([row({ level: "everyUser" })]),
      false,
    ],
    ["скоуплений: без read", snap([row({ action: "update" })]), false],
    ["скоуплений: чужа мітка", snap([row({ object: "x" })]), false],
    ["скоуплений: рядок чужого скоупу", snap([row({ scope: OTHER })]), false],
    ["скоуплений: скоуп поза scopeSets", snap([row()], []), false],
    [
      "скоуплений: global не відкриває",
      snap([row({ level: "global", scope: null })]),
      false,
    ],
    [
      "скоуплений: everyUser не відкриває",
      snap([row({ level: "everyUser", scope: null })]),
      false,
    ],
  ]
  it.each(cases)("%s", (_name, snapshot, expected) => {
    expect(readAllowed(snapshot, pair, scoped())).toBe(expected)
  })

  it("корінь: свій — так, чужий — ні", () => {
    const root = scoped({ scopeColumn: "id" })
    expect(readAllowed(snap([row()]), { scope: SCOPE }, root)).toBe(true)
    expect(readAllowed(snap([row()]), { scope: OTHER }, root)).toBe(false)
  })

  it("пара без скоупу для скоупленого — ні", () => {
    expect(readAllowed(snap([row()]), { scope: null }, scoped())).toBe(false)
  })

  it("об'єкт без контракту rights — так", () => {
    const entry = scoped()
    delete entry.rights
    expect(readAllowed(snap([], []), pair, entry)).toBe(true)
  })

  it.each<[string, string | null, "anon" | "authenticated", boolean]>([
    ["користувач і authenticated", USER, "authenticated", true],
    ["користувач і anon", USER, "anon", true],
    ["гість і anon", null, "anon", true],
    ["гість і authenticated", null, "authenticated", false],
  ])("publicRead: %s", (_, userId, publicRead, expected) => {
    expect(
      readAllowed(snap([], [], userId), pair, scoped({ publicRead }))
    ).toBe(expected)
  })

  const free = { scope: ZERO_UUID }
  it.each<[string, RightsRow[], boolean]>([
    ["нескоуплений: global", [row({ level: "global", scope: null })], true],
    [
      "нескоуплений: everyUser",
      [row({ level: "everyUser", scope: null })],
      true,
    ],
    [
      "нескоуплений: контейнерний рядок",
      [row({ level: "container", container: OTHER })],
      true,
    ],
    ["нескоуплений: без рядків", [], false],
    ["нескоуплений: без read", [row({ action: "update" })], false],
  ])("%s", (_name, rights, expected) => {
    expect(readAllowed(snap(rights, []), free, unscoped())).toBe(expected)
  })
})

// Р-К1-2: пару контейнерного об'єкта відкриває й запис `heldContainers`
// цього об'єкта й скоупу, у межі тенанта (`scopeSets`), як політика
// `read_as_container` під `RESTRICTIVE` межею тенанта.
describe("readAllowed: неявне читання контейнера", () => {
  it.each<[string, RightsSnapshot, boolean]>([
    ["свій контейнер у скоупі пари", holder([held()]), true],
    ["контейнер чужого скоупу", holder([held({ scope: OTHER })]), false],
    ["контейнер іншого об'єкта", holder([held({ object: "x" })]), false],
    ["скоуп поза scopeSets", holder([held()], [], []), false],
    [
      "scopeSets іншого виду",
      holder([held()], [], [{ scopeKind: OTHER, scope: SCOPE }]),
      false,
    ],
    ["без контейнерів і рядків", holder([]), false],
  ])("скоуплений: %s", (_name, snapshot, expected) => {
    expect(readAllowed(snapshot, { scope: SCOPE }, scoped())).toBe(expected)
  })

  it.each<[string, RightsSnapshot, boolean]>([
    ["свій контейнер", holder([held({ scope: null })], [], []), true],
    [
      "контейнер іншого об'єкта",
      holder([held({ object: "x", scope: null })], [], []),
      false,
    ],
  ])("нескоуплений: %s", (_name, snapshot, expected) => {
    expect(readAllowed(snapshot, { scope: ZERO_UUID }, unscoped())).toBe(
      expected
    )
  })
})

// І15: зниклий запис `heldContainers` при дозволеній парі — звуження: рядок
// того контейнера база більше не дає, хоч пара лишається.
describe("readNarrowed: контейнери", () => {
  it.each<[string, RightsSnapshot, RightsSnapshot, boolean]>([
    [
      "контейнер змінився в тому самому скоупі",
      holder([held()]),
      holder([held({ container: CONTAINER_2 })]),
      true,
    ],
    [
      "контейнер зник, пару тримає рядок read",
      holder([held(), held({ container: CONTAINER_2 })], [row()]),
      holder([held({ container: CONTAINER_2 })], [row()]),
      true,
    ],
    // Рядки інших контейнерів, прочитані за правом скоупу, база більше не
    // дає, а пару тримає контейнер.
    [
      "зник рядок read, пару тримає контейнер",
      holder([held()], [row()]),
      holder([held()]),
      true,
    ],
    [
      "контейнер зник разом з парою",
      holder([held()]),
      holder([], [], []),
      false,
    ],
    ["контейнер лишився", holder([held()]), holder([held()]), false],
    [
      "контейнер додано",
      holder([held()]),
      holder([held(), held({ container: CONTAINER_2 })]),
      false,
    ],
    [
      "зник контейнер іншого об'єкта",
      holder([held(), held({ object: "x" })]),
      holder([held()]),
      false,
    ],
  ])("скоуплений: %s", (_name, prev, next, expected) => {
    expect(readNarrowed(prev, next, scoped())).toBe(expected)
  })

  it("нескоуплений: зниклий контейнер — звуження", () => {
    const one = held({ scope: null })
    const two = held({ container: CONTAINER_2, scope: null })
    expect(
      readNarrowed(
        holder([one, two], [], []),
        holder([two], [], []),
        unscoped()
      )
    ).toBe(true)
  })
})

describe("deniesSomePair", () => {
  it("a scoped object without publicRead: scopes outside the snapshot are denied", () => {
    expect(deniesSomePair(snap([row()]), scoped())).toBe(true)
  })

  it("a scoped object opened by publicRead: no pair is denied", () => {
    expect(
      deniesSomePair(snap([]), scoped({ publicRead: "authenticated" }))
    ).toBe(false)
  })

  it("an unscoped object: its one pair, by the read right", () => {
    expect(
      deniesSomePair(snap([row({ scope: null, level: "global" })]), unscoped())
    ).toBe(false)
    expect(deniesSomePair(snap([]), unscoped())).toBe(true)
  })

  it("an object without a rights contract: none", () => {
    const entry = scoped()
    delete entry.rights
    expect(deniesSomePair(snap([]), entry)).toBe(false)
  })
})
