import { IDENTITY_SELECTORS } from "./eslint.identity.js"
import { STANDARD_COLUMN_SELECTORS } from "./eslint.standard-columns.js"

/**
 * Позначки свіжості з епохою читання порівнює лише вердикт сховища
 * (`src/data/store/verdict.ts`, спека вердикту §6.4): кожна власна копія суду
 * вже раз забувала якусь із позначок і показувала значення, яке права сховали.
 * Заборонено читати носії позначок і кликати читачів позначок `Epochs`;
 * постановка (`e.hiddenAt = at`, `{ appliedEpoch: … }`) — не порушення.
 * Виняток А.7 — `eslint-disable-next-line` з причиною на самому місці.
 *
 * Межа: правило бачить форму, а не потік значень. `.epoch` мають і відповіді,
 * польоти та вимоги, тож дозволені імена їхніх носіїв перелічено. Змінну з
 * таким іменем, узяту прямо з носія позначки, правило бачить; позначку, що
 * дійшла до неї інакше (параметр, результат функції), — ні: її тримає оракул
 * вердикту.
 * Тест — `test/store-verdict-lint.test.ts`.
 */
const MESSAGE =
  "store-verdict/own-mark-comparison: this code reads a freshness mark (a tombstone, hide, horizon, rights barrier or a hidden/removed/minVersion epoch) by itself. Rule: only data/store/verdict.ts compares marks with the epoch of a read. Fix: call session.verdict.judge(...) before a write, or session.verdict.marks(...) to ask which marks stand; a place that sets marks or reports them needs an eslint-disable comment with the reason (spec write-verdict §6.4)."

const FIELDS = "/^(?:hiddenAt|appliedEpoch)$/"
const READERS =
  "/^(?:buriedSince|evictedSince|buriedOrEvictedSince|hiddenSince|lastPairBurial|tombstoneAt|hiddenMarkAt|denied|markedSince)$/"

// Носії епохи, що не є позначкою: відповідь і її частини, спроба запису й база
// її звірки (епоха версій), політ, вимога, слот
// знімка SSR, стан цілі й `stale.epoch` (рядок покинутої епохи версій).
const OTHER_EPOCHS = `/^(?:${[
  ...["page", "item", "part", "answer", "result", "lines", "head", "known"],
  ...[
    "group",
    "extra",
    "raw",
    "written",
    "ran",
    "unconfirmed",
    "attempt",
    "base",
    "versions",
  ],
  ...[
    "flight",
    "rightsFlight",
    "settled",
    "start",
    "input",
    "evidence",
    "change",
  ],
  ...["state", "stale"],
].join("|")})$/`
const MARKS = "/^(?:removed|hidden|minVersion)$/"

// Постановка й зняття — не читання; складене присвоєння (`+=`) читає.
const READ =
  ":not(AssignmentExpression[operator='='] > .left):not(UnaryExpression[operator='delete'] > .argument)"

export const STORE_VERDICT_SELECTORS = [
  `MemberExpression[property.name=${FIELDS}]${READ}`,
  `MemberExpression[property.value=${FIELDS}]${READ}`,
  `MemberExpression[property.name=${READERS}]`,
  `MemberExpression[property.value=${READERS}]`,
  // Обчислений ключ сховав би ім'я читача.
  "MemberExpression[computed=true][property.type!='Literal']:matches([object.name='epochs'], [object.property.name='epochs'])",
  `ObjectPattern > Property:matches([key.name=${FIELDS}], [key.value=${FIELDS}], [key.name=${READERS}], [key.value=${READERS}])`,
  // Виклик `x.epoch()` дає епоху версій, а не позначку.
  `MemberExpression:matches([property.name='epoch'], [property.value='epoch']):not([object.name=${OTHER_EPOCHS}]):not([object.property.name=${OTHER_EPOCHS}]):not(CallExpression > .callee)${READ}`,
  `ObjectPattern > Property:matches([key.name='epoch'], [key.value='epoch']):not(VariableDeclarator:matches([init.name=${OTHER_EPOCHS}], [init.property.name=${OTHER_EPOCHS}]) > ObjectPattern > Property)`,
  // Дозволене ім'я не ховає позначки: саме зв'язування з її носієм — порушення.
  ...["init", "init.expression"].map(
    (init) =>
      `VariableDeclarator[id.name=${OTHER_EPOCHS}]:matches([${init}.property.name=${MARKS}], [${init}.property.value=${MARKS}])`
  ),
  "CallExpression[callee.name='markedSince']",
  "ImportSpecifier[imported.name='markedSince'][local.name!='markedSince']",
].map((selector) => ({ selector, message: MESSAGE }))

/** Єдині місця, де позначки читають за призначенням, і тести. */
const OWNERS = [
  "src/data/store/verdict.ts",
  "src/data/store/epoch.ts",
  "src/data/store/**/__tests__/**",
  "src/data/store/testing/**",
]

/**
 * Файли, ще не переведені на вердикт. Перелік лише скорочується: файл виходить
 * разом з останнім власним порівнянням, а винятки А.7 дістають коментарі.
 */
export const STORE_VERDICT_PENDING = [
  "src/data/store/core.ts",
  "src/data/store/object-store.ts",
  "src/data/store/overlay.ts",
  "src/data/store/receiver.ts",
  "src/data/store/writer.ts",
]

export const storeVerdictConfigs = [
  {
    files: ["src/data/store/**/*.ts"],
    ignores: [...OWNERS, ...STORE_VERDICT_PENDING],
    // Опції `no-restricted-syntax` пізнішого блоку затирають попередні, тож тут
    // і селектори стандартних колонок та ідентичності.
    rules: {
      "no-restricted-syntax": [
        "error",
        ...STANDARD_COLUMN_SELECTORS,
        ...IDENTITY_SELECTORS,
        ...STORE_VERDICT_SELECTORS,
      ],
    },
  },
]
