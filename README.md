# Spektr Server

[![CI](https://github.com/greedval-us/spektr-server/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/greedval-us/spektr-server/actions/workflows/ci.yml)
[![Node.js 24](https://img.shields.io/badge/Node.js-24-417E38?logo=nodedotjs&logoColor=white)](.nvmrc)
[![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white)](compose.yaml)
[![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](compose.yaml)

Spektr Server следит за новыми сообщениями и комментариями в группах и каналах подключённых аккаунтов Telegram. Когда текст или ID автора подходит под правило, сервер записывает сообщение, источник и причины совпадения в PostgreSQL. [Клиент Spektr для Windows](https://github.com/greedval-us/spektr) показывает эту ленту и управляет сессиями. Сервер продолжает работу при закрытом клиенте.

[Первый запуск](#первый-запуск) · [Обновление](#обновление) · [Руководство администратора](docs/operations.md) · [gRPC API](proto/spektr/v1) · [Разработка](#локальная-разработка)

| Задача | Где посмотреть |
| --- | --- |
| Подключить клиент из другой сети | [SSH-туннель и TLS](docs/operations.md#доступ-с-другой-машины) |
| Применить правила к отдельным чатам | [Сценарии сбора](docs/operations.md#сценарии-сбора-сообщений) |
| Проверить индексы и постраничную выдачу | [Поиск в ленте](docs/operations.md#поиск-в-ленте) |
| Выяснить причину паузы аккаунта | [Ограничения Telegram и журнал ошибок](docs/operations.md#ограничения-telegram-и-журнал-ошибок) |

## Первый запуск

Понадобятся Git и Docker с Compose. В PowerShell клонируйте репозиторий и перейдите в его каталог.

```powershell
git clone https://github.com/greedval-us/spektr-server.git
cd spektr-server
```

1. Если `.env` ещё нет, скопируйте [`.env.example`](.env.example) в `.env` и задайте в нём `POSTGRES_PASSWORD`. Этот пароль применяется при создании тома базы. Поля Telegram можно заполнить позже.
2. Соберите и запустите сервисы.

   ```powershell
   docker compose up -d --build --wait
   Invoke-RestMethod http://127.0.0.1:3000/health
   ```

   Ответ `{"status":"ok"}` означает, что HTTP-сервер запущен и PostgreSQL отвечает. В пустой конфигурации сервис ожидает настройки. Порт на хосте можно изменить через `HTTP_PORT`.

3. Для остановки выполните `docker compose down`. База и авторизованные сессии хранятся в отдельных именованных томах и сохраняются при обычной остановке.

## Подключение клиента и Telegram

1. Получите параметры приложения в [Telegram](https://my.telegram.org) и заполните `TELEGRAM_API_ID` и `TELEGRAM_API_HASH` в `.env`. Примените настройки командой `docker compose up -d --wait server`.
2. В клиенте откройте **Настройки → Сервер**. Для локального Docker укажите `127.0.0.1`, HTTP-порт `3000` и gRPC-порт `50051`. Для другого компьютера [настройте SSH-туннель или TLS](docs/operations.md#доступ-с-другой-машины).
3. Если клиент показал код, сверьте его с пользователем и выполните на сервере `docker compose exec server node src/cli/approve-client.js КОД`. Для стандартного локального Docker Desktop клиент может подтвердить доступ автоматически.
4. Откройте **Сессии Telegram → Новая сессия** и войдите в аккаунт. Добавьте [правила](docs/operations.md#правила-и-приоритеты) и при необходимости ограничьте сбор [сценарием для отдельных чатов](docs/operations.md#сценарии-сбора-сообщений).

## Обновление

> На большой базе запланируйте окно обслуживания. Миграция `037` может занять время и временно заблокировать запись в таблицы ленты. [Подготовка и проверка индексов](docs/operations.md#поиск-в-ленте)

Сначала обновите сервер, затем все настольные клиенты. Перед обновлением сохраните резервную копию базы и тома сессий. После обновления исходников выполните `docker compose up -d --build --wait`. Миграции применяются при запуске.

| Миграция | Что изменится |
| --- | --- |
| [034](migrations/034_rule_versions.sql) | Для изменения и удаления правил и коллекций клиент передаёт версию записи. Старый клиент потребуется обновить для этих операций. |
| [035](migrations/035_match_count_revisions.sql) | Сервер отслеживает изменения ленты, чтобы повторно использовать результат подсчёта непрочитанных. |
| [036](migrations/036_rule_catalog_revision.sql) | При фоновом обновлении сервер сверяет версию каталога перед загрузкой правил. |
| [037](migrations/037_match_search.sql) | Поиск учитывает текст сообщения, источник и причины совпадения. При доступном `pg_trgm` создаются два GIN-индекса. |

После записи через gRPC сервер сразу обновляет индекс правил в памяти. Клиенты получают ленту страницами до 4 МиБ. Для единичных записей, которые больше этого лимита, обновите клиент до версии с поддержкой `StreamMatch`.

В `.env` можно изменить интервал фоновой сверки `RULE_REFRESH_INTERVAL_MS` (по умолчанию 30 000 мс) и `JOIN_ATTEMPT_INTERVAL_SECONDS` (4 500 секунд между попытками вступления одного аккаунта). Ограничения Telegram действуют независимо от настроек. [Паузы и журнал ошибок](docs/operations.md#ограничения-telegram-и-журнал-ошибок)

## Устройство сервера

| Путь | Назначение |
| --- | --- |
| [src/main.js](src/main.js) | Миграции, запуск HTTP и gRPC, остановка соединений |
| [src/runtime](src/runtime) | Создание сервисов, восстановление сессий и фоновое обновление правил |
| [src/capture](src/capture) | Управление сценариями, кеш и отбор правил для сообщения |
| [src/config](src/config) | Загрузка параметров, правил и сессий |
| [src/cli/login.js](src/cli/login.js) | Интерактивная авторизация одного аккаунта |
| [proto/spektr/v1/telegram_sessions.proto](proto/spektr/v1/telegram_sessions.proto) | Типы сообщений и методы сервиса сессий v1 |
| [src/grpc](src/grpc) | gRPC-сервер, проверка токена и обмен запросами при входе |
| [src/sessions](src/sessions) | Создание, сохранение и подключение именованных сессий |
| [src/telegram](src/telegram) | Авторизация MTProto, подписки и преобразование событий в сообщения |
| [src/rules](src/rules) | Поиск по фразам и ID отправителей |
| [src/collector.js](src/collector.js) | Фоновая проверка сообщений и передача совпадений на запись |
| [src/db](src/db), [migrations](migrations) | Хранение сообщений и совпадений в PostgreSQL, версионирование схемы |
| [src/http](src/http) | HTTP-проверка состояния сервера и базы |
| [compose.yaml](compose.yaml), [Dockerfile](Dockerfile) | Сборка приложения, запуск PostgreSQL, тома и проверки готовности |

## Локальная разработка

В Node.js 24 выполните `npm ci` и `npm test`. Для запуска через `npm start` задайте `DATABASE_URL` локальной PostgreSQL в `.env` или передайте стандартные `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` и `PGPASSWORD`. Сервер применяет миграции при старте. Локальный вход через `npm run login -- work` сохраняет файл в `sessions/`. Тот же каталог можно задать через `SESSION_DIR`, а путь к правилам — через `RULES_FILE`.

Чтобы включить интеграционные тесты PostgreSQL, передайте переменную окружения `TEST_DATABASE_URL` с адресом тестовой PostgreSQL. Каждый тест создаёт отдельную схему и удаляет её после проверки. Для сквозной проверки с окном Electron соберите клиент в соседнем каталоге и укажите путь к его `tests/desktop/joinToFeed.mjs` в `SPEKTR_FLOW_UI_SCRIPT` перед запуском `node --test test/join-to-feed.test.js`.

## Проверки GitHub Actions

При push в `main` и при pull request запускается [CI](.github/workflows/ci.yml). Он проверяет состав репозитория и зависимости npm, выполняет тесты с PostgreSQL 17 и 18 и проверяет запуск собранного сервера в Docker Compose. Для проверок Telegram используются тестовые ответы. В pull request CI сверяет контракт gRPC с одноимённой веткой клиента, а при её отсутствии — с `main`.

Перед коммитом выполните `npm run check:files` после `git add`. Команда проверяет файлы в индексе Git, включая шаблон `.env.example`. Локально аудит зависимостей запускается командой `npm audit --audit-level=high`.
