---
slug: better-auth-architecture-session-oauth
title: Better Auth 源码导读：请求隔离、会话权威源与事务化认证
summary: 从 better-auth 1.7.32 源码拆解请求级上下文、统一 endpoint 管线、会话双存储、OAuth state 与提交后副作用，并给出可迁移的工程实践。
topics:
- open-source
tags:
- architecture
- protocol
- state-machine
- typescript
- authentication
language: zh
status: published
access: free
published_at: 2026-12-24T11:55:06Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/better-auth/better-auth
  references:
  - https://deepwiki.com/better-auth/better-auth
  generated_at: 2026-12-24T12:27:23.172Z
---

## 核心结论

先看全文围绕的四个设计决策，再按问题阅读：

```mermaid
flowchart TD
    accTitle: 全文围绕的四个设计决策
    A([读源码]):::entry --> B[请求怎么隔离]:::core
    A --> C[入口怎么统一]:::core
    B --> D[会话信谁]:::core
    C --> D
    D --> E[OAuth 怎么绑定]:::core
    D --> F[事务何时提交]:::core
    E --> G([迁移到项目]):::ok
    F --> G
```

- **同进程认证库**：Better Auth 是嵌入宿主进程的 TypeScript 运行时，不是独立认证服务；HTTP 入口是 `auth.handler(Request)`，程序入口是 `auth.api.*`。
- **请求隔离**：HTTP handler 为每个请求克隆 `AuthContext`；==共享上下文中的动态 host 与 trust 结果不能跨请求复用==。
- **统一管线**：HTTP 与 `auth.api.*` 共用 `toAuthEndpoints → dispatchAuthEndpoint`；before/after hooks 与 `APIError` 归一化只写一次。
- **会话权威源**：有服务端存储时，服务端记录才是权威；cookie cache 只做读优化，敏感操作必须绕过缓存。
- **状态与事务**：OAuth state 绑定发起登录的浏览器会话；注册用事务包住 user/account/session，把邮件等外部副作用排到提交后。
- **证据边界**：本文对照 `better-auth@1.7.32` 的 commit `7c1e9f9`；未跑性能基准，也未逐个核对全部插件与 adapter。

## 背景

Better Auth 面对的是“每个应用都要重复实现认证”的问题，但它的交付形态是**同进程认证库**：安全边界、数据库连接和生命周期都由宿主应用掌控。源码将其定位为 runtime-agnostic，入口只依赖 Web `Request` 与 `Response`。

本轮分析从 DeepWiki 的架构线索出发，回到 commit 源码核对。下面的结论以代码事实为主；未运行验证的运行时行为不写成既定结论。

| 分析快照 | 值 |
| --- | --- |
| 包版本 | `better-auth@1.7.32` |
| 来源 commit | `7c1e9f9e669d0637004d2711d5866a10ab3d9916` |
| 运行形态 | 与宿主应用同进程的 TypeScript 库 |
| 外部边界 | 数据库、`secondaryStorage`、OAuth provider、邮件实现 |
| 覆盖范围 | 初始化、router/dispatch、邮箱注册登录、session、OAuth、adapter、cookie、插件装配、client |
| 未覆盖 | 全部插件与全部 ORM adapter 的逐一运行验证，性能基准 |

## 系统全景

先看一个真实用例：多租户 SaaS 把认证嵌在 Next.js 应用里，`acme.example` 使用自定义域名；用户 Lin 注册后进入应用，之后又用 Google 授权登录同一账号。应用要同时回答三个问题：请求属于哪个 host、会话是否仍然有效、注册的副作用在什么时候发生。

```mermaid
flowchart TD
    accTitle: 应用进程与外部依赖的组件边界
    subgraph Browser[浏览器]
        C[客户端绑定]:::entry
    end
    subgraph App[宿主应用进程]
        H[宿主处理器]:::entry
        A[Auth 实例]:::core
        R[[端点管线]]:::core
        I[内部 Adapter]:::core
    end
    subgraph Infra[外部边界]
        DB[数据库存储]:::store
        SS[二级存储]:::store
        O[OAuth 服务]:::external
    end
    C -->|HTTP| H
    H --> A
    A --> R
    R --> I
    I --> DB
    I --> SS
    R --> O
    O -.-> C
```

全景图里识别出**两条入口**：浏览器经宿主处理器进入 `Auth`，服务端代码经 `auth.api.*` 进入同一个 `Auth`。前者还带 cookie 与请求头，后者拿到的往往是共享的 `AuthContext`，所以“请求相关状态”必须在进入管线前被单独派生。

`Auth` 不直接拥有数据库连接：它通过 `InternalAdapter` 间接读写，端点管线负责 hook、错误与响应序列化。OAuth 服务是外部边界，数据库与二级存储的状态归属在应用进程之外，进程重启不会带走它们。

