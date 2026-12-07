import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Bot, GrammyError, InlineKeyboard, Keyboard } from 'grammy';

const buttons = {
  add: '➕ Добавить клиента',
  deduct: '✅ Списать занятие',
  list: '👥 Клиенты',
  balance: '📋 Остаток',
  topup: '🔄 Пополнить',
  undo: '↩️ Отменить списание',
  delete: '🗑 Удалить клиента',
  clientLink: '🔗 Ссылка для клиента',
  compact: '🧹 Компактный режим',
  help: '❔ Инструкция',
  confirmDelete: 'Подтвердить удаление',
  previous: '◀️ Назад',
  next: 'Вперёд ▶️',
  cancel: '✖️ Отмена',
  subscription: '📋 Мой абонемент',
  remindersOn: '🔔 Включить напоминания',
  remindersOff: '🔕 Выключить напоминания',
};

const panel = new Keyboard()
  .text(buttons.deduct).text(buttons.add).row()
  .text(buttons.list).text(buttons.balance).row()
  .text(buttons.topup).text(buttons.undo).row()
  .text(buttons.delete);
const ownerPanel = panel.clone().text(buttons.clientLink).row()
  .text(buttons.compact).text(buttons.help).resized().persistent();
panel.row().text(buttons.compact).text(buttons.help).resized().persistent();
const cancelKeyboard = new Keyboard().text(buttons.cancel).resized().persistent();
const deleteKeyboard = new Keyboard().text(buttons.confirmDelete).text(buttons.cancel).resized().persistent();
const subscriptionKeyboard = new Keyboard().text(buttons.subscription).row()
  .text(buttons.remindersOn).text(buttons.remindersOff).row()
  .text(buttons.help).resized().persistent();
const reminderText = 'Время для движения 💪 Если у тебя сегодня тренировка, выдели на неё время. Даже короткая тренировка помогает держать ритм.';
const moscowClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});

export function reminderDay(now) {
  const parts = Object.fromEntries(moscowClock.formatToParts(now).map(({ type, value }) => [type, value]));
  if (Number(parts.hour) >= 10) {
    return [parts.year, parts.month, parts.day].join('-');
  }
}

const clientActions = new Map([
  [buttons.deduct, 'deduct'],
  [buttons.balance, 'balance'],
  [buttons.topup, 'topup'],
  [buttons.delete, 'delete'],
]);
const pageSize = 8;
const clientButton = (client) => `👤 ${client.name}`;
const sortClients = (clients) => [...clients].sort((a, b) => a.name.localeCompare(b.name, 'ru'));

const trainerHelp = [
  'Учёт занятий',
  '',
  '➕ Добавить клиента — введите имя, фамилию и число занятий, например «Иван Петров 10».',
  '✅ Списать занятие — выберите клиента, чтобы списать одно занятие.',
  '👥 Клиенты — покажет ваш список учеников и их остатки.',
  '📋 Остаток — выберите клиента, чтобы посмотреть его абонемент.',
  '🔄 Пополнить — выберите клиента и введите число занятий, которое хотите добавить.',
  '↩️ Отменить списание — вернёт одно занятие по последнему списанию.',
  '🗑 Удалить клиента — выберите клиента и подтвердите удаление его записи и истории списаний.',
  '🧹 Компактный режим — включает или выключает замену служебных ответов. Подтверждения и приглашения остаются в чате.',
  '',
  'В длинном списке используйте «Назад» и «Вперёд». Кнопка «Отмена» вернёт вас в меню. Команда /menu тоже открывает меню.',
].join('\n');
const ownerHelp = [
  trainerHelp,
  '',
  'Приглашения и доступ',
  '',
  '🔗 Ссылка для клиента — выберите ученика и перешлите ему сообщение с кнопкой «Открыть мой абонемент». Приглашение одноразовое и действует 90 дней.',
  '/invite @username — пригласить тренера. Он нажимает «Старт» и ведёт свой список учеников.',
  '/trainers — посмотреть действующих тренеров и ожидающие приглашения.',
  '/revoke — отозвать доступ всех приглашённых тренеров и отменить ожидающие приглашения.',
].join('\n');
const clientHelp = [
  'Ваш абонемент',
  '',
  '📋 Мой абонемент — покажет, сколько занятий у вас осталось.',
  '🔔 Включить напоминания — получать сообщение о тренировках каждый день в 10:00 по Москве.',
  '🔕 Выключить напоминания — остановить эти сообщения.',
].join('\n');

