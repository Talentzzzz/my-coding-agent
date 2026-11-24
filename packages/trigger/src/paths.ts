// 新会话的落点：在写入任何东西之前解析并检查目录。
//
// 自 `SessionHub` 的 birth 辅助迁来（ADR-0046），因为唯一的调用者就是出生端点与它自己的第一轮
// 校验；hub 退场后没有必要让「目录存在且是目录」这条政策继续署在一个门面名下。
import { mkdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Agent } from "@my-agent/domain";

/**
 * 解析并检查一个目录，拒绝时不带任何 status。
 *
 * 检查刻意只有"存在且是目录"。更窄的任何东西——已知目录列表之类——都会封死在进程从未工作过的
 * 目录里创建第一个会话的唯一正道，而那恰恰是新目录挣得自己在侧栏中的位置的方式。
 *
 * 导出是因为拒绝应得的 status 由 controller 决定，不是这里的：controller 自己跑这个检查，坏路径
 * 可以被答成 400；{@link workDirAbsPathForCreate} 再跑一遍，让任何内部调用者都无法绕过检查写入会话。
 */
export async function workDirAbsPathOrThrow(workDirInput: string): Promise<string> {
	const absRoot = resolve(workDirInput);
	let stats;
	try {
		stats = await stat(absRoot);
	} catch {
		throw new Error(`No such directory: ${absRoot}`);
	}
	if (!stats.isDirectory()) throw new Error(`Not a directory: ${absRoot}`);
	return absRoot;
}

/**
 * 新会话将要在其中运行的目录，本机已有其会话时重建。
 *
 * 用户可以在本进程背后重命名或删除项目文件夹。它的会话记录留在存储里，组仍在列表上、选择器仍能
 * 指向它——此时诚实的做法是把目录放回来、空的，因为用户的东西从来没有一样是归我们保管的。本机
 * 没有会话的路径仍然拒绝：选择器里的一个拼写错误不得变成一个没人要求的文件夹。
 */
export async function workDirAbsPathForCreate(agent: Agent, workDirInput: string): Promise<string> {
	const absRoot = resolve(workDirInput);
	try {
		return await workDirAbsPathOrThrow(absRoot);
	} catch (error) {
		if (!(await agent.hasSessionsFor(absRoot))) throw error;
		await mkdir(absRoot, { recursive: true });
		return absRoot;
	}
}
