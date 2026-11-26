// ============================================================
// 马嘉棋2 - 双人联机服务器（多房间 + 观战版）
// 主机权威架构：房主(红方)浏览器运行全部逻辑，蓝方只发指令收状态，
//              观战者只收状态（收的是"完整状态"：双方手牌 / 指挥点 / 挂起反制 / 全部战报）
// 本服务器只做：静态托管 HTML + WebSocket 房间管理与消息转发（不含任何游戏逻辑）
//
// 页面路由（2026-10-05 第八批起）：
//   /                        → 主页（3 个按钮 + 房间号输入框）
//   /doc                     → 项目说明文档（markdown 渲染页）
//   /deck   (/deck_builder.html) → 卡组编辑器
//   /play/<房间号>            → 自动分房：空房→房主，已有房主→蓝方，满员→观战
//   /watch/<房间号>           → 强制观战
//   /host/<房间号> /join/<房间号> → 强制房主 / 强制蓝方（局域网脚本与旧链接沿用）
//   WebSocket: /ws/<房间号>?want=auto|host|blue|watch
//   兼容旧写法：/?host 与 /?join（默认房间 "1"）
// ============================================================
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec } = require('child_process');
const { WebSocketServer } = require('ws');

// 端口可自定义：命令行参数 > 环境变量 PORT > 默认 3000
// 例：node server.js 8080   /   set PORT=8080 && node server.js
// 云托管（如 WorkBuddy 发布）会注入 PORT，此时自动关闭"自动开浏览器"。
const PORT = Number(process.argv[2] || process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const ROOT = __dirname;
const DEPLOYED = !!process.env.PORT;   // 云托管环境

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8'
};

// 对局页：/play/<房间号>、/room/<房间号>、/host/…、/join/…、/watch/…
const PAGE_RE = /^\/(?:play|room|host|join|watch)\/[A-Za-z0-9_-]{1,32}\/?$/;

function sendFile(res, file, type) {
  let body;
  try { body = fs.readFileSync(path.join(ROOT, file)); }
  catch (e) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('找不到文件：' + file);
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

// ---- HTTP 静态托管 ----
// 每次请求重新读取 HTML，便于修改后无需重启服务器即可生效
const httpServer = http.createServer((req, res) => {
  let pathname;
  try { pathname = decodeURIComponent((req.url || '/').split('?')[0]); }
  catch (e) { pathname = '/'; }

  // 主页：/ 与 /index.html
  if (pathname === '/' || pathname === '/index.html' || pathname === '/home') {
    sendFile(res, 'home.html', MIME['.html']);
    return;
  }
  // 项目说明文档（自带 markdown 渲染）
  if (pathname === '/doc' || pathname === '/doc.html' || pathname === '/docs') {
    sendFile(res, 'doc.html', MIME['.html']);
    return;
  }
  // 卡组编辑器（/deck 是短链）
  if (pathname === '/deck') {
    sendFile(res, 'deck_builder.html', MIME['.html']);
    return;
  }
  // 对局页：/play/<房间号> 等，房间号与角色由前端从 URL 解析
  if (PAGE_RE.test(pathname)) {
    sendFile(res, 'ma_jia_qi_2.html', MIME['.html']);
    return;
  }

  if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }

  // 同目录下的其它静态文件（如 deck_builder.html、两个 .md 文档）顺带托管，禁止越目录
  const rel = pathname.replace(/^\/+/, '');
  const target = path.normalize(path.join(ROOT, rel));
  if (rel && target.startsWith(ROOT) && fs.existsSync(target) && fs.statSync(target).isFile()) {
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(target));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found');
});

// ---- WebSocket 多房间（每间：host=红方房主、blue=蓝方，其余为观战者）
const wss = new WebSocketServer({ server: httpServer });
const rooms = new Map();      // 房间号 -> { host, blue, spectators:Set }
const MAX_ROOMS = 1000;
const MAX_SPECTATORS = 20;

function roomIdFromUrl(url) {
  const m = (url || '').match(/^\/ws\/([A-Za-z0-9_-]{1,32})/);
  return m ? m[1] : 'default';
}
// 客户端在 WS 地址上声明"想要什么角色"：?want=auto|host|blue|watch
function wantFromUrl(url) {
  const m = (url || '').match(/[?&]want=(auto|host|blue|watch)/);
  return m ? m[1] : 'auto';
}

