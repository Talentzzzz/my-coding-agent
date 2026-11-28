// 模型端口的归一文件（spec：模型端口与 context 包收敛；票 01：端口统一——ModelPort 吸收
// ChatTransport）：与存储端口 agent-repository.ts 并排、同级的第二份端口声明。名字是 ModelPort
// 不是 ModelRepository——它不仓储任何东西；也不设 ports 包（ADR-0034/0036 的纪律不变）：端口归一
// 按外界分两份，盘一个、模型一个（ADR-0036 的注记）。「子包调模型」从此是一条机器检查的正路：
// check-layering 的 R2 合法住址清单收这份文件，子包 import 它与 import 根 types.ts 同一性质。
//
// 「只收值」是 ADR-0050 精神的延续：`model` 是 {@link Model} 纯记录——config 决定的字段加上档位，
// 不持传输引用、没有 stream 方法；`context` 是消息 + 开头 system 消息 + 工具声明。端口不解析设置
// （ADR-0013）：调用方在用到端口的那一行从目录现查配置行、从设置现取档位，「用哪个模型」是编排层
// 解析成值递入的设置事实。实现住 infra（票 02：机械半搬 infra，`createModelPort()` 与
// AgentFileStore 同构）——domain 只声明端口，组合根构造注入，端口面与消费者不动。
import type { Context, Model, ModelPortRequestOptions } from "./model-wire.ts";
import type { AssistantMessageEventStream } from "./model-wire.ts";

// 窄选项族的定义随词汇半住 model-wire.ts；端口契约是它的唯一消费者，经这里递名字。
export type { ModelPortRequestOptions };

/**
 * domain 对模型的端口：兄弟端口，不挂在 {@link AgentRepository} 上（决策记录见 spec Further Notes
 * ——AgentRepository 的接口文档是承重墙，塞进 HTTP 会让每个读接口的人问「为什么文件仓储会发请求」
 * ；模型不是第五个存储域）。
 *
 * 语义契约（唯一正路、流式返回——ADR-0052 的「一次性补全、不流式」被本契约显式取代，取代注记由
 * 票 03 落 ADR；流式是产品事实：引擎的重试泵骑在流上、UI 的逐字渲染消费事件流，砍流式就是砍产品）：
 *
 * - **流式返回**：返回 {@link AssistantMessageEventStream}，事件协议（start / partial /
 *   toolcall_* / done / error）随传输机械逐字节不变。「收干事件流、只取终局消息」降为消费方自己的
 *   用法——摘要调用方 `await stream.result()`。
 * - **取消经 signal**：abort 折成 `stopReason: "aborted"` 的终局消息——与引擎同一出口，端口不发明
 *   第二种失败形状。
 * - **无重试循环**：一次请求就是一次尝试；失败以 `stopReason: "error"` 的终局消息作答（或同步抛出，
 *   若实现在装配期就拒绝），重试策略归引擎、不归端口。
 * - **流契约**：`request` 在缺认证时可同步抛出；一旦流被返回，请求/模型/运行时失败编码进那个流。
 *   错误终止必须产生一个 stopReason 为 "error" 或 "aborted" 并带 errorMessage 的 AssistantMessage，
 *   经流协议发出。
 */
export interface ModelPort {
	/** 发出一次请求，返回事件流。引擎泵事件、摘要收干——消费方各取所需。 */
	request(model: Model, context: Context, modelPortRequestOptions?: ModelPortRequestOptions): AssistantMessageEventStream;
}
