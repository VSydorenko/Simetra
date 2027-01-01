import {
  AUTHOR_FUNCTION,
  authorTriggerName,
  authorUpdateTriggerName,
  renderAuthorFunction,
  renderAuthorTrigger,
} from "./author-units"
import type { QualifiedName } from "./contracts"
import { folderLinesNames, hierarchyNames } from "./hierarchy-units"
import { bodyFormatNames } from "./body-format-units"
import { documentMomentNames } from "./document-moment-units"
import { languageStateNames } from "./language-state-units"
import {
  NUMBER_ASSIGN_FUNCTION,
  NUMBER_REGISTRY_FUNCTION,
  numberingNames,
  renderNumberingFunctions,
} from "./numbering-units"
import {
  KEY_COLUMN,
  KEY_FUNCTION,
  keyTriggerNames,
  renderKeyFunction,
  renderKeyTrigger,
} from "./key-units"
import {
  MECHANICS_FUNCTION,
  mechanicsTriggerName,
  mechanicsUpdateTriggerName,
  renderMechanicsFunction,
  renderMechanicsTrigger,
  type RenderedUnit,
} from "./mechanics-units"
import {
  storageTriggerFunctions,
  storageTriggerNames,
} from "./platform/storage-names"
import type { SqlParser } from "./sql/parse"
import {
  carrierFunctionNames,
  carrierTriggerNames,
} from "./rights/carrier-units"
import {
  effectsFunctionName,
  effectsTriggerNames,
} from "./rights/effects-names"
import { RIGHTS_SNAPSHOT_LABEL, rightsGuardNames } from "./rights/guard-names"
import {
  invitationFunctionName,
  invitationTriggerNames,
} from "./rights/invitation-names"
import {
  rightsSignalFunctionName,
  rightsSignalTriggerNames,
} from "./rights/signal-names"
import { postingNames } from "./posting-names"
import {
  AGENT_GUARD_FUNCTION,
  agentGuardTriggerName,
  renderAgentGuardFunction,
} from "./subscription-units"
import { totalsFunctionName, totalsTriggerNames } from "./totals-names"

export type PlatformTriggerFamily =
  | "mechanics"
  | "author"
  | "key"
  | "carriers"
  | "hierarchy"
  | "folderLines"
  | "languageState"
  | "bodyFormat"
  | "documentMoment"
  | "effects"
  | "rightsGuards"
  | "rightsSignals"
  | "storage"
  | "invitations"
  | "numbering"
  | "totals"
  | "posted"
  | "agentGuard"

export interface PlatformTrigger {
  family: PlatformTriggerFamily
  trigger: string
  function: QualifiedName
  /** Генератор одиниці тригера (`SqlUnit.generator`). */
  generator:
    | "mechanics"
    | "key"
    | "carriers"
    | "effects"
    | "rightsGuards"
    | "rightsSignal"
    | "storage"
    | "invitations"
    | "numbering"
    | "totals"
    | "posting"
    | "platformLayer"
  /** Тригер оновлення, платформний лише з умовою змісту таблиці. */
  contentUpdate: boolean
  /**
   * Зняття тригера, якого бажана модель не має, нічого не послаблює
   * (платформна спека §6.6): разом з ним зникло те, що він стеріг, або те
   * саме стереже інший тригер таблиці. Типово — ні: так зняття просить дозвіл,
   * доки за генератором не доведено протилежного.
   */
  dropIsHarmless: boolean
}

/** Функції тригерів, спільні для всіх таблиць проєкту. */
export const SHARED_TRIGGER_FUNCTIONS: readonly QualifiedName[] = [
  MECHANICS_FUNCTION,
  AUTHOR_FUNCTION,
  KEY_FUNCTION,
  NUMBER_ASSIGN_FUNCTION,
  NUMBER_REGISTRY_FUNCTION,
  AGENT_GUARD_FUNCTION,
]

/**
 * Усі платформні тригери, які може мати таблиця, з функцією, яку кожен мусить
 * кликати. Одне джерело для зворотної генерації (спека промоції §9.2),
 * промоції (§9.3) і тесту прийому з нуля: окремі переліки розходилися з
 * кожною новою механікою. Реєстр не знає, які тригери таблиця справді має, —
 * він лише впізнає їх за іменем і функцією.
 */
