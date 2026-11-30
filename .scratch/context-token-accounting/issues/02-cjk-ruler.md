# 02：非 ASCII 一字符一 token

Status: done

## 范围

`packages/domain/src/agent/context/compaction.ts`：

- `textCharacters(text)`：ASCII 记 1、非 ASCII 记 4（`NON_ASCII_CHAR_WEIGHT`）。
- `messageCharacters` 的正文 / thinking / `JSON.stringify(arguments)` 与 `estimateTextTokens`
  都换这把尺子。
- 注释写清：ASCII 仍是四字符一 token；非 ASCII 按一 token 一字符是**保守**取值（真实 0.6–1.5），
  与英文同一条公式。

## 验收

`smoke-tools`：400 个 ASCII 字符 = 100 token；400 个汉字 = 400 token；中英混排按两类相加。
既有以 `x` 为语料的压缩夹具数字不变。
