# Життєвий цикл об'єкта: як це роблять інші платформи

Дослідження для #1212, сторінки прочитано 23.12.2026. Це докази й варіанти, а не
правила: рішення живуть у спеці «Життєвий цикл об'єкта» та її ADR. Факти про 1С —
[events-lifecycle-2026-12.md](../1c-model/events-lifecycle-2026-12.md) і
[customization-mechanisms-2026-12.md](../1c-model/customization-mechanisms-2026-12.md);
складні форми — [complex-forms-2026-12.md](complex-forms-2026-12.md).

Код під copyleft (Odoo, Frappe, Directus) не читався: лише документація.

## Висновки

1. **Правило, яке живе лише у формі, інший автор запису минає.** Sanity каже це
   прямо, Odoo й react-admin радять тримати логіку на сервері, Frappe застерігає,
   що перевірки `Client Script` діють лише у стандартній формі.
2. **Перевірка після перетворення.** Keystone судить дані після типових значень
   і `resolveInput`. Payload виконує `beforeChange` колекції до перевірки полів.
   Salesforce повторює системну перевірку після тригерів «до».
3. **Перевірка накопичує проблеми з місцем.** Keystone, SAP CAP і Payload
   повертають список, а не першу помилку.
4. **Порахувати незбережене на сервері можна без серверної чернетки.** Прецедент —
   Odoo `onchange`: сервер рахує над значеннями форми й віддає присвоєння.
5. **Порядок кількох обробників однієї події — слабке місце.** Business Central,
   Salesforce і SAP RAP його не гарантують; Dataverse має явне поле `rank`.
6. **Підписка як запис метаданих, а не лише код,** дає перелік, порядок,
   вимкнення й діагностику: Dataverse, частково Business Central.

## Момент запису й перевірка

