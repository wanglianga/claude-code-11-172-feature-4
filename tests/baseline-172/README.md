# 172-4 基线（附件原件，仅测试对照，非交付功能代码）

本目录内容解包自题目附件 `/task-input/fixture.zip`：

- `dist/`：附件 `dist/` 原样产物（`app.js` / `index.html` / 三个通知样本 / `lab.json`）。
- `server.cjs`：用零依赖 Node 复刻附件 `lab.py` 的静态服务与延迟语义
  （`/notices.json` 150ms、`/late.json` 350ms、全响应 `no-store`），
  供 Playwright 在真实 Chromium 中量化附件实现的缺陷并与修复版对照。

附件实现的缺陷（本批次要修的点）：

1. `process()` 对每条通知都 `devices.replaceChildren(...)` 全量重建行，
   122 条通知导致设备行反复移除再加入 DOM。
2. 重建会销毁正在聚焦的行节点，键盘核对中的行失去焦点。
3. `update()` 不比较 `seq`，迟到的旧“运行”通知（late.json, seq=119）
   覆盖已确认的“已退回”（seq=121），D2 被复活成占席，占用错显为 4。
