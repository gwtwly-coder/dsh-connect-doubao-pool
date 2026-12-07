# 在 ZCode 里用豆包账号池

ZCode 只认 OpenAI Chat Completions 协议的供应商，而本插件的豆包能力是长在 DSH 里的
模型 provider 上的。所以这里多带了一个**独立网关**：它不依赖 DSH 进程，直接读
`~/.dsh/doubao-pool.json` 里的账号池，把「豆包工作」暴露成 `http://127.0.0.1:8788/v1`。

```
ZCode ──(OpenAI 协议)──> doubao-gateway ──> 豆包账号池 ──> doubao.com
                            │
                            └─ 切号 / 额度 / 会话续传 / 工具围栏解析全复用 adapter
```

## 1. 起网关

```powershell
cd D:\projects\豆包多账号插件
node bin\doubao-gateway.mjs
```

输出会告诉你 base URL 和 key：

```
豆包账号池网关已启动：http://127.0.0.1:8788/v1
  key：<自动生成的 key>
```

- key 第一次运行自动生成，存在 `C:\Users\asd\.dsh\doubao-pool.gateway.json`（权限 600）。
- 换端口：`node bin\doubao-gateway.mjs --port 9000`。
- 只想看要填什么：`node bin\doubao-gateway.mjs --print-config`。
- 装成全局命令后可以直接 `doubao-gateway`（`package.json` 里已经声明了 `bin`）。

账号池里得先有号：在 DSH 的「设置 → 豆包多账号」里扫码添加，或者 `POST` 一下
`/v1/pool/action`（见下）。池子里没号时对话会直接报错，提示你去加号。

## 2. 填进 ZCode

### 办法 A：界面里加（推荐）

ZCode → 设置 → 模型/供应商 → **添加供应商** → 类型选 **OpenAI 兼容
（openai-chat-completions）**，填：

| 字段 | 值 |
| --- | --- |
| 名称 | 豆包工作（多账号） |
| Base URL | `http://127.0.0.1:8788/v1` |
| API Key | 网关启动时打印的那个 key |
| 模型 | `0`、`3`、`5`、`9`、`seed-lite-7b`、`person-glm-5-4` …（见下） |

Base URL 一定要带 `/v1`，ZCode 会自己拼 `/chat/completions` 和 `/models`。

### 办法 B：直接改配置文件

关掉 ZCode，先备份，然后编辑 `C:\Users\asd\.zcode\v2\provider_config.json`：

1. 往 `config.providerConfigRules.providerRules` 里加一项：

```json
{
  "providerId": "doubao-pool",
  "providerName": "豆包工作（多账号）",
  "enabled": true,
  "config": {
    "group": "standard-personal",
    "access": { "type": "api-key", "apiKey": "<网关 key>" },
    "api": { "type": "openai-chat-completions", "baseUrl": "http://127.0.0.1:8788/v1" },
    "personalModelIds": [
      "5",
      "3",
      "9",
      "seed-lite-7b",
      "person-glm-5-4",
      "person-deepseek-v4-1-flash-261017",
      "person-qwen4-max",
      "person-kimi-k3-1-pro-261111",
      "person-kimi-k3-261111",
      "person-glm-5-3-261111",
      "person-glm-5-3-flash-261111",
      "person-deepseek-v4-pro-ga-260813"
    ],
    "modelOrder": [
      "5",
      "3",
      "9",
      "seed-lite-7b",
      "person-glm-5-4",
      "person-deepseek-v4-1-flash-261017",
      "person-qwen4-max",
      "person-kimi-k3-1-pro-261111",
      "person-kimi-k3-261111",
      "person-glm-5-3-261111",
      "person-glm-5-3-flash-261111",
      "person-deepseek-v4-pro-ga-260813"
    ]
  }
}
```

2. 把 `"doubao-pool"` 放进 `config.providerOrder`（顺序就是选择器里的先后）。

3. 给每个要用的模型补一条 `config.modelConfigRules.providerModelRules`：

```json
{
  "modelId": "5",
  "providerId": "doubao-pool",
  "config": {
    "enabled": true,
    "properties": { "contextWindow": 128000, "inputFormat": { "supportsImage": false } },
    "optionSpecs": {
      "reasoningLevel": {
        "values": ["low", "medium", "high"],
        "map": "{ \"reasoning_effort\": reasoningLevel }"
      }
    }
  }
}
```

`reasoningLevel` 那段只对豆包自家模型有意义（低/中/高 → 上游 `reasoning_effort` 3/4/5，
xhigh 给 5）。`person-*` 第三方模型也吃这个参数，但档位映射到多少由豆包自己决定，
配了也不会报错。`supportsImage` 一律 `false`：本插件不做图片输入，发了会被豆包拒。

4. 存盘、重启 ZCode，供应商列表里就能选「豆包工作（多账号）」。

## 3. 接口

除 `/health` 外都要 `Authorization: Bearer <key>`。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/health` | 探活，不需要 key |
| GET | `/v1/models` | 模型清单（OpenAI `list` 格式，`owned_by: doubao-pool`） |
| POST | `/v1/chat/completions` | 对话，支持 `stream`、`tools`、`reasoning_effort` |
| GET | `/v1/pool` | 账号池状态（每个号的打码手机号、剩余额度、当前号） |
| POST | `/v1/pool/action` | 池动作：`{"action":"switch","id":"acc-…"}` / `test` / `test-all` / `dedupe` / `relabel` / `auto-order` … |

`/v1/pool/action` 和 DSH 里设置卡片用的是同一张动作表，动作名照 GROUPS 里的写法。

```powershell
$k = (Get-Content "$env:USERPROFILE\.dsh\doubao-pool.gateway.json" -Raw | ConvertFrom-Json).key
Invoke-RestMethod http://127.0.0.1:8788/v1/pool -Headers @{ Authorization = "Bearer $k" }
```

## 4. 和 DSH 一起用

两边可以同时开：网关只读账号池的元数据与凭据，DSH 那边照常在自己进程里用池。
唯一的共享点是 `~/.dsh/doubao-credentials-browser.dpapi`——那是「当前使用账号」的落盘副本，
两边切号都会改它，所以**一边切号，另一边下一次请求才会跟上**（网关每次请求都重新解封，
DSH 侧靠 `invalidateCredentialCache`）。

## 5. 已知边界

- **只在 Windows x64 能跑**：凭据用 DPAPI 密封，换平台解不开。
- **豆包不回 token 数**：`usage` 里三个计数都是 0。ZCode 的用量统计因此不准，这是上游的限制。
- **工具调用靠文本围栏**：豆包没有原生 function calling，我们让模型把调用写成
  ` ```doubao-tool ` 围栏再解析出来。模型要是懒得按格式来、直接自然语言回答，这一轮就没有
  工具调用——和 DSH 里的行为完全一致。
- **内容审核在豆包服务端**：网关不绕过，也绕不过；被拦会以 502 或流里的一行
  `[网关错误] 豆包内容审核拦截了这条消息…` 返回。
- 网关监听 `127.0.0.1`，不要改成 `0.0.0.0` 暴露到局域网——它没有限流，key 泄露就等于把账号池送出去。
