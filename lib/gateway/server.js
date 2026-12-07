/**
 * OpenAI 兼容网关：把豆包账号池装成一个 `http://127.0.0.1:PORT/v1` 的模型端点。
 *
 * 为什么要有这一层：DSH 用的是插件内的 adapter 契约，而 ZCode / Cursor / Cline /
 * Dify / LangChain 这类工具只认 OpenAI Chat Completions。把 adapter 包一层 HTTP，
 * 同一套账号池、切号、额度、会话续传、工具围栏解析就都能复用，不用给每个客户端
 * 各写一份。
 *
 * 设计要点：
 * - 只监听回环地址，且必须带 Bearer key（key 落 `~/.dsh/doubao-pool.gateway.json`）。
 * - 流式与非流式都支持；`tools` 走 OpenAI 形状，内部转成豆包围栏约定再解析回来。
 * - 豆包不返回 token usage，这里给 0 而不是编个数字（编了会污染客户端的计费显示）。
 */
import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";

import { createPoolAdapter, PROVIDER_NAME } from "../provider/adapter.js";

const ROUTE_MODELS = "/v1/models";
const ROUTE_CHAT = "/v1/chat/completions";
const ROUTE_POOL = "/v1/pool";
const ROUTE_POOL_ACTION = "/v1/pool/action";
const ROUTE_HEALTH = "/health";

const MAX_BODY_BYTES = 32 * 1024 * 1024;

/** 把 OpenAI 的 content（字符串或分段数组）拍平成文本块。 */
function blocksOf(content) {
  if (typeof content === "string") return content === "" ? [] : [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const part of content) {
    if (part === null || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") blocks.push({ type: "text", text: part.text });
    else if (part.type === "image_url" || part.type === "image") blocks.push({ type: "text", text: "[图片]" });
    else if (part.type === "input_text" && typeof part.text === "string") blocks.push({ type: "text", text: part.text });
  }
  return blocks;
}

function textOf(content) {
  return blocksOf(content)
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/**
 * OpenAI messages → DSH messages + system。
 *
 * 注意 tool 结果必须带 `name`：adapter 的 `buildTurns` 用 `toolResultAsText(name, text)`
 * 给工具结果加标签，缺了 name 模型就不知道这是哪一个工具的返回。
 */
export function toDshMessages(messages) {
  const out = [];
  const systems = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== "object") continue;
    const role = message.role;
    if (role === "system" || role === "developer") {
      const value = textOf(message.content);
      if (value !== "") systems.push(value);
      continue;
    }
    if (role === "tool" || role === "function") {
      const value = textOf(message.content);
      if (value === "") continue;
      out.push({
        role: "tool",
        name: typeof message.name === "string" && message.name !== "" ? message.name : "tool",
        source: { kind: "tool", callId: message.tool_call_id ?? "" },
        content: [{ type: "text", text: value }],
      });
      continue;
    }
    if (role === "assistant") {
      const blocks = [];
      const value = textOf(message.content);
      if (value !== "") blocks.push({ type: "text", text: value });
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const fn = call?.function ?? {};
        blocks.push({
          type: "tool-call",
          id: call?.id ?? `call_${Math.random().toString(36).slice(2, 10)}`,
          name: typeof fn.name === "string" && fn.name !== "" ? fn.name : "tool",
          arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        });
      }
      if (blocks.length > 0) out.push({ role: "assistant", content: blocks });
      continue;
    }
    const blocks = blocksOf(message.content);
    if (blocks.length === 0) continue;
    out.push({ role: role === "user" ? "user" : String(role ?? "user"), content: blocks });
  }
  return { system: systems.join("\n\n"), messages: out };
}

/**
 * 模型在网关里的展示 id：「豆包 2.1 Pro · 0.65x」。
 *
 * ZCode 的模型下拉只印 modelId（`modelConfigRules.properties` 是 strict 的，加不了
 * 显示名字段），所以干脆让 id 本身就是人读得懂的名字。请求回来时按同一张表还原。
 */
export function modelAliasOf(model) {
  const name = typeof model?.name === "string" && model.name !== "" ? model.name : String(model?.id ?? "");
  // 目录里带的是 `rate`（`{text, kind}`），adapter 的 `modelInfoOf` 会把它包成
  // `badge`（`{text:{zh,en}, tone}`）。两个来源都要认，不然在网关里就没倍率了。
  const raw = model?.badge?.text?.zh ?? model?.rate?.text ?? "";
  const badge = typeof raw === "string" ? raw.trim() : "";
  return badge === "" ? name : `${name} · ${badge}`;
}

