# Spektr · сервер

Сервер управляет сессиями Telegram, собирает сообщения и отдаёт клиенту совпадения по gRPC. Состояние хранится в PostgreSQL. Порядок обновления и восстановления описан в `docs/operations.md`.

## Окружение и запуск

- Из корня проекта на Node.js 24 (`.nvmrc`) выполни `npm ci`, затем `npm run typecheck`. Типы gRPC генерируются в `.cache/grpc`. В исполняемых напрямую файлах TypeScript используй стираемые конструкции и `import type`.
- `npm start` читает `.env` и применяет миграции при запуске. До старта проверь, какую базу задают `DATABASE_URL` или переменные `PG*`. Пример конфигурации — `.env.example`.
- Для тестов с БД задай `TEST_DATABASE_URL` отдельной тестовой PostgreSQL. Без этой переменной интеграционные тесты пропускаются. Для Telegram используй тестовые ответы. Команда `npm run login` создаёт реальную сессию.

## Границы модулей

- `src/main.js` отвечает за запуск и остановку. Сервисы собираются в `src/runtime/`. Входящие RPC обрабатываются в `src/grpc/`, проверка готовности — в `src/http/`.
- В `src/modules/` выбирай модуль по операции. Назначения и участие в группах относятся к `targets`, отбор правил — к `capture`, поиск по фразам и ID — к `rules`, обработка сообщений и лента — к `matches`.
- В модулях со слоями размещай правила в `domain/`, сценарии в `application/`, интерфейсы адаптеров в `ports/`, доступ к PostgreSQL, Telegram и файлам в `infrastructure/`. Пример разделения очереди и блокировок — `src/modules/targets/application/queue-scheduler.ts`.

## Данные и совместимость

- Версии в `schema_migrations` определяются именем файла. Для изменений добавляй следующий файл `NNN_описание.sql` с латинским именем в `migrations/`. Уже применённые файлы повторно не исполняются. Порядок задаёт `src/db/migrations.js`.
- Позиции чтения и архивы проверок привязаны к Telegram-аккаунту. Перенос назначения не переносит их на другой аккаунт. Одиночная ошибка разрешения адреса группы не подтверждает потерю доступа.
- При повторной обработке сообщений не позволяй старой проверке вытеснить более свежую правку. Сохраняй раздельные позиции истории и свежих комментариев.
- Исходные схемы находятся в `proto/spektr/v1/`, общие модули и словари — в `src/contracts/`. После изменения согласуй копии в клиенте. Из корня соседнего клиента выполни `npm run check:contract -- ../spektr-server`. Порядок синхронизации описан в `spektr/CONTRIBUTING.md`.

## Проверки

| Изменение | Проверка из корня сервера |
| --- | --- |
| Планировщик очереди | `node --test test/target-queue.test.js` без БД |
| Сбор и ограничения запросов | `node --test test/request-pacing.test.js test/discussion-scheduling.test.js`, затем `node scripts/collection-load.js`. Сравни число запросов и задержки, проверь точное совпадение всех ключей после прерывания записи. |
| Переход 035 → 036, пакетная запись и допуск новых назначений | `node --test test/collection-upgrade.test.js test/discussion-store.test.js test/join-queue.test.js` с отдельной тестовой БД |
| События 037 и загрузка CPU | `node --test test/discussion-signals.test.js test/delivery-resources.test.js test/collection-planning.test.js test/unread-history.test.js` |
| Срок сбора 040 с несколькими ветками | `node scripts/collection-load.js --multi-thread`, затем добавь `--burst`, `--outage=360 --burst --interrupt`, `--outage=1440 --from-037` и отдельно `--dialog-heads --signals`. Сверяй все ключи, конечные позиции, каждый новый комментарий за 1 800 секунд и отдельно ответы к предыдущим постам. Срок поста — 168 часов. Прежние сценарии `--stream` сохраняют строгую проверку 300 секунд. |
| Восстановление 039 без счётчиков и уведомлений | `node scripts/collection-load.js --stream --no-hints --outage=30`, затем `--outage=360` и `--outage=1440`. Повтори каждый вариант с `--interrupt` и отдельно с `--from-037`. Проверь все ключи, конечные позиции, максимум задержки новых комментариев и срок догрузки отдельно. |
| Связи и доступ 038 | `node --test test/discussion-feed.test.js test/discussion-coverage.test.js test/collection-planning.test.js` и `node --test test/collection-upgrade.test.js` с тестовой БД |
| Цель 100% новых комментариев за пять минут | Запусти `node --test test/discussion-deadlines.test.js test/discussion-feed.test.js`. Сравни `node scripts/collection-load.js --stream --dialog-heads` и `node scripts/collection-load.js --stream`. Отдельно измерь перегрузку через `--stream --no-hints --outage=360 --burst`. Учитывай опоздания отдельно от сверки ключей и курсоров. |
| Доступ к группам и перенос назначений | `node --test test/group-access.test.js` с тестовой БД |
| Схема PostgreSQL | `node --test test/migrations.test.js` с тестовой БД. Отдельно проверь переход с предыдущей схемы. |
| Путь от вступления в группу до ленты | `node --test test/join-to-feed.test.js` с тестовой БД. Для проверки окна предварительно собери клиент и укажи в `SPEKTR_FLOW_UI_SCRIPT` абсолютный путь к его `tests/desktop/joinToFeed.mjs`. |

Для проверки границы статистики `SPEKTR_METRICS_SINCE` запусти `node --test test/collection-upgrade.test.js test/discussion-coverage.test.js` с отдельной тестовой БД. При обновлении см. раздел 040 в `docs/operations.md`.

После подготовки файлов в Git запусти `npm run check:files`. Полная локальная проверка — `npm run check` с тестовой БД и `npm audit --audit-level=high`. В `.github/workflows/ci.yml` дополнительно проверяются PostgreSQL 17 и 18 и запуск через Docker Compose.
