# Защита данных Monitor: план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:
> executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Закрыть обход владельческих прав через localhost, ограничить агентов и внешнюю передачу, подготовить
защищённое хранение без потери расписаний и автозапуска.

**Architecture:** Четыре последовательно принимаемых результата: владельческий HTTP-доступ, агентские полномочия,
политики получателей, защищённое хранилище. Отдельные модули владеют этими контролями; `server.mjs` подключает их к
существующим маршрутам и workers. macOS-компонент и реальная миграция принимаются отдельно от проверки Node-кода.

**Tech Stack:** Node.js >=20.12, ES modules, Express 4.21.2, node:test, node:crypto, существующий teleproto;
Swift/Security.framework для macOS-компонента. Новые JS-зависимости не требуются.

**Spec:** [Согласованный проект](../specs/2026-10-05-data-protection-design.md).

## Global Constraints

- Сохранить незакоммиченные изменения интерфейса и контентных компонентов; не откатывать чужую работу.
- «Фоновые workers не зависят от открытого браузера». Восстановление сессии, правила и очередь продолжаются после
  запуска.
- «На текущем HTTP loopback нельзя полагаться на Secure-cookie»: HttpOnly, SameSite=Strict, Path=/, без Domain; Secure
  только при реальной HTTPS-схеме.
- «Смена адреса не переносит ключ и согласие на новый сервис автоматически». Внешний API — HTTPS; HTTP только для
  проверенного loopback.
- «Не выдавать Keychain-права общему `node`, `/usr/bin/security` или произвольным скриптам».
- «Ключ не лежит рядом с данными». AES-256-GCM; уникальный случайный nonce; версия и тип записи в AAD.
- «При недоступном хранилище защищённый режим не возвращается к открытому JSON автоматически».
- «По умолчанию существующие данные не удаляются». Не запускать миграцию, очистку, замену живого автозапуска, FileVault,
  commit/push или Telegram-отправку в ходе подготовки кода.
- Все проверки используют временные каталоги, фиктивные секреты и локальные mock endpoints. Документация явно разделяет
  режим разработки и проверенный защищённый запуск.

## Review Focus

1. Несколько браузеров/параллельный обмен одноразового кода: только один обмен успешен, остальные не получают сессию.
   Проверка в задаче 1.
2. Отзыв агента между постановкой и выполнением: ни очередь, ни модельный worker не сохраняют прежние права. Проверка в
   задачах 4–6.
3. Черновик содержит данные нескольких чатов и прежних версий: разрешение последней задачи не разрешает все источники
   автоматически. Проверка в задаче 6.
4. Смена endpoint, DNS или redirect: запрос не отправляет секрет или тело новому получателю. Проверка в задаче 5.
5. Keychain недоступен/блокируется, либо миграция прервана: данные не заменяются пустым состоянием, plaintext fallback
   запрещён. Проверка в задачах 8–10.

## Границы файлов

- `src/security/owner-auth.mjs`, `pairing.mjs`: владелец, браузерные сессии, CSRF, одноразовое подключение.
- `src/security/agents.mjs`, `agent-routes.mjs`: реестр ключей, области доступа и owner API управления.
- `src/security/policy.mjs`, `transport.mjs`: происхождение данных, разрешённые получатели, безопасные запросы.
- `src/storage.mjs`, `src/security/envelope.mjs`, `src/security/audit.mjs`, `src/security/retention.mjs`: persistence,
  шифрование, журнал и жизненный цикл.
- `native/macos/`: Swift launcher, доступ к Keychain, проверенный пакет backend и закрытый канал к нему.
- `scripts/open-ui.mjs`, `migrate-private.mjs`, `build-macos.mjs`: доверенное подключение development UI, миграция и
  сборка.
- `public/security.js`, существующие `app.js`, `content.js`, `index.html`, `style.css`: вход, управление доступом,
  получателями и состоянием защиты.
- Существующие `server.mjs`, `llm.mjs`, `content*.mjs`, `outbox.mjs`, `telegram/send.mjs`, `agent-help.mjs`: внедрение
  контролей без изменения поведения Telegram-транспорта.

## Результат A: устранение открытого владельческого API

