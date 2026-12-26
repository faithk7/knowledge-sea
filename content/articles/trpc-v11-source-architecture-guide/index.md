---
slug: trpc-v11-source-architecture-guide
title: tRPC v11 源码导读：类型代理、批处理与 SSE 恢复
summary: 从一次并发查询和一条订阅出发，沿 tRPC v11 的 Builder、Router、HTTP 核心、Link 链与 SSE 实现，拆解类型共享、批处理上下文和 tracked 游标的设计边界。
topics:
- open-source
tags:
- typescript
- architecture
- protocol
- streaming
- runtime
language: zh
status: published
access: free
published_at: 2026-12-26T00:00:00Z
recommended: false
source:
  origin: generated
  profile: deep-research-default
  repos:
  - https://github.com/trpc/trpc
  references:
  - https://deepwiki.com/trpc/trpc
  generated_at: 2026-12-26T09:06:56.762Z
---

## 核心结论

- tRPC 的“类型安全”主要发生在编译期：**类型代理**只导入 `AppRouter` 的类型，运行时仍通过 `path`、序列化输入和 RPC envelope 通信。
- 服务端把输入校验、输出校验和错误格式化都做成**中间件**；`ProcedureBuilder` 只负责按顺序收集它们，`callRecursive` 负责递归执行。
- 一次 HTTP 请求只创建一次 **Context**，**批处理**中的多个过程共享它；==批处理减少请求数，但不提供跨过程事务==。
- 客户端用 **Link 链**把“调用语义”和“传输方式”分开；HTTP 批量、JSONL 流、SSE 订阅和 WebSocket 都是可替换的终止链路。
- SSE 的 **tracked 游标**只传递恢复游标 `lastEventId`，不保存事件日志；==断线恢复是否完整，取决于应用 resolver 是否按游标重放==。

## 背景

tRPC 解决的是全栈 TypeScript 项目里“服务端改了过程签名，客户端却要等运行时才发现”的问题。它不做代码生成，而是让客户端从服务端路由的类型推导出调用签名；代价是类型只存在于编译期，跨进程传输仍要经过序列化、输入解析和 **RPC envelope** 封装。

本文以 `trpc/trpc` 当前 `v11.37.2`（提交 `cc244082`）的源码为准，重点看 `@trpc/server` 与 `@trpc/client` 的核心实现。React Query、Next.js、WebSocket 适配器与具体业务示例只作边界参照；这些部分的逐行实现材料未说明，本文不展开。

## 深入分析

下面先用一个“两个并发查询加一条订阅”的用例建立全景，再按服务端核心、HTTP 传输、客户端运行时、流式订阅四个子系统拆解。每个组件都沿着“入口—数据变化—状态归属—失败接手”的顺序读源码。

源码路径与符号是事实依据；文中对收益、代价和迁移方式的判断属于分析，不冒充作者原意。

## 系统全景

### 典型用例：两个并发查询和一条订阅

假设页面同时调用 `client.post.byId.query("1")` 和 `client.post.list.query()`，并订阅 `client.post.onComment.subscribe({ postId: "1" })`。两个查询要合并成一次 HTTP 请求，其中一个失败不能拖垮另一个；订阅则走长连接。

查询走短连接批量请求，订阅走长连接事件流。服务端为这次 HTTP 请求创建一个共享上下文，批内两个过程都拿到它；订阅则有独立连接和取消信号。

读图目标：先分清浏览器、服务端与基础设施之间的依赖方向。

```mermaid
flowchart TD
  accTitle: tRPC 端到端组件边界与依赖方向
  subgraph Browser[浏览器进程]
    Proxy[类型化代理]
    LinkChain[Link 链]
  end
  subgraph Server[服务端进程]
    Adapter[Fetch 适配器]
    Resolve[HTTP 核心]
    Ctx[Context 工厂]
    Router[Router 与过程]
  end
  subgraph Infra[基础设施]
    DB[(业务数据库)]
    Ext[外部服务]
  end
  Proxy --> LinkChain
  LinkChain -->|批量请求| Adapter
  Adapter --> Resolve
  Resolve --> Ctx
  Resolve --> Router
  Router --> DB
  Ctx --> Ext
```

```mermaid
flowchart TD
  accTitle: tRPC 核心请求如何流转
  N0["Proxy"]
  N1["Links"]
  N2["Adapter"]
  N3["Resolve"]
  N4["Router"]
  N5["过程"]
  N0 -->|"属性路径变成操作"| N1
  N1 -->|"操作离开浏览器"| N2
  N2 -->|"宿主对象转为 Web Request"| N3
  N3 -->|"处理路径上下文与校验"| N4
  N4 -->|"接触业务"| N5
```

这张图里，`Proxy` 只负责把属性路径变成操作，`Links` 决定操作如何离开浏览器；进入服务端后，`Adapter` 只做宿主对象到 Web `Request` 的转换，`Resolve` 统一处理路径、上下文、方法校验和响应封装，`Router` 与过程才接触业务。数据库和认证等外部服务由应用注入上下文或直接调用，不属于 tRPC 核心。

| 功能 | 子系统 | 组件与符号 | 调用方 | 输入 → 输出 | 状态归属与源码 |
| --- | --- | --- | --- | --- | --- |
| 根配置 | 服务端核心 | `initTRPC`、`TRPCRootObject` | 应用启动代码 | 配置对象 → 共享 config 的构造器集合 | config 属于 root 对象；`packages/server/src/unstable-core-do-not-import/initTRPC.ts` |
| 过程与中间件 | 服务端核心 | `ProcedureBuilder`、`callRecursive` | 路由定义、HTTP 核心、caller | 原始输入 → 校验输入 → resolver 结果 | `_def.inputs/middlewares` 属于过程；`procedureBuilder.ts`、`middleware.ts` |
| 路由与懒加载 | 服务端核心 | `createRouterFactory`、`getProcedureAtPath`、`createCallerFactory` | HTTP 核心、服务端调用方 | 嵌套 record 或路径 → 扁平过程索引 / caller | `_def.procedures` 与 `_def.lazy` 属于 router；`router.ts` |
| HTTP 核心 | HTTP 传输 | `getRequestInfo`、`resolveResponse` | 适配器 | `Request` → `Response` 或事件流 | 请求级 `Context`、批内结果；`http/contentType.ts`、`http/resolveResponse.ts` |
| 适配器 | HTTP 传输 | `fetchRequestHandler`、`nodeHTTPRequestHandler` | 应用服务器、框架中间件 | 宿主请求/响应 ↔ Web `Request`/`Response` | 宿主对象由框架持有；`adapters/fetch/**`、`adapters/node-http/**` |
| 客户端代理与链路 | 客户端运行时 | `createTRPCClientProxy`、`TRPCUntypedClient`、`createChain` | 页面、SSR、测试 | 属性调用 → `Operation` → 结果 Observable | `requestId` 属于客户端；`packages/client/src/createTRPCClient.ts`、`internals/TRPCUntypedClient.ts`、`links/internals/createChain.ts` |
| 批处理 | 客户端运行时 | `dataLoader`、`httpBatchLink` | 客户端 Link 链 | 并发操作 → 合并 HTTP 请求 → 按索引回填 | pending items 属于 loader；`internals/dataLoader.ts`、`links/httpBatchLink.ts` |
| SSE 订阅 | 流式传输 | `sseStreamProducer`、`sseStreamConsumer`、`httpSubscriptionLink`、`tracked` | 客户端订阅、服务端 resolver | 事件迭代 → SSE 帧 → 客户端 Observable | 连接状态在 client，取消信号跨端；`stream/sse.ts`、`stream/tracked.ts`、`links/httpSubscriptionLink.ts` |

把职责放在这些位置，是为了让“协议核心”不依赖具体框架，也让“传输选择”不污染类型代理。下面这张表反过来看合并边界会失去什么。

| 合并方式 | 直接后果 | 被破坏的边界 |
| --- | --- | --- |
| 把 Node/Express 请求对象直接传进 `resolveResponse` | 核心被迫依赖宿主 API，边缘运行时和 Fetch 适配器无法复用 | 适配器与协议核心的边界 |
| 把 HTTP/SSE/WS 逻辑写进类型代理 | 客户端类型与某一种传输绑定，`splitLink`、`localLink` 无法替换 | 调用语义与传输实现的边界 |
| 在过程内部各自创建上下文 | 同一批调用拿到不同上下文，鉴权与连接重复创建 | 请求级状态与过程执行的边界 |
| 把批处理当成数据库事务 | 一个过程失败时无法按 tRPC 现有语义独立返回 | 传输聚合与业务事务的边界 |

::principle[类型只在编译期共享，运行时仍要解析输入和序列化结果]

### 设计与实践

| 核心设计 | 共同保证 | 可迁移实践 | 边界测试 |
| --- | --- | --- | --- |
| 编译期共享 router 类型，运行时只交换 `Operation` 与 RPC envelope | 客户端不打包服务端实现；多端共享同一套调用签名 | 适用：TypeScript 单仓、多端调用；最小契约：`AppRouter` 只导出类型、输入必须经 parser；代价：需要运行时校验与序列化；更简单替代：REST + OpenAPI 代码生成 | 删除客户端对服务端运行时的 import 后仍能构建；发送未知输入时 parser 返回 `BAD_REQUEST` |

## 核心组件逐一拆解

### 子系统一：服务端核心

服务端核心负责“把过程声明变成可调用函数”。它不关心请求来自 HTTP、WebSocket 还是同进程 caller；只要调用方提供 `ctx`、`getRawInput`、`path`、`type`、`signal` 和 `batchIndex`，过程就能执行。

#### 1. initTRPC：把类型与运行时配置收进一个 Root

`initTRPC` 是服务端唯一的初始化入口。它把 transformer、错误格式化器、路径分隔符等运行时选项收进一个 root config，再把同一份 config 交给 procedure、router 和 caller 工厂。

读图目标：看清一次初始化会生成哪些共享能力。

```mermaid
flowchart TD
  accTitle: initTRPC 如何生成共享配置的根对象
  A([初始化入口]):::entry --> B[合并默认配置]:::core
  B --> C[解析转换器]:::core
  C --> D{服务端环境}:::warn
  D -->|否| E[抛出错误]:::danger
  D -->|是| F[创建构造器]:::core
  F --> G([根对象]):::ok
```

