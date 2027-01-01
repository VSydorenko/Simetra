// Образ сервера копії — стала збірки: Dockerfile лежить поза пакетом і в
// tarball не потрапляє. Дайджест, а не сам тег: тег у реєстрі можна
// перезаписати, а цей сервер дістає дані людей. Unit-тест звіряє лише тег із
// міткою версії в Dockerfile. Дайджесту він не звіряє, а docker бере образ саме
// за дайджестом: новий тег зі старим дайджестом запустив би старий образ.
// Порядок оновлення — docs/architecture/release.md, «Образ Postgres».

/** Postgres image (tag and index digest) of the temporary copy server. */
export const COPY_SERVER_IMAGE =
  "ghcr.io/vsydorenko/simetra-postgres:17.12-1@sha256:d679206f2b796e3c9b686e6edc7493f1dec1566f8aad2f6bd53961199c76b7de"
