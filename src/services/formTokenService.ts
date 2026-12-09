import crypto from 'crypto';
import type { FormType } from '../types/forms.js';
import { pool } from '../db/connection.js';

export interface FormTokenRecord {
  requestId?: string;
  workflowRevision?: number;
  workflowId?: string;
  conversationId?: string;
  resultId?: string;
  resultPlaceId?: string;
  resultAction?: 'ask_about_result';
  userId: string;
  formType: FormType;
  expiresAt: Date;
}

export interface FormTokenOptions {
  ttlMinutes?: number;
}

interface StoredToken extends FormTokenRecord {
  csrfHashes: Set<string>;
  consumed: boolean;
}

const DEFAULT_TOKEN_TTL_MINUTES = 60 * 24;

export class FormTokenService {
  private readonly tokens = new Map<string, StoredToken>();

  /** Website result actions are shared across app instances and survive restarts.
   * Only token digests are stored; the short-lived form row references the
   * existing user identity and never authorizes a booking or provider action. */
  async createWebsiteResultActionToken(userId: string, formType: FormType, binding: {
    conversationId: string; workflowId: string; workflowRevision: number; resultId: string; resultPlaceId: string;
    action: 'ask_about_result'; ttlMinutes?: number;
  }): Promise<string | null> {
    const token = crypto.randomBytes(32).toString('base64url');
    const phoneNumber = userId.startsWith('whatsapp:') ? userId.slice('whatsapp:'.length) : userId;
    const ttlMinutes = binding.ttlMinutes ?? 30;
    await pool.query('DELETE FROM website_result_action_tokens WHERE expires_at <= NOW()');
    const result = await pool.query<{ user_id: string }>(
      'SELECT user_id FROM users WHERE phone_number = $1', [phoneNumber]);
    const databaseUserId = result.rows[0]?.user_id;
    if (!databaseUserId) return null;
    await pool.query(
      `INSERT INTO website_result_action_tokens
        (token_hash, user_id, form_type, conversation_id, workflow_id, workflow_revision, result_id, result_place_id, action, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW() + ($10::text || ' minutes')::interval)`,
      [this.hash(token), databaseUserId, formType, binding.conversationId, binding.workflowId, binding.workflowRevision,
        binding.resultId, binding.resultPlaceId, binding.action, String(ttlMinutes)]);
    return token;
  }

  async resolveWebsiteResultActionToken(token: string): Promise<FormTokenRecord | null> {
    if (!token) return null;
    const result = await pool.query<{ phone_number: string; form_type: FormType; conversation_id: string; workflow_id: string;
      workflow_revision: number; result_id: string; result_place_id: string; action: 'ask_about_result'; expires_at: Date }>(
      `SELECT u.phone_number, t.form_type, t.conversation_id, t.workflow_id, t.workflow_revision, t.result_id,
              t.result_place_id, t.action, t.expires_at
         FROM website_result_action_tokens t JOIN users u ON u.user_id=t.user_id
        WHERE t.token_hash=$1 AND t.expires_at>NOW() AND t.revoked_at IS NULL`, [this.hash(token)]);
    const row = result.rows[0];
    return row ? { userId: `whatsapp:${row.phone_number}`, formType: row.form_type, conversationId: row.conversation_id,
      workflowId: row.workflow_id,
      workflowRevision: row.workflow_revision, resultId: row.result_id, resultPlaceId: row.result_place_id,
      resultAction: row.action, expiresAt: row.expires_at } : null;
  }

  async createWebsiteResultActionCsrf(token: string): Promise<string | null> {
    const csrf = crypto.randomBytes(32).toString('base64url');
    const result = await pool.query(
      `UPDATE website_result_action_tokens SET csrf_hashes=array_append(csrf_hashes,$2)
        WHERE token_hash=$1 AND expires_at>NOW() AND revoked_at IS NULL`, [this.hash(token), this.hash(csrf)]);
    return result.rowCount === 1 ? csrf : null;
  }

  /** Atomic consume allows a nonce to be used once across all app instances.
   * A fresh nonce can be issued for a safe retry; canonical event idempotency
   * prevents the action from being applied twice. */
  async verifyAndConsumeWebsiteResultActionCsrf(token: string, csrf: string): Promise<boolean> {
    if (!token || !csrf) return false;
    const result = await pool.query(
      `UPDATE website_result_action_tokens
          SET csrf_hashes=array_remove(csrf_hashes,$2)
        WHERE token_hash=$1 AND expires_at>NOW() AND revoked_at IS NULL AND $2=ANY(csrf_hashes)`,
      [this.hash(token), this.hash(csrf)]);
    return result.rowCount === 1;
  }

