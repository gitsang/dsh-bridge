# 尾窗 + 游标：会话历史的窗口化传输设计

状态：设计稿（未实现）。前置改动已落地：wire projection（去 signature/tools、工具输出截断，
`src/wire.js`）、SSE snapshot 只发 header、列表只摘要已导入文件。

实测基线（本机 2692 条消息的真实 Pi 会话）：

| 方案 | 原始 | gzip |
| --- | --- | --- |
| wire projection 之后（现状） | 3.99 MB | 0.82 MB |
| 尾窗 100 条 | ~0.33 MB | ~0.14 MB |
| 尾窗 40 条 | ~0.17 MB | ~0.09 MB |

客户端侧（Chromium 390×844，6× CPU 降频 ≈ 中端手机）：全量 2453 行 layout 6.0 s；
只渲染最后 100 条时 layout 0.35 s。**窗口化同时吃掉传输和布局两个大头**，这也是它排在
客户端虚拟化之前的原因。

参照实现（均已核对源码）：

- dsh 原生：`session/page` 反向游标 `beforeSeq`，`DEFAULT_MAX_MESSAGES = 50`，
  turn 对齐 `turnWindow {minMessages, minTurns}`；客户端 `HISTORY_PAGE_OPTIONS =
  {maxMessages: 500, turnWindow: {minMessages: 50, minTurns: 2}}`；mux 断线从
  `resumeCursor` 恢复。
- Orca：`DESKTOP_READ_WINDOW = 300` / `MOBILE_NATIVE_CHAT_DEFAULT_WINDOW = 40`，
  `hasMore` + `beforeOffset`（文件字节偏移），每次「加载更早」+200。
- Paseo：`direction: tail|before|after` + `cursor {epoch, seq}`，客户端页大小 40，
  SQLite 索引 O(limit) 取页。

## 目标 / 非目标

目标：

1. 打开会话只传尾部窗口（默认最近 ~100 条消息，按轮对齐），首包 ≤ ~0.35 MB。
2. 向上滚动按需回填更早历史，游标保证页间连续、不重不漏。
3. 四个引擎（Pi / Codex / OpenCode / DSH）共用同一浏览器协议；引擎内部实现可以不同。
4. 不破坏现有能力：stats 折叠、搜索、归档、live SSE、`history-message` 导出。

非目标：

- 不做 DOM 虚拟化（窗口化后行数 ~100，收益已被吃掉；留作后续独立议题）。
- 不改 SSE 事件协议（live 增量本来就是增量的）。
- 不引入服务端常驻索引/SQLite（Pi/Codex 是 JSONL 文件，先做文件级方案；见「缓存」）。

## 核心难点：Pi 的树形历史没有天然 seq

dsh/Paseo 的游标建立在 append-only 日志的 `seq` 上。Pi 的 JSONL 是
`id/parentId` 树，transcript 是「最新叶子回溯到根」的 current branch
（`src/backends/pi/session-store.js` `currentBranch()`）。两个后果：

1. **不能用文件字节偏移当游标**（Orca 可以，因为 Codex rollout 是线性 append；
   Pi 分支切换会让同一偏移指向不同 branch）。
2. branch 本身会变：用户在 Pi 里切分支/回退后，同一会话的「第 N 条」含义变了。

### 方案：branch 指纹 + branch 内序号

给每次 read 计算两个值：

- `branchId`：current branch 叶子 entry 的 `id`（Pi entry id 全局唯一）。叶子不变
  ⇒ branch 不变（append 只会在叶子后追加新叶子；见下方「epoch 失效」）。
- `epoch`：`hash(叶子id + 文件size + mtimeNs)` 的短串。任何文件变化都换 epoch，
  客户端发现 epoch 变了就整窗重取（等价 Paseo 的 `timeline.replacement`）。

游标 = `{ epoch, index }`，`index` 是消息在 current branch `messages[]` 里的下标
（含 toolResult，与现有 transcript 折叠口径一致）。服务端按 index 切窗，客户端按
epoch 校验连续性。

简化取舍：**首版不做跨 append 的 epoch 续读**。打开中的会话由 live SSE 增量补齐；
detached 会话重新打开时 epoch 变了就重取尾窗（成本 = 一个尾窗，可接受）。这避免了
「文件在分页途中被 Pi 追加」的一致性问题——Orca 用 replacement 帧、Paseo 用
epoch 失效，本质相同，我们先用最粗粒度但绝对安全的版本。

### 各引擎的游标实现

| 引擎 | 页切分 | 游标 | 备注 |
| --- | --- | --- | --- |
| Pi | `readPiSession` 后按 `messages[]` index 切 | `{epoch, index}` | 解析仍是全文件（~180 ms），窗口只省传输/渲染；服务端缓存见下 |
| Codex | rollout 线性，可按 index 切；后续可优化为倒读文件尾 | 同上 | 与 Orca 的 beforeOffset 等价但更稳（不暴露字节偏移） |
| OpenCode | SQLite 已有行序，`LIMIT/OFFSET` 或 rowid 游标 | 同上（epoch = db 修订） | 读本来就是查询，窗口化顺带减少序列化 |
| DSH | 远端本来就有 `session/page(beforeSeq)` | 直接透传 `beforeSeq` | `readSession` 现在从尾向前读全量（`readHistory`），改为只读一页 + `hasMore` |

统一原则：**浏览器只见一种游标协议**；DSH 引擎内部把 `beforeSeq` 映射进来，其余引擎
用 index。协议字段见下。

## HTTP 协议

`GET /api/bridge/session?key=…` 增加可选参数：

