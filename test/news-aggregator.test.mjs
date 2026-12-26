import test from 'node:test';
import assert from 'node:assert/strict';
import {
	decodeEntities,
	stripHtml,
	isBtcRelevant,
	parseRss,
	selectBtcNews,
	fetchBtcNews,
	handlePublicNews,
} from '../src/news-aggregator.js';

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <item>
    <title><![CDATA[Bitcoin breaks & rallies]]></title>
    <link>https://news.example.com/a?utm_source=rss#frag</link>
    <description><![CDATA[Some <b>bold</b> summary &amp; detail]]></description>
    <pubDate>Wed, 25 Dec 2026 10:00:00 GMT</pubDate>
  </item>
  <item>
    <title>Altcoin market update today</title>
    <link href="https://news.example.com/b"/>
    <description>General market summary</description>
    <pubDate>Wed, 25 Dec 2026 11:00:00 GMT</pubDate>
  </item>
  <item>
    <title>Insecure link should be filtered out</title>
    <link>http://news.example.com/insecure</link>
  </item>
  <item>
    <title>abc</title>
    <link>https://news.example.com/short</link>
  </item>
</channel></rss>`;

test('实体解码与 HTML 清理', () => {
	assert.equal(decodeEntities('&lt;a&gt; &amp; &#169; &#x1F600; &unknown;'), '<a> & © 😀 &unknown;');
	assert.equal(stripHtml('<p>Hello <b>World</b></p><script>alert(1)</script><style>p{color:red}</style>'), 'Hello World');
	assert.equal(isBtcRelevant('Bitcoin ETF inflows rise', ''), true);
	assert.equal(isBtcRelevant('Crypto market today', ''), false);
});

test('parseRss：解析 CDATA、属性链接回退、过滤非 https 与过短标题、清理 URL 参数', () => {
	const items = parseRss(SAMPLE_RSS, 'ExampleSource');
	assert.equal(items.length, 2);
	assert.equal(items[0].title, 'Bitcoin breaks & rallies');
	assert.equal(items[0].url, 'https://news.example.com/a');
	assert.equal(items[0].summary, 'Some bold summary & detail');
	assert.equal(items[0].isBtc, true);
	assert.equal(items[0].source, 'ExampleSource');
	assert.ok(items[0].publishedAt > 0);
	assert.equal(items[1].url, 'https://news.example.com/b');
	assert.equal(items[1].isBtc, false);
	assert.deepEqual(parseRss('not xml', 'X'), []);
});

test('selectBtcNews：去重、相关优先、时间倒序、条数上下限约束', () => {
	const now = Date.now();
	const list = selectBtcNews([
		{ title: 'Altcoin update', url: 'https://a.com/1', publishedAt: now + 50, isBtc: false },
		{ title: 'Bitcoin Rally!', url: 'https://a.com/2', publishedAt: now - 10, isBtc: true },
		{ title: 'bitcoin rally', url: 'https://a.com/3', publishedAt: now, isBtc: true },
		{ title: 'BTC second topic', url: 'https://a.com/4', publishedAt: 0, isBtc: true },
	], 5, now);
	assert.equal(list.length, 3);
	// 排序内部辅助字段 isBtc 不对外输出，且 BTC 相关项排在非 BTC 前、同组内按时间倒序
	assert.ok(list.every((x) => !('isBtc' in x)));
	assert.equal(list[0].title, 'BTC second topic');
	assert.equal(list[0].publishedAt, now);
	assert.equal(list[1].title, 'Bitcoin Rally!');
	assert.equal(list[2].title, 'Altcoin update');
	assert.equal(list[2].publishedAt, now + 50);
	// limit 上限 10
	const many = Array.from({ length: 20 }, (_, i) => ({ title: 'Item ' + i, url: 'https://a.com/' + i, isBtc: false }));
	assert.equal(selectBtcNews(many, 999).length, 10);
});

test('fetchBtcNews：部分上游失败仍可聚合返回，全部失败抛出指定错误码', async () => {
	const okFetch = async (url) => {
		if (String(url).includes('cointelegraph')) {
			return new Response(SAMPLE_RSS, { status: 200 });
		}
		throw new Error('network down');
	};
	const items = await fetchBtcNews(okFetch);
	assert.ok(items.length >= 1);
	assert.ok(!('isBtc' in items[0]), '对外输出不暴露内部排序辅助字段');

	const failFetch = async () => { throw new Error('all down'); };
	await assert.rejects(
		() => fetchBtcNews(failFetch),
		(err) => err.code === 'PUBLIC_NEWS_UNAVAILABLE'
	);
});

function createMockKv(initial = null) {
	const store = new Map();
	if (initial) store.set('public:btc_news:v1', initial);
	return {
		puts: [],
		async put(key, value, opts) { store.set(key, value); this.puts.push({ key, opts }); },
		async get(key) { return store.has(key) ? JSON.parse(store.get(key)) : null; },
	};
}

test('handlePublicNews：成功写入 KV 缓存；上游失败时回退缓存；无缓存时返回 502', async () => {
	const kv = createMockKv();
	const okFetch = async () => new Response(SAMPLE_RSS, { status: 200 });
	const res1 = await handlePublicNews({ NEWS_CACHE: kv }, okFetch);
	assert.equal(res1.status, 200);
	assert.equal(res1.headers.get('Cache-Control'), 'public, max-age=300');
	const body1 = await res1.json();
	assert.equal(body1.ok, true);
	assert.ok(Array.isArray(body1.items) && body1.items.length >= 1);
	assert.equal(kv.puts.length, 1);
	assert.equal(kv.puts[0].key, 'public:btc_news:v1');
	assert.equal(kv.puts[0].opts.expirationTtl, 3600);

	const failFetch = async () => { throw new Error('timeout'); };
	const res2 = await handlePublicNews({ NEWS_CACHE: kv }, failFetch);
	assert.equal(res2.status, 200);
	const body2 = await res2.json();
	assert.equal(body2.ok, true);
	assert.deepEqual(body2.items, body1.items);

	const emptyKv = createMockKv();
	const res3 = await handlePublicNews({ NEWS_CACHE: emptyKv }, failFetch);
	assert.equal(res3.status, 502);
	assert.equal(res3.headers.get('Cache-Control'), 'no-store');
	assert.equal((await res3.json()).ok, false);
});