`TRPCBuilder` 通过 `.context()` 和 `.meta()` 的泛型参数只累积类型，真正的运行时对象在 `.create(opts)` 中产生。源码先把 `transformer`、`isDev`、`errorFormatter`、`pathSeparator` 等默认值合并进 `config`，再执行非服务端环境检查；检查通过后，`procedure`、`middleware`、`router` 和 `createCallerFactory` 都使用这份 `config`，`mergeRouters` 则作为根对象方法导出。因此，==同一应用里的构造器必须共享同一个 root config==，否则 transformer 或错误格式化器可能在 `mergeRouters` 时冲突。文档要求“每个应用只初始化一次”，但源码没有全局单例锁，这是应用约束而非运行时强制。

`packages/server/src/unstable-core-do-not-import/initTRPC.ts` 中的 `TRPCBuilder.create`（节选，注释为讲解补充）：

```ts
const config: RootConfig<$Root> = {
  ...opts,
  transformer: getDataTransformer(opts?.transformer ?? defaultTransformer),
  isDev: opts?.isDev ?? isDevDefault(),
  allowOutsideOfServer: opts?.allowOutsideOfServer ?? false,
  errorFormatter: opts?.errorFormatter ?? defaultFormatter,
  isServer: opts?.isServer ?? isServerDefault,
  pathSeparator: resolvePathSeparator(opts?.pathSeparator),
  // 这里只是类型占位，不会成为运行时字段
  $types: null as any,
};

const isServer = opts?.isServer ?? isServerDefault;
if (!isServer && opts?.allowOutsideOfServer !== true) {
  // 防止把服务端包误打进浏览器后静默运行
  throw new Error(
    "You're trying to use @trpc/server in a non-server environment. This is not supported by default.",
  );
}

return {
  _config: config,
  procedure: createBuilder({ meta: opts?.defaultMeta, config }),
  middleware: createMiddlewareFactory(),
  router: createRouterFactory(config),
  mergeRouters,
  createCallerFactory: createCallerFactory(),
};
```

关键不变量是：`config` 在 root 对象创建时确定，后续过程、路由和调用者都复用它。`$types` 只服务 TypeScript 推导，不会出现在 JSON 或请求里。

##### 设计与实践

| 核心设计 | 不变量与防止的故障 | 可迁移实践 | 边界测试 |
| --- | --- | --- | --- |
| root 对象集中保存运行时配置，构造器只引用它 | 同一应用的 transformer、errorFormatter、pathSeparator 必须一致，防止合并路由时配置漂移 | 适用：多入口共享同一 API 配置；最小契约：配置只读、构造器从 root 派生；代价：初始化顺序固定；更简单替代：把配置作为参数显式传给每个工厂 | 用两个不同 transformer 的 root 合并路由，预期在合并时抛出冲突错误 |

#### 2. ProcedureBuilder：输入校验就是中间件

`ProcedureBuilder` 解决的是“如何把校验、鉴权、日志和 resolver 组合成一个可调用过程”。它采用不可变 builder：每次 `.input()`、`.use()`、`.output()` 都返回新 builder，旧 builder 仍可作为其他过程的基础。

读图目标：看清链式声明如何变成递归执行链。

```mermaid
flowchart TD
  accTitle: 过程如何从链式声明变成递归执行
  A([声明输入校验]):::entry --> B[生成输入中间件]:::core
  B --> C[追加自定义中间件]:::core
  C --> D[生成过程函数]:::core
  D --> E[从索引零递归]:::core
  E --> F{还有中间件}:::core
  F -->|有| G[[执行并等待 next]]:::async
  G --> E
  F -->|无| H([resolver 返回]):::ok
```

`createNewBuilder` 会把新加入的 `inputs` 和 `middlewares` 追加到 `_def`，并浅合并 `meta`；`.query()`、`.mutation()`、`.subscription()` 最终调用 `createResolver`，把用户 resolver 包成最后一个中间件。执行时，`callRecursive` 从索引 0 开始，调用当前中间件并把 `next` 传进去；`next({ ctx })` 通过 `{ ...opts.ctx, ...nextOpts.ctx }` 浅合并上下文，`next({ input })` 则直接替换输入。任何一层抛出的异常都会被归一成 `TRPCError`，以 `{ ok: false, error }` 返回给上层；如果中间件忘记 `return next()`，`createProcedureCaller` 会抛出 `No result from middlewares`。

`packages/server/src/unstable-core-do-not-import/procedureBuilder.ts` 中的 `callRecursive`（节选，注释为讲解补充）：

```ts
async function callRecursive(index, _def, opts) {
  try {
    const middleware = _def.middlewares[index]!;
    const result = await middleware({
      ...opts,
      meta: _def.meta,
      input: opts.input,
      next(_nextOpts) {
        const nextOpts = _nextOpts as { ctx?: Record<string, unknown>; input?: unknown; getRawInput?: GetRawInputFn } | undefined;
        return callRecursive(index + 1, _def, {
          ...opts,
          // 只做浅合并：顶层字段可被下游覆盖，嵌套对象仍共享引用
          ctx: nextOpts?.ctx ? { ...opts.ctx, ...nextOpts.ctx } : opts.ctx,
          // 显式传入 input 才覆盖，否则沿用上一层解析结果
          input: nextOpts && 'input' in nextOpts ? nextOpts.input : opts.input,
          getRawInput: nextOpts?.getRawInput ?? opts.getRawInput,
        });
      },
    });
    return result;
  } catch (cause) {
    // 统一错误形态，调用方只需处理 MiddlewareResult
    return {
      ok: false,
      error: getTRPCErrorFromUnknown(cause),
      marker: middlewareMarker,
    };
  }
}
```

这里有两个容易被忽略的约束。第一，`ctx` 的合并是浅合并，嵌套对象仍可能共享引用；需要隔离时应在中间件里显式复制。第二，`input` 的覆盖是“存在才覆盖”，所以 `next({ input: undefined })` 也会替换输入，而 `next()` 会保留原值。

##### 设计与实践

| 核心设计 | 不变量与防止的故障 | 可迁移实践 | 边界测试 |
| --- | --- | --- | --- |
| 不可变 builder 收集中间件，执行期递归调用 | 每个中间件必须返回 `next()` 的结果；`ctx` 只向下游合并，防止漏传结果或上游对象被下游改写 | 适用：需要按过程组合鉴权、校验、日志；最小契约：中间件签名统一、错误可归一；代价：链过长会放大延迟与调试难度；更简单替代：在 resolver 内显式调用几个函数 | 中间件不返回 `next()` 时，预期调用抛出 `No result from middlewares`；下游抛错时，预期上层收到 `TRPCError` |

#### 3. Router：把嵌套对象压成点路径

`Router` 负责把嵌套的 record 展平成以点分隔的 `procedures` 索引，同时保留原始 `record` 供类型推导。调用方既能通过 HTTP 路径查过程，也能用 `createCallerFactory` 生成同进程 caller。

读图目标：先看构造阶段的扁平化。

```mermaid
flowchart TD
  accTitle: Router 构造时如何扁平化嵌套记录
  A([router 配置]):::entry --> B{子路由}:::core
  B -->|是| C[递归展开]:::core
  B -->|否| D[拼接点路径]:::core
  C --> D
  D --> E[(过程索引)]:::store
```

`createRouterFactory` 的 `step` 函数递归遍历配置：遇到子 router 或普通 record 就继续展开，遇到过程就拼出 `a.b.c` 形式的 `newPath`，写入 `procedures[newPath]`；同一路径重复注册会抛 `Duplicate key`。遇到 `lazy()` 时不立即加载，而是登记一个 `LazyLoader`，等第一次命中该前缀时再加载并写回索引。

读图目标：再看首次调用时如何触发懒加载。

```mermaid
flowchart TD
  accTitle: 路径查找如何在首次调用时加载懒路由
  A([请求路径]):::entry --> B{索引命中}:::core
  B -->|是| C([返回过程]):::ok
  B -->|否| D{匹配懒前缀}:::core
  D -->|否| E([返回空]):::danger
  D -->|是| F[加载懒路由]:::async
  F --> B
```

`getProcedureAtPath` 先在 `_def.procedures` 中查；查不到时，在 `_def.lazy` 的 key 中找能匹配当前路径或当前路径前缀的懒路由，调用 `load()` 后再查一次。加载函数用 `once` 包装，失败时会重置缓存，因此后续调用可以重试。`callProcedure` 在拿到过程后还会检查 `proc._def.type` 是否等于调用类型，除非显式允许方法覆盖；这保证了 query 不会被当作 mutation 执行。

`packages/server/src/unstable-core-do-not-import/router.ts` 中的 `step`（节选，注释为讲解补充）：

```ts
function step(from, path = []) {
  const aggregate = emptyObject();
  for (const [key, item] of Object.entries(from ?? {})) {
    if (isLazy(item)) {
      // 先登记加载器，不阻塞启动；首次命中前缀时再加载
      lazy[[...path, key].join('.')] = createLazyLoader({
        path,
        ref: item,
        key,
        aggregate,
      });
      continue;
    }
    if (isRouter(item) || !isProcedure(item)) {
      // 子路由和普通 record 都递归展开，保留嵌套结构
      aggregate[key] = step(getRouterInput(item), [...path, key]);
      continue;
    }
    const newPath = [...path, key].join('.');
    if (procedures[newPath]) {
      throw new Error(`Duplicate key: ${newPath}`);
    }
    procedures[newPath] = item;
    aggregate[key] = item;
  }
  return aggregate;
}
```

再看 `getProcedureAtPath`：

```ts
export async function getProcedureAtPath(router, path) {
  const { _def } = router;
  let procedure = _def.procedures[path];
  while (!procedure) {
    const key = Object.keys(_def.lazy).find(
      (key) => path === key || path.startsWith(key + '.'),
    );
    if (!key) return null;
    await _def.lazy[key]!.load();
    procedure = _def.procedures[path];
  }
  return procedure;
}
```

Router 的两种主要用法共享同一个 `procedures` 索引，但入口和副作用不同：

| 用法 | 触发条件 | 调用入口 | 输入 → 输出 | 失败行为 |
| --- | --- | --- | --- | --- |
| HTTP 路径调用 | 适配器解析出路径和类型 | `resolveResponse` → `proc(...)` | 路径 + 原始输入 → resolver 结果 | 未找到返回 `NOT_FOUND`；方法不符返回 `METHOD_NOT_SUPPORTED` |
| 同进程 caller | SSR、测试、服务端内部调用 | `createCallerFactory(router)(ctx)` | 属性路径 + 参数 → 结果 Promise | 仍经过中间件与输入校验；抛 `TRPCError`，可用 `onError` 观察 |

