# 04：code-review 修复——文档收账、字节上限、恒真断言与两处重复

Status: ready-for-agent
Blocked by: 02（01–03 已全部合入集成分支）

两张轴（Standards / Spec）的发现，按「必须修」与「判断项里值得修」分开。**除第 5 条外不改任何行为**；
所有既有断言必须保持绿。

## 必须修

1. **README「验证一次构建」清单漏了新的 smoke**（`README.md` 约 :134–150）：加一行
   `node scripts/smoke-instructions-nested.ts`，一句话说明它断言什么（cwd 之下的项目指示按需进对话、
   不重复、压缩/分支后的重读）。
2. **ADR 0101 的状态行与 `docs/adr/README.md` 的清单行还停在「落地随 01 / 02」**：01/02/03 都已合入，
   改成已落地（`npm run check` 与 `smoke-instructions-nested` / `smoke-ledger-view` 的证据可以点名），
   README 那一行同步。别改 ADR 的正文论证。
3. **`AGENTS.md` 的 `project instructions` 术语条只说了启动集**：补一句第二条通路（`cwd` 之下按需、
   账本行、`instruction_loaded`），与 `CONTEXT.md` 的 `nested instructions` 条一致。
4. **`spec.md` 与实现的字面冲突**：spec 约 :114 说「infra 不认识这个标签」，而 `projectView` 用
   `nestedInstructionOf` 识别懒加载消息（共享谓词，住在 domain 的根 types.ts）。把 spec 那一句改精确：
   infra 不解释外框的语义、原样把 `text` 变成一条消息；识别靠 domain 导出的谓词。只动这一句，别扩写。
5. **infra 的字节上限咬在 40,000 字符政策之前**（`agent-repository.ts` 的
   `MAX_PROJECT_INSTRUCTION_BYTES = 64 * 1024` 被 `collectBelow` 沿用）：一份 25,000 字的 CJK 指示
   （UTF-8 75,000 字节）今天被**静默跳过**，而按 ADR-0101 它该整份进来；一份 45,000 字的该截断加指路句。
   给 `collectBelow` 一个自己的读上限（`MAX_NESTED_INSTRUCTION_BYTES`，取值要让 40,000 字符成为真正的
   约束：`4 * 40_000` 或 1 MiB，注释写清为什么），超过它的病理文件才静默跳过；`collect` 的 64 KiB 政策
   不动。在 `smoke-instructions-nested.ts` 的「超大文件」一节补两条断言：
   - 一份 25,000 个 CJK 字符（约 75 KB 字节、不足 40,000 字符）的 `CLAUDE.md`：**整份**进来、没有指路句；
   - 一份 45,000 个宽字符（> 40,000 字符）的：截断到 40,000 字符 + 指路句，尾部标记不出现。

## 判断项里值得修（都小）

6. **恒真的自检**（`agent.ts` 的 `loadNestedInstructions` 末尾）：赋值之后比对同一个表达式永远是 true，
   删掉那次比较，保留赋值与注释（真正的对账点是下一次 `prepareRequest` 的同一条断言）。
7. **smoke 自己重写了一遍谓词**（`scripts/smoke-instructions-nested.ts` 的 `isNestedReminder`）：改用
   domain 导出的 `nestedInstructionOf`（它少一个 `id === undefined` 判据，测试比实现松）。
8. **重复的外框拼装**（`instructions/manager.ts` 的 `section` 与 `nestedSection`）：把
   `<system-reminder>` + 两句英文 + 标题抽成一个私有函数，两个方法各自只给标题与正文；正文只装一份与
   装多份的差别不能丢。
9. **`collect` 与 `collectBelow` 的内层逐目录循环逐字相同**（stat → 上限 → read → trim）：抽成一个私有
   方法（目录 → `ProjectInstructionFile[]`），两处都调它。

## 不修（记录判断即可）

- win32 上把去重键折成小写（`dedupeKeyOf`）：与 infra 的 `absPathKey` 同口径，两个拼法指向同一份文件
  时本来就该算一份——保持现状，最多在票面记一句。
- 非持久会话那条断言直接驱动 `SessionManager.recordInstructionLoaded` 的不落盘分支：引擎入口只按 id
  从盘上开会话，没有内存会话的运行接缝。可以花十分钟试一次 `openAgent({ session: inMemorySession(cwd) })`
  + `agent.prompt(id, …)` 能否跑起来；跑得起来就把那条断言抬成真运行，跑不起来就保持现状并在票面写明
  原因（不要为它改生产代码）。

## 验收

- `npm run check` 绿。
- `node scripts/smoke-instructions-nested.ts` 绿，且含第 5 条新增的两条断言（CJK 整份 / 45k 截断）。
- `node scripts/smoke-ledger-view.ts`、`smoke-tools`、`smoke-prompt-content`、`smoke-session`、`smoke-branch`、
  `smoke-replay`、`smoke-resume`、`smoke-frame`、`smoke-mux-client` 绿。
- `smoke-projection` 在基线就是红的，不要为它改代码。
- 收尾合并集成分支 tip，并在票面 `## Comments` 记录（含未修项的判断）。

## Comments
