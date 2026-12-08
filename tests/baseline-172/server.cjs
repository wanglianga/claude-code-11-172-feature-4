// 172-4 附件原始实现的基线服务（仅测试使用，零依赖 Node 复刻 lab.py）。
// 延迟语义与附件 dist/lab.json 完全一致：
//   /notices.json 延迟 150ms，/late.json 延迟 350ms；全部响应 no-store。
// 用于在真实 Chromium 中量化附件实现的三个缺陷：
//   1) 每条通知 replaceChildren 全量重建 → 设备行反复进出 DOM；
//   2) 重建销毁聚焦节点 → 正在键盘核对的行失去焦点；
//   3) 不比较 seq，迟到的旧“运行”通知把已退回的 D2 复活成占席。
const { createServer } = require('node:http');
const { readFile } = require('node:fs/promises');
const { extname, join, normalize } = require('node:path');

const ROOT = join(__dirname, 'dist');
const PORT = Number(process.env.PORT || 8124);
const HOST = process.env.HOST || '127.0.0.1';
const DELAY_MS = { '/notices.json': 150, '/late.json': 350 };
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

createServer(async (req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const delay = DELAY_MS[pathname];
  if (delay) await sleep(delay);
  const relative = pathname === '/' ? '/index.html' : pathname;
  const filePath = join(ROOT, normalize(relative).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  try {
    const body = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('404 Not Found');
  }
}).listen(PORT, HOST, () => {
  console.log(`172-4 baseline: http://${HOST}:${PORT}`);
});
