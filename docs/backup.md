# Что хранится вне git и как это сохраняется

Здесь зафиксировано, какие данные экземпляра ассистента где живут и что нужно, чтобы поднять его на новом сервере. Сам бэкап (расписание, куда и чем отправлять) настраивается отдельно: скрипт собирает всё нужное в один каталог, а забирать этот каталог может любой инструмент.

Пути даны для сервера, настроенного по README.md.

## Что уже сохранено без бэкапа

| Данные                                                                               | Где живут                 | Чем сохраняются                                                                  |
| ------------------------------------------------------------------------------------ | ------------------------- | -------------------------------------------------------------------------------- |
| Код шлюза, промпты, тексты шлюза, общие скиллы, скрипты                              | `/opt/assistant`          | репозиторий ассистента на GitHub, ветка `dev`                                    |
| Память, справочник, журнал, карточки проектов, правила выбора моделей, личные скиллы | `/var/lib/assistant/home` | приватный репозиторий из `HOME_REPO`; шлюз коммитит и пушит сам раз в пять минут |
| Код и тексты проектов                                                                | `/srv/workspace/<проект>` | репозитории проектов на GitHub; исполнитель не оставляет незапушенной работы     |
| Задачи и расписание                                                                  | Linear                    | сам сервис; у шлюза только кэш                                                   |
| События календаря и прочие данные подключённых инструментов                          | сами сервисы              | сами сервисы                                                                     |

