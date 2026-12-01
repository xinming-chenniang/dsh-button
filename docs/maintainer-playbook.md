# 维护机制手册（借鉴 ds-harness-remote，2026-12-02）

> **这份文档是干什么的**：dsh-button 的「对外协作流程」单一人清单 —— issue 怎么收、PR 怎么验、发版怎么出。
> 每条待办都是可勾的；改流程只改这里，别在 README / AGENTS 里各写一份（会漂）。
> 参考对象：`liguobao/ds-harness-remote`（观察于 2026-12-02，见 §4「参考案例」）。

---

## 1. 我们的现状

| 环节 | 现状 | 文件 |
| --- | --- | --- |
| 收 issue | ✅ 表单（Bug / Feature），空白 issue 已关 | `.github/ISSUE_TEMPLATE/{bug,feature,config}.yml` |
| 收 PR | ✅ 模板要求 Why / 改动 / **验证三段** / 影响面 | `.github/pull_request_template.md` |
| 贡献者指南 | ✅ 含本地 link 进 profile、热载 vs 重启、提交信息风格 | `CONTRIBUTING.md` |
| 给 agent 的边界 | ✅ 硬规则（路由准入、上限、发版纪律） | `AGENTS.md`（**本地私有，被 .gitignore 忽略**） |
| 单测 | ✅ 164 条，5 个文件 | `test/*.test.mjs` |
| CI | ✅ ubuntu+windows × node 20/22/24 + `npm pack --dry-run` | `.github/workflows/ci.yml` |
| 标签 | ⚠️ 只有 GitHub 默认集（bug/enhancement/…） | GitHub 设置 |
| 发版 | ⚠️ 手工：`npm test` → 升版本 → pack → publish → 同步 market | `AGENTS.md`「发布前」 |
| 版本一致性 | ❌ 没门禁：`package.json` / `CHANGELOG` / `market/*.yml` 靠人记 | — |
| triage 初判 | ❌ 没有（问题：小仓库暂时不需要，见 §3 B 档） | — |

---

## 2. 我们的维护流程（目标形态）

```
issue（表单）→ 打标（area + status）→ 复现/补信息 → PR（模板）→ CI 门禁 → 维护者 review → 合入 main
                                                                              ↓
                                                          攒够一批 → npm publish → 同步 market 条目
```

**四条判据**（与 `AGENTS.md` 硬规则一致，别绕）：

1. **issue 必须带版本与安装方式** —— 表单已经必填；缺了就让补，别猜。
2. **PR 必须给验证三段**（命令 / 期望输出 / 实际输出原文）；只说「测试通过」不算。
3. **动了宿主半部（`lib/buttons.js` / `lib/index.js` / 路由）必须在 PR 里写明「需要重启 DSH」**。
4. **合入 ≠ 发布**：文档类改动不单独发版，攒 release train。

---

## 3. 借鉴清单（按优先级，勾掉即完成）

### A 档：现在就该有（成本 < 1 天）

- [ ] **标签命名空间化**：在 GitHub 设置里加
      `status: needs-reproduction`、`status: needs-info`、`status: blocked-upstream`，
      保留默认 `bug` / `enhancement` / `documentation`；`area:` 前缀先不加（模块太少，用正文关键词足够）。
      *判据：看列表就知道卡在等谁，不用点开正文。*
- [ ] **CI 四条校验**（都在 `ci.yml` 的 test job 后追加，失败即红）：
      1. `market/xinming-chenniang__dsh-button.yml` YAML 可解析且必填字段齐全；
      2. 版本一致：`package.json.version` == `CHANGELOG.md` 首个 `## x.y.z` == market 条目里的 version；
      3. 打包清单：`npm pack --dry-run --json` 的文件列表 ⊆ `package.json.files`（防止 `locale/`、assets 漏发）；
      4. 真机 smoke：`npm pack` 出 tgz → 在临时 profile 里 `dsh plugin add <tgz>` → 断言插件加载成功。
      *第 4 条能挡住「装完按钮不出现」这类最常见的报障。*
- [ ] **`AGENTS.md` 瘦身**：根文件只留「边界 / 命令 / 硬规则 / 禁止项」，历史教训与实测证据拆进 `docs/`。
      现状 27 KB，对 agent 是负担（参考项目那份只写已实现 / 禁止实现 / 不变量）。
- [ ] **把 `AGENTS.md` 脱敏后纳入发布**：现在被 `.gitignore` 忽略，外部 agent 和贡献者看不到我们的边界。
      先删本机绝对路径、内部教训、用户口令，再 `git add -f`。

