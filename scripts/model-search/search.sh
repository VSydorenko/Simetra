#!/usr/bin/env bash
# Пошук в одному файлі властивостей для `.github/workflows/model-search.yml`.
#
#   PROJECT=unit FILE=<файл пакета simetra> NAME=<рядок матриці> INDEX=<n> TOTAL=<m> \
#   LIMIT_SECONDS=<межа> CORE_MODEL_FINDINGS=<тека> scripts/model-search/search.sh
#
# Час обмежує `timeout` тут, а не `timeout-minutes`: межа GitHub убила б і
# скрипт, тож обрив не відрізнявся б від червоного тесту. Вихід кожного рядка
# матриці — файл `<INDEX>.outcome`: рядок, `green`, `red` чи `interrupted`,
# скільки рядків у матриці. Без файлу job не дійшов до пошуку чи обірваний цілком.
set -euo pipefail
mkdir -p "$CORE_MODEL_FINDINGS"
code=0
SECONDS=0
# Межу знають і властивості: кожна спиняється сама, у своїй частці часу.
CORE_MODEL_LIMIT_SECONDS=$LIMIT_SECONDS timeout --kill-after=60 "$LIMIT_SECONDS" \
  pnpm --filter simetra exec vitest run --project "$PROJECT" "$FILE" || code=$?
# За часом, а не за кодом: 137 дає і `--kill-after`, і нестача пам'яті.
if [ "$code" -eq 0 ]; then
  outcome=green
elif [ "$SECONDS" -ge "$LIMIT_SECONDS" ]; then
  outcome=interrupted
else
  outcome=red
fi
printf '%s\t%s\t%s\n' "$NAME" "$outcome" "$TOTAL" > "$CORE_MODEL_FINDINGS/$INDEX.outcome"
echo "model-search: $NAME: $outcome (${SECONDS}s, limit ${LIMIT_SECONDS}s)"
exit "$code"
