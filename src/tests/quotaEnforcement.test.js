import test from 'node:test';
import assert from 'node:assert/strict';

import { QuotaService, QuotaExceededError } from '../services/quotaService.js';
import { SearchController } from '../controllers/searchController.js';
import { SearchService } from '../services/searchService.js';
import { AiGenerateController } from '../controllers/aiGenerateController.js';
import { AttachmentController } from '../controllers/attachmentController.js';
import { getAiProvider } from '../services/ai/index.js';
import { getPool } from '../db/pool.js';
import { clearAiRateLimitsForTest } from '../services/ai/aiRequestGuard.js';
import { PlatformSettingsService } from '../services/platformSettingsService.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    writableEnded: false,
    headersSent: false,
    on() {},
    off() {},
    setHeader() {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.writableEnded = true;
      return this;
    }
  };
}

function createInMemoryQuotaPool(initialQuotas = {}) {
  const quotas = new Map(Object.entries(initialQuotas));
  const records = new Map();
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  pool.query = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('FROM platform_settings')) {
      return [[]];
    }
    if (s.includes('SELECT * FROM user_quotas WHERE user_id = ?')) {
      const row = quotas.get(params[0]);
      return [row ? [{ ...row }] : []];
    }
    if (s.includes('INSERT IGNORE INTO user_quotas')) {
      const [id, userId] = params;
      if (!quotas.has(userId)) {
        quotas.set(userId, {
          id,
          user_id: userId,
          plan_tier: 'Free',
          max_chats_per_month: 1000,
          used_chats: 0,
          max_searches_per_month: 500,
          used_searches: 0,
          max_storage_bytes: 10737418240,
          used_storage_bytes: 0
        });
      }
      return [{ affectedRows: 1 }];
    }
    if (s.includes('UPDATE user_quotas') && s.includes('<=')) {
      const [units, userId] = params;
      const q = quotas.get(userId);
      if (!q) return [{ affectedRows: 0 }];
      if (s.includes('used_chats')) {
        if (q.used_chats + units > q.max_chats_per_month) return [{ affectedRows: 0 }];
        q.used_chats += units;
        return [{ affectedRows: 1 }];
      }
      if (s.includes('used_searches')) {
        if (q.used_searches + units > q.max_searches_per_month) return [{ affectedRows: 0 }];
        q.used_searches += units;
        return [{ affectedRows: 1 }];
      }
      if (s.includes('used_storage_bytes')) {
        if (q.used_storage_bytes + units > q.max_storage_bytes) return [{ affectedRows: 0 }];
        q.used_storage_bytes += units;
        return [{ affectedRows: 1 }];
      }
    }
    if (s.includes('UPDATE user_quotas') && s.includes('GREATEST(0,')) {
      const [units, userId] = params;
      const q = quotas.get(userId);
      if (q && s.includes('used_chats')) {
        q.used_chats = Math.max(0, q.used_chats - units);
      }
      return [{ affectedRows: 1 }];
    }
    if (s.includes('SELECT id FROM usage_records WHERE id = ?')) {
      return [records.has(params[0]) ? [{ id: params[0] }] : []];
    }
    if (s.includes('INSERT IGNORE INTO usage_records')) {
      const [id, userId, opType, units] = params;
      if (!records.has(id)) {
        records.set(id, { id, user_id: userId, operation_type: opType, units });
      }
      return [{ affectedRows: 1 }];
    }
    return [[]];
  };

  return {
    quotas,
    records,
    restore() {
      pool.query = origQuery;
    }
  };
}

