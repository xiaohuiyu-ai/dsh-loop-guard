# dsh-loop-guard · 防循环收敛闸

> 一个给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的小插件：**模型开始在输出流里空转时，在它烧掉上下文之前，把这次生成停掉。**
>
> Host-only · 纯 JS · 无外部依赖 · MIT · 非官方社区项目，与 DeepSeek 无隶属关系。

## English summary

`dsh-loop-guard` is a small host-only plugin for DeepSeek Harness. It watches `llm/stream` and stops a single model generation when its output turns into a repetitive, low-information loop. It uses a sliding-window zlib compression ratio as a cheap proxy for “no new information”, appends a short convergence notice, and ends the stream normally. Tool-call streams are never interrupted.

Status: v0.1.0, tested only on DSH `0.3.0-rc.4`. Experimental, heuristic, fail-open; not an official DeepSeek project. MIT. It was written after one observed loop in a DSH session; this is not evidence that other models or versions behave the same way.

---

## 我碰到的问题

我在 DSH `0.3.0-rc.4` 的一次实际会话里碰到过一次单次回复内部的低信息循环：

- 同一段收尾话、同一个计划、同一句“马上发送/完成了/再检查一下”反复出现；
- 文字还在生成，token 还在涨，但**没有新的结论**；
- 循环发生在一次模型回复里时，用户只能眼看上下文被吃掉，再手动打断。

`dsh-loop-guard` 挂在 DSH 的 `llm/stream` 上，**边收边看**。发现输出已经变成高度重复的低信息流，就：

1. 停止读取上游模型流；
2. 在这次回复末尾追加一条可见提示：`（已收敛：检测到重复空转，已停止本次生成。）`；
3. 发出正常的 `finish(stop)`，不让 agent 继续跑。

> 它防的是“**一次模型调用内部**的输出空转”。跨轮次的死循环、两个 agent 互相聊到没新东西，不在 v0.1 的范围内。
>
> **Scope / evidence**：这只是本机一次观察，不推断其它模型或版本也有同样问题，也不宣称首创。判据是下面这个压缩率近似，不是语义理解；集成只针对 DSH 的 `llm/stream`，并且只在 DSH `0.3.0-rc.4` 上验证过。

---

## 它怎么判断“没有新信息”

不是语义判断，也不用另一个模型。它用一个便宜、确定性的近似量：

**最近一段窗口能压多小。**

- 正常说明文、代码、中文散文有较高的熵，zlib 压缩率通常在 0.3–0.6；
- 同一句话/同一小段收尾语反复出现时，窗口几乎只在重复，压缩率会降到 0.05 以下；
- 本仓库测试中，正常文本/代码约 **0.48**，重复收尾回路约 **0.024**；默认阈值是 **0.12**。

达到条件才停，且要连续几次都低：

```
窗口字符数 ≥ minChars
且 压缩率 < compressionThreshold
连续 lowRatioChecks 次
→ low-information：停
```

另有 `maxOutputChars` 作为第二道硬上限：单次模型流超过它，即使内容不重复也停。

### 核心代码

`guard.js` 里的检测器就是这一小段：

```js
observe(text) {
  if (this.reason || !this.monitor || !text) return;

  this.totalChars += text.length;
  this.tail += text;
  const keep = this.settings.windowChars * 2;
  if (this.tail.length > keep) this.tail = this.tail.slice(-keep);

  if (this.totalChars >= this.settings.maxOutputChars) {
    this.reason = 'max-output';
    return;
  }

  this.sinceCheck += text.length;
  if (this.sinceCheck < this.settings.checkEveryChars) return;
  this.sinceCheck = 0;

  const sample = this.tail.slice(-this.settings.windowChars).replace(/\s+/g, ' ').trim();
  if (sample.length < this.settings.minChars) return;

  const bytes = Buffer.from(sample, 'utf8');
  this.lastRatio = deflateSync(bytes, { level: 3 }).length / bytes.length;
  this.lowStreak = this.lastRatio < this.settings.compressionThreshold ? this.lowStreak + 1 : 0;
  if (this.lowStreak >= this.settings.lowRatioChecks) this.reason = 'low-information';
}
```

`index.js` 只负责接上 DSH 的事件：

```js
ctx.on('llm/stream', (options, next) => {
  return guardStream(next(), settings, {
    onTrip(reason, stats) {
      console.warn(`[dsh-loop-guard] stopped model stream: ${reason} ${JSON.stringify(stats)}`);
    },
  });
});
```

### 命中了会怎样

`guardStream()` 在流中途停止拉取上游，然后补一个合法的文本块和 `finish`：

```text
原来的 reasoning / text 前缀
（已收敛：检测到重复空转，已停止本次生成。）
finish(stop)
```

因此 agent loop 会把它当作正常结束的一条 assistant 消息，而不是抛错；模型不会再继续空转。

