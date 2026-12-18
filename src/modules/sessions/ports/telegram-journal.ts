export type TelegramFailure = {
  operation: 'login' | 'connect' | 'rpc' | 'updates';
  error: unknown;
  stage?: 'transport' | 'identity';
  method?: string | undefined;
  userId?: string | undefined;
  accountName?: string | undefined;
  retryAt?: string | undefined;
};

export type RecordTelegramError = (event: TelegramFailure) => Promise<void>;
