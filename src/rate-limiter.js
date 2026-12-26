/**
 * 滑动窗口限流器
 * 基于 SQL 存储（如 Cloudflare Durable Object SQLite 存储）按标识与接口统计窗口内请求数。
 */

export class SlidingWindowRateLimiter {
	constructor(ctx) {
		this.sql = ctx.storage.sql;
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS rate_limits (
				request_id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				endpoint TEXT NOT NULL,
				timestamp INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_rate_limits_user
			ON rate_limits(user_id, endpoint, timestamp);
		`);
	}

	/**
	 * 检查是否允许请求。
	 * 超限时 resetAt / retryAfter 指向窗口内最早一条记录过期的时间，而不是恒等于当前时刻。
	 */
	async checkLimit(userId, endpoint, limit = 100, windowSeconds = 60) {
		const now = Date.now();
		const windowStart = now - windowSeconds * 1000;

		this.sql.exec(`DELETE FROM rate_limits WHERE timestamp < ?`, windowStart);

		const row = this.sql.exec(`
			SELECT COUNT(*) AS count, MIN(timestamp) AS oldest FROM rate_limits
			WHERE user_id = ? AND endpoint = ? AND timestamp >= ?
		`, userId, endpoint, windowStart).toArray()[0];
		const currentCount = Number(row?.count) || 0;

		if (currentCount >= limit) {
			const resetAt = (Number(row?.oldest) || now) + windowSeconds * 1000;
			return {
				allowed: false,
				remaining: 0,
				resetAt,
				retryAfter: Math.max(1, Math.ceil((resetAt - now) / 1000))
			};
		}

		this.sql.exec(`
			INSERT INTO rate_limits (request_id, user_id, endpoint, timestamp)
			VALUES (?, ?, ?, ?)
		`, crypto.randomUUID(), userId, endpoint, now);

		return {
			allowed: true,
			remaining: limit - currentCount - 1,
			resetAt: now + windowSeconds * 1000
		};
	}

	async fetch(request) {
		const url = new URL(request.url);
		const path = url.pathname;

		try {
			if (path === '/check' && request.method === 'POST') {
				const { userId, endpoint, limit, windowSeconds } = await request.json();
				const result = await this.checkLimit(userId, endpoint, limit, windowSeconds);
				return Response.json(result);
			}

			return Response.json({ error: 'Not found' }, { status: 404 });
		} catch (error) {
			return Response.json({ error: error.message }, { status: 500 });
		}
	}
}