### Задача 1: одноразовое подключение и постоянные браузерные сессии

**Files:** создать `src/security/{owner-auth,pairing}.mjs`, соответствующие `.test.mjs`; создать `scripts/open-ui.mjs`.

**Interfaces:** `issuePairing(directory, {now}) -> {code, expiresAt}`;
`consumePairing(directory, code, {now}) -> boolean`;
`createOwnerAuth({state, persist, now}) -> {exchange, authenticate, csrf, logout, revokeAll}`. `exchange(code)`
возвращает raw cookie secret только браузеру; состояние содержит его SHA-256 digest. `authenticate(cookieHeader)`
возвращает identity или null. CSRF вычисляется HMAC-SHA256 от идентификатора сессии с отдельным случайным server seed;
seed включён в state и позднее шифруется.

- [ ] Написать тесты: code имеет 32 случайных байта, TTL 5 минут, истёкший/повторный code отклоняется, из двух
  конкурентных обменов один успешен; cookie в state не присутствует в raw виде; сессия живёт 30 дней и переживает
  восстановление state; logout/revokeAll прекращают доступ.
- [ ] Запустить `node --test src/security/owner-auth.test.mjs src/security/pairing.test.mjs`, увидеть отказ из-за
  отсутствующего поведения.
- [ ] Реализовать атомарное потребление code с claim через переименование файла, ограничение 5 неудачных попыток в
  минуту на один процесс. Development pairing-файл создаётся через exclusive write с mode 600, ограничен по размеру, не
  принимает symlink. Единовременно допустим один активный code.
- [ ] Реализовать `open-ui` для чтения/выдачи code и открытия `/#pair=<code>` без печати URL. Не передавать секрет через
  stdout/logs. Это development-only доверенная команда; от приложений того же пользователя с доступом к её файлам она не
  изолирована.
- [ ] Повторить тесты; проверить одновременный обмен и восстановление сессии.

### Задача 2: единая проверка всех интерфейсных маршрутов

**Files:** изменить `src/server.mjs`, `src/server.test.mjs`; создать `src/security/owner-http.test.mjs` и
`src/test-support/server.mjs`.

**Interfaces:** `installOwnerAuth({app, auth, pairing})` устанавливает публичные `GET /api/auth/status` (только
authenticated true/false), `POST /api/auth/pair` и защищённые `GET /api/auth/csrf`, `POST /api/auth/logout`,
`POST /api/auth/revoke-all`. Все прочие `/api` требуют cookie; POST дополнительно `X-Monitor-Token`. `GET /api/status`
больше не выдаёт token. Общие Host/Origin/CSP проверки сохраняются; auth endpoints используют строгую проверку схемы и
допустимого Origin при обмене браузера.

- [ ] Добавить тесты native запросов без Origin: GET/HEAD status, outbox, findings, content/posts/tasks/media и ключи
  закрыты; cookie агента/Bearer не заменяет владельца; `/API`, `/V1`, URL encoding и соседние пути не обходят контроль;
  неправильный CSRF/чужой Origin отклоняются.
- [ ] Запустить `node --test src/security/owner-http.test.mjs`; подтвердить уязвимость на фиктивном server до
  исправления.
- [ ] Подключить auth до чувствительных routes, body parser только там, где нужен обмен; исключения задавать точными
  маршрутами/методами. Настроить cookie HttpOnly/SameSite/Path и Max-Age согласно задаче 1. Защитить media и убрать
  cache override `private,max-age=86400`.
- [ ] Переделать test harness на отдельный private dir и владельческое сопряжение вместо открытого bootstrap;
  перезапускать только тестовый процесс, не живой сервер.
- [ ] Выполнить `npm test`; существующий контентный workflow, bearer checks и отключённый Telegram остаются рабочими.

### Задача 3: интерфейс входа без постоянных подтверждений

**Files:** создать `public/security.js`; изменить `public/{app.js,index.html,style.css}`, `package.json`, `README.md`.

**Interfaces:** `initOwnerSession({api, onAuthenticated, onSignedOut})` обменивает fragment, сразу удаляет его через
history.replaceState, хранит CSRF только в памяти. Общая `api()` после 401 очищает отображаемые приватные данные и
приостанавливает polling до входа. `npm run open` вызывает trusted development launcher.