##### 设计与实践

| 核心设计 | 不变量与防止的故障 | 可迁移实践 | 边界测试 |
| --- | --- | --- | --- |
| 嵌套声明在构造时扁平化，懒路由按前缀延迟加载 | 路径唯一；懒加载完成后索引可见；caller 与 HTTP 共用过程语义，防止路径歧义和入口语义分叉 | 适用：大型路由按模块拆包；最小契约：路径稳定、懒加载幂等；代价：首次命中增加加载延迟；更简单替代：启动时全量加载 | 两个路由注册同一路径，预期构造时抛 `Duplicate key`；懒加载失败后再次调用，预期可以重试 |

#### 类型边界：Builder、Procedure、Router 与 Client

读图目标：把运行时对象和 TypeScript 类型放在同一张图里，避免误以为它们有传统类继承关系。

```mermaid
classDiagram
  accTitle: 过程构建与客户端链路的类型关系
  class ProcedureBuilder {
    <<interface>>
    +_def: ProcedureBuilderDef
    +input(schema)
    +use(middleware)
    +query(resolver)
  }
  class MiddlewareFunction {
    <<type>>
  }
  class AnyProcedure {
    <<function>>
    +_def
  }
  class AnyRouter {
    +_def: RouterDef
    +createCaller(ctx)
  }
  class TRPCUntypedClient {
    -$request(opts)
    +query(path, input)
  }
  class Operation {
    +id: number
    +type: string
    +path: string
    +input: unknown
    +context: object
    +signal: AbortSignal
  }
  class TRPCLink {
    <<type>>
  }
  ProcedureBuilder *-- MiddlewareFunction : 保存
  ProcedureBuilder ..> AnyProcedure : 末端生成
  AnyRouter *-- AnyProcedure : procedures
  TRPCUntypedClient ..> Operation : 创建
  TRPCUntypedClient ..> TRPCLink : 执行
  TRPCLink ..> Operation : 读取
```

图中成员为简化示意，没有真正的类继承：`ProcedureBuilder`、`AnyProcedure`、`TRPCLink` 大多是接口、函数类型或可调用对象。`ProcedureBuilder` 的泛型参数记录 `ctx`、`input`、`output` 等推导结果，运行时只保留 `_def`；`AnyProcedure` 是带 `_def` 的函数；`TRPCLink` 是“初始化后返回 `OperationLink`”的函数类型。`TRPCUntypedClient` 是少数用 `class` 实现的核心对象，`$request` 创建带自增 `id` 的 `Operation`，再交给 `createChain`。

`packages/client/src/links/types.ts` 中的 `Operation` 与 `TRPCLink`（简化示意，省略泛型约束与声明字段；注释为讲解补充）：

```ts
export type Operation<TInput = unknown> = {
  id: number;
  type: 'mutation' | 'query' | 'subscription';
  input: TInput;
  path: string;
  context: OperationContext;
  signal: Maybe<AbortSignal>;
};

// 创建客户端时调用一次，返回处理单个 Operation 的函数
export type TRPCLink<TInferrable> = (
  opts: TRPCClientRuntime,
) => OperationLink<TInferrable>;
```

这段类型定义解释了为什么代理层只需要生成 `Operation`：`id` 用于在一次客户端生命周期内区分调用，`type` 决定过程语义，`path` 和 `input` 是跨进程传输的核心数据，`context` 和 `signal` 则把链路上下文与取消能力交给 Link。

| 约束 | 类型保证 | 运行时保证 |
| --- | --- | --- |
| 客户端调用参数与返回值匹配 router | `TRPCClient` 从 `AppRouter` 推导；`RouterRecord` 递归映射 | 无；网络传的是序列化输入和 envelope |
| 中间件必须把 `next()` 结果传回 | `MiddlewareResult` 带 `marker`，调用方需返回 | `createProcedureCaller` 检查空结果并抛错 |
| 过程类型决定客户端方法 | `.query()`、`.mutate()`、`.subscribe()` 的类型映射 | HTTP 核心再次检查 `proc._def.type` 与请求方法 |
| 上下文只向下游扩展 | builder 的泛型累积 `ContextOverrides` | `callRecursive` 做浅合并；中间件可覆盖字段 |

#### 服务端核心的设计与实践

| 分工 | 共同保证 | 迁移实践与边界测试 |
| --- | --- | --- |
| `initTRPC` 固定配置；`ProcedureBuilder` 收集中间件；`Router` 维护扁平索引与懒加载；caller 复用同一过程函数 | 所有入口都经过同一输入解析、中间件链和错误归一；路径与过程类型在构造时确定 | 适用：HTTP、SSR、测试需要共享同一套过程；最小契约：过程只依赖 `ProcedureCallOptions`，不直接读请求对象；代价：builder 与懒加载增加间接层；更简单替代：普通函数加显式校验；边界测试：HTTP 与 caller 调用同一过程，输入错误和 `onError` 行为一致 |

### 子系统二：HTTP 传输

HTTP 传输把“网络请求”翻译成“过程调用”，再把结果翻译成“HTTP 响应”。这一层最重要的边界是：核心只认识 Web `Request`/`Response`，具体框架对象由适配器挡在外面。

#### 4. HTTP 核心：一次请求，多个调用

`getRequestInfo` 负责解析 Content-Type、路径、批处理标记、输入和订阅的 `lastEventId`；`resolveResponse` 负责创建上下文、校验方法、并发执行过程并选择响应形态。

读图目标：看清一次请求在核心里的三条出口。

```mermaid
flowchart TD
  accTitle: HTTP 核心如何把一次请求分派到三种响应
  A([Request]):::entry --> B[解析路径与输入]:::core
  B --> C[创建共享上下文]:::core
  C --> D[[并发执行过程]]:::async
  D --> E{响应形态}:::core
  E -->|普通| F[聚合 JSON]:::ok
  E -->|批流| G[JSONL 流]:::ok
  E -->|订阅| H[SSE 流]:::ok
```

`getRequestInfo` 按 `Content-Type` 选解析器：JSON 解析器支持 GET 的 `?input=` 和非 GET 的 body，`batch=1` 时把路径按逗号拆开、把输入按数字索引映射；它用 `memo` 缓存 body/输入读取，避免批内多个调用重复读流。`resolveResponse` 在解析成功后调用 `ctxManager.create(info)`，这个 manager 内部只允许创建一次，所以 ==一次 HTTP 请求只创建一个 Context，批内过程共享它==。随后 `rpcCalls` 对每个调用分别检查过程存在性、HTTP 方法和订阅是否被批处理，再以 `proc({ path, getRawInput, ctx, type, signal, batchIndex })` 执行；每个调用都有独立的 `try/catch`，错误会调用 `onError` 并保留为该项的错误结果。

`packages/server/src/unstable-core-do-not-import/http/resolveResponse.ts` 中的 `ctxManager`（节选，注释为讲解补充）：

```ts
const ctxManager: ContextManager = run(() => {
  let result: ResultTuple<$Context> | undefined;
  return {
    value: () => {
      const [err, ctx] = result!;
      if (err) throw err;
      return ctx;
    },
    create: async (info) => {
      if (result) {
        // 一个请求只允许创建一次，批内调用共享同一上下文
        throw new Error('This should only be called once - report a bug in tRPC');
      }
      try {
        result = [undefined, await opts.createContext({ info })];
      } catch (cause) {
        result = [getTRPCErrorFromUnknown(cause), undefined];
      }
    },
  };
});
```

再看每个调用的执行与错误隔离：

```ts
const rpcCalls = info.calls.map(async (call): Promise<RPCResult> => {
  const combinedAbort = combinedAbortController(callSignal);
  let sseOptions = typeof sse === 'function' ? undefined : sse;
  try {
    if (!call.procedure) {
      throw new TRPCError({ code: 'NOT_FOUND', message: `No procedure found on path "${call.path}"` });
    }
    // 过程类型与 HTTP 方法不匹配时拒绝执行
    if (!methodMapper[call.procedure._def.type].includes(req.method as HTTPMethods)) {
      throw new TRPCError({ code: 'METHOD_NOT_SUPPORTED' });
    }
    const data = await call.procedure({
      path: call.path,
      getRawInput: call.getRawInput,
      ctx: ctxManager.value(),
      type: call.procedure._def.type,
      signal: combinedAbort.signal,
      batchIndex: call.batchIndex,
    });
    return [undefined, { data }, sseOptions];
  } catch (cause) {
    // 单个调用失败只影响自己的结果项，不终止其他调用
    const error = getTRPCErrorFromUnknown(cause);
    opts.onError?.({ error, path: call.path, input: call.result(), ctx: ctxManager.valueOrUndefined(), req: opts.req });
    return [error, undefined, sseOptions];
  }
});
```

批量普通 query/mutation 会 `await Promise.all(rpcCalls)`，单条请求等待 `rpcCalls[0]`；stream-like 值返回 415，提示改用 `httpBatchStreamLink`。批量状态由 `getHTTPStatusCode` 聚合，不一致时返回 207。

::warning[批内共享 Context 不等于数据库事务]

##### 设计与实践

| 核心设计 | 不变量与防止的故障 | 可迁移实践 | 边界测试 |
| --- | --- | --- | --- |
| 解析、上下文、执行、响应四段式；批内独立捕获错误 | 一个请求一个 Context；批内调用互不取消；非流式不承载流，防止上下文重复创建和流对象被序列化 | 适用：需要把 HTTP 请求映射成多个独立调用；最小契约：输入可 memo、错误可序列化、上下文只创建一次；代价：非流式批等待最慢项；更简单替代：每个调用单独请求 | 同一批一个成功一个抛错，预期 HTTP 207、数组内一项 `result` 一项 `error`；返回 async generator 时，预期 415 |

#### 5. Adapters：把框架对象挡在核心之外

适配器的职责是把 Node `IncomingMessage`、Fetch `Request` 等宿主对象转换成统一的 Web `Request`，再把 `resolveResponse` 返回的 `Response` 写回宿主。它不负责业务上下文，也不负责 RPC 语义。

读图目标：看清宿主对象在哪一层被收敛。

```mermaid
flowchart TD
  accTitle: 适配器如何把宿主请求收敛为 Web Request
  subgraph Host[宿主框架]
    A([Node 请求]):::entry
    B([Fetch 请求]):::entry
  end
  subgraph Core[协议核心]
    C[Node 适配器]:::core
    D[HTTP 核心]:::core
    E[Web Request]:::core
    F[Web Response]:::core
  end
  A --> C
  C --> E
  B --> E
  E --> D
  D --> F
  F --> G([写回宿主]):::ok
```

