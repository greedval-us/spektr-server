export type TelegramFailure = {
  operation: 'login' | 'connect' | 'rpc' | 'updates';
  error: unknown;
  method?: string | undefined;
  userId?: string | undefined;
  accountName?: string | undefined;
  retryAt?: string | undefined;
};

export type RecordTelegramError = (event: TelegramFailure) => Promise<void>;