- [ ] Написать HTTP/integration проверки: pairing не отображается в URL запроса/ответах статических файлов, после входа
  разрешён статус и изменение; после logout старые cookie и CSRF не работают.
- [ ] Реализовать экран «Откройте Monitor через приложение или npm run open», выход и отзыв всех browser sessions. После
  refresh получать CSRF только из защищённого endpoint; pairing fragment обрабатывать до первого poll.
- [ ] Проверить UI в браузере на тестовом server: подключение, refresh, две вкладки, logout и восстановление после
  restart. Проверить `npm test` и `git diff --check`.
- [ ] Обновить README: старое открытие URL теперь показывает вход; development режим не защищает от same-user filesystem
  access. Результат A можно принять независимо от следующих этапов.

## Результат B: ограниченные агентские права

### Задача 4: реестр агентов и единая авторизация операций

**Files:** создать `src/security/{agents,agent-routes}.mjs` и `agents.test.mjs`; изменить `server.mjs`,
`content-routes.mjs`, `content.mjs`, `agent-help.mjs`, `jobs.mjs`, `public/{security.js,content.js,index.html}`,
серверные/контентные тесты.

**Interfaces:** `createAgents({state,persist,now}) -> {issue, authenticate, authorize, revoke, list}`;
`issue({name,permissions,groupIds,expiresAt}) -> {agent,key}`;
`authorize(principal,{operation,groupId,postId,recipient})` выбрасывает 403. Permissions: `history.read`,
`analysis.run`, `content.prepare`, `rules.manage`, `messages.send`, `content.publish`. Сохранять только digest key; key
возвращается один раз. Пост/задача/медиа несут `agentId` и provenance.

- [ ] Сначала тесты: unknown/expired/revoked keys отказаны; читать можно только пересечение scope и global selection;
  чужие post/task/media скрыты, включая nested versions и известные IDs; claimedBy/claimToken привязаны к principal;
  отправка/публикация без отдельного permission запрещена.
- [ ] Запустить `node --test src/security/agents.test.mjs`, затем реализовать module и route authorization map. Не
  заменять owner cookie Bearer-проверкой.
- [ ] Для агентских sends/jobs хранить `originAgentId`, `groupIds`, разрешённого адресата; перепроверять principal и
  scope в worker и outbox.canSend перед реальным действием. Idempotency должен быть ограничен principal, чтобы агент не
  прочитал чужую запись по совпавшему ключу.
- [ ] Управление правилами агентом создаёт/изменяет proposal без исполнения; владелец принимает его, фиксируя
  собственную версию. Принятое правило принадлежит владельцу и не прекращается при отзыве предложившего агента; старый
  payload его не меняет.
- [ ] Отключить старые `agent-key`/`content-key` reveal/auto-auth; показать владельцу необходимость перевыпустить ключи.
  Созданные ранее записи доступны только владельцу до явного назначения.
- [ ] Обновить UI и инструкцию агента без повторного извлечения key; новая инструкция сохраняется владельцем при выдаче.
  Добавить revoke/TTL/список полномочий; секрет не логировать.
- [ ] Выполнить `npm test`, проверить queued revocation, unauthorized recipient, assignment/reassignment и регрессию
  content workflow.

## Результат C: явное управление внешней передачей

### Задача 5: назначения и безопасный транспорт моделей

**Files:** создать `src/security/{policy,transport}.mjs` и соответствующие tests; изменить `src/{llm,server}.mjs`,
`public/{security.js,index.html}`.

**Interfaces:** `recipientId(baseUrl) -> canonical URL` без credentials/query/fragment;
`createPolicy({state,persist,selection}) -> {check,grant,revoke}`; `check({groupIds,agentId,recipient,kind})` учитывает
unknown provenance и policy revision; `requestModel({url,method,headers,body,policyContext,signal}) -> Response` без
автоматических redirects.

- [ ] Написать тесты: внешние HTTP/URL credentials/redirects отклоняются до передачи Authorization/body; loopback
  допускает HTTP, DNS разрешённого local endpoint не может увести к public address; новые host/port/base path требуют
  нового grant; смена API endpoint очищает прежний API key.
