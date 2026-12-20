# Ядро даних T4: вердикт запису — Додаток А, інвентар з коду

Parent: [вердикт запису й прийняті рядки](2026-12-20-write-verdict-design.md) · Issue: #900

## Додаток А

Знімок `main` bed23deb1. Якорі — `файл::символ`. Б0 звіряє кожен рядок з
кодом; розбіжність — правка Додатка й рядок архітекторці до Б1. А.2 —
модель реакцій за позначкою, а не повний перелік гілок: порядок перевірок,
поєднання позначок і гілки версій задає код, а Б0 фіксує їх кейсами
оракула (А.8).

### А.1 Види запису й шляхи

| Вид | Шляхи | Вхід |
| --- | --- | --- |
| `read` | W1 `object-store.ts::put`, W2 `insert`; H2 `receiver.ts::settleJob`; `putPatch`, `putTail` (Б2) | ключ, скоуп запису й відповіді, епоха старту читання, запис |
| `marker` | W3 `object-store.ts::markerPut` (далі — `read`) | запис обов'язковий |
| `write-back` | W4 `object-store.ts::writeBack`, гілка з власником | запис з власником, епоха старту спроби |
| `write-back-new` | W4 гілки «власне створення» (лише без запису) й «без власника»; S1 `overlay.ts::marked` | W4 — скоуп відповіді, інакше збережений; S1 — скоуп спроби, зафіксований на її старті (`attempt.scope`); епоха старту спроби |
| `absence` | W5 `object-store.ts::remove` | ключ, епоха старту читання-доказу |
| `section` | W6 `section-store.ts::stale` (W7 `core.ts::putSection` лише відображає результат на `barred`, виняток §5.2) | власник, запис шапки, версія власника, скоуп власника чи `unknown` |
| `restore` | `object-store.ts::restore`, `section-store` `restore` з `ssr.ts::applySnapshot` | епоха гідратації |

Підказки й рішення вигляду: H1 `receiver.ts::markNewRow`, H3
`writer.ts::lostSince` (`newRowHint`); V1a `subsets.ts::hiddenAfter`, V1b
`hiddenSinceRead` (`sectionHidden`). Поза зоною вердикту: V2
`subsets.ts::placeOwnerHeader` (порядок доказів шапки), V3
`subsets.ts::channelUnproven`, V4 `core.ts::overHydratedRows`
(`writtenEpoch`).

### А.2 Реакції за видом і позначкою

KT/PT — надгробок ключа/пари (PT містить бар'єр знімка й поховання об'єкта
через `buriedSince`); HK/HP — горизонт кошика ключа/пари; HM — позначка `hide`
в `epochs`; EH — `stale.hidden` запису; RS — слот `removed`. «Новіша» —
епоха позначки більша за епоху старту. «Збережений» — скоуп запису,
«відповіді» — скоуп рядка відповіді. Причини — А.6.

| Вид | KT | PT | HK / HP | HM | EH | RS | Прапорець (тест) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `read`, запис є | новіша → `reject buried` | збережений новіша → `reject buried`; відповіді новіша → `hide moved-into-buried` (нової `stale.hidden` не ставить, якщо вона вже є; лише хвіст), за RS → `reject buried` | HP відповіді на переїзді → `hide horizon-moved`; HK чи HP (відповіді, інакше збережений) за RS → `hide horizon-revived` | не читає | знімає, якщо читання не старше (`lifts`) | новіша → `reject absent-newer`; старша → знімає слот | `removed-by-older-read`, `hide-lifted-by-older-read`, `reads-keep-hidden-mark` (самотест) |
| `read`, запису немає | новіша → `reject buried` | відповіді новіша → `reject buried`; без колонки скоупу → `reject no-scope-column` | HK чи HP відповіді новіший → `hide horizon` | новіша → `hide rights`, `hiddenAt` | — | — | — |
| `marker` | як `read` | як `read` | як `read` | як `read` | новіша → `reject marker-hidden` | будь-який → `reject marker-mismatch` (хвіст) | `marker-lifts-newer-mark` (самотест) |
| `write-back` | новіша → `reject` | збережений новіша → `reject`; переїзд → `reject` | HK чи HP збереженого новіший → `reject` | не читає (ЗП-3) | будь-яка → `reject` | будь-який → `reject` | `write-back-lifts-hidden` (самотест) |
| `write-back-new` | новіша → `reject` | власне створення: відповіді новіша → `reject`, скоуп невідомий → `reject`; без власника й S1: скоуп відповіді чи збережений, невідомий → пару не судить | HK чи HP того самого скоупу новіший → `reject` | новіша → `reject` | — | не читає (ЗП-5) | — |
| `absence` | без запису → `write` за будь-якої епохи KT (свіжий надгробок ключа); із записом новіша → `reject buried` | збережений новіша → `reject buried` | — | — | — | старша й не розбіжна → `lifts`: нова епоха слота; інакше — лише `divergent` і хвіст | `absence-unrecorded` (`absence-epoch*.test.ts`) |
| `section` | новіша → `reject` | відомий скоуп → пара відповіді; `unknown` → `lastPairBurial`; і пара збереженого скоупу шапки, якщо запис є → `reject`; будь-яка відмова ТЧ за `unknown` і читання до знімка → `barred` у `core.ts` | HK; HP лише за відомого скоупу → `reject` | новіша → `reject` | новіша → `reject` | будь-який → `reject` | — |
| `restore` | — | — | — | — | — | — | — |
| H2 приймач | новіша → пропуск | новіша (скоуп запису) → пропуск | новіший → `hideByHorizon` | — | — | — | `receiver-ignores-horizon` (Б0) |
| H1 / H3 підказка | H1 гасить, H3 ні (ЗП-4) | гасить | не гасить | — | — | — | — |
| V1a `sectionHidden("stale")` | — | — | не читає | ховає | `hiddenAt` новіший → ховає | — | `section-ignores-hide` (самотест) |
| V1b `sectionHidden("since-read")` | — | — | HK → ховає | ховає | `hiddenAt` новіший → ховає | — | — |

