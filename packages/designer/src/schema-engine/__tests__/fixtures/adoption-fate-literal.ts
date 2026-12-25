/**
 * Незалежний бік оракула долі прийому (спека П2 §9, «Доля прийому»): ручні літерали,
 * записані з рішення гейта проби, а не з запису `GENERATOR_FATE` /
 * `PLATFORM_FAMILY_FATE`. Запис звіряють з ними (`adoption-fate-literal.test.ts`),
 * а спостереження корпусу — теж з ними, ніколи з записом: інакше оракул
 * збігався б з тим, що перевіряє.
 */

/** Генератори долі `platform`; решта — `kindBound` (гейт, п. 2). */
export const PLATFORM_GENERATORS: readonly string[] = ["signalOutbox"]

/** Генератори, чию долю дає родина тригера, а не сам генератор. */
export const BY_TRIGGER_FAMILY: readonly string[] = ["mechanics"]

/** Родини тригерів долі `platform`: жодної (гейт, п. 2). */
export const PLATFORM_FAMILIES: readonly string[] = []

/**
 * Родини, які шлях 1 (чужа база без теки) упізнає за еталоном шару й не пише
 * в теку: механіка рядка, авторство й незмінність ключа — за колонками шару,
 * нумерація — за аргументами тригера. Це не доля: долі цих родин `kindBound`.
 */
export const LAYER_FAMILIES: readonly string[] = [
  "author",
  "key",
  "mechanics",
  "numbering",
]

/**
 * Спільні об'єкти платформи поза установкою провайдера: функції тригерів
 * шару, перезасів нумерації, запобіжник агента й послідовність версій (гейт, п. 1а). Їхні
 * одиниці й гранти на них — `platform`, хоч генератор і `kindBound`.
 */
export const SHARED_PLATFORM_OBJECTS: readonly string[] = [
  "function:simetra.touch",
  "function:simetra.author",
  "function:simetra.key_immutable",
  "function:simetra.number_assign",
  "function:simetra.number_registry",
  "function:simetra.number_counter_reseed",
  "function:simetra.agent_guard",
  "sequence:simetra.row_version",
]

/**
 * Що прийом з нуля робить з одиницею: лишає дослівно в теці (`files`); не
 * пише, бо тека виводить її знову (`derived`: є в каталогі, немає у файлах,
 * є в бажаному стані прийнятої теки); не пише й не виводить (`dropped`: є в
 * каталогі, немає ні у файлах, ні в бажаному стані). Об'єкти стану
 * застосування не судяться: їх веде раннер (`applyState`).
 */
export type Observed = "files" | "derived" | "dropped" | "applyState"

/**
 * Похідні гранти на цілі застосунку бази без видів (фікстура 3) — за
 * поведінкою до змін блоку: `EXECUTE` і `USAGE` для ролі користувача та
 * відкликання в `PUBLIC` прийом лишає дослівними, а відкликання в анонімної
 * ролі, якій нічого не давали, не пише й прийнята тека його не виводить
 * (привілею немає ні в базі, ні в бажаному стані).
 */
export const DERIVED_GRANTS: Readonly<Record<string, Observed>> = {
  "grant:grant:function:app.invoker_fn():simetra_user:execute": "files",
  "grant:grant:schema:app:simetra_user:usage": "files",
  "grant:revoke:function:app.invoker_fn():public:execute": "files",
  "grant:revoke:function:app.invoker_fn():simetra_anon:execute": "dropped",
}