| Платформа | Що встановлено | Джерело |
| --- | --- | --- |
| Payload 3.97 | Local API виконує ті самі операції, що REST і GraphQL | [Local API](https://github.com/payloadcms/payload/blob/v3.97.0/docs/local-api/overview.mdx) |
| Payload 3.97 | порядок: `beforeValidate` → `beforeChange` колекції → перевірка полів → `afterChange`; `beforeChange` колекції бачить ще не перевірені дані | [хуки колекції](https://github.com/payloadcms/payload/blob/v3.97.0/docs/hooks/collections.mdx); `payload@3.97.0`, `dist/collections/operations/create.js` |
| Payload 3.97 | помилка перевірки несе список `{ label, message, path }`; `ValidationError` приймає масив. Публічного опису в документації цієї версії не знайдено | `payload@3.97.0`, `dist/errors/ValidationError.js` |
| Payload 3.97 | поле, приховане через `admin.condition`, перевірку мовчки пропускає | `payload@3.97.0`, `dist/fields/hooks/beforeChange/promise.js` |
| Keystone 6 | `resolveInput` → `validate` → `beforeOperation` → `afterOperation` | [хуки](https://keystonejs.com/docs/config/hooks) |
| Keystone 6 | `validate` бачить `resolvedData` після типових значень; `addValidationError` викликають кілька разів, щоб назвати різні проблеми | [настанова](https://keystonejs.com/docs/guides/hooks) |
| SAP CAP | `req.error` збирає помилки з `target`, `req.reject` обриває | [події](https://cap.cloud.sap/docs/node.js/events) |
| SAP RAP | determination і validation оголошують поля чи операції, що їх запускають; порядок не фіксований; змінювати дані з validation не можна | [determinations](https://help.sap.com/docs/abap-cloud/abap-rap/determinations), [validations](https://help.sap.com/docs/abap-cloud/abap-rap/validations) |
| SAP RAP | дія `PREPARE` виконує перевірки чернетки до її активації | [підготовка чернетки](https://help.sap.com/docs/abap-cloud/abap-rap/preparing-draft-instances-for-activation) |
| Salesforce | після тригерів «до» більшість системних перевірок виконується вдруге, далі — власні правила | [порядок виконання, знімок 01.11.2026](http://web.archive.org/web/20261101235550/https://developer.salesforce.com/docs/platform/apex-dev/references/apex-dev/apex-triggers-order-of-execution.html) |
| Strapi 5 | публікація дає кілька подій бази (створення й видалення попередньої версії); для більшості задач радять шар Document Service | [зміна хуків у v5](https://docs.strapi.io/cms/migration/v4-to-v5/breaking-changes/lifecycle-hooks-document-service) |
| Sanity | правила схеми виконуються в Studio, а не на сервері | [перевірка схеми](https://www.sanity.io/docs/content-lake/schema-validation-and-the-content-lake) |
| Directus | подія `filter` іде до запису й може його спинити, `action` — після; зміни, які робить сама база, подій не дають | [хуки](https://directus.com/docs/guides/extensions/api-extensions/hooks) |
| Odoo 19 | `@api.constrains` спрацьовує, лише коли оголошене поле є у виклику `create` чи `write` | [ORM](https://www.odoo.com/documentation/19.0/developer/reference/backend/orm.html) |
| Frappe | серверні хуки контролера (`validate`, `before_save`, `on_update`, `on_submit`) відокремлені від `Client Script` | [контролери](https://docs.frappe.io/framework/user/en/basics/doctypes/controllers), [Client Script](https://docs.frappe.io/framework/user/en/desk/scripting/client-script) |

Дві пастки, які варто не повторити: перевірка, що мовчки не виконується, коли
поле приховане (Payload) або коли поля немає в запиті (Odoo).

## Початкові значення, копія, залежні значення

| Платформа | Що встановлено | Джерело |
| --- | --- | --- |
| Payload 3.97 | `defaultValue` може бути функцією й діє також на запити API; є хук поля `beforeDuplicate` | [поля](https://github.com/payloadcms/payload/blob/v3.97.0/docs/fields/overview.mdx), [хуки полів](https://github.com/payloadcms/payload/blob/v3.97.0/docs/hooks/fields.mdx) |
| Payload 3.97 | `filterOptions` звужує вибір в інтерфейсі, і те саме правило перевіряє сервер; власний `validate` цю перевірку вимикає | [посилання](https://github.com/payloadcms/payload/blob/v3.97.0/docs/fields/relationship.mdx) |
| Odoo 19 | `onchange` рахує над записом, якого може ще не бути в базі, і віддає присвоєння клієнтові | [ORM](https://www.odoo.com/documentation/19.0/developer/reference/backend/orm.html) |
| Odoo 19 | бізнес-логіку в `onchange` класти не радять | [підручник](https://www.odoo.com/documentation/19.0/developer/tutorials/server_framework_101/08_compute_onchange.html) |
| Frappe | властивість «Fetch From» переносить значення з посилання | [настанова](https://docs.frappe.io/framework/guides-app-development/updating-a-field-from-a-linked-doctype) |
| SAP RAP | які поля перечитати після зміни, оголошують окремо (side effects) | [side effects](https://help.sap.com/docs/abap-cloud/abap-rap/side-effects) |

## Одна логіка для багатьох об'єктів

| Платформа | Що встановлено | Джерело |
| --- | --- | --- |
| Dataverse | крок — запис із повідомленням, таблицею, етапом, полями-фільтрами, образами до й після; крок можна вимкнути | [реєстрація](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/register-plug-in) |
| Dataverse | порядок у межах етапу — поле `rank` | [запис кроку](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/reference/entities/sdkmessageprocessingstep) |
| Business Central | підписники однієї події виконуються без визначеного порядку | [підписка](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/developer/devenv-subscribing-to-events) |
| Business Central | прийом `IsHandled` радять звести до мінімуму | [IsHandled](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/developer/devenv-use-ishandled-pattern) |
| Business Central | системна таблиця показує кількість викликів підписки та її помилку | [Event Subscription](https://learn.microsoft.com/en-us/dynamics365/business-central/application/system/table/system.environment.event-subscription) |
| Salesforce | порядок кількох тригерів одного об'єкта не гарантовано | те саме джерело, що в таблиці моментів |
| SAP CAP | обробник реєструють на кілька подій чи сутностей; зовнішні виклики відкладають до успіху транзакції | [сервіси](https://cap.cloud.sap/docs/node.js/core-services), [черги](https://cap.cloud.sap/docs/guides/events/event-queues) |
| Frappe | `doc_events` приймає назву типу документа або `*` | [hooks](https://docs.frappe.io/framework/user/en/python-api/hooks) |

## Ядро форми

| Бібліотека | Що встановлено | Джерело |
| --- | --- | --- |
| react-admin | ядро `ra-core` без розмітки, готовий інтерфейс — його споживач | [архітектура](https://marmelab.com/react-admin/Architecture.html) |
| react-admin | бізнес-логіку радять тримати на сервері навіть за наявності клієнтських обробників циклу | [lifecycle callbacks](https://marmelab.com/react-admin/withLifecycleCallbacks.html) |
| react-admin | серверна перевірка з помилкою біля поля — лише в режимі `pessimistic` | [перевірка](https://marmelab.com/react-admin/Validation.html) |
| Refine | ядро окремо від інтерфейсу; помилки сервера розкладаються за полями | [форми](https://refine.dev/core/docs/guides-concepts/forms/) |
| TanStack Form | зміну іншого поля дає `listeners`; пов'язані поля лише повторюють перевірку | [listeners](https://tanstack.com/form/latest/docs/framework/react/guides/listeners), [linked fields](https://tanstack.com/form/latest/docs/framework/react/guides/linked-fields) |
| React Hook Form | підписка на стан форми без малювання; серверну помилку ставлять ключем `root` | [subscribe](https://react-hook-form.com/docs/useform/subscribe), [setError](https://react-hook-form.com/docs/useform/seterror) |

## Агент

Чинна версія Model Context Protocol — `2026-07-28`
([версії](https://modelcontextprotocol.io/docs/2026-07-28/learn/versioning)).

- Помилка виконання інструмента несе дані, за якими модель виправляє себе
  ([інструменти](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)).
  Тому відмова з усіма проблемами, місцем і виправленням корисніша за код.
- Анотаціям інструмента клієнт довіряти не мусить, хіба сервер довірений
  (те саме джерело). Ознака «лише читання» — підказка, а не захист.
- Уточнення в людини сервер просить результатом, що вимагає входу, а клієнт
  повторює виклик ([elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)).
- Плагін MCP Payload пише через Local API з правами користувача ключа
  ([плагін](https://github.com/payloadcms/payload/blob/v3.97.0/docs/plugins/mcp.mdx)).

## PostgreSQL: виклик без запису

| Твердження | Доказ |
| --- | --- |
| у `READ ONLY` заборонено `INSERT`, `UPDATE`, `DELETE`, `MERGE` у нетимчасові таблиці | [SET TRANSACTION](https://www.postgresql.org/docs/18/sql-set-transaction.html) |
| `nextval` нетимчасової послідовності й `SELECT … FOR UPDATE` відмовляють | проба на PostgreSQL 17.12 |
| `NOTIFY` дозволено | [hot standby](https://www.postgresql.org/docs/18/hot-standby.html), проба |
| advisory lock дозволено; рівня сесії переживає `ROLLBACK` | проба |
| `READ COMMITTED` дає кожному оператору новий знімок | [ізоляція](https://www.postgresql.org/docs/18/transaction-iso.html) |

Отже `READ ONLY` — не повна гарантія «нічого не змінено»: потрібні ще відкат
наприкінці та закритий перелік дій, доступних обробнику.

## Ревізія власних механізмів

Код прочитано 23.12.2026; тестів і вимірів не було. Незалежну думку дала друга
модель, яка чернетки рішень не бачила.

| Частина | Що є спільним | Поняття без власника |
| --- | --- | --- |
| фази запису | підготовка входу, виклик ядра, набір змін | крок фази: облік після ядра повторено в кожній фазі; порядок «право, потім код застосунку» має лише документ |
| відмова | один тип помилки | місце вади значення: шлях, вид шляху, реквізити обмеження й нестача описують його по-різному |
| прив'язка коду | для SQL — компілятор | оголошений хук: у метаданих його немає, реєструє хост руками |
| форма | сховище чернетки | правила дій над чернеткою: вони в хуку React, якого пакет не віддає |

Обидва джерела незалежно дійшли того самого: замок рядка раніше за код
застосунку; один список проблем; один контракт рядків ТЧ; форма переносить правки
на нову базу лише показом. Розійшлися в трьох місцях. Друга модель радила
прибрати обробник форми, звіряти об'єкти з хуками за версією й судити склад хуків
на рівність у сумісності каталогів. Чому інакше — ADR-0202, ADR-0203, ADR-0204.

## Не перевірено

- Чи панель Payload пише через ті самі хуки: прямого речення в документації немає.
- Поведінка PostgreSQL 18 у пробах: перевірено лише 17.12.
- Живі сторінки Salesforce недоступні автоматичному читанню, тож узято знімок.