- [ ] Выполнить `node --test src/security/policy.test.mjs src/security/transport.test.mjs`; затем реализовать
  канонизацию URL и транспорт на node:http/https с pinned DNS, TLS servername/verification, лимитом response и timeout.
  Запретить redirects вместо копирования тела/ключа.
- [ ] Ввести состояние политики чата: по умолчанию local-only; внешние grants явно привязаны к recipient/agent,
  localhost проверяется фактическим DNS/IP. Existing remote задачи приостановлены до grant, без удаления результатов.
- [ ] listModels имеет endpoint transport policy без chat content; chat перед каждым вызовом проверяет актуальную
  content policy. Error responses не копируют произвольное тело провайдера в журналы.
- [ ] Выполнить targeted tests и `npm test`; mock API работает только с явно выданным тестовым grant.

### Задача 6: происхождение текста и применение политики во всех workers

**Files:** изменить `src/{analysis,server,content,content-worker,content-routes}.mjs`; добавить
`src/security/provenance.test.mjs`; дополнить `content-worker.test.mjs`, `server.test.mjs`, UI policy controls.

**Interfaces:** provenance record `{groupIds,agentIds,unknown}` хранится на job/post version/task и изображении.
Комбинирование — union, `unknown` не снимается автоматически. Owner может подтвердить происхождение ручного/старого
текста. Генерация изображения вызывает `policy.check` отдельно с полным provenance поста.

- [ ] Добавить тесты: три чата с разными grants, mixed local text/API image, previous version и revision без sources,
  импортированный agent result, отзыв между первым chat и review. Ни один запрещённый mock endpoint не должен получать
  запрос.
- [ ] Запустить `node --test src/security/provenance.test.mjs src/content-worker.test.mjs`; реализовать provenance
  propagation через сбор истории, task result, версии, восстановление старой версии и картинки. Внешний агент не может
  своими metadata снять известное происхождение.
- [ ] Внедрить check перед history выдачей агенту, analysis/review, images и очередной страницей/частью обработки; owner
  grant применяется повторно без диалога при той же политике. Уже начавшийся сетевой запрос не считать отменённой
  передачей.
- [ ] Добавить UI получателя/данных, выдачу grant, отзыв и понятный статус остановленной задачи. Объяснить предел
  контроля downstream агента.
- [ ] Выполнить `npm test` и browser smoke на mock fixtures; проверять очередь и расписания без облачной передачи.

## Результат D: защищённое хранение и подготовка миграции

### Задача 7: persistence adapter и аутентифицированное шифрование

**Files:** создать `src/storage.mjs`, `src/security/envelope.mjs`, соответствующие tests; заменить локальные read/save
helpers в `server.mjs`; изменить `content-media.mjs`, `outbox.mjs`, `telegram/send.mjs` и tests.

**Interfaces:**
`createStore({directory,keyProvider,mode}) -> {read(name,fallback),write(name,value),readBytes(name),writeBytes(name,bytes)}`;
`seal(bytes,key,{type,version}) -> Buffer`, `unseal(envelope,key,{type,version}) -> Buffer`. mode — явно `development`
или `protected`; 32-byte data key доступен только через provider. Protected: случайный nonce 12 bytes, tag 16 bytes, AAD
содержит format version/type/name; atomic writes и owner-only modes сохраняются.

- [ ] Написать тесты: неверный key/name/type/version, bit flip/truncation отказаны; одинаковый plaintext даёт разные
  envelopes; ENOENT возвращает fallback, auth/corrupt errors никогда не маскируются; failed write сохраняет прежнюю
  запись.
- [ ] Запустить `node --test src/storage.test.mjs src/security/envelope.test.mjs`; затем реализовать adapter и заменить
  first-party persistence без переписывания business logic.
- [ ] Хранить media зашифрованным; path остаётся только ID/внутренним locator. `media.read` расшифровывает в Buffer,
  `media.snapshot` шифрует новой записью. ValidateSend получает media validator вместо доверия физическому размеру
  encrypted file. `sendOutgoing` принимает внутренний `photoBytes` (не public API поле) и передаёт CustomFile с именем и
  размером; открытый временный файл не создаётся.
