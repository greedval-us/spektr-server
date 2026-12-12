import { cleanupReasons } from '../contracts/transport.js';

export const cleanupMessages = Object.freeze({
  [cleanupReasons.interrupted]: 'Очистка прервана. Проверьте диалоги перед повторной очисткой.',
  [cleanupReasons.remaining]: 'Часть диалогов осталась в аккаунте. Проверьте список.',
  [cleanupReasons.sync]: 'Не удалось обновить список групп и каналов.',
  [cleanupReasons.limited]: 'Telegram ограничил частоту запросов. Повторите очистку позже.',
  [cleanupReasons.unresolved]: 'Остались незавершённые заявки на вступление.',
});
