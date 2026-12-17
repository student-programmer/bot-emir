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
  schedule: '✉️ Разовая рассылка',
  scheduleContinue: '➡️ Выбрать дату отправки',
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
  .text(buttons.delete).text(buttons.clientLink).row()
  .text(buttons.schedule).row()
  .text(buttons.compact).text(buttons.help).resized().persistent();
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
  [buttons.clientLink, 'clientlink'],
  [buttons.schedule, 'schedule'],
]);
const pageSize = 8;
const clientButton = (client) => `👤 ${client.name}`;
const scheduleClientButton = (client, excluded) =>
  `${excluded.includes(client.key) ? '❌' : '✅'} ${client.name}`;
const sortClients = (clients) => [...clients].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
const selectableClients = (clients, action) =>
  action === 'schedule' ? clients.filter((client) => client.telegramId) : clients;
const scheduleFormat = 'ДД.ММ.ГГГГ ЧЧ:ММ';
const scheduleDate = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short',
});
const scheduleMonth = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'UTC', month: 'long', year: 'numeric',
});
const moscowOffset = 3 * 3_600_000;

function currentScheduleMonth(now) {
  const date = new Date(now + moscowOffset);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth());
}

function shiftScheduleMonth(month, direction) {
  const date = new Date(month);
  date.setUTCMonth(date.getUTCMonth() + direction);
  return date.getTime();
}

function calendarDays(month, now) {
  const count = (shiftScheduleMonth(month, 1) - month) / dayMs;
  const today = new Date(now + moscowOffset).toISOString().slice(0, 10);
  return Array.from({ length: count }, (_, index) => {
    const iso = new Date(month + index * dayMs).toISOString().slice(0, 10);
    return iso >= today ? iso.split('-').reverse().join('.') : null;
  }).filter(Boolean);
}

function calendarKeyboard(month, now) {
  const days = calendarDays(month, now);
  const rows = [];
  for (let index = 0; index < days.length; index += 4) {
    rows.push(days.slice(index, index + 4).map((date) => date.slice(0, 2)));
  }
  rows.push(month > currentScheduleMonth(now) ? [buttons.previous, buttons.next] : [buttons.next]);
  rows.push([buttons.cancel]);
  return new Keyboard(rows).resized().persistent();
}

function calendarPrompt(month) {
  return `Выберите день отправки · ${scheduleMonth.format(month)}. Можно также ввести дату и время по Москве в формате ${scheduleFormat}.`;
}

function scheduleSelectionPrompt(clients, excluded) {
  const count = clients.filter((client) => !excluded.includes(client.key)).length;
  return `Выбрано получателей: ${count} из ${clients.length}. Нажмите на имя, чтобы исключить клиента или вернуть его в список. Затем нажмите «Выбрать дату отправки».`;
}