`fetchRequestHandler` 从 URL 中截掉 `endpoint` 得到过程路径，把 `req` 和 `resHeaders` 交给 `createContext` 包装函数，再调用 `resolveResponse`；它还把 `responseMeta` 返回的 header 合并进 `resHeaders`。Node 适配器先用 `incomingMessageToRequest` 构造 Web `Request`，再走同一个 `resolveResponse`，最后 `writeResponse` 写回；如果处理过程中抛错且响应头尚未发送，`internal_exceptionHandler` 会返回一个兜底 JSON 错误，避免连接悬挂。Express、Fastify 等适配器复用 Node handler 或同一核心。

`packages/server/src/adapters/fetch/fetchRequestHandler.ts` 中的 `fetchRequestHandler`（节选，注释为讲解补充）：

```ts
export async function fetchRequestHandler(opts) {
  const resHeaders = new Headers();
  const createContext = async (innerOpts) => {
    // 把宿主请求和可写响应头交给应用上下文
    return opts.createContext?.({ req: opts.req, resHeaders, ...innerOpts });
  };
  const url = new URL(opts.req.url);
  const path = trimSlashes(trimSlashes(url.pathname).slice(trimSlashes(opts.endpoint).length));
  return await resolveResponse({
    ...opts,
    createContext,
    path,
    onError(o) { opts.onError?.({ ...o, req: opts.req }); },
    responseMeta(data) {
      const meta = opts.responseMeta?.(data);
      if (meta?.headers) {
        // 只展示普通对象分支，数组值逐个 append
        for (const [key, value] of Object.entries(meta.headers)) {
          if (Array.isArray(value)) {
            for (const v of value) resHeaders.append(key, v);
          } else if (typeof value === 'string') {
            resHeaders.set(key, value);
          }
        }
      }
      return { headers: resHeaders, status: meta?.status };
    },
  });
}
```

适配器的失败责任在宿主层：核心抛出的错误已经转换成 `Response` 时，适配器只需写出；如果转换本身失败或响应头已发送，Node 适配器会走兜底分支。`HEAD` 请求在 `resolveResponse` 开头直接返回 204，不经过内容解析，常被用于 serverless 预热。

##### 设计与实践

| 核心设计 | 不变量与防止的故障 | 可迁移实践 | 边界测试 |
| --- | --- | --- | --- |
| 适配器只做对象转换，核心只处理 Web Request/Response | 同一个 router 可挂到不同框架；`createContext` 接收宿主对象，防止核心绑定宿主 API | 适用：多框架或多运行时部署；最小契约：请求体可读、响应可写、headers 可合并；代价：适配器需处理流式响应与已发送响应头；更简单替代：只支持 Fetch 运行时 | 适配器收到缺少 Content-Type 的 mutation，预期 415；`HEAD` 请求预期 204 |

#### HTTP 传输的设计与实践

| 分工 | 共同保证 | 迁移实践与边界测试 |
| --- | --- | --- |
| 适配器负责宿主对象转换；HTTP 核心负责解析、上下文、方法校验和响应封装 | 一次 HTTP 请求一个 Context；批内结果按索引隔离；非流式与流式响应不混用 | 适用：同一 router 需要挂到 Node、Fetch 或多个框架；最小契约：适配器只依赖 Web `Request`/`Response`；代价：流式响应和已发送响应头要由适配器处理；更简单替代：只支持单一运行时；边界测试：同一批一个成功一个失败返回 207，流式结果走非流式链路返回 415 |

### 子系统三：客户端运行时

客户端运行时负责把类型化属性访问变成 `Operation`，再交给 Link 链传输。类型代理不关心 HTTP，Link 链不关心 router 类型；两者通过 `Operation` 和结果 Observable 交接。

#### 6. 客户端代理与 Link 链：把属性访问变成操作

`createTRPCClientProxy` 用递归 Proxy 收集属性路径，把最后一个属性识别为 `query`、`mutate` 或 `subscribe`，再把剩余路径拼成 `post.byId` 这样的过程路径，调用 `TRPCUntypedClient`。

读图目标：看清一次类型化调用如何穿过链路。

```mermaid
flowchart TD
  accTitle: 类型化代理如何把属性路径变成操作并穿过 Link 链
  A([类型化调用]):::entry --> B[递归代理收集路径]:::core
  B --> C[识别末端方法]:::core
  C --> D[创建操作对象]:::core
  D --> E[递归执行链路]:::core
  E --> F{还有 Link}:::core
  F -->|有| G[[调用 next 或终止]]:::async
  G --> E
  F -->|无| H([抛错或返回结果]):::warn
```

`TRPCUntypedClient.$request` 为每次调用创建 `Operation`，其中包含自增 `id`、`type`、`path`、`input`、`context` 和 `signal`，然后 `createChain` 从索引 0 开始执行 Link。每个 Link 都收到 `{ op, next }`：它可以在调用 `next(op)` 前后修改操作、记录日志、缓存结果或直接返回一个终止结果。`createChain` 在链路耗尽时抛出 `No more links to execute`，提醒调用方缺少终止链路；这与文档“最后一个 Link 必须负责发送请求”的约定一致。`requestAsPromise` 用 `observableToPromise` 取第一个结果并取消订阅，所以 query/mutation 只消费一个 envelope；订阅则保留 Observable，持续接收事件。

`packages/client/src/createTRPCClient.ts` 中的 `createTRPCClientProxy`（节选，注释为讲解补充）：

```ts
export function createTRPCClientProxy(client) {
  const proxy = createRecursiveProxy(({ path, args }) => {
    const pathCopy = [...path];
    // 最后一个属性是调用方法，不是过程路径的一部分
    const procedureType = clientCallTypeToProcedureType(pathCopy.pop()!);
    const fullPath = pathCopy.join('.');
    return (client[procedureType])(fullPath, ...args);
  });
  return createFlatProxy((key) => {
    if (key === untypedClientSymbol) return client;
    return proxy[key];
  });
}
```

再看 `packages/client/src/links/internals/createChain.ts` 中的 `createChain`：

```ts
export function createChain(opts) {
  return observable((observer) => {
    function execute(index = 0, op = opts.op) {
      const next = opts.links[index];
      if (!next) {
        // 没有终止链路时，操作无法离开客户端
        throw new Error(
          'No more links to execute - did you forget to add an ending link?',
        );
      }
      return next({
        op,
        next(nextOp) {
          // 递归进入下一个 Link，返回值仍是 Observable
          return execute(index + 1, nextOp);
        },
      });
    }
    return execute().subscribe(observer);
  });
}
```

Link 数组按顺序包装，`next()` 的结果沿 Observable 向上游传播，所以前面的 Link 能在返回时再处理。一个 Link 可多次 `observer.next`；`createChain` 不限制结果数，但 `requestAsPromise` 只取第一个并退订。

##### 设计与实践

| 核心设计 | 不变量与防止的故障 | 可迁移实践 | 边界测试 |
| --- | --- | --- | --- |
| Proxy 只做路径解析；Link 链负责操作生命周期 | 至少一个终止 Link；`next()` 的结果必须被返回或订阅；`op` 不可隐式共享可变状态，防止操作静默不发送或结果丢失 | 适用：需要日志、重试、分流、缓存等横切逻辑；最小契约：统一 `Operation` 与 Observable；代价：链路顺序和 transformer 必须一致；更简单替代：在调用处直接写 fetch 封装 | 移除终止 Link 后调用，预期抛出 `No more links to execute`；直接订阅 Observable 时，缓存 Link 先发缓存再调 `next()` 可收到两次结果，`query` 只取第一个 |

#### 7. 批处理：同 tick 合并与按索引回填

`dataLoader` 把同一时刻进入的同类操作暂存，等 `setTimeout` 调度后合并；`httpBatchLink` 在 loader 的 `validate` 和 `fetch` 中决定批次大小、URL 长度和 HTTP 请求内容。它不做缓存，也不做跨请求去重。

读图目标：看清并发调用如何被合并、拆分和回填。

```mermaid
flowchart TD
  accTitle: 同 tick 的并发调用如何被合并与拆分
  A([并发查询]):::entry --> B[进入数据加载器]:::core
  B --> C{同类型且未超限}:::core
  C -->|是| D[暂存等待派发]:::store
  C -->|否| E[切成新批次]:::warn
  D --> F[合并路径与输入]:::core
  E --> F
  F --> G[(一次 HTTP 请求)]:::store
  G --> H([按索引回填结果]):::ok
```

`dataLoader.load` 把 `{ key, resolve, reject }` 放进 `pendingItems`，并在第一个 item 到来时设置 `setTimeout(dispatch)`；`groupItems` 按顺序检查 `validate`，能放就放进当前组，放不下就开新组，如果单个 item 就超过限制则直接拒绝。`dispatch` 对每个组调用 `fetch`，`fetch` 返回的数组必须与 key 顺序一致；某个索引的值可以是 Promise，loader 会 `await Promise.resolve(value)` 后回填，缺失的结果会被拒绝为 `Missing result`。`httpBatchLink` 把路径用逗号连接、把输入组成 `{ 0: ..., 1: ... }` 的对象，并在 `validate` 中检查 `maxItems` 与 `maxURLLength`；query 和 mutation 使用两个独立 loader，因此不会混批。

`packages/client/src/internals/dataLoader.ts` 中的 `dispatch`（节选，注释为讲解补充）：

```ts
function dispatch() {
  const groupedItems = groupItems(pendingItems!);
  destroyTimerAndPendingItems();
  for (const items of groupedItems) {
    const batch = { items };
    for (const item of items) item.batch = batch;
    // fetch 返回数组，索引必须与 items 对齐
    const promise = batchLoader.fetch(batch.items.map((item) => item.key));
    promise.then(async (result) => {
      await Promise.all(result.map(async (valueOrPromise, index) => {
        const item = batch.items[index]!;
        try {
          item.resolve?.(await Promise.resolve(valueOrPromise));
        } catch (cause) {
          item.reject?.(cause as Error);
        }
      }));
      // 少返回的项不能静默悬挂
      for (const item of batch.items) item.reject?.(new Error('Missing result'));
    }).catch((cause) => {
      // 整批请求失败时，所有等待项一起失败
      for (const item of batch.items) item.reject?.(cause);
    });
  }
}
```

