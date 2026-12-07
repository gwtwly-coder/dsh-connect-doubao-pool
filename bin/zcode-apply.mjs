#!/usr/bin/env node
/**
 * 把豆包账号池写进 ZCode 的供应商配置。
 *
 * 做什么：改 `~/.zcode/v2/provider_config.json`，加一个 `doubao-pool` 供应商
 * （OpenAI 兼容，指向本地网关）、把它放进 `providerOrder`、给每个启用的模型补
 * 一条 modelConfigRules。改之前先备份，重复跑是幂等的（同样的先删后加）。
 *
 * 用法（先关掉 ZCode，否则它退出时会把自己的内存状态写回去，等于白改）：
 *   node bin/zcode-apply.mjs                 # 写进 %USERPROFILE%\.zcode\v2\provider_config.json
 *   node bin/zcode-apply.mjs --dry-run       # 只看会写什么
 *   node bin/zcode-apply.mjs --remove        # 把 doubao-pool 从配置里摘掉
 *   node bin/zcode-apply.mjs --config <路径>  # 指定别的 provider_config.json
 */
import { existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import * as pool from "../index.js";
import { modelAliasOf } from "../lib/gateway/server.js";

const PROVIDER_ID = "doubao-pool";
const PROVIDER_NAME = "豆包工作（多账号）";
const DEFAULT_GATEWAY_PORT = 8788;

function argsOf(argv) {
	const out = { dryRun: false, remove: false, config: void 0 };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--dry-run") out.dryRun = true;
		else if (arg === "--remove") out.remove = true;
		else if (arg === "--config") out.config = argv[++i];
		else if (arg.startsWith("--config=")) out.config = arg.slice(9);
	}
	return out;
}

function zcodeConfigPath() {
	return join(homedir(), ".zcode", "v2", "provider_config.json");
}

function gatewayConfigPath() {
	return process.env.DOUBAO_POOL_GATEWAY_CONFIG ?? join(homedir(), ".dsh", "doubao-pool.gateway.json");
}

function readJson(file) {
	return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function providerRuleOf(key, baseUrl, modelIds) {
	return {
		providerId: PROVIDER_ID,
		providerName: PROVIDER_NAME,
		enabled: true,
		config: {
			group: "standard-personal",
			access: { type: "api-key", apiKey: key },
			api: { type: "openai-chat-completions", baseUrl },
			personalModelIds: modelIds,
			modelOrder: modelIds,
		},
	};
}

function modelRuleOf(modelId, model) {
	const config = {
		enabled: true,
		properties: {
			contextWindow: 128000,
			// 本插件不收图片：豆包那边的图片走另一条链路，这里硬说支持只会让 ZCode 白传。
			inputFormat: { supportsImage: false },
		},
	};
	if (model.reasoning === true) {
		config.optionSpecs = {
			reasoningLevel: {
				values: ["low", "medium", "high"],
				map: '{ "reasoning_effort": reasoningLevel }',
			},
		};
	}
	return { modelId, providerId: PROVIDER_ID, config };
}


const args = argsOf(process.argv.slice(2));
const configPath = args.config ?? zcodeConfigPath();
if (!existsSync(configPath)) {
	console.error(`找不到 ZCode 配置文件：${configPath}`);
	console.error("ZCode 装好并至少启动过一次之后才会有这个文件。");
	process.exit(1);
}

const config = readJson(configPath);
config.config ??= {};
const providerRulesRoot = (config.config.providerConfigRules ??= {});
const providerRules = (providerRulesRoot.providerRules ??= []);
const modelRulesRoot = (config.config.modelConfigRules ??= {});
const modelRules = (modelRulesRoot.providerModelRules ??= []);
const providerOrder = (config.config.providerOrder ??= []);

// 先把自己那一份全删掉：幂等，也让「模型勾选变了」能反映过来。
const keptRules = providerRules.filter((rule) => rule?.providerId !== PROVIDER_ID);
const keptModelRules = modelRules.filter((rule) => rule?.providerId !== PROVIDER_ID);
const keptOrder = providerOrder.filter((id) => id !== PROVIDER_ID);

if (!args.remove) {
	const gatewayFile = gatewayConfigPath();
	if (!existsSync(gatewayFile)) {
		console.error(`找不到网关配置：${gatewayFile}`);
		console.error("先跑一次 `node bin\\doubao-gateway.mjs` 生成 key。");
		process.exit(1);
	}
	const gateway = readJson(gatewayFile);
	const key = typeof gateway.key === "string" ? gateway.key : "";
	if (key.length < 8) {
		console.error(`网关配置里没有可用的 key：${gatewayFile}`);
		process.exit(1);
	}
	const port = Number.isInteger(gateway.port) ? gateway.port : DEFAULT_GATEWAY_PORT;
	const baseUrl = `http://127.0.0.1:${port}/v1`;

	const catalog = await pool.poolCatalog();
	const enabled = pool.poolEnabledModelIds();
	const wanted = new Set(Array.isArray(enabled) ? enabled : catalog.map((model) => model.id));
	// image-gen 是豆包的生图模型：我们在网关里只做文本，塞进 ZCode 只会让人选中之后一脸问号。
	const models = catalog.filter((model) => wanted.has(model.id) && model.id !== "image-gen");
	if (models.length === 0) {
		console.error("模型目录是空的：先在插件的「豆包工作 模型」里勾几个模型。");
		process.exit(1);
	}
	// ZCode 的下拉只印 modelId，所以这里写「豆包 2.1 Pro · 0.65x」这种人读的名字，
	// 网关收到会按同一张表还原成真模型号。
	const aliases = [];
	const rules = [];
	const used = new Set();
	for (const model of models) {
		const base = modelAliasOf(model);
		const alias = used.has(base) ? `${base}（${model.id}）` : base;
		used.add(alias);
		aliases.push(alias);
		rules.push(modelRuleOf(alias, model));
	}

	config.config.providerConfigRules.providerRules = [providerRuleOf(key, baseUrl, aliases), ...keptRules];
	config.config.modelConfigRules.providerModelRules = [...rules, ...keptModelRules];
	// 放在最前面：ZCode 的供应商列表按这个顺序排，第一眼就能看到。
	config.config.providerOrder = [PROVIDER_ID, ...keptOrder];

	console.log(`将写入 ${configPath}`);
	console.log(`  供应商：${PROVIDER_NAME}（${PROVIDER_ID}）→ ${baseUrl}`);
	console.log(`  模型（${aliases.length}）：`);
	for (const alias of aliases) console.log(`    ${alias}`);
} else {
	config.config.providerConfigRules.providerRules = keptRules;
	config.config.modelConfigRules.providerModelRules = keptModelRules;
	config.config.providerOrder = keptOrder;
	console.log(`将把 ${PROVIDER_ID} 从 ${configPath} 里摘掉`);
}

if (args.dryRun) {
	console.log("\n--dry-run：没有写盘。");
	// 不用 process.exit(0)：Node 在 Windows 上带着还没关的 undici 连接退出会触发
	// libuv 断言（退出码变成 0xC0000409），让 CI 和肉眼都以为失败。让事件循环自己排空。
	process.exitCode = 0;
} else {
	const backup = `${configPath}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
	copyFileSync(configPath, backup);
	writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	console.log(`\n已写入。备份：${backup}`);
	console.log("重启 ZCode 才会读到新配置（它启动时把配置读进内存）。");
}
