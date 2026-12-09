import crypto from 'crypto';
import { getPool } from '../db/pool.js';

export class QuotaExceededError extends Error {
  constructor(message, { dimension, limit = 0, used = 0, remaining = 0 } = {}) {
    super(message);
    this.name = 'QuotaExceededError';
    this.statusCode = 429;
    this.code = 'QUOTA_EXCEEDED';
    this.dimension = dimension;
    this.limit = limit;
    this.used = used;
    this.remaining = remaining;
  }
}

const DIMENSION_MAP = {
  chat: { usedCol: 'used_chats', maxCol: 'max_chats_per_month', opType: 'CHAT' },
  search: { usedCol: 'used_searches', maxCol: 'max_searches_per_month', opType: 'SEARCH' },
  storage: { usedCol: 'used_storage_bytes', maxCol: 'max_storage_bytes', opType: 'STORAGE' }
};

export const QuotaService = {
  async ensureUserQuota(userId) {
    if (!userId) return null;
    const pool = getPool();
    const [rows] = await pool.query('SELECT * FROM user_quotas WHERE user_id = ?', [userId]);
    if (rows && rows.length > 0) return rows[0];

    const id = `qt_${crypto.randomUUID().slice(0, 12)}`;
    await pool.query(
      `INSERT IGNORE INTO user_quotas
        (id, user_id, plan_tier, max_chats_per_month, used_chats, max_searches_per_month, used_searches, max_storage_bytes, used_storage_bytes)
       VALUES (?, ?, 'Free', 1000, 0, 500, 0, 10737418240, 0)`,
      [id, userId]
    );
    const [created] = await pool.query('SELECT * FROM user_quotas WHERE user_id = ?', [userId]);
    return created?.[0] || null;
  },

  async checkQuota(userId, dimension, units = 1) {
    const cfg = DIMENSION_MAP[dimension];
    if (!cfg) throw new Error(`Unknown quota dimension: ${dimension}`);
    const quota = await this.ensureUserQuota(userId);
    if (!quota) {
      throw new QuotaExceededError('Quota record unavailable.', { dimension, limit: 0, used: 0, remaining: 0 });
    }
    const limit = Number(quota[cfg.maxCol] ?? 0);
    const used = Number(quota[cfg.usedCol] ?? 0);
    const remaining = Math.max(0, limit - used);
    if (used + units > limit) {
      throw new QuotaExceededError(`Monthly ${dimension} quota exceeded.`, { dimension, limit, used, remaining });
    }
    return { limit, used, remaining };
  },

  async consumeQuota(userId, dimension, units = 1, { idempotencyKey = null, details = null } = {}) {
    const cfg = DIMENSION_MAP[dimension];
    if (!cfg) throw new Error(`Unknown quota dimension: ${dimension}`);
    const pool = getPool();

    if (idempotencyKey) {
      const recordId = `use_${crypto.createHash('sha256').update(String(idempotencyKey)).digest('hex').slice(0, 24)}`;
      const [existing] = await pool.query('SELECT id FROM usage_records WHERE id = ?', [recordId]);
      if (existing && existing.length > 0) {
        return { duplicate: true, recordId };
      }
    }

    await this.ensureUserQuota(userId);

    const [updateRes] = await pool.query(
      `UPDATE user_quotas
       SET ${cfg.usedCol} = ${cfg.usedCol} + ?
       WHERE user_id = ? AND (${cfg.usedCol} + ?) <= ${cfg.maxCol}`,
      [units, userId, units]
    );

    if (!updateRes || updateRes.affectedRows === 0) {
      const [rows] = await pool.query('SELECT * FROM user_quotas WHERE user_id = ?', [userId]);
      const q = rows?.[0] || {};
      const limit = Number(q[cfg.maxCol] ?? 0);
      const used = Number(q[cfg.usedCol] ?? 0);
      throw new QuotaExceededError(`Monthly ${dimension} quota exceeded.`, {
        dimension,
        limit,
        used,
        remaining: Math.max(0, limit - used)
      });
    }

    const recordId = idempotencyKey
      ? `use_${crypto.createHash('sha256').update(String(idempotencyKey)).digest('hex').slice(0, 24)}`
      : `use_${crypto.randomUUID().slice(0, 16)}`;

    await pool.query(
      `INSERT IGNORE INTO usage_records (id, user_id, operation_type, units, details)
       VALUES (?, ?, ?, ?, ?)`,
      [recordId, userId, cfg.opType, units, details ? JSON.stringify(details) : null]
    );

    return { duplicate: false, recordId };
  },

  async releaseQuota(userId, dimension, units = 1, { recordId = null } = {}) {
    const cfg = DIMENSION_MAP[dimension];
    if (!cfg || !userId) return;
    const pool = getPool();
    await pool.query(
      `UPDATE user_quotas
       SET ${cfg.usedCol} = GREATEST(0, ${cfg.usedCol} - ?)
       WHERE user_id = ?`,
      [units, userId]
    );
    if (recordId) {
      await pool.query('DELETE FROM usage_records WHERE id = ? AND user_id = ?', [recordId, userId]);
    }
  }
};