  async revokeWebsiteResultActionToken(token: string): Promise<boolean> {
    if (!token) return false;
    const result = await pool.query(
      `UPDATE website_result_action_tokens SET revoked_at=NOW(), csrf_hashes='{}'
        WHERE token_hash=$1 AND revoked_at IS NULL`, [this.hash(token)]);
    return result.rowCount === 1;
  }

  createToken(userId: string, formType: FormType, options: FormTokenOptions = {}): string {
    const token = crypto.randomBytes(32).toString('base64url');
    const ttlMinutes = options.ttlMinutes ?? DEFAULT_TOKEN_TTL_MINUTES;

    this.tokens.set(this.hash(token), {
      requestId: crypto.randomUUID(),
      userId,
      formType,
      expiresAt: new Date(Date.now() + ttlMinutes * 60 * 1000),
      csrfHashes: new Set<string>(),
      consumed: false,
    });

    return token;
  }

  resolveToken(token: string, formType?: FormType): FormTokenRecord | null {
    const record = this.getValidToken(token, formType);
    if (!record) {
      return null;
    }

    return {
      requestId: record.requestId,
      workflowRevision: record.workflowRevision,
      workflowId: record.workflowId,
      conversationId: record.conversationId,
      resultId: record.resultId,
      resultPlaceId: record.resultPlaceId,
      resultAction: record.resultAction,
      userId: record.userId,
      formType: record.formType,
      expiresAt: record.expiresAt,
    };
  }

  bindRevision(token: string, formType: FormType, revision: number, workflowId?: string): void {
    const record = this.getValidToken(token, formType);
    if (record && record.workflowRevision === undefined) {
      record.workflowRevision = revision;
      record.workflowId = workflowId;
    }
  }

  /** Bind a short-lived web selection link to one result and its workflow
   * revision. The opaque form token is the bearer identity; client fields are
   * still revalidated against current workflow state before canonical handling. */
  bindResultAction(token: string, formType: FormType, binding: {
    conversationId: string; workflowId: string; workflowRevision: number; resultId: string; resultPlaceId: string;
    action: 'ask_about_result';
  }): boolean {
    const record = this.getValidToken(token, formType);
    if (!record || !binding.workflowId || !binding.resultId || !binding.resultPlaceId ||
        !Number.isSafeInteger(binding.workflowRevision) || binding.workflowRevision < 0 ||
        (record.workflowId !== undefined && record.workflowId !== binding.workflowId) ||
        (record.workflowRevision !== undefined && record.workflowRevision !== binding.workflowRevision)) return false;
    record.workflowId = binding.workflowId;
    record.conversationId = binding.conversationId;
    record.workflowRevision = binding.workflowRevision;
    record.resultId = binding.resultId;
    record.resultPlaceId = binding.resultPlaceId;
    record.resultAction = binding.action;
    return true;
  }

  createCsrfToken(token: string, formType: FormType): string | null {
    const record = this.getValidToken(token, formType);
    if (!record) {
      return null;
    }

    const csrfToken = crypto.randomBytes(32).toString('base64url');
    record.csrfHashes.add(this.hash(csrfToken));
    return csrfToken;
  }

  verifyAndConsumeCsrfToken(token: string, formType: FormType, csrfToken: string): boolean {
    const record = this.getValidToken(token, formType);
    if (!record || !csrfToken) {
      return false;
    }

    const csrfHash = this.hash(csrfToken);
    if (!record.csrfHashes.has(csrfHash)) {
      return false;
    }

    record.csrfHashes.delete(csrfHash);
    return true;
  }

  consumeToken(token: string, formType: FormType): void {
    const record = this.getValidToken(token, formType);
    if (record) {
      record.consumed = true;
      record.csrfHashes.clear();
    }
  }

  private getValidToken(token: string, formType?: FormType): StoredToken | null {
    const record = this.tokens.get(this.hash(token));
    if (
      !record ||
      record.consumed ||
      record.expiresAt.getTime() <= Date.now() ||
      (formType && record.formType !== formType)
    ) {
      return null;
    }

    return record;
  }

  private hash(value: string): string {
    return crypto.createHash('sha256').update(value).digest('hex');
  }
}

let formTokenServiceInstance: FormTokenService | null = null;

export function getFormTokenService(): FormTokenService {
  if (!formTokenServiceInstance) {
    formTokenServiceInstance = new FormTokenService();
  }

  return formTokenServiceInstance;
}

export function initFormTokenService(service = new FormTokenService()): FormTokenService {
  formTokenServiceInstance = service;
  return service;
}
