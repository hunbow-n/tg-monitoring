// Описание API для внешнего ИИ-агента (Claude Code, Codex и т.п.). Без секретов — отдаётся без ключа.
export function agentHelp(base) {
  return `# AIANT Monitor — локальный API к Telegram-группам и каналам владельца

Базовый адрес: ${base}/v1
Все запросы, кроме этого описания, требуют заголовок: Authorization: Bearer <ключ>
Доступны только группы и каналы, которые владелец выбрал в интерфейсе. Программа только читает — отправки сообщений нет.

## Что умеет

GET  /v1/groups
     Список разрешённых групп и каналов: [{id, title, forum, kind}]. kind=channel — канал, kind=group — группа. forum=true — в группе есть топики.

GET  /v1/groups/{id}/topics
     Топики группы: [{id, title, closed}]. Топик id=1 — «Общая».

GET  /v1/groups/{id}/history?hours=24&topicId=&afterId=&since=&max=500
     Всё за период одной выдачей, от старых к новым. Главный запрос для анализа.
     hours — за сколько последних часов (по умолчанию 24); since — unix-время в секундах;
     afterId — только сообщения новее этого id (для инкрементального чтения);
     topicId — один топик; max — до 3000 (по умолчанию 500). truncated=true — упёрлись в max.
     Сообщение: {id, date (unix, сек), text, senderName, senderUsername, topicId, topicTitle,
                 replyToMessageId, link, hasMedia}

GET  /v1/groups/{id}/messages?limit=50&before=&topicId=
     Постраничное чтение от новых к старым. Следующая страница: before=nextBefore.

POST /v1/analyze   {"groupId":"…","prompt":"что искать","hours":24,"topicId":0,"worker":"ollama"|"api"}
     Поручить разбор встроенной модели программы (локальная Ollama или API-ключ владельца).
     Ответ 202 с {id}. Статус и находки: GET /v1/jobs/{id} (status: pending → running → done|failed).

GET  /v1/findings?since=<unix ms>
     Находки, которые программа уже сделала по правилам владельца.

## Очередь задач для агента (если владелец выбрал исполнителем «внешний агент»)

GET  /v1/jobs                 Задачи, ждущие агента: {id, name, prompt, groupId, topicId, afterId, since}
POST /v1/jobs/{id}/claim      Взять задачу, чтобы её не взял другой агент.
     Затем прочитать /v1/groups/{groupId}/history?afterId={afterId}&since={since}&topicId={topicId}&max=3000
     и выполнить prompt.
POST /v1/jobs/{id}/result     {"result":"текст отчёта",
                               "lastMessageId": <id последнего прочитанного сообщения>,
                               "findings":[{"title":"…","summary":"…","messageIds":[123],"importance":"high|medium|low"}]}
     lastMessageId сдвигает курсор правила — следующий запуск начнётся после него.
GET  /v1/jobs?status=all      Последние задачи всех исполнителей.

## Правила работы с данными
- Ссылайтесь на сообщения по link или id. Не придумывайте то, чего нет в тексте.
- Ошибка 401 — неверный ключ; 403 — группа не разрешена; 400 с «Telegram просит подождать» — лимит Telegram, повторите позже, не долбите.

## Пример
curl -H "Authorization: Bearer $KEY" "${base}/v1/groups"
curl -H "Authorization: Bearer $KEY" "${base}/v1/groups/<id>/history?hours=48"
`;
}