/**
 * OpenAI `tools` → adapter 认的 `ToolSchema[]`。
 *
 * adapter 的 `openAiToolsOf` 读的是 DSH 形状（`{name, description, parameters}`），
 * 直接喂 OpenAI 的 `{type:"function", function:{…}}` 会被它当非法条目全部丢掉——
 * 表现就是模型说「我没有这个工具」。所以这里先拍平一层。
 */
export function dshToolsOf(tools) {
  const out = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (tool === null || typeof tool !== "object") continue;
    const fn = tool.type === "function" && tool.function !== null && typeof tool.function === "object" ? tool.function : tool;
    if (typeof fn.name !== "string" || fn.name === "") continue;
    out.push({
      name: fn.name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: fn.parameters ?? { type: "object", properties: {} },
    });
  }
  return out;
}

/** OpenAI `reasoning_effort` → 豆包的推理档位。 */
function reasoningLevelOf(value) {
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase();
  if (key === "minimal" || key === "none") return "low";
  if (key === "low") return "low";
  if (key === "medium") return "mid";
  if (key === "high") return "high";
  if (key === "xhigh" || key === "max") return "xhigh";
  return undefined;
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  };
  if (status === 429) {
    // 告诉客户端多久后再试：风控冷却的 message 里带着「约 N 分钟」，解析出来当 retry-after。
    const minutes = Number(/约\s*(\d+)\s*分/.exec(payload?.error?.message ?? "")?.[1]);
    headers["retry-after"] = String((Number.isFinite(minutes) && minutes > 0 ? minutes : 5) * 60);
  }
  res.writeHead(status, headers);
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("请求体超过 32MB"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      // 去掉 UTF-8 BOM：Windows 工具（PowerShell 的 WriteAllText、curl --data-binary @file）
      // 容易把 BOM 一起塞进来，JSON.parse 会因为开头那个 U+FEFF 直接报错。
      const raw = Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "");
      if (raw.trim() === "") return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error(`请求体不是合法 JSON：${error?.message ?? error}`));
      }
    });
    req.on("error", reject);
  });
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function bearerOf(req) {
  const header = req.headers["authorization"];
  if (typeof header !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match === null ? "" : match[1].trim();
}

function newId() {
  return `chatcmpl-${randomBytes(8).toString("hex")}`;
}

/**
 * 起一个网关。
 *
 * @param {object} options
 * @param {number} [options.port] 0 表示随机端口
 * @param {string} options.key 调用方要带的 Bearer key
 * @param {string} [options.host] 默认 127.0.0.1
 * @param {() => Promise<{header:string, pairs:Map<string,string>}>} options.resolveCredentials
 * @param {() => Promise<{header:string, pairs:Map<string,string>}|undefined>} [options.rotateCredentials]
 * @param {() => Promise<Array<{id:string,name:string,badge?:string}>>} [options.models]
 * @param {() => string[]|undefined} [options.enabledModelIds]
 * @param {() => object} [options.poolState] 给 GET /v1/pool 用
 * @param {(action: string, payload: object) => Promise<object>} [options.poolAction] 给 POST /v1/pool/action 用
 * @param {(message: string) => void} [options.log]
 */
export function createGatewayServer(options) {
  if (options === null || typeof options !== "object") throw new Error("createGatewayServer 需要 options");
  const { key } = options;
  if (typeof key !== "string" || key.length < 8) throw new Error("createGatewayServer 需要至少 8 位的 key");
  const host = options.host ?? "127.0.0.1";
  const log = typeof options.log === "function" ? options.log : () => {};

  const adapter = createPoolAdapter({
    resolveCredentials: options.resolveCredentials,
    ...(typeof options.rotateCredentials === "function" ? { rotateCredentials: options.rotateCredentials } : {}),
    ...(typeof options.models === "function" ? { models: options.models } : {}),
    ...(typeof options.enabledModelIds === "function" ? { enabledModelIds: options.enabledModelIds } : {}),
  });

  async function catalogOf() {
    let catalog = [];
    try {
      catalog = (await adapter.listModels("doubao-pool")) ?? [];
    } catch (error) {
      log(`列模型失败：${error?.message ?? error}`);
      catalog = [];
    }
    return catalog;
  }

  /**
   * 给 ZCode 这类客户端用的展示 id。
   *
   * ZCode 的模型下拉只印 `modelId`（它没有「显示名」这个字段，modelConfigRules 的
   * properties 是 strict 的，塞不进去），所以在网关这一侧把 id 起成能读的样子：
   * 「豆包 2.1 Pro · 0.65x」「GLM 5.4 · 新上线 0.80x」。请求回来时按这张表还原成
   * 真正的模型号再发给豆包。
   */
  function aliasTableOf(catalog) {
    const byAlias = new Map();
    const entries = [];
    const used = new Set();
    for (const model of catalog) {
      const base = modelAliasOf(model);
      let alias = base;
      if (used.has(alias)) alias = `${base}（${model.id}）`;
      used.add(alias);
      byAlias.set(alias, model.id);
      byAlias.set(model.id, model.id);
      entries.push({ alias, model });
    }
    return { byAlias, entries };
  }

  async function handleModels(res) {
    const catalog = await catalogOf();
    const { entries } = aliasTableOf(catalog);
    json(res, 200, {
      object: "list",
      data: entries.map(({ alias, model }) => ({
        id: alias,
        object: "model",
        created: Math.floor(Date.now() / 1000),
        owned_by: "doubao-pool",
        name: model.name ?? alias,
        raw_id: model.id,
        provider: PROVIDER_NAME,
      })),
    });
  }

  /**
   * 上游错误 → OpenAI 风格的状态码与错误体。
   *
   * 关键是**分得开**：风控是 429、审核是 400、没额度是 402、登录失效是 401。
   * 全都揉成 502 的话，客户端只能把「等 49 分钟」和「这条内容不能发」当成同一种故障。
   */
  function errorInfoOf(error) {
    const raw = String(error?.message ?? error ?? "上游错误");
    const message = raw.replace(/本次没有向上游发送请求。?/g, "").trim();
    if (/内容审核|content moderation|community_guidelines/i.test(message)) {
      return { status: 400, type: "content_policy_violation", message, code: "content_blocked" };
    }
    if (/风控|冷却|人机验证|验证码|rate.?limit|too many requests/i.test(message)) {
      return { status: 429, type: "rate_limit_error", message, code: "risk_control" };
    }
    if (/402|额度|积分|quota/i.test(message)) {
      return { status: 402, type: "insufficient_quota", message, code: "quota_exceeded" };
    }
    if (/401|unauthor|未登录|登录态|登录已失效/i.test(message)) {
      return { status: 401, type: "authentication_error", message, code: "unauthorized" };
    }
    return { status: 502, type: "upstream_error", message, code: "upstream_error" };
  }

  function sendError(res, error) {
    const info = errorInfoOf(error);
    json(res, info.status, { error: { type: info.type, message: info.message, code: info.code } });
  }

  /** 非流式：把 chunk 收成一条 message。 */
  function collect(model, chunks) {
    let content = "";
    let reasoning = "";
    const calls = [];
    let finish = "stop";
    for (const chunk of chunks) {
      if (chunk.type === "text-delta") content += chunk.text;
      else if (chunk.type === "reasoning-delta") reasoning += chunk.text;
      else if (chunk.type === "tool-call-delta") {
        calls[chunk.index] = {
          id: chunk.id,
          type: "function",
          function: { name: chunk.name, arguments: chunk.argumentsDelta ?? "" },
        };
      } else if (chunk.type === "finish") {
        finish = chunk.reason?.kind === "tool-calls" ? "tool_calls" : "stop";
      }
    }
    const toolCalls = calls.filter((call) => call !== undefined);
    const message = { role: "assistant", content: content === "" ? null : content };
    if (reasoning !== "") message.reasoning_content = reasoning;
    if (toolCalls.length > 0) message.tool_calls = toolCalls;
    return {
      id: newId(),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: toolCalls.length > 0 ? "tool_calls" : finish }],
      // 豆包不回 token 数：给 0 比编一个数字诚实，客户端也不会因此算错钱。
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  }

  async function handleChat(req, res, body) {
    const requested = typeof body.model === "string" && body.model !== "" ? body.model : "0";
    const stream = body.stream === true;
    const { system, messages } = toDshMessages(body.messages);
    const tools = dshToolsOf(body.tools ?? body.functions);
    const reasoningEffort = reasoningLevelOf(body.reasoning_effort);
    const controller = new AbortController();
    req.on("close", () => controller.abort());

    // 客户端发来的是展示 id（「豆包 2.1 Pro · 0.65x」），先还原成真正的模型号。
    // 认不出来就原样透传——用户手写过 "0" 这种也是合法的。
    const catalog = await catalogOf();
    const model = aliasTableOf(catalog).byAlias.get(requested) ?? requested;

    const generateOptions = {
      provider: "doubao-pool",
      model,
      messages,
      ...(system !== "" ? { system } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      signal: controller.signal,
    };

    if (!stream) {
      const chunks = [];
      try {
        for await (const chunk of adapter.stream(generateOptions)) chunks.push(chunk);
      } catch (error) {
        log(`对话失败：${errorInfoOf(error).message}`);
        sendError(res, error);
        return;
      }
      json(res, 200, collect(requested, chunks));
      return;
    }

    // 流式的头不能急着写：上游可能在吐第一个字之前就失败（风控、审核、没额度）。
    // 那时候如果已经发了 200 + SSE，客户端只能把错误当成正文渲染出来——就是
    // ZCode 里那行「[网关错误] …」。所以这里先攒着，等真有内容再开闸。
    const iterator = adapter.stream(generateOptions)[Symbol.asyncIterator]();
    let opened = false;
    let id = newId();
    let created = Math.floor(Date.now() / 1000);
    const send = (payload) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const frame = (delta, finishReason = null) => ({
      id,
      object: "chat.completion.chunk",
      created,
      model: requested,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
    const open = () => {
      if (opened) return;
      opened = true;
      id = newId();
      created = Math.floor(Date.now() / 1000);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      send(frame({ role: "assistant", content: "" }));
    };

    try {
      while (true) {
        const step = await iterator.next();
        if (step.done === true) break;
        const chunk = step.value;
        // block-start / block-end 对客户端没意义，只在第一个有效增量前把头发出去。
        if (chunk.type === "text-delta" && chunk.text !== "") {
          open();
          send(frame({ content: chunk.text }));
        } else if (chunk.type === "reasoning-delta" && chunk.text !== "") {
          open();
          send(frame({ reasoning_content: chunk.text }));
        } else if (chunk.type === "tool-call-delta") {
          open();
          send(
            frame({
              tool_calls: [
                {
                  index: chunk.index,
                  id: chunk.id,
                  type: "function",
                  function: { name: chunk.name, arguments: chunk.argumentsDelta ?? "" },
                },
              ],
            }),
          );
        } else if (chunk.type === "finish") {
          open();
          const reason = chunk.reason?.kind === "tool-calls" ? "tool_calls" : "stop";
          send(frame({}, reason));
        }
      }
      open();
    } catch (error) {
      const info = errorInfoOf(error);
      log(`流式中断：${info.message}`);
      if (opened) {
        // 已经吐过字了：这条流不可能再变成 HTTP 错误，只能用 OpenAI 的流内错误
        // 约定告诉客户端这一轮失败（SDK 会抛异常，而不是把它当正文）。
        send({ error: { type: info.type, message: info.message, code: info.code } });
        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        json(res, info.status, { error: { type: info.type, message: info.message, code: info.code } });
      }
      return;
    }
    res.write("data: [DONE]\n\n");
    res.end();
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const path = url.pathname.replace(/\/+$/, "") || "/";

      if (req.method === "GET" && path === ROUTE_HEALTH) {
        json(res, 200, { ok: true, provider: PROVIDER_NAME });
        return;
      }
      if (!safeEqual(bearerOf(req), key)) {
        json(res, 401, { error: { type: "invalid_api_key", message: "缺少或错误的 Bearer key" } });
        return;
      }
      try {
        if (req.method === "GET" && path === ROUTE_MODELS) {
          await handleModels(res);
          return;
        }
        if (req.method === "POST" && path === ROUTE_CHAT) {
          const body = await readBody(req);
          await handleChat(req, res, body);
          return;
        }
        if (req.method === "GET" && path === ROUTE_POOL) {
          json(res, 200, typeof options.poolState === "function" ? options.poolState() : { ok: true });
          return;
        }
        if (req.method === "POST" && path === ROUTE_POOL_ACTION) {
          if (typeof options.poolAction !== "function") {
            json(res, 501, { error: { type: "not_implemented", message: "这个网关没有挂账号池动作" } });
            return;
          }
          const body = await readBody(req);
          const action = typeof body.action === "string" ? body.action : "";
          if (action === "") {
            json(res, 400, { error: { type: "invalid_request", message: "缺少 action" } });
            return;
          }
          json(res, 200, await options.poolAction(action, body));
          return;
        }
        json(res, 404, { error: { type: "not_found", message: `没有这条路由：${path}` } });
      } catch (error) {
        json(res, 500, { error: { type: "gateway_error", message: error?.message ?? String(error) } });
      }
    })();
  });

  return {
    server,
    /** @param {number} [port] */
    listen(port = options.port ?? 0) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          const address = server.address();
          resolve({ host, port: typeof address === "object" && address !== null ? address.port : port });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export const GATEWAY_ROUTES = { ROUTE_MODELS, ROUTE_CHAT, ROUTE_POOL, ROUTE_POOL_ACTION, ROUTE_HEALTH };
