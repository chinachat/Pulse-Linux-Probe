/* Pulse Linux Probe — 前端逻辑
   零依赖原生 JS；遵守 CSP：script-src 'self'（无内联脚本/事件处理器） */
const $ = s => document.querySelector(s);
let _csrf = '';

/* ---------- 视图状态：地区筛选 + 延迟图表区间 ---------- */
const REGION_ALL = '__all__';   // 表示"不筛选"的哨兵值，不会与真实国家码冲突
let _region = REGION_ALL;
let _pingRange = 3600;          // 秒；默认只看最近 1 小时
const PING_RANGE_LABELS = { 3600: '最近 1 小时', 21600: '最近 6 小时', 43200: '最近 12 小时', 86400: '最近 24 小时' };

/* ---------- 主题：localStorage 记忆，覆盖 HTML 初始深色 ---------- */
function syncThemeBtn() {
  const b = $('#theme');
  if (b) b.textContent = document.body.classList.contains('dark') ? '浅色' : '深色';
}
(function initTheme() {
  try {
    const saved = localStorage.getItem('probe-theme');
    if (saved === 'light') document.body.classList.remove('dark');
    else if (saved === 'dark') document.body.classList.add('dark');
  } catch (_) { /* localStorage 不可用则保持默认 */ }
  syncThemeBtn();
})();

/* ---------- API 封装 ---------- */
const api = (u, o = {}) => {
  const headers = { 'Content-Type': 'application/json', ...(o.headers || {}) };
  if (_csrf) headers['X-CSRF-Token'] = _csrf;
  // 注意先展开 o 再放 headers：反过来的话任何传了 o.headers 的调用都会把 CSRF 头整个覆盖掉
  return fetch(u, { ...o, headers }).then(async r => {
    let b = {};
    try { b = await r.json(); } catch (_) { /* non-json body */ }
    if (!r.ok) {
      const err = Error(b.error || 'HTTP ' + r.status);
      err.status = r.status;  // 调用方可以据此区分 401/403/404
      throw err;
    }
    return b;
  });
};

/* ---------- 格式化工具 ---------- */
function countryFlag(code) {
  const cc = (code || '').toUpperCase();
  return /^[A-Z]{2}$/.test(cc)
    ? `<img src="https://flagcdn.com/w40/${cc.toLowerCase()}.png" width="20" height="15" alt="${cc}" loading="lazy"> ${cc}`
    : '未知';
}
function mbpsNum(value) {
  const n = (Number(value) || 0) * 8 / 1e6; // bytes/s -> megabits/s
  return n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2);
}
function mbps(value) { return mbpsNum(value) + ' Mbps'; }
function duration(s) {
  s = Number(s) || 0;
  if (s >= 86400) return Math.floor(s / 86400) + '天 ' + Math.floor(s % 86400 / 3600) + '小时';
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
  return `${h}小时 ${m}分`;
}
function bytesTotal(rx, tx) {
  if (!rx && !tx) return '';
  const f = v => { v = Number(v) || 0; return v >= 1e12 ? (v / 1e12).toFixed(1) + 'TB' : v >= 1e9 ? (v / 1e9).toFixed(1) + 'GB' : (v / 1e6).toFixed(1) + 'MB'; };
  return f(rx) + ' ↓ / ' + f(tx) + ' ↑';
}
/* 容量按 1024 进制显示，与 free -h / df -h 一致（16 GiB 内存显示 16.0 GB，
   而不是十进制的 17.2 GB）。流量累计走 decimal 的 bytesTotal()（网络惯例）。 */
function bytes(v) {
  v = Number(v) || 0;
  if (v >= 1024 ** 4) return (v / 1024 ** 4).toFixed(1) + ' TB';
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(1) + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MB';
  return (v / 1024).toFixed(0) + ' KB';
}
/* hex 颜色转 rgba（用于 canvas 渐变） */
function hexA(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/* ---------- OS 图标（span + CSS mask，颜色随 currentColor 与文字同步） ---------- */
function osIcon(os) {
  const s = (os || '').toLowerCase();
  let cls = 'other', label = 'Linux';
  if (s.includes('debian')) { cls = 'debian'; label = 'Debian'; }
  else if (s.includes('ubuntu')) { cls = 'ubuntu'; label = 'Ubuntu'; }
  else if (s.includes('centos')) { cls = 'centos'; label = 'CentOS'; }
  else if (s.includes('rocky')) { cls = 'rocky'; label = 'Rocky'; }
  else if (s.includes('alma')) { cls = 'alma'; label = 'Alma'; }
  else if (s.includes('rhel') || s.includes('redhat')) { cls = 'redhat'; label = 'RHEL'; }
  else if (s.includes('fedora')) { cls = 'fedora'; label = 'Fedora'; }
  else if (s.includes('arch')) { cls = 'arch'; label = 'Arch'; }
  else if (s.includes('alpine')) { cls = 'alpine'; label = 'Alpine'; }
  else if (s.includes('opensuse') || s.includes('suse')) { cls = 'suse'; label = 'openSUSE'; }
  const m = os.match(/\d+/);
  const ver = m ? ' ' + m[0] : '';
  return `<span class="os-tag ${cls}"><span class="os-svg" aria-hidden="true"></span><b>${label}</b>${ver}</span>`;
}

/* ---------- 时间轴与统计工具 ---------- */
/* 时间轴定位。服务端为兼顾"1 天"和"1 小时"两种尺度，下发的采样点疏密不均
   （最近 60 个是 1 分钟粒度，更早的是抽样点），所以横坐标必须按真实时间算，
   不能按序号等距——否则图上的"斜线"其实只是采样密度变化。 */
function xPositions(samples, w) {
  const n = samples.length;
  if (n < 2) return [w / 2];
  const t0 = Number(samples[0].time) || 0;
  const t1 = Number(samples[n - 1].time) || 0;
  if (t1 > t0) return samples.map(s => (Number(s.time) - t0) / (t1 - t0) * w);
  return samples.map((_, i) => i * w / (n - 1));
}

/* 区间内的真实丢包率：失败探测数 / 总探测数 */
function lossStats(samples) {
  let lost = 0, total = 0;
  samples.forEach(s => ['ct', 'cu', 'cm'].forEach(k => {
    const v = Number(s[k]) || 0;
    if (v < 0) { lost++; total++; } else if (v > 0) total++;
  }));
  return { lost, total, pct: total ? lost / total * 100 : 0 };
}

/* 采样点 < 2 时曲线画不出来：xPositions 只返回一个 x，折线和面积都会退化成零宽，
   界面上就是一片空白 —— 看着像功能坏了，其实只是数据还没攒够。这里用一句说明
   替代空白。返回 true 表示已用占位说明取代图表，调用方应跳过绘制。
   （延迟图不适用：pingChart 在单点时会画一个圆点，本来就看得到。） */
function chartPlaceholder(svg, samples) {
  if (!svg || !svg.parentElement) return false;
  const host = svg.parentElement;
  const existing = host.querySelector('.chart-empty');
  const n = samples ? samples.length : 0;
  if (n >= 2) {
    if (existing) existing.remove();
    return false;
  }
  const hint = existing || document.createElement('div');
  hint.className = 'chart-empty';
  hint.textContent = n === 0
    ? '该区间暂无采样点'
    : '采样点不足（' + n + '/2），下 1 分钟后即可画出曲线';
  if (!existing) host.append(hint);
  svg.innerHTML = '';
  return true;
}

/* ---------- 实时网络速率图（canvas 面积渐变 + 双曲线） ---------- */
function networkChart(canvas, history = [], current = {}, opts = {}) {
  const count = opts.count || 30;
  const parentW = canvas.parentElement.clientWidth;
  const w = parentW || 270, h = opts.height || 64, ml = 36, d = devicePixelRatio || 1, c = canvas.getContext('2d');
  canvas.width = w * d; canvas.height = h * d; c.scale(d, d);
  const cs = getComputedStyle(document.body);
  const muted = cs.getPropertyValue('--muted').trim() || '#64766e';
  const grid = cs.getPropertyValue('--line').trim() || '#22302b';
  const rxColor = cs.getPropertyValue('--net-rx').trim() || '#38bdf8';
  const txColor = cs.getPropertyValue('--net-tx').trim() || '#10b981';
  const cardBg = cs.getPropertyValue('--card').trim() || '#121a17';
  let samples = (history || []).slice(-count).map(x => ({ rx: Number(x.rx) || 0, tx: Number(x.tx) || 0 }));
  if (!samples.length) samples = [{ rx: Number(current.network_rx) || 0, tx: Number(current.network_tx) || 0 }];
  const peak = Math.max(1, ...samples.flatMap(x => [x.rx, x.tx]));
  const pw = w - ml;
  const px = i => ml + (samples.length > 1 ? i * pw / (samples.length - 1) : pw / 2);
  const py = v => h - (Number(v) || 0) / peak * (h - 22) - 6;
  // 网格 + Y 轴刻度
  c.font = "9px 'DM Mono', monospace";
  [[1, []], [0.5, [3, 3]]].forEach(([f, dash]) => {
    c.strokeStyle = grid; c.setLineDash(dash);
    c.beginPath(); c.moveTo(ml, py(peak * f)); c.lineTo(w, py(peak * f)); c.stroke();
    c.setLineDash([]);
    c.fillStyle = muted; c.fillText(mbpsNum(peak * f), 0, py(peak * f) + 3);
  });
  c.strokeStyle = grid;
  c.beginPath(); c.moveTo(ml, h - 4); c.lineTo(w, h - 4); c.stroke();
  // 双曲线：面积渐变 + 折线 + 端点圆点
  [['rx', rxColor], ['tx', txColor]].forEach(([key, color]) => {
    const pts = samples.map((x, i) => [px(i), py(x[key])]);
    // 面积
    const grad = c.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, hexA(color, .22));
    grad.addColorStop(1, hexA(color, 0));
    c.beginPath();
    pts.forEach((p, i) => i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1]));
    c.lineTo(pts[pts.length - 1][0], h - 4);
    c.lineTo(pts[0][0], h - 4);
    c.closePath();
    c.fillStyle = grad; c.fill();
    // 折线
    c.beginPath();
    pts.forEach((p, i) => i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1]));
    c.strokeStyle = color; c.lineWidth = 2; c.lineJoin = 'round'; c.lineCap = 'round'; c.stroke();
    // 端点
    const last = pts[pts.length - 1];
    c.fillStyle = color;
    c.beginPath(); c.arc(last[0], last[1], 3.2, 0, Math.PI * 2); c.fill();
    c.strokeStyle = cardBg; c.lineWidth = 1.5;
    c.beginPath(); c.arc(last[0], last[1], 3.2, 0, Math.PI * 2); c.stroke();
  });
}