再看 `packages/client/src/links/httpBatchLink.ts` 中的 `validate/fetch`：

```ts
const batchLoader = (type) => ({
  validate(batchOps) {
    if (batchOps.length > maxItems) return false;
    const url = getUrl({
      ...resolvedOpts,
      type,
      path: batchOps.map((op) => op.path).join(','),
      inputs: batchOps.map((op) => op.input),
      signal: null,
    });
    return url.length <= maxURLLength;
  },
  async fetch(batchOps) {
    const res = await jsonHttpRequester({
      ...resolvedOpts,
      path: batchOps.map((op) => op.path).join(','),
      inputs: batchOps.map((op) => op.input),
      type,
      // 只有批内所有调用都取消时，fetch 才真正中止
      signal: allAbortSignals(...batchOps.map((op) => op.signal)),
    });
    // 单条响应也可能被服务端包成非数组，这里统一成数组再按索引回填
    const resJSON = Array.isArray(res.json)
      ? res.json
      : batchOps.map(() => res.json);
    return resJSON.map((json) => ({ meta: res.meta, json }));
  },
});
```

批处理的不变量是返回数组与请求数组按索引一一对应。`maxItems` 和 `maxURLLength` 默认都是 `Infinity`；服务端设置 `maxBatchSize` 时，客户端应把 `maxItems` 调到不超过该值，否则整批收到 400。单个调用取消不会中止整批。

##### 设计与实践

| 核心设计 | 不变量与防止的故障 | 可迁移实践 | 边界测试 |
| --- | --- | --- | --- |
| 按 tick 暂存、按 validate 分组、按索引回填 | 结果数组与请求数组等长且同序；同批共享一个 HTTP 请求，防止结果错位和批次无界 | 适用：同一页面并发读取多个资源；最小契约：loader 不缓存、结果可索引对齐；代价：批次等待最慢项，错误会整批传播；更简单替代：`Promise.all` 发多个单请求 | 两个大输入超过 `maxURLLength` 时，预期拆成两次请求；批请求返回少一项时，预期该项以 `Missing result` 拒绝 |

#### 客户端运行时的设计与实践

| 分工 | 共同保证 | 迁移实践与边界测试 |
| --- | --- | --- |
| 代理把属性访问变成 `Operation`；Link 链组合传输；`dataLoader` 按 tick 合批并回填 | 调用方只看到类型化方法；传输可替换；批结果与请求索引一致 | 适用：同一调用需要被日志、重试、分流或批处理增强；最小契约：`Operation` 包含 `id/type/path/input/context/signal`，终止 Link 返回 Observable；代价：链路顺序、取消聚合和 transformer 一致性要自己维护；更简单替代：单文件 fetch 封装；边界测试：去掉终止 Link 抛错；超过 URL 上限自动拆批 |

### 子系统四：流式传输

流式传输分为两条路径：批内可流式结果走 JSONL（`httpBatchStreamLink`），持续订阅走 SSE（`httpSubscriptionLink`）或 WebSocket。两者都依赖 `AbortSignal` 做取消，但 SSE 还需要处理连接状态和事件游标。

#### 8. SSE 订阅：事件生产、连接状态与游标

SSE 订阅由服务端 `sseStreamProducer` 与客户端 `sseStreamConsumer` 共同实现：服务端把 `AsyncIterable` 编成 `text/event-stream`，客户端用 `EventSource` 接收事件并把连接状态映射为 `connecting`、`pending`、`idle`。

读图目标：先看服务端生产者的事件顺序。

```mermaid
flowchart TD
  accTitle: SSE 生产者按什么顺序写出事件
  A([订阅解析器]):::entry --> B[先发连接再发数据]:::core
  B --> C{迭代结束}:::core
  C -->|正常| D[发送 return]:::ok
  C -->|异常| E[发送错误事件]:::warn
  E --> F{错误可重试}:::core
  F -->|是| G([客户端重连]):::async
  F -->|否| H([终止订阅]):::danger
```

服务端在消费数据前先发送 `connected`，把 `client` 选项（例如 `reconnectAfterInactivityMs`）交给客户端；之后每个 `tracked(id, data)` 事件会带上 SSE `id` 字段，普通事件不带 id。如果前一个事件带过 id、当前事件不带，生产者会先发送一个 id 为空的事件，再发送一个 `restore-id` 事件恢复 `lastEventId`，避免 `EventSource` 把旧 id 错误地附着到普通事件上。迭代正常结束时发送 `return`，异常时发送 `serialized-error`；客户端收到可重试错误（`BAD_GATEWAY`、`SERVICE_UNAVAILABLE`、`GATEWAY_TIMEOUT`、`INTERNAL_SERVER_ERROR`）会回到 `connecting`，其他错误直接终止。`ping` 是可选保活事件，生产者在 `ping.intervalMs` 大于客户端重连间隔时会直接抛错，防止客户端在两次 ping 之间误判超时。

`packages/server/src/unstable-core-do-not-import/stream/sse.ts` 中的 `sseStreamProducer`（节选，注释为讲解补充）：

```ts
// 服务端：tracked 事件把 id 写进 SSE id 字段
chunk = isTrackedEnvelope(value)
  ? { id: value[0], data: value[1] }
  : { data: value };
chunk.data = JSON.stringify(serialize(chunk.data)) ?? '';

if (chunk.id !== undefined) {
  // 下一次重连的 Last-Event-ID 从这里推进
  lastEventId = chunk.id;
  yield chunk;
} else if (lastEventId === null) {
  yield chunk;
} else {
  // 清空普通事件的 id，再用 restore-id 事件恢复游标
  chunk.id = '';
  yield chunk;
  yield { event: RESTORE_ID_EVENT, data: '', id: lastEventId };
}
```

这段代码的关键是：只有 tracked 事件会改变 `lastEventId`；普通事件通过 `restore-id` 事件避免污染 EventSource 的 last event ID。`connected` 和 `serialized-error` 的编码在同一生成器里完成，但恢复语义不在服务端。

读图目标：再看客户端连接状态如何变化。

```mermaid
stateDiagram-v2
  accTitle: SSE 订阅在连接、推送、重试与取消之间的状态
  [*] --> connecting
  connecting --> pending: connected
  connecting --> connecting: 网络错误
  connecting --> connecting: 超时
  pending --> pending: data
  pending --> connecting: 可重试错误
  pending --> connecting: 超时
  pending --> idle: return
  pending --> [*]: 取消
  connecting --> [*]: 取消
  pending --> failed: 不可重试错误
  failed --> [*]
  idle --> [*]
```

| 状态 | 触发条件 | 表现 / 约束 | 可执行操作 |
| --- | --- | --- | --- |
| `connecting` | 初始连接、网络错误、超时、可重试的 `serialized-error` | 发出 `connecting` 状态；EventSource 或 consumer 重新建立连接；错误可随状态携带 | 等待重连；调用方可通过 `signal` 或退订取消 |
| `pending` | 收到 `connected`，连接已建立 | 发出 `started`；数据事件持续到达；带 id 的事件推进 `lastEventId` | 正常接收；退订会触发客户端清理并传递 abort |
| `failed` | 不可重试错误，例如参数校验失败或权限错误 | 通过 `observer.error` 终止；`TRPCConnectionState` 类型中没有 `failed`，这是观察终态 | 修正输入或权限后重新订阅 |
| `idle` | 服务端 `return` 或流正常结束 | 发出 `stopped` 并完成；服务端 generator 收到 `return()` | 不再接收数据；需要重新订阅 |
| 已取消（终态） | 客户端退订或 `AbortSignal` 触发 | 关闭 EventSource、完成 observer 并退订状态流；不再发出状态事件 | 需要重新订阅；不要依赖 `idle` 事件判断取消 |

客户端收到 `connected` 进入 `pending`；带 id 的 data 更新 `lastEventId`；`serialized-error` 仅在可重试错误码下回到 `connecting`，否则抛给 observer。服务端 `return` 进入 `idle`；客户端退订直接终止观察，不发出 `idle`。

::warning[tracked 只交接游标，不保证不重不漏]

`packages/client/src/links/httpSubscriptionLink.ts` 中的状态处理（节选，注释为讲解补充）：

```ts
// 客户端：收到 connected 才从 connecting 进入 pending
case 'connected': {
  observer.next({ result: { type: 'started' } });
  connectionState.next({ type: 'state', state: 'pending', error: null });
  break;
}
case 'data': {
  const chunkData = chunk.data;
  if (chunkData.id) {
    // 只有 tracked 事件才推进恢复游标
    lastEventId = chunkData.id;
    observer.next({ result: { id: chunkData.id, data: chunkData } });
  } else {
    observer.next({ result: { data: chunkData.data } });
  }
  break;
}
case 'serialized-error': {
  const error = TRPCClientError.from({ error: chunk.error });
  if (retryableRpcCodes.includes(chunk.error.code)) {
    connectionState.next({ type: 'state', state: 'connecting', error });
    break;
  }
  // 不可重试错误直接抛给 observer
  throw error;
}
```

取消责任在两端：客户端退订会关闭 EventSource；服务端把请求的 `AbortSignal` 与订阅的 abort controller 合并，监听 abort 后取消响应流。若 resolver 不检查 `opts.signal`，生成器仍可能继续等待。

##### 设计与实践

| 核心设计 | 不变量与防止的故障 | 可迁移实践 | 边界测试 |
| --- | --- | --- | --- |
| 生产者先发 `connected`，用 SSE id 传游标；客户端用状态机重连 | 只有 tracked 事件推进 `lastEventId`；不可重试错误不重连；取消必须传到 resolver，防止错误续传和取消后泄漏 | 适用：需要服务端推送且希望走 HTTP 基础设施；最小契约：事件 id 非空、resolver 可重放、signal 可取消；代价：需要处理代理缓冲与重连窗口；更简单替代：短轮询或 WebSocket | 断开后重连，预期请求携带上一次 tracked id；`tracked('', data)` 预期抛错；取消后 resolver 的 `finally` 预期执行 |

#### 流式子系统的设计与实践

| 分工 | 共同保证 | 迁移实践与边界测试 |
| --- | --- | --- |
| 服务端 producer 负责事件编码与取消；客户端 consumer/link 负责连接、状态和游标；resolver 负责事件来源与重放 | 连接断开不会把错误状态写成成功；重连以最后确认的事件 id 为起点；取消会释放服务端迭代 | 适用：实时通知、协作编辑、任务进度；最小契约：事件可编号、可重放、可取消；代价：需要存储或查询历史事件；更简单替代：轮询；边界测试：重连后只收到 id 之后的事件，重复请求同一 id 不产生重复业务写入 |