function send(sock, obj) {
  if (sock && sock.readyState === 1) {
    try { sock.send(JSON.stringify(obj)); } catch (e) { /* 忽略 */ }
  }
}

// 按"想要的角色 + 当前空位"决定实际角色（满员一律降级为观战，绝不踢人）
function pickRole(room, want) {
  if (want === 'watch') return 'spectator';
  if (want === 'host') return room.host ? (room.blue ? 'spectator' : 'blue') : 'host';
  if (want === 'blue') return room.blue ? 'spectator' : 'blue';
  if (!room.host) return 'host';
  if (!room.blue) return 'blue';
  return 'spectator';
}

function spectatorNote(want, role) {
  if (role === 'spectator' && want === 'host') return '房主与蓝方席位都已占用，你以观战身份进入';
  if (role === 'spectator' && want === 'blue') return '蓝方席位已被占用，你以观战身份进入';
  if (role === 'spectator' && want === 'auto') return '房间已满（房主与蓝方都在），你进入观战模式';
  if (role === 'blue' && want === 'host') return '房主席位已被占用，你以蓝方加入';
  return '';
}

function broadcastPeers(room) {
  const n = room.spectators.size;
  send(room.host, {
    type: 'peerState',
    msg: room.blue ? '蓝方已连接，开始游戏！' : '等待蓝方加入…',
    connected: !!room.blue,
    spectators: n
  });
  send(room.blue, {
    type: 'peerState',
    msg: room.host ? '已连接房主，开始游戏！' : '房主未连接',
    connected: !!room.host
  });
  for (const sp of room.spectators) {
    send(sp, {
      type: 'peerState',
      msg: room.host ? '观战中…' : '房主不在，等待房主开局…',
      connected: !!room.host
    });
  }
}

// ============================================================
// 房间关闭（2026-10-27）：删除房间 / 每日 00:00 清场共用
// ------------------------------------------------------------
// 顺序很重要：① 先给房间里所有人发 roomClosed（前端收到就回主菜单）
//             ② 从 rooms 里删掉（这样 ws.on('close') 里 rooms.get() 取不到，不会误发"房主已断开"）
//             ③ 稍等 120ms 再真正 close，保证消息已送达（立刻 close 有概率丢包）
// ============================================================
function closeRoom(roomId, reason) {
  const r = rooms.get(roomId);
  if (!r) return;
  const msg = { type: 'roomClosed', msg: reason };
  const members = [r.host, r.blue, ...r.spectators].filter(Boolean);
  members.forEach(ws => send(ws, msg));
  rooms.delete(roomId);
  setTimeout(() => {
    members.forEach(ws => { try { ws.close(4000, 'room-closed'); } catch (e) { /* 忽略 */ } });
  }, 120);
  console.log('[房间关闭] ' + roomId + ' → ' + reason + '（' + members.length + ' 人）');
}
function closeAllRooms(reason) {
  for (const id of Array.from(rooms.keys())) closeRoom(id, reason);
}

// 下一个"本地时间凌晨 00:00:01"的时间戳（每天 0 点清理，用服务器所在时区）
function nextMidnightTs(now) {
  const base = now ? new Date(now) : new Date();
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, 0, 0, 1, 0).getTime();
}
// 每日 00:00 清空所有房间（递归重新排程）
// 自动化测试用：设置环境变量 MJQ2_CLEANUP_MS=<毫秒> 可把首次清理改成该延迟后触发
const CLEANUP_TEST_MS = Number(process.env.MJQ2_CLEANUP_MS) || 0;
let cleanupTimer = null;
function scheduleDailyCleanup() {
  let delay, label;
  if (CLEANUP_TEST_MS > 0) {
    delay = CLEANUP_TEST_MS;
    label = '[测试模式] ' + delay + 'ms 后';
  } else {
    delay = Math.max(1000, nextMidnightTs() - Date.now());
    label = new Date(Date.now() + delay).toLocaleString('zh-CN');
  }
  cleanupTimer = setTimeout(() => {
    console.log('[定时任务] 每日 00:00 清理所有房间（当前 ' + rooms.size + ' 间）');
    closeAllRooms('服务器每日 00:00 例行清理，房间已关闭，请回主菜单重新开局');
    scheduleDailyCleanup();   // 排下一次
  }, delay);
  if (cleanupTimer.unref) cleanupTimer.unref();   // 不阻止进程退出
  console.log('[定时任务] 房间清理时间：' + label);
}

