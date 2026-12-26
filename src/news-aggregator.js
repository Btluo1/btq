// 公共 RSS 资讯聚合：并发拉取免 Key 公开 RSS，相关优先、去重并按时间排序，失败时回退 KV 缓存

const FEEDS = [
	{ url: 'https://cointelegraph.com/rss', source: 'Cointelegraph' },
	{ url: 'https://decrypt.co/feed', source: 'Decrypt' },
];

const ENTITIES = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: ' ',
	ndash: '–',
	mdash: '—',
	hellip: '…',
	rsquo: '’',
	lsquo: '‘',
};

export function decodeEntities(input = '') {
	return String(input)
		.replace(/&#x([0-9a-f]+);/gi, (_, h) => {
			const code = parseInt(h, 16);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
		})
		.replace(/&#(\d+);/g, (_, d) => {
			const code = parseInt(d, 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
		})
		.replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

function unwrapCdata(text = '') {
	return String(text).replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1');
}

function collapseSpace(text = '') {
	return String(text).replace(/\s+/g, ' ').trim();
}

function clipWords(text, maxLen) {
	if (text.length <= maxLen) return text;
	const slice = text.slice(0, maxLen);
	const lastSpace = slice.lastIndexOf(' ');
	return (lastSpace > maxLen * 0.6 ? slice.slice(0, lastSpace) : slice).trim();
}

function tagContent(block, tagName) {
	const m = block.match(new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i'));
	return m ? unwrapCdata(m[1]) : '';
}

export function stripHtml(html = '') {
	const withoutScripts = String(html).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ');
	return collapseSpace(decodeEntities(withoutScripts.replace(/<[^>]+>/g, ' ')));
}

export function isBtcRelevant(title = '', summary = '') {
	return /\bbitcoin\b|\bbtc\b/i.test(`${title} ${summary}`);
}

export function parseRss(xml, source) {
	const text = String(xml || '');
	if (!text.includes('<item')) return [];
	const blocks = text.match(/<item\b[\s\S]*?<\/item>/gi) || [];
	const out = [];
	for (const block of blocks) {
		const title = clipWords(stripHtml(tagContent(block, 'title')), 160);
		let url = tagContent(block, 'link').trim();
		if (!url) {
			const href = block.match(/<link[^>]*\bhref="([^"]+)"/i);
			if (href) url = href[1].trim();
		}
		if (!title || title.length < 6 || !/^https:\/\//i.test(url)) continue;
		url = url.split('?')[0].replace(/#.*$/, '');

		const rawDesc = tagContent(block, 'description') || tagContent(block, 'content:encoded');
		const summary = clipWords(stripHtml(rawDesc), 180);
		const rawDate = tagContent(block, 'pubDate') || tagContent(block, 'published') || tagContent(block, 'updated');
		const ts = Date.parse(rawDate);
		const publishedAt = Number.isFinite(ts) && ts > 0 ? ts : 0;

		out.push({
			title,
			summary,
			source,
			publishedAt,
			url,
			isBtc: isBtcRelevant(title, summary),
		});
	}
	return out;
}

function dedupeKey(title) {
	return title.toLowerCase().replace(/[^a-z0-9一-龥]/g, '').slice(0, 60);
}

export function selectBtcNews(items, limit = 5, now = Date.now()) {
	const seen = new Set();
	const deduped = [];
	for (const item of items) {
		const key = dedupeKey(item.title);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		deduped.push({
			...item,
			publishedAt: item.publishedAt || now,
			isBtc: Boolean(item.isBtc),
		});
	}
	deduped.sort((a, b) => {
		if (a.isBtc !== b.isBtc) return a.isBtc ? -1 : 1;
		return b.publishedAt - a.publishedAt;
	});
	return deduped.slice(0, Math.max(1, Math.min(10, limit))).map((item) => ({
		id: encodeURIComponent(item.url).slice(-40) || String(item.publishedAt),
		title: item.title,
		summary: item.summary,
		source: item.source,
		publishedAt: item.publishedAt,
		url: item.url,
	}));
}

async function fetchOneFeed(feed, fetchImpl, timeoutMs) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetchImpl(feed.url, {
			signal: controller.signal,
			headers: {
				'User-Agent': 'BTQ-NewsBot/1.0 (+https://github.com/Btluo1/btq)',
				Accept: 'application/rss+xml, application/xml, text/xml, */*',
			},
			cf: { cacheTtl: 300, cacheEverything: true },
		});
		if (!res || !res.ok) return [];
		const xml = await res.text();
		return parseRss(xml, feed.source);
	} catch {
		return [];
	} finally {
		clearTimeout(timer);
	}
}

export async function fetchBtcNews(fetchImpl = globalThis.fetch, limit = 5, timeoutMs = 6500) {
	const results = await Promise.allSettled(FEEDS.map((feed) => fetchOneFeed(feed, fetchImpl, timeoutMs)));
	const merged = [];
	for (const r of results) {
		if (r.status === 'fulfilled' && Array.isArray(r.value)) merged.push(...r.value);
	}
	const selected = selectBtcNews(merged, limit);
	if (selected.length === 0) {
		const err = new Error('上游新闻源暂不可用');
		err.code = 'PUBLIC_NEWS_UNAVAILABLE';
		throw err;
	}
	return selected;
}

export async function handlePublicNews(env, fetchImpl = globalThis.fetch) {
	const cacheKey = 'public:btc_news:v1';
	try {
		const items = await fetchBtcNews(fetchImpl, 5);
		try {
			if (env.NEWS_CACHE?.put) {
				await env.NEWS_CACHE.put(cacheKey, JSON.stringify(items), { expirationTtl: 3600 });
			}
		} catch { /* KV 缓存写入失败不影响正常返回 */ }
		return new Response(JSON.stringify({ ok: true, items }), {
			status: 200,
			headers: {
				'Content-Type': 'application/json; charset=utf-8',
				'Cache-Control': 'public, max-age=300',
			},
		});
	} catch (e) {
		// 上游 RSS 临时超时或不可用时回退最近真实缓存，避免接口 502
		try {
			const cached = env.NEWS_CACHE?.get ? await env.NEWS_CACHE.get(cacheKey, 'json') : null;
			if (Array.isArray(cached) && cached.length) {
				return new Response(JSON.stringify({ ok: true, items: cached }), {
					status: 200,
					headers: {
						'Content-Type': 'application/json; charset=utf-8',
						'Cache-Control': 'public, max-age=300',
					},
				});
			}
		} catch { /* 缓存读取失败走下方统一错误 */ }
		console.warn('public news upstream failed', e?.code || e?.message);
		return new Response(JSON.stringify({ ok: false, error: '新闻源暂不可用，请稍后重试' }), {
			status: 502,
			headers: {
				'Content-Type': 'application/json; charset=utf-8',
				'Cache-Control': 'no-store',
			},
		});
	}
}