## 核心运行链路

### 链路一：批量查询从调用到响应

读图目标：沿着“页面 → 客户端链路 → 适配器 → HTTP 核心 → 过程”看一次成功批量查询。

```mermaid
sequenceDiagram
  accTitle: 批量查询的成功链路
  participant U as 页面
  participant C as Link 链
  participant A as Fetch 适配器
  participant H as HTTP 核心
  participant R as Router 与过程
  participant D as 业务数据库
  U->>C: 两个并发查询
  C->>C: 同 tick 合并为一批
  C->>A: 一条 HTTP 请求
  A->>H: 解析路径与输入
  H->>H: 创建共享上下文
  H->>R: 并发调用两个过程
  R->>D: 读取记录
  D-->>R: 返回数据
  R-->>H: 两个结果
  H-->>A: 数组响应
  A-->>C: 响应
  C-->>U: 按索引还原
```

图中的同步点是 `Link 链` 发出的 HTTP 请求和 `HTTP 核心` 对过程的调用；`HTTP 核心` 在非流式批量路径中等待所有过程完成后再返回。上下文在解析完请求后创建一次，两个过程共享它；响应按索引返回，`dataLoader` 再把每个索引映射回对应 Promise。`Fetch 适配器` 只负责把宿主请求转成 `Request`，不参与上下文创建。

`packages/server/src/unstable-core-do-not-import/http/resolveResponse.ts` 中批量结果聚合与响应封装（节选，注释为讲解补充）：

```ts
// 非流式批处理：等最慢的一项，再按索引封装
const results: RPCResult[] = (await Promise.all(rpcCalls)).map((res) => {
  const [error, result] = res;
  if (error) return res;
  if (isDataStream(result.data)) {
    return [
      new TRPCError({ code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Cannot use stream-like response in non-streaming request - use httpBatchStreamLink' }),
      undefined,
      undefined,
    ];
  }
  return res;
});
const resultAsRPCResponse = results.map(([error, result], index) => {
  const call = info.calls[index]!;
  return error
    ? { error: getErrorShape({ config, ctx: ctxManager.valueOrUndefined(), error, input: call.result(), path: call.path, type: call.procedure?._def.type ?? 'unknown' }) }
    : { result: { data: result.data } };
});

const body = JSON.stringify(transformTRPCResponse(config, resultAsRPCResponse));
const headResponse = initResponse({
  ctx: ctxManager.valueOrUndefined(), info,
  responseMeta: opts.responseMeta,
  untransformedJSON: resultAsRPCResponse,
  errors: results.map(([error]) => error),
  headers,
});
return new Response(body, { status: headResponse.status, headers });
```

这段逻辑保证了两点：批内某个过程抛错不会取消其他过程；非流式响应不会悄悄把流对象序列化成空对象，而是明确返回 415。代价是客户端必须等最慢的一项，且批内共享的 `Context` 不是数据库事务边界。

### 链路二：批内单个过程失败的隔离

读图目标：看一个成功、一个失败时，响应和客户端结果如何分叉。

```mermaid
sequenceDiagram
  accTitle: 批内单个过程失败时的隔离与响应
  participant C as Link 链
  participant H as HTTP 核心
  participant P as 成功过程
  participant F as 失败过程
  C->>H: 同一批两个调用
  par 并发执行
    H->>P: 调用成功过程
    P-->>H: 返回数据
  and
    H->>F: 调用失败过程
    F-->>H: 抛出错误
  end
  H->>H: 捕获并格式化错误
  H-->>C: 数组含结果与错误
  C-->>C: 分别 resolve 或 reject
  Note over C: 单项失败不触发整批回滚
```

`rpcCalls` 的每个任务都在自己的 `try/catch` 中，因此失败过程只把错误元组写回自己的索引；`Promise.all` 不会因为某个 Promise reject 而提前结束，因为任务内部已经把错误转成了返回值。最终 `getHTTPStatusCode` 收集各项状态：成功项是 200，失败项按其错误码映射（例如 `NOT_FOUND` 是 404），状态集合不一致时返回 `207`。客户端 `httpBatchLink` 对数组逐项调用 `transformResult`，成功项 `observer.next`，失败项 `observer.error`，调用方的两个 Promise 分别 settle。

`packages/client/src/links/httpBatchLink.ts` 中的结果映射（节选，注释为讲解补充）：

```ts
const transformed = transformResult(res.json, resolvedOpts.transformer.output);
if (!transformed.ok) {
  // 这一项是错误 envelope，转成 TRPCClientError 并只拒绝当前调用
  observer.error(TRPCClientError.from(transformed.error, { meta: res.meta }));
  return;
}
observer.next({
  context: res.meta,
  result: transformed.result,
});
observer.complete();
```

普通 query/mutation 的失败不会自动重试；如果需要重试，应由调用方或 `retryLink` 决定。批量请求的整体网络失败（例如 fetch 抛错）则会让 `dataLoader` 把整批等待项一起 reject，这是传输层失败与业务层失败的边界。

### 链路三：SSE 订阅与 tracked 重连

读图目标：看服务端推送、客户端保存游标和重连恢复之间的交接。

```mermaid
sequenceDiagram
  accTitle: SSE 订阅连接、事件推送与重连
  participant C as Link 链
  participant E as SSE 订阅
  participant R as 订阅解析器
  C->>E: 建立订阅 携带输入
  E-->>C: connected
  E->>R: 开始迭代
  R-->>E: 产出事件 41
  E-->>C: data id 41
  Note over C: 保存游标 41
  Note over C,E: 网络中断
  C->>E: 重连 携带 41
  E->>R: 注入 lastEventId
  R-->>E: 回放 42 之后
  E-->>C: data id 42
```

`EventSource` 在重连时会按规范带上 `Last-Event-ID` 请求头；tRPC 服务端的 `getLastEventId` 同时读取 `last-event-id` 头和 `lastEventId` 查询参数，并在 `getRawInput` 中把该值合并进订阅输入。客户端 `httpSubscriptionLink` 也会在重建 URL 时用 `inputWithTrackedEventId` 把本地保存的 `lastEventId` 注入输入，所以即使使用自定义 EventSource，重连仍能携带游标。服务端 `sseStreamProducer` 只负责把 `tracked(id, data)` 的 id 写进 SSE 帧；它不保存历史事件，==重连后能否补齐缺口取决于 resolver 是否按 `lastEventId` 查询并重放==。

`packages/client/src/internals/inputWithTrackedEventId.ts` 中的 `inputWithTrackedEventId`（节选，注释为讲解补充）：

```ts
export function inputWithTrackedEventId(input, lastEventId) {
  // 首次订阅没有游标，直接返回原输入
  if (!lastEventId) return input;
  // 数组、Date、类实例展开会损坏，只对普通对象合并
  if (input != null && !isPlainObject(input)) return input;
  // 返回新对象，避免直接修改调用方传入的输入
  return { ...(input ?? {}), lastEventId };
}
```

这段实现只做“把游标合并进输入”，并避免破坏非普通对象；服务端 `tracked()` 的 id 校验放在生成事件时完成。

`packages/client/src/links/httpSubscriptionLink.ts` 中的重连 URL 构造（节选，注释为讲解补充）：

```ts
// 每次建立 EventSource 前重新调用该工厂
url: async () =>
  getUrl({
    transformer,
    url: await urlWithConnectionParams(opts),
    // 每次重连都带上最新的游标，而不是首次订阅时的旧值
    input: inputWithTrackedEventId(input, lastEventId),
    path,
    pathSeparator,
    type,
    signal: null,
  }),
```

`lastEventId` 在客户端是闭包变量，`url` 是异步函数；每次 EventSource 重连都会重新执行这段构造，所以它会读取到最新游标，而不是首次订阅时捕获的初始值。

```mermaid
flowchart TD
  accTitle: tracked 重连如何避免漏事件
  N0["服务端"]
  N1["resolver"]
  N2["新事件监听"]
  N3["历史事件"]
  N4["实时事件"]
  N0 -->|"收到 lastEventId 不自动回放"| N1
  N1 -->|"先注册监听"| N2
  N1 -->|"再按 id 查询历史"| N3
  N1 -->|"最后消费实时"| N4
```

服务端在收到 `lastEventId` 后并不会自动回放；文档示例要求 resolver 先注册新事件监听，再按 id 查询历史事件，最后继续消费实时事件，以避免“回放期间漏掉新事件”。这也是使用 tracked 时最容易出错的地方：游标只解决“从哪里续”，不解决“如何保证不重不漏”。

## 关键机制与设计取舍

### 机制：Builder 链与递归中间件

读图目标：看清 `next()` 如何合并上下文、替换输入，并把异常归一成统一结果。

```mermaid
flowchart TD
  accTitle: 中间件 next 如何合并上下文并隔离错误
  A([中间件执行]):::entry --> B{调用 next}:::core
  B -->|带上下文| C[浅合并上下文]:::core
  B -->|带输入| D[替换输入值]:::core
  C --> E[递归下一层]:::core
  D --> E
  E --> F{抛出异常}:::core
  F -->|是| G[归一为领域错误]:::danger
  F -->|否| H([返回结果对象]):::ok
```

`ProcedureBuilder` 把输入校验也实现成中间件：`createInputMiddleware` 读取 `getRawInput()`，用 parser 解析，解析失败就抛 `TRPCError({ code: 'BAD_REQUEST', cause })`；解析成功后，如果当前输入和解析结果都是对象，就把两者浅合并，再通过 `next({ input })` 传给后续中间件。这样做的收益是：输入校验、鉴权、日志和 resolver 共享同一条执行链，错误处理只需要在一个地方归一。代价是每个输入 parser 都会增加一次异步调用和一次对象合并；如果链路很长，栈式递归会让调试信息变深。

`packages/server/src/unstable-core-do-not-import/middleware.ts` 中的 `createInputMiddleware`（节选，注释为讲解补充）：

```ts
export function createInputMiddleware(parse) {
  const inputMiddleware = async function inputValidatorMiddleware(opts) {
    const rawInput = await opts.getRawInput();
    let parsedInput;
    try {
      parsedInput = await parse(rawInput);
    } catch (cause) {
      // 校验失败统一映射为 BAD_REQUEST，并保留原始 cause
      throw new TRPCError({ code: 'BAD_REQUEST', cause });
    }
    // 多个 input parser 的结果按对象浅合并
    const combinedInput =
      isObject(opts.input) && isObject(parsedInput)
        ? { ...opts.input, ...parsedInput }
        : parsedInput;
    return opts.next({ input: combinedInput });
  };
  inputMiddleware._type = 'input';
  return inputMiddleware;
}
```

