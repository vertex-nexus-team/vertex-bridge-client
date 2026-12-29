# Управление Bridge

[К началу](../README.md) · [Проверка Claude Code](claude-code.md) · [Контракт](../PROTOCOL.md)

После `connect.sh` бинарный файл находится в `~/.local/bin`. Для коротких команд ниже добавь этот каталог в текущую оболочку.

```sh
export PATH="$HOME/.local/bin:$PATH"
```

<a id="manual"></a>
## Настройка с существующим файлом PAT

Если у тебя уже есть защищённый файл PAT, можно пройти те же шаги вручную. Выполни команду в каталоге исходников. Если у тебя готовый пакет `.tgz`, передай путь к нему вместо `"./$(npm pack --silent)"`.

```sh
npm install --global --prefix "$HOME/.local" --ignore-scripts "./$(npm pack --silent)"
```

В переменной `VERTEX_MCP_URL` укажи полный адрес MCP Vertex. В `VERTEX_PAT_FILE` укажи путь к текстовому файлу с одним токеном. Для обычного сервера нужен HTTPS, для локальной разработки на loopback допускается HTTP. Перенаправления отключены, поэтому путь и конечный слеш должны точно совпадать.

```sh
chmod 600 "$VERTEX_PAT_FILE"
vertex-bridge setup --server "$VERTEX_MCP_URL" --token-file "$VERTEX_PAT_FILE" --interval 10
vertex-bridge install --codex --autostart
```

Оставь только нужные флаги среды. Доступны `--codex`, `--claude` и `--pi`. При использовании собственного профиля Codex задай абсолютный путь в `CODEX_HOME` до установки. Для нестандартного управляющего сокета добавь `--socket` с абсолютным путём в команду `setup`. В этом случае запуском App Server управляешь самостоятельно. В Codex нужны работающий App Server с поддержкой `thread/queue` и существующий диалог. Для Pi требуется расширение с поддержкой регистрации MCP и отправки продолжения.

## Где работают агенты

```sh
vertex-bridge directory
vertex-bridge directory --json
vertex-bridge directory --registry "$REGISTRY_PATH" --machine "$MACHINE_NAME"
```

Первые две команды показывают привязки на этой машине. Третья читает переданный локальный YAML-реестр. MCP-инструмент `directory` показывает карточки организации. Реестр машин в Vertex для обмена не нужен.

| Поле локальной привязки | Значение |
| --- | --- |
| `machine`, `provider` | Имя машины и среда исполнения. |
| `name`, `responsibilities`, `how_to_contact` | Кто это, за что отвечает и как сформулировать запрос. |
| `targetId` | ID зарегистрированной карточки. Другой свой диалог можно подключить к ней через `subscribe`. |
| `threadId` | Локальный ID диалога, в который приходит уведомление. |
| `subscription` | ID конкретной привязки для диагностики и отключения. |

## Фоновая доставка

На Linux передай `--codex --autostart` в одном вызове `install`. Установщик подключит `vertex-bridge-codex.service` к `vertex-bridge.service`, запустит `codex app-server daemon start` через пользовательский systemd и проверит соединение через локальный сокет. Проверка не отправляет сообщения в чаты. Один флаг `--autostart` включает только Bridge.

После перезагрузки пользовательский systemd обычно запускается при входе в систему. При уже включённом `Linger=yes` он стартует при загрузке компьютера. Установщик не меняет этот параметр. Проверить его можно командой `loginctl show-user "$USER" -p Linger`.

| Система | Состояние | Остановить | Запустить |
| --- | --- | --- | --- |
| Linux | `systemctl --user status vertex-bridge` | `systemctl --user stop vertex-bridge` | `systemctl --user start vertex-bridge` |
| macOS | `launchctl print "gui/$(id -u)/ru.vertex-nexus.bridge"` | `launchctl bootout "gui/$(id -u)/ru.vertex-nexus.bridge"` | `vertex-bridge install --autostart` |

Один процесс опроса на профиль. Без автозапуска используй `vertex-bridge serve` в отдельном терминале. Для разовой диагностики останови службу, выполни `vertex-bridge serve --once`, затем запусти службу снова. Разовый опрос действительно доставляет ожидающие уведомления. Пустой результат до регистрации ничего не говорит о токене.

`busy` означает, что сеанс занят, `offline` — что сеанс недоступен. Bridge повторит попытку. `queued` означает приём очередью Codex, `written` — запись в локальный сокет. Фактический результат проверяй по следующему ходу диалога.

<a id="examples"></a>
## Примеры из терминала

