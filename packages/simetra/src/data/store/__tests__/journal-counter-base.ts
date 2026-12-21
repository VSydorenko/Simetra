/*
 * База лічильників закріплених прогонів моделі журналу для #865:
 * рефакторинг без зміни поведінки лишає кожне число тим самим. Тимчасовий
 * виняток зі скіла `writing-tests` §1; фінальна задача #865 прибирає цей файл
 * разом із `journal-counter-check.ts`.
 */

/** The counters of each pinned run: a counter group → its non-zero counts. */
export const JOURNAL_COUNTER_BASE: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  "header and line steps": {
    "step В1":
      "demanding 1225, demandingBy.І-поле 167, demandingBy.І-поле: виклик 14, demandingBy.Б2 57, demandingBy.НТП (а) 71, demandingBy.НТП: дія без run 27, demandingBy.одна поверхня 260, demandingBy.прив'язка 34, demandingBy.таблиця дій 595, excused.ЗП-1 1, excused.ЗП-2 15, excused.ЗП-3 45, excused.ЗП-4 24, judged 1310",
    "step В2":
      "demanding 1333, demandingBy.І-поле 173, demandingBy.І-поле: виклик 11, demandingBy.Б2 62, demandingBy.НТП (а) 90, demandingBy.НТП: дія без run 46, demandingBy.одна поверхня 303, demandingBy.прив'язка 54, demandingBy.таблиця дій 594, excused.ЗП-1 1, excused.ЗП-2 29, excused.ЗП-3 51, excused.ЗП-4 34, judged 1448",
    "step В3":
      "demanding 2461, demandingBy.І-поле 388, demandingBy.І-поле: виклик 30, demandingBy.НТП: дія без run 68, demandingBy.НТП: немає run 426, demandingBy.одна поверхня 212, demandingBy.прив'язка 75, demandingBy.таблиця дій 1262, excused.ЗП-3 258, excused.ЗП-4 17, judged 2736",
    "step В4":
      "demanding 3419, demandingBy.І-поле 341, demandingBy.І-поле: виклик 53, demandingBy.Б2 113, demandingBy.НТП (а) 135, demandingBy.НТП: дія без run 69, demandingBy.НТП: немає run 505, demandingBy.одна поверхня 577, demandingBy.прив'язка 117, demandingBy.таблиця дій 1509, excused.ЗП-2 22, excused.ЗП-3 172, excused.ЗП-4 35, judged 3648",
    "step В5":
      "demanding 1287, demandingBy.І-поле 165, demandingBy.І-поле: виклик 27, demandingBy.Б2 57, demandingBy.НТП (а) 66, demandingBy.НТП (б) 21, demandingBy.НТП: дія без run 43, demandingBy.одна поверхня 237, demandingBy.прив'язка 44, demandingBy.таблиця дій 627, excused.ЗП-2 9, excused.ЗП-3 48, judged 1344",
    "step В6":
      "demanding 981, demandingBy.І-поле 107, demandingBy.І-поле: виклик 82, demandingBy.Б2 46, demandingBy.НТП (а) 58, demandingBy.НТП (б) 40, demandingBy.НТП: дія без run 17, demandingBy.НТП: немає run 75, demandingBy.одна поверхня 209, demandingBy.прив'язка 17, demandingBy.таблиця дій 330, excused.ЗП-2 12, excused.ЗП-3 4, excused.ЗП-4 2, judged 999",
    "step В7":
      "demanding 412, demandingBy.І-поле 68, demandingBy.І-поле: виклик 3, demandingBy.Б2 5, demandingBy.НТП (а) 7, demandingBy.НТП (б) 7, demandingBy.НТП: дія без run 25, demandingBy.НТП: немає run 68, demandingBy.прив'язка 25, demandingBy.таблиця дій 204, excused.ЗП-2 2, excused.ЗП-3 130, judged 544",
    "step В8":
      "demanding 60, demandingBy.Б2 12, demandingBy.НТП (а) 19, demandingBy.прив'язка 29, excused.ЗП-2 7, judged 67",
    "step В9":
      "demanding 444, demandingBy.НТП: дія без run 215, demandingBy.прив'язка 229, excused.ЗП-4 6, judged 450",
    "step В10":
      "demanding 215, demandingBy.НТП: дія без run 107, demandingBy.прив'язка 108, judged 215",
    "step В11":
      "demanding 543, demandingBy.І-поле 65, demandingBy.І-поле: виклик 30, demandingBy.Б2 24, demandingBy.НТП (а) 26, demandingBy.НТП (б) 21, demandingBy.НТП: дія без run 13, demandingBy.НТП: немає run 53, demandingBy.одна поверхня 63, demandingBy.прив'язка 53, demandingBy.таблиця дій 195, excused.ЗП-2 2, excused.ЗП-3 72, judged 617",
    "step В12":
      "demanding 878, demandingBy.І-поле 113, demandingBy.І-поле: виклик 21, demandingBy.Б2 13, demandingBy.НТП (а) 11, demandingBy.НТП (б) 8, demandingBy.НТП: дія без run 29, demandingBy.НТП: немає run 112, demandingBy.одна поверхня 107, demandingBy.прив'язка 68, demandingBy.таблиця дій 396, excused.ЗП-1 3, excused.ЗП-3 95, excused.ЗП-4 30, judged 1006",
    "step В13":
      "demanding 104, demandingBy.І-поле 13, demandingBy.Б2 8, demandingBy.НТП (а) 8, demandingBy.НТП (б) 7, demandingBy.НТП: дія без run 7, demandingBy.НТП: немає run 8, demandingBy.одна поверхня 6, demandingBy.прив'язка 8, demandingBy.таблиця дій 39, excused.ЗП-3 5, judged 109",
    "step В14":
      "demanding 255, demandingBy.І-поле 23, demandingBy.І-поле: виклик 29, demandingBy.Б2 15, demandingBy.НТП (а) 19, demandingBy.НТП (б) 14, demandingBy.НТП: дія без run 15, demandingBy.НТП: немає run 6, demandingBy.одна поверхня 50, demandingBy.прив'язка 15, demandingBy.таблиця дій 69, excused.ЗП-2 4, excused.ЗП-3 11, judged 270",
    "step В15":
      "demanding 110, demandingBy.І-поле 32, demandingBy.І-поле: виклик 1, demandingBy.НТП: дія без run 1, demandingBy.НТП: немає run 11, demandingBy.одна поверхня 19, demandingBy.таблиця дій 46, excused.ЗП-3 12, excused.ЗП-4 81, judged 203",
    "step В16":
      "demanding 1026, demandingBy.І-поле 83, demandingBy.І-поле: виклик 13, demandingBy.Б2 30, demandingBy.НТП (а) 40, demandingBy.НТП (б) 18, demandingBy.НТП: дія без run 20, demandingBy.НТП: немає run 146, demandingBy.одна поверхня 126, demandingBy.прив'язка 35, demandingBy.таблиця дій 515, excused.ЗП-1 2, excused.ЗП-2 11, excused.ЗП-3 92, excused.ЗП-4 5, judged 1136",
    "step В17":
      "demanding 194, demandingBy.І-поле 22, demandingBy.І-поле: виклик 14, demandingBy.Б2 14, demandingBy.НТП (а) 15, demandingBy.НТП (б) 12, demandingBy.НТП: дія без run 3, demandingBy.НТП: немає run 17, demandingBy.одна поверхня 26, demandingBy.прив'язка 5, demandingBy.таблиця дій 66, excused.ЗП-1 2, excused.ЗП-2 2, excused.ЗП-3 46, judged 244",
    "step В18":
      "demanding 1365, demandingBy.І-поле 191, demandingBy.І-поле: виклик 11, demandingBy.Б2 11, demandingBy.НТП (а) 11, demandingBy.НТП (б) 11, demandingBy.НТП: дія без run 42, demandingBy.НТП: немає run 227, demandingBy.одна поверхня 121, demandingBy.прив'язка 45, demandingBy.таблиця дій 695, excused.ЗП-1 28, excused.ЗП-2 15, excused.ЗП-3 262, excused.ЗП-4 17, judged 1687",
    "step В19":
      "demanding 421, demandingBy.І-поле 52, demandingBy.І-поле: виклик 3, demandingBy.НТП (а) 5, demandingBy.НТП (б) 5, demandingBy.НТП: дія без run 13, demandingBy.НТП: немає run 70, demandingBy.одна поверхня 54, demandingBy.прив'язка 15, demandingBy.таблиця дій 204, excused.ЗП-1 19, excused.ЗП-2 15, excused.ЗП-3 90, excused.ЗП-4 12, judged 557",
    "step В20":
      "demanding 50, demandingBy.НТП: дія без run 26, demandingBy.прив'язка 24, excused.ЗП-4 5, judged 55",
    "step В21":
      "demanding 69, demandingBy.І-поле 6, demandingBy.І-поле: виклик 1, demandingBy.НТП (б) 9, demandingBy.НТП: дія без run 2, demandingBy.НТП: немає run 6, demandingBy.одна поверхня 25, demandingBy.прив'язка 2, demandingBy.таблиця дій 18, excused.ЗП-3 11, judged 80",
    "step В22":
      "demanding 1830, demandingBy.І-поле 94, demandingBy.І-поле: виклик 14, demandingBy.Б2 50, demandingBy.НТП (а) 63, demandingBy.НТП (б) 6, demandingBy.НТП: дія без run 64, demandingBy.НТП: немає run 195, demandingBy.одна поверхня 394, demandingBy.прив'язка 82, demandingBy.таблиця дій 868, excused.ЗП-2 13, excused.ЗП-3 204, excused.ЗП-4 14, judged 2061",
    "step В23":
      "demanding 133, demandingBy.І-поле 3, demandingBy.І-поле: виклик 8, demandingBy.Б2 9, demandingBy.НТП (а) 9, demandingBy.НТП (б) 6, demandingBy.НТП: дія без run 4, demandingBy.НТП: немає run 5, demandingBy.одна поверхня 46, demandingBy.прив'язка 4, demandingBy.таблиця дій 39, excused.ЗП-3 10, excused.ЗП-4 8, judged 151",
    "step А1":
      "demanding 453, demandingBy.І-поле 60, demandingBy.І-поле: виклик 3, demandingBy.Б2 14, demandingBy.НТП (а) 14, demandingBy.НТП: дія без run 10, demandingBy.НТП: немає run 60, demandingBy.одна поверхня 102, demandingBy.прив'язка 10, demandingBy.таблиця дій 180, excused.ЗП-5 14, judged 467",
    "step А2":
      "demanding 45, demandingBy.І-поле 9, demandingBy.І-поле: виклик 18, demandingBy.таблиця дій 18, excused.ЗП-3 9, excused.ЗП-4 36, judged 90",
    "step А3":
      "demanding 238, demandingBy.І-поле 28, demandingBy.І-поле: виклик 4, demandingBy.Б2 15, demandingBy.НТП (а) 22, demandingBy.НТП: дія без run 1, demandingBy.одна поверхня 64, demandingBy.прив'язка 1, demandingBy.таблиця дій 103, excused.ЗП-1 1, excused.ЗП-2 8, excused.ЗП-3 8, excused.ЗП-4 2, judged 257",
    "step В7.reread":
      "demanding 84, demandingBy.І-поле 15, demandingBy.І-поле: виклик 1, demandingBy.НТП: дія без run 4, demandingBy.НТП: немає run 15, demandingBy.прив'язка 4, demandingBy.таблиця дій 45, excused.ЗП-3 20, judged 104",
    "step В14.write":
      "demanding 111, demandingBy.І-поле 11, demandingBy.І-поле: виклик 14, demandingBy.Б2 3, demandingBy.НТП (а) 6, demandingBy.НТП (б) 5, demandingBy.НТП: дія без run 13, demandingBy.НТП: немає run 6, demandingBy.одна поверхня 7, demandingBy.прив'язка 13, demandingBy.таблиця дій 33, excused.ЗП-2 3, excused.ЗП-3 11, judged 125",
    "step В14.overwrite":
      "demanding 144, demandingBy.І-поле 12, demandingBy.І-поле: виклик 15, demandingBy.Б2 12, demandingBy.НТП (а) 13, demandingBy.НТП (б) 9, demandingBy.НТП: дія без run 2, demandingBy.одна поверхня 43, demandingBy.прив'язка 2, demandingBy.таблиця дій 36, excused.ЗП-2 1, judged 145",
    "step В7.inflight":
      "demanding 328, demandingBy.І-поле 53, demandingBy.І-поле: виклик 2, demandingBy.Б2 5, demandingBy.НТП (а) 7, demandingBy.НТП (б) 7, demandingBy.НТП: дія без run 21, demandingBy.НТП: немає run 53, demandingBy.прив'язка 21, demandingBy.таблиця дій 159, excused.ЗП-2 2, excused.ЗП-3 110, judged 440",
    "step В12.attempt":
      "demanding 244, demandingBy.І-поле 10, demandingBy.І-поле: виклик 10, demandingBy.Б2 12, demandingBy.НТП (а) 10, demandingBy.НТП (б) 7, demandingBy.НТП: дія без run 6, demandingBy.НТП: немає run 9, demandingBy.одна поверхня 57, demandingBy.прив'язка 36, demandingBy.таблиця дій 87, excused.ЗП-1 3, excused.ЗП-3 23, excused.ЗП-4 15, judged 285",
    "step В12.server":
      "demanding 340, demandingBy.І-поле 50, demandingBy.І-поле: виклик 9, demandingBy.НТП: дія без run 12, demandingBy.НТП: немає run 50, demandingBy.одна поверхня 50, demandingBy.прив'язка 19, demandingBy.таблиця дій 150, excused.ЗП-4 15, judged 355",
    "step В12.replaced":
      "demanding 99, demandingBy.І-поле 7, demandingBy.І-поле: виклик 2, demandingBy.Б2 3, demandingBy.НТП (а) 1, demandingBy.НТП (б) 1, demandingBy.НТП: дія без run 2, demandingBy.НТП: немає run 4, demandingBy.одна поверхня 11, demandingBy.прив'язка 20, demandingBy.таблиця дій 48, excused.ЗП-1 3, excused.ЗП-3 13, excused.ЗП-4 7, judged 122",
    "step В12.inflight":
      "demanding 307, demandingBy.І-поле 53, demandingBy.І-поле: виклик 2, demandingBy.Б2 1, demandingBy.НТП (а) 1, demandingBy.НТП (б) 1, demandingBy.НТП: дія без run 11, demandingBy.НТП: немає run 53, demandingBy.прив'язка 26, demandingBy.таблиця дій 159, excused.ЗП-3 72, judged 379",
    "step В15.purge":
      "demanding 41, demandingBy.І-поле 14, demandingBy.І-поле: виклик 1, demandingBy.НТП: немає run 6, demandingBy.таблиця дій 20, excused.ЗП-3 6, excused.ЗП-4 40, judged 87",
    "step В15.removed":
      "demanding 69, demandingBy.І-поле 18, demandingBy.НТП: дія без run 1, demandingBy.НТП: немає run 5, demandingBy.одна поверхня 19, demandingBy.таблиця дій 26, excused.ЗП-3 6, excused.ЗП-4 41, judged 116",
    "step В18.cancel":
      "demanding 50, demandingBy.Б2 6, demandingBy.НТП (а) 11, demandingBy.НТП (б) 11, demandingBy.одна поверхня 22, excused.ЗП-2 5, judged 55",
    "step В18.unknown":
      "demanding 185, demandingBy.І-поле: виклик 2, demandingBy.НТП: дія без run 4, demandingBy.НТП: немає run 36, demandingBy.одна поверхня 39, demandingBy.прив'язка 4, demandingBy.таблиця дій 100, excused.ЗП-3 44, excused.ЗП-4 8, judged 237",
    "step В20.none":
      "demanding 45, demandingBy.НТП: дія без run 21, demandingBy.прив'язка 24, judged 45",
    "step В20.now":
      "demanding 5, demandingBy.НТП: дія без run 5, excused.ЗП-4 5, judged 10",
    "step В21.cancel":
      "demanding 27, demandingBy.НТП (б) 9, demandingBy.одна поверхня 18, judged 27",
    "firedBy ЗП-1": "НТП (а) 15, НТП (б) 13",
    "firedBy ЗП-2": "Б2 160",
    "firedBy ЗП-3": "І-поле 358, І-поле: виклик 21",
    "firedBy ЗП-4": "прив'язка 30, таблиця дій 130",
    "firedBy ЗП-5": "НТП (б) 14",
    "cell one-field failed": "count 1176",
    "cell one-field conflict, server known": "count 2511",
    "cell one-field conflict, no server": "count 249",
    "cell one-field unknown": "count 621",
    "cell one-field erased": "count 49",
    "cell update failed": "count 695",
    "cell update conflict": "count 354",
    "cell update unknown": "count 111",
    "cell update erased": "count 37",
    "cell line failed": "count 66",
    "cell line conflict": "count 93",
    "cell line unknown": "count 120",
    "cell line erased": "",
    "cell markDeletion failed": "",
    "cell markDeletion conflict": "",
    "cell markDeletion unknown": "",
    "cell markDeletion erased": "",
  },
  "header steps": {
    "step В1":
      "demanding 2542, demandingBy.І-поле 151, demandingBy.І-поле: виклик 14, demandingBy.Б2 56, demandingBy.НВП (Ж3) 1354, demandingBy.НТП (а) 71, demandingBy.НТП: дія без run 51, demandingBy.одна поверхня 248, demandingBy.прив'язка 58, demandingBy.таблиця дій 539, excused.ЗП-1 1, excused.ЗП-2 16, excused.ЗП-3 43, excused.ЗП-4 24, judged 2626",
    "step В2":
      "demanding 2932, demandingBy.І-поле 171, demandingBy.І-поле: виклик 11, demandingBy.Б2 64, demandingBy.НВП (Ж3) 1558, demandingBy.НТП (а) 90, demandingBy.НТП: дія без run 72, demandingBy.одна поверхня 300, demandingBy.прив'язка 81, demandingBy.таблиця дій 585, excused.ЗП-1 1, excused.ЗП-2 27, excused.ЗП-3 50, excused.ЗП-4 34, judged 3044",
    "step В3":
      "demanding 4939, demandingBy.І-поле 387, demandingBy.І-поле: виклик 31, demandingBy.НВП (Ж3) 2461, demandingBy.НТП: дія без run 89, demandingBy.НТП: немає run 420, demandingBy.одна поверхня 211, demandingBy.прив'язка 96, demandingBy.таблиця дій 1244, excused.ЗП-3 246, excused.ЗП-4 17, judged 5202",
    "step В4":
      "demanding 7129, demandingBy.І-поле 328, demandingBy.І-поле: виклик 53, demandingBy.Б2 113, demandingBy.НВП (Ж3) 3796, demandingBy.НТП (а) 135, demandingBy.НТП: дія без run 78, demandingBy.НТП: немає run 487, demandingBy.одна поверхня 559, demandingBy.прив'язка 125, demandingBy.таблиця дій 1455, excused.ЗП-2 22, excused.ЗП-3 167, excused.ЗП-4 35, judged 7353",
    "step В5":
      "demanding 2983, demandingBy.І-поле 164, demandingBy.І-поле: виклик 27, demandingBy.Б2 58, demandingBy.НВП (Ж3) 1682, demandingBy.НТП (а) 67, demandingBy.НТП (б) 22, demandingBy.НТП: дія без run 51, demandingBy.одна поверхня 233, demandingBy.прив'язка 55, demandingBy.таблиця дій 624, excused.ЗП-2 9, excused.ЗП-3 48, judged 3040",
    "step В6":
      "demanding 2613, demandingBy.І-поле 101, demandingBy.І-поле: виклик 82, demandingBy.Б2 46, demandingBy.НВП (Ж3) 1646, demandingBy.НТП (а) 59, demandingBy.НТП (б) 43, demandingBy.НТП: дія без run 26, demandingBy.НТП: немає run 69, demandingBy.одна поверхня 201, demandingBy.прив'язка 28, demandingBy.таблиця дій 312, excused.ЗП-2 13, excused.ЗП-3 4, excused.ЗП-4 2, judged 2632",
    "step В7":
      "demanding 1263, demandingBy.І-поле 67, demandingBy.І-поле: виклик 3, demandingBy.Б2 5, demandingBy.НВП (Ж3) 854, demandingBy.НТП (а) 7, demandingBy.НТП (б) 7, demandingBy.НТП: дія без run 26, demandingBy.НТП: немає run 67, demandingBy.прив'язка 26, demandingBy.таблиця дій 201, excused.ЗП-2 2, excused.ЗП-3 127, judged 1392",
    "step В8":
      "demanding 527, demandingBy.Б2 11, demandingBy.НВП (Ж3) 469, demandingBy.НТП (а) 18, demandingBy.прив'язка 29, excused.ЗП-2 7, judged 534",
    "step В9":
      "demanding 6091, demandingBy.НВП (Ж3) 5476, demandingBy.НТП: дія без run 300, demandingBy.прив'язка 315, excused.ЗП-4 6, judged 6097",
    "step В10":
      "demanding 2462, demandingBy.НВП (Ж3) 2228, demandingBy.НТП: дія без run 115, demandingBy.прив'язка 119, judged 2462",
    "step В11":
      "demanding 2438, demandingBy.І-поле 64, demandingBy.І-поле: виклик 29, demandingBy.Б2 23, demandingBy.НВП (Ж3) 1900, demandingBy.НТП (а) 26, demandingBy.НТП (б) 22, demandingBy.НТП: дія без run 16, demandingBy.НТП: немає run 52, demandingBy.одна поверхня 58, demandingBy.прив'язка 56, demandingBy.таблиця дій 192, excused.ЗП-2 3, excused.ЗП-3 70, judged 2511",
    "step В12":
      "demanding 3123, demandingBy.І-поле 108, demandingBy.І-поле: виклик 21, demandingBy.Б2 14, demandingBy.НВП (Ж3) 2262, demandingBy.НТП (а) 11, demandingBy.НТП (б) 8, demandingBy.НТП: дія без run 35, demandingBy.НТП: немає run 107, demandingBy.одна поверхня 101, demandingBy.прив'язка 75, demandingBy.таблиця дій 381, excused.ЗП-1 5, excused.ЗП-3 93, excused.ЗП-4 30, judged 3251",
    "step В13":
      "demanding 387, demandingBy.І-поле 15, demandingBy.І-поле: виклик 1, demandingBy.Б2 7, demandingBy.НВП (Ж3) 270, demandingBy.НТП (а) 7, demandingBy.НТП (б) 7, demandingBy.НТП: дія без run 8, demandingBy.НТП: немає run 10, demandingBy.одна поверхня 8, demandingBy.прив'язка 9, demandingBy.таблиця дій 45, excused.ЗП-3 5, judged 392",
    "step В14":
      "demanding 990, demandingBy.І-поле 22, demandingBy.І-поле: виклик 29, demandingBy.Б2 15, demandingBy.НВП (Ж3) 733, demandingBy.НТП (а) 20, demandingBy.НТП (б) 15, demandingBy.НТП: дія без run 18, demandingBy.НТП: немає run 5, demandingBy.одна поверхня 48, demandingBy.прив'язка 19, demandingBy.таблиця дій 66, excused.ЗП-2 5, excused.ЗП-3 11, judged 1006",
    "step В15":
      "demanding 252, demandingBy.І-поле 32, demandingBy.НВП (Ж3) 77, demandingBy.НТП: дія без run 34, demandingBy.НТП: немає run 11, demandingBy.одна поверхня 19, demandingBy.прив'язка 33, demandingBy.таблиця дій 46, excused.ЗП-3 12, excused.ЗП-4 81, judged 345",
    "step В16":
      "demanding 2055, demandingBy.І-поле 83, demandingBy.І-поле: виклик 13, demandingBy.Б2 30, demandingBy.НВП (Ж3) 1022, demandingBy.НТП (а) 40, demandingBy.НТП (б) 19, demandingBy.НТП: дія без run 28, demandingBy.НТП: немає run 144, demandingBy.одна поверхня 124, demandingBy.прив'язка 43, demandingBy.таблиця дій 509, excused.ЗП-1 2, excused.ЗП-2 11, excused.ЗП-3 90, excused.ЗП-4 5, judged 2163",
    "step В17":
      "demanding 566, demandingBy.І-поле 18, demandingBy.І-поле: виклик 15, demandingBy.Б2 14, demandingBy.НВП (Ж3) 390, demandingBy.НТП (а) 15, demandingBy.НТП (б) 13, demandingBy.НТП: дія без run 4, demandingBy.НТП: немає run 13, demandingBy.одна поверхня 24, demandingBy.прив'язка 6, demandingBy.таблиця дій 54, excused.ЗП-1 2, excused.ЗП-2 2, excused.ЗП-3 40, judged 610",
    "step В18":
      "demanding 3415, demandingBy.І-поле 180, demandingBy.І-поле: виклик 12, demandingBy.Б2 13, demandingBy.НВП (Ж3) 2100, demandingBy.НТП (а) 12, demandingBy.НТП (б) 12, demandingBy.НТП: дія без run 55, demandingBy.НТП: немає run 211, demandingBy.одна поверхня 115, demandingBy.прив'язка 58, demandingBy.таблиця дій 647, excused.ЗП-1 34, excused.ЗП-2 17, excused.ЗП-3 251, excused.ЗП-4 17, judged 3734",
    "step В19":
      "demanding 1206, demandingBy.І-поле 50, demandingBy.І-поле: виклик 2, demandingBy.НВП (Ж3) 792, demandingBy.НТП (а) 6, demandingBy.НТП (б) 6, demandingBy.НТП: дія без run 16, demandingBy.НТП: немає run 67, demandingBy.одна поверхня 54, demandingBy.прив'язка 18, demandingBy.таблиця дій 195, excused.ЗП-1 21, excused.ЗП-2 17, excused.ЗП-3 88, excused.ЗП-4 12, judged 1344",
    "step В20":
      "demanding 764, demandingBy.НВП (Ж3) 695, demandingBy.НТП: дія без run 36, demandingBy.прив'язка 33, excused.ЗП-4 5, judged 769",
    "step В21": "",
    "step В22":
      "demanding 3887, demandingBy.І-поле 90, demandingBy.І-поле: виклик 14, demandingBy.Б2 51, demandingBy.НВП (Ж3) 2100, demandingBy.НТП (а) 63, demandingBy.НТП (б) 6, demandingBy.НТП: дія без run 75, demandingBy.НТП: немає run 185, demandingBy.одна поверхня 384, demandingBy.прив'язка 93, demandingBy.таблиця дій 826, excused.ЗП-2 12, excused.ЗП-3 193, excused.ЗП-4 14, judged 4106",
    "step В23":
      "demanding 485, demandingBy.І-поле 3, demandingBy.І-поле: виклик 8, demandingBy.Б2 9, demandingBy.НВП (Ж3) 354, demandingBy.НТП (а) 9, demandingBy.НТП (б) 6, demandingBy.НТП: дія без run 4, demandingBy.НТП: немає run 5, demandingBy.одна поверхня 44, demandingBy.прив'язка 4, demandingBy.таблиця дій 39, excused.ЗП-3 10, excused.ЗП-4 8, judged 503",
    "step А1":
      "demanding 1271, demandingBy.І-поле 60, demandingBy.І-поле: виклик 3, demandingBy.Б2 14, demandingBy.НВП (Ж3) 816, demandingBy.НТП (а) 14, demandingBy.НТП: дія без run 11, demandingBy.НТП: немає run 60, demandingBy.одна поверхня 102, demandingBy.прив'язка 11, demandingBy.таблиця дій 180, excused.ЗП-5 14, judged 1285",
    "step А2":
      "demanding 126, demandingBy.І-поле 9, demandingBy.І-поле: виклик 18, demandingBy.НВП (Ж3) 72, demandingBy.НТП (б) 9, demandingBy.таблиця дій 18, excused.ЗП-3 9, excused.ЗП-4 36, judged 171",
    "step А3":
      "demanding 389, demandingBy.І-поле 28, demandingBy.І-поле: виклик 4, demandingBy.Б2 15, demandingBy.НВП (Ж3) 109, demandingBy.НТП (а) 22, demandingBy.НТП: дія без run 22, demandingBy.одна поверхня 64, demandingBy.прив'язка 22, demandingBy.таблиця дій 103, excused.ЗП-1 1, excused.ЗП-2 8, excused.ЗП-3 8, excused.ЗП-4 2, judged 408",
    "step В7.reread":
      "demanding 202, demandingBy.І-поле 15, demandingBy.І-поле: виклик 1, demandingBy.НВП (Ж3) 118, demandingBy.НТП: дія без run 4, demandingBy.НТП: немає run 15, demandingBy.прив'язка 4, demandingBy.таблиця дій 45, excused.ЗП-3 20, judged 222",
    "step В14.write":
      "demanding 569, demandingBy.І-поле 10, demandingBy.І-поле: виклик 14, demandingBy.Б2 3, demandingBy.НВП (Ж3) 462, demandingBy.НТП (а) 6, demandingBy.НТП (б) 5, demandingBy.НТП: дія без run 14, demandingBy.НТП: немає run 5, demandingBy.одна поверхня 6, demandingBy.прив'язка 14, demandingBy.таблиця дій 30, excused.ЗП-2 3, excused.ЗП-3 11, judged 583",
    "step В14.overwrite":
      "demanding 421, demandingBy.І-поле 12, demandingBy.І-поле: виклик 15, demandingBy.Б2 12, demandingBy.НВП (Ж3) 271, demandingBy.НТП (а) 14, demandingBy.НТП (б) 10, demandingBy.НТП: дія без run 4, demandingBy.одна поверхня 42, demandingBy.прив'язка 5, demandingBy.таблиця дій 36, excused.ЗП-2 2, judged 423",
    "step В7.inflight":
      "demanding 1061, demandingBy.І-поле 52, demandingBy.І-поле: виклик 2, demandingBy.Б2 5, demandingBy.НВП (Ж3) 736, demandingBy.НТП (а) 7, demandingBy.НТП (б) 7, demandingBy.НТП: дія без run 22, demandingBy.НТП: немає run 52, demandingBy.прив'язка 22, demandingBy.таблиця дій 156, excused.ЗП-2 2, excused.ЗП-3 107, judged 1170",
    "step В12.attempt":
      "demanding 1505, demandingBy.І-поле 10, demandingBy.І-поле: виклик 10, demandingBy.Б2 13, demandingBy.НВП (Ж3) 1257, demandingBy.НТП (а) 10, demandingBy.НТП (б) 7, demandingBy.НТП: дія без run 8, demandingBy.НТП: немає run 9, demandingBy.одна поверхня 55, demandingBy.прив'язка 39, demandingBy.таблиця дій 87, excused.ЗП-1 5, excused.ЗП-3 23, excused.ЗП-4 15, judged 1548",
    "step В12.server":
      "demanding 912, demandingBy.І-поле 46, demandingBy.І-поле: виклик 9, demandingBy.НВП (Ж3) 590, demandingBy.НТП: дія без run 15, demandingBy.НТП: немає run 46, demandingBy.одна поверхня 46, demandingBy.прив'язка 22, demandingBy.таблиця дій 138, excused.ЗП-4 15, judged 927",
    "step В12.replaced":
      "demanding 679, demandingBy.І-поле 7, demandingBy.І-поле: виклик 2, demandingBy.Б2 4, demandingBy.НВП (Ж3) 576, demandingBy.НТП (а) 1, demandingBy.НТП (б) 1, demandingBy.НТП: дія без run 4, demandingBy.НТП: немає run 4, demandingBy.одна поверхня 11, demandingBy.прив'язка 21, demandingBy.таблиця дій 48, excused.ЗП-1 5, excused.ЗП-3 13, excused.ЗП-4 7, judged 704",
    "step В12.inflight":
      "demanding 974, demandingBy.І-поле 52, demandingBy.І-поле: виклик 2, demandingBy.Б2 1, demandingBy.НВП (Ж3) 670, demandingBy.НТП (а) 1, demandingBy.НТП (б) 1, demandingBy.НТП: дія без run 12, demandingBy.НТП: немає run 52, demandingBy.прив'язка 27, demandingBy.таблиця дій 156, excused.ЗП-3 70, judged 1044",
    "step В15.purge":
      "demanding 108, demandingBy.І-поле 14, demandingBy.НВП (Ж3) 36, demandingBy.НТП: дія без run 16, demandingBy.НТП: немає run 6, demandingBy.прив'язка 16, demandingBy.таблиця дій 20, excused.ЗП-3 6, excused.ЗП-4 40, judged 154",
    "step В15.removed":
      "demanding 144, demandingBy.І-поле 18, demandingBy.НВП (Ж3) 41, demandingBy.НТП: дія без run 18, demandingBy.НТП: немає run 5, demandingBy.одна поверхня 19, demandingBy.прив'язка 17, demandingBy.таблиця дій 26, excused.ЗП-3 6, excused.ЗП-4 41, judged 191",
    "step В18.cancel":
      "demanding 410, demandingBy.Б2 6, demandingBy.НВП (Ж3) 356, demandingBy.НТП (а) 12, demandingBy.НТП (б) 12, demandingBy.одна поверхня 24, excused.ЗП-2 6, judged 416",
    "step В18.unknown":
      "demanding 308, demandingBy.І-поле: виклик 2, demandingBy.НВП (Ж3) 146, demandingBy.НТП: дія без run 5, demandingBy.НТП: немає run 31, demandingBy.одна поверхня 34, demandingBy.прив'язка 5, demandingBy.таблиця дій 85, excused.ЗП-3 38, excused.ЗП-4 8, judged 354",
    "step В20.none":
      "demanding 658, demandingBy.НВП (Ж3) 594, demandingBy.НТП: дія без run 31, demandingBy.прив'язка 33, judged 658",
    "step В20.now":
      "demanding 106, demandingBy.НВП (Ж3) 101, demandingBy.НТП: дія без run 5, excused.ЗП-4 5, judged 111",
    "step В21.cancel": "",
    "firedBy ЗП-1": "НТП (а) 18, НТП (б) 16",
    "firedBy ЗП-2": "Б2 165",
    "firedBy ЗП-3": "І-поле 332, І-поле: виклик 21",
    "firedBy ЗП-4": "прив'язка 30, таблиця дій 130",
    "firedBy ЗП-5": "НТП (б) 14",
    "cell one-field failed": "count 1111",
    "cell one-field conflict, server known": "count 2445",
    "cell one-field conflict, no server": "count 243",
    "cell one-field unknown": "count 618",
    "cell one-field erased": "count 49",
    "cell update failed": "count 693",
    "cell update conflict": "count 351",
    "cell update unknown": "count 105",
    "cell update erased": "count 37",
    "cell line failed": "",
    "cell line conflict": "",
    "cell line unknown": "",
    "cell line erased": "",
    "cell markDeletion failed": "",
    "cell markDeletion conflict": "",
    "cell markDeletion unknown": "",
    "cell markDeletion erased": "",
    "write equalToBase": "count 154",
    "write secondRuns": "count 10",
    "write inherited": "count 18",
    "write fieldsRefusals": "",
    "write journalFull": "count 88",
    "write localJudged": "count 93",
    "write localUnjudged": "count 22",
    "write proofAccepted": "count 1",
    "write proofRefused": "count 2",
    "write proofChained": "",
    "write rebasedLinks": "",
    "write unsureFree": "",
    "write freeReplace": "count 120",
    "write removedErasures": "count 1",
    "write settledOk": "update 351",
    "write placed": "",
    "write ownLeft": "",
    "write typeErrors": "",
    "write states":
      "acted 10612, before 1910, erased 2, live 2021, ok 7366, refused 1936",
  },
  "header steps with marks": {
    "write equalToBase": "count 20",
    "write secondRuns": "count 2",
    "write inherited": "count 1",
    "write fieldsRefusals": "",
    "write journalFull": "count 91",
    "write localJudged": "count 5",
    "write localUnjudged": "count 6",
    "write proofAccepted": "count 2",
    "write proofRefused": "count 3",
    "write proofChained": "",
    "write rebasedLinks": "",
    "write unsureFree": "",
    "write freeReplace": "count 32",
    "write removedErasures": "count 18",
    "write settledOk": "markDeletion 105, update 67",
    "write placed": "",
    "write ownLeft": "",
    "write typeErrors": "",
    "write states":
      "acted 2032, before 673, erased 47, live 1280, ok 1223, refused 593",
  },
  "steps with marks": {
    "step В1":
      "demanding 22, demandingBy.І-поле 2, demandingBy.І-поле: виклик 2, demandingBy.Б2 1, demandingBy.НТП (а) 2, demandingBy.одна поверхня 9, demandingBy.таблиця дій 6, excused.ЗП-2 1, judged 23",
    "step В2": "",
    "step В3":
      "demanding 214, demandingBy.І-поле 41, demandingBy.НТП: дія без run 2, demandingBy.НТП: немає run 41, demandingBy.одна поверхня 17, demandingBy.прив'язка 2, demandingBy.таблиця дій 111, excused.ЗП-3 5, excused.ЗП-4 12, judged 231",
    "step В4":
      "demanding 125, demandingBy.І-поле 15, demandingBy.І-поле: виклик 2, demandingBy.Б2 4, demandingBy.НТП (а) 6, demandingBy.НТП: дія без run 1, demandingBy.НТП: немає run 20, demandingBy.одна поверхня 28, demandingBy.прив'язка 1, demandingBy.таблиця дій 48, excused.ЗП-2 2, excused.ЗП-3 5, excused.ЗП-4 12, judged 144",
    "step В5":
      "demanding 80, demandingBy.І-поле 13, demandingBy.Б2 4, demandingBy.НТП (а) 5, demandingBy.НТП (б) 3, demandingBy.НТП: дія без run 2, demandingBy.одна поверхня 12, demandingBy.прив'язка 2, demandingBy.таблиця дій 39, excused.ЗП-2 1, judged 81",
    "step В6":
      "demanding 13, demandingBy.І-поле: виклик 2, demandingBy.Б2 1, demandingBy.НТП (а) 3, demandingBy.НТП (б) 2, demandingBy.одна поверхня 5, excused.ЗП-2 2, judged 15",
    "step В7": "",
    "step В8": "",
    "step В9":
      "demanding 10, demandingBy.НТП: дія без run 5, demandingBy.прив'язка 5, judged 10",
    "step В10":
      "demanding 42, demandingBy.НТП: дія без run 21, demandingBy.прив'язка 21, judged 42",
    "step В11": "",
    "step В12": "",
    "step В13":
      "demanding 2, demandingBy.НТП: дія без run 1, demandingBy.прив'язка 1, judged 2",
    "step В14":
      "demanding 13, demandingBy.І-поле: виклик 2, demandingBy.Б2 1, demandingBy.НТП (а) 3, demandingBy.НТП (б) 2, demandingBy.одна поверхня 5, excused.ЗП-2 2, judged 15",
    "step В15":
      "demanding 31, demandingBy.І-поле 7, demandingBy.НТП: немає run 10, demandingBy.одна поверхня 4, demandingBy.таблиця дій 10, excused.ЗП-3 3, excused.ЗП-4 20, judged 54",
    "step В16": "",
    "step В17": "",
    "step В18":
      "demanding 25, demandingBy.І-поле 5, demandingBy.НТП: дія без run 3, demandingBy.НТП: немає run 5, demandingBy.прив'язка 3, demandingBy.таблиця дій 9, excused.ЗП-3 5, excused.ЗП-4 6, judged 36",
    "step В19":
      "demanding 23, demandingBy.І-поле 5, demandingBy.НТП: дія без run 2, demandingBy.НТП: немає run 5, demandingBy.прив'язка 2, demandingBy.таблиця дій 9, excused.ЗП-3 5, excused.ЗП-4 6, judged 34",
    "step В20":
      "demanding 6, demandingBy.НТП: дія без run 3, demandingBy.прив'язка 3, judged 6",
    "step В21": "",
    "step В22":
      "demanding 23, demandingBy.Б2 1, demandingBy.НТП (а) 1, demandingBy.НТП: немає run 5, demandingBy.одна поверхня 7, demandingBy.таблиця дій 9, excused.ЗП-3 5, excused.ЗП-4 6, judged 34",
    "step В23": "",
    "step А1": "",
    "step А2": "",
    "step А3": "",
    "step В7.reread": "",
    "step В14.write":
      "demanding 13, demandingBy.І-поле: виклик 2, demandingBy.Б2 1, demandingBy.НТП (а) 3, demandingBy.НТП (б) 2, demandingBy.одна поверхня 5, excused.ЗП-2 2, judged 15",
    "step В14.overwrite": "",
    "step В7.inflight": "",
    "step В12.attempt": "",
    "step В12.server": "",
    "step В12.replaced": "",
    "step В12.inflight": "",
    "step В15.purge":
      "demanding 9, demandingBy.І-поле 3, demandingBy.НТП: немає run 3, demandingBy.таблиця дій 3, excused.ЗП-4 6, judged 15",
    "step В15.removed":
      "demanding 22, demandingBy.І-поле 4, demandingBy.НТП: немає run 7, demandingBy.одна поверхня 4, demandingBy.таблиця дій 7, excused.ЗП-3 3, excused.ЗП-4 14, judged 39",
    "step В18.cancel": "",
    "step В18.unknown": "",
    "step В20.none":
      "demanding 6, demandingBy.НТП: дія без run 3, demandingBy.прив'язка 3, judged 6",
    "step В20.now": "",
    "step В21.cancel": "",
    "firedBy ЗП-1": "",
    "firedBy ЗП-2": "Б2 17",
    "firedBy ЗП-3": "І-поле 15",
    "firedBy ЗП-4": "таблиця дій 238",
    "firedBy ЗП-5": "",
    "cell one-field failed": "count 6",
    "cell one-field conflict, server known": "count 90",
    "cell one-field conflict, no server": "count 57",
    "cell one-field unknown": "count 39",
    "cell one-field erased": "count 12",
    "cell update failed": "",
    "cell update conflict": "count 39",
    "cell update unknown": "count 9",
    "cell update erased": "",
    "cell line failed": "",
    "cell line conflict": "count 102",
    "cell line unknown": "",
    "cell line erased": "count 5",
    "cell markDeletion failed": "count 306",
    "cell markDeletion conflict": "count 387",
    "cell markDeletion unknown": "count 312",
    "cell markDeletion erased": "count 105",
  },
}