test('QuotaService: missing quota creates safe defaults, atomic concurrency prevents exceeding limit, and idempotencyKey prevents double-count', async () => {
  const mock = createInMemoryQuotaPool({
    usr_conc: {
      id: 'qt_c',
      user_id: 'usr_conc',
      max_chats_per_month: 2,
      used_chats: 0,
      max_searches_per_month: 10,
      used_searches: 0,
      max_storage_bytes: 1000,
      used_storage_bytes: 0
    }
  });

  try {
    // Missing user gets default quota
    const created = await QuotaService.ensureUserQuota('usr_new');
    assert.equal(created.max_chats_per_month, 1000);
    assert.equal(created.used_chats, 0);

    // Concurrent requests: 5 parallel attempts against limit 2 -> only 2 succeed
    const results = await Promise.allSettled([
      QuotaService.consumeQuota('usr_conc', 'chat', 1),
      QuotaService.consumeQuota('usr_conc', 'chat', 1),
      QuotaService.consumeQuota('usr_conc', 'chat', 1),
      QuotaService.consumeQuota('usr_conc', 'chat', 1),
      QuotaService.consumeQuota('usr_conc', 'chat', 1)
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 2);
    assert.equal(rejected.length, 3);
    assert.ok(rejected.every((r) => r.reason instanceof QuotaExceededError && r.reason.statusCode === 429));

    // Idempotency key prevents double-count
    const r1 = await QuotaService.consumeQuota('usr_new', 'chat', 1, { idempotencyKey: 'job_123' });
    const r2 = await QuotaService.consumeQuota('usr_new', 'chat', 1, { idempotencyKey: 'job_123' });
    assert.equal(r1.duplicate, false);
    assert.equal(r2.duplicate, true);
    assert.equal(mock.quotas.get('usr_new').used_chats, 1);
  } finally {
    mock.restore();
  }
});

test('SearchController & AttachmentController: enforce search and storage quotas with 429 on exhaustion', async () => {
  clearAiRateLimitsForTest();
  PlatformSettingsService.invalidateCache();
  const mock = createInMemoryQuotaPool({
    usr_q: {
      id: 'qt_q',
      user_id: 'usr_q',
      max_chats_per_month: 10,
      used_chats: 0,
      max_searches_per_month: 1,
      used_searches: 0,
      max_storage_bytes: 100,
      used_storage_bytes: 0
    }
  });

  const origSearch = SearchService.search;
  SearchService.search = async () => ({ conversations: [], messages: [], totalCount: 0 });

  try {
    // Search 1 succeeds, Search 2 returns 429
    const resS1 = createMockRes();
    await SearchController.search({ user: { id: 'usr_q', isGuest: false }, ip: '127.0.0.1', query: { q: 'test' } }, resS1, (e) => { throw e; });
    assert.equal(resS1.statusCode, 200);

    const resS2 = createMockRes();
    await SearchController.search({ user: { id: 'usr_q', isGuest: false }, ip: '127.0.0.1', query: { q: 'test' } }, resS2, (e) => { throw e; });
    assert.equal(resS2.statusCode, 429);
    assert.equal(resS2.body.code, 'QUOTA_EXCEEDED');

    // Storage upload exceeding 100 bytes returns 429
    const resUp = createMockRes();
    await AttachmentController.uploadFiles({
      user: { id: 'usr_q', isGuest: false },
      body: { conversationId: 'conv_1' },
      files: [{ originalname: 'big.png', size: 150 }]
    }, resUp, (e) => { throw e; });
    assert.equal(resUp.statusCode, 429);
    assert.equal(resUp.body.code, 'QUOTA_EXCEEDED');
  } finally {
    SearchService.search = origSearch;
    mock.restore();
    clearAiRateLimitsForTest();
    PlatformSettingsService.invalidateCache();
  }
});

test('AiGenerateController: releases reserved chat quota when provider fails', async () => {
  clearAiRateLimitsForTest();
  PlatformSettingsService.invalidateCache();
  const mock = createInMemoryQuotaPool({
    usr_ai: {
      id: 'qt_ai',
      user_id: 'usr_ai',
      max_chats_per_month: 5,
      used_chats: 0,
      max_searches_per_month: 5,
      used_searches: 0,
      max_storage_bytes: 1000,
      used_storage_bytes: 0
    }
  });

  const ollama = getAiProvider('ollama');
  const origGen = ollama.generateResponse.bind(ollama);
  ollama.generateResponse = async () => {
    throw new Error('Provider down');
  };

  try {
    const res = createMockRes();
    await AiGenerateController.generate({
      user: { id: 'usr_ai', isGuest: false, role: 'USER' },
      ip: '127.0.0.1',
      body: { prompt: 'Hello' }
    }, res, (e) => { throw e; });

    assert.equal(res.statusCode, 502);
    assert.equal(mock.quotas.get('usr_ai').used_chats, 0);
  } finally {
    ollama.generateResponse = origGen;
    mock.restore();
    clearAiRateLimitsForTest();
    PlatformSettingsService.invalidateCache();
  }
});
