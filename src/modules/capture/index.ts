import type { Pool } from 'pg';
import { createCaptureApplication } from './application/service.ts';
import { PostgresCapture } from './infrastructure/postgres-capture.ts';

export function createCaptureService(pool: Pool) {
  return createCaptureApplication(new PostgresCapture(pool));
}
