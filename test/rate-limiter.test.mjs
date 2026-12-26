import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SlidingWindowRateLimiter } from '../src/rate-limiter.js';

function createSqlStorage() {
	const db = new DatabaseSync(':memory:');
	return {
		exec(query, ...params) {
			const q = query.trimStart().toUpperCase();
			if (q.startsWith('SELECT') || q.startsWith('PRAGMA')) {
				const rows = db.prepare(query).all(...params);
				return { toArray: () => rows };
			}
			// 初始化 SQL 可能包含多句建表与索引语句，逐条执行
			for (const stmt of query.split(';').map((s) => s.trim()).filter(Boolean)) {
				db.prepare(stmt).run(...params);
			}
			return { toArray: () => [] };
		},
	};
}

function createLimiter() {
	const sql = createSqlStorage();
	return { limiter: new SlidingWindowRateLimiter({ storage: { sql } }), sql };
}

test('限流器：限额内放行并正确递减 remaining', async () => {
	const { limiter } = createLimiter();
	const r1 = await limiter.checkLimit('u1', '/api/a', 3, 60);
	const r2 = await limiter.checkLimit('u1', '/api/a', 3, 60);
	const r3 = await limiter.checkLimit('u1', '/api/a', 3, 60);
	assert.equal(r1.allowed, true);
	assert.equal(r1.remaining, 2);
	assert.equal(r2.remaining, 1);
	assert.equal(r3.remaining, 0);
	assert.ok(r1.resetAt > Date.now());
});

test('限流器：超限拒绝，retryAfter 与 resetAt 由窗口内最早一条记录决定', async () => {
	const { limiter, sql } = createLimiter();
	await limiter.checkLimit('u1', '/api/a', 5, 60);
	// 写入一条 20 秒前的历史请求，模拟窗口内更早的记录
	sql.exec(
		`INSERT INTO rate_limits (request_id, user_id, endpoint, timestamp) VALUES (?, ?, ?, ?)`,
		'old-1', 'u1', '/api/a', Date.now() - 20_000
	);
	const r2 = await limiter.checkLimit('u1', '/api/a', 3, 60); // 已有 2 条 -> 第 3 条达到 limit 前放行
	const r3 = await limiter.checkLimit('u1', '/api/a', 3, 60); // 当前 3 条 >= limit -> 拒绝
	assert.equal(r2.allowed, true);
	assert.equal(r3.allowed, false);
	assert.equal(r3.remaining, 0);
	assert.ok(r3.retryAfter >= 1 && r3.retryAfter <= 60);
	// resetAt 应接近最早记录(now - 20s) + 60s，而不是 now + 60s
	const expectedReset = Date.now() + 40_000;
	assert.ok(Math.abs(r3.resetAt - expectedReset) < 5_000, `resetAt=${r3.resetAt}, expected~=${expectedReset}`);
});

test('限流器：不同用户与不同接口互不影响', async () => {
	const { limiter } = createLimiter();
	assert.equal((await limiter.checkLimit('u1', '/a', 1, 60)).allowed, true);
	assert.equal((await limiter.checkLimit('u1', '/a', 1, 60)).allowed, false);
	assert.equal((await limiter.checkLimit('u1', '/b', 1, 60)).allowed, true);
	assert.equal((await limiter.checkLimit('u2', '/a', 1, 60)).allowed, true);
});

test('限流器：窗口外过期记录被清理且不计入限额', async () => {
	const { limiter, sql } = createLimiter();
	sql.exec(
		`INSERT INTO rate_limits (request_id, user_id, endpoint, timestamp) VALUES (?, ?, ?, ?)`,
		'expired-1', 'u1', '/a', Date.now() - 120_000
	);
	const r = await limiter.checkLimit('u1', '/a', 1, 60);
	assert.equal(r.allowed, true);
	const row = sql.exec(`SELECT COUNT(*) AS count FROM rate_limits`).toArray()[0];
	assert.equal(Number(row.count), 1);
});

test('限流器：fetch HTTP 路由（/check 200、未知路由 404、非法 JSON 500）', async () => {
	const { limiter } = createLimiter();
	const makeReq = (body) => new Request('https://example.com/check', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body,
	});

	const okRes = await limiter.fetch(makeReq(JSON.stringify({ userId: 'u1', endpoint: '/x', limit: 1, windowSeconds: 60 })));
	assert.equal(okRes.status, 200);
	assert.equal((await okRes.json()).allowed, true);

	const blockedRes = await limiter.fetch(makeReq(JSON.stringify({ userId: 'u1', endpoint: '/x', limit: 1, windowSeconds: 60 })));
	assert.equal((await blockedRes.json()).allowed, false);

	const notFound = await limiter.fetch(new Request('https://example.com/other'));
	assert.equal(notFound.status, 404);

	const badJson = await limiter.fetch(makeReq('{bad json'));
	assert.equal(badJson.status, 500);
});
