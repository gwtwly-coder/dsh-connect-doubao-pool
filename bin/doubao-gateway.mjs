#!/usr/bin/env node
/**
 * 豆包账号池 · OpenAI 兼容网关
 *
 * 用法：
 *   node bin/doubao-gateway.mjs                # 起网关（默认 127.0.0.1:8788）
 *   node bin/doubao-gateway.mjs --port 9000
 *   node bin/doubao-gateway.mjs --print-config # 只打印配置文件片段，不起服务
 *   node bin/doubao-gateway.mjs --key xxxxxxx  # 用指定的 key（不写回配置文件）
 *
 * 它做什么：把本插件的豆包账号池（含切号、额度、会话续传、工具调用）包成一个
 * OpenAI Chat Completions 端点，ZCode / Cursor / Cline / Dify 这类只认 OpenAI 协议
 * 的客户端填上 baseUrl + key 就能直接用。
 *
 * key 存在 `~/.dsh/doubao-pool.gateway.json`（mode 600），第一次运行自动生成。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import * as pool from "../index.js";
import { createGatewayServer } from "../lib/gateway/server.js";

const DEFAULT_PORT = 8788;
const DEFAULT_HOST = "127.0.0.1";

function keyFilePath() {
	return process.env.DOUBAO_POOL_GATEWAY_CONFIG ?? join(homedir(), ".dsh", "doubao-pool.gateway.json");
}

function readConfig() {
	const file = keyFilePath();
	if (!existsSync(file)) return {};
	try {
		return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) ?? {};
	} catch {
		return {};
	}
}

function writeConfig(config) {
	const file = keyFilePath();
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

function parseArgs(argv) {
	const args = { port: void 0, key: void 0, printConfig: false, help: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--print-config") args.printConfig = true;
		else if (arg === "--help" || arg === "-h") args.help = true;
		else if (arg === "--port") args.port = Number.parseInt(argv[++i] ?? "", 10);
		else if (arg.startsWith("--port=")) args.port = Number.parseInt(arg.slice(7), 10);
		else if (arg === "--key") args.key = argv[++i];
		else if (arg.startsWith("--key=")) args.key = arg.slice(6);
	}
	if (Number.isNaN(args.port)) args.port = void 0;
	return args;
}

const HELP = `豆包账号池网关

  node bin/doubao-gateway.mjs [--port 8788] [--key <key>] [--print-config]

  --port          监听端口（默认 8788，0 = 随机）
  --key           临时指定 key（不写回配置文件）
  --print-config  只打印 OpenAI 兼容客户端要填的字段，不起服务
  --help          这条帮助

  key 存在 ${keyFilePath()}，第一次运行自动生成。`;

const args = parseArgs(process.argv.slice(2));
if (args.help) {
	console.log(HELP);
	process.exit(0);
}

const saved = readConfig();
let key = args.key ?? (typeof saved.key === "string" && saved.key.length >= 8 ? saved.key : void 0);
if (key === void 0) {
	key = randomBytes(24).toString("base64url");
	saved.key = key;
	writeConfig(saved);
	console.log(`已生成网关 key 并写入 ${keyFilePath()}`);
}
const port = args.port ?? (Number.isInteger(saved.port) ? saved.port : DEFAULT_PORT);
const baseUrl = `http://${DEFAULT_HOST}:${port}/v1`;

function zcodeSnippet() {
	return {
		providerConfigRules: {
			providerRules: [
				{
					providerId: "doubao-pool",
					providerName: "豆包工作（多账号）",
					enabled: true,
					config: {
						group: "standard-personal",
						access: { type: "api-key", apiKey: key },
						api: { type: "openai-chat-completions", baseUrl },
						personalModelIds: [],
						modelOrder: [],
					},
				},
			],
		},
		note: "把 providerRules 里这一项并入 ~/.zcode/v2/provider_config.json 的 config.providerConfigRules.providerRules，再把 providerId 加进 config.providerOrder，最后给每个模型补 modelConfigRules.providerModelRules（见 docs/ZCODE.md）。",
	};
}

if (args.printConfig) {
	console.log(JSON.stringify({ baseUrl, apiKey: key, zcode: zcodeSnippet() }, null, 2));
	process.exit(0);
}

const gateway = createGatewayServer({
	port,
	key,
	resolveCredentials: () => pool.resolvePoolCredentials(),
	rotateCredentials: (error) => pool.rotatePoolCredentials(error),
	models: () => pool.poolCatalog(),
	enabledModelIds: () => pool.poolEnabledModelIds(),
	poolState: () => pool.poolStateView(),
	poolAction: (action, payload) => pool.poolRunAction(action, payload),
	log: (message) => console.warn(`[doubao-gateway] ${message}`),
});

let closing = false;
async function shutdown(signal) {
	if (closing) return;
	closing = true;
	console.log(`\n收到 ${signal}，关网关…`);
	try {
		await gateway.close();
	} finally {
		process.exit(0);
	}
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
	const address = await gateway.listen(port);
	const actual = `http://${address.host}:${address.port}/v1`;
	console.log(`豆包账号池网关已启动：${actual}`);
	console.log(`  key：${key}`);
	console.log(`  模型清单：${actual}/models`);
	console.log(`  账号池：${actual}/pool   （GET 看状态，POST /pool/action 做切号、测号）`);
	console.log(`  健康检查：http://${address.host}:${address.port}/health`);
	console.log("");
	console.log("把这个填进 ZCode 的「添加供应商 → OpenAI 兼容」：");
	console.log(`  Base URL: ${actual}`);
	console.log(`  API Key : ${key}`);
	console.log("");
	console.log("或者跑 `node bin/doubao-gateway.mjs --print-config` 拿现成的配置片段。");
} catch (error) {
	console.error(`网关起不来：${error?.message ?? error}`);
	process.exit(1);
}