```text
?window=<n>        尾窗消息数上限，默认 100，钳到 [20, 500]
?before=<index>    回填页：取 index < before 的更早消息
?limit=<n>         回填页大小，默认 100
```

响应（新增字段，旧字段不变）：

```jsonc
{
  "ok": true,
  "session": { /* header + messages（仅窗口内） */ },
  "window": {
    "epoch": "a1b2c3",        // branch 指纹；变了 ⇒ 客户端整窗重取
    "baseIndex": 2592,         // 本窗口第一条消息的全局 index
    "endIndex": 2692,          //  exclusive，= 当前消息总数
    "hasOlder": true,          // baseIndex > 0
    "totalMessages": 2692      // 供 UI 显示「已加载 x / y」
  },
  "attached": false,
  "activity": { … }
}
```

回填请求 `?before=2592&limit=100` 返回同形状，`window.baseIndex` 前移。
`epoch` 不匹配当前文件状态时返回 `409 { error: "session changed", epoch }`，
客户端丢弃旧窗、重取尾窗（不做静默拼接——宁可重取也不串页）。

按轮对齐（抄 dsh 的 turnWindow 语义，防止把一轮劈成两半）：

- 尾窗：从尾部收 ≥ `window` 条消息，且至少包含 2 个 user 轮起点；上限 500。
- 回填页：同样至少对齐到 1 个 user 轮起点。
- 实现上就是在 index 切点向前找最近的 `role === 'user'` 边界，O(页大小)。

### 兼容性

- 不带 `window` 参数 = 现状全量（wire projection 后）。旧客户端零改动可用。
- `history-message`（导出/搜索用全文）保持全量语义，不走窗口。
- stats：`deriveBridgeStats` 现在折叠全量 messages。窗口化后 host 在
  `sessionFor` 时顺手算好 `stats`（全量折叠一次，~ms 级）放进响应，客户端优先用
  host stats；live 时仍走 `/stats`。这避免「只加载了尾窗 ⇒ token 统计变小」的回归。

## 客户端

`openSession()`（src/client.js）：

1. 首次取 `?window=100`；`setTranscript(historyItems(session))`，记录
   `windowRef = { epoch, baseIndex, hasOlder }`。
2. transcript 顶部渲染「加载更早」行（dsh 同款按钮，`hasOlder` 时显示），点击
   `?before=baseIndex&limit=100`，把返回 messages **prepend** 进 transcript。
3. 滚动锚点：prepend 前记录 `scrollHeight`，prepend 后
   `scrollTop += newScrollHeight - oldScrollHeight`，视口不跳。这是唯一容易做错的
   交互点，需要真机验证。
4. epoch 失效（409 或 live 事件提示会话被外部改写）：整窗重取并滚到底。
5. 搜索（sidebar 全局搜索）仍走 host 全量路径，不受窗口影响。

live 回合：SSE 增量 append 到尾窗之后，`endIndex` 随之前移；`hasOlder` 不变。
切会话/重连逻辑不变（任务 1 已把 snapshot 减到 header）。

## 服务端缓存（第二阶段，可选）

窗口化不减少 Pi 的全文件解析（~180 ms/次）。回填页每页都重解析会浪费，加一个
小 LRU：

- key：`文件路径`；value：`{ revision: dev:ino:size:mtimeNs, parsed }`（抄 dsh
  `dsh-session-query` 的 revision 口径）。
- 容量 3–5 个会话（一个 10 MB 会话解析后 heap ~60 MB，容量必须小）。
- 命中且 revision 未变 ⇒ 直接切窗，回填页 <5 ms；未命中 ⇒ 重解析。
- epoch 直接从 revision 派生，缓存与游标共用同一失效判据。

## 实施切分（建议 3 个 PR）

1. **协议 + Pi/Codex 尾窗**：`window/before/limit` 参数、epoch、按轮对齐、
   host stats 前置；客户端尾窗 + 「加载更早」+ 滚动锚点。DSH/OpenCode 暂走全量
   （协议字段给 `hasOlder:false`），行为不回归。
2. **DSH 透传 + OpenCode 查询窗口**：DSH 引擎 `readSession` 改单页 + 透传
   `beforeSeq`；OpenCode 用 rowid 游标。
3. **LRU 缓存 + epoch 失效细化**：revision 缓存；把「append 不换窗」做成增量
   （epoch 只在 branch 切换/文件重写时失效，纯 append 允许续读）。

每步验收：现有 281 个测试全绿 + 新增窗口协议测试（尾窗边界、轮对齐、epoch 409、
prepend 连续性）+ 真机（手机浏览器）打开 2692 条会话首屏 < 1.5 s。

## 风险与开放问题

- **Pi branch 切换的 epoch 抖动**：用户在 Pi CLI 里频繁切分支时，浏览器每次回填
  都可能 409 重取。可接受（重取 = 一个尾窗），但要在 UI 上给一句提示而不是静默闪。
- **toolResult 与 assistant 的 index 口径**：必须与 `historyItems()` 的折叠口径
  完全一致（toolResult 不单独成行但占 index），否则「加载更早」会错位。测试要
  覆盖含 toolResult 的边界页。
- **窗口默认值**：100 条 ≈ 0.33 MB / 85 行 DOM，是传输与「打开就能看到最近几轮」
  的折中；Orca mobile 用 40 更激进。建议默认 100、设置项暴露 40/100/300。
- **Codex 倒读优化**（Orca 式 64 KiB 块从 EOF 倒扫）留到 LRU 之后再做：有 LRU 时
  解析成本已被缓存吃掉，倒读的收益只剩冷启动一次。