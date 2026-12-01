# 参与 dsh-button

谢谢愿意花时间。这个仓库很小，所以规则也短：**改动要能验证，验证要能复跑。**

## 可以贡献什么

| 类型 | 欢迎程度 | 说明 |
| --- | --- | --- |
| Bug 修复 | ✅ 最欢迎 | 开 issue 说清复现，PR 里附验证三段 |
| 兼容性修复（新 DSH 版本、新平台） | ✅ 最欢迎 | 先说明在哪个 DSH 版本上坏的、原文报错是什么 |
| 文档 / 翻译 / 截图 | ✅ 欢迎 | 纯文档改动**不单独发版**，攒在 release train 里 |
| 新按钮能力 / 新变量 | ⚠️ 先讨论 | 先开 issue 说「你现在用什么笨办法绕过」；这个插件刻意不做通用工作流平台 |
| 大重构 / 换技术栈 | ❌ 不做 | 一个人维护的插件，维护成本比功能重要 |

**用 agent 代写代码完全欢迎**——但要按下面「PR 要求」来，别只贴 diff。

## 本地跑起来

```powershell
git clone https://github.com/xinming-chenniang/dsh-button.git
cd dsh-button
npm test                     # 起来的第一件事：跑一遍现有测试
```

把工作副本挂进你的 DSH profile（**只 `link:`，不要复制**）：

```powershell
dsh plugin --profile <你的profile> add link:D:\path\to\dsh-button
# 或在 profile 的 package.json 里写成 "dsh-button": "link:D:\\path\\to\\dsh-button"
```

⚠️ **客户端半部会热载，宿主半部必须重启 DSH**：

- 只改 `lib/client.js` / 样式 / `locale/` → 刷新页面即可；
- 改 `lib/buttons.js` / `lib/index.js` / 路由 → **重启 DSH**，否则运行中的宿主仍按旧规则跑（会看到「保存成功但行为没变」这种假象）。

## 测试与自检

```powershell
npm test                                  # 5 个测试文件：client / buttons / tools / payload-limit / backup
npm pack --dry-run                        # 打包清单：确认 files 里的东西都在、没多带
node --check lib\buttons.js               # 改过 JS 至少过一遍语法
```

界面相关改动建议再手工点一遍明暗两套主题；有条件的话用离线渲染（见 `AGENTS.md`「操作约定」里 `render.mjs` 的套路）。

## PR 要求

1. **按 PR 模板填**：Why / 改了什么 / **怎么验证的（三段式：命令 + 期望输出 + 实际输出原文）** / 影响面 / 隐私自检。
2. **只做一件事**：一个 PR 解决一个问题；顺手格式化、顺手重排文件会让 review 无法进行。
3. **带测试**：改了逻辑就加/改 `test/` 下的用例；只改文档不用。
4. **说清哪半边**：动了宿主半部就在描述里写明「需要重启 DSH」。
5. **用 agent 代写的话**：在 PR 里注明（一句话即可），并说明**你自己跑过哪些验证**——没跑过的生成代码不要提。
6. **不夹带**：不提交 `.dsh` 配置、不提交 `node_modules`、不提交带私人内容的截图或日志。

## 提交信息

沿用现有风格：`type(scope): 中文一句话`。`type` 取 `feat` / `fix` / `docs` / `chore` / `test`，`scope` 可选（`client` / `buttons` / `market` / `i18n`）。例：

```text
fix(client): 填参面板在深色主题下按钮文字不可见
docs(market): 条目快照同步到线上实际的 v1.5.1
```

关联 issue 时在正文写 `Refs #123`；由 PR 直接修掉的就写 `Closes #123`。

## 发版怎么发生

作者按 release train 发：`main` 上攒一批 → `npm test` + `npm pack --dry-run` + README/CHANGELOG 对齐 → 升版本、打 tag、`npm publish` → 同步 `market/` 条目。所以**合进 `main` 不等于马上有 npm 版本**；急着用的人可以钉 `github:.../#<commit>`。

## 安全与隐私

- 疑似安全漏洞（越权、注入、凭据泄露）**不要开公开 issue**，发邮件到 xinming-chenniang@qq.com。
- 任何 issue / PR 里都**不要贴 token、授权码、API key、私人聊天原文**；需要贴配置时把敏感字段打码。
- 仓库的硬规则（路由第一道准入必须是 `ctx.connection.requestRejection`、配置上限、不为了文档单独发版）见 [`AGENTS.md`](AGENTS.md) —— 改之前请先读一遍「硬规则」。
