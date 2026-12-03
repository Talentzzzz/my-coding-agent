# 子目录指示文件什么时候加载：六家编码 agent 的一手调研

调研日期：2026-11-30。方法：全部走代理 `http://127.0.0.1:7890`，用 `curl.exe --proxy … -L` 抓官方文档（Mintlify 页面加 `.md` 后缀取 Markdown 源）与 GitHub `raw.githubusercontent.com` 的源码；GitHub REST API 在调研后期被限流（共享出口 IP，403 rate limit），所以没能钉住 commit SHA——下文源码引用都对应 **2026-11-30 的 `main`**，仓库与文件路径已给出，行号可复核。

本文件回答一个问题：**cwd 的子目录里的 `CLAUDE.md` / `AGENTS.md` / `GEMINI.md`，在什么时刻进上下文？** 以及各家的载体、预算、压缩后的命运。

---

## TL;DR

1. **没有一家在启动时递归扫描整棵树。** Claude Code、Gemini CLI、Cursor、OpenCode 都是「启动只收 cwd 及其祖先（加全局/用户级），子目录的文件在**工具动作**碰到那个路径时才加载」。Codex CLI 与 Copilot 干脆只向上/只取最近一份，不做下探。Gemini 的官方配置文档里还留着「向 cwd 之下扫最多 200 个目录」的描述，但**当前 `main` 的源码已经没有这条路径**了（详见 §3.5），我按源码为准。
2. **Claude Code 的准确答案**（文档明写）：`CLAUDE.md` / `CLAUDE.local.md` 在 `cwd` **之上**的层级「loaded at launch」；**子目录里的那一份「load on demand」——当 Claude 用 Read/Write/Edit（或算作 read 的 `cat` / `head` 之类 Bash 命令）碰该子目录里的另一个文件时，加载一次**（`memory.md`：「Claude Code loads each one once Claude reads, writes, or edits another file in that subdirectory」）。
3. **子目录那一份是「消息历史」，不是系统前缀，所以压缩会把它带走。** Claude Code 文档两处对照得很清楚：项目根的 `CLAUDE.md` 在 `/compact` 后**从磁盘重读并重新注入**；嵌套的那一份「load again on demand」，上下文窗口文档直说它「loads into message history … so compaction summarizes them away」。Gemini 与 OpenCode 是同一族：注入到 tool result / session history，去重表记住「已发过」，压缩或 revert 掉之后才允许再注入。
4. **载体分三种**：①消息历史里的一条注记（Claude Code 的嵌套层、OpenCode）；②**工具结果的尾巴**（Gemini 的 `--- Newly Discovered Project Context ---` 段，这是唯一一家把「指示文件」焊在 `read_file` 返回值上的）；③system prompt 的一段（Gemini 的启动层级、Cursor 的 alwaysApply 规则、本仓库现状之外的老做法）。
5. **只向上的实现有明确的两个**：Codex（`//! We do **not** walk past the project root.`）与 OpenCode 的启动阶段（cwd → home / 项目根）。理由文档里没有写成原则，但两家的共同效果是「每个目录最多一份、顺序固定、启动时一次算完」——可预测、可缓存、预算可封顶。Copilot 更进一步：**最近的 `AGENTS.md` 赢，不合并**。
6. 对本仓库：现状是「根→cwd 祖先链、每目录 5 个文件名、32k 字符、每运行收一次、请求前置重发」——在「向上」这一半已经和 Codex 同形；缺的那一半业界三种做法都有人用，取舍点是**触发点放在哪一层**（工具结果 vs 消息历史 vs 运行前扫描），而不是「扫不扫子树」。

### 对比表

