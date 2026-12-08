/*
 * 172-4 降配案跟踪 · 真实 Chromium 复验（Playwright + 预装 Chromium）。
 * 运行：NODE_PATH=/opt/node-22/lib/node_modules node tests/run-downgrade-tests.cjs
 *
 * 复验题面全部要点：
 *  基线（附件原始实现 tests/baseline-172/dist/app.js）：
 *   J1 纯心跳 120 条：每条通知全量重建，5 台 × 120 次 = 600 个行被新加入 DOM
 *   J2 122 条通知：5 台 × 122 次 = 610 个行被新加入 DOM（移除再加入同样计入）
 *   J3 重建销毁聚焦节点：键盘核对中的 D3 失去焦点
 *   J4 不比较 seq：late.json 旧“运行”通知把已退回 D2 复活，占用错显为 4
 *  修复版（本交付 public/）：
 *   K1 生效日基线：D1 已退回、D2–D5 运行，真实占用 4，DOM 恒为 5 行
 *   K2 纯心跳批次：新加入 DOM 行 0、占用仍 4、120 条全部判为纯心跳
 *   K3 D3 键盘焦点在纯心跳批次后仍是同一节点
 *   K4 122 条批次：新加入 DOM 行 0（≤100），回执后 D2 显示已退回、占用 3
 *   K5 退出回执到达后“首次可见变化”即 D2 已退回/占用 3；迟到旧通知被拒后不变
 *   K6 D3 焦点在 122 条处理后仍是同一节点
 *   K7 F 在退出前后均未获新席（未登记 + 占用未低于目标三席，双闸门留痕）
 *   K8 批次幂等：再接收一次，状态/占用不回退，仍无新行加入
 */
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const SHOT_DIR = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const NODE = '/opt/node-22/bin/node';
const LAUNCH_ARGS = ['--no-sandbox', '--disable-dev-shm-usage'];

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail: detail ?? '' });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer(script, cwd, port) {
  const child = spawn(NODE, [script], {
    cwd,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return { child, base: `http://127.0.0.1:${port}` };
}
function kill(child) {
  try { child.kill('SIGTERM'); } catch { /* noop */ }
}

// 在附件原始页安装行新增观测：#devices 下任何带 data-device 的新增 <p> 都计数
async function installBaselineProbe(page) {
  await page.evaluate(() => {
    window.__dgProbe = { added: 0, resets: [] };
    const target = document.querySelector('#devices');
    new MutationObserver((muts) => {
      for (const m of muts) {
        for (const node of m.addedNodes) {
          if (node.nodeType === 1 && node.dataset && node.dataset.device) {
            window.__dgProbe.added += 1;
          }
        }
      }
    }).observe(target, { childList: true });
    window.__dgProbe.reset = () => {
      window.__dgProbe.resets.push(window.__dgProbe.added);
      window.__dgProbe.added = 0;
    };
  });
}

async function runBaseline(browser) {
  console.log('\n=== J. 附件原始实现基线（缺陷量化）===');
  const server = startServer(path.join(ROOT, 'tests/baseline-172/server.cjs'), ROOT, 8126);
  await sleep(500);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await page.goto(server.base, { waitUntil: 'load' });
  await page.waitForSelector('#devices [data-device]');
  await installBaselineProbe(page);

  const initial = await page.evaluate(() => ({
    occupied: document.querySelector('output').textContent,
    rows: document.querySelectorAll('#devices [data-device]').length,
  }));

  // 用程序式 click 触发，避免按钮自身抢焦点；D3 先取得键盘焦点
  await page.locator('#devices [data-device="D3"]').focus();
  const focusBefore = await page.evaluate(() => document.activeElement?.dataset.device || null);
  await page.evaluate(() => window.__dgProbe.reset());
  await page.evaluate(() => document.querySelector('#heartbeat').click());
  await page.waitForFunction(() => document.querySelector('output').dataset.finished === '120', null, { timeout: 8000 });
  const afterHeartbeat = await page.evaluate(() => ({
    added: window.__dgProbe.added,
    focus: document.activeElement?.dataset.device || null,
    occupied: document.querySelector('output').textContent,
    rows: document.querySelectorAll('#devices [data-device]').length,
  }));

  await page.locator('#devices [data-device="D3"]').focus();
  await page.evaluate(() => window.__dgProbe.reset());
  await page.evaluate(() => document.querySelector('#sync').click());
  await page.waitForFunction(() => document.querySelector('output').dataset.finished === '122', null, { timeout: 8000 });
  const afterSync = await page.evaluate(() => ({
    added: window.__dgProbe.added,
    focus: document.activeElement?.dataset.device || null,
    occupied: document.querySelector('output').textContent,
    d2: document.querySelector('#devices [data-device="D2"]').textContent,
    rows: document.querySelectorAll('#devices [data-device]').length,
  }));
  await page.evaluate(() => document.querySelector('#start').click());
  const fResult = await page.locator('#result').textContent();
  await page.screenshot({ path: path.join(SHOT_DIR, 'dg-baseline-after-sync.png') });

  check('J0 基线初始真实占用为 4', initial.occupied.includes('4'), initial.occupied);
  check('J1 基线纯心跳 120 条导致 600 个设备行新加入 DOM（5 台×120 次重建）',
    afterHeartbeat.added === 600, `实测 ${afterHeartbeat.added} 行`);
  check('J2 基线 122 条通知导致 610 个设备行新加入 DOM',
    afterSync.added === 610, `实测 ${afterSync.added} 行`);
  check('J3 基线全量重建使 D3 键盘焦点丢失',
    focusBefore === 'D3' && afterHeartbeat.focus !== 'D3' && afterSync.focus !== 'D3',
    `处理前焦点=${focusBefore}，心跳后=${afterHeartbeat.focus}，通知后=${afterSync.focus}`);
  check('J4 基线旧通知复活 D2：最终仍显示运行且占用为 4',
    afterSync.d2.includes('运行') && afterSync.occupied.includes('4'),
    `${afterSync.d2} ｜ ${afterSync.occupied}`);
  check('J5 基线 F 启动结果（占用未降，拒绝仅属巧合）',
    fResult === 'F 未获新席', fResult);

  await context.close();
  kill(server.child);
  return { initial, afterHeartbeat, afterSync, fResult };
}

async function runFixed(browser) {
  console.log('\n=== K. 修复版降配跟踪真实浏览器复验 ===');
  const server = startServer(path.join(ROOT, 'server.js'), ROOT, 8125);
  await sleep(700);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.route('**/*', (route) => {
    route.continue({ headers: { ...route.request().headers(), 'Cache-Control': 'no-cache' } });
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto(server.base, { waitUntil: 'load' });
  await page.waitForSelector('#dg-rows .dg-row');

  // K1 生效日基线
  const baseline = await page.evaluate(() => {
    const app = window.__SEAT_APP__;
    return {
      domRows: document.querySelectorAll('#dg-rows .dg-row').length,
      occupied: app.downgrade.store.occupied,
      returned: app.downgrade.store.returnedCount,
      d1: app.downgrade.store.get('D1').state,
      d2: app.downgrade.store.get('D2').state,
      stats: document.querySelector('#dg-stats').textContent.replace(/\s+/g, ' ').trim(),
    };
  });
  check('K1 生效日基线：5 行在 DOM、真实占用 4、D1 已退回/D2 运行',
    baseline.domRows === 5 && baseline.occupied === 4 && baseline.returned === 1
      && baseline.d1 === '已退回' && baseline.d2 === '运行',
    JSON.stringify(baseline));

  // F 启动核验（退出前）
  const fBefore = await page.evaluate(() => window.__SEAT_APP__.downgrade.tryStartF());
  check('K7a 退出前 F 未获新席（未登记设备闸门）',
    fBefore.granted === false && fBefore.reason === 'not-in-downgrade-case',
    JSON.stringify(fBefore));

  // K2/K3 纯心跳批次：同一 evaluate 内比较焦点节点同一性
  const hb = await page.evaluate(async () => {
    const app = window.__SEAT_APP__;
    app.downgrade.focusDevice('D3');
    const nodeBefore = document.activeElement;
    // 真实键盘 ↑/↓ 核对一遍再回到 D3
    nodeBefore.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    const afterDown = document.activeElement?.dataset.device;
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    const afterUp = document.activeElement?.dataset.device;
    const snap = await app.downgrade.runHeartbeatBatch();
    return {
      afterDown,
      afterUp,
      snap,
      sameFocusNode: document.activeElement === nodeBefore,
      focusDevice: document.activeElement?.dataset.device || null,
      domRows: document.querySelectorAll('#dg-rows .dg-row').length,
      counterText: document.querySelector('#dg-rows-added').textContent,
      d2: app.downgrade.store.get('D2').state,
    };
  });
  check('K2 纯心跳 120 条：新加入 DOM 行为 0、占用仍为 4、全部判为纯心跳',
    hb.snap.rowsAdded === 0 && hb.snap.occupied === 4
      && hb.snap.summary.heartbeatOnly === 120 && hb.snap.summary.accepted === 0,
    `新增=${hb.snap.rowsAdded}，占用=${hb.snap.occupied}，摘要=${JSON.stringify(hb.snap.summary)}`);
  check('K3 纯心跳后 D3 焦点仍是同一 DOM 节点，且 DOM 恒为 5 行',
    hb.sameFocusNode && hb.focusDevice === 'D3' && hb.domRows === 5
      && hb.afterDown === 'D4' && hb.afterUp === 'D3' && hb.counterText === '0',
    `焦点=${hb.focusDevice}，同节点=${hb.sameFocusNode}，DOM=${hb.domRows}，键盘 D3→${hb.afterDown}→${hb.afterUp}`);

  // 两个样本从同一生效日基线独立开跑（与附件两个按钮各自的语义一致）
  await page.evaluate(() => {
    window.__SEAT_APP__.downgrade.reset();
    window.__SEAT_APP__.downgrade.focusDevice('D3');
  });

  // K4/K5/K6 122 条通知（121 + 迟到 1）
  const sync = await page.evaluate(async () => {
    const app = window.__SEAT_APP__;
    app.downgrade.focusDevice('D3');
    const nodeBefore = document.activeElement;
    const snap = await app.downgrade.runDowngradeSync();
    const d2Row = document.querySelector('#dg-rows .dg-row[data-device="D2"]');
    return {
      snap,
      sameFocusNode: document.activeElement === nodeBefore,
      focusDevice: document.activeElement?.dataset.device || null,
      domRows: document.querySelectorAll('#dg-rows .dg-row').length,
      counterText: document.querySelector('#dg-rows-added').textContent,
      d2RowText: d2Row.textContent.replace(/\s+/g, ' ').trim(),
      d2RowState: d2Row.dataset.state,
      stats: document.querySelector('#dg-stats').textContent.replace(/\s+/g, ' ').trim(),
      status: document.querySelector('#dg-status').textContent.replace(/\s+/g, ' ').trim(),
    };
  });
  check('K4 122 条通知处理后新加入 DOM 行仍为 0（题面上限 100）',
    sync.snap.rowsAdded === 0 && sync.domRows === 5 && sync.counterText === '0',
    `新增=${sync.snap.rowsAdded}，当前 DOM=${sync.domRows}，计数器=${sync.counterText}`);
  check('K4b 处理后 D2 已退回（seq 121）、真实占用降为 3、已退回 2 台',
    sync.snap.d2.state === '已退回' && sync.snap.d2.seq === 121
      && sync.snap.occupied === 3 && sync.snap.returned === 2,
    `D2=${JSON.stringify(sync.snap.d2)}，占用=${sync.snap.occupied}，退回=${sync.snap.returned}`);
  check('K5 退出回执到达后首次可见变化即 D2 已退回/占用 3，迟到旧通知被拒绝（stale=1）且结果不变',
    sync.snap.releaseVisibleChange
      && sync.snap.releaseVisibleChange.deviceRow.includes('已退回')
      && sync.snap.releaseVisibleChange.occupied === 3
      && sync.snap.staleCount === 1
      && sync.d2RowState === '已退回' && sync.snap.occupied === 3,
    `首次可见=${JSON.stringify(sync.snap.releaseVisibleChange)}，stale=${sync.snap.staleCount}，行=${sync.d2RowText}`);
  check('K6 122 条处理后 D3 焦点仍是同一 DOM 节点',
    sync.sameFocusNode && sync.focusDevice === 'D3',
    `焦点=${sync.focusDevice}，同节点=${sync.sameFocusNode}`);
  await page.screenshot({ path: path.join(SHOT_DIR, 'dg-fixed-after-sync.png') });

  // K7 F 退出后再次核验
  const fAfter = await page.evaluate(() => window.__SEAT_APP__.downgrade.tryStartF());
  const fText = await page.locator('#dg-start-result').textContent();
  check('K7b 退出后 F 仍未获新席（未登记 + 占用 3/3 达目标上限，双闸门留痕）',
    fAfter.granted === false && fAfter.reason === 'not-in-downgrade-case'
      && fText.includes('F 未获新席'),
    `${JSON.stringify(fAfter)} ｜ ${fText}`);

  // K8 幂等：再接收一次 122 条，状态不回退、无新行
  const rerun = await page.evaluate(async () => {
    const app = window.__SEAT_APP__;
    const snap = await app.downgrade.runDowngradeSync();
    return {
      rowsAdded: snap.rowsAdded,
      occupied: app.downgrade.store.occupied,
      d2State: app.downgrade.store.get('D2').state,
      d2Seq: app.downgrade.store.get('D2').seq,
      focus: document.activeElement?.dataset.device || null,
    };
  });
  check('K8 重放批次幂等：D2 保持已退回 seq121、占用 3、无新行加入、D3 焦点不变',
    rerun.d2State === '已退回' && rerun.d2Seq === 121 && rerun.occupied === 3
      && rerun.rowsAdded === 0 && rerun.focus === 'D3',
    JSON.stringify(rerun));
  check('K9 全程无页面运行时错误（pageerror）', pageErrors.length === 0, pageErrors.join('；'));

  // 新上下文冷开复验关键路径
  console.log('\n=== 复验轮次：新上下文重跑 122 条关键路径 ===');
  await context.close();
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page2 = await ctx2.newPage();
  await page2.goto(server.base, { waitUntil: 'load' });
  await page2.waitForSelector('#dg-rows .dg-row');
  const cold = await page2.evaluate(async () => {
    const app = window.__SEAT_APP__;
    app.downgrade.focusDevice('D3');
    const hbSnap = await app.downgrade.runHeartbeatBatch();
    // 回到生效日基线后独立跑 122 条样本
    app.downgrade.reset();
    app.downgrade.focusDevice('D3');
    const syncSnap = await app.downgrade.runDowngradeSync();
    return {
      hbAdded: hbSnap.rowsAdded,
      syncAdded: syncSnap.rowsAdded,
      occupied: app.downgrade.store.occupied,
      d2: app.downgrade.store.get('D2').state,
      focus: document.activeElement?.dataset.device || null,
      totalAdded: app.downgrade.view.rowsAdded,
    };
  });
  check('复验 冷开重跑：两批合计新增 0 行、占用 3、D2 已退回、焦点留 D3',
    cold.hbAdded === 0 && cold.syncAdded === 0 && cold.totalAdded === 0
      && cold.occupied === 3 && cold.d2 === '已退回' && cold.focus === 'D3',
    JSON.stringify(cold));
  await page2.screenshot({ path: path.join(SHOT_DIR, 'dg-fixed-rerun.png') });
  await ctx2.close();

  kill(server.child);
  return { baseline, heartbeat: hb, sync, fBefore, fAfter, rerun, cold };
}

(async () => {
  const browser = await chromium.launch({ args: LAUNCH_ARGS });
  try {
    const baseline = await runBaseline(browser);
    const fixed = await runFixed(browser);
    const failed = results.filter((r) => !r.ok);
    // 精简快照：去掉逐条 entries（上千条），只保留批次级摘要
    const strip = (v) => {
      if (Array.isArray(v)) return v.map(strip);
      if (v && typeof v === 'object') {
        const out = {};
        for (const [k, val] of Object.entries(v)) {
          if (k === 'entries') continue;
          out[k] = strip(val);
        }
        return out;
      }
      return v;
    };
    const summary = {
      generatedAt: new Date().toISOString(),
      passed: results.length - failed.length,
      failed: failed.length,
      checks: results,
      measurements: strip({ baseline, fixed }),
    };
    fs.writeFileSync(path.join(__dirname, 'downgrade-report.json'), JSON.stringify(summary, null, 2));
    console.log(`\n合计 ${results.length} 项：通过 ${results.length - failed.length}，失败 ${failed.length}`);
    console.log('报告已写入 tests/downgrade-report.json，截图位于 tests/screenshots/');
    process.exitCode = failed.length ? 1 : 0;
  } catch (err) {
    console.error('测试执行异常：', err);
    process.exitCode = 2;
  } finally {
    await browser.close();
  }
})();
