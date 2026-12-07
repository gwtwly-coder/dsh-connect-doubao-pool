/**
 * 会话续传的身份边界。
 *
 * 背景：豆包每轮都要「接着上一个对话」才能省掉重发全文（也才不容易被审核盯上），
 * 而我们只拿「第一条 user 消息」当键。于是两个都以「你好」开头的会话会撞键——
 * 用户那边看到的是：新开一个会话，模型张嘴就说上一个会话的事（实测出现过模型
 * 回「继续 model-gateway 项目的工作…」）。
 *
 * 这里锁住三条：
 *   1. 前缀不一致 → 不续传；
 *   2. 续传成功后，同键下更短的旧记录要被清掉（否则下一个「你好」又会命中它）；
 *   3. 消息数没有增长 → 不续传。
 */
import { __testing, planPrompt, sessionKeyOf } from "../lib/provider/adapter.js";

let failed = 0;
function check(ok, label) {
	console.log(`${ok ? "  ok" : "FAIL"}  ${label}`);
	if (!ok) failed += 1;
}

const { recordFor, rememberConversation, conversations } = __testing;

function text(value) {
	return [{ type: "text", text: value }];
}
function user(value) {
	return { role: "user", content: text(value) };
}
function assistant(value) {
	return { role: "assistant", content: text(value) };
}

conversations.clear();

const first = [user("你好")];
const key = sessionKeyOf(first);

// —— 1. 首轮：没有记录，必须新建 ——
let plan = planPrompt(first, "sys", recordFor(key, first));
check(plan.canContinue === false, "首轮不续传");
rememberConversation(key, plan, { conversationId: "conv-A" });

// —— 2. 同一会话的第二轮：前缀一致，应该续传 ——
const second = [user("你好"), assistant("你好！"), user("我叫小明")];
plan = planPrompt(second, "sys", recordFor(key, second));
check(plan.canContinue === true && plan.conversationId === "conv-A", "同会话第二轮续传");
check(plan.messages.length === 2, "只发增量（2 条：上一轮回答 + 这轮问题）");
rememberConversation(key, plan, { conversationId: "conv-A" });

// —— 3. 记录收敛：短记录必须被清掉，只剩最新那条 ——
const records = conversations.get(key) ?? [];
check(records.length === 1 && records[0].messageCount === 3, "续传后短记录被清掉，只剩长度 3 那条");

// —— 4. 另一个会话，开头同样是「你好」，但正文不同 ——
const other = [user("你好"), assistant("你好！有什么可以帮你的吗？"), user("我叫什么名字？")];
plan = planPrompt(other, "sys", recordFor(key, other));
check(plan.canContinue === false, "首条相同但正文不同的新会话不续传");
check(sessionKeyOf(first) === sessionKeyOf(other), "两者首条消息键相同（正是要防的场景）");

// —— 5. 同样的 transcript 再来一次（消息数没长）：不续传 ——
plan = planPrompt(second, "sys", recordFor(key, second));
check(plan.canContinue === false, "同样的 transcript 不重复续传");

// —— 6. 换号会清空 ——
const { resetConversations } = await import("../lib/provider/adapter.js");
resetConversations();
check(conversations.size === 0, "resetConversations 清空");

console.log(failed === 0 ? "\nSESSION OK" : `\nSESSION FAILED (${failed})`);
process.exitCode = failed === 0 ? 0 : 1;
