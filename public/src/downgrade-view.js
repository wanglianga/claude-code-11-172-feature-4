// 172-4 降配案跟踪视图：稳定 keyed 行调和 + 焦点保持 + DOM 新增计数。
// 对照附件 dist/app.js 的缺陷：
//   每条通知都 devices.replaceChildren(...) 全量重建 → 行反复进出 DOM、
//   正在键盘核对的行随节点销毁而失焦。
// 本视图的合同：
// 1. 行按设备 id 建立一次，之后只原地改写文本/类名，绝不 remove 再 append；
//    因此整个 122 条通知批次中“新加入 DOM 的设备行”为 0。
// 2. 行节点本身可聚焦（tabIndex=0，支持 ↑/↓ 键盘核对），节点不销毁，
//    焦点自然留在原设备（D3）上；渲染前后再做一次 activeElement 校验兜底。
// 3. MutationObserver 只统计容器内 .dg-row 的 addedNodes，含“移除再加入”
//    的行（移除再加入必然产生新的 added 记录），口径与题面一致。

import { RUNNING, RETURNED, TARGET_SEATS } from './downgrade.js';

const REASON_LABEL = {
  accepted: '接受修订',
  'heartbeat-only': '纯心跳（状态不变）',
  'stale-seq': '旧版本拒绝',
  'unknown-device': '未登记设备拒绝',
  'conflict-same-seq': '同版本冲突拒绝',
};

export class DowngradeView {
  constructor(store, els) {
    this.store = store;
    this.els = els;
    this.rows = new Map(); // id -> 行根节点
    this.rowsAdded = 0; // MutationObserver 实测的设备行新增数（含移除再加入）
    this._lastSummary = null;

    this.observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType === 1 && node.classList?.contains('dg-row')) {
            this.rowsAdded += 1;
          }
        }
      }
    });
    this.observer.observe(els.rows, { childList: true });

    store.subscribe(() => this.render());
  }

  // 每个观测窗口（如一次批次）开始前清零
  resetAddCounter() {
    this.rowsAdded = 0;
  }

  mount() {
    this._buildRows();
    this.render();
    this._wireKeyboard();
  }

  _buildRows() {
    const frag = document.createDocumentFragment();
    for (const id of this.store.order) {
      const row = document.createElement('div');
      row.className = 'dg-row';
      row.tabIndex = 0;
      row.setAttribute('role', 'option');
      row.dataset.device = id;
      row.innerHTML =
        '<span class="dg-id"></span>' +
        '<span class="dg-state"></span>' +
        '<span class="dg-seq"></span>' +
        '<span class="dg-time muted"></span>';
      row.addEventListener('click', () => row.focus());
      this.rows.set(id, row);
      frag.append(row);
    }
    // 唯一一次行加入：初始 5 台；之后批次只更新、不增删
    this.els.rows.append(frag);
  }

  _wireKeyboard() {
    this.els.rows.addEventListener('keydown', (event) => {
      const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
      if (!step) return;
      event.preventDefault();
      const ids = this.store.order;
      const current = ids.indexOf(document.activeElement?.dataset.device);
      const nextIdx = current === -1
        ? (step > 0 ? 0 : ids.length - 1)
        : Math.min(ids.length - 1, Math.max(0, current + step));
      this.rows.get(ids[nextIdx])?.focus();
    });
  }

  // 调和渲染：行集合固定，只做原地更新；记录焦点并在渲染后校验
  render() {
    const focusedId = document.activeElement?.dataset.device || null;
    for (const id of this.store.order) {
      const device = this.store.get(id);
      const row = this.rows.get(id);
      if (!row) continue; // 合同上不会发生：设备集合固定
      row.dataset.state = device.state;
      row.classList.toggle('dg-returned', device.state === RETURNED);
      row.classList.toggle('dg-running', device.state === RUNNING);
      row.querySelector('.dg-id').textContent = id;
      const stateEl = row.querySelector('.dg-state');
      stateEl.textContent = device.state;
      stateEl.className = `dg-state dg-state-${device.state === RETURNED ? 'returned' : 'running'}`;
      row.querySelector('.dg-seq').textContent = `seq ${device.seq}`;
      row.querySelector('.dg-time').textContent = device.updatedAt
        ? `变更于 ${new Date(device.updatedAt).toLocaleTimeString()}`
        : device.heartbeatAt
          ? `心跳 ${new Date(device.heartbeatAt).toLocaleTimeString()}`
          : '生效日基线';
    }
    // 焦点兜底：行节点未被移除时焦点本就不会丢，这里只做断言式保护
    if (focusedId && document.activeElement?.dataset.device !== focusedId) {
      this.rows.get(focusedId)?.focus();
    }
    this._renderStats();
    this._renderLog();
  }

  _renderStats() {
    const s = this.store;
    this.els.stats.innerHTML =
      `降配目标 <b>${TARGET_SEATS}</b> 席 ｜ 真实占用 <b>${s.occupied}</b> 台` +
      `（运行中）｜ 已退回 <b>${s.returnedCount}</b> 台 ｜ 登记 ${s.order.length} 台`;
  }

  _renderLog() {
    const log = this.store.revisionLog;
    if (!log.length) {
      this.els.log.innerHTML = '<p class="muted">暂无通知修订。</p>';
      return;
    }
    this.els.log.innerHTML = log
      .slice(0, 12)
      .map((e) => {
        const cls = e.accepted ? 'log-ok' : e.reason === 'heartbeat-only' ? 'log-hb' : 'log-skip';
        const label = REASON_LABEL[e.reason.split(' ')[0]] || e.reason;
        return `<li class="${cls}">
          ${new Date(e.at).toLocaleTimeString()} · ${e.id} · seq ${e.seq} · ${e.state}
          → <b>${label}</b><span class="reason">（${e.reason}）</span></li>`;
      })
      .join('');
  }

  renderBatchSummary(summary, label) {
    this._lastSummary = summary;
    const parts = [
      `${label}：共 ${summary.total} 条`,
      `接受修订 ${summary.accepted}`,
      `纯心跳 ${summary.heartbeatOnly}`,
      `旧版本拒绝 ${summary.stale}`,
      `批次后真实占用 ${summary.occupied}`,
    ];
    if (summary.firstRelease) {
      parts.push(`首次可见退回：${summary.firstRelease.id}（seq ${summary.firstRelease.seq}）`);
    }
    this.els.status.textContent = parts.join(' ｜ ');
    return parts;
  }

  renderStartResult(attempt) {
    this.els.startResult.dataset.granted = String(attempt.granted);
    this.els.startResult.textContent = attempt.granted
      ? `${attempt.deviceId} 已获新席（${attempt.reason}）`
      : `${attempt.deviceId} 未获新席（${attempt.reason}，当前占用 ${attempt.occupied}/${TARGET_SEATS}）`;
  }
}