| 子系统 | 组件 | 接口/符号 | 调用方 | 输入 → 输出 | 状态归属 | 源码 |
| --- | --- | --- | --- | --- | --- | --- |
| 执行层 | Auth 实例与请求上下文 | `betterAuth`、`handler`、`api`、`$context` | 宿主、服务端代码 | `BetterAuthOptions` → `Auth`；`Request` → `Response` | 共享配置与密钥；每请求克隆 | [`auth/base.ts`](https://github.com/better-auth/better-auth/blob/7c1e9f9e669d0637004d2711d5866a10ab3d9916/packages/better-auth/src/auth/base.ts) |
| 执行层 | Router 与 endpoint 管线 | `getEndpoints`、`router`、`dispatchAuthEndpoint` | HTTP handler、`auth.api` | endpoint 输入 → 数据或 `Response` | 请求级 headers、hook 上下文 | [`api/index.ts`](https://github.com/better-auth/better-auth/blob/7c1e9f9e669d0637004d2711d5866a10ab3d9916/packages/better-auth/src/api/index.ts)、[`api/dispatch.ts`](https://github.com/better-auth/better-auth/blob/7c1e9f9e669d0637004d2711d5866a10ab3d9916/packages/better-auth/src/api/dispatch.ts) |
| 执行层 | 内置认证端点 | `signInEmail`、`signUpEmail`、`callbackOAuth`、`getSession` | Router、`auth.api` | body、cookie、OAuth code → session、user、redirect | 通过 adapter 写 user/account/session | [`api/routes`](https://github.com/better-auth/better-auth/tree/7c1e9f9e669d0637004d2711d5866a10ab3d9916/packages/better-auth/src/api/routes) |
| 状态层 | InternalAdapter | `createSession`、`findSession`、`deleteSession`、`consumeVerificationValue` | 认证端点、插件 | 语义化认证操作 → 用户、会话、验证记录 | 数据库与二级存储 | [`db/internal-adapter.ts`](https://github.com/better-auth/better-auth/blob/7c1e9f9e669d0637004d2711d5866a10ab3d9916/packages/better-auth/src/db/internal-adapter.ts) |
| 状态层 | Cookie 与会话缓存 | `setSessionCookie`、`setCookieCache`、`decodeCookieCache` | 认证端点、`getSession` | session → `Set-Cookie`；cookie → 缓存会话 | 浏览器 cookie 与签名缓存 | [`cookies/index.ts`](https://github.com/better-auth/better-auth/blob/7c1e9f9e669d0637004d2711d5866a10ab3d9916/packages/better-auth/src/cookies/index.ts)、[`cookies/session-store.ts`](https://github.com/better-auth/better-auth/blob/7c1e9f9e669d0637004d2711d5866a10ab3d9916/packages/better-auth/src/cookies/session-store.ts) |
| 扩展层 | 插件注册与客户端绑定 | `runPluginInit`、`createAuthClient`、`getClientConfig` | 配置、浏览器应用 | plugin options/hooks/context；client 调用 → HTTP | 插件上下文、client atoms | [`context/helpers.ts`](https://github.com/better-auth/better-auth/blob/7c1e9f9e669d0637004d2711d5866a10ab3d9916/packages/better-auth/src/context/helpers.ts)、[`client/config.ts`](https://github.com/better-auth/better-auth/blob/7c1e9f9e669d0637004d2711d5866a10ab3d9916/packages/better-auth/src/client/config.ts) |

划分依据是“谁拥有副作用”和“谁需要被独立测试”：host/trust 归 handler，协议与错误归 dispatch，业务语义归 endpoint，持久化归 InternalAdapter，浏览器凭据归 cookie。测试因此可以停在 adapter 契约。

| 若合并边界 | 直接后果 | 保留下来的隔离 |
| --- | --- | --- |
| Auth 与 Router 合并 | 动态 `baseURL`、`trustedOrigins` 会混入请求处理，易误写共享上下文 | 请求级副本、路由器可独立装配 |
| Endpoint 与 InternalAdapter 合并 | 密码、OAuth、session 策略渗进 SQL 细节，换 ORM 时业务回归 | endpoint 只依赖语义化 adapter |
| Session 与 Cookie 缓存合并 | 缓存被当成权威源，撤销后的旧 cookie 仍可能授权 | 读取权威源与读取缓存分离 |
| 插件与核心合并 | 插件顺序、覆盖规则和核心升级耦合，难以定位冲突 | hook/endpoint/schema 是显式扩展点 |

## 核心组件逐一拆解

下面按“认证执行层”和“状态与扩展层”拆解。每个组件都先给一张读图，再给源码证据，最后用一张表收束设计、迁移条件与边界测试。

### 子系统：认证执行层

```mermaid
flowchart TD
    accTitle: 认证执行层从请求到端点
    C([客户端或宿主]):::entry --> H[宿主处理器]:::entry
    H --> A[Auth 实例]:::core
    A --> R[路由与端点管线]:::core
    R --> E[[认证端点]]:::core
    E --> I[内部 Adapter]:::core
    I --> D[数据库存储]:::store
    E --> O[OAuth 服务]:::external
```

这一层只做三件事：解析请求来源、把 endpoint 装进统一管线、把业务结果写成 `Response` 或抛出 `APIError`。密码哈希、OAuth token 交换、session 写库都不在 router 里，而在认证端点及其下游。

从这条分层可以看出一个设计取舍：HTTP 与直接 API 共享 hook 与错误边界，而 host 解析、rate limit、origin check 这些 **HTTP 专属能力** 停在入口。`auth.api.changePassword` 因此不会被浏览器侧的 origin 中间件误伤，代价是调用方要自己保证请求头与来源可信。

#### 组件：Auth 实例与请求上下文

这个组件把配置初始化成可调用的 `Auth`，解决“共享实例如何安全服务并发请求”的问题。它只处理构造与入口隔离，不承担密码或 OAuth 协议校验。

读图目标：看清共享上下文何时被读取，请求级副本何时产生。

```mermaid
flowchart TD
    accTitle: 双入口如何共享初始化上下文
    P[共享上下文]:::store --> H[handler]:::core
    H --> D{动态 baseURL}:::core
    D -->|是| C[按请求解析]:::core
    D -->|否| K[克隆共享上下文]:::core
    C --> R[路由与端点管线]:::core
    K --> R
    A([auth.api]):::entry --> E[API 包装器]:::core --> R
```

`createBetterAuth` 在构造时启动 `initFn(options)`，把 Promise 存进 `$context`；`handler` 与 `auth.api.*` 首次执行前都会等待它。共享 `AuthContext` 保存 adapter、插件、密钥和基础配置，**请求级上下文**则从它派生。

HTTP 分支每次都用 `Object.create` 克隆；动态 `baseURL` 还会解析当前 host 并重算 `trustedOrigins`。直接 `auth.api` 调用不经过 HTTP handler，只有在动态 `baseURL` 时才按 `request` 或 `headers` 解析，否则复用共享上下文。

| 用法 | 触发条件 | 调用入口 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 创建实例 | 进程启动或模块加载 | `betterAuth(options)` | `BetterAuthOptions` → `Auth` | 缺 secret、非法配置抛 `BetterAuthError` |
| 处理 HTTP | 宿主收到认证路径请求 | `auth.handler(request)` | `Request` → `Response` | 动态 host 无法解析时抛错 |
| 程序调用 | 服务端业务需要认证能力 | `auth.api.*` | 参数与 headers → 数据或 `APIError` | 动态 `baseURL` 无来源时抛错 |
| 读取装配结果 | 需要 adapter、插件或表信息 | `await auth.$context` | Promise → `AuthContext` | 初始化失败原样拒绝 |

```ts
// packages/better-auth/src/auth/base.ts · handler
// 节选；注释为讲解补充
const handler = async (request: Request) => {
  const ctx = await authContext;
  // 每个 HTTP 请求都从共享上下文派生副本，
  // 避免动态 baseURL 或 trustedOrigins 污染并发请求。
  let handlerCtx: AuthContext;
  if (isDynamicBaseURLConfig(options.baseURL)) {
    handlerCtx = await resolveRequestContext(
      ctx,
      request,
      resolveDynamicTrustedProxyHeaders(ctx.options),
    );
  } else {
    handlerCtx = Object.create(
      Object.getPrototypeOf(ctx),
      Object.getOwnPropertyDescriptors(ctx),
    ) as AuthContext;
    // 无 baseURL 时从请求推导 host，并在副本上重算 trust 列表
    // ...
  }
  const { handler } = router(handlerCtx, options);
  return runWithAdapter(handlerCtx.adapter, () => handler(request));
};
```

**设计与实践**

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计与不变量 | 共享上下文只读；请求派生字段必须在副本上写入。`handlerCtx` 隔离 host，`runWithAdapter` 隔离事务上下文。 |
| 防住的故障 | 并发请求互相污染 `baseURL` 与信任列表；初始化未完成就开始处理请求。 |
| 可迁移实践 | 把“与请求绑定的配置”做成请求级派生对象；在入口统一克隆，业务层只读。适用于多租户域名、按 host 的信任列表。 |
| 适用条件与代价 | 每次请求克隆有一层对象分配与 trust 重算成本；静态单域名可缓存派生结果。 |
| 更简单的替代 | 只有单 host 时固定 `baseURL`，直接共享上下文，不执行动态解析。 |
| 最小契约与边界测试 | 契约是“并发请求之间不得互相看见 host/trust 写入”。测试同时发两个不同 `Host` 的请求，断言各自 OAuth 回调地址与 trust 判断不串线。 |
| 设计启示 | 隔离不是靠“小心不要改”，而是靠结构上拿不到共享可变对象。 |

#### 组件：Router 与 endpoint 管线

这个组件把请求分派到端点并统一执行 hooks，解决 HTTP 与内部调用行为漂移的问题。它负责协议适配与错误归一化，不处理业务规则。

读图目标：看清一次请求如何在 middleware、before、handler、after 之间流转。

```mermaid
flowchart TD
    accTitle: 请求进入 endpoint 管线的路径
    E([HTTP 请求]):::entry --> M[源站校验]:::core
    M --> O{onRequest}:::core
    O -->|放行| B[前置钩子]:::core
    O -->|短路| X[响应或错误]:::warn
    B --> H[[端点处理器]]:::core
    H --> A[后置钩子]:::core
    H -->|抛错| X
    A --> R([响应或返回值]):::ok
```

`router` 把基础、插件与 `ok/error` endpoint 合成一张表；origin check、rate limit、插件 `onRequest` 只在 HTTP 入口执行。进入 **公共 dispatch** 后先跑用户 hooks，再跑插件 hooks；raw `Response` 会跳过 after hooks。

`auth.api.*` 也经过同一个 `dispatchAuthEndpoint`，但不经过 HTTP-only middleware。before hook 可以短路；endpoint 抛出的 `APIError` 在响应路径被序列化为 `Response`，在直接 API 路径被重新抛出并附带合并后的 headers。

| 用法 | 触发条件 | 调用入口 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 路由 HTTP 请求 | 宿主调用 handler | `router(ctx, options)` | `Request` → `Response` | 禁用路径 404；rate limit 429；origin 失败 403 |
| 直接调用端点 | 服务端代码调用 `auth.api` | `toAuthEndpoints` | 结构化参数 → 数据 | `APIError` 抛出，附带头信息 |
| 插件前置处理 | 每次 HTTP 请求、路由匹配前 | `onRequest` | 原请求 → 新请求或 `Response` | 返回响应即短路 |
| 插件后置处理 | 端点产生响应后 | `onResponse` | `Response` → `Response` | 可替换响应；抛出由宿主处理 |

```ts
// packages/better-auth/src/api/dispatch.ts · getHooks 与 dispatchAuthEndpoint
// 节选；注释为讲解补充
const beforeHooks: Hook[] = [];
const afterHooks: Hook[] = [];
if (authContext.options.hooks?.before) {
  beforeHooks.push({ matcher: () => true, handler: beforeHookHandler });
}
// 插件 hook 追加在用户 hook 之后，保证用户先看到原始上下文
if (pluginBeforeHooks.length) beforeHooks.push(...pluginBeforeHooks);
if (pluginAfterHooks.length) afterHooks.push(...pluginAfterHooks);

const before = await runBeforeHooks(internalContext, beforeHooks, endpoint, operationId);
if ("context" in before && before.context) {
  internalContext = defuReplaceArrays(before.context, internalContext);
} else if (before) {
  // 短路：响应路径转 Response，非响应路径按 returnHeaders 包装
  return shouldReturnResponse
    ? toResponse(before, { headers: responseHeaders })
    : input.returnHeaders
      ? { headers: responseHeaders, response: before }
      : before;
}
```

**设计与实践**

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计与不变量 | 两个入口共享 hook 与错误语义；HTTP-only middleware 不进入直接 API。before hook 的 `context` 修改在循环结束后才合并，后续 before 看不到前序改动。 |
| 防住的故障 | HTTP 专属校验误伤服务端调用；hook 顺序漂移；错误响应丢失 headers。 |
| 可迁移实践 | 用“入口适配器 + 单一 dispatch”避免两套认证路径漂移；把 HTTP 专属策略（CSRF、rate limit）留在入口，把业务 hook 留在 dispatch。 |
| 适用条件与代价 | 入口差异越大，越需要显式分层；所有请求都过 hook 会增加延迟，可对高吞吐 endpoint 关闭无关 hook。 |
| 更简单的替代 | 只有 HTTP 入口时，可以直接把 middleware 串在路由上，不必维护第二套 API 包装。 |
| 最小契约与边界测试 | 契约是“同一个 endpoint 经 HTTP 与 `auth.api` 触发同一组 before/after，且错误形状可预测”。测试一个 before 短路、一个 handler 抛 `APIError`、一个 raw `Response` 跳过 after。 |
| 设计启示 | 统一管线降低行为分叉，但必须把“哪些 middleware 只属于某个入口”写进契约，而不是靠调用方记忆。 |

#### 组件：认证端点

这些端点实现登录、注册、OAuth 与会话读取等用例，解决“认证规则放在哪里”的问题。它们调用语义化 adapter，不直接拼 SQL。

读图目标：看清内置端点各自依赖哪些外部对象。

```mermaid
flowchart TD
    accTitle: 内置认证端点的四类业务入口
    C([客户端或宿主]):::entry --> E1[邮箱登录]:::core
    C --> E2[邮箱注册]:::core
    C --> E3[OAuth 回调]:::core
    C --> E4[读取会话]:::core
    E1 --> I[内部 Adapter]:::core
    E2 --> I
    E3 --> P[OAuth 服务]:::external
    P --> I
    E4 --> S[会话存储]:::store
```

**认证端点**是唯一编排业务的地方：邮箱登录查 credential account、验密码、建 session；注册在事务里建 user/account；OAuth 回调交换 code、解析 profile、链接或创建用户；`getSession` 先读 cookie cache，再回源服务端。

邮箱登录会故意在用户不存在时也执行一次密码哈希，避免响应时间泄露账号是否存在；成功后的提交点是 `createSession`，随后 `setSessionCookie` 把 token 与可选缓存写入响应。密码错误时不应产生 session 或 cookie。

| 用法 | 触发条件 | 调用入口 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 邮箱登录 | 用户提交邮箱密码 | `signInEmail` | `{ email, password }` → `{ user, token }` 与 Cookie | 统一 401，无 Cookie |
| 邮箱注册 | 用户创建账号 | `signUpEmail` | `{ name, email, password }` → `{ user, token }` | 重复邮箱 422 或泛化成功；回滚 |
| 社交登录 | 用户点击 provider | `signInSocial` | `{ provider, callbackURL }` → 授权 URL | provider 不存在返回错误 |
| OAuth 回调 | provider 重定向回来 | `callbackOAuth` | `{ code, state }` → 302 与 Cookie | state/code 失败转错误页 |
| 撤销会话 | 用户或管理员要求登出 | `revokeSession`、`revokeSessions` | token 或 headers → 状态 | 存储写入失败时不伪报成功 |

```ts
// packages/better-auth/src/api/routes/sign-in.ts · signInEmail
// 简化示意；注释为讲解补充
const userRecord = await ctx.context.internalAdapter.findUserByEmail(
  email.toLowerCase(),
  { includeAccounts: true },
);
// 无效邮箱也做一次哈希，避免以响应时间枚举账号
if (!userRecord || !credentialAccount) {
  await ctx.context.password.hash(password);
  throw APIError.from("UNAUTHORIZED", BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD);
}
const validPassword = await ctx.context.password.verify({
  hash: credentialAccount.password,
  password,
});
if (!validPassword) {
  throw APIError.from("UNAUTHORIZED", BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD);
}
const session = await ctx.context.internalAdapter.createSession(
  user.id,
  ctx.body.rememberMe === false,
);
await setSessionCookie(ctx, { session, user }, ctx.body.rememberMe === false);
```

**设计与实践**

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计与不变量 | 业务规则在端点，持久化在 adapter；密码失败不建 session；OAuth 回调只信任已校验的 provider 身份。 |
| 防住的故障 | 通过错误响应差异枚举账号；失败路径仍写 session；未校验的 OAuth 身份建立会话。 |
| 可迁移实践 | 把“账号是否存在”的差异消掉，避免认证端点成为枚举 oracle；把 session 创建放在业务校验之后。 |
| 适用条件与代价 | 常数时间哈希增加无效登录成本，高流量登录入口需要 rate limit 配合。 |
| 更简单的替代 | 内部系统可接受枚举风险时，可省去无效邮箱哈希，但会留下时间侧信道。 |
| 最小契约与边界测试 | 契约是“错误密码、无账号、无 credential 都返回同一错误且不写 session”。测试三条失败路径后检查 session 表为空、响应无 `Set-Cookie`。 |
| 设计启示 | 认证端点的安全性来自失败路径同样严格，而不只是成功路径能登录。 |

#### 子系统小结：认证执行层

**设计与实践**

| 设计与实践 | 结论 |
| --- | --- |
| 组件分工与共同保证 | Auth 管理生命周期，Router 统一入口与 hook，端点实现业务；三者共同保证“任何客户端都走同一 dispatch”。 |
| 设计理念与取舍 | 请求相关状态由入口隔离，业务状态由 adapter 拥有，协议错误由 dispatch 归一化；多入口抽象换来行为一致，代价是多一层上下文。 |
| 可迁移实践 | 先固定一条 dispatch 契约，再让 HTTP 与内部调用分别适配；不要在两个入口各复制一套认证逻辑。 |
| 适用条件与代价 | 适用于多入口认证库；小应用为了这个抽象会增加一层函数与上下文对象。 |
| 更简单替代与最小契约 | 只有单一入口时可合并 router 与端点，但仍要保留“验证失败不写状态”的契约。边界测试用同一 endpoint 分别走 HTTP 与 `auth.api`，比对 hook 次数与错误形状。 |

### 子系统：状态与扩展层

```mermaid
flowchart TD
    accTitle: 状态扩展层的存储与扩展边界
    E[认证端点]:::core --> I[内部 Adapter]:::core
    I --> D[数据库存储]:::store
    I --> S[二级存储]:::store
    E --> C[会话 Cookie]:::store
    P[插件注册]:::core --> I
    U[客户端绑定]:::entry -->|HTTP| E
    I --> K[权威会话判定]:::core
```

状态层把“认证语义”和“存储细节”分开：`InternalAdapter` 暴露 `createSession`、`findSession`、`deleteSession` 等语义操作，具体 SQL/Redis 读写由 adapter 完成。cookie 只是凭据载体，插件只通过上下文与 hooks 介入，不直接持有数据库连接。

这里的状态归属有三类：数据库中的 user/account/session/verification 是持久业务状态，secondary storage 中的会话副本是读优化，浏览器 cookie 是客户端凭据。三者不能混为一个“session 对象”，否则撤销与过期会失去唯一判断点。

#### 组件：InternalAdapter

这个组件把会话与验证记录的语义操作收进一层，解决数据库、缓存、事务与 hooks 的组合问题。它向上暴露认证语义，不暴露具体 SQL。

读图目标：先看写入时两份存储的顺序，再看读取时哪一份能作为权威源。

```mermaid
flowchart TD
    accTitle: 会话创建时的存储写入顺序
    C([创建会话]):::entry --> H{有二级存储}:::core
    H -->|否| D[数据库存储]:::store
    H -->|是| K{数据库兜底}:::core
    K -->|是| D
    K -->|否| S[二级存储]:::store
    D --> M[可选镜像]:::core
    M --> S
    D -->|失败| X([回滚事务]):::danger
    S -->|失败| X
```

`createSession` 先生成 token、过期时间和默认字段，再由 `createWithHooks` 决定主写入与镜像。没有二级存储时直接写数据库；有二级存储且 `storeSessionInDatabase` 为真时，数据库才是可回退的**权威源**，否则二级存储就是唯一会话源，写入失败必须让外层事务回滚。

| 用法 | 触发条件 | 调用入口 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 创建会话 | 登录、注册或 OAuth 成功 | `createSession` | userId、记住我 → `Session` | 主写入或镜像失败向上抛错，可回滚 |
| 读取会话 | 缓存缺失或敏感操作回源 | `findSession` | token → 会话 + 用户或 `null` | 过期、撤销、preserve 模式返回空 |
| 撤销会话 | 登出、改密或管理员操作 | `deleteSession`、`deleteUserSessions` | token/userId → 删除 | 缓存写失败时仍抛错，不伪报撤销 |
| 验证记录消费 | 邮件、重置密码等一次性凭证 | `consumeVerificationValue` | identifier → 记录或 `null` | 已过期或并发失败返回空 |

```ts
// packages/better-auth/src/db/internal-adapter.ts · createSession
// 节选；注释为讲解补充
const mirrorSessionToSecondaryStorage = async (sessionData: Session) => {
  // 先更新活动会话索引，再写会话值；TTL 按 expiresAt 计算
  await setActiveSessionReferences(userId, nextReferences, now);
  await secondaryStorage.set(
    data.token,
    JSON.stringify({ session: sessionData, user }),
    sessionTTL,
  );
  return sessionData;
};

const res = await createWithHooks(data, "session", secondaryStorage
  ? {
      fn: async (sessionData) => {
        // 数据库能兜底时，镜像可以延迟到事务提交后；否则必须留在事务内
        if (!deferMirror) return mirrorSessionToSecondaryStorage(sessionData);
        await queueAfterTransactionHook(() => mirrorSessionToSecondaryStorage(sessionData));
        return sessionData;
      },
      executeMainFn: storeInDb,
    }
  : undefined);
```

```mermaid
flowchart TD
    accTitle: 会话读取的缓存与回退顺序
    R([查找会话]):::entry --> Q{缓存命中}:::core
    Q -->|是| V{撤销 cutoff}:::warn
    V -->|是| N([返回空]):::danger
    V -->|否| K([返回会话]):::ok
    Q -->|否| F{允许查库}:::core
    F -->|是| D[数据库存储]:::store
    F -->|否| N
```

读取时先查二级存储。缓存命中还要比对撤销 cutoff；缓存缺失时只有 `storeSessionInDatabase` 为真且 `preserveSessionInDatabase` 不为真才查库。**preserve 模式**的数据库行只用于审计，不能把已撤销会话重新读活。

```ts
// packages/better-auth/src/db/internal-adapter.ts · findSession
// 节选；注释为讲解补充
if (secondaryStorage) {
  const cached = await secondaryStorage.get(token);
  // preserve 模式下数据库行是审计记录，不能用来复活已撤销会话
  if (
    !cached &&
    (!options.session?.storeSessionInDatabase ||
      ctx.options.session?.preserveSessionInDatabase)
  ) {
    return null;
  }
  // 缓存存在时还要检查 token 是否早于 revokedBefore 截止线
}

// 缓存缺失且允许回退时才查询数据库；preserve 模式会在上面提前返回
const currentAdapter = await getCurrentAdapter(adapter);
const result = await currentAdapter.findOne<Session & { user: User | null }>({
  model: "session",
  where: [{ field: "token", value: token }],
  join: { user: true },
});
if (!result?.user) return null;
const { user, ...session } = result;
return {
  session: parseSessionOutput(ctx.options, session),
  user: parseUserOutput(ctx.options, user),
};
```

**设计与实践**

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计与不变量 | 会话写入必须同时受事务与缓存失败约束；读取的优先级由配置决定，不能把“有缓存”当成“权威”。 |
| 防住的故障 | 注册半成功留下 user 却没有 session；缓存副本复活已撤销会话；验证记录被重复消费。 |
| 可迁移实践 | 把“主存储/缓存”策略收进一个内部 adapter，业务端点只调语义方法；给缓存缺失写清楚回退条件。 |
| 适用条件与代价 | 多存储适合读多写少、需要跨实例共享的场景；同步双写增加失败面，延迟镜像会带来短暂不一致。 |
| 更简单的替代 | 单实例小应用只用一个数据库会话表，不做二级存储镜像。 |
| 最小契约与边界测试 | 契约是“事务提交前缓存不出现新会话；回滚后数据库与缓存都没有半成品”。测试让缓存写入失败，断言 user/session 回滚；再测缓存缺失时 preserve 模式返回空。 |
| 设计启示 | 读写两份状态不是问题，问题是每份状态有没有被明确命名为“权威”或“缓存”。 |

#### 组件：Cookie 与会话缓存

这个组件把会话凭据写入浏览器并可选缓存会话数据，解决“每次请求是否必须查服务端”的问题。它只处理编码、签名与分片，不决定会话是否有效。

读图目标：看清一次 `Set-Cookie` 如何从 session 变成 token 与可选缓存。

```mermaid
flowchart TD
    accTitle: 会话 Cookie 写入与分片回退
    S([写入会话 Cookie]):::entry --> T[签名 token Cookie]:::core
    S --> C{缓存开关}:::core
    C -->|关| N[不写缓存]:::warn
    C -->|开| E[编码会话数据]:::core
    E --> L{分片超限}:::warn
    L -->|否| W[写入分片]:::store
    L -->|是| N
    W --> R([后续读取]):::ok
```

`setSessionCookie` 先写签名的 `session_token`，再根据 `cookieCache.enabled` 决定是否写 `session_data`。`setCookieCache` 默认用 `compact`，也支持 `jwt` 与 `jwe`；无服务端存储时初始化默认启用 JWE。

```mermaid
flowchart TD
    accTitle: 浏览器 cookie 容量与回退分支
    A([会话对象]):::entry --> B{启用缓存}:::core
    B -->|否| T[只写 token cookie]:::ok
    B -->|是| C[编码并切分]:::core
    C --> D{超过 100 片}:::warn
    D -->|是| T
    D -->|否| E[写入分片]:::store
```

编码后的字符串按单 cookie 4050 字节上限切分，最多 100 片，超限则跳过缓存。这个分支只决定“能否写缓存”，不会取消已经签发的 session token。

**cookie cache** 不是另一份 session 表：它仍要携带 token、版本和过期时间，读取时还要与当前签名 token 比对。无服务端存储且启用缓存时，cookie cache 会成为唯一会话记录；有服务端存储时，它只是可以随时丢弃的加速层。

| 用法 | 触发条件 | 调用入口 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 写会话 Cookie | 登录或注册成功 | `setSessionCookie` | session + user → `Set-Cookie` | 外部会话不写；缓存失败不阻塞 token |
| 写缓存 | 启用 cookie cache | `setCookieCache` | session + user → 编码缓存 | 超分片上限跳过缓存 |
| 读缓存 | 普通 `getSession` | `decodeCookieCache` | cookie → payload 或 `null` | 验签失败、版本不符、过期都失效 |
| 清理旧分片 | 缓存关闭或失效 | `createSessionStore().clean` | 旧 cookie 名 → 过期头 | 无法清理时仍回源服务端 |

```ts
// packages/better-auth/src/cookies/session-store.ts · chunkCookie
// 节选，省略日志；注释为讲解补充
const MAX_COOKIE_SIZE = 4050;
const MAX_COOKIE_CHUNKS = 100;

const chunkSize = getMaxCookieValueSize(
  `${cookie.name}.${MAX_COOKIE_CHUNKS - 1}`,
  cookie.attributes,
);
const chunkCount =
  chunkSize > 0 ? Math.ceil(cookie.value.length / chunkSize) : Infinity;

if (chunkCount <= 1) {
  chunks[cookie.name] = cookie.value;
  return [cookie];
}
if (chunkCount > MAX_COOKIE_CHUNKS) {
  // 超过 100 片就放弃缓存，调用方仍会过期旧分片
  return [];
}

const cookies: Cookie[] = [];
for (let i = 0; i < chunkCount; i++) {
  const name = `${cookie.name}.${i}`;
  const start = i * chunkSize;
  const value = cookie.value.substring(start, start + chunkSize);
  cookies.push({ ...cookie, name, value });
  chunks[name] = value;
}
return cookies;
```

**设计与实践**

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计与不变量 | 单 cookie 大小与分片数都有上限；超限必须可回退，不能让“写缓存失败”变成“登录失败”。 |
| 防住的故障 | 序列化数据超过浏览器 cookie 配额导致登录失败；旧缓存越过 token 或版本校验。 |
| 可迁移实践 | 把大对象编码后再分片，分片前按真实序列化开销测量；保留一个显式的“放弃缓存”分支。 |
| 适用条件与代价 | 适合把会话数据放浏览器以减少读库；100 片已超过 RFC 6265 要求的每域至少 50 条，真实浏览器可能先触发配额淘汰。 |
| 更简单的替代 | 会话数据较小就别缓存，直接每次查服务端；或只缓存用户 id 与过期时间。 |
| 最小契约与边界测试 | 契约是“缓存读取必须校验 token、版本、过期；超限不写且回读服务器”。测试构造超长 session，断言响应不写 `session_data`、后续仍能通过服务端读取。 |
| 设计启示 | cookie cache 的容量问题应通过“可丢弃”解决，而不是通过扩大 cookie 上限解决。 |

#### 组件：插件与客户端

这组组件提供装配扩展与浏览器调用能力，解决“能力如何注入核心、前端如何复用类型”的问题。插件不能绕过核心契约，客户端不直接访问服务端对象。

读图目标：看清插件装配与浏览器调用如何跨越同一条边界。

```mermaid
flowchart TD
    accTitle: 插件装配与客户端绑定
    P([plugins 数组]):::entry --> I[插件初始化]:::core
    I --> O[合并选项与钩子]:::core
    O --> R[重建内部 Adapter]:::core
    C([浏览器应用]):::entry --> A[创建客户端]:::core
    A --> F[请求与状态]:::core
    F --> E[HTTP 端点]:::core
```

插件是**运行时组合**：`init` 可以返回新的 options 或 context，`databaseHooks` 与 `trustedOrigins` 会被单独收集，最后统一重建 `InternalAdapter`。插件端点的 key 可以覆盖基础端点，但路由冲突会在初始化时被检查并记录日志。

客户端不直接调用服务端函数。`getClientConfig` 创建一个带 `credentials: "include"` 的 `$fetch`，并把 session 状态放进 atom；React 等框架绑定再把 atom 映射成 hook/store。HTTP 与 cookie 是唯一跨进程契约。

| 用法 | 触发条件 | 调用入口 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| 服务端插件初始化 | `betterAuth` 初始化 | `plugin.init` | `AuthContext` → options/context | 缺少依赖在初始化阶段抛错 |
| 客户端创建 | 浏览器模块加载 | `createAuthClient` | options → 带代理的 client | 无 `credentials` 支持时降级 fetch |
| 客户端调用 | UI 触发登录、会话等动作 | `authClient.signIn.email` | 参数 → 数据或 error | 错误进入 callback；不直接改服务端状态 |
| 插件扩展客户端 | 注册了插件 atoms/actions | `getAtoms`、`getActions` | `$fetch` → atoms/actions | 插件类型不符在编译期暴露 |

```ts
// packages/better-auth/src/context/helpers.ts · runPluginInit
// 节选；注释为讲解补充
for (const plugin of plugins) {
  if (!plugin.init) continue;
  const result = await plugin.init(context);
  if (typeof result === "object") {
    if (result.options) {
      const { databaseHooks, trustedOrigins, ...restOpts } = result.options;
      if (databaseHooks) dbHooks.push({ source: `plugin:${plugin.id}`, hooks: databaseHooks });
      if (trustedOrigins) pluginTrustedOrigins.push(trustedOrigins);
      options = defu(options, restOpts); // 用户显式配置优先，插件补缺
    }
    if (result.context) Object.assign(context, result.context);
  }
}
// 最后用合并后的 options 重建 internalAdapter
context.internalAdapter = createInternalAdapter(context.adapter, {
  options,
  logger: context.logger,
  hooks: dbHooks,
  generateId: context.generateId,
});
```

```ts
// packages/better-auth/src/client/config.ts · getClientConfig
// 节选；注释为讲解补充
const $fetch = createFetch({
  baseURL,
  // 浏览器必须带 cookie 才能把认证会话发回宿主
  ...(isCredentialsSupported ? { credentials: "include" } : {}),
  method: "GET",
  customFetchImpl: fetch,
  ...restOfFetchOptions,
});
const { $sessionSignal, session, broadcastSessionUpdate } = getSessionAtom($fetch, options);
```

**设计与实践**

| 设计与实践 | 结论 |
| --- | --- |
| 核心设计与不变量 | 插件按配置顺序装配，用户配置优先；client 与服务端只通过 HTTP/cookie 通信。 |
| 防住的故障 | 插件覆盖用户显式配置；插件 hooks 未进入已构建的 adapter；客户端与服务端状态错位。 |
| 可迁移实践 | 给扩展点定义“能改什么、不能改什么”：插件可追加 endpoint/hook/context，但不能绕过 session 与事务契约。 |
| 适用条件与代价 | 插件化适合能力多、部署差异大的库；代价是启动顺序与覆盖规则成为 API 的一部分，升级要兼容旧顺序。 |
| 更简单的替代 | 应用内部不需要动态插件时，用显式函数组合与依赖注入即可。 |
| 最小契约与边界测试 | 契约是“插件 init 返回的 options 不覆盖用户显式值，前序插件 context 对后序可见”。测试两个插件改同一字段、再加一个只读 context 的插件，断言合并顺序与 internalAdapter 已重建。 |
| 设计启示 | 扩展性不是“开放所有对象”，而是把可组合的点和不可绕过的约束分开。 |

#### 子系统小结：状态与扩展层

**设计与实践**

| 设计与实践 | 结论 |
| --- | --- |
| 组件分工与共同保证 | InternalAdapter 决定读写顺序，Cookie 决定浏览器凭据，插件决定扩展点；共同保证“会话可撤销、缓存可丢弃、插件可组合”。 |
| 设计理念与取舍 | 把持久状态、传输凭据和扩展配置分开命名；敏感判断回到服务端权威源，缓存可丢弃，插件可组合；代价是双写、分片与顺序规则进入运维面。 |
| 可迁移实践 | 先为会话定义唯一权威源，再决定缓存与镜像；先为插件定义顺序与优先级，再开放 context。 |
| 适用条件与代价 | 多存储、多插件适合平台化；小应用可只保留数据库会话与静态配置。 |
| 更简单替代与最小契约 | 无持久存储时接受“签名 cookie 即权威”，但必须承认无法服务端撤销。边界测试用“旧缓存 + 已撤销服务端记录”访问敏感接口，期望 401。 |

## 深入分析：接口与实现

下面的类图不是源码里的 class 继承图，而是把 `type`、`interface` 与工厂函数映射成 UML 关系；仓库本身不使用 class 体系，图中的 `<|--` 不会出现。

```mermaid
classDiagram
    accTitle: AuthContext 组合的接口与实现
    class Auth {
        +handler Promise~Response~
        +api
        +$context Promise~AuthContext~
    }
    class AuthContext {
        +options
        +adapter DBAdapter
        +internalAdapter InternalAdapter
        +setNewSession
    }
    class BetterAuthPlugin {
        <<interface>>
        +id string
        +init
        +endpoints
        +hooks
    }
    class DBAdapter {
        <<interface>>
        +create
        +findOne
        +transaction
        +consumeOne
    }
    class InternalAdapter {
        <<interface>>
        +createSession
        +findSession
        +deleteSession
        +consumeVerificationValue
    }
    class Endpoint {
        +path string
        +method
        +handler
    }
    class Client {
        +$fetch
        +session
    }
    Auth *-- AuthContext : 组合
    Auth o-- Endpoint : 路由
    AuthContext o-- DBAdapter : 持有
    AuthContext *-- InternalAdapter : 构建
    AuthContext o-- BetterAuthPlugin : 组合
    InternalAdapter ..> DBAdapter : 读写
    Client ..> Auth : HTTP
```

图中的 `*--` 表示生命周期组合，`o--` 表示装配或持有，`..>` 表示依赖或 HTTP。`AuthContext.adapter` 由初始化注入，`internalAdapter` 在插件 init 后重建，所以插件不能假设自己拿到的是最终 adapter。

类型只保证形状与调用签名，不保证初始化完成或配置合法。`adapter` 与 `internalAdapter` 虽是非可选字段，后者要等插件 init 后才重建；动态 `baseURL` 要等请求进来才解析。==编译期类型不能替代装配顺序与请求边界检查==。

| 关键连线 | 源码符号 | 类型/编译期保证 | 运行时检查 |
| --- | --- | --- | --- |
| Auth → AuthContext | `$context`、`handler` | `$context` 是 `Promise<AuthContext>`，handler 返回 `Promise<Response>` | handler 每次 `await authContext`；动态 host 在 handler 内解析 |
| AuthContext → InternalAdapter | `runPluginInit`、`createInternalAdapter` | 接口方法签名在编译期固定 | 插件 init 顺序、`defu` 合并、最后重建 adapter |
| Auth → Endpoint | `getEndpoints`、`toAuthEndpoints` | 插件 endpoint 类型合并进 `api` | 同名 key 覆盖、路径/方法冲突日志 |
| AuthContext → DBAdapter | `DBAdapter.transaction`、`consumeOne` | adapter 契约由 interface 描述 | 没有真实事务时读取 `adapterConfig.transaction === false` 退化 |
| Client → Auth | `createAuthClient`、`$fetch` | 只有客户端请求/响应类型 | `credentials: include`、cookie 域与 SameSite、CORS |

```ts
// packages/better-auth/src/types/auth.ts · Auth
// 节选；注释为讲解补充
export type Auth<Options extends BetterAuthOptions = BetterAuthOptions> = {
  handler: (request: Request) => Promise<Response>;
  fetch: (request: Request) => Promise<Response>;
  api: InferAPI<ReturnType<typeof router<Options>>["endpoints"]>;
  options: Options;
  $context: Promise<AuthContext<Options> & InferPluginContext<Options>>;
};
```

## 核心运行链路

沿用 Lin 的用例：注册、登录、Google 授权、管理员撤销旧会话后再改密。四张时序图分别聚焦提交边界、缓存读取、OAuth 往返和撤销后的拒绝路径，名称与全景图保持一致。

### 链路一：邮箱注册与提交后邮件

```mermaid
sequenceDiagram
    accTitle: 邮箱注册时事务提交与邮件发送的边界
    participant B as 浏览器
    box 宿主进程
        participant H as 宿主处理器
        participant R as 端点管线
        participant S as 注册端点
        participant I as InternalAdapter
    end
    participant D as 数据库
    participant M as 邮件服务

    B->>H: POST /sign-up/email
    H->>R: 路由并 dispatch
    R->>S: 执行注册端点
    S->>S: runWithTransaction
    S->>I: createUser 与 linkAccount
    I->>D: 写入 user 与 account
    S->>S: queueAfterTransactionHook
    S->>I: createSession 延迟镜像
    I->>D: 写入 session
    alt 提交成功
        D-->>S: 事务提交
        Note over S,M: 提交点之后才触发验证邮件
        S->>M: 提交后触发邮件
        S-->>R: token 与 user
        R-->>H: 返回 Response 与 Cookie
        H-->>B: 200 创建成功
    else 回滚
        D-->>S: 事务回滚
        Note over S,M: 待执行钩子丢弃，邮件不发送
        S-->>R: 抛出错误
        R-->>H: 返回错误 Response
        H-->>B: 错误响应
    end
```

提交点是 `adapter.transaction` 的成功返回。提交前任何一步失败，user、account、session 一起回滚；提交后邮件发送失败只记录日志，不回滚已注册用户。

```ts
// packages/better-auth/src/api/routes/sign-up.ts · signUpEmail
// 节选；注释为讲解补充
await queueAfterTransactionHook(async () => {
  // 只有事务提交后才会生成并发送验证链接
  const token = await createEmailVerificationToken(
    ctx.context.secret,
    createdUser.email,
    undefined,
    ctx.context.options.emailVerification?.expiresIn,
    { userId: createdUser.id },
  );
  await ctx.context.runInBackgroundOrAwait(
    sendVerificationEmail({ user: createdUser, url, token }, request),
  );
}, {
  onError: (error) => ctx.context.logger.error("Failed to send sign-up email", error),
});

const session = await ctx.context.internalAdapter.createSession(
  createdUser.id,
  rememberMe === false,
  undefined,
  undefined,
  // 仅当数据库能兜底会话时，才允许把二级存储镜像推迟到提交后
  { deferSecondaryStorageWrites: true },
);
```

| 失败位置 | 已发生的结果 | 责任方与恢复 |
| --- | --- | --- |
| `createUser` 前 | 无写入 | 端点抛错，无后置钩子 |
| `createSession` 或镜像失败 | 事务内写入被适配器回滚 | `runWithTransaction` 丢弃钩子并抛错 |
| 事务提交后邮件失败 | user/session 已提交 | `onError` 记录日志，不回滚 |
| 适配器无真实事务 | 写入可能已生效 | 代码保留写入并运行已排队钩子，由调用方承担不一致 |

### 链路二：邮箱登录与读取会话

```mermaid
sequenceDiagram
    accTitle: 邮箱登录与读取会话的两条读取路径
    participant B as 浏览器
    box 宿主进程
        participant H as 宿主处理器
        participant R as 端点管线
        participant S as 认证端点
        participant I as InternalAdapter
    end
    participant D as 数据库

    B->>H: POST /sign-in/email
    H->>R: 路由并 dispatch
    R->>S: 执行 signInEmail
    S->>I: findUserByEmail
    I->>D: 查询 user 与 account
    D-->>S: 返回记录
    S->>S: 校验密码哈希
    S->>I: createSession
    I->>D: 写入 session
    S->>S: setSessionCookie
    S-->>R: token 与 user
    R-->>H: 返回 Response 与 Set-Cookie
    H-->>B: 200 与 Cookie
    B->>H: GET /get-session
    H->>R: 路由并 dispatch
    R->>S: 执行 getSession
    S->>S: 验签 token 与缓存
    alt 缓存有效
        S-->>R: 返回会话与用户
        R-->>H: Response
        H-->>B: 200 会话
    else 缓存不可用
        S->>I: findSession
        I->>D: 查询 session
        D-->>S: 返回记录
        S-->>R: 返回会话并刷新缓存
        R-->>H: Response 与 Set-Cookie
        H-->>B: 200 会话
    end
```

登录的提交点是 `createSession` 成功，随后 token 与可选缓存进入响应。后续即使浏览器带着有效缓存，缺少签名 token 也会返回 null；缓存命中也必须通过 token 与版本校验。

```ts
// packages/better-auth/src/api/routes/session.ts · getSession
// 节选；注释为讲解补充
const sessionCookieToken = await ctx.getSignedCookie(
  ctx.context.authCookies.sessionToken.name,
  ctx.context.secret,
);
if (!sessionCookieToken) return null;

const shouldUseCookieCache =
  ctx.context.options.session?.cookieCache?.enabled === true &&
  !ctx.query?.disableCookieCache;

const sessionDataCookie = getChunkedCookie(
  ctx,
  ctx.context.authCookies.sessionData.name,
);
const payload = shouldUseCookieCache && sessionDataCookie
  ? await decodeCookieCache(ctx, sessionDataCookie)
  : null;

if (payload?.session) {
  // 节选：还需比对 cookieCache.version 与两个 expiresAt
  const cached = payload.session;
  const expired =
    payload.expiresAt < Date.now() ||
    new Date(cached.session.expiresAt).getTime() < Date.now();
  if (cached.session.token !== sessionCookieToken || expired) {
    expireCookie(ctx, ctx.context.authCookies.sessionData);
  } else {
    return ctx.json({ session: cached.session, user: cached.user });
  }
}
```

### 链路三：OAuth 回调的成功与失败

```mermaid
sequenceDiagram
    accTitle: OAuth 回调在状态校验前后的分支
    participant B as 浏览器
    box 宿主进程
        participant H as 宿主处理器
        participant R as 端点管线
        participant C as OAuth 回调
        participant I as InternalAdapter
    end
    participant P as OAuth 服务

    B->>H: GET /callback/google
    H->>R: 路由并 dispatch
    R->>C: 执行 callbackOAuth
    C->>C: parseState 校验 state
    alt 状态无效
        C-->>R: 302 错误
        R-->>H: 返回 Response
        H-->>B: 302 到错误页
    else 状态有效
        C->>P: 用 code 与 verifier 换 token
        P-->>C: 返回 token 与用户信息
        C->>I: 查找或创建 user 与 account
        I-->>C: 返回用户记录
        C->>C: setSessionCookie
        C-->>R: 302 与 Set-Cookie
        R-->>H: 返回 Response
        H-->>B: 302 到 callbackURL
    end
```

state 失败不会进入 token 交换；成功则把 provider 身份落到 user/account，再签 session cookie。错误责任在 `callbackOAuth`：它把错误码写进 `error` 查询参数，调用 `redirectOnError` 返回 302。

```ts
// packages/better-auth/src/api/routes/callback.ts · callbackOAuth
// 节选；注释为讲解补充
if (!state) {
  const params = new URLSearchParams({ error: "state_not_found" });
  const redirectURL = appendQueryParams(defaultErrorURL, params);
  throw c.redirect(redirectURL);
}

// exchange 内部还会校验 iss 与必需的 id_token nonce
const exchanged = await exchangeOAuthCallback(c, provider, {
  code,
  codeVerifier,
  iss,
  idTokenNonce,
});
if (exchanged.error) {
  throw redirectOnError(exchanged.error);
}
```

### 链路四：撤销后的敏感操作

```mermaid
sequenceDiagram
    accTitle: 已撤销会话访问敏感操作的拒绝路径
    participant B as 浏览器
    box 宿主进程
        participant H as 宿主处理器
        participant R as 端点管线
        participant S as 改密端点
        participant I as InternalAdapter
    end
    participant C as 会话存储

    B->>H: POST /change-password
    H->>R: 路由并 dispatch
    R->>S: 执行端点
    S->>S: sensitiveSessionMiddleware
    Note over S,I: 清空可能来自缓存的 session
    S->>I: 强制禁用 cookie cache 读取
    I->>C: 读取服务端会话
    alt 服务端已撤销
        C-->>I: 无记录
        I-->>S: 返回 null
        S-->>R: 401
        R-->>H: 返回错误 Response
        H-->>B: 401 未授权
    else 服务端仍有效
        C-->>I: 返回 session
        I-->>S: 返回 session
        S-->>R: 200
        R-->>H: 返回 Response
        H-->>B: 200 修改成功
    end
```

管理员在 Redis 删除旧会话后，浏览器里的 `session_data` 仍可能是有效的签名数据；敏感中间件先清空 `ctx.context.session` 再禁用缓存回读服务端，旧缓存无法授权改密。失败责任在中间件：它把空会话转换成 401，而不是把缓存值继续传给业务。

```ts
// packages/better-auth/src/api/routes/session.ts · 权威会话读取
// 节选；注释为讲解补充
export const getAuthoritativeSessionFromCtx = async (ctx) => {
  if (!isStateful(ctx)) {
    return getSessionFromCtx(ctx);
  }
  // 前面的 hook 可能已把缓存会话写进 ctx.session，必须先清掉
  ctx.context.session = null;
  return getSessionFromCtx(ctx, { disableCookieCache: true });
};

export const sensitiveSessionMiddleware = createAuthMiddleware(async (ctx) => {
  const session = await getAuthoritativeSessionFromCtx(ctx);
  if (!session?.session) {
    throw APIError.from("UNAUTHORIZED", {
      message: "Unauthorized",
      code: "UNAUTHORIZED",
    });
  }
  return { session };
});
```

## 关键机制与设计取舍

机制部分只保留四个会直接改变行为的边界：双入口分流、会话权威源、OAuth state、事务后置副作用。每个机制都先给出发生条件的图，再落到源码。

### 机制：双入口归一化与错误边界

读图目标：看清 HTTP 与 `auth.api` 在哪里分叉、在哪里汇合。

```mermaid
flowchart TD
    accTitle: 两个入口如何汇聚到同一个 dispatch
    A([HTTP 请求]):::entry --> G{请求来源}:::core
    B([auth.api 调用]):::entry --> G
    G -->|HTTP| X[要 Response]:::core
    G -->|直接调用| N[要结构化值]:::core
    X --> D[[统一分发]]:::core
    N --> D
    D --> R[响应或返回值]:::ok
```

分叉点只在 `asResponse`：HTTP 请求要把结果序列化成 `Response`，直接调用默认返回结构化值。两者随后都进入 `dispatchAuthEndpoint`，共享 before/after hooks 与 `APIError` 合并逻辑；HTTP 专属的 origin、rate limit、插件 `onRequest` 不在这条公共路径里。

==同一个 endpoint 的行为不应因入口不同而改变==，但“如何提交请求、如何返回错误”可以不同。`toAuthEndpoints` 在每次调用时等待 `AuthContext`，为动态 `baseURL` 解析来源，然后才 dispatch；这也让 `auth.api` 能在服务端安全调用。

```ts
// packages/better-auth/src/api/to-auth-endpoints.ts · toAuthEndpoints
// 节选；注释为讲解补充
const rawContext = await ctx;
const pendingSchemaCheck = rawContext.checkSchema?.();
if (pendingSchemaCheck) await pendingSchemaCheck;

const authContext = isDynamicBaseURLConfig(rawContext.options.baseURL)
  ? await resolveDynamicContext(rawContext, context)
  : rawContext;

return dispatchAuthEndpoint(endpoint, {
  ...context,
  context: authContext,
  operationId,
  asResponse: context?.asResponse ?? isRequestLike(context?.request),
});
```

| 维度 | HTTP handler | `auth.api` |
| --- | --- | --- |
| 入口 | Web `Request` | 服务端函数调用 |
| 入口中间件 | origin check、rate limit、插件 `onRequest` | 不执行 |
| 公共管线 | before/after hooks、错误合并 | before/after hooks、错误合并 |
| 响应形态 | `Response` | 默认结构化数据，`asResponse: true` 才转 `Response` |
| 错误形态 | 状态码与响应体 | `APIError` 重新抛出，可带 headers |

### 机制：会话权威源与缓存绕过

读图目标：把会话生命周期拆成“可读缓存”和“可授权权威”两层。

```mermaid
stateDiagram-v2
    accTitle: 会话从签发到撤销和过期的生命周期
    [*] --> 已签发: 登录成功
    已签发 --> 服务端有效: 有服务端存储
    已签发 --> 仅签名Cookie: 无服务端存储
    服务端有效 --> 服务端有效: 刷新过期时间
    服务端有效 --> 已撤销: 撤销请求
    服务端有效 --> 已过期: 到期
    仅签名Cookie --> 已过期: 到期
    已撤销 --> [*]
    已过期 --> [*]
```

| 状态 | 进入条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已签发 | `createSession` 成功 | 生成 token；响应可写 token 与缓存 | 写 cookie、撤销、过期 |
| 服务端有效 | DB 或 secondary storage 读到记录 | 权威源有效；敏感操作必须从这里读 | 刷新、撤销、改密 |
| 仅签名Cookie | 无服务端存储，且启用 cookie cache | 签名 cookie 是唯一记录；无法服务端撤销 | 普通读取、换版本失效 |
| 已撤销 | 删除 token 或写入 cutoff | 敏感操作必须拒绝；普通读取可能仍看到未过期的缓存副本 | 重新登录 |
| 已过期 | `expiresAt` 已过 | 服务端读取返回空 | 重新登录 |

缓存命中只是读取视图，不改变上表状态；服务端处于“已撤销”时，普通读取仍可能看到未过期的缓存副本。

因此，在启用 cookie cache 的普通读取里，已撤销会话仍可能在 `maxAge` 窗口内被看到；官方文档建议缩短 `maxAge`，或对敏感操作传 `disableCookieCache: true`。

读图目标：撤销如何覆盖“索引漏记”的情况，并拒绝伪报成功。

```mermaid
flowchart TD
    accTitle: 批量撤销如何写入截止线并校验结果
    A([撤销请求]):::entry --> B[删除会话 token]:::core
    B --> C[写入截止时间]:::store
    C --> D{读取仍命中}:::warn
    D -->|是| E[返回失败]:::danger
    D -->|否| F([返回成功]):::ok
```

**撤销**不只删 token。`deleteCachedUserSessions` 还会写一个按用户维度的 `revoked-sessions-before` 截止时间，`isRevokedSession` 用 `createdAt` 与它比较；这样活动索引漏掉某个 token 时，旧会话仍有兜底判断。

管理员的批量撤销路径还会在写失败时抛出错误，要求调用方检查结果；测试专门断言“缓存写入失败时不能报告 `status: true`”。这类“失败不伪报成功”的处理与企业认证场景中的审计要求直接相关。

无服务端存储时没有可回源的权威，cookie cache 就是唯一会话记录，因此必须接受无法服务端撤销的代价。

::principle[有服务端存储时，服务端记录是权威，缓存只做加速]

```ts
// packages/better-auth/src/db/internal-adapter.ts · 撤销截止线
// 节选；注释为讲解补充
await secondaryStorage.set(
  revokedBeforeKey(userId),
  String(Math.max(revokedAt, previousRevokedBefore || 0)),
  revokedBeforeTTL,
);

for (const token of deletedTokens) {
  await secondaryStorage.delete(token);
}

// 读取缓存会话时：创建时间早于截止线就视为已撤销
const revokedBefore = await secondaryStorage.get(
  revokedBeforeKey(session.userId),
);
return new Date(session.createdAt).getTime() < Number(revokedBefore);
```

### 机制：OAuth 状态的跨请求绑定

读图目标：看清 state 在生成、浏览器往返、校验和消费之间的边界。

```mermaid
stateDiagram-v2
    accTitle: OAuth state 从生成到消费或拒绝
    [*] --> 已存储: 发起登录
    已存储 --> 待校验: 浏览器返回
    待校验 --> 有效: 校验通过
    待校验 --> 已拒绝: 校验失败
    待校验 --> 已拒绝: 过期
    有效 --> 已消费: 删除记录
    已消费 --> [*]
    已拒绝 --> [*]
```

| 状态 | 进入条件 | 表现与约束 | 可执行操作 |
| --- | --- | --- | --- |
| 已存储 | `generateState` 成功 | 存 `codeVerifier`、回调、`expiresAt`；DB 策略另设签名 cookie | 跳转 provider |
| 待校验 | 浏览器带回 `code` 与 `state` | 需匹配 state、cookie、OAuth state、过期时间 | 通过或拒绝 |
| 有效 | 校验通过 | 可拿 verifier 换 token；有效期最多 10 分钟 | 交换 code、建会话 |
| 已消费 | DB 记录删除或 cookie 过期 | 同一 state 不能再次完成回调 | 重新发起登录 |
| 已拒绝 | 缺失、不匹配、过期 | 转向 `errorURL`，不建立 session | 修复配置或重试 |

**数据库策略**把 state 写进 `verification`，并用一个 5 分钟的签名 `state` cookie 绑定浏览器；verification 自身 10 分钟过期。cookie 策略把 state 数据加密进 `oauth_state` cookie，maxAge 10 分钟。

```ts
// packages/better-auth/src/state.ts · parseGenericState
// 节选；注释为讲解补充
const stateCookieValue = await c.getSignedCookie(
  stateCookie.name,
  c.context.secret,
);
if (
  !skipStateCookieCheck &&
  (!stateCookieValue || stateCookieValue !== state)
) {
  throw new StateError("State mismatch: State not persisted correctly", {
    code: "state_security_mismatch",
    details: { state },
    errorURL: parsedData.errorURL,
  });
}

expireCookie(c, stateCookie);
// 删除 verification，后续同一 state 不应再找到记录
await c.context.internalAdapter.deleteVerificationByIdentifier(
  getAuthStateVerificationIdentifier(state),
);
```

::warning[状态读取与删除是两个步骤，不是原子消费，不能只靠它防并发重放]

```mermaid
sequenceDiagram
    accTitle: 两个并发回调可能同时读到同一个 state
    participant A as 回调 A
    participant B as 回调 B
    participant S as verification
    A->>S: 读取 state
    B->>S: 读取 state
    S-->>A: 返回有效记录
    S-->>B: 返回有效记录
    A->>S: 删除 state
    B->>S: 删除 state
```

源码先 `findVerificationValue` 再 `deleteVerificationByIdentifier`，没有使用 `consumeVerificationValue` 的原子 consume。授权码通常一次性，现实攻击面受限；若 provider 允许重复兑换，应改成数据库原子操作。

更完整的对照可看 Money Forward 的 split-session 实践：把一次性安全状态与可恢复的用户上下文拆成两条生命周期，再用 Redis `GETDEL` 原子消费安全状态；仅把删除提前仍不足以消除并发窗口。

### 机制：提交后副作用与事务退化

读图目标：看清事务成功、失败和无事务能力三种路径。

```mermaid
flowchart TD
    accTitle: 事务提交前后的副作用责任
    A([进入事务]):::entry --> B[执行适配器事务]:::core
    B --> C{执行结果}:::core
    C -->|成功| D[运行后置钩子]:::ok
    C -->|失败| E{支持真实事务}:::warn
    E -->|是| F[回滚并丢弃钩子]:::danger
    E -->|否| G[保留写入并运行钩子]:::danger
    D --> H([返回结果]):::ok
```

**正常路径**下，`runWithTransaction` 在 `adapter.transaction` 返回后才运行 `pendingHooks`；适配器可能因瞬时错误重放回调，所以每次 attempt 都会清空上一轮队列，==只有提交成功的那一轮钩子会执行==。失败时，有真实事务就回滚并丢弃钩子。

没有真实事务时，写入已经生效、无法回滚，代码不会假装原子：它保留写入并运行已排队钩子，错误仍会抛出。这是明确的退化契约，适合开发 adapter 或只支持顺序写的存储，不适合要求强一致的生产注册。

```ts
// packages/core/src/context/transaction.ts · runWithTransaction
// 节选；注释为讲解补充
const store = als.getStore();
if (store?.isTransactionActive) {
  // 已在事务内：直接复用，不嵌套开启
  return fn();
}

let pendingHooks: HookContext["pendingHooks"] = [];
result = await adapter.transaction(async (trx) => {
  // 适配器可能重放回调；每次尝试都清空上一轮的待执行钩子
  pendingHooks = [];
  return als.run(
    { adapter: trx, pendingHooks, isTransactionActive: true },
    fn,
  );
});

if (hasError) {
  if (adapter.options?.adapterConfig.transaction === false) {
    // 写入无法回滚，已排队钩子仍要执行
    await runPendingHooks("log");
  }
  throw error;
}
await runPendingHooks("throw");
```

## 实践建议与设计启示

### 最小接入

先看接入需要的四个文件与一条命令：

```text
lib/
  auth.ts              # betterAuth 实例与数据库 adapter
  auth-client.ts       # createAuthClient
app/api/auth/[...all]/
  route.ts             # toNextJsHandler
.env.local             # BETTER_AUTH_SECRET / BETTER_AUTH_URL / Google
```

```mermaid
flowchart TD
    accTitle: 最小接入需要串起的文件与边界
    A([lib/auth.ts]):::entry --> B[路由处理器]:::core
    A --> C[数据库存储]:::store
    D([客户端配置]):::entry --> E[HTTP 与 Cookie]:::core
    E --> B
    F[环境变量]:::store --> A
    B --> G([认证可用]):::ok
```

**最小接入**只有三条边：`auth.ts` 把 options 与数据库连起来，路由文件把 `auth.handler` 暴露成 GET/POST，客户端通过相对 `/api/auth` 发请求。生产环境别把 secret 写进代码，用环境变量注入；数据库 schema 由 CLI 按 adapter 生成或迁移。

```ts
// lib/auth.ts
import { betterAuth } from "better-auth";
import Database from "better-sqlite3";

export const auth = betterAuth({
  database: new Database("./auth.db"),
  baseURL: process.env.BETTER_AUTH_URL,
  secret: process.env.BETTER_AUTH_SECRET,
  emailAndPassword: { enabled: true },
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    },
  },
});
```

```ts
// app/api/auth/[...all]/route.ts
import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/lib/auth";

export const { GET, POST } = toNextJsHandler(auth);
```

```ts
// lib/auth-client.ts
import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient();
```

```bash
# 仅在采用 Kysely 直连数据库时，按所选 adapter 生成并迁移 schema
npx auth@latest migrate
```

### 部署边界

```mermaid
flowchart TD
    accTitle: 认证库在部署拓扑中的运行边界
    subgraph Edge[接入层]
        B([浏览器]):::entry --> P[反向代理]:::core
    end
    subgraph App[应用实例]
        H[宿主处理器]:::entry --> A[Auth 实例]:::core
        A --> E[端点管线]:::core
    end
    subgraph Data[数据层]
        DB[Postgres 库]:::store
        R[Redis 缓存]:::store
    end
    P --> H
    E --> DB
    E --> R
    E --> O[OAuth 服务]:::external
```

Better Auth 本身不监听端口，部署单位仍是宿主应用实例。多实例共享数据库与 Redis 时，session 撤销==必须落到共享权威源==；如果每个实例各自用内存存储，撤销只影响当前进程。反向代理改写了 `Host` 或协议时，要么固定 `baseURL`，要么显式开启 `advanced.trustedProxyHeaders`，否则 OAuth 回调地址可能拼错。

| 部署选择 | 适用条件 | 代价 |
| --- | --- | --- |
| 单实例 + 单数据库 | 小规模、无横向扩展 | 会话写入集中，实例故障会中断服务 |
| 多实例 + 数据库 + Redis | 需要共享会话、快速撤销 | 双写与缓存失效成为运维面 |
| 无数据库 + 签名 cookie | 纯前端或无服务端状态 | 无法服务端撤销，插件能力受限 |

### 选型：有状态还是无状态

```mermaid
flowchart TD
    accTitle: 会话存储的选型条件
    S([有持久会话存储]):::entry -->|是| DB[缓存作为优化]:::core
    S -->|否| N[无数据库模式]:::core
    N --> Q{需要服务端撤销}:::warn
    Q -->|是| W[增加持久存储]:::danger
    Q -->|否| C[签名 Cookie 会话]:::ok
    DB --> R([按敏感级别绕过缓存]):::ok
```

有服务端存储时，优先让服务端记录做权威，把 cookie cache 当可丢弃的读优化；无服务端存储时，签名 cookie 就是会话记录，必须接受无法撤销的代价。需要“改密后踢掉其他设备”这类能力时，不要选无状态模式。

::success[并发隔离与撤销边界测试通过后，再启用 cookie 缓存作为首选读取路径]

### 排障：OAuth state 与回调

```mermaid
flowchart TD
    accTitle: OAuth 回调失败的排查路径
    S([OAuth 回调失败]):::entry --> Q{错误类型}:::core
    Q -->|state| A[检查 Cookie 作用域]:::warn
    Q -->|授权码| B[检查回调与 PKCE]:::warn
    Q -->|issuer| C[核对签发方]:::warn
    A --> D[清理旧 state 后重试]:::ok
    B --> D
    C --> D
```

`state` 类错误先查浏览器是否带回 cookie：跨域、SameSite、反向代理改写域名都会让 state cookie 消失；其次核对 `errorCallbackURL` 与 `expiresAt`。授权码类错误查回调地址是否与 provider 登记一致、PKCE verifier 是否随 state 一起保存；`issuer` 错误查 provider 的 issuer 配置，而不是放宽校验。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 多租户 host 动态解析，并发请求互不污染 | 共享上下文只读，请求派生字段放副本 | 用 AsyncLocalStorage 或请求对象传 host；静态单域名可缓存 | 并发两个 Host，断言回调地址与 trust 不串线 |
| 会话有 DB 与 Redis 两份，缓存可能过期 | 服务端记录是权威，敏感操作绕过缓存 | 换成单存储时把权威判断收进 adapter | 撤销后带旧缓存访问敏感接口，断言 401 |
| OAuth state 需跨浏览器往返 | state 与发起登录的浏览器会话绑定，过期拒绝 | 高安全场景改成数据库原子 consume | 重放同一 state，断言第二次失败 |
| 注册写多张表并发送邮件 | 外部副作用放到提交后，失败不回滚主事务 | 进程可能在提交后崩溃时改用 outbox | 回滚后断言无邮件；发送失败断言用户仍在 |
| HTTP 与 `auth.api` 两个入口 | 共用 hook 与错误归一化 | HTTP-only 策略需在直接 API 侧显式补 | 同 endpoint 两入口比对错误形状与 hook 次数 |
| Cookie 可能超过浏览器配额 | 超限必须回退服务端 | 减少缓存字段或改成服务端读 | 构造超长会话，断言不写缓存仍可读取 |

### 已知限制

| 限制 | 影响 | 处理建议 |
| --- | --- | --- |
| 本次只做静态源码与既有测试断言核对 | 没有真实数据库、Redis、provider 的运行时数据 | 上线前在目标 adapter 上跑注册、撤销、并发回调测试 |
| 插件与 adapter 数量多，未逐个审计 | 不能把核心链路结论外推到所有插件；逐插件行为材料未说明 | 按插件重新画生命周期，核对 `init` 与 hooks 顺序 |
| state 消费不是原子操作 | 高并发重放依赖 provider 授权码一次性 | 高安全场景替换为原子 consume |
| 动态 `baseURL` 的代理头默认不信任 | 反向代理部署可能生成错误回调 | 固定 `baseURL` 或显式开启 `trustedProxyHeaders` |
| cookie 分片最多 100 片 | 超过 RFC 6265 最低每域 50 条，浏览器可能提前淘汰 | 控制缓存大小，保留服务端回退 |

## 参考来源

### 相关高星 GitHub 仓库

- [nextauthjs/next-auth](https://github.com/nextauthjs/next-auth)：Auth.js 已并入 Better Auth；其 README 仍把无数据库会话列为选择 Better Auth 时的主要特定差距，适合作“服务端权威源 + 可选缓存”的对照。
- [lucia-auth/lucia](https://github.com/lucia-auth/lucia)：Lucia 已于 2025 年 3 月弃用，README 指向单文件替代实现，适合观察最小服务端会话模型与大型认证库的边界差异。
- [panva/oauth4webapi](https://github.com/panva/oauth4webapi)：低层 OAuth 2 / OIDC 客户端库，把协议校验从框架中拆出，适合对照 state、PKCE、issuer 校验的独立实现。
- [OWASP/CheatSheetSeries](https://github.com/OWASP/CheatSheetSeries)：OWASP Cheat Sheet Series 官方仓库，汇总会话管理与 OAuth 2.0 安全条目；核对时以其官方站点页面为准。

### 相关深度文章与官方资料

- [RFC 9700: Best Current Practice for OAuth 2.0 Security](https://www.rfc-editor.org/rfc/rfc9700.html)：说明 state 的一次性绑定、PKCE 的 S256 要求与 mix-up 的 issuer 防御，可作为 OAuth 状态机的规范基线。
- [RFC 7636: Proof Key for Code Exchange](https://www.rfc-editor.org/rfc/rfc7636.html)：给出 verifier 的长度与熵要求、S256 计算方式，以及 challenge 与授权码的绑定关系。
- [OpenID Connect Core 1.0](https://openid.net/specs/openid-connect-core-1_0.html)：规定回调必须校验 state 与请求一致，nonce 与 ID Token 的绑定要求。
- [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)：强调会话超时与撤销必须在服务端执行，并讨论多 cookie 同时校验与登录后轮换。
- [RFC 6265: HTTP State Management Mechanism](https://www.rfc-editor.org/rfc/rfc6265.html)：解释 4096 字节、每域 50 条、总计 3000 条的 cookie 下限，以及 session identifier 的服务端查找模型。
- [Pattern: Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html)：解释数据库事务与外部副作用之间的双写问题，以及为何消费者需要幂等。
- [Better Auth: Session Management](https://better-auth.com/docs/concepts/session-management)：官方说明 cookie cache 的三种策略、撤销窗口、`disableCookieCache` 与 stateless 模式的版本失效方式。
- [The Split Session Pattern: Secure OAuth2 Retries Without Starting Over](https://global.moneyforward-dev.jp/2025/12/20/the-split-session-pattern-secure-oauth2-retries-without-starting-over/)：给出用 `GETDEL` 原子消费 OAuth state、并分离安全状态与用户上下文的生产实践。