/* ---------- 数字滚动动画 ---------- */
function animateNumber(el, target, dur = 700) {
  if (!el) return;
  const from = Number(el.dataset.v || 0);
  if (from === target) { el.textContent = target; return; }
  el.dataset.v = target;
  const t0 = performance.now();
  const step = now => {
    const p = Math.min(1, (now - t0) / dur);
    el.textContent = Math.round(from + (target - from) * (1 - Math.pow(1 - p, 3)));
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ---------- 地区分组 ---------- */
function regionKey(node) {
  return (node.country || '').toUpperCase() || '??';
}

let _tabsSig = '';        // 上一次筛选栏的内容签名，没变就不重建
function renderRegionTabs(nodes) {
  const box = $('#region-tabs');
  if (!box) return;
  const counts = new Map();
  nodes.forEach(n => {
    const k = regionKey(n);
    counts.set(k, (counts.get(k) || 0) + 1);
  });
  // 选中的地区没有节点了（被删除或改了国家码）就退回"全部"；
  // 注意：这里重置后不会重绘，所以下面的点击处理器不能因为"已相等"提前返回，
  // 否则空态里的"全部"按钮会变成 no-op，用户只能等数据变化才能恢复。
  if (_region !== REGION_ALL && !counts.has(_region)) _region = REGION_ALL;
  // 完全没有节点时把筛选栏收起，避免只剩一个"全部"
  box.hidden = !nodes.length;
  // 地区集合、数量、选中项都没变就别重建——否则每次轮询整条筛选栏都闪一下
  const sig = JSON.stringify([nodes.length, [...counts.entries()], _region]);
  if (sig === _tabsSig && box.childElementCount) return;
  _tabsSig = sig;
  box.innerHTML = '';
  const tab = (key, label, count) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'region-tab' + (key === _region ? ' active' : '');
    b.innerHTML = label + '<em>' + count + '</em>';
    b.onclick = () => {
      // 不因 _region === key 提前返回：地区消失时 _region 会被重置回 __all__，
      // 此时点"全部"必须重新渲染，否则空态会一直卡住。
      _region = key;
      if (_lastNodes) render(_lastNodes);
    };
    return b;
  };
  box.append(tab(REGION_ALL, '全部', nodes.length));
  [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .forEach(([code, count]) => box.append(tab(code, countryFlag(code), count)));
}

/* ---------- 延迟图表区间：按时间截取采样点 ---------- */
// range 必须能显式传入：详情页有自己的区间选择器，用错全局的 _pingRange
// 会让详情页的延迟/丢包图永远停在列表页那一档。
function pingWindow(node, range = _pingRange) {
  const all = node.ping_history || [];
  if (!all.length) return all;
  // 以服务端时间戳为基准，避免浏览器时钟偏差把整段数据切掉
  const now = Number(node.updated) || Number(all[all.length - 1].time) || 0;
  const win = all.filter(s => (Number(s.time) || 0) >= now - range);
  // 刚上线 / 时钟异常时可能筛空，退回最后几个点，别让图凭空消失
  return win.length >= 2 ? win : all.slice(-Math.min(all.length, 30));
}

document.querySelectorAll('#ping-range button').forEach(btn => {
  btn.onclick = () => {
    const range = Number(btn.dataset.range) || 3600;
    if (range === _pingRange) return;
    _pingRange = range;
    document.querySelectorAll('#ping-range button')
      .forEach(x => x.classList.toggle('active', x === btn));
    if (_lastNodes) render(_lastNodes);
  };
});

/* ---------- 负载曲线（CPU / 内存 / 磁盘，全部是 0-100 的百分比） ---------- */
/* 注意：百分比里 0 是有效值（磁盘可能真的是 0%），不像延迟那样能把 0 当"没数据"过滤掉 */
/* 颜色一律从 CSS 变量取，深色主题才能换一套低饱和的暖色（见 style.css 的 body.dark）。
   fallback 只在变量缺失时兜底，正常情况下用不到。 */
const LOAD_SERIES = [
  { key: 'cpu', cssVar: '--load-cpu', fallback: '#10b981' },
  { key: 'memory', cssVar: '--load-mem', fallback: '#38bdf8' },
  { key: 'disk', cssVar: '--load-disk', fallback: '#f59e0b' },
];

function pctLines(svg, samples, series, height = 96) {
  const w = 600, h = height, pad = 4;
  svg.innerHTML = '';
  if (!samples.length) return;
  const xs = xPositions(samples, w);
  const py = v => h - pad - Math.min(Math.max(Number(v) || 0, 0), 100) / 100 * (h - pad * 2);
  // 先写时间轴的竖虚线，它衬在数据下面
  let html = vGridHtml(samples, svg.clientWidth || 0, h);
  [100, 50].forEach(v => {
    html += `<line x1="0" y1="${py(v).toFixed(1)}" x2="${w}" y2="${py(v).toFixed(1)}" stroke="var(--line)" stroke-dasharray="3"/>`;
  });
  html += `<line x1="0" y1="${py(0).toFixed(1)}" x2="${w}" y2="${py(0).toFixed(1)}" stroke="var(--line)"/>`;
  const cs = getComputedStyle(document.body);
  series.forEach(({ key, color, cssVar, fallback }) => {
    const stroke = cssVar ? (cs.getPropertyValue(cssVar).trim() || fallback) : color;
    const pts = samples.map((s, i) => [xs[i], py(s[key])]);
    if (!pts.length) return;
    const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('');
    html += `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
  });
  svg.innerHTML = html;
  const axis = svg.parentElement.querySelector('.y-axis');
  if (axis) {
    const sp = axis.querySelectorAll('span');
    if (sp[0]) sp[0].textContent = '100%';
    if (sp[1]) sp[1].textContent = '50%';
    if (sp[2]) sp[2].textContent = '0';
  }
}

/* ---------- 节点卡片 ---------- */
/* 卡片签名：卡片上看得见的内容 + 影响绘制的外部状态（延迟区间、主题）。
   轮询刷新时只有签名变了的卡片才重画，没变的一张卡、一个 DOM 都不碰。 */
function cardSignature(n, pingRange, dark) {
  return JSON.stringify(n) + '|' + pingRange + '|' + (dark ? 'd' : 'l');
}

/* id -> { el, sig }。卡片按 id 复用：整块重建会让所有卡片每 5 秒闪一下，
   hover 状态、进度条动画和滚动位置都会跟着重置。 */
const _cards = new Map();

/* 网格里当前的卡片。按 dataset.nodeId 认，不用 classList ——
   测试桩里的元素没有 class，而真实 DOM 的卡片一定带着这个 id。 */
function gridCards(box) {
  const kids = Array.from(box.children || box.childNodes || []);
  return kids.filter(el => el && el.dataset && el.dataset.nodeId);
}

const EMPTY_HTML = {
  none: '<b>&#128225;</b><p>暂无节点上报</p><p>请在管理后台生成 API Key 并在目标主机安装客户端。</p>',
  region: '<b>&#128269;</b><p>该地区暂无节点</p><p>切换到「全部」查看所有节点。</p>',
};

function findEmptyState(box) {
  const kids = Array.from(box.children || box.childNodes || []);
  return kids.find(el => el && el.dataset && el.dataset.empty === '1') || null;
}

/* 空态只建一次，文案没变就完全不动它 */
function showEmptyState(box, kind) {
  let el = findEmptyState(box);
  if (!el) {
    el = document.createElement('div');
    el.className = 'empty-state';
    el.dataset.empty = '1';
    box.append(el);
  }
  if (el.dataset.kind !== kind) {
    el.dataset.kind = kind;
    el.innerHTML = EMPTY_HTML[kind];
  }
}

function makeCard(n) {
  const frag = $('#node-card').content.cloneNode(true);
  const card = (frag.querySelector ? frag.querySelector('.card') : null) || frag.lastElementChild || frag;
  card.dataset.nodeId = n.id;
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  // 点击/键盘都读 dataset 里当下的 id：卡片是复用的，别把第一次那个节点闭包进去
  const open = () => { location.hash = '#/node/' + card.dataset.nodeId; };
  card.onclick = open;
  card.onkeydown = ev => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); }
  };
  fillCard(card, n, true);
  return { el: card, sig: '' };
}

/* 就地更新一张卡片的内容：不换元素、不重建子树，所以不会闪。
   fresh=true（第一次出现）时进度条从 0 动画到目标值，之后只更新宽度。 */
function fillCard(card, n, fresh) {
  const ms = [n.cpu, n.memory, n.disk];
  const title = n.name || n.hostname || '未命名节点';
  // 标题行
  card.querySelector('strong').textContent = title;
  card.querySelector('.loc').innerHTML = countryFlag(n.country);
  card.querySelector('.node-title i').className = n.online ? '' : 'offline';
  const st = card.querySelector('.status');
  st.textContent = n.online ? '在线' : '离线';
  st.className = 'status ' + (n.online ? 'on' : 'off');
  // OS 标签（图标为 span，颜色由 CSS mask + currentColor 控制，与文字同步）
  card.querySelector('.os').innerHTML = osIcon(n.os);
  // 资源进度条
  card.querySelectorAll('.bar').forEach((x, i) => {
    const v = ms[i] || 0;
    const fill = x.querySelector('.bar-fill');
    if (fresh) fill.style.width = '0%';
    const apply = () => { fill.style.width = v + '%'; };
    if (fresh) requestAnimationFrame(apply); else apply();
    fill.style.background = v > 80 ? 'linear-gradient(90deg,var(--bar-hot-1),var(--bar-hot-2))'
      : v > 60 ? 'linear-gradient(90deg,var(--bar-mid-1),var(--bar-mid-2))'
      : 'linear-gradient(90deg,var(--bar-ok-1),var(--bar-ok-2))';
    x.querySelector('b').textContent = v + '%';
    x.querySelector('small').textContent = [n.cpu_cores ? n.cpu_cores + '核' : '', bytes(n.mem_total), bytes(n.disk_total)][i];
  });
  // 网络实时面板
  card.querySelector('.net').innerHTML = '<b>↓</b> ' + mbps(n.network_rx) + ' <b class="tx">↑</b> ' + mbps(n.network_tx);
  card.querySelector('.traffic').innerHTML = '<span class="tag">累计</span> ' + bytesTotal(n.net_total_rx, n.net_total_tx);
  // Ping 徽章 + 丢包率（丢包率跟随所选区间，与下面的图表一致）
  const win = pingWindow(n);
  const prow = card.querySelector('.ping-row');
  if (prow) {
    const icons = PING_NAMES;
    const lr = {};
    ['ct', 'cu', 'cm'].forEach(k => {
      let lost = 0, total = 0;
      win.forEach(s => {
        const v = Number(s[k]) || 0;
        if (v < 0) { lost++; total++; } else if (v > 0) total++;
      });
      if (total) lr[k] = Math.round(lost / total * 100);
    });
    prow.innerHTML = ['ct', 'cu', 'cm'].map(k => {
      const v = n['tcp_ping_' + k];
      if (!v) return '';
      const msVal = Number(v);
      const cls = msVal < 0 ? 'timeout' : msVal <= 100 ? 'fast' : msVal <= 300 ? 'mid' : 'slow';
      const badge = `<span class="ping ${k} ${cls}"><i>${icons[k]}</i> ${msVal < 0 ? '超时' : msVal}ms</span>`;
      const loss = lr[k] !== undefined
        ? `<em class="loss loss-${lr[k] === 0 ? 'ok' : lr[k] < 5 ? 'warn' : 'bad'}">${lr[k]}%</em>`
        : '';
      return badge + loss;
    }).join('');
  }
  // 运行时长
  card.querySelector('.uptime').innerHTML = '<span class="tag">运行</span> ' + duration(n.uptime);
  card.setAttribute('aria-label', '查看 ' + title + ' 的详情');
  // Ping 延迟折线 + 丢包条（共用同一段区间）
  const ps = card.querySelector('.ping-svg');
  if (ps) pingChart(ps, win, 48);
  const ls = card.querySelector('.loss-svg');
  if (ls) lossChart(ls, win, 18);
  const hint = card.querySelector('.chart-hint');
  if (hint) hint.textContent = PING_RANGE_LABELS[_pingRange] || '';
  // 网络速率图（等布局完成后绘制，保证 canvas 宽度正确）
  const netCanvas = card.querySelector('.net-canvas');
  if (netCanvas) requestAnimationFrame(() => networkChart(netCanvas, n.history, n));
}

/* ---------- 仪表盘渲染 ---------- */
/* 按 id 复用卡片：每 5 秒的轮询只更新变了的卡片内容，
   不重建整块网格（否则所有卡片闪一下，hover/动效/滚动位置全丢）。 */
function render(nodes) {
  _lastNodes = nodes;
  const dark = document.body.classList.contains('dark');
  const shown = _region === REGION_ALL ? nodes : nodes.filter(n => regionKey(n) === _region);
  // 统计数字跟随筛选结果，避免"筛到一个地区却显示全网节点数"
  animateNumber($('#online'), shown.filter(n => n.online).length);
  animateNumber($('#total'), shown.length);
  const box = $('#nodes');

  // 1) 已经从服务端消失的节点：卡片实例一起扔掉
  const alive = new Set(nodes.map(n => n.id));
  _cards.forEach((c, id) => { if (!alive.has(id)) { c.el.remove(); _cards.delete(id); } });

  // 平铺网格：在线优先、离线置后（组内保持 API 的名称排序）
  const sorted = [...shown].sort((a, b) => a.online === b.online ? 0 : a.online ? -1 : 1);
  const wanted = new Set(sorted.map(n => n.id));

  // 2) 被地区筛掉的卡片：先从网格里摘下来（实例留着，切回来不用重建）
  gridCards(box).forEach(el => { if (!wanted.has(el.dataset.nodeId)) el.remove(); });

  // 3) 空状态：有卡片就撤掉，没卡片就补一份（文案没变则原样不动）
  if (sorted.length) {
    const empty = findEmptyState(box);
    if (empty) empty.remove();
  } else {
    showEmptyState(box, nodes.length ? 'region' : 'none');
  }

  // 4) 逐个就位：已有的卡片不换元素，内容变了的才重画
  sorted.forEach((n, i) => {
    let c = _cards.get(n.id);
    const sig = cardSignature(n, _pingRange, dark);
    if (!c) {
      c = makeCard(n);
      _cards.set(n.id, c);
    } else if (c.sig !== sig) {
      fillCard(c.el, n, false);
    }
    c.sig = sig;
    const at = gridCards(box)[i];
    if (at !== c.el) box.insertBefore(c.el, at || null);
  });

  renderRegionTabs(nodes);
  updateGroupNav();
}

let _lastNodes = null;
let _lastNodesSig = '';
async function refresh() {
  if (_detailId) return;   // 详情页开着时暂停列表轮询，免得两套轮询互相干扰
  try {
    const data = (await api('/api/nodes')).nodes;
    const sig = JSON.stringify(data);
    if (sig === _lastNodesSig) return;
    _lastNodesSig = sig;
    render(data);
  } catch (e) { console.error(e); }
}

/* ---------- 顶部操作 ---------- */
$('#theme').onclick = () => {
  document.body.classList.toggle('dark');
  try { localStorage.setItem('probe-theme', document.body.classList.contains('dark') ? 'dark' : 'light'); } catch (_) {}
  syncThemeBtn();
  if (_lastNodes) render(_lastNodes);
};
$('#admin').onclick = () => {
  if (location.hash) location.hash = '';   // 从详情页回列表（hashchange 异步触发路由）
  $('#dashboard').hidden = true; $('#admin-panel').hidden = false;
  updateGroupNav();  // 否则桌面端节点导航会继续悬浮在后台面板上
};
$('#back').onclick = () => {
  $('#dashboard').hidden = false; $('#admin-panel').hidden = true;
  updateGroupNav();
};

/* ---------- 单节点详情页 ---------- */
const DETAIL_POLL_MS = 5000;
const DETAIL_DEFAULT_RANGE = 86400;
const DETAIL_CACHE_MS = 120000;   // 缓存 2 分钟：够"来回切区间"用，又不会显示太旧的数据
const DETAIL_CACHE_MAX = 12;      // 内存缓存条目上限：滚轮缩放会不断产生新窗口
let _detailId = null;
let _detailData = null;
let _detailRange = DETAIL_DEFAULT_RANGE;
let _detailEnd = null;            // 窗口右端；null = 贴着现在
let _detailExtent = { oldest: 0, newest: 0 };
let _detailTimer = null;
let _detailShownKey = null;       // 当前已渲染的 id:range:end，用来决定是否先用缓存顶一下
let _detailView = null;           // 'detail' | 'events'：同一节点的两个页面共用一份数据
let _pingSamples = [];            // 延迟图当前这份数据（悬停取值要用，与图表同源）
let _loadSamples = [];            // 负载图（CPU/内存/磁盘）当前数据
let _aggSamples = [];             // 文件系统总使用率图当前数据
const _chartHovers = {};          // key -> { hide }：各图在启动时把悬停控制器登记进来
function hideChartHovers(...keys) {
  keys.forEach(k => { const h = _chartHovers[k]; if (h) h.hide(); });
}
const _detailCache = new Map();

function cacheKey(id, range, end) {
  // 平移/缩放的窗口各自缓存，来回拖动不用反复请求
  return id + ':' + range + ':' + (end == null ? 'now' : Math.round(end));
}

function cacheGet(id, range, end) {
  const key = cacheKey(id, range, end);
  const hit = _detailCache.get(key);
  if (hit && Date.now() - hit.ts < DETAIL_CACHE_MS) return hit.data;
  try {
    const raw = sessionStorage.getItem('probe-detail:' + key);
    if (raw) {
      const stored = JSON.parse(raw);
      if (stored && Date.now() - stored.ts < DETAIL_CACHE_MS) {
        _detailCache.set(key, stored);
        return stored.data;
      }
    }
  } catch (_) { /* sessionStorage 不可用就当没有缓存 */ }
  return null;
}

function cachePut(id, range, end, data) {
  const entry = { data, ts: Date.now() };
  const key = cacheKey(id, range, end);
  _detailCache.set(key, entry);
  // 滚轮缩放会不断产生新窗口，内存里留最近几条就够了
  while (_detailCache.size > DETAIL_CACHE_MAX) {
    const oldest = _detailCache.keys().next().value;
    if (oldest === key) break;            // 刚写进去的就是最旧的，别把自己删了
    _detailCache.delete(oldest);
  }
  // 只有预设区间才写 sessionStorage：缩放/平移出来的窗口数量没有上限，
  // 一个节点翻几次就是几 MB，配额一满反而拖慢渲染（失败也无所谓，内存缓存还在）
  if (end == null) {
    try {
      sessionStorage.setItem('probe-detail:' + key, JSON.stringify(entry));
    } catch (_) { /* 超配额/隐私模式：内存缓存仍然有效 */ }
  }
}

function ago(ts) {
  const d = Math.max(0, Date.now() / 1000 - (Number(ts) || 0));
  if (d < 60) return Math.round(d) + ' 秒前';
  if (d < 3600) return Math.round(d / 60) + ' 分钟前';
  if (d < 86400) return Math.round(d / 3600) + ' 小时前';
  return Math.round(d / 86400) + ' 天前';
}

function clock(ts) {
  const d = new Date((Number(ts) || 0) * 1000), p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function detailTimer() { return _detailTimer; }   // 测试用：确认关闭后没有遗留定时器

/* view = 'detail' | 'events'：事件日志单开一页，免得日志多时把详情页拉得很长。
   两个页面共用同一个 _detailId 与同一份响应，来回切页不重新拉数据。 */
function openDetail(id, view) {
  const want = view === 'events' ? 'events' : 'detail';
  if (_detailId !== id) {
    _detailId = id;
    _detailData = null;
    _detailShownKey = null;
    _detailEnd = null;
    _detailView = null;            // 换节点时强制重画
    ['#detail-head', '#detail-spec', '#detail-bars', '#detail-net-stats', '#detail-ping-row',
     '#detail-events-summary', '#detail-ifaces', '#detail-disks', '#detail-disk-table',
     '#events-list', '#events-head'].forEach(sel => {
      const el = $(sel);
      if (el) { el.innerHTML = ''; el.hidden = false; }
    });
    $('#detail-title').textContent = '加载中…';
    $('#events-title').textContent = '事件日志';
  }
  $('#dashboard').hidden = true;
  $('#admin-panel').hidden = true;
  $('#node-detail').hidden = want !== 'detail';
  $('#node-events').hidden = want !== 'events';
  _detailView = want;
  updateGroupNav();
  updateDetailNav();
  window.scrollTo({ top: 0 });
  // 同一节点在两个页面之间切换：手里已有数据就直接重画，切页是瞬时的
  if (_detailData) renderDetail(_detailData);
  loadDetail();
  startDetailPolling();
}

function closeDetail() {
  _detailId = null;
  _detailData = null;
  _detailShownKey = null;
  _detailView = null;
  stopDetailPolling();
  $('#node-detail').hidden = true;
  $('#node-events').hidden = true;
  // 后台面板如果开着，就别把仪表盘也显示出来
  if ($('#admin-panel').hidden) $('#dashboard').hidden = false;
  updateGroupNav();
  updateDetailNav();
}

function startDetailPolling() {
  stopDetailPolling();
  _detailTimer = setInterval(() => { if (_detailId) loadDetail(); }, DETAIL_POLL_MS);
}

function stopDetailPolling() {
  if (_detailTimer) { clearInterval(_detailTimer); _detailTimer = null; }
}

async function loadDetail() {
  const id = _detailId, range = _detailRange, end = _detailEnd;
  if (!id) return;
  // 先用缓存顶一下（切区间/拖时间轴/重开该节点时几乎瞬开），随后仍会拉最新数据
  const key = cacheKey(id, range, end);
  if (_detailShownKey !== key) {
    const cached = cacheGet(id, range, end);
    if (cached) { _detailShownKey = key; _detailData = cached; renderDetail(cached); }
  }
  try {
    const q = `range=${range}` + (end == null ? '' : `&end=${Math.round(end)}`);
    const data = await api(`/api/nodes/${encodeURIComponent(id)}?${q}`);
    // 期间已切走/换了窗口，别用旧响应覆盖
    if (_detailId !== id || _detailRange !== range || _detailEnd !== end) return;
    cachePut(id, range, end, data);
    if (isFinite(Number(data.oldest))) {
      _detailExtent = { oldest: Number(data.oldest), newest: Number(data.newest) };
    }
    _detailShownKey = key;
    _detailData = data;
    renderDetail(data);
  } catch (e) {
    if (_detailId !== id) return;
    $('#detail-title').textContent = '节点不存在或已删除';
    $('#detail-head').innerHTML =
      '<p class="hint">该节点可能已被删除或封禁。' +
      '<a href="#" id="detail-head-back">返回仪表盘</a></p>';
    const back = $('#detail-head-back');
    if (back) back.onclick = ev => { ev.preventDefault(); location.hash = ''; };
  }
}

/* 缩放/平移后统一走这里：只改窗口，不重复写渲染逻辑。
   end 传数值 = 钉住这个历史窗口；传 null = 贴着现在，跟着新数据往前走。 */
function setWindow(range, end) {
  _detailRange = Math.round(range);
  _detailEnd = end;
  syncRangeButtons();
  if (_detailId) loadDetail();
}

function applyWindow(next) {
  if (!next) return;
  setWindow(next.range, next.end);
}

/* 服务端给的数据边界。还没拿到响应时用"最近 24 小时"兜底，
   否则 clampWindow 会把窗口夹成 1 秒这种废值。 */
function detailExtent() {
  const ext = _detailExtent;
  if (ext && ext.newest > ext.oldest) return ext;
  const now = Math.floor(Date.now() / 1000);
  return { oldest: now - PING_MAX_RANGE, newest: now };
}

function currentWindow() {
  const ext = detailExtent();
  return clampWindow(_detailRange, _detailEnd, ext.oldest, ext.newest);
}

function renderDetail(data) {
  const n = data.node || {};
  renderDetailHead(n);
  renderEventsHead(n);
  renderDetailSpec(n);
  renderDetailLoad(data);
  renderDetailNet(n, data.history || []);
  renderDetailIfaces(n);
  renderDetailDisks(data);
  renderDetailDiskAgg(data);
  renderDetailPing(data.ping_history || [], n);
  renderDetailEvents(data.events || []);
}

/* 节点头部的一行字段：详情页和事件页共用，免得两处各写一份 */
function detailHeadRow(n) {
  const row = document.createElement('div');
  row.className = 'detail-head-row';
  const loc = document.createElement('span');
  loc.className = 'loc';
  loc.innerHTML = countryFlag(n.country);      // 只插入正则校验过的国家码
  const fields = [
    ['状态', n.online ? '在线' : '离线', 'status ' + (n.online ? 'on' : 'off')],
    ['主机名', n.hostname || '—', ''],
    ['最后上报', n.updated ? ago(n.updated) + '（' + clock(n.updated) + '）' : '—', ''],
    ['运行时长', n.uptime ? duration(n.uptime) : '—', ''],
  ];
  row.append(loc);
  fields.forEach(([label, value, cls]) => {
    const w = document.createElement('span');
    w.className = 'detail-field';
    const l = document.createElement('em');
    l.textContent = label;
    const v = document.createElement('b');
    v.textContent = value;
    if (cls) v.className = cls;
    w.append(l, v);
    row.append(w);
  });
  return row;
}

function renderDetailHead(n) {
  $('#detail-title').textContent = n.name || n.hostname || '未命名节点';
  const box = $('#detail-head');
  box.innerHTML = '';
  box.append(detailHeadRow(n));
}

function renderEventsHead(n) {
  const title = $('#events-title');
  if (title) title.textContent = (n.name || n.hostname || '未命名节点') + ' · 事件日志';
  const box = $('#events-head');
  if (!box) return;
  box.innerHTML = '';
  box.append(detailHeadRow(n));
}

function renderDetailSpec(n) {
  const box = $('#detail-spec');
  box.innerHTML = '';
  const rows = [];
  const str = (label, value) => { const s = String(value == null ? '' : value).trim(); if (s) rows.push([label, s]); };
  const num = (label, value, fmt) => { const v = Number(value) || 0; if (v > 0) rows.push([label, fmt ? fmt(v) : String(v)]); };
  // 把若干片段拼成一行；没有片段就不出这一行
  const grouped = (label, ...parts) => { const s = parts.filter(Boolean).join(' · '); if (s) rows.push([label, s]); };
  const bitNum = (value, fmt) => { const v = Number(value) || 0; return v > 0 ? (fmt ? fmt(v) : String(v)) : ''; };
  const bitStr = value => String(value == null ? '' : value).trim();

  str('CPU 型号', n.cpu_model);
  grouped('CPU 规格',
    bitNum(n.cpu_cores, v => v + ' 核'), bitStr(n.arch),
    bitNum(n.cpu_mhz, v => (v / 1000).toFixed(2) + ' GHz'),
    bitStr(n.cpu_cache) && 'L3 ' + bitStr(n.cpu_cache));

  grouped('操作系统', bitStr(n.os),
    bitNum(n.os_version_id && (Number(n.os_version_id) || n.os_version_id), v => '版本 ' + v),
    bitStr(n.os_codename) && '(' + bitStr(n.os_codename) + ')');
  str('发行版 ID', n.os_id);
  str('内核版本', n.kernel);
  str('内核详情', n.kernel_full);

  grouped('进程',
    bitNum(n.procs, v => v + ' 个进程'), bitNum(n.running, v => v + ' 运行中'),
    bitNum(n.threads, v => v + ' 线程'));

  grouped('内存',
    bitNum(n.mem_total, v => bytes(v) + ' 内存'),
    bitNum(n.swap_total, v => '交换 ' + bytes(v) + (bitNum(n.swap_used) ? '（已用 ' + bytes(n.swap_used) + '）' : '')),
    bitNum(n.mem_cached, v => '缓存 ' + bytes(v)));

  grouped('磁盘', bitNum(n.disk_total, v => bytes(v) + ' 容量'), bitNum(n.disk, v => '已用 ' + v + '%'));

  grouped('主机',
    bitStr(n.virt) && bitStr(n.virt) + ' 虚拟化',
    bitNum(n.load1, () => '负载 ' + (Number(n.load1) || 0) + ' / ' + (Number(n.load5) || 0) + ' / ' + (Number(n.load15) || 0)),
    bitNum(n.iowait, v => 'iowait ' + v + '%'),
    bitNum(n.tcp_conn, v => 'TCP 连接 ' + v),
    bitNum(n.temp_c, v => v + '°C'));

  if (!rows.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = '暂无可用数据。';
    box.append(p);
    return;
  }
  rows.forEach(([label, value]) => {
    const r = document.createElement('div');
    r.className = 'spec-row';
    const l = document.createElement('em');
    l.textContent = label;
    const v = document.createElement('b');
    v.textContent = value;
    r.append(l, v);
    box.append(r);
  });
  // 老客户端仍会上报内存/磁盘等旧字段，所以不能靠"整块为空"来判断。
  // 只要缺 CPU 型号和内核版本，就说明 agent 没升级，补一条提示。
  if (!bitStr(n.cpu_model) && !bitStr(n.kernel)) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = '该节点客户端版本较旧，未上报 CPU 型号、系统与内核版本。' +
      '重新执行一次客户端安装命令后即可显示。';
    box.append(p);
  }
}

function renderDetailLoad(data) {
  const n = data.node || {};
  const samples = data.history || [];
  // 大号进度条，和列表页一致
  const bars = $('#detail-bars');
  bars.innerHTML = '';
  [['CPU', n.cpu], ['内存', n.memory], ['磁盘', n.disk]].forEach(([label, value]) => {
    const v = Math.min(Math.max(Number(value) || 0, 0), 100);
    const wrap = document.createElement('div');
    wrap.className = 'bar';
    const l = document.createElement('label');
    l.textContent = label;
    const track = document.createElement('div');
    track.className = 'bar-track';
    const fill = document.createElement('div');
    fill.className = 'bar-fill';
    fill.style.width = v + '%';
    fill.style.background = v > 80 ? 'linear-gradient(90deg,var(--bar-hot-1),var(--bar-hot-2))'
      : v > 60 ? 'linear-gradient(90deg,var(--bar-mid-1),var(--bar-mid-2))'
      : 'linear-gradient(90deg,var(--bar-ok-1),var(--bar-ok-2))';
    track.append(fill);
    const b = document.createElement('b');
    b.textContent = v + '%';
    wrap.append(l, track, b);
    bars.append(wrap);
  });
  const hint = $('#detail-load-hint');
  if (hint) hint.textContent = PING_RANGE_LABELS[_detailRange] || '';
  const loadSvg = document.querySelector('#node-detail .load-svg');
  _loadSamples = samples;           // 悬停取值用；与图表同源
  hideChartHovers('load');
  if (!chartPlaceholder(loadSvg, samples)) pctLines(loadSvg, samples, LOAD_SERIES, 96);
  renderTimeAxis(document.querySelector('#node-detail .load-xaxis'), samples);
}

function renderDetailNet(n, samples) {
  const box = $('#detail-net-stats');
  box.innerHTML = '';
  const stats = [
    ['实时下载', mbps(n.network_rx)],
    ['实时上传', mbps(n.network_tx)],
    ['累计流量', bytesTotal(n.net_total_rx, n.net_total_tx) || '—'],
    ['错误 / 丢包', (Number(n.net_err) || 0) + ' / ' + (Number(n.net_drop) || 0)],
  ];
  stats.forEach(([label, value]) => {
    const s = document.createElement('span');
    const l = document.createElement('em');
    l.textContent = label;
    const v = document.createElement('b');
    v.textContent = value;
    s.append(l, v);
    box.append(s);
  });
  const canvas = document.querySelector('#node-detail .net-canvas');
  if (canvas) requestAnimationFrame(() => networkChart(canvas, samples, n, { count: 300, height: 120 }));
}

function renderDetailPing(samples, n) {
  // 服务端已按 [end-range, end] 裁好了这段；这里不能再拿 n.updated（≈现在）
  // 二次过滤，否则把时间轴往回拖后会把更早的半段数据错误丢掉。
  const win = pingWindow({ ping_history: samples, updated: _detailEnd ?? n.updated }, _detailRange);
  _pingSamples = win;               // 悬停取值用；与图表是同一份数据
  hideChartHovers('ping');          // 马上要重画了，旧提示先收起
  const svg = document.querySelector('#node-detail .ping-svg');
  if (svg) pingChart(svg, win, 96);
  lossChart(document.querySelector('#node-detail .loss-svg'), win, 18);
  const lv = document.querySelector('#node-detail .loss-val');
  if (lv) {
    const st = lossStats(win);
    lv.textContent = st.total ? (st.pct < 10 ? st.pct.toFixed(1) : st.pct.toFixed(0)) + '%' : '—';
    lv.className = 'loss-val ' + (st.pct === 0 ? 'ok' : st.pct < 5 ? 'warn' : 'bad');
  }
  renderTimeAxis(document.querySelector('#node-detail .ping-xaxis'), win);
  const winLabel = $('#ping-window');
  if (winLabel) {
    const st = lossStats(win);
    const pct = st.total ? (st.pct < 10 ? st.pct.toFixed(1) : st.pct.toFixed(0)) + '%' : '—';
    winLabel.textContent = `${win.length} 个采样点 · 丢包率 ${pct}`;
  }
  // 三网当前延迟徽章
  const prow = $('#detail-ping-row');
  if (!prow) return;
  prow.innerHTML = '';
  const icons = PING_NAMES;
  ['ct', 'cu', 'cm'].forEach(k => {
    const v = n['tcp_ping_' + k];
    if (!v) return;
    const ms = Number(v);
    const cls = ms < 0 ? 'timeout' : ms <= 100 ? 'fast' : ms <= 300 ? 'mid' : 'slow';
    const s = document.createElement('span');
    s.className = `ping ${k} ${cls}`;
    s.textContent = `${icons[k]} ${ms < 0 ? '超时' : ms + 'ms'}`;
    prow.append(s);
  });
  // 三网丢包：每个运营商一行"时间线 + 区间丢包率"。
  // 百分比与"什么时候不通"放在同一行，因此不再往上面的徽章行里塞重复的百分比。
  const cbox = $('#detail-loss-carriers');
  if (cbox) {
    cbox.innerHTML = '';
    ['ct', 'cu', 'cm'].forEach(k => {
      let lost = 0, total = 0;
      win.forEach(s => {
        const v = Number(s[k]) || 0;
        if (v < 0) { lost++; total++; } else if (v > 0) total++;
      });
      const pct = total ? Math.round(lost / total * 100) : 0;
      const row = document.createElement('div');
      row.className = 'loss-row loss-carrier';
      const tag = document.createElement('span');
      tag.className = 'loss-tag';
      tag.textContent = icons[k];
      // 用 createElementNS：SVG 元素必须建在 SVG 命名空间里，否则画不出来。
      // 兜底走 createElement —— 测试用的最小 DOM 桩没有 createElementNS
      // （上面框选层的 rect 也是同样的写法）。
      const csvg = document.createElementNS
        ? document.createElementNS('http://www.w3.org/2000/svg', 'svg')
        : document.createElement('svg');
      csvg.setAttribute('class', 'loss-svg');
      csvg.setAttribute('viewBox', '0 0 600 10');
      csvg.setAttribute('preserveAspectRatio', 'none');
      const val = document.createElement('b');
      val.className = 'loss-val ' + (pct === 0 ? 'ok' : pct < 5 ? 'warn' : 'bad');
      val.textContent = total ? pct + '%' : '—';
      row.append(tag, csvg, val);
      cbox.append(row);
      carrierLossChart(csvg, win, k, 10);
    });
  }
}

/* ---------- 事件日志 ---------- */
const EVENT_LEVELS = { error: '严重', warn: '警告', info: '信息' };
const EVENT_KINDS = {
  cpu: 'CPU', memory: '内存', disk: '磁盘', iowait: 'iowait',
  offline: '离线', ping_timeout: '超时', ping_loss: '丢包', ping_slow: '延迟',
};

function eventRow(e) {
  const row = document.createElement('div');
  row.className = 'event ev-' + (EVENT_LEVELS[e.level] ? e.level : 'info');
  const t = document.createElement('em');
  t.textContent = clock(e.time);
  const kind = document.createElement('span');
  kind.className = 'ev-kind';
  kind.textContent = EVENT_KINDS[e.kind] || e.kind || '事件';
  const text = document.createElement('b');
  text.textContent = e.text || '';
  row.append(t, kind, text);
  return row;
}

/* 详情页只放"摘要 + 最近几条"，完整列表在事件页（单开一页），
   否则事件一多就会把详情页拉得极长。 */
function renderDetailEvents(events) {
  const list = $('#events-list');
  if (list) {
    list.innerHTML = '';
    if (!events.length) {
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = '当前区间内没有触发任何阈值或异常。';
      list.append(p);
    } else {
      events.forEach(e => list.append(eventRow(e)));
    }
  }

  const box = $('#detail-events-summary');
  if (!box) return;
  box.innerHTML = '';
  if (!events.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = '当前区间内没有触发任何阈值或异常。';
    box.append(p);
    return;
  }
  const counts = { error: 0, warn: 0, info: 0 };
  events.forEach(e => { counts[EVENT_LEVELS[e.level] ? e.level : 'info'] += 1; });
  const chips = document.createElement('div');
  chips.className = 'event-counts';
  ['error', 'warn', 'info'].forEach(lv => {
    if (!counts[lv]) return;
    const s = document.createElement('span');
    s.className = 'ev-count ev-' + lv;
    s.textContent = EVENT_LEVELS[lv] + ' ' + counts[lv];
    chips.append(s);
  });
  const total = document.createElement('span');
  total.className = 'ev-count';
  total.textContent = '共 ' + events.length + ' 条';
  chips.append(total);
  box.append(chips);

  const recent = document.createElement('div');
  recent.className = 'event-list';
  events.slice(0, 3).forEach(e => recent.append(eventRow(e)));
  box.append(recent);

  if (events.length > 3) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'ghost small';
    more.id = 'detail-events-more';
    more.textContent = '查看全部 ' + events.length + ' 条';
    more.onclick = () => { location.hash = '#/node/' + (_detailId || '') + '/events'; };
    box.append(more);
  }
}

/* ---------- 按接口快照 ---------- */
function renderDetailIfaces(n) {
  const box = $('#detail-ifaces');
  if (!box) return;
  box.innerHTML = '';
  const list = Array.isArray(n.ifaces) ? n.ifaces : [];
  if (!list.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const table = document.createElement('table');
  table.className = 'mini-table';
  const head = document.createElement('tr');
  ['接口', '累计接收', '累计发送', '错误', '丢包'].forEach(h => {
    const th = document.createElement('th');
    th.textContent = h;
    head.append(th);
  });
  table.append(head);
  list.forEach(it => {
    const tr = document.createElement('tr');
    const cells = [it.name, bytes(it.rx), bytes(it.tx),
                   String(Number(it.err) || 0), String(Number(it.drop) || 0)];
    cells.forEach((v, i) => {
      const td = document.createElement('td');
      td.textContent = v;
      if (i >= 3 && Number(v) > 0) td.className = 'bad';
      tr.append(td);
    });
    table.append(tr);
  });
  box.append(table);
}

/* ---------- 多盘用量 ---------- */
/* 摘要行 = 硬件磁盘，来自 lsblk 的块设备树（服务端已把文件系统归到所属物理盘上）。
   挂载点表格 = df 看到的文件系统。两者不是一回事：
     · 一块盘可以有多个分区 / 多个挂载点；
     · LVM / RAID 会让多块物理盘只对应一个挂载点，此时单盘的"已用"没有唯一答案，
       所以只标角色（LVM / RAID1…），不编造百分比。
   没有 lsblk（老客户端或极简系统）时退回按文件系统展示，并明确标注出来。 */
function renderDetailDisks(data) {
  const n = (data && data.node) || {};
  const box = $('#detail-disks');
  const tbox = $('#detail-disk-table');
  const hint = $('#detail-disks-hint');
  const hw = Array.isArray(n.hardware_disks) ? n.hardware_disks : [];
  const list = Array.isArray(n.disks) ? n.disks : [];

  if (box) {
    box.innerHTML = '';
    box.hidden = !(hw.length || list.length);
    if (hw.length) {
      hw.forEach((d, i) => {
        const has = d.pct !== null && d.pct !== undefined;
        const pct = has ? Number(d.pct) : null;
        const chip = document.createElement('span');
        chip.className = 'disk-chip' +
          (has ? (pct >= 90 ? ' bad' : pct >= 75 ? ' warn' : '') : ' role');
        const name = document.createElement('b');
        name.textContent = '磁盘' + (i + 1);
        const val = document.createElement('em');
        const bits = ['/dev/' + d.name, bytes(d.size), d.media].filter(Boolean);
        val.textContent = bits.join(' · ') + ' - ' +
          (has ? pct + '%' : (d.role ? String(d.role).toUpperCase() : '—'));
        chip.append(name, val);
        box.append(chip);
      });
      if (hint) hint.textContent = hw.length + ' 块物理磁盘';
    } else {
      list.forEach((d, i) => {
        const pct = Number(d.pct) || 0;
        const chip = document.createElement('span');
        chip.className = 'disk-chip' + (pct >= 90 ? ' bad' : pct >= 75 ? ' warn' : '');
        const name = document.createElement('b');
        name.textContent = '文件系统' + (i + 1);
        const val = document.createElement('em');
        val.textContent = d.mount + ' · ' + bytes(d.total) + ' - ' + pct + '%';
        chip.append(name, val);
        box.append(chip);
      });
      if (hint) {
        // 区分"客户端旧"和"这台机器没有 lsblk"：前者用户自己能修（重跑安装命令），
        // 后者修不了。老记录里没有这个标记，按"客户端旧"提示（更常见也更可操作）。
        hint.textContent = n.hdisks_reported === true
          ? '系统缺少 lsblk · 此处按文件系统显示'
          : '客户端较旧 · 在节点上重跑安装命令即可采集硬件磁盘';
      }
    }
  }

  if (!tbox) return;
  tbox.innerHTML = '';
  tbox.hidden = !list.length;
  if (!list.length) return;
  const table = document.createElement('table');
  table.className = 'mini-table';
  const head = document.createElement('tr');
  ['挂载点', '容量', '已用', '使用率'].forEach(h => {
    const th = document.createElement('th');
    th.textContent = h;
    head.append(th);
  });
  table.append(head);
  list.forEach(d => {
    const tr = document.createElement('tr');
    const pct = Number(d.pct) || 0;
    const cells = [d.mount, bytes(d.total), bytes(d.used), pct + '%'];
    cells.forEach((v, k) => {
      const td = document.createElement('td');
      td.textContent = v;
      // 与丢包率同一套配色：≥90% 标红
      if (k === 3 && pct >= 90) td.className = 'bad';
      tr.append(td);
    });
    table.append(tr);
  });
  tbox.append(table);
}

/* ---------- 总负载率（所有磁盘的已用合计 / 容量合计） ---------- */
/* 值由服务端在入库时算好写进历史样本的 disk_agg，前端只负责画。
   老样本 / 老客户端没有这个键时，退回同一条样本的 disk（根盘），曲线不会断。 */
function renderDetailDiskAgg(data) {
  const svg = document.querySelector('#node-detail .diskagg-svg');
  if (!svg) return;
  const samples = (data.history || []).map(s => Object.assign({}, s, {
    disk_agg: (s.disk_agg === undefined || s.disk_agg === null) ? s.disk : s.disk_agg,
  }));
  _aggSamples = samples;            // 悬停取值用
  hideChartHovers('agg');
  if (!chartPlaceholder(svg, samples)) {
    pctLines(svg, samples, [{ key: 'disk_agg', cssVar: '--load-disk', fallback: '#f59e0b' }], 80);
  }
  renderTimeAxis(document.querySelector('#node-detail .diskagg-xaxis'), samples);
  const hint = $('#detail-diskagg-hint');
  if (hint) {
    const last = samples[samples.length - 1];
    const v = last ? Number(last.disk_agg) : NaN;
    hint.textContent = Number.isFinite(v) ? '当前 ' + (Math.round(v * 10) / 10) + '%' : '';
  }
}

/* ---------- 延迟折线 + 丢包条 ---------- */
let _uid = 0;

/* 三网的顺序与显示名：图表、徽章、丢包行、悬停提示共用一份 */
const PING_CARRIERS = [['ct', '电信'], ['cu', '联通'], ['cm', '移动']];
const PING_NAMES = Object.fromEntries(PING_CARRIERS);

/* 悬停取值：按 SVG 横坐标（0..600）找最近的那个采样点。
   采样点只有几百个，线性扫一遍就够，不必二分。 */
function nearestSampleIndex(samples, x, w = 600) {
  if (!samples || !samples.length) return -1;
  const xs = xPositions(samples, w);
  let best = 0, bestD = Infinity;
  for (let i = 0; i < xs.length; i++) {
    const d = Math.abs(xs[i] - x);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

/* 悬停提示的内容。纯函数（不碰 DOM），方便单测：
   每个运营商给一行，再给该采样点的丢包率；全都没配置时就不提丢包。 */
function pingTipParts(sample) {
  if (!sample) return [];
  const parts = [];
  let configured = 0;
  PING_CARRIERS.forEach(([k, name]) => {
    const v = Number(sample[k]) || 0;
    if (v === 0) {
      parts.push({ cls: 'tip-na', text: name + ' 未配置' });
    } else if (v < 0) {
      configured += 1;
      parts.push({ cls: 'tip-to', text: name + ' 超时' });
    } else {
      configured += 1;
      parts.push({ cls: '', text: name + ' ' + Math.round(v) + 'ms' });
    }
  });
  if (configured > 1) {                       // 只有一个目标时谈丢包率没意义
    parts.push({ cls: 'tip-loss', text: '丢包 ' + Math.round(sampleLoss(sample) * 100) + '%' });
  }
  return parts;
}

/* 负载图的三条曲线：CPU / 内存 / 磁盘，都是 0-100 的百分比 */
const LOAD_LABELS = { cpu: 'CPU', memory: '内存', disk: '磁盘' };

function loadTipParts(sample) {
  if (!sample) return [];
  return LOAD_SERIES.map(s => ({
    cls: '',
    text: LOAD_LABELS[s.key] + ' ' + Math.round(Number(sample[s.key]) || 0) + '%',
  }));
}

/* 文件系统总使用率图只有一条曲线 */
function diskAggTipParts(sample) {
  if (!sample) return [];
  const v = Number(sample.disk_agg);
  return [{ cls: '', text: '总使用率 ' + (Number.isFinite(v) ? Math.round(v * 10) / 10 : 0) + '%' }];
}

/* ---------- 图表悬停（延迟图 / 负载图 / 总使用率图共用） ----------
   - getSamples(): 每次现取，保证与图表当前那份数据同源；
   - parts(sample): 气泡内容，纯函数，便于单测。
   图表每次重绘都会重写 innerHTML，所以指示线不靠渲染侧补，而是在需要时按需重建（自愈）。 */
function wireChartHover(cfg) {
  const svg = cfg.svg;
  if (!svg || !svg.addEventListener) return { hide: () => {} };
  const body = svg.parentElement;
  let tip = null;
  const ensureLine = () => {
    let l = svg.querySelector ? svg.querySelector('.chart-hover') : null;
    if (!l) {
      l = document.createElementNS
        ? document.createElementNS('http://www.w3.org/2000/svg', 'line')
        : document.createElement('line');
      l.setAttribute('class', 'chart-hover');
      l.setAttribute('y1', '0');
      l.setAttribute('y2', String(cfg.height || 96));
      svg.append(l);
    }
    return l;
  };
  const hide = () => {
    if (tip) tip.hidden = true;
    const l = svg.querySelector ? svg.querySelector('.chart-hover') : null;
    if (l) l.setAttribute('visibility', 'hidden');
  };
  svg.addEventListener('mousemove', ev => {
    const samples = cfg.getSamples();
    if (!body || !samples || !samples.length) return;
    const rect = svg.getBoundingClientRect ? svg.getBoundingClientRect() : null;
    if (!rect || !rect.width) return;
    const idx = nearestSampleIndex(samples, (ev.clientX - rect.left) / rect.width * 600, 600);
    if (idx < 0) return;
    const xs = xPositions(samples, 600);
    const l = ensureLine();
    l.setAttribute('x1', xs[idx].toFixed(1));
    l.setAttribute('x2', xs[idx].toFixed(1));
    l.setAttribute('visibility', 'visible');
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'chart-tip';
      body.append(tip);
    }
    tip.innerHTML = '';
    const t = document.createElement('b');
    t.textContent = clock(samples[idx].time);
    tip.append(t);
    cfg.parts(samples[idx]).forEach(p => {
      const s = document.createElement('i');
      s.className = p.cls || '';
      s.textContent = p.text;
      tip.append(s);
    });
    tip.hidden = false;
    // 跟随光标：用 SVG 内的真实像素定位，再夹进容器，别让提示被裁掉。
    // svg.offsetLeft 对 SVG 元素在 Chrome/Firefox 下是 undefined，改用上面算好的 rect。
    const bodyW = body.clientWidth || 0;
    const svgW = svg.clientWidth || 0;
    const px = (rect ? rect.left - body.getBoundingClientRect().left : 0) + (Number(xs[idx]) / 600) * svgW;
    const half = Math.min(140, (tip.offsetWidth || 0) / 2);
    tip.style.left = (bodyW ? Math.max(half + 4, Math.min(px, bodyW - half - 4)) : px) + 'px';
    tip.style.top = '2px';
  });
  svg.addEventListener('mouseleave', hide);
  return { hide };
}

function pingChart(svg, samples = [], height = 48) {
  const w = 600, h = height, pad = 4;
  if (!svg) return;
  if (!samples.length) { svg.innerHTML = ''; return; }
  const xs = xPositions(samples, w);
  const all = samples.flatMap(s => ['ct', 'cu', 'cm'].map(k => Number(s[k]) || 0)).filter(v => v > 0);
  if (!all.length) { svg.innerHTML = ''; return; }
  const peak = Math.max(1, ...all);
  const py = v => h - pad - (Number(v) || 0) / peak * (h - pad * 2);
  const cs = getComputedStyle(document.body);
  const colors = {
    ct: (cs.getPropertyValue('--ping-ct') || '#2979FF').trim(),
    cu: (cs.getPropertyValue('--ping-cu') || '#E64A19').trim(),
    cm: (cs.getPropertyValue('--ping-cm') || '#00C853').trim(),
  };
  const uid = 'pg' + (++_uid);
  const baseY = (h - pad).toFixed(1);
  let html = vGridHtml(samples, svg.clientWidth || 0, h) + `<defs>${['ct', 'cu', 'cm'].map(k =>
    `<linearGradient id="${uid}-${k}" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0" stop-color="${colors[k]}" stop-opacity=".30"/>` +
    `<stop offset="1" stop-color="${colors[k]}" stop-opacity="0"/>` +
    `</linearGradient>`).join('')}</defs>`;
  [[1, '3'], [0.5, '3,3']].forEach(([f, dash]) => {
    html += `<line x1="0" y1="${py(peak * f).toFixed(1)}" x2="${w}" y2="${py(peak * f).toFixed(1)}" stroke="var(--line)" stroke-dasharray="${dash}"/>`;
  });
  html += `<line x1="0" y1="${baseY}" x2="${w}" y2="${baseY}" stroke="var(--line)"/>`;
  ['ct', 'cu', 'cm'].forEach(k => {
    const pts = [];
    samples.forEach((s, i) => {
      const v = Number(s[k]) || 0;
      if (v > 0) pts.push([xs[i], py(v)]);
    });
    if (!pts.length) return;
    const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('');
    const area = line + `L${pts[pts.length - 1][0].toFixed(1)} ${baseY}L${pts[0][0].toFixed(1)} ${baseY}Z`;
    html += `<path d="${area}" fill="url(#${uid}-${k})" stroke="none"/>`;
    html += `<path d="${line}" fill="none" stroke="${colors[k]}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
    const last = pts[pts.length - 1];
    html += `<circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.2" fill="${colors[k]}"/>`;
  });
  svg.innerHTML = html;
  const axis = svg.parentElement && svg.parentElement.querySelector('.y-axis');
  if (axis) {
    const spans = axis.querySelectorAll('span');
    if (spans[0]) spans[0].textContent = Math.round(peak);
    if (spans[1]) spans[1].textContent = Math.round(peak / 2);
    if (spans[2]) spans[2].textContent = '0';
  }
}

/* 单个采样点的丢包比例（0~1）。0 表示该运营商未配置目标，不计入分母。 */
function sampleLoss(sample) {
  let lost = 0, total = 0;
  ['ct', 'cu', 'cm'].forEach(k => {
    const v = Number(sample[k]) || 0;
    if (v < 0) { lost++; total++; } else if (v > 0) total++;
  });
  return total ? lost / total : 0;
}

/* 丢包条：与上方延迟折线共用时间轴。柱子宽度跟随实际时间间隔，
   抽样后的老数据格子更宽，图才没有说谎。 */
function lossChart(svg, samples = [], height = 18) {
  const w = 600, h = height;
  if (!svg) return;
  if (!samples.length) { svg.innerHTML = ''; return; }
  const xs = xPositions(samples, w);
  let bars = '';
  for (let i = 0; i < samples.length; i++) {
    const ratio = sampleLoss(samples[i]);
    const x0 = xs[i];
    const x1 = i + 1 < samples.length ? xs[i + 1] : w;
    const bw = Math.max(1.2, x1 - x0);
    const bh = ratio > 0 ? Math.max(2.5, ratio * (h - 2)) : 1.2;
    const cls = ratio >= 1 ? 'bad' : ratio >= 0.34 ? 'warn' : ratio > 0 ? 'low' : 'none';
    bars += `<rect x="${x0.toFixed(1)}" y="${(h - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" class="loss-bar ${cls}"/>`;
  }
  svg.innerHTML = `<line x1="0" y1="${h - 0.5}" x2="${w}" y2="${h - 0.5}" stroke="var(--line)"/>` + bars;
}

/* 单运营商丢包时间线：该采样点该运营商探测失败就画一根满高红条，成功则画一条细底线。
   单个采样点只有"通 / 不通"两种结果，所以画成"哪个运营商在什么时候不通"的时间线，
   比画成折线更有意义。与上方延迟折线共用时间轴，可直接对上。 */
function carrierLossChart(svg, samples = [], key = 'ct', height = 10) {
  const w = 600, h = height;
  if (!svg) return;
  if (!samples.length) { svg.innerHTML = ''; return; }
  svg.setAttribute('viewBox', '0 0 600 ' + h);
  svg.setAttribute('preserveAspectRatio', 'none');
  const xs = xPositions(samples, w);
  let bars = '';
  for (let i = 0; i < samples.length; i++) {
    const v = Number(samples[i][key]) || 0;
    const x0 = xs[i];
    const x1 = i + 1 < samples.length ? xs[i + 1] : w;
    const bw = Math.max(1.2, x1 - x0).toFixed(1);
    if (v < 0) {
      bars += `<rect x="${x0.toFixed(1)}" y="1" width="${bw}" height="${h - 2}" class="loss-bar bad"/>`;
    } else if (v > 0) {
      bars += `<rect x="${x0.toFixed(1)}" y="${h - 3}" width="${bw}" height="2" class="loss-bar low"/>`;
    } else {
      bars += `<rect x="${x0.toFixed(1)}" y="${h - 1}" width="${bw}" height="1" class="loss-bar none"/>`;
    }
  }
  svg.innerHTML = `<line x1="0" y1="${h - 0.5}" x2="${w}" y2="${h - 0.5}" stroke="var(--line)"/>` + bars;
}

/* ---------- 详情页：延迟折线 + 丢包条 + 时间轴缩放的刻度 ---------- */
/* 三网颜色不再在这里硬编码：pingChart() 直接从 --ping-ct/cu/cm 读，深色主题才能换成低饱和版本。
   （原先这里还有个同内容的 CARRIERS 常量，全文件无人引用，已删除。） */

/* 刻度步长：跨度越大格子越粗。
   一律对齐到本地整点（而不是 UTC 整点），否则半小时时区（如印度 +5:30）
   标签会落在 :30 上。 */
function pickTickStep(span) {
  if (span <= 3600) return { step: 600, fmt: 'HH:MM' };          // ≤1h  → 10 分钟
  if (span <= 3 * 3600) return { step: 900, fmt: 'HH:MM' };      // ≤3h  → 15 分钟
  if (span <= 6 * 3600) return { step: 1800, fmt: 'HH:MM' };     // ≤6h  → 30 分钟
  if (span <= 12 * 3600) return { step: 3600, fmt: 'HH:00' };    // ≤12h → 1 小时
  if (span <= 86400) return { step: 3600, fmt: 'HH:00' };        // ≤24h → 1 小时
  return { step: 21600, fmt: 'MM-DD HH' };
}

function fmtTick(ts, fmt) {
  const d = new Date(ts * 1000), p = n => String(n).padStart(2, '0');
  if (fmt === 'HH:MM') return `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (fmt === 'MM-DD HH') return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}时`;
  return `${p(d.getHours())}:00`;
}

/* 时间刻度的分位。图表里的竖网格线与下方的 HTML 刻度标签共用这一套，
   所以两者必然一一对齐（各自的容器宽度相同，抽稀步长也会一致）。
   width 只用于决定抽稀：宽度不够就少画几根，免得糊成一片。 */
function timeTicks(samples, width) {
  if (!samples || samples.length < 2) return [];
  const t0 = Number(samples[0].time) || 0;
  const t1 = Number(samples[samples.length - 1].time) || 0;
  if (!(t1 > t0)) return [];
  const span = t1 - t0;
  const { step, fmt } = pickTickStep(span);
  const offset = new Date(t0 * 1000).getTimezoneOffset() * 60;   // 秒
  const all = [];
  for (let t = Math.ceil((t0 - offset) / step) * step + offset; t <= t1; t += step) {
    all.push({ x: (t - t0) / span, label: fmtTick(t, fmt) });
  }
  const maxTicks = width ? Math.max(2, Math.floor(width / 46)) : all.length;
  const stride = Math.max(1, Math.ceil(all.length / maxTicks));
  return all.filter((_, i) => i % stride === 0);
}

/* 时间轴竖网格线（虚线）。必须写在数据之前 —— SVG 按文档顺序绘制，
   先写的衬在下面，后写的会盖住曲线。
   vector-effect 不能省：viewBox 是 600 宽而实际宽度是它的两三倍，
   不锁定描边宽度的话竖线会被横向抻成 2~3px。 */
function vGridHtml(samples, width, h) {
  const ticks = timeTicks(samples, width);
  if (ticks.length < 2) return '';
  return ticks.map(t => {
    const x = (t.x * 600).toFixed(1);
    return `<line x1="${x}" y1="0" x2="${x}" y2="${h}" stroke="var(--line)"` +
      ` stroke-dasharray="3" vector-effect="non-scaling-stroke"/>`;
  }).join('');
}

/* 时间刻度标签。SVG 用了 preserveAspectRatio="none"，在里面放文字会被横向拉变形，
   所以刻度用 HTML 绝对定位叠在图的下面。 */
function renderTimeAxis(box, samples) {
  if (!box) return;
  box.innerHTML = '';
  timeTicks(samples, box.clientWidth || 0).forEach(tick => {
    const el = document.createElement('span');
    el.className = 'tick';
    el.style.left = (tick.x * 100).toFixed(3) + '%';
    el.textContent = tick.label;
    box.append(el);
  });
}

/* ---------- 时间窗口计算（纯函数，便于单测） ---------- */
const PING_MIN_RANGE = 300;
const PING_MAX_RANGE = 86400;

function clampWindow(range, end, oldest, newest) {
  const span = Math.max(1, newest - oldest);
  const r = Math.min(Math.max(range, PING_MIN_RANGE), Math.min(PING_MAX_RANGE, span));
  let e = (end == null || !isFinite(end)) ? newest : end;
  e = Math.min(Math.max(e, oldest + r), newest);
  if (oldest + r > newest) e = newest;      // 数据比窗口还短，贴着最新
  return { range: r, end: e };
}

/* factor < 1 放大，> 1 缩小；focus 是缩放中心的时间戳 */
function zoomWindow(range, end, factor, focus, oldest, newest) {
  const { range: r0, end: e0 } = clampWindow(range, end, oldest, newest);
  const since = e0 - r0;
  const ratio = Math.min(Math.max((focus - since) / r0, 0), 1);
  const r = r0 * factor;
  return clampWindow(r, focus + (1 - ratio) * r, oldest, newest);
}

function panWindow(range, end, deltaT, oldest, newest) {
  const { range: r0, end: e0 } = clampWindow(range, end, oldest, newest);
  return clampWindow(r0, e0 + deltaT, oldest, newest);
}

/* ---------- 路由：只有 #/node/<id> 一种，其余一律回列表 ---------- */
function route() {
  // #/node/<id>            → 节点详情
  // #/node/<id>/events     → 该节点的事件日志（单开一页）
  const m = /^#\/node\/([0-9a-fA-F]{6,64})(?:\/(events))?$/.exec(location.hash || '');
  if (m) openDetail(m[1], m[2] ? 'events' : 'detail');
  else closeDetail();
}
window.addEventListener('hashchange', route);

$('#detail-back').onclick = () => { location.hash = ''; };
$('#events-back').onclick = () => { location.hash = ''; };
$('#events-todetail').onclick = () => { location.hash = '#/node/' + (_detailId || ''); };

/* 侧边导航：分区跳转用 scrollIntoView 而不是 <a href="#...">——
   本应用是 hash 路由，锚点链接会被 route() 当成未知 hash 而退回列表页。
   顶栏是 sticky 的，所以各分区有 scroll-margin-top 抵消它的高度。 */
document.querySelectorAll('#detail-nav [data-sec]').forEach(btn => {
  btn.onclick = () => {
    const el = document.getElementById(btn.dataset.sec);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
});
$('#dn-events').onclick = () => { location.hash = '#/node/' + (_detailId || '') + '/events'; };
$('#dn-todetail').onclick = () => { location.hash = '#/node/' + (_detailId || ''); };
$('#dn-dashboard').onclick = () => { location.hash = ''; };
$('#dn-top').onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });

/* 复制文本：navigator.clipboard 不可用（比如 http 下的老浏览器）就退回 execCommand。
   传了 btn 就临时把它改成"已复制"，2 秒后还原。 */
async function copyText(text, btn) {
  if (!text) return;
  const label = btn ? btn.textContent : '';
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (_) { /* 复制不了就算了，内容本来就显示在页面上 */ }
    document.body.removeChild(ta);
  }
  if (btn) {
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = label; }, 2000);
  }
}

