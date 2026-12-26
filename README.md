# btq（部分开源）

本仓库是 BTQ 项目的**少量基础工具模块**开源仓库，仅包含通用的工程基础组件。

> 说明：本仓库**只开源以下少量通用模块**。核心撮合、交易逻辑与业务策略代码不在本仓库开源范围内，也不在此发布。

A small selection of general-purpose utility modules from BTQ. Core matching, trading, and business strategy code are not part of this open-source repository.

## 开源模块清单

| 文件 | 说明 | 规模与依赖 |
| --- | --- | --- |
| `src/rate-limiter.js` | 基于 SQL 存储的滑动窗口限流器（适配 Cloudflare Durable Object SQLite 存储，也可接任意兼容 SQL 接口），支持窗口内最早记录过期时间计算与 HTTP `/check` 接口 | 约 75 行，零第三方依赖 |
| `src/news-aggregator.js` | 公开 RSS 资讯聚合：HTML/实体清理、CDATA 解析、去重与排序、并发超时拉取、KV 缓存写入与故障回退 | 约 200 行，零第三方依赖 |

## 本地测试

使用 Node.js 内置测试运行器（`node:test`）与内置 SQLite（`node:sqlite`），**无需安装任何第三方依赖**。

环境要求：Node.js >= 24（推荐 Node.js 24 / 26）。

```bash
npm test
# 等价于
node --test
```

测试覆盖限流放行/超限拦截、窗口最早记录重置时间、用户与接口隔离、过期清理、HTTP 状态码，以及 RSS 解析、去重排序、部分上游失败容错、KV 缓存写入与回退、无缓存 502 等场景（测试使用本地 Mock fetch 与内存 KV，不访问外网）。

## 使用示例

### 1. 滑动窗口限流器（接入 Cloudflare Durable Object）

```js
import { DurableObject } from 'cloudflare:workers';
import { SlidingWindowRateLimiter } from './src/rate-limiter.js';

export class RateLimiterDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.limiter = new SlidingWindowRateLimiter(ctx);
  }
  fetch(request) {
    return this.limiter.fetch(request);
  }
}
```

直接调用逻辑接口：

```js
const result = await limiter.checkLimit(userId, '/api/resource', 100, 60);
if (!result.allowed) {
  return Response.json(result, { status: 429 });
}
// 正常处理业务：result.remaining 为窗口内剩余额度，result.resetAt 为重置时间戳
```

### 2. 公开资讯聚合（接入 Cloudflare Worker + KV）

在 Worker 路由中处理资讯请求，并为环境绑定一个 KV 命名空间（示例绑定名 `NEWS_CACHE`）：

```js
import { handlePublicNews } from './src/news-aggregator.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/news') {
      return handlePublicNews(env);
    }
    return new Response('Not found', { status: 404 });
  },
};
```

对应的最小 KV 绑定示例（在 `wrangler.toml` 中填入你自己的 KV 命名空间 ID）：

```toml
[[kv_namespaces]]
binding = "NEWS_CACHE"
id = "你的 KV 命名空间 ID"
```

## License

MIT License，详见 [LICENSE](./LICENSE)。
