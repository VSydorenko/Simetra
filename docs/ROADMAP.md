# Дорожня карта Simetra

Ціль — це те, що людина зможе зробити в застосунку на платформі. Кожна ціль є
віхою GitHub і закривається, коли власник прийняв результат
([ADR-0090](adr/0090-milestones-are-outcomes.md)). Тут — зміст цілей і
посилання; над чим працюємо зараз — [Цілі зараз](GOALS.md). Статус — лише в
GitHub: [milestones](https://github.com/VSydorenko/Simetra/milestones), issues
спек і блоків, частини системи — мітки. Зміст механізмів задають спеки в
`docs/superpowers/specs/`; якщо тут і в спеці різне — правда в спеці.

У віхах мітка `пізніше` означає нижчий пріоритет: після приймання цілі ці issues
або робимо, або переносимо, або закриваємо. Борг механізмів — рядки в issues з
міткою `борг`, по одній на ділянку.

## Найближчі цілі, по порядку

| Ціль | Людина зможе | Спеки й документи | Раніше |
| --- | --- | --- | --- |
| [Документ з проведенням](https://github.com/VSydorenko/Simetra/milestone/5) | створити документ із рядками, провести його, побачити рухи, скасувати проведення, виправити збережене | [П4-C](superpowers/specs/2026-12-05-p4-c-posting-design.md), [документ і проведення](architecture/posting.md), [рядки у чернетці](superpowers/specs/2026-12-24-tabular-draft-design.md) | М5, М6 |
| [Форма списку](https://github.com/VSydorenko/Simetra/milestone/22) | шукати, відбирати, сортувати й вибирати колонки в будь-якому списку без коду застосунку | [модель інтерфейсу](superpowers/specs/2026-11-26-ui-model-design.md) §5.5, [вікно списків](superpowers/specs/2026-12-20-list-window-design.md) | М5 |
| [Довідник із вікном вибору](https://github.com/VSydorenko/Simetra/milestone/23) | вести довідник і вибирати посилання у повноцінному вікні вибору | [модель інтерфейсу](superpowers/specs/2026-11-26-ui-model-design.md) §5.10 | М5 |
| [Оболонка застосунку](https://github.com/VSydorenko/Simetra/milestone/13) | працювати в застосунку зі стандартним меню й рамкою; розробник бере ті самі токени для власних рішень | [модель інтерфейсу](superpowers/specs/2026-11-26-ui-model-design.md), [візуальна мова](superpowers/specs/2026-10-23-visual-language-design.md) | М5e |
| [Звіт на екрані](https://github.com/VSydorenko/Simetra/milestone/20) | задати період, сформувати звіт і побачити групи й підсумки під своїми правами | [звіти](superpowers/specs/2026-12-24-reports-design.md) | М12 |

## Решта цілей, порядок не вирішено

| Ціль | Людина зможе | Спеки й документи | Раніше |
| --- | --- | --- | --- |
| [Запис у регістр відомостей з екрана](https://github.com/VSydorenko/Simetra/milestone/24) | побачити записи й рухи регістра та створити запис відомостей | [регістри](architecture/registers.md) | М5 |
| [Файл у картці](https://github.com/VSydorenko/Simetra/milestone/25) | прикріпити, відкрити й замінити файл у картці | [профіль `postgres`](superpowers/specs/2026-11-08-postgres-profile-design.md) | М5 |
| [Власна логіка форми](https://github.com/VSydorenko/Simetra/milestone/26) | працювати з формою, у яку застосунок додав події, підстановки й перевірки | [модель інтерфейсу](superpowers/specs/2026-11-26-ui-model-design.md) | М5 |
| [Свої варіанти списку, форми й звіту](https://github.com/VSydorenko/Simetra/milestone/27) | зберегти свої налаштування й перемикати їх | [налаштування інтерфейсу](superpowers/specs/2026-11-26-ui-settings-design.md) | М5e, М12 |
| [Друк документа](https://github.com/VSydorenko/Simetra/milestone/21) | надрукувати документ за макетом застосунку | спека — пізніше | М13 |
| [ШІ-агент робить те саме, що людина](https://github.com/VSydorenko/Simetra/milestone/9) | доручити ШІ-агентові роботу в застосунку під своїми правами | [П4-F](superpowers/specs/2026-11-24-p4-f-agents-design.md), [права](architecture/rights.md) «Act-as і закріплення» | М8 |
| [Перенести й оновити базу](https://github.com/VSydorenko/Simetra/milestone/14) | перевести наявну базу на Simetra й міняти модель живої бази без втрат | [платформна спека](superpowers/specs/2026-09-24-simetra-platform-design.md) §12, [промоція](superpowers/specs/2026-10-06-promotion-design.md), [команда сервера](architecture/server-command.md), [ядро запису](architecture/write-core.md) | М2p |
| [Користувачі, вхід і ключі](https://github.com/VSydorenko/Simetra/milestone/28) | керувати людьми, входом і ключами | [права](architecture/rights.md) | М5, М9 |
| [Дані кількома мовами](https://github.com/VSydorenko/Simetra/milestone/10) | вводити й читати значення обраною мовою | [мультимовні дані](superpowers/specs/2026-11-24-multilingual-data-design.md) | М5c |
| [Частина застосунку без входу](https://github.com/VSydorenko/Simetra/milestone/11) | відкрити публічні сторінки застосунку як гість | [публічна частина застосунку](superpowers/specs/2026-11-25-public-app-part-design.md) | М5d |
| [Створити об'єкт у конфігураторі](https://github.com/VSydorenko/Simetra/milestone/7) | створити об'єкт у конфігураторі й довести його до роботи без ручного коду | [П4-E](https://github.com/VSydorenko/Simetra/issues/145), [платформна спека](superpowers/specs/2026-09-24-simetra-platform-design.md) §10 | М7 |
| [Перепровести документи групою](https://github.com/VSydorenko/Simetra/milestone/16) | перепровести документи в порядку моменту | [П4-C](superpowers/specs/2026-12-05-p4-c-posting-design.md) §2 (резерв); спека — пізніше | М10 |
| [Бухгалтерський облік](https://github.com/VSydorenko/Simetra/milestone/18) | вести рахунки, проводки й сальдо | [П4-C](superpowers/specs/2026-12-05-p4-c-posting-design.md) (механізм регістрів); спека — пізніше | М11 |
| [Бачити свою зміну одразу](https://github.com/VSydorenko/Simetra/milestone/17) | побачити свою зміну, не чекаючи відповіді сервера | [запис даних клієнта](architecture/client-write.md) | М5a |
| [Пошта, сповіщення й розклад](https://github.com/VSydorenko/Simetra/milestone/12) | отримати лист і сповіщення; застосунок виконує роботу за розкладом | [BRD](BRD.md) §6.7; спека — пізніше | М9 |
| [Шлях розробника до продакшну](https://github.com/VSydorenko/Simetra/milestone/2) | (розробник) пройти від порожньої теки до застосунку в продакшні | [платформна спека](superpowers/specs/2026-09-24-simetra-platform-design.md) §12, [права](architecture/rights.md), [команда сервера](architecture/server-command.md), [ядро запису](architecture/write-core.md), [профіль `postgres`](superpowers/specs/2026-11-08-postgres-profile-design.md) | М2 |
| [Велика база й багато людей](https://github.com/VSydorenko/Simetra/milestone/8) | швидко працювати з великою базою | [вікно списків](superpowers/specs/2026-12-20-list-window-design.md), [якість клієнта](superpowers/specs/2026-12-20-client-quality-design.md), [ядро синхронізації](superpowers/specs/2026-11-23-t4-sync-kernel-design.md) SK-4, SK-6 | М5b |
| [Не втратити роботу за поганого зв'язку](https://github.com/VSydorenko/Simetra/milestone/19) | знати долю свого запису й не втратити введеного без зв'язку | [технологічний журнал](superpowers/specs/2026-12-18-tech-journal-design.md), [транзакція сервера](architecture/server-transaction.md), [команда сервера](architecture/server-command.md) | М2j |

Стовпець «Раніше» — код віхи, яким ціль названо в документах і спеках, написаних
до цього поділу.

## Закриті віхи

М1 «Фундамент», М3 «Перший екран», М4 «Realtime і права на клієнті», М6 «Документ
із проведенням» (серверна й DB-частина).

Назви підпроєктів П0…П6 — історичні групи спек «першого випуску»
([платформна спека](superpowers/specs/2026-09-24-simetra-platform-design.md)
§12); одиницею статусу вони не є.
