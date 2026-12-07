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
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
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

  async function handleModels(res) {
    const catalog = await catalogOf();
    json(res, 200, {
      object: "list",
      data: catalog.map((model) => ({
        id: model.id,
        object: "model",
        created: Math.floor(Date.now() / 1000),
        owned_by: "doubao-pool",
        name: model.name,
        provider: PROVIDER_NAME,
      })),
    });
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
    const model = typeof body.model === "string" && body.model !== "" ? body.model : "0";
    const stream = body.stream === true;
    const { system, messages } = toDshMessages(body.messages);
    const tools = dshToolsOf(body.tools ?? body.functions);
    const reasoningEffort = reasoningLevelOf(body.reasoning_effort);
    const controller = new AbortController();
    req.on("close", () => controller.abort());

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
        const message = error?.message ?? String(error);
        log(`对话失败：${message}`);
        json(res, 502, { error: { type: "upstream_error", message } });
        return;
      }
      json(res, 200, collect(model, chunks));
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const id = newId();
    const created = Math.floor(Date.now() / 1000);
    const send = (payload) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const frame = (delta, finishReason = null) => ({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });

    send(frame({ role: "assistant", content: "" }));
    try {
      for await (const chunk of adapter.stream(generateOptions)) {
        if (chunk.type === "text-delta" && chunk.text !== "") send(frame({ content: chunk.text }));
        else if (chunk.type === "reasoning-delta" && chunk.text !== "") send(frame({ reasoning_content: chunk.text }));
        else if (chunk.type === "tool-call-delta") {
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
          const reason = chunk.reason?.kind === "tool-calls" ? "tool_calls" : "stop";
          send(frame({}, reason));
        }
      }
    } catch (error) {
      const message = error?.message ?? String(error);
      log(`流式中断：${message}`);
      if (!res.writableEnded) send(frame({ content: `\n\n[网关错误] ${message}` }, "stop"));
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