export function platformTriggers(table: QualifiedName): PlatformTrigger[] {
  const key = keyTriggerNames(table.name)
  const carriers = carrierTriggerNames(table)
  const carrierFns = carrierFunctionNames(table)
  const hierarchy = hierarchyNames(table)
  const folderLines = folderLinesNames(table)
  const language = languageStateNames(table)
  const bodyFormat = bodyFormatNames(table)
  const moment = documentMomentNames(table)
  const numbering = numberingNames(table)
  const effects = effectsTriggerNames(table)
  const effectsFn = effectsFunctionName(table)
  const storage = storageTriggerNames(table)
  const storageFns = storageTriggerFunctions(table)
  const invitation = invitationTriggerNames(table)
  const invitationFn = invitationFunctionName(table)
  const posting = postingNames(table)
  const entry = (
    family: PlatformTriggerFamily,
    generator: PlatformTrigger["generator"],
    fn: QualifiedName,
    trigger: string,
    contentUpdate = false
  ): PlatformTrigger => ({
    family,
    trigger,
    function: fn,
    generator,
    contentUpdate,
    dropIsHarmless: false,
  })
  const harmless = (trigger: PlatformTrigger): PlatformTrigger => ({
    ...trigger,
    dropIsHarmless: true,
  })
  return [
    // Механіка рядка; на таблиці з копіями носіїв оновлення — окремий тригер
    // з умовою змісту (спека промоції §9.3). Без копій окремий тригер
    // оновлення зникає, а його подію бере основний — той самий у трьох родин
    entry(
      "mechanics",
      "mechanics",
      MECHANICS_FUNCTION,
      mechanicsTriggerName(table.name)
    ),
    harmless(
      entry(
        "mechanics",
        "mechanics",
        MECHANICS_FUNCTION,
        mechanicsUpdateTriggerName(table.name),
        true
      )
    ),
    // Авторство (`docs/architecture/write-core.md` «Авторство й порядок
    // `BEFORE`-тригерів») — з тією самою умовою оновлення, що в механіки
    entry(
      "author",
      "mechanics",
      AUTHOR_FUNCTION,
      authorTriggerName(table.name)
    ),
    harmless(
      entry(
        "author",
        "mechanics",
        AUTHOR_FUNCTION,
        authorUpdateTriggerName(table.name),
        true
      )
    ),
    // Незмінність ключа (`docs/architecture/rights-administration.md` «Ролі,
    // дельти й рядки членства»)
    entry("key", "key", KEY_FUNCTION, key.before),
    entry("key", "key", KEY_FUNCTION, key.after),
    // Копії носіїв (спека промоції §9.3): прийнятого тригера вони не
    // замінюють, навіть коли той кличе функцію з тим самим іменем. Тригери
    // зникають лише з копіями, які ведуть
    harmless(entry("carriers", "carriers", carrierFns.derive, carriers.derive)),
    harmless(
      entry("carriers", "carriers", carrierFns.propagate, carriers.propagate)
    ),
    harmless(
      entry(
        "carriers",
        "carriers",
        carrierFns.propagate,
        carriers.propagateInsert
      )
    ),
    // Переприв'язування (спека прав контейнера §2): своя функція таблиці-джерела ланцюжка;
    // без нащадків переносити нікого
    harmless(entry("carriers", "carriers", carrierFns.rebind, carriers.rebind)),
    // Ієрархія (`docs/architecture/write-core.md` «Ієрархія»): обидва тригери
    // кличуть одну функцію таблиці
    entry("hierarchy", "mechanics", hierarchy.fn, hierarchy.insert),
    entry("hierarchy", "mechanics", hierarchy.fn, hierarchy.update),
    // Рядки ТЧ групи: операторний на вставку й рядковий на зміну власника
    entry("folderLines", "mechanics", folderLines.fn, folderLines.insert),
    entry("folderLines", "mechanics", folderLines.fn, folderLines.update),
    // Версія формату тіла: рядковий тригер зі своєю функцією таблиці
    entry("bodyFormat", "mechanics", bodyFormat.fn, bodyFormat.row),
    // Стан мови (Р-B2-4): рядковий тригер і запобіжник `TRUNCATE` кличуть одну
    // функцію таблиці
    entry("languageState", "mechanics", language.fn, language.row),
    entry("languageState", "mechanics", language.fn, language.truncate),
    // Момент документа: рядковий тригер зі своєю функцією таблиці
    entry("documentMoment", "mechanics", moment.fn, moment.row),
    // Нумерація (`docs/architecture/numbering.md` «Тригери нумерації»): спільні
    // функції, факти контракту — в аргументах тригера
    entry("numbering", "numbering", NUMBER_ASSIGN_FUNCTION, numbering.assign),
    entry(
      "numbering",
      "numbering",
      NUMBER_REGISTRY_FUNCTION,
      numbering.registry
    ),
    entry(
      "numbering",
      "numbering",
      NUMBER_REGISTRY_FUNCTION,
      numbering.registryUpdate
    ),
    entry(
      "numbering",
      "numbering",
      NUMBER_REGISTRY_FUNCTION,
      numbering.registryTruncate
    ),
    // Ефекти дії (`docs/architecture/rights.md` «Політики запису й ядро
    // команди»): одна функція таблиці на обидва тригери
    entry("effects", "effects", effectsFn, effects.all),
    harmless(entry("effects", "effects", effectsFn, effects.update)),
    // Знімок прав стереже лише таблицю, яку читають факти прав; решта
    // запобіжників зникає й тоді, коли їхня таблиця права ще дає
    ...rightsGuardNames(table).map((guard) => {
      const trigger = entry(
        "rightsGuards",
        "rightsGuards",
        guard.function,
        guard.trigger
      )
      return guard.label === RIGHTS_SNAPSHOT_LABEL ? harmless(trigger) : trigger
    }),
    // Сигнали прав таблиці фактів (`docs/architecture/realtime.md`
    // «Сигнали прав»): одна функція таблиці
    ...rightsSignalTriggerNames(table).map(({ trigger }) =>
      entry(
        "rightsSignals",
        "rightsSignal",
        rightsSignalFunctionName(table),
        trigger
      )
    ),
    // Сховище файлів (спека профілю postgres §8): вкладення, незмінність
    // розміру й типу, облік — кожен зі своєю функцією таблиці
    entry("storage", "storage", storageFns.attach, storage.attach),
    entry("storage", "storage", storageFns.immutable, storage.immutable),
    entry("storage", "storage", storageFns.usage, storage.usage),
    // Існування запрошення (спека запрошень §2): одна функція таблиці членства
    entry("invitations", "invitations", invitationFn, invitation.delete),
    entry("invitations", "invitations", invitationFn, invitation.fill),
    // Підсумки регістра накопичення (`docs/architecture/registers.md` «Тригер
    // підсумків»): одна функція таблиці рухів на три операторні тригери.
    // Зникають лише разом із таблицями підсумків
    ...totalsTriggerNames(table).map(({ trigger }) =>
      harmless(entry("totals", "totals", totalsFunctionName(table), trigger))
    ),
    // Незмінність проведеного (`docs/architecture/posting.md` «Незмінність
    // проведеного»): правило стану шапки й ТЧ і запобіжник `TRUNCATE` (ще й
    // таблиць рухів) кличуть одну функцію таблиці
    entry("posted", "posting", posting.fn, posting.row),
    entry("posted", "posting", posting.fn, posting.truncate),
    // Запобіжник агента (`docs/architecture/application-sql.md` «Голови»):
    // спільна функція, один операторний тригер на таблицю
    entry(
      "agentGuard",
      "platformLayer",
      AGENT_GUARD_FUNCTION,
      agentGuardTriggerName(table.name)
    ),
  ]
}