把校验放进中间件，代价是每次输入都多一次异步 parser 调用；浅合并还意味着嵌套对象不会被复制。

| 取舍 | 收益 | 代价与边界 |
| --- | --- | --- |
| 输入校验、鉴权、日志都走中间件 | 统一错误处理和上下文传递；过程作者只关心 resolver | 中间件顺序影响结果；浅合并可能共享嵌套引用；忘记 `return next()` 会在运行时抛错 |

### 机制：同 tick 合批与共享 Context

读图目标：看清客户端合批与服务端共享上下文之间的协议交接。

```mermaid
flowchart TD
  accTitle: 批请求的编码与索引映射
  A([两个并发查询]):::entry --> B[同 tick 暂存]:::core
  B --> C[路径逗号连接]:::core
  C --> D[/输入按索引对象/]:::core
  D --> E[(一次 HTTP 请求)]:::store
  E --> F[共享一次上下文]:::core
  F --> G([数组按索引返回]):::ok
```

客户端 `dataLoader` 的合并单位是“同一个事件循环 tick 内到达的同类操作”，不是固定的时间窗口；它用 `setTimeout` 把 dispatch 推迟到当前同步代码执行完。`httpBatchLink` 的 `validate` 在加入每个操作前检查 `maxItems` 和 `maxURLLength`，因此一个大输入可能把批次切开。服务端 `getRequestInfo` 把 `batch=1` 的路径按逗号拆分，把输入按数字索引读取；`resolveResponse` 只调用一次 `createContext`，然后让所有过程共享它。这个设计适合“同一页面并发读取多个资源”的场景，但不适合把多个写操作当成一个事务：tRPC 没有跨过程回滚，也没有把批内错误合并成一个整体错误。

`packages/server/src/unstable-core-do-not-import/http/contentType.ts` 中的批输入解析（节选，注释为讲解补充）：

```ts
const isBatchCall = opts.searchParams.get('batch') === '1';
const paths = isBatchCall ? opts.path.split(',') : [opts.path];
if (isBatchCall && typeof maxBatchSize === 'number' && paths.length > maxBatchSize) {
  // 服务端上限先于任何过程执行生效
  throw new TRPCError({ code: 'BAD_REQUEST', message: 'Batch call exceeds maximum size' });
}

const getInputs = memo(async (): Promise<Record<number, unknown>> => {
  let inputs: unknown;
  if (req.method === 'GET') {
    const queryInput = opts.searchParams.get('input');
    if (queryInput) inputs = JSON.parse(queryInput);
  } else {
    // 空 body 等同于没有输入，避免 JSON.parse('') 抛错
    const body = await req.text();
    if (body) inputs = JSON.parse(body);
  }
  if (inputs === undefined) return emptyObject();
  if (!isBatchCall) return { 0: opts.router._def._config.transformer.input.deserialize(inputs) };
  if (!isObject(inputs)) throw new TRPCError({ code: 'BAD_REQUEST', message: '"input" needs to be an object' });
  const acc: Record<number, unknown> = emptyObject();
  for (const index of paths.keys()) {
    const input = inputs[index];
    // 缺失的索引不写入，getRawInput 会返回 undefined
    if (input !== undefined) acc[index] = opts.router._def._config.transformer.input.deserialize(input);
  }
  return acc;
});
```

这段解析保证批内每个索引都能拿到自己的输入，且 `maxBatchSize` 在过程执行前就被检查；`memo` 让多个 `getRawInput` 调用共享同一次 body 读取。

共享 Context 降低了请求级资源初始化成本，但事务边界仍归业务；批内已成功的写入不会因另一项失败而回滚。

| 取舍 | 收益 | 代价与边界 |
| --- | --- | --- |
| 同 tick 合批 + 请求级共享 Context | 减少 HTTP 往返；同一批共享鉴权、数据库连接等请求级资源 | 批次等待最慢项；Context 共享不等于事务；整批网络失败会一起失败；需要设置批大小和 URL 上限 |

### 机制：非流式拒绝与响应聚合

读图目标：看清流式结果和批量状态码分别在哪一步被判定。

```mermaid
flowchart TD
  accTitle: 单个结果、批结果与流式结果如何决定响应
  A([批内结果]):::entry --> B{状态码相同}:::core
  B -->|是| C([返回共同状态]):::ok
  B -->|否| D([返回 207]):::warn
  E([单个流式结果]):::entry --> F{使用流式链路}:::core
  F -->|否| G([返回 415]):::danger
  F -->|是| H([JSONL 或 SSE]):::ok
```

`resolveResponse` 在普通 JSON 路径里检查 `isDataStream(result.data)`；如果过程返回 async generator 或包含 Promise 的流式结构，它会构造 `UNSUPPORTED_MEDIA_TYPE` 错误，而不是把不可序列化的值写进 JSON。批量响应则用 `getHTTPStatusCode` 聚合：它把每个结果映射成 HTTP 状态，成功是 200，错误优先取 `error.data.httpStatus`，没有就按 `TRPCError.code` 映射；只要状态集合大小不为 1，就返回 207。这样客户端既能拿到数组里的逐项错误，也能从 HTTP 状态看出“不是所有项都成功”。

`packages/server/src/unstable-core-do-not-import/http/getHTTPStatusCode.ts` 中的 `getHTTPStatusCode`（节选，注释为讲解补充）：

```ts
export function getHTTPStatusCode(json, errors) {
  const arr = Array.isArray(json) ? json : [json];
  const httpStatuses = new Set<number>(
    arr.map((res, index) => {
      if ('error' in res) {
        if (isObject(res.error.data) && typeof res.error.data['httpStatus'] === 'number') {
          // 优先使用 errorFormatter 暴露的状态码
          return res.error.data['httpStatus'];
        }
        // formatter 去掉 data 时，用原始错误恢复状态
        const original = errors?.[index];
        if (original) return getStatusCodeFromKey(original.code);
        return getStatusCodeFromKey(TRPC_ERROR_CODES_BY_NUMBER[res.error.code]);
      }
      return 200;
    }),
  );
  if (httpStatuses.size !== 1) {
    // 批内状态不一致，用 207 表达“逐项看数组”
    return 207;
  }
  return httpStatuses.values().next().value!;
}
```

415 和 207 都是协议级信号，不是业务错误；调用方必须逐项读取数组或更换链路，不能只看 HTTP 状态。

| 取舍 | 收益 | 代价与边界 |
| --- | --- | --- |
| 非流式路径显式拒绝 stream-like 值；批量状态用 207 聚合 | 客户端不会收到“看似成功但数据为空”的响应；批内错误可逐项处理 | 调用方必须按数组逐项判断；207 不是业务成功；流式结果必须换链路 |

### 机制：tracked 游标与 SSE 重连

读图目标：看清游标从服务端事件到客户端重连输入的传递路径。

```mermaid
sequenceDiagram
  accTitle: 普通事件如何避免覆盖 tracked 游标
  participant P as SSE 生产者
  participant E as EventSource
  participant C as 客户端链路
  participant R as 订阅解析器
  P-->>E: data id 41
  E-->>C: data 41
  P-->>E: data 无 id
  P-->>E: restore-id 41
  E-->>C: restore-id 41
  Note over C: 游标保持 41
  C->>P: 重连携带 41
  P->>R: 注入 lastEventId
  R-->>P: 从 42 开始回放
```

`tracked(id, data)` 只做两件事：校验 id 非空且不含换行/空字符，然后返回一个带 `trackedSymbol` 的元组。`sseStreamProducer` 识别这个元组，把 id 写进 SSE 帧；`httpSubscriptionLink` 收到带 id 的数据时更新 `lastEventId`，并在下一次 URL 构造时把它注入输入。服务端的 `getLastEventId` 从 `Last-Event-ID` 头或查询参数读取，`getRawInput` 再把它合并进订阅输入。整个链路没有事件表、没有服务端去重，也没有“至少一次”或“恰好一次”的交付保证；它只提供一个可传递的游标。因此，如果 resolver 的回放逻辑没有先监听新事件，回放和实时流之间会出现缺口；如果回放和实时流都产生同一事件，应用还需要自行去重。

`packages/server/src/unstable-core-do-not-import/stream/tracked.ts` 中的 `tracked`（节选，注释为讲解补充）：

```ts
export function tracked(id, data) {
  if (id === '') {
    // 空 id 在 SSE 中等同于没有 id，无法用于恢复
    throw new Error('`id` must not be an empty string');
  }
  if (/[\0\n\r]/.test(id)) {
    // SSE 的 id 字段不能包含换行或空字符
    throw new Error('`id` must not contain line breaks or null characters');
  }
  // 用 symbol 标记，避免把普通数组误识别为 tracked 事件
  return [id, data, trackedSymbol];
}
```

这段实现把“恢复协议”压缩成一个可识别的元组：id 的合法性在生成事件时就检查，SSE 编码层只负责把元组转成帧，客户端只负责保存并回传。它不包含重放逻辑，因此不会掩盖应用侧的事件存储问题。

游标由应用定义，tRPC 只负责传输；幂等、去重和回放窗口要在 resolver 或事件存储层解决。

| 取舍 | 收益 | 代价与边界 |
| --- | --- | --- |
| 用应用事件 id 作为恢复游标，不在框架内存储事件 | 协议简单，SSE 可复用标准 `Last-Event-ID`；应用可选择数据库、日志或内存队列作为事件源 | 恢复完整性依赖 resolver；跨实例需要共享事件存储；游标推进与业务提交之间要避免“先发 id 后落库”或反之 |

### 机制取舍汇总

| 机制 | 源码依据 | 设计收益 | 主要代价 |
| --- | --- | --- | --- |
| Builder + 递归中间件 | `procedureBuilder.ts`、`middleware.ts` | 输入校验、鉴权、错误处理统一组合 | 链顺序和浅合并语义需要团队约定 |
| 批处理 + 请求级 Context | `dataLoader.ts`、`contentType.ts`、`resolveResponse.ts` | 减少往返，共享请求资源 | 等待最慢项，不是事务，错误会整批传播 |
| Link 链 | `createChain.ts`、`httpBatchLink.ts`、`httpSubscriptionLink.ts` | 传输可替换，横切逻辑可组合 | 终止 Link、顺序、transformer 一致性要自己保证 |
| tracked 游标 | `tracked.ts`、`sse.ts` | 复用 SSE 标准恢复机制，框架不存事件 | 重放、去重、跨实例一致性由应用承担 |