| Agent | 启动时读什么 | 子目录文件何时加载 | 进上下文的载体 | 预算与截断 | 来源 |
| - | - | - | - | - | - |
| **Claude Code** | 管理策略（如 `/etc/claude-code/CLAUDE.md`）→ `~/.claude/CLAUDE.md` → cwd **及祖先**每层的 `CLAUDE.md` / `.claude/CLAUDE.md` / `CLAUDE.local.md`；无 `paths` 的 `.claude/rules/*.md` 同批。仓库里**没有** `CLAUDE.md`（cwd 及以上）时才读 `AGENTS.md` | **按需**：Claude 读 / 写 / 编辑该子目录里的**另一个文件**时加载一次（含算作 read 的 Bash `cat`/`head`）；子目录 `AGENTS.md` 同理，且该目录没有三种 `CLAUDE.md` 时；`paths:` 规则按 glob 命中 | 文档原文「loads into message history」；根级那份是 `<system-reminder>` 首条 user 消息（二手佐证） | 启动加载的文件整份进上下文、> 4 MiB 跳过；**按需加载的文件另有一套每文件上限**：40,000 字符（200K 窗口）/ 200,000 或 150,000 字符（1M 窗口），超了只给开头 + 一句「用 Read 读剩下的」 | [memory](https://code.claude.com/docs/en/memory), [context-window](https://code.claude.com/docs/en/context-window) |
| **OpenAI Codex CLI** | 全局 `~/.codex/AGENTS.override.md`（否则 `AGENTS.md`）+ **项目根 → cwd** 每目录一份（`AGENTS.override.md` → `AGENTS.md` → `project_doc_fallback_filenames`） | **不加载**：不向 cwd 之下走 | instruction chain 折进 prompt（`LoadedAgentsMd`，`UserInstructions`） | `project_doc_max_bytes` 默认 **32 KiB**，全局共享一个预算；超出按前缀截断并产生一条用户可见的 warning | [agents_md.rs](https://github.com/openai/codex/blob/main/codex-rs/core/src/agents_md.rs), [AGENTS.md 指南](https://developers.openai.com/codex/guides/agents-md) |
| **Gemini CLI** | 全局 `~/.gemini/GEMINI.md` + extension 记忆 + 每个 trusted root **向上**到 `.git` 边界（默认 `context.memoryBoundaryMarkers=[".git"]`）的 `GEMINI.md` | **JIT**：`read_file` / `write_file` / `replace` / `list_directory` / `read_many_files` 这类「high-intent」工具访问某路径时，从该路径**向上**走到 git root，把没发过的 `GEMINI.md` 注入这次工具结果 | **tool result 文本尾部**：`\n\n--- Newly Discovered Project Context ---\n…\n--- End Project Context ---`（或非文本结果时追加一个 Part） | 未见明确上限（未确认） | [memoryDiscovery.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/memoryDiscovery.ts), [jit-context.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/tools/jit-context.ts) |
| **Cursor** | 项目根 `AGENTS.md`；`.cursor/rules/**/*.mdc` 里 `alwaysApply: true` 的；User / Team Rules | **按路径生效**：任意子目录的 `AGENTS.md`「automatically applied when working with files in that directory or its children」；`.mdc` 由 `globs` 命中当前上下文文件时附加，或由 agent 读 `description` 自行拉取（Apply Intelligently） | 文档：「rule contents are included at the start of the model context」（nested `AGENTS.md` 的具体载体未写） | 无明确字节预算；`.mdc` 的 `paths` 展开有 1,000 模式 / 4 MiB 预算（Claude Code 侧同形条款）；Cursor 侧未给 | [Cursor Rules](https://cursor.com/docs/context/rules) |
| **OpenCode** | 全局 `~/.config/opencode/AGENTS.md` + 从 cwd **向上**到 home（工作区在 home 外则到项目根）的每份 `AGENTS.md`；目录里没有 `AGENTS.md` 才读 `CLAUDE.md` | **探索时**：「Reading a file or listing a directory loads any `AGENTS.md` files between that target and the workspace」——nearest-first、去重、进 session history | session history 里的 instruction entry（「model-visible history」） | 未给硬上限；有 dedupe 与「不重复注入」策略 | [OpenCode Instructions](https://opencode.ai/docs/rules/) |
| **GitHub Copilot** | 仓库根 `CLAUDE.md` 或 `GEMINI.md`（单文件）、`.github/copilot-instructions.md`、`.github/instructions/*.instructions.md`（按路径匹配） | 任意位置的 `AGENTS.md`：**最近的赢，不合并** | 未在文档层面写明载体 | 未给 | [GitHub Docs](https://docs.github.com/en/copilot/how-tos/configure-custom-instructions/add-repository-instructions) |
| **本仓库（现状）** | 文件系统根 → cwd 祖先链，每目录按 `PROJECT_INSTRUCTION_FILES` 取 5 个名字（`AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `.cursorrules` / `.github/copilot-instructions.md`） | **不加载**（零下探） | 请求的**第一条 user 消息**：`<system-reminder>` + `# Project instructions`；每次请求重新前置 | 总 **32,000 字符**，由近及远截断、预算见底即停；单文件 > 64 KiB 静默跳过 | `packages/infra/src/agent-repository.ts:1528-1543`、`packages/domain/src/agent/instructions/manager.ts:45-118`、[ADR-0096](docs/adr/0096-project-instructions-arrive-as-a-context-message.md) |

---

## 1. Claude Code（Anthropic）

一手来源：<https://code.claude.com/docs/en/memory>（页面 `dateModified` 2026-11-25）、<https://code.claude.com/docs/en/context-window>、<https://code.claude.com/docs/en/hooks>。页面 `<link rel="alternate" type="text/markdown">` 指向 `/docs/en/memory.md`，我抓的是这份 Markdown 源，所以下面引的是正文原句。

### 1.1 层级：四档 scope，启动读「cwd 及以上」

文档把 `CLAUDE.md` 的位置列成一张从宽到窄的表（[Choose where to put CLAUDE.md files](https://code.claude.com/docs/en/memory#choose-where-to-put-claude-md-files)）：

| Scope | Location |
| - | - |
| Managed policy | macOS `/Library/Application Support/ClaudeCode/CLAUDE.md`；Linux/WSL `/etc/claude-code/CLAUDE.md`；Windows `C:\Program Files\ClaudeCode\CLAUDE.md` |
| User | `~/.claude/CLAUDE.md` |
| Project | `./CLAUDE.md` 或 `./.claude/CLAUDE.md` |
| Local | `./CLAUDE.local.md` |

然后是那句决定性的句子：

> CLAUDE.md and CLAUDE.local.md files in the directory hierarchy **above the working directory** are loaded at launch. Files in subdirectories **load on demand**.

启动时的合并顺序也是「根→cwd」：

> All discovered files are concatenated into context rather than overriding each other. Across the directory tree, content is ordered from the filesystem root down to your working directory. For the `foo/bar/` example, `foo/CLAUDE.md` appears in context before `foo/bar/CLAUDE.md`, so instructions closer to where you launched Claude are read last. Within each directory, `CLAUDE.local.md` is appended after `CLAUDE.md`.

注意这一句里「concatenated rather than overriding」——**与 Codex 的「每目录一份」不同**，Claude Code 是**层层拼接**，最近的排最后。这与本仓库现在的做法一致（`ancestorsRootFirst` + 最近的在最后）。

### 1.2 子目录：按需加载，触发点是「读/写/编辑该目录里的另一个文件」

这是本次调研最关键的一段（[How CLAUDE.md files load](https://code.claude.com/docs/en/memory#how-claude-md-files-load)）：

> Claude also discovers `CLAUDE.md` and `CLAUDE.local.md` files in subdirectories under your current working directory. Instead of loading them at launch, Claude Code loads each one **once Claude reads, writes, or edits another file in that subdirectory**. Reading includes viewing the file with a Bash command that counts as a read, such as `cat` or `head` on a single file.

拆开看：

- **触发点**：Read / Write / Edit 三个文件工具，外加「算作一次 read」的 Bash 命令（`cat`、`head` 单文件）。文档没有把 `glob` / `grep` / `ls` 算进来——这点和 Gemini 不同（Gemini 明确把 `list_directory` 也算 high-intent，见 §3.2）。
- **加载单位**：「each one」——每个文件各加载一次。**不是**每次读都重发。
- **计数**：「another file」——读 `CLAUDE.md` 自己不算触发。
- **可观测性**：加载时终端打一行 `Loaded` + 路径；`/context all` 的 **Memory files** 列表里**不会**出现它，因为那份列表只列 launch 时加载的（[Troubleshoot](https://code.claude.com/docs/en/memory#claude-isnt-following-my-claude-md)：「A `CLAUDE.md` in a subdirectory of your working directory doesn't appear under **Memory files**, because it loads on demand rather than at launch. When it loads, a `Loaded` line with its path appears in the terminal.」）。
- **调试钩子**：`InstructionsLoaded` hook，`load_reason` 的取值里明确有 `session_start`、`nested_traversal`、`path_glob_match`、`include`；官方给的 matcher 例子就是 `"path_glob_match|nested_traversal"` 用来「only for lazy loads」（<https://code.claude.com/docs/en/hooks>，InstructionsLoaded 一节）。`nested_traversal` 这个词本身说明内部把「沿着目录链走」当作一类加载原因。
- **一处文档没说清的地方**（推测）：如果读的是 `foo/bar/x.ts`，而 `foo/CLAUDE.md` 与 `foo/bar/CLAUDE.md` 都存在，是否两份都加载？文档只说「in that subdirectory」，没写中间层；`load_reason` 叫 `nested_traversal` 暗示是**沿链**。Gemini 的行为是沿链向上（§3.2），我倾向认为 Claude Code 同形——**这条是推测，不要当事实引用**。

### 1.3 载体：消息历史，不是系统前缀

`context-window` 文档把「什么在压缩后活下来」列成表，其中两行对照极清楚：

| 内容 | 压缩后 |
| - | - |
| Project-root CLAUDE.md and unscoped rules | Re-injected from disk |
| Nested CLAUDE.md in subdirectories | Claude Code reloads them on demand |

紧接着的一句是整份文档里最值钱的一句：

> Path-scoped rules and nested `CLAUDE.md` files **load into message history** when Claude reads, writes, or edits their trigger file, so **compaction summarizes them away** with everything else. If a rule must persist across compaction, drop the `paths:` frontmatter or move it to the project-root `CLAUDE.md`.

而 `memory` 文档从另一侧确认了同一个结论：

> Project-root CLAUDE.md survives compaction: after `/compact`, Claude re-reads it from disk and re-injects it into the session. Nested CLAUDE.md files in subdirectories and rules with `paths:` frontmatter **load again on demand**.

所以**准确说法**是：子目录的 `CLAUDE.md` 进了对话（message history），压缩会把它连同上下文一起摘要掉；它不是被「重新注入」，而是**等下一次触发点再加载一次**。根级那份才是「压缩后从磁盘重读、重新注入」。

载体细节官方没写透。二手逆向（[how-claude-code-works / 03-context-engineering](https://github.com/Windy3f3f3f3f/how-claude-code-works/blob/main/docs/03-context-engineering.md)）描述主 `CLAUDE.md` 走 `prependUserContext()` 包成 `<system-reminder>` 作为消息数组最前面的 `isMeta` user 消息，且 `resetGetMemoryFilesCache()` 在压缩 / `/clear` 时被调用，让下一次 `getMemoryFiles()` 重新加载并以相应 `load_reason` 触发 `InstructionsLoaded`。**这两条是二手**，但与官方 `load_reason` 枚举、`Re-injected from disk` 的说法自洽。

### 1.4 `@import` 与预算

- `@path/to/import` 语法；相对路径**相对包含它的那个文件**解析，不是 cwd；递归最多 **4 跳**；代码块与 code span 里的 `@` 不解析（「Import parsing skips Markdown code spans and fenced code blocks」）；指向工作目录之外的 import 第一次会弹审批（[Import additional files](https://code.claude.com/docs/en/memory#import-additional-files)）。
- 预算有两套，**按加载方式分**，这点很容易看漏：
  - **launch 加载的文件**：「Claude gets the whole of each CLAUDE.md file that loads at launch, as long as the file is **4 MiB or smaller**. Claude Code skips a file over 4 MiB and loads none of it.」建议 200 行以内。
  - **按需加载的文件**（子目录 `CLAUDE.md`、子目录 `.claude/rules/`、`paths:` 规则）另有一套**每文件字符上限**：200K 窗口 40,000 字符；1M 窗口在 Opus 4.6 / Sonnet 4.6 上 200,000，之后模型 150,000。超了只注入开头，「That part ends with a note telling Claude to read the rest with the Read tool」（[Claude ignores the end of my subdirectory CLAUDE.md](https://code.claude.com/docs/en/memory#claude-ignores-the-end-of-my-subdirectory-claude-md)）。**这条限制 v2.1.309 起才生效**。
- 排除：`claudeMdExcludes`，文档给的场景正是 monorepo「other teams' CLAUDE.md files get picked up」。
- `--add-dir` 的额外目录默认**不**加载 `CLAUDE.md`，要 `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`。

### 1.5 AGENTS.md 的优先级

Claude Code 是「`CLAUDE.md` 优先，没有才看 `AGENTS.md`」：

> By default, Claude reads `AGENTS.md` only when you have no `CLAUDE.md` or `CLAUDE.local.md` in your working directory or above it.

子目录侧还有一条更窄的规则：

> **As Claude works in subdirectories**: a subdirectory's `AGENTS.md`, when Claude opens a file there with the **Read** tool and that subdirectory has none of the three `CLAUDE.md` files of its own.

注意这里只提 **Read tool**（比 `CLAUDE.md` 的「read/write/edit」窄），且额外要求该子目录**没有** `CLAUDE.md` / `.claude/CLAUDE.md` / `CLAUDE.local.md`。另外它明确**不读** `AGENTS.local.md`、`AGENTS.override.md`、`.agents/` 下的东西——`AGENTS.override.md` 是 Codex 的约定，Claude Code 不认。

`/config` 的 **Project instructions** 可设 `claude-md-or-agents-md`（默认）/ `claude-md-and-agents-md` / `claude-md` / `managed-only`；即使 `managed-only`，子目录 `CLAUDE.md` 与 `paths:` 规则**仍按需加载**——说明「按需那一层」是独立于 scope 设置的机制。

---

## 2. OpenAI Codex CLI

一手来源：文档 <https://developers.openai.com/codex/guides/agents-md>，源码 <https://github.com/openai/codex/blob/main/codex-rs/core/src/agents_md.rs>（`project_doc.rs` 已 404，逻辑现在就在 `agents_md.rs`）。

### 2.1 发现算法（文档原句）

> Codex builds an instruction chain **when it starts (once per run**; in the TUI this usually means once per launched session).
>
> - **Global scope**: In your Codex home directory (defaults to `~/.codex`, unless you set `CODEX_HOME`), Codex reads `AGENTS.override.md` if it exists. Otherwise, Codex reads `AGENTS.md`. Codex uses only the first non-empty file at this level.
> - **Project scope**: Starting at the project root (typically the Git root), Codex walks **down to your current working directory**. If Codex cannot find a project root, it only checks the current directory. In each directory along the path, it checks for `AGENTS.override.md`, then `AGENTS.md`, then any fallback names in `project_doc_fallback_filenames`. **Codex includes at most one file per directory.**
> - **Merge order**: Codex concatenates files from the root down… Files closer to your current directory override earlier guidance because they appear later in the combined prompt. Codex skips empty files and stops adding files once the combined size reaches the limit defined by `project_doc_max_bytes` (**32 KiB by default**).

三个和本仓库直接相关的差别：

1. **起点是「项目根」而不是文件系统根**：源码里的根由 `project_root_markers` 决定（默认 `.git`），找不到 marker 就只查 cwd；marker 列表为空则关闭父级遍历。
2. **每目录只取一份**（override > `AGENTS.md` > fallback 列表），不像本仓库那样一目录五个名字全收。
3. **不向下走**，文件头注释写得很直白：

```rust
//! 2.  Collect every `AGENTS.md` found from the project root down to the
//!     current working directory (inclusive) and concatenate their contents in
//!     that order.
//! 3.  We do **not** walk past the project root.
```

（`codex-rs/core/src/agents_md.rs:15-18`）

### 2.2 预算与截断（源码）

```rust
const PROJECT_DOC_BUDGET_GUIDANCE: &str = "Trim your project instructions to fit the budget. If you need to keep them all, increase `project_doc_max_bytes`.";
```
（`agents_md.rs:53`）

```rust
let mut remaining = max_total;
...
let size = data.len();
if size > remaining {
    data.truncate(remaining);
    warnings.push(format!(
        "Loaded only {remaining} of {size} bytes from `{}` in environment `{environment_id}` under the {}-byte project instruction budget. ..."
```
（`agents_md.rs:144, 162-169`）

几个值得注意的细节：

- 预算**跨文件共享**，不是每文件一份；`remaining` 减的是**实际读入的字节数**（`remaining -= data.len()`，`agents_md.rs:187`）。
- 预算耗尽**不是静默的**：会 push 一条 warning 给用户（「Skipped project instructions … because the N-byte budget was exhausted」）。本仓库现在是静默跳过，这是个可对照的差别。
- 项目**未受信任**或 `project_doc_max_bytes == 0` 时整段不加载（`agents_md.rs:67-69`）。
- `candidate_filenames` 里 fallback 名字会被校验：含 `/`、`\0`、`.`、`..`、在 Windows 约定下还含 `\` `:` 的，直接忽略并 warn（`agents_md.rs:374-398`）——防的是「fallback 名字被当成路径」。
- 多环境（exec-server / 远端工作区）时按环境逐个加载，预算在环境之间也共享（`load_project_instructions`，`agents_md.rs:61-125`）。

**Codex 没有子目录机制**——文档 `Troubleshoot` 一节的建议甚至是「split instructions across nested directories when you hit the cap」，即用嵌套目录来**装**指令，但那是给 `cwd` 在子目录里启动时用的，不会在你从根启动时被读到。

---

## 3. Gemini CLI（Google）

一手来源：源码 <https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/memoryDiscovery.ts>、`packages/core/src/context/memoryContextManager.ts`、`packages/core/src/tools/jit-context.ts`、`packages/core/src/tools/{read-file,write-file,edit}.ts`；文档 <https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md>。

Gemini 是这次调研里**唯一一家把「子目录懒加载」做成显式基础设施**的：函数名就叫 `loadJitSubdirectoryMemory`，注释写着「Tier 3 - JIT」。

### 3.1 启动：向上，到 `.git` 边界

```ts
export async function getEnvironmentMemoryPaths(
  trustedRoots: string[],
  boundaryMarkers: readonly string[] = ['.git'],
): Promise<string[]> {
  // Trusted Roots Upward Traversal (Parallelized)
  const traversalPromises = trustedRoots.map(async (root) => {
    const resolvedRoot = toAbsolutePath(root);
    const gitRoot = await findProjectRoot(resolvedRoot, boundaryMarkers);
    const ceiling = gitRoot ?? resolvedRoot;
    ...
    return findUpwardGeminiFiles(resolvedRoot, ceiling);
  });
```
（`memoryDiscovery.ts:405-423`）

`findUpwardGeminiFiles` 的注释：「Traverses upward from startDir to stopDir, finding all GEMINI.md variants. Files are ordered by directory level (root to leaf), with all filename variants grouped together per directory.」（`memoryDiscovery.ts:457-462`）

所以和 Codex 同族：**向上、有天花板（git root）、层级序**。天花板可配：`context.memoryBoundaryMarkers`，默认 `[".git"]`，空数组关闭父级遍历（`docs/reference/configuration.md` 的 `context.memoryBoundaryMarkers` 条目）。

启动时的四类记忆（`memoryContextManager.ts:49-65`）：`global`（`~/.gemini/GEMINI.md`）、`extension`（扩展带的）、`project`（上面那条向上链，仅在 trusted folder 时）、`userProjectMemory`（`getUserProjectMemoryPaths`，落在 project memory dir 下，旧版是私有 `GEMINI.md`，新版迁到 `MEMORY.md`）。

### 3.2 JIT：工具访问路径时，沿链向上补

```ts
/**
 * Discovers and loads context for a specific accessed path (Tier 3 - JIT).
 * Traverses upwards from the accessed path to the project root.
 */
async discoverContext(accessedPath, trustedRoots): Promise<string> {
```
（`memoryContextManager.ts:137-141`）

`loadJitSubdirectoryMemory` 的流程（`memoryDiscovery.ts:512-579`）：

1. 找到**包含目标路径的最深 trusted root**（`bestRoot`）；
2. 用 `findProjectRoot` 求 ceiling（没 git root 就用 trusted root）；
3. 目标是文件就取 `dirname`，是目录就用它本身；`stat` 失败（比如 `write_file` 的新文件）**按文件处理**取父目录——注释写得很明白：「If stat fails (e.g. file doesn't exist yet for write_file), assume it's a file path and use its parent directory.」
4. 从该目录**向上**走到 ceiling，`findUpwardGeminiFiles`；
5. 用 `alreadyLoadedPaths` / `alreadyLoadedIdentities` 去重（按**文件身份**去重，处理大小写不敏感文件系统与符号链接）。

触发它的工具，`jit-context.ts` 的头注释列了名单：

> This is used by "high-intent" tools (**read_file, list_directory, write_file, replace, read_many_files**) to dynamically load GEMINI.md context files from subdirectories when the agent accesses them.

我实际核对了三个调用点：`read-file.ts:215-221`、`write-file.ts`、`edit.ts`（都是 `discoverJitContext(...)` + `appendJitContext(...)`）；`grep.ts` 里**没有**调用。注意注释里写的 `list_directory` / `read_many_files` 对应的文件我没逐个下载，**按注释采信、未逐行核实**。

### 3.3 载体：焊进工具结果的尾巴

```ts
export const JIT_CONTEXT_PREFIX =
  '\n\n--- Newly Discovered Project Context ---\n';
export const JIT_CONTEXT_SUFFIX = '\n--- End Project Context ---';
```
（`jit-context.ts:45-47`）

```ts
export function appendJitContext(llmContent: string, jitContext: string): string {
  if (!jitContext) return llmContent;
  return `${llmContent}${JIT_CONTEXT_PREFIX}${jitContext}${JIT_CONTEXT_SUFFIX}`;
}
```
（`jit-context.ts:57-65`）

失败语义也定得很干净：「JIT context is supplementary — never fail the tool's primary operation.」（`jit-context.ts:37`，`catch { return '' }`）

**这是与 Claude Code 最大的结构差别**：Claude Code 把嵌套指示放进**消息历史**（于是压缩会带走，但下一次读还会再触发）；Gemini 把它**附着在某次工具结果里**，工具结果本身又会被写边界上的截短/归档逻辑处理——也就是说这条指示的「寿命」和「那次工具结果」绑在一起。

### 3.4 去重、刷新、压缩

`MemoryContextManager` 用两个集合记「发过什么」：

```ts
private readonly loadedPaths: Set<string> = new Set();
private readonly loadedFileIdentities: Set<string> = new Set();
```
（`memoryContextManager.ts:23-24`）

`refresh()` 先 `clear()` 两个集合再重新收集（`memoryContextManager.ts:38-47`）。`/memory refresh` 走的就是它：`memoryCommand.ts` 的 `reload` 子命令 `altNames: ['refresh']`，调 `refreshMemory(config)`。

原始仓文档对 `/memory` 的描述（`docs/reference/configuration.md`）：

> - Use `/memory refresh` to force a re-scan and reload of all context files from all configured locations.
> - Use `/memory show` to display the combined instructional context currently loaded…

**压缩之后会不会丢？** 我没找到 Gemini 明确处理这件事的代码（没搜到 compaction 与 `loadedPaths` 的交互）。按机制推断：JIT 段在工具结果里、`loadedPaths` 在**进程内存**里，所以压缩把那条工具结果摘要掉之后，**下一次读同一区域不会重发**（去重表还记着）——除非 `refresh()` 被调用。**这条是推测，标注清楚**。

### 3.5 文档与源码的一处冲突（重要）

`docs/reference/configuration.md` 的「Hierarchical loading and precedence」列了三条加载顺序，第 3 条是：

> **Sub-directory context files (contextual/local):** The CLI also scans for the configured context file in **subdirectories _below_ the current working directory** (respecting common ignore patterns like `node_modules`, `.git`, etc.). The breadth of this search is limited to **200 directories** by default, but can be configured with the `context.discoveryMaxDirs` setting.

但**当前 `main` 的 `memoryDiscovery.ts` 里没有任何向下扫描**：我 grep 了整个文件（`readdir` / `discoveryMaxDirs` / `breadth` / `walk` 全无命中），导出的函数只有 `deduplicatePathsByFileIdentity`、`readGeminiMdFiles`、`concatenateInstructions`、`getGlobalMemoryPaths`、`getUserProjectMemoryPaths`、`getExtensionMemoryPaths`、`getEnvironmentMemoryPaths`、`categorizeAndConcatenate`、`loadJitSubdirectoryMemory`——**全是向上 + JIT**。

`context.discoveryMaxDirs` 这个设置项还在：`config.ts:675` 声明、`config.ts:1275` 赋默认值 `200`、`config.ts:1929-1930` 有 `getDiscoveryMaxDirs()`——但我在 `memoryDiscovery.ts`、`memoryContextManager.ts`、`config.ts` 里都**没找到消费它的地方**。

结论（我的判断，非文档明写）：**Gemini 早年确实是「启动时向下扫最多 200 个目录」，后来改成了「向上 + JIT」，但配置文档那一节没跟着改**。给本仓库做决策时，应当按源码理解的「JIT 一族」，而不是按那句「scans subdirectories below」。

---

## 4. Cursor

一手来源：<https://cursor.com/docs/context/rules>（HTML 是 RSC 渲染，我剥标签后取正文）。

Cursor 是**规则系统**，不是「指示文件层级」，所以它的答案是「按作用域触发」，不是「按目录扫描」：

### 4.1 四类规则与三元组

- **Project Rules**：`.cursor/rules/**/*.mdc`。「A plain `.md` file in `.cursor/rules` is ignored by the rules system because it has no frontmatter to specify `description`, `globs`, and `alwaysApply`. If you prefer plain markdown, use `AGENTS.md` instead.」——这条对「要不要收 `.cursor/rules/*.mdc`」是个直接回答：**frontmatter 是作用域，收了就得解释它**。
- **User Rules**、**Team Rules**：不属于仓库。
- **AGENTS.md**：「Cursor supports `AGENTS.md` in the project root and subdirectories.」

触发时机由三个 frontmatter 字段的组合决定（原文表格，我按文本还原）：

| alwaysApply | description | globs | 行为 |
| - | - | - | - |
| `true` | — | — | Always included（globs 与 description 被忽略） |
| `false` | — | provided | **Auto-attached when a matching file is in context** |
| `false` | provided | omitted | **Agent reads the description and pulls the rule in when relevant**（Apply Intelligently） |
| `false` | omitted | omitted | 只在 chat 里 `@`-mention 时进（Apply Manually） |

对应的四种 UI 类型：Always Apply / Apply Intelligently / Apply to Specific Files / Apply Manually。

### 4.2 子目录 AGENTS.md：按路径生效，非启动扫描

> **Nested AGENTS.md support**: Nested AGENTS.md support in subdirectories is now available. You can place `AGENTS.md` files in any subdirectory of your project, and they will be **automatically applied when working with files in that directory or its children**.

这是「按路径作用域」的表述，与 Claude Code 的「读到那个目录才加载」在**效果上**接近，但机制不同：Cursor 是**声明式的路径作用域**（工作集里有那个目录的文件 → 规则生效），不是「某个工具动作触发一次加载并记住」。文档没写「加载一次后常驻」还是「每次工作集变化重算」，**未确认**。

另一条对载体的描述：「When applied, rule contents are included **at the start of the model context**」——注意是「start of the model context」，和 Claude Code 的「message history」措辞不同。

---

## 5. OpenCode

一手来源：<https://opencode.ai/docs/rules/>。这是**唯一一家在文档里把「向上」与「向下懒加载」两套机制都写清楚**的。

### 5.1 启动：全局 + 向上

> OpenCode loads the global file followed by every `AGENTS.md` from the current workspace directory **toward the home directory**. For workspaces outside the home directory, it stops at the **project root**.
>
> ```
> ~/.config/opencode/AGENTS.md
> ~/code/my-project/AGENTS.md
> ~/code/my-project/packages/AGENTS.md
> ~/code/my-project/packages/web/AGENTS.md   ← current workspace
> ```
>
> They are combined in this order: `~/.config/opencode/AGENTS.md`, `packages/web/AGENTS.md`, `packages/AGENTS.md`, `AGENTS.md`（即**最近的排最前**）

注意顺序：**最近的排最前**（与 Claude Code / Codex 的「最近的排最后」相反）。另外 `AGENTS.md` 是**目录级唯一**：「In any directory without an `AGENTS.md`, OpenCode reads `CLAUDE.md` instead. A directory's `AGENTS.md` always wins over its `CLAUDE.md`.」全局没有 `~/.config/opencode/AGENTS.md` 时读 `~/.claude/CLAUDE.md`。

### 5.2 向下：探索时发现，nearest-first，去重，进 history

> **Discovery**: Instruction files **below the workspace** are discovered as the agent **explores** the project. **Reading a file or listing a directory loads any `AGENTS.md` files between that target and the workspace.**
>
> ```
> my-project/            ← current workspace
> ├── AGENTS.md          loaded initially
> └── packages/
>     └── web/
>         ├── AGENTS.md  loaded when this area is read
> ```
>
> Nested files are loaded **nearest-first and deduplicated** while their instruction entry **remains in model-visible history**. **Reading the same area again does not normally inject them again. If compaction or a revert removes that entry, a later read can load the file again.** Edits to a nested file are not detected automatically after it loads. **Start a new session when updated text must apply immediately.**

这一段几乎是本仓库需要的那张设计卡：触发点（read / list）、顺序（nearest-first）、去重、载体（history）、压缩后重载、**编辑不自动生效**（明确接受这个代价）。还有两个边角：

- 向上那份的更新会**被检测**：「Before the next model request, OpenCode detects the change and adds an instruction update before delivering pending input」；「Removing every ambient `AGENTS.md` tells the session that the previous ambient instructions no longer apply」；「A temporary read failure preserves the last known instructions instead of treating them as deleted」。
- `instructions` 配置可以额外加文件 / glob / HTTP(S) URL。

组装顺序（文档给的编号 1–6）：agent/provider system prompt → Code Mode 工具指引 → MCP/reference/skill 指引 → **global + project `AGENTS.md` + configured instructions** → 内置日期与环境上下文 → session 级 instruction entries。

---

## 6. GitHub Copilot（补一家「最近者赢」的对照）

一手来源：<https://docs.github.com/en/copilot/how-tos/configure-custom-instructions/add-repository-instructions>。

> **Agent instructions** are used by AI agents. You can create one or more `AGENTS.md` files, **stored anywhere within the repository**. When Copilot is working, **the nearest `AGENTS.md` file in the directory tree will take precedence**. … Alternatively, you can use a single `CLAUDE.md` or `GEMINI.md` file stored in the root of the repository.

再加 `.github/instructions/*.instructions.md` 的路径匹配：「If the path you specify matches a file that Copilot is working on, and a repository-wide custom instructions file also exists, then the instructions **from both files are used**」。

所以 Copilot 是**混合**：`AGENTS.md` 最近者赢（不合并），路径级 instructions 与仓库级同时生效。它是「不拼接」这一极的代表。

---

## 7. Amp：只取到格式，没取到加载语义

`https://ampcode.com/AGENT.md` 是 AGENTS.md 格式的落地页（「A simple, open format for guiding coding agents, used by over 60k open-source projects」），`https://ampcode.com/manual/AGENTS.md` 返回的是一个 2.9 KB 的壳页，`https://ampcode.com/news/AGENT.md` 的长文里我 grep 不到「subdirectory / nested / parent directory」这类加载语义描述。**Amp 的发现顺序在这次调研里没有取到一手证据，不做断言。**

---

## 8. 设计模式归纳：子目录指示的四条路

把上面的证据压成一张「模式表」。注意这不是文档给的分类，是我从源码与文档里归纳的。

### 模式 A：启动时递归扫全树

**没有一家仍在这么做。** 唯一接近的是 Gemini 配置文档里那句「scans subdirectories below cwd, limited to 200 directories」——但当前源码里已经没有这条路径（§3.5）。可以认为这条路**在 2026 年的主流实现里已经退场**。

退场的原因从别处能读出来：token 预算不可封顶、启动延迟随仓库规模增长、以及**提示词缓存**——一次运行/一次会话的指令集合若在启动时就固定，前缀才稳定。

### 模式 B：启动只向上 + 懒加载向下（Claude Code / Gemini / Cursor / OpenCode）

四家的**触发点**各不相同，这是最值得抄的细节差异：

| | 启动 | 触发点 | 载体 | 去重 | 压缩后 |
| - | - | - | - | - | - |
| Claude Code | cwd + 祖先 | Read / Write / Edit（+ 算作 read 的 `cat`/`head`） | message history | 每文件一次 | 被摘要掉，**下次触发再加载** |
| Gemini | trusted root 向上到 git root | read_file / write_file / replace / list_directory / read_many_files | **tool result 尾部** | `loadedPaths` + 文件身份 | 未确认（推测：不重发） |
| Cursor | 根 + `alwaysApply` 规则 | 工作集文件命中 `globs` / agent 按 `description` 自取 | model context 开头 | 未描述 | 未描述 |
| OpenCode | 全局 + 向上 | 读文件 / 列目录 | session history | nearest-first + dedupe | **entry 被删则下次可重载**；编辑需新会话 |

一个共同点：**都不是「按目录 cd」触发**。`cd` 在这四家里都不是加载信号（Claude Code 的触发点是**文件**动作，不是 shell 的 cwd 变化）。这条大概能回答用户那个「shell cd 会不会触发」的疑问：**没有一家把 cd 当触发点**。

### 模式 C：只向上，不向下（Codex / OpenCode 启动段 / 本仓库）

Codex 的源码注释是唯一一处近似「设计声明」的句子：`//! We do **not** walk past the project root.`

理由文档里没写。可观察的效果有三条（**这是归纳，不是官方理由**）：

1. **可预测**：一次运行开始前，指令集合就完全确定；模型看到什么不取决于它接下来碰巧读了哪个文件。
2. **预算可封顶**：Codex 的 32 KiB 是一个**全局**预算，跨文件共享，超了就截断并告警——如果还能向下发现，这个上限就没法在启动时算清。
3. **缓存前缀稳定**：指令是「一次运行算一次」的常量，不随工具调用漂移。Codex 文档那句「once per run」把这个性质写在了明面上。

### 模式 D：规则系统按 glob / 描述触发（Cursor `.mdc`、Claude `paths:` 规则、Copilot `.instructions.md`）

「有没有作用域声明」是分水岭：**没有 frontmatter 的纯 `AGENTS.md` 只能靠目录位置表达作用域；有 frontmatter 的规则可以靠 glob / description 表达**。本仓库 `PROJECT_INSTRUCTION_FILES` 的注释已经明确把 `.cursor/rules/*.mdc` 排除在外，理由就是「得先解释作用域」——这个判断在四家的实现里都站得住。

### 载体与寿命：三条可选的「归宿」

| 载体 | 谁用 | 压缩后 | 代价 |
| - | - | - | - |
| 请求前缀（本仓库现状） | 本仓库 | **删不掉**（不在账本里，每个请求重新前置） | 每个请求都付这段 token；运行内不随工具动作变化 |
| 消息历史 | Claude Code 嵌套层、OpenCode | 被摘要掉 → 下次触发重载 | 需要「已加载」集合与重置语义 |
| 工具结果 | Gemini | 跟着那条结果走 | 需要前缀/后缀约定；结果被截断时可能一起被截 |

---

## 9. 对本仓库的启示（只做事实归纳）

先把现状钉准，因为用户那句「第一次加载只加载 cwd 下的」是不准确的：

- `packages/infra/src/agent-repository.ts:1528-1543` 的 `collect(cwd)` 用 `ancestorsRootFirst(cwd)`（`agent-repository.ts:973-983`：`resolve` 后一路 `dirname` 到根、再 `reverse()`）——**它收 cwd 的全部祖先，从文件系统根开始**，每目录按 `PROJECT_INSTRUCTION_FILES` 取 5 个名字。
- 所以本仓库在「向上」这一半与 **Codex 同形**（差别：Codex 从**项目根**起、每目录**一份**、预算 32 KiB **字节**且告警；本仓从**文件系统根**起、每目录**五份**、预算 32k **字符**且静默）。
- 缺口只有一个：「向下」这一半完全没有。`collect` 的签名是 `collect(cwd)`，只回答「这个工作目录装了什么指示」；`InstructionsManager.section` 的标签规则（`manager.ts:124-126`，`relative(cwd, …)`）也是按「cwd 之上」设计的。
- 时机与寿命：ADR-0096 决定 3/4——`prepareContext` 里一次收取、整轮冻结，`prepareRequest` 按 `[system, 上下文消息, …窗口]` 排；**每次请求重新前置**，因此「压缩删不掉它」（ADR-0096「后果」段）。这和 Claude Code 的「根级 `CLAUDE.md` 压缩后重读重注入」是同一档语义，但**没有**「嵌套层按需加载」这一档。

对照业界，可选的三条路（**不含实现评估，只说形状**）：

1. **保持只向上（模式 C）**——与 Codex 一致。要补的只是「把理由写下来」：可预测、预算可封顶、每运行一次即冻结。这条路的代价是子目录指示永远无效，用户得把指示搬到 cwd 或其祖先。
2. **加「按需」一层（模式 B）**——触发点学 Claude Code（Read/Write/Edit）或 Gemini（再算上 `ls` / `grep` 这类「看一眼」的工具），载体二选一：附着在工具结果（Gemini 形，改动最小、不进账本）或作为一条 `user` 消息插进账本（Claude Code / OpenCode 形，**会进账本**，因此和 ADR-0096「那一条只活在请求里」的现有性质冲突，要重写那一条 ADR 的后果段）。需要新增的机制至少是：一个「本次运行已加载路径」集合（放 `SessionState`？还是运行实参？——ADR-0084 说运行账本是运行时实参）、`collect` 端口要么加一个「只收某目录」的方法、要么复用现有 `collect` 再做差集（但 `collect` 从文件系统根开始，差集代价是每次重扫祖先）。
3. **只加「报告」不加「加载」**——把子目录里的指示文件当成技能那样的**清单**：启动时浅扫一层或几层（有上限），在提示里列「这些目录还有指示文件，用 `read` 取」。这条路把「解释作用域」的成本推给模型，和本仓库 `skill` 子包的 progressive disclosure 同形（`SKILL.md` 只放清单与路径，正文用 `read` 取，见 AGENTS.md「skill」词条）。

最值得借鉴的两条，按我的判断排序：

- **Claude Code 的「触发点 + 每文件一次 + 压缩后按需重载」三件套**，因为它把「懒加载」的语义边界说全了：什么时候进（读/写/编辑该目录里的另一个文件）、进几次（一次）、丢了怎么办（压缩后按需重来）、怎么观测（`Loaded` 行 + `InstructionsLoaded` hook 的 `load_reason`）。本仓库若加这一层，**观测面**应当照抄这个形状，否则「为什么它没生效」会变成不可诊断的问题。
- **Codex 的「全局预算 + 截断告警」**：本仓库现在是 32k 字符静默截断（`manager.ts:104`）、单文件 64 KiB 静默跳过（`agent-repository.ts:1536`）。Codex 每个截断点都产生一条用户可见的 warning，理由写在常量里（`PROJECT_DOC_BUDGET_GUIDANCE`）——一旦要加子目录发现，**预算怎么分、超了告诉谁**会立刻变成必须回答的问题，现在就把告警补上，等于先把这条路铺好。

---

## 10. 来源清单

一手（官方文档）：

- Claude Code — How Claude remembers your project：<https://code.claude.com/docs/en/memory>（Markdown 源 `/docs/en/memory.md`）
- Claude Code — Explore the context window：<https://code.claude.com/docs/en/context-window>
- Claude Code — Hooks reference（`InstructionsLoaded`、`load_reason`）：<https://code.claude.com/docs/en/hooks>
- Codex CLI — AGENTS.md 指南：<https://developers.openai.com/codex/guides/agents-md>
- Gemini CLI — Configuration reference（hierarchical loading、`memoryBoundaryMarkers`、`discoveryMaxDirs`）：<https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md>
- Cursor — Rules：<https://cursor.com/docs/context/rules>
- OpenCode — Instructions：<https://opencode.ai/docs/rules/>
- GitHub — Adding repository custom instructions：<https://docs.github.com/en/copilot/how-tos/configure-custom-instructions/add-repository-instructions>

一手（源码，`main` @ 2026-11-30）：

- Codex `codex-rs/core/src/agents_md.rs`：<https://github.com/openai/codex/blob/main/codex-rs/core/src/agents_md.rs>（doc comment `:1-18`；常量 `:44-58`；预算/截断 `:133-196`；停止条件 `:239-250`；候选名顺序 `:374-398`）
- Gemini `packages/core/src/utils/memoryDiscovery.ts`：<https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/memoryDiscovery.ts>（向上遍历 `:405-431`、`:457-510`；JIT `:512-579`）
- Gemini `packages/core/src/context/memoryContextManager.ts`：<https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/context/memoryContextManager.ts>（`:23-24`、`:38-47`、`:137-172`）
- Gemini `packages/core/src/tools/jit-context.ts`：<https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/tools/jit-context.ts>（`:10-19`、`:45-47`、`:57-65`）
- Gemini `packages/core/src/tools/read-file.ts`：<https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/tools/read-file.ts>（`:215-221`）

二手（标注为二手，仅用于补官方没写的载体细节）：

- how-claude-code-works / 03-context-engineering：<https://github.com/Windy3f3f3f3f/how-claude-code-works/blob/main/docs/03-context-engineering.md>（`prependUserContext()`、`resetGetMemoryFilesCache()` 在压缩时调用）

本仓库内（事实基线）：

- `packages/domain/src/agent/instructions/manager.ts`（`:32-46` 清单与预算、`:86-118` 收取与折段）
- `packages/infra/src/agent-repository.ts`（`:973-983` `ancestorsRootFirst`、`:967` 单文件上限、`:1528-1543` `collect`）
- `docs/adr/0096-project-instructions-arrive-as-a-context-message.md`
- `docs/architecture.md`（`:74` `collect(cwd)` 一行）

---

## 11. 抓取说明、冲突与未解问题

**代理**：全部请求走 `curl.exe --proxy http://127.0.0.1:7890 -L`。`docs.claude.com/en/docs/claude-code/memory` 会重定向到 `code.claude.com/docs/en/memory`（Mintlify），直接抓 HTML 会拿到一大坨 RSC payload；改用页面 `<link rel="alternate" type="text/markdown" href="/docs/en/memory.md">` 指向的 Markdown 源才可读。

**404 / 失败**：

- `https://raw.githubusercontent.com/openai/codex/main/codex-rs/core/src/project_doc.rs` → 404。逻辑已迁到 `agents_md.rs`（diff 结论：文档注释与函数都在新文件里）。
- `https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/cli/configuration.md` → 404；现行路径是 `docs/reference/configuration.md`。
- `https://raw.githubusercontent.com/google-gemini/gemini-cli/main/docs/cli/commands.md` → 404（`/memory` 的权威描述改从 `docs/reference/configuration.md` 与 `memoryCommand.ts` 取）。
- `https://raw.githubusercontent.com/sst/opencode/dev/packages/opencode/src/session/instruction.ts` → 404。OpenCode 一节因此**只有文档级证据**，没有源码级证据。
- GitHub REST API 中途开始 403（`API rate limit exceeded for 134.195.101.197`，共享出口 IP），因此**没能钉 commit SHA**。

**文档与源码冲突（已在 §3.5 展开）**：Gemini 配置文档仍写「向 cwd 之下扫最多 200 个目录（`context.discoveryMaxDirs`）」，当前 `memoryDiscovery.ts` 只有向上 + JIT，且 `discoveryMaxDirs` 找不到消费者。我按**源码**为准，并把这处冲突原样保留在这里，供后续复核。

**未确认项（不要当事实用）**：

1. Claude Code 读 `foo/bar/x.ts` 时是否同时加载 `foo/CLAUDE.md` 与 `foo/bar/CLAUDE.md`（文档只说「that subdirectory」；`load_reason` 名 `nested_traversal` 暗示沿链）。推测：**沿链**。
2. Gemini 的 JIT 段在压缩之后会不会重发。机制上 `loadedPaths` 在进程内存里、JIT 段在工具结果里，推测**不重发**（除非 `/memory refresh`）。
3. Gemini JIT 的字节/字符上限。没找到，`readGeminiMdFiles` 之外我没看到针对 JIT 的限额。
4. Cursor nested `AGENTS.md` 是否「一次加载后常驻」、压缩后是否重算。文档没写。
5. `list_directory` / `read_many_files` 是否真的调 `discoverJitContext`（`jit-context.ts` 注释这么说，我只逐行核了 read_file / write_file / edit，grep 里没有）。
6. Anthropic 的 Python/TS SDK、Gemini 的 `read_many_files` 之类边缘工具，本次没覆盖。
