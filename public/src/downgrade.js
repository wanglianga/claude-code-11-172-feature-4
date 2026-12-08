// 172-4 降配案跟踪仓库（纯状态，不碰 DOM）。
// 业务合同（对照题面与附件 dist/app.js 的缺陷实现）：
// 1. 通知按 seq（批次内单调版本号）生效：seq 更低的旧通知一律拒绝，
//    即使它后到（附件 late.json 就是 seq=119 的“运行”旧通知，
//    不得把已按 seq=121 确认的“已退回”复活成占席）。
// 2. 纯心跳（同设备同状态，无论 seq 是否推进）只刷新最近心跳时间，
//    不产生状态修订、不改变占用；多数通知属于这一类。
// 3. 一批通知在仓库内顺序应用、只收集修订结果，批次结束后只发一次
//    变更事件——视图因此每批只做一次 keyed 调和，而不是每条通知
//    都 replaceChildren 全量重建（附件实现的行反复出现/失焦根因）。
// 4. 真实占用 = 状态仍为“运行”的设备数。F 不是本降配案的登记设备，
//    且目标三席下占用未降到上限以内，任何时候都不得取得新席。

export const RUNNING = '运行';
export const RETURNED = '已退回';
export const TARGET_SEATS = 3;

// 生效日基线：D1 已退回，D2 待实际退出，D3–D5 正在使用 → 真实占用 4
export const INITIAL_DEVICES = [
  { id: 'D1', state: RETURNED, seq: 0 },
  { id: 'D2', state: RUNNING, seq: 0 },
  { id: 'D3', state: RUNNING, seq: 0 },
  { id: 'D4', state: RUNNING, seq: 0 },
  { id: 'D5', state: RUNNING, seq: 0 },
];

export class DowngradeStore {
  constructor(initial = INITIAL_DEVICES, now = () => Date.now()) {
    this._now = now;
    this.devices = new Map();
    this.order = [];
    for (const d of initial) {
      this.order.push(d.id);
      this.devices.set(d.id, {
        id: d.id,
        state: d.state,
        seq: d.seq,
        heartbeatAt: null, // 最近一次纯心跳时间
        updatedAt: null, // 最近一次被接受的状态修订时间
      });
    }
    // {at, id, state, seq, accepted, reason}
    this.revisionLog = [];
    // F 的启动核验留痕（无论放行与否都记录）
    this.startAttempts = [];
    this._listeners = new Set();
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit() {
    for (const fn of this._listeners) fn();
  }

  get(id) {
    return this.devices.get(id);
  }

  // 回到生效日基线：两个样本（纯心跳 120 条 / 含回执 122 条）都从同一基线
  // 独立开跑，避免先跑的心跳推进 seq 后干扰后一样本的版本判定。
  reset(initial = INITIAL_DEVICES) {
    this.devices.clear();
    this.order = [];
    for (const d of initial) {
      this.order.push(d.id);
      this.devices.set(d.id, {
        id: d.id,
        state: d.state,
        seq: d.seq,
        heartbeatAt: null,
        updatedAt: null,
      });
    }
    this.revisionLog = [];
    this.startAttempts = [];
    this._emit();
  }

  // 真实占用：仅“运行”设备占席；已退回不占席
  get occupied() {
    let n = 0;
    for (const d of this.devices.values()) if (d.state === RUNNING) n += 1;
    return n;
  }

  get returnedCount() {
    let n = 0;
    for (const d of this.devices.values()) if (d.state === RETURNED) n += 1;
    return n;
  }

  // 单条通知修订，返回修订条目（不发事件，由批次统一发出）
  _applyOne(notice, at) {
    const device = this.devices.get(notice.id);
    const entry = {
      at,
      id: notice.id,
      state: notice.state,
      seq: notice.seq,
      accepted: false,
      reason: '',
      visibleChange: false,
    };
    if (!device) {
      // F 之类的未登记设备绝不借通知入册占席
      entry.reason = 'unknown-device';
      this.revisionLog.unshift(entry);
      return entry;
    }
    if (notice.seq < device.seq) {
      // 逆序旧通知：拒绝，已确认状态保持不变（D2 复活问题的闸门）
      entry.reason = `stale-seq (${notice.seq} < ${device.seq})`;
      this.revisionLog.unshift(entry);
      return entry;
    }
    if (notice.seq === device.seq) {
      if (notice.state === device.state) {
        // 同版本重复：纯心跳，只刷新时间戳，不记为状态修订
        device.heartbeatAt = at;
        entry.reason = 'heartbeat-only';
        return entry;
      }
      entry.reason = 'conflict-same-seq';
      this.revisionLog.unshift(entry);
      return entry;
    }

    // 更新的版本：先推进 seq 与心跳时间
    device.seq = notice.seq;
    device.heartbeatAt = at;
    if (notice.state === device.state) {
      // seq 推进但状态未变：仍是未退出设备的刷新心跳，不产生状态修订
      entry.reason = 'heartbeat-only';
      return entry;
    }
    // 只有“更新版本 + 状态变化”才是被接受的状态修订（如 D2 退出回执）
    device.state = notice.state;
    device.updatedAt = at;
    entry.accepted = true;
    entry.reason = 'accepted';
    entry.visibleChange = true;
    this.revisionLog.unshift(entry);
    return entry;
  }

  // 应用一整批通知，批次结束只发一次变更事件。
  // 返回结构化摘要，供测试与界面直接观测。
  applyBatch(notices) {
    const startedAt = this._now();
    const entries = [];
    let firstRelease = null;
    let accepted = 0;
    let heartbeatOnly = 0;
    let stale = 0;
    for (const notice of notices) {
      const entry = this._applyOne(notice, this._now());
      entries.push(entry);
      if (entry.accepted) accepted += 1;
      if (entry.reason === 'heartbeat-only') heartbeatOnly += 1;
      if (entry.reason.startsWith('stale-seq')) stale += 1;
      if (entry.visibleChange && entry.state === RETURNED && !firstRelease) {
        firstRelease = { id: entry.id, seq: entry.seq, at: entry.at };
      }
    }
    this._emit();
    return {
      startedAt,
      total: notices.length,
      accepted,
      heartbeatOnly,
      stale,
      firstRelease,
      occupied: this.occupied,
      entries,
    };
  }

  // 设备 F 启动核验：F 不在降配案设备清单，且占用未低于目标三席，
  // 两条闸门任意一条都拒绝；本题场景下退出前后均为拒绝。
  tryStartF(deviceId = 'F') {
    const at = this._now();
    let granted = false;
    let reason;
    if (!this.devices.has(deviceId)) {
      reason = 'not-in-downgrade-case';
    } else if (this.occupied >= TARGET_SEATS) {
      reason = `seat-cap (${this.occupied}/${TARGET_SEATS})`;
    } else {
      granted = true;
      reason = 'accepted';
    }
    const attempt = { at, deviceId, granted, reason, occupied: this.occupied };
    this.startAttempts.unshift(attempt);
    this._emit();
    return attempt;
  }
}