## 实践建议与设计启示

### 最小接入：文件与组件如何串起来

读图目标：看清一个最小 tRPC 应用需要哪些文件和连接点。

```mermaid
flowchart TD
  accTitle: 最小接入涉及的文件与组件
  A([初始化 trpc]):::entry --> B[定义过程与路由]:::core
  B --> C[导出路由类型]:::core
  B --> D[挂载服务器适配器]:::core
  D --> E[(HTTP 端点)]:::store
  F([创建客户端]):::entry --> G[Link 链]:::core
  G -->|请求| E
  C -.->|仅类型| F
```

最小接入只有三个连接点：`trpc.ts` 初始化 root 并导出 `router`/`procedure`；`server.ts` 用适配器挂载 `appRouter` 并提供 `createContext`；`client.ts` 只导入 `AppRouter` 类型，用 `httpBatchLink` 指向同一个端点。==客户端不能导入 `appRouter` 的值==，否则服务端代码和依赖会被打进客户端 bundle。下面的示例使用 `@trpc/server/adapters/standalone` 和 `@trpc/client`，是可直接运行的最小骨架（简化示意）。

```ts
// server/trpc.ts
import { initTRPC } from '@trpc/server';

export type Context = { userId: string | null };
const t = initTRPC.context<Context>().create();

export const router = t.router;
export const publicProcedure = t.procedure;

// server/router.ts
import { router, publicProcedure } from './trpc';

export const appRouter = router({
  post: router({
    byId: publicProcedure.input(String).query(({ input }) => ({ id: input })),
    list: publicProcedure.query(() => [{ id: '1', title: 'Hello' }]),
  }),
});
export type AppRouter = typeof appRouter;

// server.ts
import { createHTTPServer } from '@trpc/server/adapters/standalone';
import { appRouter } from './router';

const server = createHTTPServer({
  router: appRouter,
  createContext: () => ({ userId: null }),
});
server.listen(2022);
```

```ts
// client.ts
import { createTRPCClient, httpBatchLink, routerType } from '@trpc/client';
import type { AppRouter } from './server/router';

const client = createTRPCClient({
  router: routerType<AppRouter>(),
  links: [
    httpBatchLink({
      url: 'http://localhost:2022',
    }),
  ],
});

const [post, list] = await Promise.all([
  client.post.byId.query('1'),
  client.post.list.query(),
]);
console.log(post.id, list.length);
```

::success[客户端只导入 AppRouter 类型即可获得端到端类型推导]

服务端 `createContext` 每次 HTTP 请求调用一次；客户端 `Promise.all` 的两个查询在同一 tick 进入 `httpBatchLink`，会合并成一次请求。生产环境还应加输入校验、错误格式化、批大小上限和统一鉴权中间件。

### 部署边界与运行形态

读图目标：看清批量请求与 SSE 长连接在部署拓扑中的不同路径。

```mermaid
flowchart TD
  accTitle: 浏览器、网关与服务端的部署边界
  subgraph Browser[浏览器]
    UI[页面客户端]:::entry
    ES[EventSource]:::core
  end
  subgraph Edge[边缘网关]
    Proxy[反向代理]:::core
  end
  subgraph Server[Node 服务]
    API[HTTP 入口]:::core
    SSE[SSE 端点]:::async
    DB[(业务数据库)]:::store
  end
  UI -->|批量请求| Proxy
  ES -->|长连接| Proxy
  Proxy --> API
  Proxy --> SSE
  API --> DB
  SSE --> DB
```

批量请求是短连接，经过反向代理时只需要正常的超时和 body 大小配置；SSE 是长连接，代理必须关闭响应缓冲，否则 `connected` 和 `data` 可能被攒到连接结束才发给浏览器。tRPC 的 SSE 响应头已经包含 `Cache-Control: no-cache, no-transform` 和 `X-Accel-Buffering: no`，但具体代理仍需按产品文档配置。Serverless 环境是否支持长连接、代理是否有空闲超时，属于部署层约束，材料未说明所有平台的行为；如果运行时不支持 SSE，可改用 WebSocket 适配器或短轮询。

```ts
// server/trpc.ts：服务端 ping 与客户端空闲超时重连
const t = initTRPC.create({
  sse: {
    ping: { enabled: true, intervalMs: 1_000 },
    client: { reconnectAfterInactivityMs: 3_000 },
  },
});
// 客户端由 httpSubscriptionLink 读取 connected 事件中的 client 配置
```

`ping.intervalMs` 必须小于 `client.reconnectAfterInactivityMs`，否则服务端初始化时抛错，避免客户端在两次 ping 之间误判超时。`client` 选项会随 `connected` 事件下发给客户端，用于空闲超时重连。

### 选型：按调用形态选择终止链路

读图目标：先按“是否批量、是否流式、是否持续推送”分流，再考虑传输细节。

```mermaid
flowchart TD
  accTitle: 按调用形态选择终止链路
  A([调用形态]):::entry --> B{需要批量}:::core
  B -->|是| C{结果需流式}:::core
  C -->|是| D([批量流式链路]):::ok
  C -->|否| E([批量 JSON 链路]):::ok
  B -->|否| F{需要持续推送}:::core
  F -->|是| G([订阅链路]):::ok
  F -->|否| H([单次请求链路]):::ok
```

普通 query/mutation 用 `httpBatchLink`；返回 async generator 或嵌套 Promise 的批处理用 `httpBatchStreamLink`，否则服务端以 415 拒绝；订阅用 `httpSubscriptionLink` 或 `wsLink`，并通过 `splitLink` 与普通 HTTP 链路分开。大文件、FormData 或需要跳过批处理的调用用 `httpLink`；同进程调用可用 `localLink` 或 `createCallerFactory`，不经过 HTTP。这些约束来自源码：`httpBatchLink` 遇到 `subscription` 直接抛错，`resolveResponse` 对非流式 stream-like 结果返回 415，订阅不能批处理。

### 排障：从可观察症状反查链路

读图目标：先看症状，再决定检查哪一层，避免一上来就改业务代码。

```mermaid
flowchart TD
  accTitle: 常见失败的症状与下一步检查
  A([请求异常]):::entry --> B{可观察症状}:::core
  B -->|415| C[改用流式链路]:::ok
  B -->|405| D[核对过程与方法]:::warn
  B -->|400| E[检查批大小与 URL]:::warn
  B -->|断线重连| F[检查游标与监听顺序]:::warn
```

415 通常表示过程返回了 async generator 或嵌套 Promise，但客户端用的是 `httpBatchLink`；应改用 `httpBatchStreamLink`，并确认代理不缓冲 JSONL。405 表示过程类型与 HTTP 方法不匹配，例如用 GET 调 mutation；应检查客户端 `methodOverride` 和服务端 `allowMethodOverride` 是否同时开启，且 mutation 始终只接受 POST。400 可能是批大小超过服务端 `maxBatchSize`，或输入不合法；应把 `maxItems` 调到不超过服务端限制，并检查 parser。URL 过长通常表现为代理返回 414/431，应设置 `maxURLLength` 让客户端拆批。断线重连后的重复、缺口或重复订阅，应检查 resolver 是否先监听再回放、是否按 `lastEventId` 去重，以及是否把 `opts.signal` 传给事件源。

### 迁移对照表

| 原项目约束 | 可保留的原则 | 换到新场景要调整的部分 | 验证方法 |
| --- | --- | --- | --- |
| 全栈 TypeScript 单仓，客户端只依赖 router 类型 | 单一类型来源，避免手写接口 | 跨语言或开放 API 场景需要额外生成 OpenAPI/JSON Schema；不能把 TS 类型当运行时契约 | 客户端不导入服务端运行时仍能构建；未知输入在 parser 处返回 400 |
| 一个请求内多个过程共享鉴权/数据库上下文 | 请求级资源只初始化一次，通过上下文向下传递 | 跨请求缓存、租户隔离、连接池需要放到应用服务；Context 不是事务 | 同批两个过程拿到同一个 context 引用；其中一个抛错不影响另一个 |
| 同 tick 并发调用合并为一次 HTTP 请求 | 用批处理降低往返，结果按索引回填 | 新场景要设置批大小、URL 长度、超时；写操作不能依赖批内原子性 | 两个大输入触发拆批；批内一个成功一个失败返回 207 |
| 客户端通过 Link 链组合传输 | 传输与调用语义分离，横切逻辑可插拔 | 新传输要实现终止 Link、取消和 transformer；注意 Link 顺序 | 去掉终止 Link 报错；直接订阅 Observable 时缓存 Link 可先返回一次再请求一次 |
| SSE 订阅使用 tracked 游标恢复 | 用应用事件 id 做断点续传，复用标准 Last-Event-ID | 需要共享事件存储、去重、回放窗口和监听顺序；跨实例要考虑一致性 | 断开后重连带上次 id；回放与实时流不重复、不漏事件 |

## 参考来源

### 相关高星 GitHub 仓库

- [graphql/dataloader](https://github.com/graphql/dataloader)：帮助理解“按 tick 合批、结果数组与 key 索引对齐”的原始数据加载器设计，可与 tRPC 的 `dataLoader.ts` 对照。
- [TanStack/query](https://github.com/TanStack/query)：帮助理解 tRPC 上层缓存、query key、mutation 与 React 集成的职责边界，避免把 UI 缓存误认为 RPC 核心。

### 相关深度文章与官方资料

- [tRPC HTTP RPC Specification](https://trpc.io/docs/v11/rpc)：核对批处理 wire format、路径分隔符、Content-Type 映射、HTTP 方法与 207 状态码。
- [tRPC Context](https://trpc.io/docs/v11/server/context)：核对 `createContext` 每请求调用一次、批内共享上下文以及 inner/outer context 的划分。
- [tRPC Links Overview](https://trpc.io/docs/v11/client/links)：核对 Link 链顺序、终止 Link、`splitLink` 与每操作 context 的语义。
- [tRPC Subscriptions](https://trpc.io/docs/v11/server/subscriptions)：核对 SSE/WebSocket 选择、`tracked()` 恢复、监听顺序与清理建议。
- [HTML Standard: Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html)：核对 `EventSource` 重连、`Last-Event-ID`、事件流解析与 id 字段约束。
