import { assertExpectedRevision, PersistenceError } from './Persistence.js';
import { pool } from '../db/connection.js';
import type { PoolClient } from 'pg';
import { appendWorkflowTransition } from './WorkflowTransitionAudit.js';
import type { ItinerarySession } from '../services/itinerarySessionService.js';

const ITINERARY_SESSIONS_KEY = 'yanaItinerarySessions';

export interface ItinerarySessionRepository {
  findByWorkspaceTokenHash?(tokenHash: string): Promise<ItinerarySession | null>;
  upsert(session: ItinerarySession, expectedRevision?: number, transaction?: PoolClient): Promise<void>;
  findLatestActiveByUserId(userId: string, transaction?: PoolClient): Promise<ItinerarySession | null>;
  clearActiveByUserId(userId: string): Promise<void>;
}

export class PostgresItinerarySessionRepository implements ItinerarySessionRepository {
  async findByWorkspaceTokenHash(tokenHash: string): Promise<ItinerarySession | null> {
    const result = await pool.query<{ session: ItinerarySession }>(
      `SELECT trip AS session FROM user_preferences,
       LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(notification_preferences->'yanaItinerarySessions')='array'
         THEN notification_preferences->'yanaItinerarySessions' ELSE '[]'::jsonb END) AS entries(trip)
       WHERE trip->'workspaceAccess'->>'tokenHash'=$1 AND trip->>'state' <> 'completed'
         AND (trip->>'expiresAt')::timestamptz > NOW() LIMIT 1`, [tokenHash]
    );
    return result.rows[0]?.session ?? null;
  }
  async upsert(session: ItinerarySession, expectedRevision?: number, transaction?: PoolClient): Promise<void> {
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
            [ITINERARY_SESSIONS_KEY]: [...sessions, session].slice(-10),
          }),
        ]
      );
      await appendWorkflowTransition(client, 'itinerary', session);
      if (!transaction) await client.query('COMMIT');
    } catch (error) {
      if (!transaction) await client.query('ROLLBACK');
      throw error;
    } finally {
      if (!transaction) client.release();
    }
  }

  async findLatestActiveByUserId(userId: string, transaction?: PoolClient): Promise<ItinerarySession | null> {
    const phoneNumber = normalizePhoneNumber(userId);
    const result = await (transaction ?? pool).query<PreferencesRow>(
      `SELECT user_preferences.notification_preferences
       FROM users
       JOIN user_preferences ON user_preferences.user_id = users.user_id
       WHERE users.phone_number = $1`,
      [phoneNumber]
    );
    const sessions = readPersistedSessions(readPreferences(result.rows[0]))
      .filter((session) => session.whatsappUserId === userId && session.state !== 'completed')
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

    if (sessions.length > 1) throw new PersistenceError('conflict');
    return sessions[0] ?? null;
  }

  async clearActiveByUserId(userId: string): Promise<void> {
    const active = await this.findLatestActiveByUserId(userId);
    if (!active) return;

    await this.upsert({
      ...active,
      state: 'completed',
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
): ItinerarySession[] {
  const sessions = notificationPreferences[ITINERARY_SESSIONS_KEY];
  return Array.isArray(sessions) ? sessions.filter(isItinerarySession) : [];
}

function isItinerarySession(value: unknown): value is ItinerarySession {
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
