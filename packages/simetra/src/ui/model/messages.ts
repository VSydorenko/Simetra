// Ключі — `<група>.<назва>`; `en` — типова мова (Дх13). Ключі `outcome.*` —
// тексти наслідків (`outcomes.ts`): без коду й без вини.
/**
 * Platform UI texts in English, the fallback language. An application overrides
 * any key with `translate` of `resolveText`.
 */
export const en = {
  "state.pending": "Saving…",
  "state.unknown": "Checking the result…",
  "state.failed": "Not saved",
  "state.conflict": "Changed by someone else",
  "state.stale": "May be out of date",
  "state.storeAhead":
    "The row has changed since you started editing. Saving will show a conflict.",
  "state.inputLost":
    "The last input was not taken: the data changed. Check the field and enter it again.",
  "state.onServer": "On the server now:",
  "state.hidden": "Access changed — values hidden, checking",
  "state.removed": "Row unavailable",
  "state.loading": "Loading…",
  "state.refreshing": "Updating…",
  "state.purged": "Access changed — data hidden",
  "state.emptyList": "No records yet",
  "state.deletionMarked": "Marked for deletion",
  "state.published": "Published",
  "state.invalid": "Invalid",
  "list.order": "Order",
  "list.usualOrder": "Return the usual order",
  "list.ascending": "ascending",
  "list.descending": "descending",
  "state.emptyFiltered": "Nothing matches the filter",
  "state.emptySearch": "Nothing found for the search",
  "state.emptySearchFiltered": "Nothing found for the filter and the search",
  "state.created": "Saved. Reading the record…",
  "state.createdUnread": "Saved, but the record could not be read",
  "state.createdUnseen": "The record was created, but it cannot be shown here",
  "state.chooseScope": "To create a record, first choose",
  "state.checkingRights": "Checking your rights…",
  "state.notTransferable":
    "This field is written only when the record is created. The entered value will not be transferred.",
  "state.notWritten": "Not saved. You entered:",
  "card.new": "New record",
  "card.unnamed": "Untitled",
  "state.problemRows": "Rows with a problem",
  "state.copied": "Copied",
  "state.documentNewer":
    "A newer version of the app saved this document. Reload the page.",
  "state.documentDamaged":
    "The document is damaged and cannot be shown. You can rename or delete it.",
  "posting.posted": "Posted",
  "posting.posting": "Posting…",
  "posting.unposting": "Undoing the posting…",
  "posting.closedUpdate":
    "The document is posted. To change it you need the right to change documents.",
  "posting.closedUnpost":
    "The document is posted. To change it you need the right to undo posting.",
  "posting.closedPost":
    "The document is posted. To change it you need the right to post.",
  "posting.notReposted":
    "Nothing was saved, because the document could not be posted.",
  "posting.notReopened":
    "Nothing was saved, because the posting could not be undone.",
  "posting.shortage": "Not enough left",
  "movements.title": "Movements",
  "movements.receipt": "Receipt",
  "movements.expense": "Expense",
  "movements.empty":
    "No movements to show: there are none, or you have no right to read this register.",
  "movements.ofSaved": "The movements are of the saved document.",
  "lines.line": "line",
  "lines.empty": "No lines yet",
  "lines.root": "Save the new record first: it takes no lines before that.",
  "lines.saving":
    "The lines are being saved. They can be edited after the saved ones are read.",
  "lines.unread":
    "The lines are not read yet. They can be edited after they are read.",
  "lines.ahead":
    "The record has changed since you started editing. Cancel your changes to edit the lines.",
  "lines.refused": "The reason stands above the table:",
  "lines.added": "Added line",
  "lines.removed": "Removed line",
  "lines.moved": "Moved, now line",
  "lines.transferBlocked":
    "Before you transfer your changes, choose whose lines to keep",
  "lines.yours": "Your lines",
  "lines.onServer": "Lines on the server",
  "lines.sideMine": "yours",
  "lines.sideServer": "on the server",
  "lines.serverReading": "The lines on the server are still being read.",
  "lines.changed": "changed",
  "lines.onlyMine": "only in yours",
  "lines.onlyServer": "only on the server",
  "lines.reordered": "The order of the lines differs.",
  "lines.keepMine": "Keep mine",
  "lines.takeServer": "Take from the server",
  "lines.mineDrops": "Lines you do not have will be removed:",
  "lines.mineBlocked":
    "Your lines cannot be kept: the server has a value this version of the app does not know. Reload the page.",
  "ref.noMatches": "Nothing found",
  "ref.notChosen": "Choose from the list or clear the text.",
  "ref.failed": "Could not load the matches",
  "ref.denied": "No right to read the list of choices",
  "ref.unknownScope":
    "The scope of this row is not known yet, so no matches are offered",
  "action.post": "Post",
  "action.saveAndPost": "Save and post",
  "action.unpost": "Undo posting",
  "action.open": "Open",
  "action.openList": "To list",
  "action.filter": "Filter",
  "action.apply": "Apply",
  "action.resetFilter": "Reset filter",
  "action.clearSearch": "Clear search",
  "search.label": "Search",
  "filter.field": "Field",
  "filter.kind": "Condition",
  "filter.contains": "contains",
  "filter.starts": "starts with",
  "filter.eq": "equals",
  "filter.in": "one of",
  "filter.range": "range",
  "filter.empty": "is empty",
  "filter.more": "and more:",
  "filter.remove": "Remove filter",
  "filter.noValue": "Enter a value",
  "filter.refused": "This value does not fit the field",
  "filter.dropped": "Part of the filter in the address was not applied",
  "action.create": "Create",
  "action.reread": "Read again",
  "action.acknowledge": "Got it",
  "action.save": "Save",
  "action.dismiss": "Dismiss",
  "action.retry": "Retry",
  "action.cancel": "Cancel",
  "action.takeServer": "Discard all my changes",
  "action.transfer": "Transfer my changes",
  "action.remove": "Remove",
  "action.addLine": "Add a line",
  "action.lineUp": "Move up line",
  "action.lineDown": "Move down line",
  "action.removeLine": "Remove line",
  "action.showNew": "New rows — show",
  "action.refreshList": "The list changed — refresh",
  "action.refreshCard": "The card changed — refresh",
  "action.reloadPage": "Reload the page",
  "action.copyCode": "Copy code",
  "exit.title": "Leave without saving?",
  "exit.text":
    "The changes are not saved yet. If you leave now, they may be lost.",
  "exit.stay": "Stay",
  "exit.leave": "Leave",
  "discard.title": "Discard your changes?",
  "discard.text":
    "Everything you entered and have not saved will be lost. It cannot be brought back.",
  "discard.confirm": "Discard",
  "value.yes": "Yes",
  "value.no": "No",
  "value.notSelected": "Not selected",
  "value.notInSlice": "Not shown in this slice",
  "value.dateUnfinished":
    "The date you entered is not finished, so it was not taken. If the field shows a whole date, that is the previous value. Finish the date or clear the field.",
  "value.timeNonexistent":
    "There is no such time: the clock was set forward and skipped it. Enter another time.",
  "value.unknown": "Unknown to this version, reload the page",
  "value.empty": "empty",
  "value.hiddenRef": "unavailable record",
  "value.missing.undefined": "not defined",
  "value.missing.notApplicable": "not applicable",
  "value.missing.unavailable": "no access",
  "value.missing.none": "no data",
  "value.periodReversed":
    "The period starts after it ends, so it was not taken. Correct one of the dates.",
  "result.total": "Total",
  "result.empty": "Nothing found",
  "result.previous":
    "This is the previous result. Refresh it to see the new one.",
  "result.expand": "Expand",
  "result.collapse": "Collapse",
  "result.back": "Back",
  "result.next": "Next",
  "result.atLimit":
    "There are more rows, but the pages end here. Narrow the filter to see the rest.",
  "period.dates": "Dates",
  "period.start": "From",
  "period.end": "To",
  "period.today": "Today",
  "period.yesterday": "Yesterday",
  "period.thisMonth": "This month",
  "period.previousMonth": "Previous month",
  "period.thisQuarter": "This quarter",
  "period.previousQuarter": "Previous quarter",
  "period.thisYear": "This year",
  "period.previousYear": "Previous year",
  "app.updateRequired": "An app update is required",
  "app.liveUpdatesLost":
    "Live updates are temporarily unavailable. Changes by others will appear with a delay; you can still save.",
  "outcome.fateUnknown":
    "It is not known whether the changes were saved. Check the data before you repeat this.",
  "outcome.fateApplied":
    "The changes were saved but could not be shown. Refresh the data and do not repeat this.",
  "outcome.forbidden": "You do not have permission to do this.",
  "outcome.unauthenticated": "Your session has ended. Sign in again.",
  "outcome.conflict":
    "Someone else changed this. Check the current values and try again.",
  "outcome.invalid":
    "Some values are not accepted. Correct them and try again.",
  "outcome.tabularTooLarge":
    "This table has too many lines to be handled here.",
  "outcome.dataTooLarge": "This data is too large to be shown here.",
  "outcome.posted": "The document is already posted.",
  "outcome.notPosted": "The document is not posted.",
  "outcome.deletionMarked":
    "The document is marked for deletion, so it cannot be posted.",
  "outcome.fillIn": "Fill in this field.",
  "outcome.constraint":
    "The values break a data rule, such as a duplicate or a missing value. Correct them and try again.",
  "outcome.rejected":
    "A business rule refused the action. Check the data and try again.",
  "outcome.searchTooLong":
    "The search takes too long. Narrow the list with a filter.",
  "outcome.tryAgain": "The server could not do this right now. Try again.",
  "outcome.staleClient": "The app is out of date. Reload the page.",
  "outcome.serverFault":
    "Something went wrong on the server. Try again later or contact support.",
  "outcome.invitationInvalid":
    "This invitation is not valid. Ask for a new one.",
  "outcome.alreadyMember": "This account is already a member.",
  "outcome.rateLimited": "Too many attempts. Wait a little and try again.",
  "outcome.invitationClosed":
    "This invitation is no longer open. Refresh to see its current state.",
  "outcome.memberNotPending":
    "This account is already set up. Refresh to see its current state.",
  "outcome.accessKey":
    "The access key cannot be used or changed this way. Check the key and its owner.",
  "outcome.tooMuchData":
    "There is too much data to show at once. Narrow the filter.",
  "outcome.keyBusy":
    "The previous save is still running. Wait for it and try again.",
  "outcome.journalFull":
    "Too many changes are waiting. Finish or cancel them, then try again.",
  "outcome.erased":
    "The change was dropped before it was sent. Enter the values again.",
  "outcome.appFault":
    "The app made a mistake. Reload the page; if it happens again, contact support.",
} as const