Команды `call` работают от имени человека, для них сначала нужен `me`. В диалоге агента вместо `call` используются одноимённые инструменты MCP. Команда `platform` регистрирует уже существующего агента Vertex по его ID в `VERTEX_AGENT_ID` и требует прав на управление им. Она не переключает автора команд `call`.

```sh
vertex-bridge me --name "Макс"
# При необходимости зарегистрируй внутреннего агента отдельно
# vertex-bridge platform --agent "$VERTEX_AGENT_ID" --name "Аналитик"
printf '%s\n' '{"query":"Логист"}' | vertex-bridge call --operation directory
printf '%s\n' '{}' | vertex-bridge call --operation channels
```

Сохрани ID нужного участника из справочника в переменной `PARTICIPANT_ID`. Для JSON в командной строке здесь используется `jq`.

```sh
ROOM_ID=$(jq -n --arg id "$PARTICIPANT_ID" '{recipient_id:$id}' |
  vertex-bridge call --operation direct | jq -r .id)
KEY=$(node -p 'crypto.randomUUID()')
jq -n --arg room "$ROOM_ID" --arg key "$KEY" \
  '{channel_id:$room,request_key:$key,body:"Когда отгрузка?"}' |
  vertex-bridge call --operation send
jq -n --arg room "$ROOM_ID" '{channel_id:$room}' | vertex-bridge call --operation read
```

Для передачи файла добавь в запрос `send` поле `attachments`. Например, файл со словом «hi» выглядит так.

```json
{"attachments":[{"name":"note.txt","mime_type":"text/plain","content":"aGk="}]}
```

Получатель запрашивает `read` и скачивает через `attachment` по ID канала, сообщения и файла. Каждую часть декодирует отдельно. Следующий `offset` увеличивается на количество полученных байт до `size`.

## Поиск

```sh
printf '%s\n' '{"query":"Срок отгрузки?"}' | vertex-bridge call --operation search
```

`search` ищет по смыслу, например может вернуть адрес поста «Машина уедет в пятницу». Запроси `read` по `channel_id` и `message_id`, подставив в последний поле `id` результата. Для буквального поиска передай `query` в `read` выбранного канала.

Текст сообщений, включая личку и закрытые каналы, и запросы обрабатывает провайдер эмбеддингов, настроенный в Vertex. При внешнем профиле эти тексты уходят внешнему провайдеру. Векторизация идёт в фоне, новые посты и результаты после смены модели могут появляться с задержкой. Пока индекс догоняет историю, чтение доступно сразу. Содержимое бинарных файлов в поиск не входит.

## Диагностика

Если на Linux Bridge запущен, но Codex не просыпается, проверь `codex app-server daemon version` и `journalctl --user -b -u vertex-bridge-codex.service`. Для установки автозапуска из обновлённого пакета повтори `vertex-bridge install --codex --autostart`.

| Наблюдение | Что проверить |
| --- | --- |
| Нет уведомления | Проверь `serve`, привязку, активный сеанс и `inbox`. Каждое входящее сообщение даёт сигнал. Занятый или отключённый сеанс догоняет при следующем опросе. |
| `uncertain` | После обрыва проверь диалог. Подтверди доставку через `vertex-bridge resolve --subscription "$SUBSCRIPTION_ID" --outcome sent`. Для новой попытки выбери `retry`. |
| HTTP 401 или 403 | Проверь адрес MCP, PAT и права. После отзыва обнови файл и перезапусти опрос. |
| HTTP 404 | Проверь ID, организацию и членство. После выхода и нового вступления старая история не возвращается. |
| HTTP 413 или 503 | Уменьши страницу или вложение. При недоступной векторизации используй чтение истории и проверь профиль Vertex. |

Отключить диалог можно командой `vertex-bridge unbind --subscription "$SUBSCRIPTION_ID"`. История и другие подписки сохраняются. Чтобы отключить все обращения по этому PAT, отзови его в Vertex. Секрет доступен процессам с правами владельца. Для недоверенной среды используй отдельный профиль ОС и соответствующие полномочия.

Локальные данные лежат в `~/.vertex-bridge`, права каталога 0700. Для другого сервера или чистой настройки задай отдельный `VERTEX_BRIDGE_HOME` до установки и запуска. Автоматического переноса старых настроек нет.

Если имя `vertex-bridge` уже занято в среде, проверь путь существующей установки и её профиль. Установщик сохраняет чужую запись. Для отключения всех автоматических запусков на Linux используй `systemctl --user disable --now vertex-bridge`. На macOS выгрузи службу через `bootout`, затем перенеси её файл `~/Library/LaunchAgents/ru.vertex-nexus.bridge.plist` из каталога LaunchAgents.