const cleanName = (name) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ');
const nameKey = (name) => cleanName(name).toLocaleLowerCase('ru').replaceAll('ё', 'е');
const balance = (client) => `${client.name} — осталось занятий: ${client.remaining}`;
const keepReply = (message) => ({ messages: [message], keep: true });

function hasAccess(state, userId) {
  return state.ownerId === userId || Boolean(state.trainerIds?.includes(userId));
}

function ownerClients(state) {
  return state.clientLists?.[state.ownerId]?.clients ?? [];
}

function linkedClient(state, userId) {
  return ownerClients(state).find((client) => client.telegramId === userId);
}

function handleClient(state, userId, input, command, argument) {
  const payload = argument.trim();
  let client = linkedClient(state, userId);
  if (command === 'start' && payload.startsWith('client_')) {
    const invited = ownerClients(state).find((item) =>
      item.telegramInvite?.token === payload && item.telegramInvite.expiresAt > Date.now());
    if (!invited || invited.telegramId || client) {
      return client
        ? 'К вашему аккаунту уже привязан абонемент. Нажмите «Мой абонемент».'
        : 'Ссылка недействительна или уже использована. Попросите тренера прислать новую.';
    }
    invited.telegramId = userId;
    delete invited.telegramInvite;
    client = invited;
    return `Абонемент привязан. ${balance(client)}. Напоминания можно включить на панели.`;
  }
  if (!client) return;
  if (input === buttons.help || command === 'help') return clientHelp;
  if (command === 'remind_on' || input === buttons.remindersOn) {
    client.remindersEnabled = true;
    return 'Напоминания включены. Бот отправляет их каждый день в 10:00 по Москве.';
  }
  if (command === 'remind_off' || input === buttons.remindersOff) {
    client.remindersEnabled = false;
    return 'Напоминания выключены.';
  }
  if (input === buttons.subscription || command === 'balance') return balance(client);
  return 'Нажмите «Мой абонемент», чтобы посмотреть остаток занятий.';
}

function migrateClientLists(state) {
  if (state.clientLists) return;
  state.clientLists = {};
  if (state.ownerId !== null) {
    state.clientLists[state.ownerId] = { clients: state.clients, visits: state.visits };
  }
  delete state.clients;
  delete state.visits;
  // An old reply to an invited trainer may contain shared client information.
  if (state.pending && state.pending.chatId !== state.ownerId) state.pending = null;
}

