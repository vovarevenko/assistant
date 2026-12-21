# Cloudflare и браузер ассистента: исследование (21.12.2026)

Вопрос: можно ли бесплатно научить Chromium ассистента проходить проверку Cloudflare («Один момент…», HTTP 403). Сервер — дата-центр Hetzner (AS24940, Финляндия), 3,7 ГБ RAM, без sudo. Ветка исследовательская, в `dev` не сливается.

## Ответ

**tkt.ge проходит, и почти бесплатно.** Там не настоящая проверка, а правило по User-Agent: Cloudflare останавливает всё, в чём есть `HeadlessChrome`. Headless shell с обычным User-Agent получает главную страницу tkt.ge сразу, с кодом 200, ничего не нажимая.

В боевой обёртке подмена UA уже написана (`userAgent()` в `src/browser/chromium.ts`), но не срабатывает: `load.resolve('playwright-core/browsers.json')` бросает `ERR_PACKAGE_PATH_NOT_EXPORTED`, потому что `exports` пакета не открывает этот файл. Функция молча возвращает `undefined`, и браузер уходит со своим `HeadlessChrome/160…`. Это видно и в боевом Chromium исполнителя: `navigator.userAgent` содержит `HeadlessChrome`, а `navigator.webdriver === true`. Исправление в одну строку: читать `join(dirname(load.resolve('playwright-core/package.json')), 'browsers.json')`, файл `package.json` пакет экспортирует. Проверено на сервере: так возвращается `160.0.8195.19`.

**Настоящий managed challenge** (страница с галочкой «Подтвердите, что вы человек», проверено на scrapingcourse.com) Chromium не проходит ни в одном варианте. Проходит только Camoufox (Firefox с подменой отпечатка), причём после одного клика по галочке.

## Что проверено

Сайты:
- `tkt.ge` — правило по UA;
- `nowsecure.nl` — то же правило по UA; виджет Turnstile на странице работает с тестовым ключом и пропускает всех, поэтому как проверка Turnstile он ничего не показывает;
- `www.scrapingcourse.com/cloudflare-challenge` — настоящий managed challenge с интерактивной галочкой.

Каждый прогон начинался с нового профиля, на каждый сайт давалось 40–45 с. С меткой «клик» скрипт через 10 с нажимал на галочку Turnstile мышью, как это сделал бы агент.

| Вариант                                                                                      | tkt.ge  | nowsecure.nl (страница) | scrapingcourse (managed)                                     |
| -------------------------------------------------------------------------------------------- | ------- | ----------------------- | ------------------------------------------------------------ |
| headless shell как сейчас в бою (`HeadlessChrome`, webdriver)                                 | 403     | 403                     | 403                                                          |
| headless shell + только обычный UA                                                           | **200** | —                       | —                                                            |
| headless shell + только `navigator.webdriver=false` (`--disable-blink-features=AutomationControlled`, без `--enable-automation`) | 403     | —                       | —                                                            |
| headless shell + UA + webdriver + язык + окно 1920×1080                                      | **200** | **200**                 | 403, клик не помогает                                        |
| полный Chromium, `--headless=new`, те же настройки                                           | **200** | **200**                 | 403, клик не помогает                                        |
| полный Chromium, `--headless=new` без подмены UA                                             | 403     | 403                     | 403                                                          |
| полный Chromium с окном под Xvfb                                                             | **200** | **200**                 | 403, клик не помогает                                        |
| patchright 1.66 + Google Chrome 159, headless                                                | 403 (UA `HeadlessChrome`) | —     | 403                                                          |
| patchright 1.66 + Google Chrome 159 с окном под Xvfb                                         | **200** | —                       | 403: клик засчитан («Verifying…»), затем новый challenge     |
| Camoufox 159 (Python), headless, без клика                                                   | —       | **200**                 | 403                                                          |
| Camoufox 159 (Python), headless, клик                                                        | **200** | —                       | **пройден 3 из 3**, около 13 с                               |
| Camoufox 159 (Python) с окном под Xvfb, клик                                                 | **200** | —                       | **пройден**                                                  |
| Camoufox из Node, `playwright-core` 1.62 + отпечаток от Python, клик                          | **200** | —                       | **пройден 2 из 2**                                           |
| Camoufox из Node без отпечатка (с настройками по умолчанию)                                  | **200** | —                       | 403                                                          |
| Camoufox из Node, `playwright-core` 1.67 (наша версия)                                       | не работает: `evaluate`/`title` падают, протокол Juggler не совпадает | | |

На scrapingcourse Chromium клик засчитывает: появляется «Verifying you are human», затем Cloudflare выдаёт новый challenge с другим Ray ID, то есть отклоняет проверку. Вероятные признаки: программный WebGL (SwiftShader) и отпечаток Chromium под CDP. Camoufox с того же IP проходит, значит **IP дата-центра здесь не главный барьер**: на этих сайтах решает отпечаток браузера. На сайтах с более строгими правилами IP Hetzner может решить дело сам по себе; без прокси это не проверить.