/**
 * Шар, що не залежить від моделі, для таблиці: спільні функції механіки,
 * авторства й ключа з їхніми грантами та тригери цих родин у формі без
 * `WHEN` змісту (таблиця без копій носіїв). Той самий текст, що кладуть
 * `build*Units`, — еталон зворотної генерації не має другої копії.
 * Варіанти з `WHEN` залежать від копій носіїв моделі й сюди не входять.
 * Чи таблиця має колонки, яких вимагає тригер, вирішує споживач.
 */
export function renderModelIndependentLayer(
  table: QualifiedName,
  parse: SqlParser
): RenderedUnit[] {
  const key = keyTriggerNames(table.name)
  return [
    ...renderSharedTriggerFunctions(parse),
    renderMechanicsTrigger(
      table,
      mechanicsTriggerName(table.name),
      "INSERT OR UPDATE",
      parse
    ),
    renderAuthorTrigger(
      table,
      authorTriggerName(table.name),
      "INSERT OR UPDATE",
      parse
    ),
    renderKeyTrigger(table, key.before, "BEFORE", KEY_COLUMN, parse),
    renderKeyTrigger(table, key.after, "AFTER", KEY_COLUMN, parse),
  ]
}

/**
 * Спільні функції механіки, авторства, ключа, нумерації й запобіжника агента
 * з їхніми грантами: частина шару, що не залежить ні від моделі, ні від таблиці, — еталон зворотної
 * генерації бере її й без жодного тригера.
 */
export function renderSharedTriggerFunctions(parse: SqlParser): RenderedUnit[] {
  return [
    ...renderMechanicsFunction(parse),
    ...renderAuthorFunction(parse),
    ...renderKeyFunction(parse),
    ...renderNumberingFunctions(parse),
    ...renderAgentGuardFunction(parse),
  ]
}
