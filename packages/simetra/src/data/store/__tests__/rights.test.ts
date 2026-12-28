import {
  ZERO_UUID,
  catalogIndex,
  channelTopic,
  type CatalogEntry,
  type RightsRow,
  type RightsSnapshot,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  catalogEntry,
  catalogEntryRegister,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import {
  answerOf,
  can,
  canSubscribe,
  deniesSomePair,
  judgeCan,
  judgeRows,
  readAllowed,
  rightsFactsOf,
  type CanAnswer,
  type CanOptions,
  type CoreCanAnswer,
} from "../rights"

const KIND = "00000000-0000-4000-8000-0000000000c1"
const SCOPE = "00000000-0000-4000-8000-0000000000c2"
const OTHER = "00000000-0000-4000-8000-0000000000c3"
const OBJECT = "00000000-0000-4000-8000-0000000000c4"
const PLAIN = "00000000-0000-4000-8000-0000000000c5"
const USER = "00000000-0000-4000-8000-0000000000c6"
const LABEL = "task"
const HOURS = "00000000-0000-4000-8000-0000000000d1"
const SHARED = "00000000-0000-4000-8000-0000000000d2"
const HOURS_LABEL = "task_hours"
const SHARED_LABEL = "shared_stock"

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
  const entry: CatalogEntry = {
    ...scoped({ id: PLAIN, name: "Plain", rights }),
    ...over,
  }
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

/** Регістр виду `KIND` і регістр без скоупу. */
const registers = () => {
  const shared = catalogEntryRegister({
    id: SHARED,
    name: "SharedStock",
    kindLabel: SHARED_LABEL,
  })
  delete shared.scopeKind
  return [
    catalogEntryRegister({
      id: HOURS,
      name: "TaskHours",
      kindLabel: HOURS_LABEL,
      scopeKind: KIND,
    }),
    shared,
  ]
}

describe("canSubscribe", () => {
  const catalog = catalogIndex([scoped(), unscoped()], registers())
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
    // Спека прав контейнера §1, «Клієнт»: неявне читання контейнера каналу
    // змін не відкриває — підписку судить лише рядок права.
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
    const root = catalogIndex([scoped({ scopeColumn: "id" })])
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
    const users = catalogIndex([scoped({ signal: false })])
    expect(canSubscribe(snap([row()]), topic(), users)).toBe(false)
  })

  it("publicRead скоупленого: без скоупу й права, лише користувач", () => {
    const open = catalogIndex([scoped({ publicRead: "anon" })])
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
    const open = catalogIndex([unscoped({ publicRead: "authenticated" })])
    expect(
      canSubscribe(snap([], []), topic(PLAIN, ZERO_UUID, ZERO_UUID), open)
    ).toBe(true)
    expect(
      canSubscribe(snap([], []), topic(PLAIN, SCOPE, ZERO_UUID), open)
    ).toBe(false)
  })

  describe("канал регістра", () => {
    const hours = (over: Partial<RightsRow> = {}) =>
      row({ object: HOURS_LABEL, ...over })
    const shared = (over: Partial<RightsRow> = {}) =>
      row({ object: SHARED_LABEL, level: "global", scope: null, ...over })
    const plain = topic(SHARED, ZERO_UUID, ZERO_UUID)
    const registerCases: [string, RightsSnapshot, string, boolean][] = [
      ["свій скоуп з правом", snap([hours()]), topic(HOURS), true],
      [
        "право, обмежене виміром",
        snap([hours({ extent: "dimension", dimensionId: OTHER })]),
        topic(HOURS),
        true,
      ],
      ["скоуп поза scopeSets", snap([hours()], []), topic(HOURS), false],
      [
        "рядок права чужого скоупу",
        snap([hours({ scope: OTHER })]),
        topic(HOURS),
        false,
      ],
      [
        "лише контейнерний рядок",
        snap([hours({ level: "container", container: CONTAINER })]),
        topic(HOURS),
        false,
      ],
      ["право лише на об'єкт", snap([row()]), topic(HOURS), false],
      [
        "вид топіка ≠ вид регістра",
        snap([hours()]),
        topic(HOURS, SCOPE, OTHER),
        false,
      ],
      ["без рядка read", snap([]), topic(HOURS), false],
      ["нескоуплений з global", snap([shared()], []), plain, true],
      [
        "нескоуплений з everyUser",
        snap([shared({ level: "everyUser" })], []),
        plain,
        true,
      ],
      [
        "нескоуплений лише контейнер",
        snap([shared({ level: "container", container: CONTAINER })], []),
        plain,
        false,
      ],
      [
        "нескоуплений, скоуп не нульовий",
        snap([shared()]),
        topic(SHARED, SCOPE, ZERO_UUID),
        false,
      ],
      [
        "нескоуплений, вид не нульовий",
        snap([shared()]),
        topic(SHARED, ZERO_UUID, KIND),
        false,
      ],
    ]
    it.each(registerCases)("%s", (_name, snapshot, channel, expected) => {
      expect(canSubscribe(snapshot, channel, catalog)).toBe(expected)
    })

    // Як і в об'єкта: канал відкрито без рядка `read` і поза своїми скоупами.
    it("publicRead регістра без рядка read", () => {
      const open = catalogIndex(
        [],
        registers().map((r) => ({ ...r, publicRead: "authenticated" }))
      )
      expect(canSubscribe(snap([], []), topic(HOURS), open)).toBe(true)
      expect(canSubscribe(snap([], []), plain, open)).toBe(true)
      expect(canSubscribe(snap([], [], null), topic(HOURS), open)).toBe(false)
    })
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

// Спека прав контейнера §1, «Клієнт»: пару контейнерного об'єкта відкриває й запис `heldContainers`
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

// Р-B62-1: зріз змінився — елемент зник, з'явився чи змінився; порядок у
// знімку не важить. Очікування — літерали, а не виклик зрізу.
describe("rightsFactsOf", () => {
  const DIM_ACCESS = "00000000-0000-4000-8000-0000000000d1"
  const DIM_EXTENT = "00000000-0000-4000-8000-0000000000d2"
  const DIM_OTHER = "00000000-0000-4000-8000-0000000000d3"
  const KIND_2 = "00000000-0000-4000-8000-0000000000c9"
  const MEMBER = "00000000-0000-4000-8000-0000000000ca"
  const V1 = "00000000-0000-4000-8000-0000000000e1"
  const V2 = "00000000-0000-4000-8000-0000000000e2"
  const DIGEST_1 = "1".repeat(64)
  const DIGEST_2 = "2".repeat(64)
  const carrier = { attribute: "x" }
  const withDims = scoped({
    rights: catalogRights({
      actions: [
        {
          action: "read",
          extents: [
            { form: "any" },
            { form: "dimension", dimensionId: DIM_EXTENT },
          ],
        },
      ],
      access: [{ dimensionId: DIM_ACCESS, carrier, fresh: true }],
    }),
  })
  const users = unscoped({
    rights: catalogRights({ readBoundary: ["users"] }),
  })
  const base = (over: Partial<RightsSnapshot> = {}): RightsSnapshot => ({
    ...snap(
      [row(), row({ action: "update" })],
      [
        { scopeKind: KIND, scope: SCOPE },
        { scopeKind: KIND_2, scope: OTHER },
      ]
    ),
    members: [
      { scopeKind: KIND, scope: SCOPE, member: MEMBER },
      { scopeKind: KIND_2, scope: OTHER, member: MEMBER },
    ],
    heldContainers: [held(), held({ object: "x" })],
    dimensionValues: [
      { dimension: DIM_ACCESS, values: [V1, V2] },
      { dimension: DIM_EXTENT, values: [V1] },
      { dimension: DIM_OTHER, values: [V1] },
    ],
    ...over,
  })
  const prev = base()
  const differ = (a: RightsSnapshot, b: RightsSnapshot, entry: CatalogEntry) =>
    JSON.stringify(rightsFactsOf(a, entry)) !==
    JSON.stringify(rightsFactsOf(b, entry))
  const truncated = (digest: string) => ({
    dimension: DIM_ACCESS,
    values: Array.from({ length: 1000 }, () => V1),
    truncated: true as const,
    digest,
  })

  it.each<[string, RightsSnapshot, CatalogEntry, boolean]>([
    [
      "той самий знімок в іншому порядку",
      {
        ...prev,
        rights: [...prev.rights].reverse(),
        scopeSets: [...prev.scopeSets].reverse(),
        members: [...prev.members].reverse(),
        heldContainers: [...prev.heldContainers].reverse(),
        dimensionValues: [
          { dimension: DIM_ACCESS, values: [V2, V1] },
          ...prev.dimensionValues.slice(1).reverse(),
        ],
      },
      withDims,
      false,
    ],
    [
      "обсяг any → own",
      base({ rights: [row({ extent: "own" }), row({ action: "update" })] }),
      withDims,
      true,
    ],
    [
      "рядок іншої дії тієї самої мітки зник",
      base({ rights: [row()] }),
      withDims,
      true,
    ],
    [
      "рядок іншої мітки додано",
      base({ rights: [...prev.rights, row({ object: "x" })] }),
      withDims,
      false,
    ],
    [
      "рядок мітки додано",
      base({ rights: [...prev.rights, row({ scope: OTHER })] }),
      withDims,
      true,
    ],
    [
      "скоуп свого виду зник",
      base({ scopeSets: [{ scopeKind: KIND_2, scope: OTHER }] }),
      withDims,
      true,
    ],
    [
      "скоуп свого виду додано",
      base({
        scopeSets: [...prev.scopeSets, { scopeKind: KIND, scope: OTHER }],
      }),
      withDims,
      true,
    ],
    [
      "скоуп іншого виду зник",
      base({ scopeSets: [{ scopeKind: KIND, scope: SCOPE }] }),
      withDims,
      false,
    ],
    [
      "скоуп іншого виду зник, межа «Користувачів»",
      base({ scopeSets: [{ scopeKind: KIND, scope: SCOPE }] }),
      users,
      true,
    ],
    [
      "членство свого виду зникло",
      base({ members: [prev.members[1]!] }),
      withDims,
      true,
    ],
    [
      "членство іншого виду зникло",
      base({ members: [prev.members[0]!] }),
      withDims,
      false,
    ],
    [
      "членство іншого виду зникло, межа «Користувачів»",
      base({ members: [prev.members[0]!] }),
      users,
      true,
    ],
    [
      "значення виміру доступу зникло",
      base({
        dimensionValues: [
          { dimension: DIM_ACCESS, values: [V1] },
          ...prev.dimensionValues.slice(1),
        ],
      }),
      withDims,
      true,
    ],
    [
      "значення виміру обсягу змінилось",
      base({
        dimensionValues: [
          prev.dimensionValues[0]!,
          { dimension: DIM_EXTENT, values: [V2] },
          prev.dimensionValues[2]!,
        ],
      }),
      withDims,
      true,
    ],
    [
      "значення виміру поза контрактом зникло",
      base({ dimensionValues: prev.dimensionValues.slice(0, 2) }),
      withDims,
      false,
    ],
    [
      "контейнер мітки змінився",
      base({
        heldContainers: [
          held({ container: CONTAINER_2 }),
          held({ object: "x" }),
        ],
      }),
      withDims,
      true,
    ],
    [
      "контейнер іншої мітки зник",
      base({ heldContainers: [held()] }),
      withDims,
      false,
    ],
    ["інший користувач", base({ userId: null }), withDims, true],
  ])("%s", (_name, next, entry, changed) => {
    expect(differ(prev, next, entry)).toBe(changed)
  })

  it.each<[string, RightsSnapshot["dimensionValues"][number], boolean]>([
    ["той самий урізаний набір", truncated(DIGEST_1), false],
    ["лише digest", truncated(DIGEST_2), true],
  ])("урізаний вимір: %s", (_name, next, changed) => {
    const a = base({ dimensionValues: [truncated(DIGEST_1)] })
    const b = base({ dimensionValues: [next] })
    expect(differ(a, b, withDims)).toBe(changed)
  })

  it("урізання без зміни перших значень — зміна", () => {
    const full = base({
      dimensionValues: [
        { dimension: DIM_ACCESS, values: truncated(DIGEST_1).values },
      ],
    })
    const cut = base({ dimensionValues: [truncated(DIGEST_1)] })
    expect(differ(full, cut, withDims)).toBe(true)
  })

  it("об'єкт без контракту rights — порожній зріз", () => {
    const entry = scoped()
    delete entry.rights
    expect(rightsFactsOf(prev, entry)).toEqual([])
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

// Р-B62-9, І10: грубий `can` до #589 — `true` лише з рядка `any` рівня
// скоупу (нескоуплений — не контейнерного), що діє в скоупі; умова рядка
// (`own`, вимір, контейнер, `heldContainers`) — `unknown`, ніколи не `true`.
describe("can", () => {
  const verbatim = () =>
    scoped({ rights: catalogRights({ scopeSet: "verbatim" }) })
  const users = () =>
    scoped({ rights: catalogRights({ readBoundary: ["tenant", "users"] }) })
  const at = { scope: SCOPE }
  const cases: [
    string,
    RightsSnapshot | undefined,
    string,
    CatalogEntry,
    { scope?: string | null },
    boolean | "unknown",
  ][] = [
    ["рядок any свого скоупу", snap([row()]), "read", scoped(), at, true],
    [
      "рядок any іншої дії",
      snap([row({ action: "update" })]),
      "update",
      scoped(),
      at,
      true,
    ],
    ["без знімка", undefined, "read", scoped(), at, "unknown"],
    [
      "обсяг own",
      snap([row({ extent: "own" })]),
      "read",
      scoped(),
      at,
      "unknown",
    ],
    [
      "обсяг виміру",
      snap([row({ extent: "dimension", dimensionId: OTHER })]),
      "read",
      scoped(),
      at,
      "unknown",
    ],
    [
      "контейнерний рядок any свого скоупу",
      snap([row({ level: "container", container: OTHER, action: "update" })]),
      "update",
      scoped(),
      at,
      "unknown",
    ],
    [
      "heldContainers без рядка",
      holder([held()]),
      "read",
      scoped(),
      at,
      "unknown",
    ],
    [
      "heldContainers не дає іншої дії",
      holder([held()]),
      "update",
      scoped(),
      at,
      false,
    ],
    [
      "heldContainers чужого скоупу",
      holder([held({ scope: OTHER })]),
      "read",
      scoped(),
      at,
      false,
    ],
    [
      "глобальний рядок на скоупленому",
      snap([row({ level: "global", scope: null })]),
      "read",
      scoped(),
      at,
      false,
    ],
    [
      "everyUser на скоупленому",
      snap([row({ level: "everyUser", scope: null })]),
      "read",
      scoped(),
      at,
      false,
    ],
    [
      "update на рівні контейнера без скоупу",
      snap([
        row({
          level: "container",
          container: OTHER,
          scope: null,
          action: "update",
        }),
      ]),
      "update",
      scoped(),
      at,
      "unknown",
    ],
    [
      "update лише чужого скоупу",
      snap([row({ scope: OTHER, action: "update" })]),
      "update",
      scoped(),
      at,
      "unknown",
    ],
    [
      "update лише глобальний",
      snap([row({ level: "global", scope: null, action: "update" })]),
      "update",
      scoped(),
      at,
      "unknown",
    ],
    [
      "жодного рядка дії",
      snap([row({ action: "update" })]),
      "read",
      scoped(),
      at,
      false,
    ],
    [
      "рядок чужого скоупу",
      snap([row({ scope: OTHER })]),
      "read",
      scoped(),
      at,
      false,
    ],
    ["чужа мітка", snap([row({ object: "x" })]), "read", scoped(), at, false],
    ["скоуп поза scopeSets", snap([row()], []), "read", scoped(), at, false],
    [
      "скоуп поза scopeSets дослівного виду",
      snap([row()], []),
      "read",
      verbatim(),
      at,
      "unknown",
    ],
    [
      "дослівний вид з рядком any",
      snap([row()]),
      "read",
      verbatim(),
      at,
      "unknown",
    ],
    [
      "дослівний вид: update з рядком any",
      snap([row({ action: "update" })]),
      "update",
      verbatim(),
      at,
      "unknown",
    ],
    ["дослівний вид без рядка дії", snap([]), "update", verbatim(), at, false],
    [
      "read «Користувачів» з рядком any",
      snap([row()]),
      "read",
      users(),
      at,
      "unknown",
    ],
    // Межа «Користувачів» обмежує й рядки дії над наявним рядком
    // (`boundaries()` компілятора), тож стеля — для будь-якої дії.
    [
      "update «Користувачів» з рядком any",
      snap([row({ action: "update" })]),
      "update",
      users(),
      at,
      "unknown",
    ],
    ["скоуплений без скоупу", snap([row()]), "read", scoped(), {}, "unknown"],
    [
      "скоуплений зі скоупом null",
      snap([row()]),
      "read",
      scoped(),
      { scope: null },
      "unknown",
    ],
    [
      "publicRead покриває роль",
      snap([], []),
      "read",
      scoped({ publicRead: "authenticated" }),
      at,
      true,
    ],
    [
      "publicRead не покриває гостя",
      snap([], [], null),
      "read",
      scoped({ publicRead: "authenticated" }),
      at,
      false,
    ],
    [
      "publicRead не відкриває іншої дії",
      snap([], []),
      "update",
      scoped({ publicRead: "anon" }),
      at,
      false,
    ],
    [
      "publicRead і межа «Користувачів»",
      snap([], []),
      "read",
      scoped({
        publicRead: "anon",
        rights: catalogRights({ readBoundary: ["tenant", "users"] }),
      }),
      at,
      "unknown",
    ],
    [
      "publicRead дослівного виду",
      snap([], []),
      "read",
      scoped({
        publicRead: "anon",
        rights: catalogRights({ scopeSet: "verbatim" }),
      }),
      at,
      "unknown",
    ],
    [
      "нескоуплений: global any",
      snap([row({ level: "global", scope: null })], []),
      "read",
      unscoped(),
      {},
      true,
    ],
    [
      "нескоуплений: read «Користувачів» з global any",
      snap([row({ level: "global", scope: null })], []),
      "read",
      unscoped({ rights: catalogRights({ readBoundary: ["users"] }) }),
      {},
      "unknown",
    ],
    [
      "нескоуплений: update «Користувачів» з global any",
      snap([row({ level: "global", scope: null, action: "update" })], []),
      "update",
      unscoped({ rights: catalogRights({ readBoundary: ["users"] }) }),
      {},
      "unknown",
    ],
    [
      "нескоуплений: everyUser any",
      snap([row({ level: "everyUser", scope: null })], []),
      "create",
      unscoped(),
      {},
      false,
    ],
    [
      "нескоуплений: everyUser any своєї дії",
      snap([row({ level: "everyUser", scope: null, action: "create" })], []),
      "create",
      unscoped(),
      {},
      true,
    ],
    [
      "нескоуплений: контейнерний рядок any",
      snap([row({ level: "container", container: OTHER })], []),
      "read",
      unscoped(),
      {},
      "unknown",
    ],
    [
      "нескоуплений: own",
      snap([row({ level: "global", scope: null, extent: "own" })], []),
      "read",
      unscoped(),
      {},
      "unknown",
    ],
    [
      "нескоуплений: heldContainers",
      holder([held({ scope: null })], [], []),
      "read",
      unscoped(),
      {},
      "unknown",
    ],
    ["нескоуплений: без рядків", snap([], []), "read", unscoped(), {}, false],
    [
      "нескоуплений: невідомий рівень any",
      snap([row({ level: "future-level", scope: null })], []),
      "read",
      unscoped(),
      {},
      "unknown",
    ],
    [
      "нескоуплений: рівень scope any",
      snap([row({ level: "scope" })], []),
      "read",
      unscoped(),
      {},
      "unknown",
    ],
  ]
  it.each(cases)("%s", (_name, snapshot, action, entry, options, expected) => {
    expect(can(snapshot, action, entry, options)).toBe(expected)
  })

  it("об'єкт без контракту rights — unknown", () => {
    const entry = scoped()
    delete entry.rights
    expect(can(snap([row()]), "read", entry, at)).toBe("unknown")
  })

  it("рядок не читається: поле, що кидає при читанні, відповіді не змінює", () => {
    const snapshot = snap([row({ extent: "own" })])
    const touched = () => {
      throw new Error("row read")
    }
    const untouchable = new Proxy(
      {},
      { get: touched, has: touched, ownKeys: touched }
    )
    expect(
      can(snapshot, "read", scoped(), { scope: SCOPE, row: untouchable })
    ).toBe("unknown")
  })
})

// Клас причини `unknown` грубого
// обчислювача — «вирішить знімок» чи «знімок не вирішить».
describe("judgeCan: the class of an unknown", () => {
  const verbatim = () =>
    scoped({ rights: catalogRights({ scopeSet: "verbatim" }) })
  const users = () =>
    scoped({ rights: catalogRights({ readBoundary: ["tenant", "users"] }) })
  const noContract = () => {
    const entry = scoped()
    delete entry.rights
    return entry
  }
  const at = { scope: SCOPE }
  const outside = () => false
  const inWindow = (scope: string) => scope === SCOPE
  const cases: [
    string,
    RightsSnapshot | undefined,
    CatalogEntry,
    CanOptions,
    (scope: string) => boolean,
    boolean | "snapshot" | "server",
  ][] = [
    ["знімка прав ще немає", undefined, scoped(), at, outside, "snapshot"],
    [
      "скоуп у вікні винятку кореня",
      snap([row()]),
      scoped(),
      at,
      inWindow,
      "snapshot",
    ],
    [
      "нескоуплений не читає вікна винятку кореня",
      snap([row({ level: "global", scope: null })], []),
      unscoped(),
      at,
      inWindow,
      true,
    ],
    [
      "запис без контракту прав — і без знімка",
      undefined,
      noContract(),
      at,
      outside,
      "server",
    ],
    [
      "запис без контракту прав",
      snap([row()]),
      noContract(),
      at,
      outside,
      "server",
    ],
    [
      "скоуплений без scope — і без знімка",
      undefined,
      scoped(),
      {},
      outside,
      "server",
    ],
    [
      "скоуплений зі scope null у вікні",
      snap([row()]),
      scoped(),
      { scope: null },
      () => true,
      "server",
    ],
    [
      "умова рядка: обсяг own",
      snap([row({ extent: "own" })]),
      scoped(),
      at,
      outside,
      "server",
    ],
    [
      "умова рядка: вимір",
      snap([row({ extent: "dimension", dimensionId: OTHER })]),
      scoped(),
      at,
      outside,
      "server",
    ],
    [
      "умова рядка: контейнер",
      snap([row({ level: "container", container: OTHER })]),
      scoped(),
      at,
      outside,
      "server",
    ],
    [
      "умова рядка: heldContainers",
      holder([held()]),
      scoped(),
      at,
      outside,
      "server",
    ],
    [
      "межа «Користувачів» як стеля над true",
      snap([row()]),
      users(),
      at,
      outside,
      "server",
    ],
    [
      "дослівна множина скоупів як стеля над true",
      snap([row()]),
      verbatim(),
      at,
      outside,
      "server",
    ],
    [
      "дослівна множина скоупів: скоуп поза scopeSets",
      snap([row()], []),
      verbatim(),
      at,
      outside,
      "server",
    ],
    [
      "publicRead скоупленого без scope — відповідь зі знімка",
      snap([]),
      scoped({ publicRead: "authenticated" }),
      {},
      outside,
      true,
    ],
    [
      "publicRead скоупленого зі scope null — відповідь зі знімка",
      snap([]),
      scoped({ publicRead: "anon" }),
      { scope: null },
      outside,
      true,
    ],
    ["відповідь зі знімка: true", snap([row()]), scoped(), at, outside, true],
    [
      "відповідь зі знімка: false",
      snap([row()], []),
      scoped(),
      at,
      outside,
      false,
    ],
  ]
  it.each(cases)("%s", (_name, snapshot, entry, options, window, expected) => {
    expect(judgeCan(snapshot, "read", entry, options, window)).toBe(expected)
  })
})

// Пункт меню регістра: зникнути може лише те, чого людина напевно не читає,
// а зайвий пункт відкрив би порожній екран.
describe("judgeRows: read of a register by the rows of the snapshot", () => {
  const hours = (over: Partial<RightsRow> = {}) =>
    row({ object: HOURS_LABEL, ...over })
  const container = (scope: string | null) =>
    hours({ level: "container", container: CONTAINER, scope })
  const scopedRegister = { kindLabel: HOURS_LABEL, scopeKind: KIND }
  const plain = { kindLabel: HOURS_LABEL, scopeKind: undefined }
  const open = (publicRead: "anon" | "authenticated") => ({
    ...scopedRegister,
    publicRead,
  })
  const guest = snap([], [], null)
  it.each<
    [
      string,
      RightsSnapshot | undefined,
      Parameters<typeof judgeRows>[2],
      string | null | undefined,
      false | "snapshot" | "server",
    ]
  >([
    ["знімка немає", undefined, scopedRegister, SCOPE, "snapshot"],
    ["знімка немає, publicRead", undefined, open("anon"), SCOPE, "snapshot"],
    ["рядків немає", snap([]), scopedRegister, SCOPE, false],
    ["рядків немає, без скоупу", snap([]), scopedRegister, undefined, false],
    ["рядок скоупу", snap([hours()]), scopedRegister, SCOPE, "server"],
    [
      "лише рядок, обмежений виміром",
      snap([hours({ extent: "dimension", dimensionId: OTHER })]),
      scopedRegister,
      SCOPE,
      "server",
    ],
    [
      "лише контейнер цього скоупу",
      snap([container(SCOPE)]),
      scopedRegister,
      SCOPE,
      "server",
    ],
    [
      "лише контейнер без скоупу",
      snap([container(null)]),
      scopedRegister,
      SCOPE,
      "server",
    ],
    [
      "лише контейнер чужого скоупу",
      snap([container(OTHER)]),
      scopedRegister,
      SCOPE,
      false,
    ],
    [
      "лише рядок чужого скоупу",
      snap([hours({ scope: OTHER })]),
      scopedRegister,
      SCOPE,
      false,
    ],
    [
      "рядок чужого скоупу, скоупу не названо",
      snap([hours({ scope: OTHER })]),
      scopedRegister,
      null,
      "server",
    ],
    [
      "глобальний рядок скоупленого не відкриває",
      snap([hours({ level: "global", scope: null })]),
      scopedRegister,
      SCOPE,
      false,
    ],
    [
      "нескоуплений скоупу питання не читає",
      snap([hours({ level: "global", scope: null })]),
      plain,
      SCOPE,
      "server",
    ],
    [
      "рядок іншої дії",
      snap([hours({ action: "write" })]),
      scopedRegister,
      SCOPE,
      false,
    ],
    ["рядок іншого об'єкта", snap([row()]), scopedRegister, SCOPE, false],
    [
      "publicRead authenticated без рядків, користувач",
      snap([]),
      open("authenticated"),
      SCOPE,
      "server",
    ],
    [
      "publicRead authenticated без рядків, гість",
      guest,
      open("authenticated"),
      undefined,
      false,
    ],
    ["publicRead anon, гість", guest, open("anon"), undefined, "server"],
  ])("%s", (_name, snapshot, target, scope, expected) => {
    expect(judgeRows(snapshot, "read", target, scope)).toBe(expected)
  })

  it("щойно створений корінь чекає нового знімка, а не каже «заборонено»", () => {
    const created = (scope: string) => scope === SCOPE
    const judge = (target: Parameters<typeof judgeRows>[2], scope: string) =>
      judgeRows(snap([]), "read", target, scope, created)
    expect(judge(scopedRegister, SCOPE)).toBe("snapshot")
    expect(judge(scopedRegister, OTHER)).toBe(false)
    expect(judge(plain, SCOPE)).toBe(false)
  })

  it("publicRead не відкриває іншої дії", () => {
    expect(judgeRows(snap([]), "write", open("anon"), SCOPE)).toBe(false)
  })
})

// Шар відповіді права.
describe("answerOf: the four answers", () => {
  const awaiting = (
    over: Partial<{
      catalogRights: boolean
      reading: boolean
    }> = {}
  ): CoreCanAnswer => ({
    answer: "unknown",
    cause: "snapshot",
    catalogRights: true,
    reading: true,
    ...over,
  })
  const cases: [string, CoreCanAnswer | undefined, CanAnswer][] = [
    ["true", { answer: true }, "allowed"],
    ["false", { answer: false }, "denied"],
    [
      "вирішить знімок: каталог зі знімком, читання в польоті чи заплановане",
      awaiting(),
      "awaiting-snapshot",
    ],
    [
      "вирішить знімок: читання немає (бюджет вичерпано, без підписника)",
      awaiting({ reading: false }),
      "server-decides",
    ],
    [
      "вирішить знімок: каталог без знімка прав",
      awaiting({ catalogRights: false }),
      "server-decides",
    ],
    [
      "знімок не вирішить",
      { answer: "unknown", cause: "server" },
      "server-decides",
    ],
    ["рантайму немає чи його закрито", undefined, "server-decides"],
  ]
  it.each(cases)("%s", (_name, answer, expected) => {
    expect(answerOf(answer)).toBe(expected)
  })
})

describe("can: a report use row", () => {
  // Дія `use` звіту приходить у тому самому знімку, що й права об'єктів, а
  // відповідь об'єкта тримає лише порівняння мітки.
  const use = row({ action: "use", object: "stock_flow" })
  const global = row({
    action: "use",
    object: "platform_flow",
    level: "global",
    scope: null,
  })

  it.each(["read", "update", "use"])(
    "leaves the %s answer of existing objects",
    (action) => {
      const before = snap([row()])
      const after = snap([row(), use, global])
      for (const entry of [scoped(), unscoped()]) {
        const options = { scope: SCOPE }
        expect(can(after, action, entry, options)).toBe(
          can(before, action, entry, options)
        )
      }
    }
  )
})