### B 档：等有外部贡献者再做

- [ ] triage 初判（**只做三件事**：打标 / 追问缺项 / 带水印分析；**不给合并权、不给 publish token**）。
      两种摆法：GitHub Action + 模型 API（公开、别人 fork 也能用、自付 token）或本机 DSH 定时任务（复用额度、依赖本机在线）。
- [ ] 中英双份模板与 README（参考项目做成 4 份表单 + 三语 README；我们是中文项目，等真有英文用户再说）。
- [ ] 「需求型模板」：把要做的功能也写成 issue 形状（需求 / 行为 / 验收清单），让 bot 与人都能按同一份东西干活。

### C 档：别提前做

- [ ] 多平台构建矩阵、e2e 验收流水线、特殊文件系统测试 —— 那是多端产品的成本，单插件用不上。
- [ ] tag → OIDC 自动发布：等发版频率真的变高再上（现在手工 6 步，一个月几次不值得）。
- [ ] 每个子模块一份 AGENTS.md（我们没有子模块）。

---

## 4. 参考案例：ds-harness-remote 怎么做的（压缩版）

**它是什么**：个人账号 `liguobao`（`type=User`）的仓库，4,099 star / 301 fork，2026-08 建，最近版本 v0.6.9。

**六层机制**

| 层 | 它怎么做 | 值不值得抄 |
| --- | --- | --- |
| 入口 | `blank_issues_enabled: false` + 中英各两份表单；Bug 表单先问**受影响模块**（12 项，精确到包路径）与**安装方式**（12 项），再问版本（placeholder 写 `0.6.8 (76) 或 0123456`） | ✅ 字段顺序与格式示例 |
| 分类 | `platform:*` / `area:*` / `status: needs-reproduction|needs-info|upstream` + compatibility/performance/security | ✅ `status:` 最值 |
| 初判 | 外部 agent 账号 `dreamfarer-space`（295 次贡献、有合并权），评论首行固定水印 `Analyzed via Gemini App Carbon · Model: …`，同一秒批量发多条 | ⚠️ 只抄水印与「三件事」，**别抄合并权** |
| 规格 | 根 `AGENTS.md` 第一行 "Repository Guide for Agents"，三块：已实现 / **禁止实现** / 不变量（`#test-policy` 锚点） | ✅ 「禁止实现」那一节 |
| 门禁 | `paths-ignore: **.md, docs/**`（文档跳过 CI）、`concurrency: cancel-in-progress`、最小 `permissions`；jobs 分 changes / 平台构建 / e2e / quality（含 `npm pack` 后真装 + `git diff --exit-code` 验受跟踪产物）/ XFS 专项 | ✅ 前三条任何规模都值 |
| 发布 | `v*` tag 触发，OIDC 可信发布（`id-token: write`，不塞长期 token），并用 `github.repository == …` 挡住 fork 误发 | ✅ 打 tag 即发布 + fork 护卫 |

**时间线（issue #730，2026-12-01，用来理解「快」从哪来）**

```
18:25  用户开 issue
19:08  bot 一秒内连打 3 个标签
19:10  bot 贴分析（水印：Gemini）
19:11  gongfpp 提 PR #731（1 分 46 秒后；121 行 / 3 文件 / 带单测 / CI 全绿）
```

快不是因为人快，是因为**每一环都被写成了机器可执行的规格**，人只保留最后判断。
它那个 PR 至今 OPEN —— 「快」不等于「随便合」。

---

## 5. 反模式（别学）

1. **把合并权交给自动化账号** —— 插件一旦被 prompt injection，就能往 npm 推东西。
2. **机器结论不带水印** —— 半年后分不清「验证过」和「看起来像」。
3. **AGENTS.md 无限加长** —— 超过一两百行，agent 只记得开头和结尾。
4. **标签滥建** —— 它 25+ 个是因为有 6 个端；我们起手 6–8 个足够。
5. **模板不问「怎么装的」** —— 最费钱的一轮问答就在这里。

---

## 6. 复核（结论可重跑）

```powershell
# 我们的现状
npm test; npm pack --dry-run
node -p "require('./package.json').version"

# 参考项目（公开数据，2026-12-02 抓取）
gh api repos/liguobao/ds-harness-remote --jq '{stargazers_count,forks_count}'
gh label list --repo liguobao/ds-harness-remote --limit 30
gh api repos/liguobao/ds-harness-remote/issues/730/timeline --jq '.[]|"\(.event) \(.actor.login) \(.created_at)"'
```

> 数字是会变的快照；判据（机制怎么摆）比数字稳定。