$('#detail-share').onclick = () => {
  const url = (typeof location !== 'undefined' && String(location.href || '')
    .replace(/#.*$/, '') || '') + '#/node/' + (_detailId || '');
  copyText(url, $('#detail-share'));
};

/* ---------- 时间轴：预设区间 / 缩放 / 平移 / 框选 ---------- */
function syncRangeButtons() {
  document.querySelectorAll('#detail-range button, #events-range button').forEach(x => {
    x.classList.toggle('active', Number(x.dataset.range) === _detailRange && _detailEnd == null);
  });
}

document.querySelectorAll('#detail-range button, #events-range button').forEach(btn => {
  btn.onclick = () => {
    const range = Number(btn.dataset.range) || DETAIL_DEFAULT_RANGE;
    if (range === _detailRange && _detailEnd == null) return;
    setWindow(range, null);            // 预设按钮 = 贴着现在，跟着新数据走
  };
});

/* 缩放：factor < 1 放大。有 focus（0~1 的横向比例）就以该点为中心。 */
function zoomBy(factor, focusRatio) {
  const cur = currentWindow();
  const focus = focusRatio == null ? cur.end - cur.range / 2
                                   : cur.end - cur.range * (1 - focusRatio);
  applyWindow(zoomWindow(cur.range, cur.end, factor, focus,
                         detailExtent().oldest, detailExtent().newest));
}

function shiftBy(fraction) {
  const cur = currentWindow();
  applyWindow(panWindow(cur.range, cur.end, cur.range * fraction,
                        detailExtent().oldest, detailExtent().newest));
}

const onId = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
onId('#ping-in', () => zoomBy(0.5, 0.5));
onId('#ping-out', () => zoomBy(2, 0.5));
onId('#ping-left', () => shiftBy(-0.5));
onId('#ping-right', () => shiftBy(0.5));
onId('#ping-reset', () => setWindow(_detailRange, null));   // 回到"最新"

/* ---------- 滚轮缩放（拖拽框选已去掉：手一抖就框出个奇怪窗口，滚轮更好控制） ---------- */

/* deltaY → 缩放倍率（<1 放大，>1 缩小）。一格鼠标滚轮是 100，约合 1.32 倍；
   触控板一次只有几到几十，所以按比例折算。deltaMode 1/2 分别是“行”“页”，
   先换回像素量级，再统一夹到 ±160，免得一次甩出十倍差。 */
function wheelZoomFactor(deltaY, deltaMode) {
  let d = Number(deltaY) || 0;
  if (deltaMode === 1) d *= 16;
  else if (deltaMode === 2) d *= 300;
  d = Math.min(Math.max(d, -160), 160);
  return Math.pow(2, d * 0.004);
}

/* 三张动态图共用同一个时间窗口，所以在哪张图上滚，缩的都是同一段区间。
   - 指针停在图上就接管滚轮（preventDefault），否则页面会跟着滚；
   - Ctrl/⌘ + 滚轮不接管，留给浏览器缩放页面；
   - 第一格立刻缩一次，之后 120ms 内的滚轮事件合并成一次请求，免得连发接口。 */
function wireWheelZoom(svg) {
  if (!svg || !svg.addEventListener) return;
  let factor = 1, focus = 0.5, timer = null;
  const ratioAt = ev => {
    const rect = svg.getBoundingClientRect ? svg.getBoundingClientRect() : null;
    if (!rect || !rect.width) return null;
    return (ev.clientX - rect.left) / rect.width;
  };
  const flush = () => {
    timer = null;
    const f = factor;
    factor = 1;
    if (Math.abs(f - 1) < 0.005) return;     // 攒了半天等于没动，就别刷新了
    zoomBy(f, focus);
  };
  svg.addEventListener('wheel', ev => {
    if (ev.ctrlKey || ev.metaKey) return;
    ev.preventDefault();
    const r = ratioAt(ev);
    if (r != null) focus = Math.min(Math.max(r, 0), 1);
    factor *= wheelZoomFactor(ev.deltaY, ev.deltaMode);
    if (timer) return;                       // 这批还在合并，等定时器收尾
    flush();                                 // 第一格立刻响应
    timer = setTimeout(flush, 120);
  }, { passive: false });
}

/* 延迟图：悬停 + 滚轮缩放 */
(function wirePingHover() {
  const svg = document.querySelector('#node-detail .ping-svg');
  if (!svg) return;
  _chartHovers.ping = wireChartHover({
    svg,
    height: 96,
    getSamples: () => _pingSamples,
    parts: pingTipParts,
  });
  wireWheelZoom(svg);
})();

/* 负载图与「文件系统总使用率」图：悬停 + 滚轮缩放。
   图表是页面里静态存在的，所以启动时绑一次就够。 */
(function wireLoadHovers() {
  const loadSvg = document.querySelector('#node-detail .load-svg');
  if (loadSvg) {
    _chartHovers.load = wireChartHover({
      svg: loadSvg,
      height: 96,
      getSamples: () => _loadSamples,
      parts: loadTipParts,
    });
    wireWheelZoom(loadSvg);
  }
  const aggSvg = document.querySelector('#node-detail .diskagg-svg');
  if (aggSvg) {
    _chartHovers.agg = wireChartHover({
      svg: aggSvg,
      height: 80,
      getSamples: () => _aggSamples,
      parts: diskAggTipParts,
    });
    wireWheelZoom(aggSvg);
  }
})();

/* ---------- 管理后台 ---------- */
$('#login-btn').onclick = async () => {
  try {
    const r = await api('/api/login', { method: 'POST', body: JSON.stringify({ username: $('#username').value, password: $('#password').value }) });
    _csrf = r.csrf || '';
    $('#password').value = '';
    $('#login').hidden = true; $('#manage').hidden = false;
    lastAdminSig = '';
    loadAdmin();
  } catch (e) { alert(e.message); }
};
$('#logout').onclick = async () => {
  await api('/api/logout', { method: 'POST', body: '{}' });
  $('#manage').hidden = true; $('#login').hidden = false;
};

// 后台行渲染：只用 DOM API，绝不把服务器数据拼进 innerHTML（防 XSS）
let lastAdminSig = '';
async function loadAdmin() {
  const [keys, nodes, blocked, settings] = await Promise.all([
    api('/api/admin/keys'), api('/api/admin/nodes'), api('/api/admin/blocked'), api('/api/admin/settings'),
  ]);
  // 服务端在 settings 里下发当前会话的 CSRF token；会话轮换后以这里为准，
  // 否则旧 token 失效会让所有写操作 403。
  if (settings && settings.csrf) _csrf = settings.csrf;
  const sig = JSON.stringify([keys, nodes, blocked, settings]);
  if (sig === lastAdminSig) return; // 数据没变化不重绘，避免打断正在编辑的输入
  lastAdminSig = sig;
  renderKeys(keys.keys);
  renderAdminNodes(nodes.nodes);
  renderBlocked(blocked.blocked);
  renderSettings(settings);
}
function renderKeys(keys) {
  const k = $('#keys');
  k.innerHTML = '';
  keys.forEach(x => {
    const row = document.createElement('div');
    row.className = 'key';
    const info = document.createElement('span');
    const labelText = document.createElement('b');
    labelText.textContent = x.label;
    const labelInput = document.createElement('input');
    labelInput.value = x.label;
    labelInput.className = 'key-label';
    labelInput.style.display = 'none';
    const editBtn = document.createElement('button');
    editBtn.textContent = '编辑'; editBtn.className = 'small';
    const saveBtn = document.createElement('button');
    saveBtn.textContent = '保存'; saveBtn.className = 'small';
    saveBtn.style.display = 'none';
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = '取消'; cancelBtn.className = 'small';
    cancelBtn.style.display = 'none';
    const saveEdit = async () => {
      const v = labelInput.value.trim();
      if (!v) return;
      labelText.textContent = v; x.label = v;
      labelText.style.display = ''; editBtn.style.display = '';
      labelInput.style.display = 'none'; saveBtn.style.display = 'none'; cancelBtn.style.display = 'none';
      await api('/api/admin/keys/' + x.id, { method: 'POST', body: JSON.stringify({ label: v }) });
    };
    const cancelEdit = () => {
      labelInput.value = x.label;
      labelText.style.display = ''; editBtn.style.display = '';
      labelInput.style.display = 'none'; saveBtn.style.display = 'none'; cancelBtn.style.display = 'none';
    };
    editBtn.onclick = () => {
      labelInput.value = x.label;
      labelText.style.display = 'none'; editBtn.style.display = 'none';
      labelInput.style.display = ''; saveBtn.style.display = ''; cancelBtn.style.display = '';
      labelInput.focus();
    };
    saveBtn.onclick = saveEdit;
    cancelBtn.onclick = cancelEdit;
    labelInput.onkeydown = (e) => { if (e.key === 'Enter') saveEdit(); if (e.key === 'Escape') cancelEdit(); };
    const code = document.createElement('code');
    code.textContent = x.key;
    info.append(labelText, labelInput, editBtn, saveBtn, cancelBtn, document.createElement('br'), code);
    const actions = document.createElement('span');
    const use = document.createElement('button');
    use.textContent = '客户端安装'; use.className = 'small';
    use.onclick = async () => {
      try {
        const s = (await api('/api/install.sh?key=' + encodeURIComponent(x.key))).script;
        // 一次性 spread 大数组会撞上引擎参数上限（RangeError），分块编码
        const bytes = new TextEncoder().encode(s);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        $('#install').textContent = `echo '${btoa(bin)}' | base64 -d | bash`;
      } catch (e) { alert(e.message); }
    };
    const del = document.createElement('button');
    del.textContent = '删除'; del.className = 'small danger';
    del.onclick = async () => {
      try {
        await api('/api/admin/keys/' + x.id, { method: 'DELETE' });
        loadAdmin();
      } catch (e) { alert(e.message); }
    };
    actions.append(use, del);
    row.append(info, actions);
    k.append(row);
  });
}
function renderAdminNodes(nodes) {
  const n = $('#admin-nodes');
  n.innerHTML = '';
  if (!nodes.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = '暂无节点，等待客户端首次上报。';
    n.append(p);
    return;
  }
  const now = Date.now() / 1000;
  nodes.forEach(x => {
    // 每节点一张编辑卡片（网格布局，一行多个）
    const card = document.createElement('div');
    card.className = 'edit-node';
    // 头部：hostname + 在线状态
    const head = document.createElement('div');
    head.className = 'node-edit-head';
    const title = document.createElement('b');
    title.textContent = x.hostname || x.id || '未命名节点';
    const online = (x.updated || 0) > 0 && now - x.updated < 90;
    const meta = document.createElement('span');
    meta.className = 'node-edit-meta';
    const dot = document.createElement('i');
    dot.className = online ? '' : 'off';
    const metaText = document.createElement('span');
    metaText.textContent = online ? '在线' : '离线';
    meta.append(dot, metaText);
    head.append(title, meta);
    // 来源 IP：只有管理接口下发（公开列表和节点详情都把它剥掉了），这里只读展示 + 复制
    const ipRow = document.createElement('div');
    ipRow.className = 'node-edit-ip';
    const ipLabel = document.createElement('span');
    ipLabel.textContent = '来源 IP';
    const ipVal = document.createElement('code');
    ipVal.textContent = x.ip || '—';       // 服务器数据一律走 textContent，绝不拼 innerHTML
    ipVal.title = x.ip
      ? '服务端看到的对端地址；在反向代理/NAT 后面可能是代理的地址'
      : '这个节点还没有带来源地址的上报';
    const ipCopy = document.createElement('button');
    ipCopy.type = 'button';
    ipCopy.className = 'small';
    ipCopy.textContent = '复制';
    ipCopy.disabled = !x.ip;
    ipCopy.onclick = () => copyText(x.ip, ipCopy);
    ipRow.append(ipLabel, ipVal, ipCopy);
    // 输入区
    const name = document.createElement('input');
    name.value = x.name || '';
    name.placeholder = '节点名称';
    name.title = '节点名称';
    const country = document.createElement('input');
    country.value = x.country || '';
    country.placeholder = '国家代码';
    country.title = '国家代码（两位，如 CN）';
    country.maxLength = 2;
    // 操作按钮
    const actions = document.createElement('div');
    actions.className = 'node-edit-actions';
    const save = document.createElement('button');
    save.textContent = '保存';
    save.onclick = async () => {
      await api('/api/admin/nodes', { method: 'POST', body: JSON.stringify({ id: x.id, name: name.value, country: country.value }) });
      refresh();
      loadAdmin();
    };
    const del = document.createElement('button');
    del.textContent = '删除节点'; del.className = 'danger';
    del.onclick = async () => {
      if (confirm('确定删除该节点吗？删除后其上报将被封禁，可在下方"已封禁节点"中解封。')) {
        await api('/api/admin/nodes/' + x.id, { method: 'DELETE' });
        refresh(); loadAdmin();
      }
    };
    actions.append(save, del);
    // 底部：最后上报时间
    const foot = document.createElement('div');
    foot.className = 'node-edit-meta';
    foot.textContent = '最后上报: ' + (x.updated ? new Date(x.updated * 1000).toLocaleString('zh-CN', { hour12: false }) : '—');
    card.append(head, ipRow, name, country, actions, foot);
    n.append(card);
  });
}
function renderBlocked(blocked) {
  const n = $('#blocked-nodes');
  n.innerHTML = '';
  if (!blocked.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = '暂无被封禁的节点';
    n.append(p);
    return;
  }
  blocked.forEach(x => {
    const row = document.createElement('div');
    row.className = 'edit-node';
    const info = document.createElement('span');
    info.className = 'blocked-info';
    info.textContent = (x.name || x.hostname || x.id) + (x.name && x.hostname ? `（${x.hostname}）` : '');
    const un = document.createElement('button');
    un.textContent = '解封';
    un.onclick = async () => {
      await api('/api/admin/unblock', { method: 'POST', body: JSON.stringify({ id: x.id }) });
      loadAdmin();
    };
    row.append(info, un);
    n.append(row);
  });
}
function renderSettings(s) {
  const u = $('#admin-user'); if (u && document.activeElement !== u) u.value = s.admin_user || '';
  ['ct', 'cu', 'cm'].forEach(k => { const el = $('#ping-' + k); if (el && document.activeElement !== el) el.value = s['ping_' + k] || ''; });
  renderThresholds(s.threshold_meta || [], s.thresholds || {});
}

/* ---------- 后台：告警阈值 ---------- */
function renderThresholds(meta, values) {
  const box = $('#th-grid');
  if (!box) return;
  // 元信息来自服务端，前端不抄一份取值范围；正在编辑的输入框不动
  const editing = box.contains && box.contains(document.activeElement);
  if (editing) return;
  box.innerHTML = '';
  meta.forEach(m => {
    const wrap = document.createElement('label');
    wrap.className = 'th-item';
    const name = document.createElement('span');
    name.textContent = m.label;
    const input = document.createElement('input');
    input.type = 'number';
    input.id = 'th-' + m.key;
    input.min = String(m.min);
    input.max = String(m.max);
    input.value = String(values[m.key] != null ? values[m.key] : m.default);
    input.title = `${m.min} ~ ${m.max}（默认 ${m.default}）`;
    wrap.append(name, input);
    box.append(wrap);
  });
}

$('#save-th').onclick = async () => {
  const box = $('#th-grid');
  const thresholds = {};
  box.querySelectorAll('input').forEach(inp => {
    const key = inp.id.replace(/^th-/, '');
    const v = Number(inp.value);
    if (Number.isFinite(v)) thresholds[key] = v;
  });
  try {
    await api('/api/admin/settings', { method: 'POST', body: JSON.stringify({ thresholds }) });
    alert('阈值已保存');
    loadAdmin();
  } catch (e) { alert(e.message); }
};

$('#new-key').onclick = async () => {
  try {
    await api('/api/admin/keys', { method: 'POST', body: JSON.stringify({ label: $('#key-label').value || '新密钥' }) });
    $('#key-label').value = '';
    loadAdmin();
  } catch (e) { alert(e.message); }
};
$('#save-user').onclick = async () => {
  try {
    await api('/api/admin/settings', { method: 'POST', body: JSON.stringify({ admin_user: $('#admin-user').value.trim() }) });
    alert('管理员用户名已更新，下次登录请使用新用户名');
    loadAdmin();
  } catch (e) { alert(e.message); }
};
const sp = $('#save-ping');
if (sp) sp.onclick = async () => {
  try {
    const body = {};
    // 空值也要提交（服务端空串 = 清空目标）；只提交非空会永远清不掉已配置的目标
    ['ct', 'cu', 'cm'].forEach(k => { body['ping_' + k] = $('#ping-' + k).value.trim(); });
    await api('/api/admin/settings', { method: 'POST', body: JSON.stringify(body) });
    alert('Ping 目标已保存，请重新生成客户端安装命令');
    loadAdmin();
  } catch (e) { alert(e.message); }
};
$('#copy-install').onclick = async () => {
  const cmd = $('#install').textContent;
  if (!cmd || cmd.startsWith('请')) return;
  const btn = $('#copy-install');
  try { await navigator.clipboard.writeText(cmd); }
  catch (_) {
    const ta = document.createElement('textarea');
    ta.value = cmd; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); document.body.removeChild(ta);
  }
  btn.textContent = '已复制';
  setTimeout(() => btn.textContent = '复制', 2000);
};

/* ---------- 刷新与轮询 ---------- */
refresh();
setInterval(refresh, 5000);
// 管理后台打开期间每 10 秒自动刷新。
// 编辑保护：焦点停留在管理区内的输入框/按钮等可交互元素时跳过刷新，
// 避免实时刷新重绘 DOM 打断正在编辑的内容或操作。
function adminEditing() {
  const a = document.activeElement;
  if (!a || !$('#manage') || !$('#manage').contains(a)) return false;
  const t = a.tagName;
  return t === 'INPUT' || t === 'TEXTAREA' || t === 'BUTTON' || t === 'SELECT' || a.isContentEditable === true;
}
setInterval(() => {
  if (!$('#admin-panel').hidden && !$('#manage').hidden && !adminEditing()) loadAdmin().catch(() => {});
}, 10000);

/* ---------- 右侧浮动导航（回到顶部 + 节点锚点） ---------- */
/* 详情页 / 事件页的侧边导航：详情页显示分区跳转 + "事件日志 →"，
   事件页则换成"← 节点详情"；两页都常驻 仪表盘 / 顶部 两个按钮。 */
function updateDetailNav() {
  const nav = $('#detail-nav');
  if (!nav) return;
  const onDetail = !$('#node-detail').hidden;
  const onEvents = !$('#node-events').hidden;
  nav.hidden = !(onDetail || onEvents);
  if (nav.hidden) return;
  const secs = $('#dn-secs');
  if (secs) secs.hidden = !onDetail;
  const toEvents = $('#dn-events');
  if (toEvents) toEvents.hidden = !onDetail;
  const toDetail = $('#dn-todetail');
  if (toDetail) toDetail.hidden = !onEvents;
}

let _navSig = '';         // 上一次导航里的节点名，没变就不重建
function updateGroupNav() {
  const nav = $('#group-nav');
  if ($('#dashboard').hidden) { nav.style.display = 'none'; return; }
  nav.style.display = '';
  const cards = gridCards($('#nodes'));
  const names = cards.map(card => {
    const s = card.querySelector('.node-title strong');
    return s ? s.textContent : '';
  });
  // 卡片集合没变就不重建：每次轮询把整条导航拆了重装，纯属白闪
  const sig = names.join('\u0001');
  if (sig === _navSig && nav.querySelectorAll('.nav-node').length === names.length) return;
  _navSig = sig;
  nav.querySelectorAll('.nav-node').forEach(el => el.remove());
  // 必须先断开：卡片真被移除时 IntersectionObserver 仍持有引用，
  // 页面开久了会一直累积。
  navObserver.disconnect();
  cards.forEach((card, i) => {
    const na = document.createElement('a');
    na.className = 'nav-node';
    na.textContent = names[i];
    na.onclick = () => card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    nav.insertBefore(na, nav.querySelector('.nav-top'));
  });
  cards.forEach(c => navObserver.observe(c));
}
$('#group-nav .nav-top').onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });
$('#nav-toggle').onclick = () => $('#group-nav').classList.toggle('visible');
const navObserver = new IntersectionObserver((entries) => {
  entries.forEach(e => {
    if (!e.isIntersecting) return;
    const s = e.target.querySelector('.node-title strong');
    if (!s) return;
    const key = s.textContent;
    document.querySelectorAll('#group-nav .nav-node').forEach(a => {
      a.classList.toggle('active', a.textContent === key);
    });
  });
}, { rootMargin: '-20% 0px -60% 0px' });

/* ---------- 启动 ---------- */
// 必须放在最后：route() 会走到 updateGroupNav()，而 navObserver 的 const 在上面才初始化，
// 提前调用会踩 TDZ 直接抛错（整页白屏）。
route();          // 支持直达 #/node/<id>（刷新/分享链接）