- [ ] Прогнать tests для photo caption/topics/limits, encrypted media reads и полного состояния; выполнить `npm test`.

### Задача 8: macOS prototype и проверяемая сборка

**Files:** создать
`native/macos/{Package.swift,Sources/MonitorHost/Keychain.swift,Sources/MonitorHost/Launcher.swift,Tests/MonitorHostTests/KeychainTests.swift}`,
`scripts/build-macos.mjs`, `docs/macos-protection.md`.

**Interfaces:** фиксированный native host читает/пишет несинхронизируемые Keychain записи namespace Monitor; запускает
только подписанный комплект backend с проверкой целостности и предоставляет bootstrap через унаследованный закрытый FD.
IPC ограничен допустимыми storage operations и lifecycle дочернего процесса; внешнего listener для выдачи секретов нет.
Development Node standalone не получает Keychain доступ production namespace.

- [ ] Проверить официальные macOS Security.framework API и правила выбранной подписи перед coding; зафиксировать
  поддерживаемую версию macOS и архитектуру машины. Не искать/экспортировать живые Keychain секреты.
- [ ] Написать Swift tests на фиктивном namespace: denied arbitrary client, restart/locked-store/errors; backend tamper
  и произвольный executable отклоняются до выдачи key. Использовать инъекцию Keychain adapter в unit tests, интеграцию
  реального Keychain только отдельно в тестовом namespace.
- [ ] Выполнить `swift test --package-path native/macos`, затем реализовать host, FD protocol и package verification. Не
  доверять одному parent PID/path/code-sign identity общего node; bundled executable и весь изменяемый JS payload должны
  проверяться вместе.
- [ ] Сборочный script требует явно выбранной стабильной signing identity для protected build. Ad-hoc/local build
  маркируется prototype, production acceptance не проходит автоматически. Проверка подписанного обновления входит в
  checklist.
- [ ] Отдельно проверить на тестовом namespace фактическую macOS identity/ACL, чужую копию, доверенное обновление и
  lock/unlock. Если signing identity не предоставлена, закончить подготовку кода/fixture tests и сообщить конкретный
  незавершённый критерий; real migration остаётся запрещённой.

### Задача 9: закрытый storage channel и восстановление фоновой работы

**Files:** создать `src/security/host-channel.mjs` и tests; изменить `server.mjs`,
`scripts/{open-ui,install-autostart}.mjs`, native launcher и README.

**Interfaces:** `connectHost(fd) -> keyProvider`; ограниченный length-prefixed protocol, request IDs, timeout, max
message size, whitelist records. Protected startup требует доверенного host и успешного keyProvider до чтения состояния.
Trusted host создаёт одноразовый UI bootstrap в памяти и открывает браузер; development pairing-файл в protected mode не
используется.

- [ ] Тесты: invalid/closed FD, перепутанные response IDs, malformed/oversized responses, keychain locked, startup без
  host и потеря канала дают отказ без plaintext fallback и без пустого перезаписывания state.
- [ ] Выполнить `node --test src/security/host-channel.test.mjs`; реализовать IPC и bootstrap в server. Ключи не
  передавать через env/argv/stdout/logs; очищать доступные Buffers после использования, не обещая удаления всех копий из
  managed memory.
- [ ] Подготовить installer для проверенного host с абсолютным фиксированным bundle path, logs redaction и ограниченными
  file modes; заменить startup script только в тестовом профиле/fixture.
- [ ] Проверить test host restart, browser session restoration, локальную очередь и расписания без реального Telegram.
  Native lock/lifecycle criteria добавить в acceptance checklist. Живой LaunchAgent не менять.

### Задача 10: миграция с проверкой и атомарным переключением

**Files:** создать `scripts/migrate-private.mjs`, `src/security/migration.mjs`, `migration.test.mjs`; изменить startup
storage format detection и docs.