У дополнительного [контура](../README.md#контуры) `N` домашний репозиторий лежит в `/var/lib/assistant/realms/N/home` и пушится в его `HOME_REPO`, а проекты — в `/srv/realms/N/workspace`.

## Что нужно бэкапить

| Данные                            | Где живут                                       | Зачем нужны при восстановлении                                                                                                                    |
| --------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Настройки и секреты               | `/opt/assistant/.env`                           | без них экземпляр не запустится; копию стоит держать и в менеджере паролей                                                                        |
| База состояния                    | `/var/lib/assistant/state/assistant.db`         | привязки тем Telegram к сессиям, токены приложений Linear и кэш задач контуров, токены медиатек Apple Music контуров, последние показания лимитов |
| Ключ MusicKit                     | путь из `APPLE_MUSIC_KEY_FILE`                  | Apple отдаёт файл ключа один раз; копию стоит держать и в менеджере паролей                                                                       |
| Расшифровки сессий ассистента     | `/var/lib/assistant/claude-assistant/projects/` | продолжение и ветки открытых сессий ассистента                                                                                                    |
| Расшифровки сессий исполнителей   | `/home/executor/.claude/projects/`              | продолжение и ветки открытых сессий в проектах                                                                                                    |
| Файлы проектов, которых нет в git | `/srv/workspace/`                               | книги, медиа, входящие (`inbox/`), а также работа, которую по какой-то причине не запушили                                                        |
| Домашний репозиторий              | `/var/lib/assistant/home`                       | вторая копия; единственная, если `HOME_REPO` не задан                                                                                             |
| Настройки контуров                | `/opt/assistant/.env.<номер>`                   | аккаунты и токены дополнительных контуров                                                                                                         |
| Данные контуров                   | `/var/lib/assistant/realms/`, `/srv/realms/`    | то же, что выше, для каждого дополнительного контура                                                                                              |

Без базы состояния и расшифровок экземпляр всё равно поднимется: задачи вернутся из Linear, память — из домашнего репозитория. Потеряются только открытые сессии: их темы в Telegram останутся, но разговор в каждой начнётся заново.

Не бэкапятся профили Chromium и данные клиента Bitwarden (`/var/lib/assistant/state/browser/`, `/var/lib/assistant/state/bitwarden/`, `/home/executor/.claude/browser/`): на новом сервере ассистент войдёт на сайты заново паролями из хранилища, а сайт с кодом подтверждения спросит код ещё раз. Программы браузеров (`/opt/assistant/.tools/`) ставит `scripts/tools.sh`, см. [browser.md](browser.md).

## Как собрать данные

```bash
sudo /opt/assistant/scripts/ctl backup /var/backups/assistant
```

Скрипт `scripts/backup-export.sh` складывает всё из второй таблицы в указанный каталог (по умолчанию `/var/backups/assistant`):

| В каталоге               | Что это                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `env`                    | копия `.env`                                                                                         |
| `musickit.p8`            | ключ MusicKit, если Apple Music настроен                                                             |
| `assistant.db`           | согласованная копия базы, снятая средствами SQLite при работающем шлюзе                              |
| `home/`                  | домашний репозиторий вместе с `.git`                                                                 |
| `transcripts-assistant/` | расшифровки сессий ассистента                                                                        |
| `transcripts-executor/`  | расшифровки сессий исполнителей                                                                      |
| `workspace/`             | папки проектов без того, что восстанавливается из репозитория (`node_modules`, каталоги сборки)      |
| `realms/<номер>/`        | то же для дополнительного контура: `env`, `home/`, расшифровки и `workspace/`; база у контуров общая |

Каталог содержит секреты и личные данные: права на него `0700`, а при отправке за пределы сервера его нужно шифровать.

## Как восстановить на новом сервере

1. Подготовьте сервер и установите ассистента по README.md до шага с заполнением `.env`.
2. Верните настройки: скопируйте `env` из бэкапа в `/opt/assistant/.env`, владелец `assistant`, права `600`. Если в бэкапе есть `musickit.p8`, верните его туда, куда указывает `APPLE_MUSIC_KEY_FILE`, с теми же владельцем и правами: `sudo install -o assistant -g assistant -m 600 /var/backups/assistant/musickit.p8 /var/lib/assistant/musickit.p8`.
3. Верните данные, пока шлюз остановлен:
   ```bash
   sudo rsync -a /var/backups/assistant/home/ /var/lib/assistant/home/
   sudo install -d -o assistant -g assistant -m 0700 /var/lib/assistant/state
   sudo cp /var/backups/assistant/assistant.db /var/lib/assistant/state/assistant.db
   sudo rsync -a /var/backups/assistant/transcripts-assistant/ /var/lib/assistant/claude-assistant/projects/
   sudo rsync -a /var/backups/assistant/transcripts-executor/ /home/executor/.claude/projects/
   sudo rsync -a /var/backups/assistant/workspace/ /srv/workspace/
   sudo chown -R assistant:assistant /var/lib/assistant
   sudo chown -R executor:executor /home/executor/.claude
   sudo chown -R executor:workspace /srv/workspace
   ```
4. Верните дополнительные контуры, если они были, тоже при остановленном шлюзе. Для каждого номера из `realms/`:
   ```bash
   n=2
   sudo install -o assistant -g assistant -m 600 /var/backups/assistant/realms/$n/env /opt/assistant/.env.$n
   sudo install -d -o assistant -g workspace -m 2775 /srv/realms/$n
   sudo rsync -a --mkpath /var/backups/assistant/realms/$n/home/ /var/lib/assistant/realms/$n/home/
   sudo rsync -a --mkpath /var/backups/assistant/realms/$n/transcripts-assistant/ /var/lib/assistant/realms/$n/claude-assistant/projects/
   sudo rsync -a --mkpath /var/backups/assistant/realms/$n/transcripts-executor/ /srv/realms/$n/claude-executor/projects/
   sudo rsync -a /var/backups/assistant/realms/$n/workspace/ /srv/realms/$n/workspace/
   sudo chown -R assistant:assistant /var/lib/assistant/realms
   sudo chown -R executor:workspace /srv/realms/$n/workspace /srv/realms/$n/claude-executor
   ```
5. Проверьте и запустите: `sudo /opt/assistant/scripts/ctl doctor`, затем `sudo /opt/assistant/scripts/ctl start`.

Если бэкапа нет, шаги 3 и 4 пропускаются: домашний репозиторий шлюз склонирует сам из `HOME_REPO`, проекты шлюз склонирует по адресам из карточек при первом запуске исполнителя в каждом из них, а задачи придут из Linear. Файлы контуров тогда заводятся заново.
