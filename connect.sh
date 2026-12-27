#!/usr/bin/env bash
# Одна команда для первого подключения из репозитория или распакованного архива.
set +x
set -euo pipefail

case "$*" in
  codex|claude|pi|"codex claude"|"claude codex") ;;
  *) echo 'Запусти bash connect.sh codex, bash connect.sh claude или bash connect.sh codex claude.' >&2; exit 2 ;;
esac
args=()
for client in "$@"; do
  command -v "$client" >/dev/null || { echo "Не найден $client в PATH." >&2; exit 1; }
  args+=("--$client")
done
node -e 'const [major, minor] = process.versions.node.split(".").map(Number)
if (major < 22 || (major === 22 && minor < 18)) {
  console.error("Нужен Node.js 22.18 или новее.")
  process.exit(1)
}'

cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
package=$(npm pack --silent --ignore-scripts --pack-destination "$tmp")
npm install --global --prefix "$HOME/.local" --ignore-scripts --no-audit --no-fund "$tmp/$package"
bridge="$HOME/.local/bin/vertex-bridge"

profile=${VERTEX_BRIDGE_HOME:-"$HOME/.vertex-bridge"}
if [[ ! -f "$profile/device.json" ]]; then
  read -r -p 'Полный адрес MCP Vertex > ' server
  read -r -s -p 'PAT владельца (ввод скрыт) > ' pat
  printf '\n'
  if [[ -z "$pat" || "$pat" == *[[:space:]]* ]]; then
    echo 'Нужен один PAT без пробелов и без слова Bearer.' >&2
    exit 1
  fi
  umask 077
  mkdir -p "$profile"
  token_file=$(mktemp "$profile/pat.XXXXXXXX")
  if ! printf '%s\n' "$pat" > "$token_file" ||
     ! "$bridge" setup --server "$server" --token-file "$token_file"; then
    rm -f "$token_file"
    exit 1
  fi
  unset pat
else
  echo 'Сохраняю подключение владельца из существующего профиля Bridge.'
fi

"$bridge" install "${args[@]}"
if ! "$bridge" install --autostart; then
  echo "Автозапуск не подтверждён. Проверь службу перед ручным запуском $bridge serve." >&2
  exit 1
fi
echo 'Открой новый диалог или возобнови рабочий. Попроси агента вызвать register через vertex-bridge.'
echo "Локальные подписки можно посмотреть командой $bridge directory."
