// 启动器的形状（`Launcher`）自 2026-11-22 类型归拢起住 ./types.ts；这里只留平台解析。
import type { Launcher } from "../types.ts";

/** 平台自己的 shell：Windows 上是 `cmd.exe`，其余平台是 `$SHELL` 或 `/bin/sh`。 */
export function defaultLauncher(): Launcher {
	if (process.platform === "win32") {
		return { file: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c"] };
	}
	return { file: process.env.SHELL ?? "/bin/sh", args: ["-c"] };
}
