# dsh-connect-doubao-pool · 豆包多账号

[![market](https://img.shields.io/badge/dsh%20market-listed-2f6bff)](https://awesome-dsh-plugin.com/p/gwtwly-coder/dsh-connect-doubao-pool/)
[![platform](https://img.shields.io/badge/platform-Windows%20x64-0078d4)](#)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![dsh](https://img.shields.io/badge/dsh-%E2%89%A50.2.0-6f42c1)](#)

给 DeepSeek Harness 一个**自带豆包工作 provider**（`doubao-pool`，显示「豆包工作（多账号）」）+ **账号池**：扫码收纳多个豆包账号，逐号检测可用性与额度，一键切换当前使用的那一个，额度用尽自动换号。

- 设置 → 豆包多账号：账号池主界面（模型勾选也在里面）
- 模型选择器里会多出「豆包工作（多账号）」分组，不需要装豆包插件
- 平台：Windows（凭据用 DPAPI 当前用户加密）

## 30 秒上手

1. **装**。DSH → 设置 → 内置插件 → 添加插件，贴进去：

   ```
   https://github.com/gwtwly-coder/dsh-connect-doubao-pool
   ```

   或者市场里点安装：[awesome-dsh-plugin.com](https://awesome-dsh-plugin.com/p/gwtwly-coder/dsh-connect-doubao-pool/)。装完刷新窗口。

2. **加号**。设置 → 豆包多账号 → 「扫码添加账号」，弹出的浏览器里扫一次码；回来点「重新检测全部」，这一行会显示打码手机号和剩余额度。

3. **用**。模型选择器里选「豆包工作（多账号）」下的任意模型。输入框右侧会出现 `豆包工作 · 额度`，点开可以切号。

## 它做什么

| 能力 | 说明 |
|---|---|
| 账号池 | 多个豆包网页端账号并存，每号一份 DPAPI 加密凭据 |
| 逐号检测 | 并行探活 + 取额度，显示打码手机号、剩余额度、重置倒计时 |
| 切号 | 只影响后续请求；正在跑的会话不会被切断 |
| 额度用尽换号 | 401/402/403/429/5xx 自动换到下一个可用号，同会话 10 分钟内最多 3 次 |
| 自带 provider | 注册 `doubao-pool`，豆包插件装不装都能对话 |
| 第三方模型 | 读取账号可用的完整模型菜单（含 `person-*` 第三方模型与倍率） |
| 输入框读数 | 照 WorkBuddy 的位置与样式，点开是逐号面板 |
| 导入导出 | 导出的是 DPAPI 密封字节，换机器解不开（这是特性，不是 bug） |
| OpenAI 网关 | `doubao-gateway` 把账号池暴露成 `http://127.0.0.1:8788/v1`，ZCode / Cursor / Cline 这类只认 OpenAI 协议的客户端填 baseUrl + key 就能用 |

## 在 ZCode 里用

ZCode 只认 OpenAI Chat Completions，所以带了一个不依赖 DSH 的网关：

```powershell
node bin\doubao-gateway.mjs                       # 起网关，打印 baseUrl + key
node bin\zcode-apply.mjs --dry-run                # 看要往 ZCode 配置里写什么
node bin\zcode-apply.mjs                          # 写进去（先关掉 ZCode，否则退出时会被覆盖）
powershell -File bin\gateway.ps1 start            # 之后要常驻就用这个，后台跑
```

ZCode 里就会出现供应商「豆包工作（多账号）」，模型列表就是我们池子里启用的那些。
完整说明见 [docs/ZCODE.md](docs/ZCODE.md)。

## 界面

设置 → 豆包多账号（蓝底豆图标）：

![账号池](assets/screenshots/2-account-pool.png)

模型选择器里多一组「豆包工作（多账号）」，第三方模型带倍率徽章：

![模型选择器](assets/screenshots/3-models.png)

输入框右侧的额度读数，点开是逐号面板（切号、刷新、跳设置）：

![额度面板](assets/screenshots/4-quota-panel.png)

## 目录结构

```
index.js                 host 侧：账号池、DPAPI、自有 provider 注册、四条 JSON 路由
client.js                客户端：settings.section 页面 + 导航图标 + 输入框额度读数
lib/doubao-core.js       豆包网页协议（来自 dsh-connect-doubao，MIT）
lib/protocol/index.js    把协议层导出成可读名字
lib/provider/adapter.js  自研 dsh-llm adapter：豆包 SSE → StreamChunk
lib/model-menu.js        模型菜单（含第三方模型与倍率）
lib/gateway/server.js    OpenAI 兼容网关（给 ZCode / Cursor / Cline 用）
bin/doubao-gateway.mjs   网关 CLI：生成 key、起服务、打印配置片段
bin/zcode-apply.mjs      把网关写进 ZCode 的 provider_config.json
bin/gateway.ps1          网关启停脚本（start/stop/status/restart）
lib/NOTICE.md            第三方来源与许可
cordis.patch.yml         bundle 注册
docs/DETAIL.md           插件详情页正文
docs/preview.svg         详情页预览图
locale/{zh,en}.json      本地化标题与描述
test/smoke-client.mjs    客户端离线冒烟
test/protocol.test.mjs   工具围栏解析单测（不联网）
test/stream.test.mjs     真实对话冒烟：用池里的号跑一次豆包（联网）
LICENSE                  MIT（本项目）
```

## 安装

DSH → 设置 → 内置插件 → 添加插件，把下面这行贴进输入框，点安装，然后刷新窗口：

```
https://github.com/gwtwly-coder/dsh-connect-doubao-pool
```

装完不用配任何东西（本插件没有构建脚本，pnpm 不会拦 prepare），也没有 npm 之外的运行时依赖。
本地开发时改用绝对路径安装：

```
plugin_manager { action: "install_bundle", target: "D:\\projects\\豆包多账号插件" }
```

用 `application` 字段确认已生效（应为 `"applied"`），然后刷新前端。改过 host 代码后要
`plugin_manager { action: "set_plugin", target: "include:dsh-connect-doubao-pool", enabled: false }`
再 `true` 才会载入新代码；只改 `client.js` 的话刷新页面就够。

## 自检

```
node test/protocol.test.mjs      # 不联网
node test/smoke-client.mjs       # 不联网
node test/stream.test.mjs "你好"  # 联网，用池里的当前账号真跑一次
curl http://127.0.0.1:<port>/plugins/doubao-pool/debug
```

## 安全

四条 JSON 路由（`/plugins/doubao-pool/{state,models,debug}` 与 `POST /action`）先走宿主的
`connection.requestRejection()`——与宿主自己的 `/api` 同一套栅栏与 `dsh-auth-` 会话令牌，
未通过即 401/403；通过后再叠加 loopback Host/Origin 校验，写操作额外要求
`x-dsh-doubao-pool-write` 头。

豆包凭据用 Windows DPAPI（CurrentUser 作用域）加密落在 `%USERPROFILE%\.dsh\`，仅当前
Windows 用户可以解开。

## 许可

MIT。`lib/doubao-core.js` 逐字节来自 `dsh-connect-doubao@0.8.3`（MIT），详见 [lib/NOTICE.md](lib/NOTICE.md)。