wss.on('connection', (ws, req) => {
  const roomId = roomIdFromUrl(req.url);
  const want = wantFromUrl(req.url);
  let room = rooms.get(roomId);
  if (!room) {
    if (rooms.size >= MAX_ROOMS) {
      send(ws, { type: 'error', msg: '服务器房间数已达上限，请稍后再试' });
      ws.close();
      return;
    }
    room = { host: null, blue: null, spectators: new Set() };
    rooms.set(roomId, room);
  }
  ws._roomId = roomId;
  ws._role = null;

  const role = pickRole(room, want);
  if (role === 'spectator' && room.spectators.size >= MAX_SPECTATORS) {
    send(ws, { type: 'error', msg: '房间「' + roomId + '」观战人数已满，请稍后再试' });
    ws.close();
    return;
  }

  if (role === 'host') room.host = ws;
  else if (role === 'blue') room.blue = ws;
  else room.spectators.add(ws);
  ws._role = role;

  send(ws, { type: 'assign', role: role, room: roomId, note: spectatorNote(want, role) });
  broadcastPeers(room);

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (e) { return; }

    // 删除房间（2026-10-27）：房主或蓝方都可以发起；确认后房间立即关闭，
    // 房间内所有人（含观战）收到 roomClosed 并回主菜单。观战者无权删除。
    if (msg.type === 'deleteRoom') {
      if (ws === room.host || ws === room.blue) {
        closeRoom(roomId, (ws === room.host ? '房主' : '蓝方') + '删除了房间，房间已关闭');
      } else {
        send(ws, { type: 'error', msg: '观战者不能删除房间' });
      }
      return;
    }

    if (ws === room.host) {
      // 房主 → 蓝方（保密裁剪版）+ 观战者（完整版，仅在真有观战者时才带 sw）
      if (msg.type === 'state') {
        send(room.blue, { type: 'state', s: msg.s });
        if (msg.sw && room.spectators.size) {
          for (const sp of room.spectators) send(sp, { type: 'state', s: msg.sw });
        }
      }
      // 语言系统：房主广播"某方发了表情"给蓝方与观战者（不含游戏状态，纯表现层）
      else if (msg.type === 'emote') {
        send(room.blue, { type: 'emote', side: msg.side, index: msg.index });
        for (const sp of room.spectators) send(sp, { type: 'emote', side: msg.side, index: msg.index });
      }
    } else if (ws === room.blue) {
      // 蓝方 → 房主（操作指令）
      if (msg.type === 'click' || msg.type === 'next' || msg.type === 'reset') {
        send(room.host, { type: 'peerCmd', cmd: { type: msg.type, id: msg.id } });
      }
      // 蓝方卡牌指令（统一 cmd 包装）
      else if (msg.type === 'cmd') {
        send(room.host, { type: 'peerCmd', cmd: msg.cmd });
      }
    }
    // 观战者不发任何指令：直接忽略
  });

  ws.on('close', () => {
    const r = rooms.get(roomId);
    if (!r) return;
    if (ws === r.host) {
      r.host = null;
      send(r.blue, { type: 'peerState', msg: '房主已断开，本局结束，请刷新页面重新开局', connected: false });
      for (const sp of r.spectators) send(sp, { type: 'peerState', msg: '房主已断开，本局结束', connected: false });
    } else if (ws === r.blue) {
      r.blue = null;
      send(r.host, { type: 'peerState', msg: '蓝方已断开，等待重连…', connected: false });
      // 蓝方席位空出：通知观战者可以刷新顶替
      for (const sp of r.spectators) {
        send(sp, { type: 'peerState', msg: '蓝方席位已空出，刷新页面即可顶替蓝方', connected: true });
      }
    } else if (r.spectators.delete(ws)) {
      if (r.spectators.size === 0) broadcastPeers(r);   // 只剩观战时不必广播
    }
    // 全部走光就回收房间，避免房间号泄漏
    if (!r.host && !r.blue && r.spectators.size === 0) rooms.delete(roomId);
  });

  ws.on('error', () => { /* 忽略 */ });
});

