export function readPositiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, maximum = 2_147_483_647) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > maximum) {
    throw new Error(`${name} должен быть целым числом от 1 до ${maximum}`);
  }
  return Number(raw);
}