Прапорці постановки позначок лишаються, де є: `no-horizon-tombstones`,
`no-horizon-seen`, `unbounded-seen` (`epoch.ts`), `repeated-remove-keeps-epoch`
(`remove`, нова епоха слота — дія `lifts`, а не суд).

### А.3 Місця застосування рядків вигляду

| Місце | Режим | Читає `PutResult` | Вимога на відмову | Цілі `include` |
| --- | --- | --- | --- | --- |
| `readers.ts::readFull` | `load` | так | будь-яка відмова з `since` рядка, що проходить фільтр | `seated`, значення відповіді (ЗП-6) |
| `readers.ts::writePage` (вікно; `full` понад ліміт) | `load` | так | `requireDropped`: лише без запису (ЗП-1) | `seated` (ЗП-6) |
| `readers.ts::readKeysForm` | `load` | так | `requireDropped` (ЗП-1) | — |
| `readers.ts::readCard` | `load` | так | `requireDropped` (ЗП-1) | `seated` і рядок у відповіді (ЗП-6) |
| `readers.ts::readSection`, шапка | `load`; `reread` через `writeAgain` ТЧ (`readFormWrite`) | так | лише без запису, в обох режимах (`load` — ЗП-1); власний доказ — без вимоги | — |
| `readers.ts::applyIncluded` (цілі) | обидва | так | лише без запису | власність — за наявністю запису (ЗП-7) |
| `writer.ts::applyKeys` | `reread` | ні (так після Б3) | немає | — |
| `writer.ts::writeAgain`, картка | `reread` | ні (так після Б3) | немає; цілі — через `applyIncluded` | `seated` (ЗП-6) |
| `writer.ts::readFullAgain` | `reread` | ні (так після Б3) | немає; цілі — через `applyIncluded` | без фільтра (ЗП-2) |
| `writer.ts::readWindowAgain` | `reread` | ні (так після Б3) | немає; цілі — через `applyIncluded` | без фільтра (ЗП-2) |

Інші виклики `put`: `writer.ts::patchRows` і хвіст ядра
(`core.ts::settleTail`, `settleBypassingPass`) — винятки `putPatch`, `putTail`;
`object-store.ts::markerPut` повертається в `store.put` усередині сховища.

### А.4 Причини відмови `put`

| Причина | Де нині | `since` за правилом §5.2 |
| --- | --- | --- |
| `stale-object` | `core.ts`, `ops.put` (`staleObjects`) | за станом запису |
| `no-scope-column` | `object-store.ts::put`, перший запис без колонки скоупу | за станом: надгробок ключа новіший → `epochs.now()`, інакше — |
| `buried` | `object-store.ts::put`, `buried` (ключ, пара, бар'єр, поховання об'єкта) | за станом: слот `removed` новіший → `removed.epoch`; без запису й надгробок ключа → `epochs.now()` |
| `null-epoch-repeat` | `object-store.ts::put`, `stale.epoch` | за станом запису |
| `absent-newer` | `object-store.ts::put`, слот `removed` новіший | `removed.epoch` |
| `older-version` | `object-store.ts::put`, `mergeVersioned` | — |
| `marker-absent` | `object-store.ts::markerPut`, запису немає | за станом: надгробок ключа → `epochs.now()` |
| `marker-mismatch`, `marker-hidden` | `object-store.ts::markerPut` | за станом запису |

