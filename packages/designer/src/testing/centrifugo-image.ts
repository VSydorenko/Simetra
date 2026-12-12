// Пін образу Centrifugo стенда сигналів — стала збірки (спека тестового входу §2): файл піну
// `docker/centrifugo-image.txt` лежить поза пакетом і в tarball не потрапляє.
// Розбіжність зі спільним піном ловить unit-тест designer.

/** Centrifugo image (tag and digest) the signal stand runs. */
export const CENTRIFUGO_IMAGE =
  "centrifugo/centrifugo:v6.10.2@sha256:34b84f823515927266ce3abfb840fd9e0acabb58805e7e896f5de731217a627d"