/** A key of the platform texts. */
export type MessageKey = keyof typeof en

/** Platform UI texts in Ukrainian. */
export const uk: Record<MessageKey, string> = {
  "state.pending": "Зберігається…",
  "state.unknown": "Перевіряємо результат…",
  "state.failed": "Не збережено",
  "state.conflict": "Змінено іншим",
  "state.stale": "Може бути застарілим",
  "state.storeAhead":
    "Рядок змінився, відколи почалась правка. Збереження покаже конфлікт.",
  "state.inputLost":
    "Останнє введене не прийнято: дані змінились. Перевірте поле й введіть ще раз.",
  "state.onServer": "Зараз на сервері:",
  "state.hidden": "Доступ змінився — значення приховано, перевіряємо",
  "state.removed": "Рядок недоступний",
  "state.loading": "Завантаження…",
  "state.refreshing": "Оновлення…",
  "state.purged": "Доступ змінився — дані приховано",
  "state.emptyList": "Записів ще немає",
  "state.deletionMarked": "Позначено на видалення",
  "state.published": "Опубліковано",
  "state.invalid": "Недійсний",
  "list.order": "Порядок",
  "list.usualOrder": "Повернути типовий порядок",
  "list.ascending": "за зростанням",
  "list.descending": "за спаданням",
  "state.emptyFiltered": "За цим відбором нічого немає",
  "state.emptySearch": "Нічого не знайдено за пошуком",
  "state.emptySearchFiltered": "Нічого не знайдено за відбором і пошуком",
  "state.created": "Збережено. Читаємо запис…",
  "state.createdUnread": "Збережено, але запис не вдалося прочитати",
  "state.createdUnseen": "Запис створено, але показати його тут не можна",
  "state.chooseScope": "Щоб створити запис, спершу виберіть",
  "state.checkingRights": "Перевіряємо права…",
  "state.notTransferable":
    "Це поле записують лише під час створення. Введене не перенесеться.",
  "state.notWritten": "Не записано. Ви ввели:",
  "card.new": "Новий запис",
  "card.unnamed": "Без назви",
  "state.problemRows": "Рядки з проблемою",
  "state.copied": "Скопійовано",
  "state.documentNewer":
    "Цей документ збережено новішою версією застосунку. Оновіть сторінку.",
  "state.documentDamaged":
    "Документ пошкоджено: показати його не можна. Його можна перейменувати чи видалити.",
  "posting.posted": "Проведено",
  "posting.posting": "Проводимо…",
  "posting.unposting": "Скасовуємо проведення…",
  "posting.closedUpdate":
    "Документ проведено. Щоб змінити його, потрібне право змінювати документи.",
  "posting.closedUnpost":
    "Документ проведено. Щоб змінити його, потрібне право скасовувати проведення.",
  "posting.closedPost":
    "Документ проведено. Щоб змінити його, потрібне право проводити.",
  "posting.notReposted":
    "Не збережено нічого, бо провести документ не вдалося.",
  "posting.notReopened":
    "Не збережено нічого, бо проведення не вдалося скасувати.",
  "posting.shortage": "Бракує залишку",
  "movements.title": "Рухи",
  "movements.receipt": "Прихід",
  "movements.expense": "Витрата",
  "movements.empty":
    "Рухів не видно: їх немає або бракує права читати цей регістр.",
  "movements.ofSaved": "Рухи показано за збереженим документом.",
  "lines.line": "рядок",
  "lines.empty": "Рядків ще немає",
  "lines.root": "Спершу збережіть новий запис: до того рядків він не приймає.",
  "lines.saving":
    "Рядки зберігаються. Правити їх можна, щойно прочитано збережене.",
  "lines.unread": "Рядки ще не прочитано. Правити їх можна після читання.",
  "lines.ahead":
    "Запис змінився, відколи ви почали правку. Щоб правити рядки, скасуйте свої зміни.",
  "lines.refused": "Причину сказано над таблицею:",
  "lines.added": "Додано рядок",
  "lines.removed": "Видалено рядок",
  "lines.moved": "Пересунуто, тепер рядок",
  "lines.transferBlocked":
    "Перш ніж перенести зміни, виберіть, чиї рядки лишити",
  "lines.yours": "Ваші рядки",
  "lines.onServer": "Рядки на сервері",
  "lines.sideMine": "ваші",
  "lines.sideServer": "на сервері",
  "lines.serverReading": "Рядки на сервері ще читаються.",
  "lines.changed": "змінено",
  "lines.onlyMine": "лише у вас",
  "lines.onlyServer": "лише на сервері",
  "lines.reordered": "Порядок рядків різний.",
  "lines.keepMine": "Лишити мої",
  "lines.takeServer": "Взяти з сервера",
  "lines.mineDrops": "Рядки, яких у вас немає, буде видалено:",
  "lines.mineBlocked":
    "Лишити ваші рядки не можна: на сервері є значення, якого ця версія застосунку не знає. Перезавантажте сторінку.",
  "ref.noMatches": "Нічого не знайдено",
  "ref.notChosen": "Виберіть із переліку або зітріть.",
  "ref.failed": "Не вдалося завантажити збіги",
  "ref.denied": "Немає права читати перелік для вибору",
  "ref.unknownScope":
    "Скоуп цього рядка ще невідомий, тому збігів не запропоновано",
  "action.post": "Провести",
  "action.saveAndPost": "Зберегти й провести",
  "action.unpost": "Скасувати проведення",
  "action.open": "Відкрити",
  "action.openList": "До списку",
  "action.filter": "Відбір",
  "action.apply": "Застосувати",
  "action.resetFilter": "Скинути відбір",
  "action.clearSearch": "Стерти пошук",
  "search.label": "Пошук",
  "filter.field": "Поле",
  "filter.kind": "Умова",
  "filter.contains": "містить",
  "filter.starts": "починається з",
  "filter.eq": "дорівнює",
  "filter.in": "одне з",
  "filter.range": "діапазон",
  "filter.empty": "порожнє",
  "filter.more": "ще",
  "filter.remove": "Прибрати відбір",
  "filter.noValue": "Задайте значення",
  "filter.refused": "Таке значення полю не підходить",
  "filter.dropped": "Частину відбору з адреси не застосовано",
  "action.create": "Створити",
  "action.reread": "Прочитати ще раз",
  "action.acknowledge": "Зрозуміло",
  "action.save": "Зберегти",
  "action.dismiss": "Скасувати показ",
  "action.retry": "Повторити",
  "action.cancel": "Скасувати",
  "action.takeServer": "Відкинути всі мої зміни",
  "action.transfer": "Перенести мої зміни",
  "action.remove": "Прибрати",
  "action.addLine": "Додати рядок",
  "action.lineUp": "Вище: рядок",
  "action.lineDown": "Нижче: рядок",
  "action.removeLine": "Видалити рядок",
  "action.showNew": "Є нові рядки — показати",
  "action.refreshList": "Список змінився — оновити",
  "action.refreshCard": "Картка змінилась — оновити",
  "action.reloadPage": "Оновити сторінку",
  "action.copyCode": "Скопіювати код",
  "exit.title": "Вийти без збереження?",
  "exit.text": "Зміни ще не збережено. Якщо вийти зараз, їх можна втратити.",
  "exit.stay": "Лишитися",
  "exit.leave": "Вийти",
  "discard.title": "Відкинути ваші зміни?",
  "discard.text":
    "Усе, що ви ввели й не зберегли, зникне. Повернути його не можна.",
  "discard.confirm": "Відкинути",
  "value.yes": "Так",
  "value.no": "Ні",
  "value.notSelected": "Не вибрано",
  "value.notInSlice": "Не показується в зрізі",
  "value.dateUnfinished":
    "Введену дату не дописано, тож її не прийнято. Якщо в полі повна дата, це попереднє значення. Допишіть дату або очистьте поле.",
  "value.timeNonexistent":
    "Такого часу немає: годинник перевели вперед, і він його пропустив. Введіть інший час.",
  "value.unknown": "Невідоме цій версії, оновіть сторінку",
  "value.empty": "порожньо",
  "value.hiddenRef": "недоступний запис",
  "value.missing.undefined": "не визначено",
  "value.missing.notApplicable": "не застосовно",
  "value.missing.unavailable": "немає доступу",
  "value.missing.none": "немає даних",
  "value.periodReversed":
    "Початок періоду пізніший за кінець, тож період не прийнято. Виправте одну з дат.",
  "result.total": "Разом",
  "result.empty": "Нічого не знайдено",
  "result.previous": "Це попередній результат. Оновіть, щоб побачити новий.",
  "result.expand": "Розгорнути",
  "result.collapse": "Згорнути",
  "result.back": "Назад",
  "result.next": "Далі",
  "result.atLimit":
    "Рядки ще є, але сторінки тут закінчуються. Звузьте відбір, щоб побачити решту.",
  "period.dates": "Дати",
  "period.start": "Від",
  "period.end": "До",
  "period.today": "Сьогодні",
  "period.yesterday": "Учора",
  "period.thisMonth": "Цей місяць",
  "period.previousMonth": "Минулий місяць",
  "period.thisQuarter": "Цей квартал",
  "period.previousQuarter": "Минулий квартал",
  "period.thisYear": "Цей рік",
  "period.previousYear": "Минулий рік",
  "app.updateRequired": "Потрібне оновлення застосунку",
  "app.liveUpdatesLost":
    "Оновлення наживо тимчасово недоступні. Чужі зміни з'являться із затримкою, зберігати можна.",
  "outcome.fateUnknown":
    "Невідомо, чи збережено зміни. Перевірте дані, перш ніж повторювати.",
  "outcome.fateApplied":
    "Зміни збережено, але показати їх не вдалося. Оновіть дані, не повторюйте.",
  "outcome.forbidden": "У вас немає права на цю дію.",
  "outcome.unauthenticated": "Сеанс завершився. Увійдіть знову.",
  "outcome.conflict":
    "Дані змінив хтось інший. Перегляньте поточні значення й спробуйте ще раз.",
  "outcome.invalid":
    "Деякі значення не приймаються. Виправте їх і спробуйте ще раз.",
  "outcome.tabularTooLarge": "У цій таблиці забагато рядків для обробки.",
  "outcome.dataTooLarge": "Ці дані завеликі, щоб показати їх тут.",
  "outcome.posted": "Документ уже проведено.",
  "outcome.notPosted": "Документ не проведено.",
  "outcome.deletionMarked":
    "Документ позначено на видалення, тож провести його не можна.",
  "outcome.fillIn": "Заповніть це поле.",
  "outcome.constraint":
    "Значення порушують правило даних: наприклад, повтор або пропущене значення. Виправте їх і спробуйте ще раз.",
  "outcome.rejected":
    "Дію відхилено за бізнес-правилом. Перевірте дані й спробуйте ще раз.",
  "outcome.searchTooLong": "Пошук триває задовго. Звузьте список відбором.",
  "outcome.tryAgain": "Сервер зараз не зміг це виконати. Спробуйте ще раз.",
  "outcome.staleClient": "Застосунок застарів. Оновіть сторінку.",
  "outcome.serverFault":
    "На сервері щось пішло не так. Спробуйте пізніше або зверніться до підтримки.",
  "outcome.invitationInvalid": "Запрошення недійсне. Попросіть нове.",
  "outcome.alreadyMember": "Цей обліковий запис уже є учасником.",
  "outcome.rateLimited": "Забагато спроб. Зачекайте трохи й спробуйте ще раз.",
  "outcome.invitationClosed":
    "Запрошення вже не чинне. Оновіть, щоб побачити його стан.",
  "outcome.memberNotPending":
    "Обліковий запис уже налаштовано. Оновіть, щоб побачити його стан.",
  "outcome.accessKey":
    "Ключ доступу не можна так використати чи змінити. Перевірте ключ і його власника.",
  "outcome.tooMuchData":
    "Даних забагато, щоб показати їх разом. Звузьте фільтр.",
  "outcome.keyBusy":
    "Попереднє збереження ще триває. Дочекайтеся його й повторіть.",
  "outcome.journalFull":
    "Забагато змін чекають. Завершіть або скасуйте їх і спробуйте ще раз.",
  "outcome.erased": "Зміну відкинуто до відправлення. Введіть значення знову.",
  "outcome.appFault":
    "Застосунок припустився помилки. Оновіть сторінку; якщо повториться, зверніться до підтримки.",
}