## Память (PSS на главной tkt.ge)

| Браузер                          | PSS          |
| -------------------------------- | ------------ |
| headless shell (как сейчас)      | около 0,5 ГБ |
| полный Chromium, new headless    | не мерил; сумма RSS 1,3 ГБ против 0,77 ГБ у headless shell |
| Camoufox headless                | около 1,2 ГБ |

На диске: полный Chromium 430 МБ, Google Chrome 460 МБ, Camoufox с моделями отпечатков около 2,6 ГБ.

## Что нужно, чтобы встроить

**1. Чинить UA (решает tkt.ge и подобные сайты).** Правка `userAgent()` в `src/browser/chromium.ts` и тест на неё. Заодно можно убрать `navigator.webdriver`: `ignoreDefaultArgs: ['--enable-automation']` и `--disable-blink-features=AutomationControlled`. Для tkt.ge этого не нужно, но это дешёвый признак меньше. Памяти и sudo не требует. Работы на час.

**2. Camoufox как второй, «упрямый» браузер (для сайтов с managed challenge).** Работы на несколько дней:
- Отдельный сервер MCP `camoufox` на Playwright MCP той версии, у которой `playwright-core` совпадает с протоколом Juggler сборки Camoufox. Сейчас это 1.62, а у нас 1.67: версии придётся закреплять парой и обновлять вместе.
- Отпечаток генерирует Python-пакет `camoufox` (`launch_options`). Вариантов два: сгенерировать один раз при установке и хранить JSON рядом с профилем (постоянный профиль и так требует постоянного отпечатка), или держать на сервере Python-окружение (`uv`, около 250 МБ).
- Системные библиотеки GTK3 и Pango. Без sudo их можно распаковать из `.deb` (`apt-get download` + `dpkg-deb -x`), как в этом эксперименте; правильнее поставить:

  ```bash
  sudo /usr/bin/apt-get install -y libgtk-3-0t64 libpangocairo-1.0-0 libpangoft2-1.0-0 libglycin-2-0 libdbus-glib-1-2 libxtst6
  ```

- Песочница bwrap та же, что у Chromium. Внутренняя песочница Firefox в коробке не поднимается (`unshare(CLONE_NEWPID): EPERM`) и работает без неё — как и Chromium сейчас.
- Галочку агенту нужно уметь нажать. Turnstile лежит в чужом iframe внутри закрытого shadow root, и в снимке доступности Playwright MCP его может не быть. Нужен клик по координатам (`--caps=vision` у Playwright MCP) или инструкция «нажми на галочку на скриншоте». Это не решатель капчи: агент жмёт то же, что нажал бы человек.
- Память: около 1,2 ГБ на время работы, против 0,5 ГБ у Chromium. Укладывается только в правило «один браузер за раз» — общий замок с Chromium.
- Безопасность: Camoufox — сторонняя сборка Firefox от небольшого проекта (с 2026 года называется Camoucat). Он получает те же права, что Chromium (коробка bwrap, сеть наружу), но обновления безопасности Firefox приходят в него с задержкой и через чужие руки. Загрузку нужно закрепить по версии и хешу, как Lightpanda в `scripts/tools.sh`.

**3. Xvfb (оконный режим).** Без sudo запустить можно: `xvfb` и зависимости распаковываются из `.deb`, а `xkbcomp` подкладывается в `/usr/bin` через overlay bwrap. Но для Chromium оконный режим ничего не дал, для Camoufox тоже не понадобился. Если всё же понадобится:

```bash
sudo /usr/bin/apt-get install -y xvfb
```

**Не пробовал:** rebrowser-patches. Его основная правка (утечка `Runtime.enable`) уже есть в patchright, а patchright managed challenge не прошёл. playwright-extra/stealth заброшен и подменяет признаки, которые Cloudflare давно проверяет иначе.

## Скрипты

- `probe.mjs` — варианты Chromium (`shell`, `shell-ua`, `shell-wd`, `shell-stealth`, `new`, `new-plain`, `headed`, `patchright`) на списке сайтов. Переменные: `CORE` (пакет `playwright-core` или `patchright-core`), `EXE` (свой бинарник), `CLICK=1` (нажать галочку).
- `click.mjs` — покадровая съёмка managed challenge до и после клика.
- `cfx.py` — Camoufox через Python.
- `fox3.mjs` — Camoufox из Node с отпечатком, сгенерированным Python.

Скрипты ждут папку `.tmp/cf/` (профили, скриншоты, загрузки) и сеть без белого списка песочницы.