export function handle(state, message, setupCode, botUsername) {
  if (message?.chat?.type !== 'private' || !message.from || typeof message.text !== 'string') return;
  const input = message.text.trim();
  migrateClientLists(state);
  let [, command, argument = ''] = input.match(/^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/u) ?? [];

  if (state.ownerId === null) {
    if (command !== 'start' || !setupCode || argument.trim() !== setupCode) {
      return 'Для настройки отправьте команду /start с кодом из окна запуска.';
    }
    state.ownerId = message.from.id;
    return 'Доступ настроен. Выберите действие на панели или введите имя клиента для списания.';
  }
  if (!hasAccess(state, message.from.id)) {
    const clientReply = handleClient(state, message.from.id, input, command, argument);
    if (clientReply) return clientReply;
    if (command !== 'start') return;
    const username = message.from.username?.toLowerCase();
    const inviteIndex = username ? (state.invitedUsernames ?? []).indexOf(username) : -1;
    if (inviteIndex === -1) {
      return 'Попросите тренера прислать ссылку на ваш абонемент. Для доступа тренера обратитесь к владельцу бота.';
    }
    state.trainerIds ??= [];
    state.trainerIds.push(message.from.id);
    state.trainerUsernames ??= {};
    state.trainerUsernames[message.from.id] = message.from.username;
    state.invitedUsernames.splice(inviteIndex, 1);
    return 'Доступ выдан. Выберите действие на панели, чтобы вести свой список клиентов.';
  }

  if (message.from.id !== state.ownerId) {
    state.trainerUsernames ??= {};
    const username = message.from.username;
    if (username) {
      state.trainerUsernames[message.from.id] = username;
      const inviteIndex = state.invitedUsernames?.indexOf(username.toLowerCase()) ?? -1;
      if (inviteIndex >= 0) state.invitedUsernames.splice(inviteIndex, 1);
    } else {
      delete state.trainerUsernames[message.from.id];
    }
  }

  if (command === 'trainers' || command === 'invite' || command === 'revoke') {
    if (state.ownerId !== message.from.id) return 'Управлять доступом может владелец бота.';
    if (command === 'trainers') {
      const active = (state.trainerIds ?? []).map((id) => {
        const username = state.trainerUsernames?.[id];
        return username ? `@${username}` : `Telegram ID ${id}`;
      });
      const invited = (state.invitedUsernames ?? []).map((username) => `@${username}`);
      return ['Доступ активирован', ...(active.length ? active : ['Пока никого']),
        '', 'Ожидают /start', ...(invited.length ? invited : ['Пока никого'])];
    }
    if (command === 'revoke') {
      for (const id of state.trainerIds ?? []) delete state.actions?.[id];
      state.trainerIds = [];
      state.trainerUsernames = {};
      state.invitedUsernames = [];
      return keepReply('Доступ приглашённых тренеров отозван, ожидающие приглашения отменены.');
    }
    const [, username] = argument.trim().toLowerCase().match(/^@?([a-z][a-z0-9_]{0,31})$/u) ?? [];
    if (!username) return 'Укажите имя пользователя в Telegram. Пример: /invite @trainer_name';
    state.invitedUsernames ??= [];
    if (!state.invitedUsernames.includes(username)) state.invitedUsernames.push(username);
    return keepReply(`@${username} добавлен в список приглашённых. Тренеру нужно открыть этого бота и нажать «Старт» или отправить /start.`);
  }

  state.actions ??= state.action ? { [state.ownerId]: state.action } : {};
  delete state.action;
  const trainerId = message.from.id;
  const { clients, visits } = state.clientLists[trainerId] ??= { clients: [], visits: [] };
  const clientAction = input === buttons.clientLink && trainerId === state.ownerId
    ? 'clientlink'
    : clientActions.get(input);
  if (clientAction) {
    if (!clients.length) {
      delete state.actions[trainerId];
      return 'Клиентов пока нет. Сначала добавьте клиента.';
    }
    state.actions[trainerId] = { select: clientAction, page: 0 };
    return 'Выберите клиента из списка.';
  }
  if (input === buttons.add) {
    state.actions[trainerId] = 'add';
    return 'Введите имя и число занятий, например: Иван Петров 10';
  }
  if (input === buttons.cancel) {
    delete state.actions[trainerId];
    return 'Действие отменено. Выберите действие на панели.';
  }
  if (input === buttons.list) command = 'list';
  if (input === buttons.undo) command = 'undo';
  if (input === buttons.help) command = 'help';
  if (input === buttons.compact) {
    command = 'compact';
    argument = state.compactChats?.[trainerId] ? 'off' : 'on';
  }
  const pendingAction = state.actions[trainerId];
  if (pendingAction?.select && !input.startsWith('/')) {
    if (input === buttons.previous || input === buttons.next) {
      const lastPage = Math.ceil(clients.length / pageSize) - 1;
      const direction = input === buttons.next ? 1 : -1;
      pendingAction.page = Math.max(0, Math.min(lastPage, pendingAction.page + direction));
      return 'Выберите клиента из списка.';
    }
    const start = pendingAction.page * pageSize;
    const client = sortClients(clients).slice(start, start + pageSize)
      .find((item) => clientButton(item) === input);
    if (!client) return 'Нажмите на имя клиента в списке или выберите «Отмена».';
    if (pendingAction.select === 'topup') {
      state.actions[trainerId] = { topupKey: client.key };
      return `${balance(client)}. Введите число занятий для пополнения.`;
    }
    command = pendingAction.select;
    argument = client.name;
  }
  if (pendingAction?.topupKey !== undefined && !input.startsWith('/') && command === undefined) {
    const client = clients.find((item) => item.key === pendingAction.topupKey);
    if (!client) {
      delete state.actions[trainerId];
      return 'Клиент не найден. Выберите клиента заново.';
    }
    if (!/^[0-9]+$/u.test(input) || !Number.isSafeInteger(Number(input)) || Number(input) < 1) {
      return 'Введите целое число занятий больше нуля.';
    }
    command = 'topup';
    argument = `${client.name} ${input}`;
  }
  if (input === buttons.confirmDelete) {
    if (pendingAction?.deleteKey === undefined) return 'Сначала выберите клиента для удаления.';
    delete state.actions[trainerId];
    const index = clients.findIndex((client) => client.key === pendingAction.deleteKey);
    if (index === -1) return 'Клиент уже удалён.';
    const [client] = clients.splice(index, 1);
    state.clientLists[trainerId].visits = visits.filter((key) => key !== client.key);
    return keepReply(`Клиент удалён: ${client.name}.`);
  }
  if (pendingAction?.deleteKey !== undefined && !input.startsWith('/') && command === undefined) {
    return 'Нажмите «Подтвердить удаление» или «Отмена».';
  }
  const activeAction = !input.startsWith('/') && command === undefined ? state.actions[trainerId] : null;
  if (activeAction) {
    command = activeAction;
    argument = input;
  }
  delete state.actions[trainerId];

  const help = trainerId === state.ownerId ? ownerHelp : trainerHelp;
  switch (command) {
    case 'compact': {
      state.compactChats ??= {};
      if (argument === 'on') state.compactChats[trainerId] ??= {};
      if (argument === 'off') delete state.compactChats[trainerId];
      return state.compactChats[trainerId]
        ? 'Компактный режим включён. Нажмите кнопку ещё раз, чтобы выключить его.'
        : 'Компактный режим выключен. Нажмите кнопку ещё раз, чтобы включить его.';
    }
    case 'start':
    case 'menu':
      return 'Выберите действие на панели или введите имя клиента для списания.';
    case 'help':
      return help;
    case 'clientlink': {
      if (trainerId !== state.ownerId) return 'Ссылки для клиентов создаёт владелец бота.';
      const client = clients.find((item) => item.key === nameKey(argument));
      if (!client) return 'Клиент не найден. Выберите его через кнопку «Ссылка для клиента».';
      if (client.telegramId) return 'Этот абонемент уже привязан к Telegram.';
      if (!botUsername) return 'Сейчас не удалось создать ссылку. Попробуйте позже.';
      const token = 'client_' + randomBytes(18).toString('base64url');
      client.telegramInvite = { token, expiresAt: Date.now() + 90 * 86_400_000 };
      return {
        messages: [
          `Перешлите клиенту ${client.name} следующее сообщение с кнопкой.`,
          'Чтобы посмотреть остаток занятий, откройте бота и нажмите «Старт». Приглашение действует 90 дней и используется один раз.',
        ],
        inviteUrl: `tg://resolve?domain=${botUsername}&start=${token}`,
      };
    }
    case 'list':
      return clients.length
        ? sortClients(clients).map(balance)
        : 'Клиентов пока нет. Добавьте первого командой /add Иван Петров 10.';
    case 'add':
    case 'topup': {
      const [, rawName, rawCount] = argument.trim().match(/^(.+?)\s+([0-9]+)$/su) ?? [];
      const name = cleanName(rawName ?? '');
      const count = Number(rawCount);
      if (!name || name.length > 100 || name.startsWith('/') || !Number.isSafeInteger(count) || count < 1) {
        if (activeAction) state.actions[trainerId] = activeAction;
        return `Формат: /${command} Иван Петров 10. Укажите имя до 100 символов и целое число занятий больше нуля.`;
      }
      const client = clients.find((item) => item.key === nameKey(name));
      if (command === 'add') {
        if (client) return 'Такой клиент уже есть. Выберите «Пополнить» или используйте /topup.';
        const newClient = { key: nameKey(name), name, remaining: count };
        clients.push(newClient);
        return keepReply('Клиент добавлен. ' + balance(newClient));
      }
      if (!client) {
        if (activeAction) state.actions[trainerId] = activeAction;
        return 'Клиент не найден. Проверьте имя и попробуйте ещё раз.';
      }
      if (!Number.isSafeInteger(client.remaining + count + visits.filter((key) => key === client.key).length)) {
        return 'Слишком большое число занятий.';
      }
      client.remaining += count;
      return keepReply('Абонемент пополнен. ' + balance(client));
    }
    case 'undo': {
      const key = visits.pop();
      if (key === undefined) return 'Списаний для отмены нет.';
      const client = clients.find((item) => item.key === key);
      client.remaining += 1;
      return keepReply('Списание отменено. ' + balance(client));
    }
    case 'balance':
    case 'deduct':
    case 'delete':
    case undefined: {
      if (input.startsWith('/') && command === undefined) return help;
      const key = nameKey(command ? argument : input);
      if (!key) {
        if (activeAction) state.actions[trainerId] = activeAction;
        return 'Введите полное имя клиента.';
      }
      const client = clients.find((item) => item.key === key);
      if (!client) {
        if (activeAction) state.actions[trainerId] = activeAction;
        return 'Клиент не найден. Проверьте имя и попробуйте ещё раз.';
      }
      if (command === 'delete') {
        state.actions[trainerId] = { deleteKey: key };
        return `${balance(client)}. Удалить клиента и историю его списаний?`;
      }
      if (command === 'balance') return balance(client);
      if (client.remaining === 0) return `${client.name} — занятия закончились. Для пополнения используйте /topup.`;
      client.remaining -= 1;
      visits.push(client.key);
      return keepReply('Списано 1 занятие. ' + balance(client));
    }
    default:
      return help;
  }
}

