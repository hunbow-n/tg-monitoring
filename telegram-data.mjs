export function topicIdOf(message, forum) {
  if (!forum) return null;
  if (message.action?.className === 'MessageActionTopicCreate') return message.id;
  const reply = message.replyTo;
  if (reply?.forumTopic) return reply.replyToTopId || reply.replyToMsgId || 1;
  return 1;
}
export function senderNameOf(message) {
  const s = message.sender;
  if (!s) return message.postAuthor || null;
  if (s.title) return s.title;
  const name = [s.firstName, s.lastName].filter(Boolean).join(' ');
  return name || (s.username ? '@' + s.username : null);
}
export function messageRecord(message, group, topics = new Map()) {
  const topicId = topicIdOf(message, !!group.entity?.forum);
  const channelId = group.entity?.className === 'Channel' ? group.entity.id.toString() : null;
  const inTopic = topicId !== null && topicId !== 1;
  return {
    id: message.id, groupId: group.id.toString(), groupTitle: group.title,
    date: message.date, text: message.message || '', senderId: message.senderId?.toString() || null,
    senderName: senderNameOf(message),
    senderUsername: message.sender?.username || null,
    topicId, topicTitle: topicId === null ? null : topics.get(topicId) || (topicId === 1 ? 'Общая' : `Топик ${topicId}`),
    replyToMessageId: message.replyTo?.replyToMsgId || null,
    link: channelId ? `https://t.me/c/${channelId}/${inTopic ? topicId + '/' : ''}${message.id}` : null,
    hasMedia: !!message.media,
  };
}
export function pageParams(query) {
  const number = (key, fallback, min, max) => {
    const n = query[key] === undefined || query[key] === '' ? fallback : Number(query[key]);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`INVALID_${key.toUpperCase()}`);
    return n;
  };
  return { limit: number('limit', 50, 1, 100), before: number('before', 0, 0, 2147483647), topicId: number('topicId', 0, 0, 2147483647) };
}
// Параметры выгрузки истории: с какого сообщения / с какого момента, сколько максимум.
export function historyParams(query) {
  const number = (key, fallback, min, max) => {
    const n = query[key] === undefined || query[key] === '' ? fallback : Number(query[key]);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`INVALID_${key.toUpperCase()}`);
    return n;
  };
  const p = {
    afterId: number('afterId', 0, 0, 2147483647),
    since: number('since', 0, 0, 4102444800),
    hours: number('hours', 0, 0, 24 * 90),
    max: number('max', 500, 1, 3000),
    topicId: number('topicId', 0, 0, 2147483647),
  };
  if (!p.since && p.hours) p.since = Math.floor(Date.now() / 1000) - p.hours * 3600;
  if (!p.afterId && !p.since) p.since = Math.floor(Date.now() / 1000) - 24 * 3600;
  return p;
}
