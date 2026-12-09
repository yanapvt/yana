import { assertExpectedRevision, PersistenceError } from './Persistence.js';
import { pool } from '../db/connection.js';
import type { PoolClient } from 'pg';
import { appendWorkflowTransition } from './WorkflowTransitionAudit.js';
import type { LogisticsSearchSession } from '../services/logisticsSearchSessionService.js';

const LOGISTICS_SESSIONS_KEY = 'yanaLogisticsSearchSessions';

export interface LogisticsSearchSessionRepository {
  upsert(session: LogisticsSearchSession, expectedRevision?: number, transaction?: PoolClient): Promise<void>;
  findLatestActiveByUserId(userId: string, transaction?: PoolClient): Promise<LogisticsSearchSession | null>;
  clearActiveByUserId(userId: string): Promise<void>;
}

export class PostgresLogisticsSearchSessionRepository
  implements LogisticsSearchSessionRepository
{
  /** A supplied client is owned by the caller, including commit and rollback. */
  async upsert(session: LogisticsSearchSession, expectedRevision?: number, transaction?: PoolClient): Promise<void> {
    const phoneNumber = normalizePhoneNumber(session.whatsappUserId);
    const client = transaction ?? await pool.connect();

    try {
      if (!transaction) await client.query('BEGIN');
      const userResult = await client.query<{ user_id: string }>(
        `SELECT user_id FROM users WHERE phone_number = $1`,
        [phoneNumber]
      );
      const databaseUserId = userResult.rows[0]?.user_id;
      if (!databaseUserId) throw new PersistenceError();

      await client.query(
        `INSERT INTO user_preferences (
           user_id,
           tts_enabled,
           proactive_messaging_enabled,
           notification_preferences,
           created_at,
           updated_at
         )
         VALUES ($1, false, false, '{}', NOW(), NOW())
         ON CONFLICT (user_id) DO NOTHING`,
        [databaseUserId]
      );

      const preferencesResult = await client.query<PreferencesRow>(
        `SELECT notification_preferences
         FROM user_preferences
         WHERE user_id = $1
         FOR UPDATE`,
        [databaseUserId]
      );
      const notificationPreferences = readPreferences(preferencesResult.rows[0]);
      const expected = expectedRevision ?? session.revision ?? 0;
      assertExpectedRevision(readPersistedSessions(notificationPreferences), session, expected);
      session = { ...session, revision: expected + 1 };
      const sessions = readPersistedSessions(notificationPreferences).filter(
        (persisted) => persisted.whatsappUserId !== session.whatsappUserId
      );

      await client.query(
        `UPDATE user_preferences
         SET notification_preferences = $2::jsonb,
             updated_at = NOW()
         WHERE user_id = $1`,
        [
          databaseUserId,
          JSON.stringify({
            ...notificationPreferences,
            [LOGISTICS_SESSIONS_KEY]: [...sessions, session].slice(-10),
          }),
        ]
      );
      await appendWorkflowTransition(client, 'logistics', session);
      if (!transaction) await client.query('COMMIT');
    } catch (error) {
      if (!transaction) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (!transaction) client.release();
    }
  }

  async findLatestActiveByUserId(userId: string, transaction?: PoolClient): Promise<LogisticsSearchSession | null> {
    const phoneNumber = normalizePhoneNumber(userId);
    const result = await (transaction ?? pool).query<PreferencesRow>(
      `SELECT user_preferences.notification_preferences
       FROM users
       JOIN user_preferences ON user_preferences.user_id = users.user_id
       WHERE users.phone_number = $1`,
      [phoneNumber]
    );
    const sessions = readPersistedSessions(readPreferences(result.rows[0]))
      .filter((session) => session.whatsappUserId === userId && session.state !== 'reset')
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

    if (sessions.length > 1) throw new PersistenceError('conflict');
    return sessions[0] ?? null;
  }

  async clearActiveByUserId(userId: string): Promise<void> {
    const active = await this.findLatestActiveByUserId(userId);
    if (!active) return;

    await this.upsert({
      ...active,
      state: 'reset',
      stage: 'reset',
      updatedAt: new Date().toISOString(),
    });
  }
}

interface PreferencesRow {
  notification_preferences: unknown;
}

function normalizePhoneNumber(userId: string): string {
  return userId.startsWith('whatsapp:') ? userId.slice('whatsapp:'.length) : userId;
}

function readPreferences(row?: PreferencesRow): Record<string, unknown> {
  return isRecord(row?.notification_preferences) ? row.notification_preferences : {};
}

function readPersistedSessions(
  notificationPreferences: Record<string, unknown>
): LogisticsSearchSession[] {
  const sessions = notificationPreferences[LOGISTICS_SESSIONS_KEY];
  return Array.isArray(sessions) ? sessions.filter(isLogisticsSearchSession) : [];
}

function isLogisticsSearchSession(value: unknown): value is LogisticsSearchSession {
  return (
    isRecord(value) &&
    typeof value.whatsappUserId === 'string' &&
    typeof value.state === 'string' &&
    typeof value.updatedAt === 'string'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