// ---- 启动 ----
// 选择对外的局域网 IP：优先真实物理网卡（WLAN / 以太网），跳过虚拟机 / VPN / 虚拟网卡。
// 2026-10-21 修正：此前优先取"第一个私有地址"，常命中 VirtualBox Host-Only（192.168.56.1）
// 或 VMware 虚拟网段，蓝方按提示去连必然失败（表现为"连接已断开"）。
function getLanIP() {
  const ifaces = os.networkInterfaces();
  const isPrivate = (a) =>
    /^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a);
  // 虚拟网卡（网卡名或地址特征）
  // 注意：地址判断要精确到"第三段等于某个值"，不能写 /\d{1,3}/ 之外的模糊模式，
  // 否则 192.168.110.x 会被 11\d 之类的模式误伤（曾把真实 WLAN 判成虚拟网卡）。
  const VIRTUAL_HOST_OCTETS = new Set([56, 137, 138, 139, 152, 128, 192]); // VirtualBox Host-Only / VMware / WSL 常见网段
  const isVirtual = (name, a) => {
    if (/(vmware|virtualbox|virtualbox|vbox|vethernet|hyper-v|wsl|venet|hamachi|zerotier|docker|vmnet|nordvpn|tailscale|vpn|host-only|以太网 3)/i.test(name)) return true;
    const m = /^192\.168\.(\d{1,3})\./.exec(a || '');
    return !!(m && VIRTUAL_HOST_OCTETS.has(Number(m[1])));
  };
  // 真实物理网卡的典型命名（Windows 中文 / 英文 + macOS + Linux）
  const isReal = (name) => /(wlan|wi-?fi|无线|以太网|ethernet|en\d|eth\d|wlp|enp)/i.test(name);

  const all = [];
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      all.push({ name, address: iface.address, priv: isPrivate(iface.address), virt: isVirtual(name, iface.address) });
    }
  }
  // 优先级：真实网卡 + 私有地址 > 非虚拟 + 私有地址 > 真实网卡任意 > 非虚拟任意 > 兜底
  const pick =
    all.find(c => isReal(c.name) && c.priv && !c.virt) ||
    all.find(c => c.priv && !c.virt) ||
    all.find(c => isReal(c.name) && !c.virt) ||
    all.find(c => !c.virt) ||
    all[0];
  return pick ? pick.address : '127.0.0.1';
}

httpServer.listen(PORT, HOST, () => {
  const lanIP = getLanIP();
  console.log('============================================');
  console.log('  马嘉棋2 双人联机服务器已启动（多房间 + 观战）');
  console.log('  主页（推荐入口，自动分房）: http://localhost:' + PORT + '/');
  console.log('  项目说明文档              : http://localhost:' + PORT + '/doc');
  console.log('  卡组编辑器                : http://localhost:' + PORT + '/deck');
  console.log('  房间号随便取（字母/数字/_/-），两人用同一个号即同桌');
  console.log('  第 3 人及以后自动进入观战（可看双方手牌与完整战报）');
  console.log('  房主(红方): http://localhost:' + PORT + '/play/1');
  console.log('  蓝方(另一台电脑): http://' + lanIP + ':' + PORT + '/play/1   ← 把这条发给对方');
  console.log('  旧式写法（默认房间 1）: http://localhost:' + PORT + '/?host 与 /?join');
  console.log('  本机所有 IPv4 地址（蓝方连不上时，换下面其它地址再试）:');
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        const mark = iface.address === lanIP ? '  ★推荐' : '';
        console.log('    [' + name + '] http://' + iface.address + ':' + PORT + '/' + mark);
      }
    }
  }
  console.log('  提示：两台电脑须在同一局域网；Windows 防火墙首次弹窗请选「允许访问」。');
  console.log('  每日 00:00 会自动清理所有房间（房主与蓝方都会被踢回主菜单）。');
  console.log('============================================');
  // 每日 00:00 清场（2026-10-27）
  scheduleDailyCleanup();
  // 自动打开主页（设置 MJQ2_NO_OPEN=1 可禁用，便于自动化测试；云托管不自动打开）
  if (!process.env.MJQ2_NO_OPEN && !DEPLOYED) {
    exec('start http://localhost:' + PORT + '/');
  }
});