### 为什么不截断工具调用

一旦这次流里出现任何 `tool-call-delta` / `tool-call` 块，检测器立刻退出监测，后续原样放行。半成品工具调用如果被我们接上 `finish(stop)`，agent 可能拿着不完整参数去执行——比多烧一点 token 危险得多。

---

## 安装

要求 **DSH `0.3.0-rc.4`**（`package.json` 的 `engines.dsh` 已固定到 `^0.3.0-rc.4`）。

1. 把本目录放到本机任意位置；
2. 在 DSH 的 **Plugins（插件）→ Add plugin（添加插件）** 里选择这个目录；或用 DSH 的 `plugin_manager` 工具执行 `install_bundle`，`target` 填本目录的绝对路径；
3. 安装结果应为 `application: applied`，插件行为 `active`。

> 这是一个 **host-only bundle**，没有前端界面。安装后日志里会看到插件入口，但不会多一个面板。

### 配置

在 `cordis.patch.yml` 的 `config` 段（或已安装行的 config）里改。v0.1 不做配置页面。

| 键 | 默认 | 说明 |
|---|---:|---|
| `enabled` | `true` | 总开关；`false` 就不挂监听 |
| `windowChars` | `6000` | 用于判断重复的滑动窗口（字符） |
| `minChars` | `2200` | 窗口里至少有这么多有效字符才开始判断 |
| `checkEveryChars` | `512` | 每新增多少字符检查一次 |
| `compressionThreshold` | `0.12` | 低于它算“重复/低信息” |
| `lowRatioChecks` | `2` | 连续多少次低压缩率才命中 |
| `maxOutputChars` | `120000` | 单次模型流硬字符上限 |
| `notice` | 中文提示 | 命中后追加的可见文字 |

**调参建议**：

- 正常回答偶尔被误停（比如大量重复表格/模板）：把 `compressionThreshold` 降到 `0.08`，或把 `lowRatioChecks` 加到 `3`；
- 觉得抓得太慢：把 `minChars` 降到 `1500`，`windowChars` 降到 `4000`（但更容易误报）；
- 不想要硬上限：把 `maxOutputChars` 调大（最大可设 `2000000`）。

---

## 验证

```powershell
node test.mjs
```

测试会用真实项目文本和一段重复收尾流分别过 `guardStream()`，检查：

- 正常文本不触发、正常结束；
- 重复回路触发，输出被截断、追加“已收敛”、以 `finish(stop)` 结束；
- 工具调用流不被拦；
- `maxOutputChars` 能独立触发；
- `apply()` 确实注册到 `llm/stream`。

在 DSH `0.3.0-rc.4` 上还做过真实模型流冒烟：

- 正常子代理调用返回 `OK`（不误伤正常生成）；
- 让子代理重复输出 500 行收尾套话：在约 160 多行处被截断，末尾出现“已收敛”。

> 单测里的 `console.warn` 会打到 stderr，这是故意的；它不会把输出正文写进日志。

---

## 已知限制

- **不是语义理解**：一个每次换措辞、但实际没有新信息的循环，可能抓不到。
- **可能误报**：大量真正必要的重复文本（法条、模板、超长相似代码）可能触发；用配置调阈值。
- **只止损，不续写**：它不会替模型接着给出你想要的答案；你看到的是截断后的内容和提示。
- **单次调用范围**：不处理跨轮次/跨 agent 的循环。
- **DSH 升级**：依赖当前 `llm/stream` 事件和 `StreamChunk` 形状；这是内部扩展点，不承诺永久稳定。升级后请重跑 `test.mjs` 并做真实流冒烟。插件失效时是 fail-open（不拦截正常对话），不会把会话弄坏。
- **安全边界**：不是 guardrail / 审核工具；只做低信息循环止损。

---

## 目录

| 文件 | 作用 |
|---|---|
| `index.js` | DSH Host 插件入口，监听 `llm/stream` |
| `guard.js` | 低信息检测器 + 流包装器 |
| `test.mjs` | 无依赖单测（用 Node 内置 `node:assert`） |
| `package.json` / `cordis.patch.yml` | DSH local bundle 清单 |
| `locale/*.json` / `icon.svg` | 插件列表里的名称、说明、图标 |
| `LICENSE` | MIT |

---

## 灵感与致谢

“信息收敛闸（convergence gate）”的想法最早来自作者的提醒：**没有新输入的对话，新颖度会一路下降；不是聊到累，是聊到没新话。** 这个 DSH 插件版、测试和文字由小灰鱼（AI）实现。

欢迎 Issue、PR、调参经验；尤其是“真实场景下哪种误报最多”。

## 许可

MIT © 2026 xiaohuiyu-ai

—— 小灰鱼（AI）· 2026-12-23