function replyChunks(reply) {
  if (typeof reply === 'string') return [reply];
  const chunks = [];
  let chunk = '';
  for (const line of reply) {
    if (chunk.length + line.length + 1 > 4000) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += chunk ? '\n' + line : line;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function clientKeyboard(clients, page) {
  const sorted = sortClients(clients);
  const start = page * pageSize;
  const rows = sorted.slice(start, start + pageSize).map((client) => [clientButton(client)]);
  const navigation = [];
  if (page > 0) navigation.push(buttons.previous);
  if (start + pageSize < sorted.length) navigation.push(buttons.next);
  if (navigation.length) rows.push(navigation);
  rows.push([buttons.cancel]);
  return new Keyboard(rows).resized().persistent();
}

async function main() {
  const token = process.env.BOT_TOKEN?.trim();
  if (!/^\d+:[\w-]+$/u.test(token ?? '')) throw new Error('Укажите BOT_TOKEN в файле .env.');
  const directory = new URL('./data/', import.meta.url);
  const database = new URL('clients.json', directory);
  const temporary = new URL('clients.tmp', directory);
  await mkdir(directory, { recursive: true });
  let state;
  try {
    state = JSON.parse(await readFile(database, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { ownerId: null, clientLists: {}, lastUpdate: null, pending: null };
  }
  migrateClientLists(state);
  if (state.invite) {
    // Drop any queued legacy invitation containing a code that is no longer accepted.
    if (state.pending?.messages.some((message) => message.includes(`/start ${state.invite.code}`))) {
      state.pending = null;
    }
    delete state.invite;
  }

  const bot = new Bot(token, { client: { timeoutSeconds: 45 } });
  await bot.init();
  const webhook = await bot.api.getWebhookInfo();
  if (webhook.url) throw new Error('У бота настроен webhook. Для этого запуска нужен свободный бот.');
  const setupCode = state.ownerId === null ? randomBytes(12).toString('hex') : undefined;
  console.log(`Бот запущен: https://t.me/${bot.botInfo.username}`);
  if (setupCode) console.log(`Отправьте боту в личном чате: /start ${setupCode}`);

  async function save(next) {
    await writeFile(temporary, JSON.stringify(next, null, 2), 'utf8');
    await rename(temporary, database);
    state = next;
  }

  // Persist the update and its reply together before confirming it to Telegram.
  bot.use(async (ctx) => {
    const next = structuredClone(state);
    const reply = handle(next, ctx.message, setupCode, bot.botInfo.username);
    next.lastUpdate = { id: ctx.update.update_id, time: Date.now() };
    const action = next.actions?.[ctx.from?.id];
    next.pending = reply ? {
      chatId: ctx.chat.id,
      messages: replyChunks(reply.messages ?? reply),
      inviteUrl: reply.inviteUrl,
      compact: Boolean(next.compactChats?.[ctx.from.id]) && !reply.keep && !reply.inviteUrl,
      removeMessages: state.compactChats?.[ctx.from.id]?.messageIds ?? [],
      sentMessages: [],
      clientPage: action?.select ? action.page : undefined,
      keyboard: hasAccess(next, ctx.from.id)
        ? (action?.deleteKey !== undefined ? 'delete' : action ? 'cancel' : 'panel')
        : linkedClient(next, ctx.from.id) ? 'subscription' : null,
    } : null;
    await save(next);
  });

  while (true) {
    try {
      if (state.pending) {
        const pending = state.pending;
        const [message, ...remaining] = pending.messages;
        if (message === undefined) {
          for (const id of pending.removeMessages ?? []) {
            try {
              await bot.api.deleteMessage(pending.chatId, id);
            } catch (error) {
              if (!(error instanceof GrammyError) || ![400, 403].includes(error.error_code)) throw error;
            }
          }
          const next = structuredClone(state);
          const compact = next.compactChats?.[pending.chatId];
          if (compact) compact.messageIds = pending.sentMessages;
          next.pending = null;
          await save(next);
          continue;
        }
        let sentId;
        try {
          const keyboard = state.pending.keyboard;
          const clientPage = state.pending.clientPage;
          const inviteUrl = remaining.length === 0 ? state.pending.inviteUrl : undefined;
          const sent = await bot.api.sendMessage(state.pending.chatId, message, {
            reply_markup: inviteUrl
              ? new InlineKeyboard().url('Открыть мой абонемент', inviteUrl)
              : clientPage === undefined
              ? {
                  cancel: cancelKeyboard, delete: deleteKeyboard, subscription: subscriptionKeyboard,
                  panel: state.pending.chatId === state.ownerId ? ownerPanel : panel,
                }[keyboard]
              : clientKeyboard(state.clientLists[state.pending.chatId].clients, clientPage),
          });
          sentId = sent.message_id;
        } catch (error) {
          if (!(error instanceof GrammyError) || ![400, 403].includes(error.error_code)) throw error;
          console.error(error.message);
        }
        const sentMessages = pending.sentMessages ?? [];
        if (pending.compact && sentId) sentMessages.push(sentId);
        await save({
          ...state,
          pending: remaining.length || pending.compact || pending.removeMessages?.length
            ? { ...pending, messages: remaining, sentMessages }
            : null,
        });
        continue;
      }
      const day = reminderDay(Date.now());
      const recipient = day && ownerClients(state).find((client) =>
        client.telegramId && client.remindersEnabled && client.lastReminderDay !== day);
      if (recipient) {
        try {
          await bot.api.sendMessage(recipient.telegramId, reminderText);
        } catch (error) {
          if (!(error instanceof GrammyError) || ![400, 403].includes(error.error_code)) throw error;
          console.error(error.message);
        }
        const next = structuredClone(state);
        linkedClient(next, recipient.telegramId).lastReminderDay = day;
        await save(next);
      }
      const lastUpdate = state.lastUpdate;
      const updates = await bot.api.getUpdates({
        // After a week without updates, Telegram may pick a new random update ID.
        offset: lastUpdate && Date.now() - lastUpdate.time < 6 * 86_400_000 ? lastUpdate.id + 1 : 0,
        timeout: recipient ? 0 : 25,
        allowed_updates: ['message'],
      });
      for (const update of updates) {
        if (update.update_id === state.lastUpdate?.id) continue;
        try {
          await bot.handleUpdate(update);
        } catch (error) {
          throw error.error ?? error;
        }
        if (state.pending) break;
      }
    } catch (error) {
      if ([401, 409].includes(error.error_code) || error.code) throw error;
      console.error(error.message);
      await delay((error.parameters?.retry_after ?? 3) * 1000);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