function parseScheduleDate(input) {
  const [, day, month, year, hour, minute] =
    input.match(/^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})$/u) ?? [];
  if (!year) return NaN;
  const timestamp = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:00+03:00`);
  if (!Number.isFinite(timestamp)) return NaN;
  const expected = `${year}-${month}-${day}T${hour}:${minute}:00.000Z`;
  return new Date(timestamp + moscowOffset).toISOString() === expected ? timestamp : NaN;
}

const trainerHelp = [
  'Учёт занятий',
  '',
  '➕ Добавить клиента — введите имя, фамилию и число занятий, например «Иван Петров 10».',
  '✅ Списать занятие — выберите клиента, чтобы списать одно занятие.',
  '👥 Клиенты — покажет ваш список учеников, остатки и сроки действия занятий.',
  '📋 Остаток — выберите клиента, чтобы посмотреть остаток и сроки действия занятий.',
  '🔄 Пополнить — выберите клиента и введите число занятий, которое хотите добавить.',
  'Занятия действуют 30 календарных дней с момента добавления. У каждого пополнения свой срок.',
  '↩️ Отменить списание — вернёт одно занятие по последнему списанию.',
  '🗑 Удалить клиента — выберите клиента и подтвердите удаление его записи и истории списаний.',
  '🔗 Ссылка для клиента — выберите ученика и перешлите ему сообщение с кнопкой «Открыть мой абонемент». Приглашение одноразовое и действует 90 дней.',
  '✉️ Разовая рассылка — все клиенты с привязанным Telegram выбраны сразу. Нажмите на имена, чтобы изменить список получателей, затем выберите дату и время по Москве и введите текст.',
  '🧹 Компактный режим — включает или выключает замену служебных ответов. Подтверждения и приглашения остаются в чате.',
  '',
  'В длинном списке используйте «Назад» и «Вперёд». Кнопка «Отмена» вернёт вас в меню. Команда /menu тоже открывает меню.',
].join('\n');
const ownerHelp = [
  trainerHelp,
  '',
  'Приглашения и доступ',
  '',
  '/invite @username — пригласить тренера. Он нажимает «Старт» и ведёт свой список учеников.',
  '/trainers — посмотреть действующих тренеров и ожидающие приглашения.',
  '/revoke — отозвать доступ всех приглашённых тренеров и отменить ожидающие приглашения.',
].join('\n');
const clientHelp = [
  'Ваш абонемент',
  '',
  '📋 Мой абонемент — покажет, сколько занятий у вас осталось и до какого числа они действуют.',
  'Занятия действуют 30 календарных дней с момента добавления.',
  '🔔 Включить напоминания — получать сообщение о тренировках каждый день в 10:00 по Москве.',
  '🔕 Выключить напоминания — остановить эти сообщения.',
].join('\n');

const cleanName = (name) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ');
const nameKey = (name) => cleanName(name).toLocaleLowerCase('ru').replaceAll('ё', 'е');
const dayMs = 86_400_000;
const lessonDuration = 30 * dayMs;
const lessonDate = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric',
});
const visitKey = (visit) => visit.clientKey ?? visit;
const availableLessons = (client, now) => (client.remaining ?? 0) +
  (client.lessonBatches ?? []).reduce((total, batch) => total + (batch.expiresAt > now ? batch.count : 0), 0);
const balance = (client, now) => `${client.name} — осталось занятий: ${availableLessons(client, now)}`;

function subscriptionDetails(client, now) {
  const lines = [balance(client, now)];
  for (const { count, expiresAt } of client.lessonBatches ?? []) {
    if (count > 0 && expiresAt > now) {
      const start = lessonDate.format(expiresAt - lessonDuration);
      const end = lessonDate.format(expiresAt);
      lines.push(`• Занятий: ${count}, действуют с ${start} до ${end}`);
    }
  }
  if (client.remaining > 0) lines.push(`• Занятий без срока действия: ${client.remaining}`);
  return lines;
}

const keepReply = (message) => ({ messages: [message], keep: true });

function addLessons(client, count, expiresAt, now) {
  client.lessonBatches = (client.lessonBatches ?? []).filter((batch) => batch.expiresAt > now);
  const batch = client.lessonBatches.find((item) => item.expiresAt === expiresAt);
  if (batch) {
    batch.count += count;
  } else {
    client.lessonBatches.push({ count, expiresAt });
    client.lessonBatches.sort((a, b) => a.expiresAt - b.expiresAt);
  }
}

function hasAccess(state, userId) {
  return state.ownerId === userId || Boolean(state.trainerIds?.includes(userId));
}

function allClients(state) {
  return Object.values(state.clientLists).flatMap(({ clients }) => clients ?? []);
}

function linkedClient(state, userId) {
  return allClients(state).find((client) => client.telegramId === userId);
}

function handleClient(state, userId, input, command, argument, now) {
  const payload = argument.trim();
  let client = linkedClient(state, userId);
  if (command === 'start' && payload.startsWith('client_')) {
    const invited = allClients(state).find((item) =>
      item.telegramInvite?.token === payload && item.telegramInvite.expiresAt > Date.now());
    if (!invited || invited.telegramId || client) {
      return client
        ? 'К вашему аккаунту уже привязан абонемент. Нажмите «Мой абонемент».'
        : 'Ссылка недействительна или уже использована. Попросите тренера прислать новую.';
    }
    invited.telegramId = userId;
    delete invited.telegramInvite;
    client = invited;
    return ['Абонемент привязан.', ...subscriptionDetails(client, now), 'Напоминания можно включить на панели.'];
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
  if (input === buttons.subscription || command === 'balance') return subscriptionDetails(client, now);
  return 'Нажмите «Мой абонемент», чтобы посмотреть остаток занятий.';
}

function migrateClientLists(state) {
  if (state.clientLists) return;
  state.clientLists = {};
  if (state.ownerId !== null) {
    state.clientLists[state.ownerId] = { clients: state.clients ?? [], visits: state.visits ?? [] };
  }
  delete state.clients;
  delete state.visits;
  // An old reply to an invited trainer may contain shared client information.
  if (state.pending && state.pending.chatId !== state.ownerId) state.pending = null;
}

export function handle(state, message, setupCode, botUsername, now = Date.now()) {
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
    const clientReply = handleClient(state, message.from.id, input, command, argument, now);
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
      for (const id of state.trainerIds ?? []) {
        delete state.actions?.[id];
        for (const client of state.clientLists[id]?.clients ?? []) delete client.scheduledMessages;
      }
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
  const pendingAction = state.actions[trainerId];
  if ((pendingAction?.scheduleKeys || pendingAction?.scheduleKey !== undefined) &&
      command !== 'menu' && input !== buttons.cancel) {
    const keys = pendingAction.scheduleKeys ?? [pendingAction.scheduleKey];
    const recipients = clients.filter((client) => client.telegramId && keys.includes(client.key));
    if (!recipients.length) {
      delete state.actions[trainerId];
      return 'Клиент больше не доступен для отправки.';
    }
    if (pendingAction.sendAt === undefined) {
      if (pendingAction.calendarMonth !== undefined && !pendingAction.selectedDate) {
        const month = Math.max(pendingAction.calendarMonth, currentScheduleMonth(now));
        if (input === buttons.previous || input === buttons.next) {
          pendingAction.calendarMonth = Math.max(currentScheduleMonth(now),
            shiftScheduleMonth(month, input === buttons.next ? 1 : -1));
          return calendarPrompt(pendingAction.calendarMonth);
        }
        const date = calendarDays(month, now).find((day) => day.slice(0, 2) === input);
        if (date) {
          pendingAction.selectedDate = date;
          return `Выбрано ${date}. Введите время по Москве в формате ЧЧ:ММ, например 19:30.`;
        }
      }
      const sendAt = parseScheduleDate(pendingAction.selectedDate && /^\d{2}:\d{2}$/u.test(input)
        ? `${pendingAction.selectedDate} ${input}` : input);
      if (!(sendAt > now)) {
        return pendingAction.selectedDate
          ? `Введите будущее время по Москве в формате ЧЧ:ММ или новую дату и время в формате ${scheduleFormat}.`
          : `Выберите день или введите будущую дату и время по Москве в формате ${scheduleFormat}.`;
      }
      pendingAction.sendAt = sendAt;
      return 'Введите текст сообщения для клиента.';
    }
    if (pendingAction.sendAt <= now) {
      delete pendingAction.sendAt;
      delete pendingAction.selectedDate;
      pendingAction.calendarMonth = currentScheduleMonth(now);
      return `Это время уже прошло. ${calendarPrompt(pendingAction.calendarMonth)}`;
    }
    if (!input || input.length > 4096) return 'Введите текст длиной от 1 до 4096 символов.';
    for (const client of recipients) {
      client.scheduledMessages ??= [];
      client.scheduledMessages.push({ sendAt: pendingAction.sendAt, text: input });
    }
    delete state.actions[trainerId];
    return keepReply(`Сообщение запланировано на ${scheduleDate.format(pendingAction.sendAt)} по Москве. Получателей: ${recipients.length}.`);
  }
  const clientAction = clientActions.get(input);
  if (clientAction) {
    if (!clients.length) {
      delete state.actions[trainerId];
      return 'Клиентов пока нет. Сначала добавьте клиента.';
    }
    if (!selectableClients(clients, clientAction).length) {
      delete state.actions[trainerId];
      return 'Пока ни один клиент не привязал Telegram. Отправьте клиенту ссылку на абонемент.';
    }
    state.actions[trainerId] = { select: clientAction, page: 0 };
    if (clientAction === 'schedule') {
      state.actions[trainerId].excluded = [];
      return scheduleSelectionPrompt(selectableClients(clients, clientAction), []);
    }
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
  if (pendingAction?.select && !input.startsWith('/')) {
    const eligible = selectableClients(clients, pendingAction.select);
    const selectingRecipients = pendingAction.select === 'schedule';
    const excluded = selectingRecipients ? (pendingAction.excluded ??= []) : null;
    if (selectingRecipients && input === buttons.scheduleContinue) {
      const scheduleKeys = eligible.filter((client) => !excluded.includes(client.key)).map((client) => client.key);
      if (!scheduleKeys.length) return 'Выберите хотя бы одного получателя, нажав на его имя.';
      const calendarMonth = currentScheduleMonth(now);
      state.actions[trainerId] = { scheduleKeys, calendarMonth };
      return `Получателей: ${scheduleKeys.length}. ${calendarPrompt(calendarMonth)}`;
    }
    if (input === buttons.previous || input === buttons.next) {
      const lastPage = Math.ceil(eligible.length / pageSize) - 1;
      const direction = input === buttons.next ? 1 : -1;
      pendingAction.page = Math.max(0, Math.min(lastPage, pendingAction.page + direction));
      return selectingRecipients ? scheduleSelectionPrompt(eligible, excluded) : 'Выберите клиента из списка.';
    }
    const start = pendingAction.page * pageSize;
    const client = sortClients(eligible).slice(start, start + pageSize)
      .find((item) => (selectingRecipients ? scheduleClientButton(item, excluded) : clientButton(item)) === input);
    if (!client) return 'Нажмите на имя клиента в списке или выберите «Отмена».';
    if (selectingRecipients) {
      const index = excluded.indexOf(client.key);
      if (index === -1) excluded.push(client.key);
      else excluded.splice(index, 1);
      return scheduleSelectionPrompt(eligible, excluded);
    }
    if (pendingAction.select === 'topup') {
      state.actions[trainerId] = { topupKey: client.key };
      return `${balance(client, now)}. Введите число занятий для пополнения.`;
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
    state.clientLists[trainerId].visits = visits.filter((visit) => visitKey(visit) !== client.key);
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
        ? sortClients(clients).flatMap((client) => subscriptionDetails(client, now))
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
        const newClient = { key: nameKey(name), name, remaining: 0 };
        addLessons(newClient, count, now + lessonDuration, now);
        clients.push(newClient);
        return keepReply('Клиент добавлен. ' + balance(newClient, now));
      }
      if (!client) {
        if (activeAction) state.actions[trainerId] = activeAction;
        return 'Клиент не найден. Проверьте имя и попробуйте ещё раз.';
      }
      const restorable = visits.filter((visit) =>
        visitKey(visit) === client.key && (visit.expiresAt === undefined || visit.expiresAt > now)).length;
      if (!Number.isSafeInteger(availableLessons(client, now) + count + restorable)) {
        return 'Слишком большое число занятий.';
      }
      addLessons(client, count, now + lessonDuration, now);
      return keepReply('Абонемент пополнен. ' + balance(client, now));
    }
    case 'undo': {
      const visit = visits.pop();
      if (visit === undefined) return 'Списаний для отмены нет.';
      const client = clients.find((item) => item.key === visitKey(visit));
      if (visit.expiresAt === undefined) {
        client.remaining += 1;
      } else if (visit.expiresAt > now) {
        addLessons(client, 1, visit.expiresAt, now);
      } else {
        return keepReply('Списание отменено. Срок занятия истёк, поэтому остаток не изменился.');
      }
      return keepReply('Списание отменено. ' + balance(client, now));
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
        return `${balance(client, now)}. Удалить клиента и историю его списаний?`;
      }
      if (command === 'balance') return subscriptionDetails(client, now);
      if (availableLessons(client, now) === 0) return `${client.name} — занятия закончились. Для пополнения используйте /topup.`;
      const batch = client.lessonBatches?.find((item) => item.expiresAt > now && item.count > 0);
      if (batch) {
        batch.count -= 1;
        visits.push({ clientKey: client.key, expiresAt: batch.expiresAt });
      } else {
        client.remaining -= 1;
        visits.push(client.key);
      }
      return keepReply('Списано 1 занятие. ' + balance(client, now));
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

function clientKeyboard(clients, page, excluded) {
  const sorted = sortClients(clients);
  const start = page * pageSize;
  const rows = sorted.slice(start, start + pageSize).map((client) =>
    [excluded ? scheduleClientButton(client, excluded) : clientButton(client)]);
  const navigation = [];
  if (page > 0) navigation.push(buttons.previous);
  if (start + pageSize < sorted.length) navigation.push(buttons.next);
  if (navigation.length) rows.push(navigation);
  if (excluded) rows.push([buttons.scheduleContinue]);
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
      clientSelection: action?.select,
      excludedRecipients: action?.select === 'schedule' ? action.excluded ?? [] : undefined,
      calendarMonth: action?.sendAt === undefined && !action?.selectedDate ? action?.calendarMonth : undefined,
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
              : pending.calendarMonth !== undefined
              ? calendarKeyboard(pending.calendarMonth, Date.now())
              : clientPage === undefined
              ? {
                  cancel: cancelKeyboard, delete: deleteKeyboard, subscription: subscriptionKeyboard,
                  panel,
                }[keyboard]
              : clientKeyboard(selectableClients(state.clientLists[pending.chatId].clients,
                  pending.clientSelection), clientPage, pending.excludedRecipients),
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
      const now = Date.now();
      let nextSendAt = Infinity;
      for (const client of allClients(state)) {
        for (const message of client.scheduledMessages ?? []) {
          if (message.sendAt < nextSendAt) nextSendAt = message.sendAt;
        }
      }
      if (nextSendAt <= now) {
        const next = structuredClone(state);
        const client = allClients(next).find((item) =>
          item.scheduledMessages?.some((message) => message.sendAt === nextSendAt));
        const index = client.scheduledMessages.findIndex((message) => message.sendAt === nextSendAt);
        const [message] = client.scheduledMessages.splice(index, 1);
        try {
          await bot.api.sendMessage(client.telegramId, message.text);
        } catch (error) {
          if (!(error instanceof GrammyError) || ![400, 403].includes(error.error_code)) throw error;
          console.error(error.message);
        }
        await save(next);
        continue;
      }
      const day = reminderDay(now);
      const recipient = day && allClients(state).find((client) =>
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
        timeout: recipient ? 0 : Math.min(25, Math.max(1, Math.ceil((nextSendAt - Date.now()) / 1000))),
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