**Interfaces:** `planMigration({source,store}) -> {categories,counts,bytes,warnings}`;
`stageMigration(plan) -> stagingId`; `verifyMigration(stagingId) -> verified`; `activateMigration(stagingId) -> result`.
CLI по умолчанию dry-run; отдельные `--apply` и `--remove-plaintext` не объединяются. Storage format manifest атомарно
выбирает полностью проверенный dataset.

- [ ] Написать fixtures: валидные JSON/сессия/медиа/.env, unknown schema, symlink, другой работающий instance, error
  после каждой стадии, отказ keyProvider, corrupted stage, одинаковые имена и повтор migration. Проверять
  байтовое/semantic равенство и сохранность исходных файлов до explicit cleanup.
- [ ] Выполнить `node --test src/security/migration.test.mjs`; реализовать process lock, schema validation, encrypted
  staging, readback verification и atomic activation. Не создавать скрытую plaintext `.bak`, не изменять `.env`
  автоматически.
- [ ] После activation UI показывает список legacy plaintext и защиту incomplete до удаления. Cleanup после отдельного
  подтверждения удаляет только проверенные legacy paths, повторно сверив digest. Невозможность стереть SSD
  snapshots/backups отражается в документации.
- [ ] Пройти migration/rollback/restart fixtures и `npm test`. Реальный перенос Telegram-сессии выполнять только после
  успешной задачи 8 и отдельно разрешённого окна остановки.

### Задача 11: срок хранения и безопасный журнал

**Files:** создать `src/security/{audit,retention}.mjs` и tests; изменить store/content/outbox references и
`public/security.js`.

**Interfaces:** `audit({type,actorId,recipientId,result,time})` принимает только whitelist metadata;
`retentionPreview(state,policy) -> {categories,counts,bytes,protectedIds}`; `applyRetention(previewVersion)` удаляет
только повторно сверенный набор. По умолчанию очистка выключена.

- [ ] Тесты: active tasks, pending/sending/unknown outbox, используемые картинки/версии и связанные findings не
  удаляются; изменившийся preview отказан; журнал не содержит fixture text/keys/session/provider error body.
- [ ] Выполнить `node --test src/security/audit.test.mjs src/security/retention.test.mjs`; реализовать preview/apply, UI
  срока хранения и формат metadata journal поверх encrypted store.
- [ ] Выполнить `npm test`; проверить restart после cleanup fixtures и точные counts. Ручную очистку реальных файлов не
  выполнять.

## Общая приёмка

### Задача 12: сквозная регрессия и инструкция владельцу

**Files:** добавить `src/security/acceptance.test.mjs`; обновить README, agentHelp/contentHelp,
`docs/macos-protection.md` и этот checklist.

- [ ] Проверить цепочку на fixtures: pair, read allowed chat, scoped agent claim/result, owner review, mock delivery,
  restart, revoke; отдельно попытка native bootstrap без прав и чужой agent scope.
- [ ] Выполнить `npm test` и `git diff --check`. Повторять более широкие checks только после новых изменений/ошибок.
- [ ] Провести browser smoke на тестовом backend: refresh/restart/logout, agents, grants, content approval, protection
  status и retention preview. Приватные данные, ключи и pairing URL не сохранять в скриншоты/отчёты.
- [ ] Проверить весь итоговый diff, отделив исходные изменения пользователя. Ничего не коммитить без отдельного запроса.
- [ ] Отчёт перечисляет завершённые результаты A/B/C/D, выполненные tests, signing/Keychain acceptance и migration
  status. Если D подготовлен только как prototype, не заявлять защиту от чтения same-user приложениями.

## Способ выполнения и дальнейшие действия

Рекомендуется **Native**: один исполнитель в текущей сессии реализует последовательные задачи, затем независимый
reviewer проверяет весь итог. Задачи сильно связаны общими interfaces/provenance, поэтому передачи контекста по каждой
задаче увеличивают риск несогласованных контрактов. Альтернатива — **Subagent-driven**: отдельные исполнители/ревьюеры
на задачи, больше независимых проверок и затрат контекста.

Перед implementation требуется отзыв владельца на этот план и выбор способа выполнения. Не начинать product code до
этого выбора. Отдельные разрешения позднее нужны только для изменения живой установки/Keychain, переноса реальных данных
и удаления plaintext, когда подготовлен проверенный результат.
