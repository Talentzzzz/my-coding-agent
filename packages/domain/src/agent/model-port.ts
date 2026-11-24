// 模型端口的归一文件（spec：模型端口与 context 包收敛，Implementation Decision 2）：与存储端口
// agent-repository.ts 并排、同级的第二份端口声明。名字是 ModelPort 不是 ModelRepository——它不
// 仓储任何东西；也不设 ports 包（ADR-0034/0036 的纪律不变）：端口归一按外界分两份，盘一个、模型
// 一个（ADR-0036 的注记）。「子包调模型」从此是一条机器检查的正路：check-layering 的 R2 合法住址
// 清单收这份文件，子包 import 它与 import 根 types.ts 同一性质。
//
// 「只收值」是 ADR-0050 精神的延续：请求不收 `Model` 对象、不收 `ChatTransport`——调用方在用到
// 端口的那一行从目录现查配置行、从设置现取档位，端口不解析设置（ADR-0013）。「用哪个模型」是编排
// 层解析成值递入的设置事实。实现与缺省住 llm 包的 {@link modelPortOf} 工厂（实现半仍住 domain 的
// 现状延续；llm 拆分落地后工厂随实现半搬 infra，端口面与消费者不动）。
import type { AssistantMessage, ModelConfig, ThinkingLevel } from "./types.ts";

/**
 * 一次补全的请求：只有值，没有对象。
 *
 * 字段就是编排层在调用点手里现成的那些设置事实——与 {@link Summarize} 曾收的形状同族，加上模型
 * 行与档位。窄端口：未来的第二个消费者出现再扩，不预置 tools/stream。
 */
export interface ModelRequest {
	/** 模型配置行（`models.json` 的一行）：端点、密钥与模型自己的事实。 */
	model: ModelConfig;
	/** 请求被要求的思考强度；缺席即「不要思考」（与 `off` 是同一个请求，ADR-0013 的档位纪律）。 */
	thinkingLevel?: ThinkingLevel;
	/** system prompt 正文；空串或缺席即不带。 */
	systemPrompt?: string;
	/** user prompt 正文：这一次请求唯一的一条消息。 */
	prompt: string;
	/** 本次请求允许的最大输出 token 数。 */
	maxTokens: number;
	/** 取消点。abort 不抛出，由实现折成 `stopReason: "aborted"` 的终局消息。 */
	signal?: AbortSignal;
}

/**
 * domain 对模型的端口：兄弟端口，不挂在 {@link AgentRepository} 上（决策记录见 spec Further Notes
 * ——AgentRepository 的接口文档是承重墙，塞进 HTTP 会让每个读接口的人问「为什么文件仓储会发请求」
 * ；模型不是第五个存储域）。
 *
 * 语义契约（一次性补全）：
 *
 * - **不流式**：内部收干事件流、只回终局消息——调用方拿到的是完整的 {@link AssistantMessage}，
 *   看不到 partial。
 * - **无工具声明**：请求不带 `tools`，模型不会发起工具调用。
 * - **无重试循环**：一次请求就是一次尝试；失败以 `stopReason: "error"` 的终局消息作答（或抛出，
 *   若传输层在装配期就拒绝），重试策略归引擎、不归端口。
 * - **`cacheRetention: "none"` 固定在实现内**：一次性的补全不会再发第二次，为它付缓存的费用买
 *   不到任何东西；调用方无从选择。
 * - **取消经 signal**：abort 照旧折成 `stopReason: "aborted"` 的终局消息——与引擎同一出口，
 *   端口不发明第二种失败形状。
 */
export interface ModelPort {
	/** 一次性补全：发出请求，等终局消息。 */
	complete(request: ModelRequest): Promise<AssistantMessage>;
}