### А.5 Правило вимоги

| Режим | Роль | Відмова | Клас місця (лише Б2) | Вимога |
| --- | --- | --- | --- | --- |
| `load` | `composition` | з `since` | `full-load` | так, для рядка, що проходить фільтр вигляду |
| `load` | `composition` | з `since`, запису немає | інші | так |
| `load` | `composition` | з `since`, слот `removed` | інші | ні у Б2; так після ЗП-1 |
| `reread` | `composition`, шапка ТЧ | з `since`, запису немає | — | так |
| `reread` | `composition`, інші | будь-яка | — | ні (відоме обмеження ядра даних клієнта) |
| будь-який | `target` | з `since`, запису немає | — | так |
| будь-який | шапка ТЧ, власний доказ | — (не `put`) | — | ні (виняток #897) |

### А.6 Закриті переліки причин

| Перелік | Причини |
| --- | --- |
| `RejectReason` вердикту | `buried` (надгробок ключа чи пари, бар'єр, поховання об'єкта, `lastPairBurial`), `horizon` (видам `write-back*`, `section`), `hidden` (HM чи EH для `write-back*`, `section`), `absent-newer`, `removed` (слот будь-якої епохи для `write-back*`, `section`), `moved` (переїзд для `write-back`), `scope-unknown` (власне створення), `marker-hidden`, `marker-mismatch` |
| `RejectReason` сховища | `stale-object`, `no-scope-column`, `null-epoch-repeat`, `older-version`, `marker-absent`; ТЧ: `owner-version` (версія власника нижча), `section-null-epoch` (`null`-відповідь після перемикання без ТЧ у сховищі чи з ТЧ, уже позначеною) |
| Результати `writeBack` поза вердиктом | `skipped` за непорівнянною епохою відповіді (`epoch-incomparable`), `older` за версією (`mergeVersioned` з власником; пам'ять `seen` для власного створення), `unowned` |
| Результат сховища ТЧ | `written`, `stale` (наявні рядки ТЧ позначено; `core.ts` дає `undefined`), `rejected` з причиною |
| `HideReason` | `horizon` (перший запис), `horizon-moved`, `horizon-revived`, `rights` (HM на першому записі), `moved-into-buried` |
| `StaleReason` (`stale-inserted`) | причини `HideReason`; `lower-version` (`minVersion`), `null-epoch-mark` (живий запис), `null-epoch-removed` (слот `removed` лишається; ЗП-6 не приймає) |

### А.7 Оракул зони «позначки» на `main`

Порівняння з позначками свіжості в `src/data/store/**` поза `verdict.ts` і
`epoch.ts` (без тестів). Б1 звіряє перелік зі сканом AST на `main`; нове
спрацювання — рядок тут і архітекторці.

| Місце | Що порівнює | Доля |
| --- | --- | --- |
| `object-store.ts::clearMarks` | `minVersion.epoch`, `stale.hidden.epoch` проти епохи читання | у вердикт (`lifts`) |
| `object-store.ts::markerPut` | `stale.hidden.epoch` (псевдонім `mark`) | у вердикт |
| `object-store.ts::put` | `removed.epoch` | у вердикт |
| `object-store.ts::remove` | `removed.epoch` (повторна позначка) | у вердикт (`lifts`) |
| `readers.ts::rejectedSince` | `removed.epoch` | зникає (`since` у `PutResult`) |
| `section-store.ts::stale` | `stale.hidden.epoch`, `lastPairBurial` | у вердикт |
| `subsets.ts::hiddenAfter` | `hiddenAt` через `?.` і `??` | у вердикт (`sectionHidden`) |
| `object-store.ts`, `receiver.ts`, `writer.ts`, `section-store.ts`, `subsets.ts`, `overlay.ts` — виклики предикатів `Epochs` | надгробки, горизонт, `hide` | у вердикт |
| `subsets.ts::placeOwnerHeader` | `removed.epoch` проти `since` вимоги | виняток: порядок доказів шапки, не епоха читання |
| `core.ts::noteAnswered` | `firstRights.appliedEpoch` | виняток: суд відповіді `rights` |
| `core.ts` `ops.putSection` | `rights.appliedEpoch` | виняток: відображення на `barred` |
| `core.ts` `promised` | епоха польоту проти епохи вимоги | виняток: не позначка |
| `core.ts::liftRoots` | епоха польоту `rights` проти `since` | виняток: зняття винятків кореня |
| `sync/target-state.ts::withRetry` | епоха входу проти `since` вимоги | виняток: не позначка |

### А.8 Обов'язкові кейси Б0 поза моделлю А.2

Гілки й поєднання, які модель А.2 не розкладає; оракул Б0 фіксує їх з коду
(незалежний аудит Codex, зріз 1).

| Вид | Кейс |
| --- | --- |
| `read`, запис є | KT чи PT збереженого скоупу відкидає до суду скоупу відповіді; поховання обох пар — `rejected` без хвоста |
| `read`, запис є | `null`-відповідь після перемикання за живого запису поточної епохи: перша — `stale.epoch`, хвіст, `stale-inserted`; повторна — `rejected`; стоїть перед RS, горизонтом і `lifts` |
| `read`, запис є | переїзд за горизонт з нижчою версією: `rejected older-version` без нової EH і без хвоста |
| `read`, запис є | відновлення RS з переїздом у пару з новішим HP: одна EH, одна причина |
| `read`, запис є | RS знімає й читання з `readEpoch === removed.epoch`; нижча порівнянна версія — `minVersion`, хвіст, `stale-inserted lower-version` |
| `read`, запис є | `lifts` для `minVersion`: інша непорожня епоха версій знімає незалежно від старту; інакше — версія й `readEpoch >= minVersion.epoch` |
| `read`, запису немає | `no-scope-column` перевіряється раніше за KT і PT і ставить хвіст; об'єкт без колонки скоупу судить пару `null` |
| `read`, запису немає | горизонт і HM разом: одна EH (горизонт), `hiddenAt` ставить HM; нижча версія за пам'яттю `seen` — `minVersion`, хвіст |
| `marker` | без запису — `marker-absent` до суду позначок, без хвоста; `marker-mismatch` і без RS (немає значень, інша версія чи епоха, інші утримувані поля); перевірка відповідності — перед EH; прийнятий маркер іде у звичайний `put`, який знімає старшу EH |
| `write-back-new` | гілка власного створення — лише без запису; з записом вибір за кількістю власників; S1 судить скоуп спроби |
| `write-back*` | `skipped` за непорівнянною епохою без жодної позначки; `older` за версією |
| `absence` | хвіст і `divergent` — лише за `readEpoch < writtenEpoch`; за `readEpoch === removed.epoch` нерозбіжний доказ оновлює `proof` і епоху слота; перша відсутність за живого запису стирає значення й ставить свіжий RS навіть для доказу, старшого за запис |
| `section` | поріг версії власника — з `ownerVersions` усіх ТЧ власника, лише за порівнянних епох; `null`-гілка лише за `held === versions.current()`, інакше можливий `written` без ТЧ у сховищі |

### А.9 Контрприклади властивості видимості цілей

Незалежний аудит Codex (зріз 2) відтворив на ізольованому сховищі `main`.
Б0 робить кожен детермінованим кейсом властивості.

| # | Послідовність | Що бере ціль |
| --- | --- | --- |
| К1 | старт читання R; `hide` ключа; новіше читання знімає `stale.hidden`; R повертається | `written` чи `older-version` з `hidden: false`, хоч `hiddenAt` і `hide` в `epochs` новіші за R |
| К2 | те саме, але `hide` без запису, а запис створило новіше читання | так само |
| К3 | сховище тримає новішу версію в скоупі A; R несе скоуп B з витісненим надгробком пари | `older-version` до суду горизонту; запис без `stale.hidden` |
| К4 | перша `null`-відповідь після перемикання за переїзду в пару з новішим горизонтом | `null-epoch-mark` до обчислення переїзду |
| К5 | старт R; надгробок ключа чи пари; його витіснення; новіше читання створює живий запис; R повертається | `written` чи `older-version`: живий запис без переїзду горизонту не судить |

Окремий клас поза властивістю — рядок ЗП-7 (§5.4): `applyIncluded` дає
вигляду власність на ціль, чий власний `put` відкинуто правами чи
сховано, — значення невидимі, але закріплені (`readers.ts::diffOwn` бере
ключ з наявним записом).
