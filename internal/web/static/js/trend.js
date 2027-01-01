// 价格页与历史价格页共用的走势图组件:
// 1. configGroupKey / groupByConfig / labelConfigs:按完整具体配置归组(仅合并外观颜色,
//    严格区分 SPU 机型+尺寸、芯片、核心数、内存、存储与纳米纹理),杜绝把不同价位配置的
//    上下架波动混画成假调价曲线;
// 2. trendChart:多条折线对比;
// 3. dailyTrend:把 /api/history 返回的配置组折算成逐日最低在架价序列(与 Go 的 withTrends 同一口径);
// 4. drawStepChart:单配置的阶梯历史价格图(在售竖带、历史最低虚线、调价幅度、悬停读数)。
//
// 某天一件都不在架时折线断开,而不是连成一条斜线:那几天根本没有价格,连起来等于编出数据。
import { h, s, emptyState, fmtPrice, fmtAmount, fmtDate, fmtDateTime, niceStep, toDate } from './lib.js';
import { fmtCap, fmtSize } from './spec.js';

const DEFAULT_H = 220;
const PAD = { top: 12, right: 76, bottom: 26, left: 56 };
const DAY = 86400000;
const MAX_SLOTS = 6;

const parseDay = (d) => {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(y, m - 1, dd).getTime();
};
const fmtDay = (t) => {
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()}`;
};
const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

function startOfDay(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function saleEnd(sale, now) {
  return sale.delisted_at ? toDate(sale.delisted_at).getTime() : now;
}

// 去掉标题末尾的「 - 外观色」与不可见格式字符,保留写在标题里的实质差异(如网口、支架、纳米纹理)。
function stripColorTitle(title) {
  return String(title || '').replace(/\p{Cf}/gu, '').replace(/\s[-–—]\s[^-–—]+$/, '').trim().toLowerCase();
}

// configGroupKey 按具体配置归组:严格区分 SPU(地区/分类/机型/尺寸)、芯片、核心数、内存、存储、
// 纳米纹理与标题实质差异,仅合并外观颜色不同的同配置 SKU;没有外观维度或缺少结构化规格时
// 按 g.key 各自独立,绝不把不同配置混成一条曲线。
export function configGroupKey(g) {
  if (g.color && (g.memory || g.storage)) {
    return [
      g.region, g.category, g.model, g.size || '',
      g.chip || '', g.cpu_cores || 0, g.gpu_cores || 0,
      g.memory || '', g.storage || '', g.nano ? '1' : '0',
      stripColorTitle(g.title),
    ].join('|');
  }
  return g.key;
}

// groupByConfig 把 /api/history 的 groupJSON 列表合并成「按具体配置(仅合并颜色)」的条目,
// 按历史最低价从低到高排序。
export function groupByConfig(groups) {
  const byId = new Map();
  for (const g of groups || []) {
    const id = configGroupKey(g);
    let entry = byId.get(id);
    if (!entry) {
      entry = { id, groups: [] };
      byId.set(id, entry);
    }
    entry.groups.push(g);
  }
  const out = [];
  for (const entry of byId.values()) {
    const gs = entry.groups;
    const onSaleGs = gs.filter((x) => x.on_sale);
    const repPool = onSaleGs.length ? onSaleGs : gs;
    const rep = repPool.reduce((a, b) => (b.current < a.current ? b : a));
    const low = Math.min(...gs.map((x) => x.low));
    const high = Math.max(...gs.map((x) => x.high));
    const current = Math.min(...repPool.map((x) => x.current));
    const salesCount = gs.reduce((n, x) => n + (x.sales?.length || 0), 0);
    // 只有单个 SKU 自身发生过涨跌价才记为「调过价」,避免极端上游脏数据造成误判。
    const changed = gs.some((x) => x.low !== x.high);
    out.push({
      id: entry.id, rep, groups: gs, onSale: onSaleGs.length > 0,
      low, high, current, salesCount, changed,
    });
  }
  out.sort((a, b) => a.low - b.low || Number(b.onSale) - Number(a.onSale) || a.id.localeCompare(b.id));
  return out;
}

// labelConfigs 为一组 configGroup 生成不重名、不丢 SPU 的可读标签(label)。
export function labelConfigs(configs, { forceModel = false } = {}) {
  const distinctModels = new Set(configs.map((c) => c.rep.model).filter(Boolean));
  const distinctSizes = new Set(configs.map((c) => c.rep.size).filter(Boolean));
  // 只有本批配置里确实存在内存维度(如 Mac)时,才为缺失内存的条目补「未知内存」;
  // iPad / iPhone / Apple TV 等分类本身无内存维度,直接显示存储容量即可。
  const hasMemory = configs.some((c) => c.rep.memory);
  const showModel = forceModel || distinctModels.size > 1;
  const showSize = distinctSizes.size > 1;

  const baseLabel = (rep, withCores) => {
    const parts = [];
    if (showModel && rep.model_label) parts.push(rep.model_label);
    if (showSize && rep.size) parts.push(fmtSize(rep.size));
    if (rep.chip) parts.push(rep.chip);
    if (withCores && rep.cpu_cores) {
      parts.push(rep.gpu_cores ? `${rep.cpu_cores}/${rep.gpu_cores}核` : `${rep.cpu_cores}核`);
    }
    if (rep.memory || rep.storage) {
      if (hasMemory) {
        parts.push([fmtCap(rep.memory) || '未知内存', fmtCap(rep.storage) || '未知存储'].join('/'));
      } else if (rep.storage) {
        parts.push(fmtCap(rep.storage));
      }
    } else if (rep.chip) {
      parts.push(hasMemory ? '未知内存/存储' : '未知存储');
    }
    if (rep.nano) parts.push('纳米纹理');
    if (parts.length) return parts.join(' · ');
    const t = String(rep.title || '').replace(/\p{Cf}/gu, '').replace(/\s[-–—]\s[^-–—]+$/, '').trim();
    return t.length > 26 ? t.slice(0, 25) + '…' : (t || rep.model_label || rep.key);
  };

  // 先不带核心数生成标签;若同批里出现撞名(例如 M3 Ultra 28核 vs 32核、iMac 8核 vs 10核),
  // 再给撞名项补核心数;仍撞名(例如有无千兆/10Gb 以太网)则补标题关键词或价格,确保每条线唯一可辨。
  const counts = new Map();
  const labels = configs.map((c) => {
    const l = baseLabel(c.rep, false);
    counts.set(l, (counts.get(l) || 0) + 1);
    return l;
  });
  const counts2 = new Map();
  const refined = configs.map((c, i) => {
    const l = counts.get(labels[i]) > 1 ? baseLabel(c.rep, true) : labels[i];
    counts2.set(l, (counts2.get(l) || 0) + 1);
    return l;
  });
  return configs.map((c, i) => {
    let label = refined[i];
    if (counts2.get(label) > 1) {
      const t = c.rep.title || '';
      const extra = /10Gb/i.test(t) ? '10Gb网口'
        : /千兆以太网|Gigabit/i.test(t) ? '千兆网口'
          : fmtPrice(c.current, c.rep.symbol);
      label = `${label} · ${extra}`;
    }
    return { ...c, label };
  });
}

// dailyTrend 把一组 history groupJSON 折算成逐日最低在架价 [{ day, low, count }]。
// days <= 0 表示回看全部历史;默认回看 90 天,与价格页走势口径一致。
export function dailyTrend(groups, { days = 90, now = Date.now() } = {}) {
  const today = startOfDay(now);
  let start = null;
  if (days > 0) {
    start = new Date(today);
    start.setDate(start.getDate() - (days - 1));
  }
  const byDay = new Map();
  for (const g of groups) {
    for (const sale of g.sales || []) {
      const endMs = saleEnd(sale, now);
      const prices = sale.prices || [];
      for (let i = 0; i < prices.length; i++) {
        const pp = prices[i];
        const segEndMs = i + 1 < prices.length ? toDate(prices[i + 1].at).getTime() : endMs;
        let fromMs = i === 0 ? toDate(sale.listed_at).getTime() : toDate(pp.at).getTime();
        if (start && segEndMs < start.getTime()) continue;
        if (start && fromMs < start.getTime()) fromMs = start.getTime();
        for (const d = startOfDay(fromMs); d.getTime() <= segEndMs && d.getTime() <= now; d.setDate(d.getDate() + 1)) {
          const k = dayKey(d);
          let entry = byDay.get(k);
          if (!entry) {
            entry = { low: 0, sales: new Set() };
            byDay.set(k, entry);
          }
          if (!entry.low || pp.cents < entry.low) entry.low = pp.cents;
          entry.sales.add(sale);
        }
      }
    }
  }
  return [...byDay.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, d]) => ({ day, low: d.low, count: d.sales.size }));
}

// series: [{ label, slot, points: [{ day, low, count }] }],slot 取 0..5 的色槽。
// width 是容器的实际宽度:按它定 viewBox,文字就不会随屏幕变宽而一起放大。height 给侧栏里的小图用。
export function trendChart(series, { symbol, width = 720, height = DEFAULT_H }) {
  const W = Math.max(280, Math.round(width));
  const H = height;
  const all = series.flatMap((x) => x.points);
  if (!all.length) return null;
  const days = all.map((p) => parseDay(p.day));
  const t0 = Math.min(...days);
  const t1 = Math.max(Math.max(...days), t0 + 6 * DAY);
  const lows = all.map((p) => p.low);
  let lo = Math.min(...lows);
  let hi = Math.max(...lows);
  if (hi === lo) {
    lo -= 50000;
    hi += 50000;
  }
  const step = niceStep(hi - lo, 3);
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;

  const padR = series.length > 1 ? PAD.right : 24;
  const x = (t) => PAD.left + ((t - t0) / (t1 - t0)) * (W - PAD.left - padR);
  const y = (v) => PAD.top + (1 - (v - lo) / (hi - lo)) * (H - PAD.top - PAD.bottom);

  const grid = [];
  for (let v = lo; v <= hi + 1; v += step) {
    grid.push(s('line', { class: 'gridline', x1: PAD.left, x2: W - padR, y1: y(v), y2: y(v) }));
    grid.push(s('text', { x: PAD.left - 8, y: y(v) + 4, 'text-anchor': 'end', text: fmtAmount(v) }));
  }
  const ticks = [];
  const span = Math.round((t1 - t0) / DAY);
  const every = Math.max(1, Math.ceil(span / Math.max(2, Math.floor((W - PAD.left - padR) / 64))));
  for (let i = 0; i <= span; i += every) {
    const t = t0 + i * DAY;
    ticks.push(s('text', { x: x(t), y: H - 6, 'text-anchor': 'middle', text: fmtDay(t) }));
  }

  const multi = series.length > 1;
  const lines = [];
  const ends = [];
  for (const sr of series) {
    const slot = ((sr.slot || 0) % MAX_SLOTS + MAX_SLOTS) % MAX_SLOTS;
    const pts = sr.points.map((p) => ({ t: parseDay(p.day), v: p.low }));
    let d = '';
    pts.forEach((p, i) => {
      const gap = i === 0 || p.t - pts[i - 1].t > DAY * 1.5;
      d += `${gap ? 'M' : 'L'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`;
    });
    lines.push(s('path', { class: `tl s${slot}`, d }));
    // 孤立的单日没有线段可画,补一个点,否则那一天的价格在图上看不见。
    pts.forEach((p, i) => {
      const prev = i > 0 && p.t - pts[i - 1].t <= DAY * 1.5;
      const next = i < pts.length - 1 && pts[i + 1].t - p.t <= DAY * 1.5;
      if (!prev && !next) lines.push(s('circle', { class: `tp s${slot}`, cx: x(p.t), cy: y(p.v), r: 4 }));
    });
    const last = pts[pts.length - 1];
    if (multi && last) {
      // endPrice 始终取折线末端实际纵坐标 last.v,避免与多外观或当日调价的末价对不上。
      const rawEnd = sr.endPrice ? fmtAmount(last.v) : (sr.endLabel || sr.label || '');
      const endText = rawEnd.length > 12 ? fmtAmount(last.v) : rawEnd;
      ends.push({ y: y(last.v), x: x(last.t), label: endText, slot });
    }
  }
  // 线尾标注系列名或末价,按槽位着色,离得太近时往下错开,免得叠在一起。
  ends.sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 14) ends[i].y = ends[i - 1].y + 14;
  const labels = ends.map((e) => s('text', { class: `end s${e.slot}`, x: e.x + 8, y: e.y + 4, text: e.label }));

  const cross = s('line', { class: 'cross', y1: PAD.top, y2: H - PAD.bottom, hidden: true });
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '每日最低在架价走势' },
    grid, s('line', { class: 'baseline', x1: PAD.left, x2: W - padR, y1: H - PAD.bottom, y2: H - PAD.bottom }),
    ticks, lines, labels, cross);
  const tip = h('div', { class: 'tip', hidden: true });
  const plot = h('div', { class: 'plot' }, svg, tip);

  const byDay = series.map((sr) => new Map(sr.points.map((p) => [parseDay(p.day), p])));
  plot.addEventListener('pointermove', (ev) => {
    const box = svg.getBoundingClientRect();
    const vx = ((ev.clientX - box.left) / box.width) * W;
    if (vx < PAD.left || vx > W - padR) {
      cross.setAttribute('hidden', '');
      tip.hidden = true;
      return;
    }
    const t = t0 + Math.round(((vx - PAD.left) / (W - PAD.left - padR)) * span) * DAY;
    cross.removeAttribute('hidden');
    cross.setAttribute('x1', x(t));
    cross.setAttribute('x2', x(t));
    tip.replaceChildren(
      h('b', { text: fmtDay(t) }),
      ...series.map((sr, i) => {
        const slot = ((sr.slot || 0) % MAX_SLOTS + MAX_SLOTS) % MAX_SLOTS;
        const p = byDay[i].get(t);
        return h('div', { class: 'row' },
          h('span', { class: `sw s${slot}` }),
          h('span', { text: sr.label || '最低价' }),
          h('span', { class: 'num', text: p ? fmtPrice(p.low, symbol) : '无货' }),
          p ? h('span', { class: 'muted', text: `${p.count} 件` }) : null);
      }));
    tip.hidden = false;
    const px = (x(t) / W) * box.width;
    Object.assign(tip.style, { left: `${Math.max(4, Math.min(px + 12, box.width - tip.offsetWidth))}px`, top: '8px' });
  });
  plot.addEventListener('pointerleave', () => {
    cross.setAttribute('hidden', '');
    tip.hidden = true;
  });

  const legend = multi
    ? h('div', { class: 'legend' }, series.map((sr) => {
      const slot = ((sr.slot || 0) % MAX_SLOTS + MAX_SLOTS) % MAX_SLOTS;
      return h('span', null, h('span', { class: `sw s${slot}` }), sr.label);
    }))
    : null;
  return h('figure', { class: 'chart trend' }, legend, plot);
}

// drawStepChart 画单配置的阶梯价格线:每次售卖一段,售卖之间留白;浅色竖带标出在售期间。
// 历史价格页与价格页右侧抽屉共用同一份绘制逻辑。
export function drawStepChart(plot, g, now, range, width, { compact = false } = {}) {
  const height = compact ? 156 : (width < 560 ? 200 : 280);
  const m = compact ? { l: 48, r: 12, t: 14, b: 24 } : { l: 56, r: 20, t: 20, b: 30 };
  const iw = Math.max(120, width - m.l - m.r);
  const ih = height - m.t - m.b;

  const sales = g.sales || [];
  if (!sales.length) {
    plot.replaceChildren(emptyState('还没有历史记录', ''));
    return;
  }
  const first = Math.min(...sales.map((x) => toDate(x.listed_at).getTime()));
  let t0 = range === '90d' ? now - 90 * DAY : first;
  let t1 = now;
  if (t1 - t0 < 2 * DAY) t0 = t1 - 2 * DAY;
  const padT = (t1 - t0) * 0.02;
  t0 -= padT;
  t1 += padT;

  const visible = sales.filter((x) => saleEnd(x, now) >= t0);
  const cents = visible.flatMap((x) => x.prices.map((p) => p.cents));
  if (!cents.length) {
    plot.replaceChildren(emptyState('这段时间里没有售卖', '切到「全部」看完整走势。'));
    return;
  }
  const lo = Math.min(...cents);
  const hi = Math.max(...cents);
  const spread = Math.max(hi - lo, hi * 0.04);
  const step = niceStep(spread * 1.4, compact ? 3 : 4);
  const y0 = Math.floor((lo - spread * 0.2) / step) * step;
  const y1 = Math.ceil((hi + spread * 0.2) / step) * step;

  const x = (t) => m.l + ((Math.max(t0, Math.min(t1, t)) - t0) / (t1 - t0)) * iw;
  const y = (c) => m.t + (1 - (c - y0) / (y1 - y0)) * ih;
  const r1 = (v) => Math.round(v * 10) / 10;

  const nodes = [];
  for (const sale of visible) {
    const a = x(toDate(sale.listed_at).getTime());
    const b = x(saleEnd(sale, now));
    nodes.push(s('rect', { class: 'band', x: r1(a), y: m.t, width: r1(Math.max(3, b - a)), height: ih }));
  }
  for (let v = y0; v <= y1 + 1e-6; v += step) {
    nodes.push(s('line', { class: v === y0 ? 'baseline' : 'gridline', x1: m.l, x2: width - m.r, y1: r1(y(v)), y2: r1(y(v)) }));
    nodes.push(s('text', { x: m.l - 6, y: r1(y(v)) + 4, 'text-anchor': 'end' }, fmtAmount(Math.round(v))));
  }
  const spanDays = (t1 - t0) / DAY;
  const ticks = [];
  if (spanDays > 50) {
    const d = new Date(t0);
    d.setDate(1);
    d.setHours(0, 0, 0, 0);
    d.setMonth(d.getMonth() + 1);
    const every = spanDays > 400 ? 3 : spanDays > 200 ? 2 : 1;
    for (; d.getTime() <= t1; d.setMonth(d.getMonth() + every)) {
      ticks.push([d.getTime(), d.getMonth() === 0 ? `${d.getFullYear()}年1月` : `${d.getMonth() + 1}月`]);
    }
  } else {
    const every = Math.max(1, Math.ceil(spanDays / Math.max(2, Math.floor(iw / (compact ? 64 : 70)))));
    const d = new Date(t0);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + 1);
    for (; d.getTime() <= t1; d.setDate(d.getDate() + every)) ticks.push([d.getTime(), fmtDate(d)]);
  }
  for (const [t, label] of ticks) {
    nodes.push(s('text', { x: r1(x(t)), y: height - 6, 'text-anchor': 'middle' }, label));
  }
  nodes.push(s('line', { class: 'lowline', x1: m.l, x2: width - m.r, y1: r1(y(g.low)), y2: r1(y(g.low)) }));
  nodes.push(s('text', { class: 'lowlabel', x: width - m.r - 12, y: r1(y(g.low)) - 5, 'text-anchor': 'end' }, `最低 ${fmtAmount(g.low)}`));

  const deltas = [];
  for (const sale of visible) {
    const start = toDate(sale.listed_at).getTime();
    const end = saleEnd(sale, now);
    let d = `M${r1(x(start))} ${r1(y(sale.prices[0].cents))}`;
    for (let i = 1; i < sale.prices.length; i++) {
      const at = toDate(sale.prices[i].at).getTime();
      d += `H${r1(x(at))}V${r1(y(sale.prices[i].cents))}`;
      deltas.push({ at, from: sale.prices[i - 1].cents, to: sale.prices[i].cents });
    }
    d += `H${r1(Math.max(x(end), x(start) + 1))}`;
    nodes.push(s('path', { class: 'step', d }));
    nodes.push(s('circle', { class: 'start', cx: r1(x(start)), cy: r1(y(sale.prices[0].cents)), r: compact ? 3 : 4 }));
    const lastC = sale.prices[sale.prices.length - 1].cents;
    if (sale.delisted_at) {
      nodes.push(s('circle', { class: 'end', cx: r1(x(end)), cy: r1(y(lastC)), r: compact ? 2.5 : 3 }));
    } else {
      nodes.push(s('circle', { class: 'now-halo', cx: r1(x(end)), cy: r1(y(lastC)), r: compact ? 7 : 9 }));
      nodes.push(s('circle', { class: 'now', cx: r1(x(end)), cy: r1(y(lastC)), r: compact ? 3.5 : 4.5 }));
    }
  }
  for (const dl of deltas.slice(-8)) {
    const diff = dl.to - dl.from;
    const nearRight = x(dl.at) > width - m.r - 52;
    nodes.push(s('text', {
      class: ['delta', diff > 0 && 'up'],
      x: r1(x(dl.at) + (nearRight ? -6 : 6)),
      y: r1((y(dl.from) + y(dl.to)) / 2 + 4),
      'text-anchor': nearRight ? 'end' : 'start',
    }, (diff > 0 ? '+' : '−') + fmtAmount(Math.abs(diff))));
  }

  const guide = s('line', { class: 'guide', y1: m.t, y2: m.t + ih, visibility: 'hidden' });
  const overlay = s('rect', { x: m.l, y: m.t, width: iw, height: ih, fill: 'transparent' });
  const svg = s('svg', {
    viewBox: `0 0 ${width} ${height}`, width, height, role: 'img',
    'aria-label': `价格走势:${sales.length} 次上架,最低 ${fmtPrice(g.low, g.symbol)},最高 ${fmtPrice(g.high, g.symbol)}`,
  }, nodes, guide, overlay);
  const tip = h('div', { class: 'tip', hidden: true });

  overlay.addEventListener('pointermove', (e) => {
    const rect = svg.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * width;
    const t = t0 + ((px - m.l) / iw) * (t1 - t0);
    const sale = visible.find((v) => toDate(v.listed_at).getTime() <= t && t <= saleEnd(v, now));
    guide.setAttribute('x1', r1(px));
    guide.setAttribute('x2', r1(px));
    guide.setAttribute('visibility', 'visible');
    let price = null;
    if (sale) {
      for (const p of sale.prices) if (toDate(p.at).getTime() <= t || p === sale.prices[0]) price = p.cents;
    }
    tip.replaceChildren(
      h('div', { text: fmtDateTime(t) }),
      price !== null ? h('div', { class: 'num', text: fmtPrice(price, g.symbol) }) : h('div', { text: '未上架' }));
    tip.hidden = false;
    const pct = Math.max(12, Math.min(88, (px / width) * 100));
    Object.assign(tip.style, {
      left: `${pct}%`,
      top: `${((price !== null ? y(price) : m.t + ih / 2) / height) * 100}%`,
    });
  });
  overlay.addEventListener('pointerleave', () => {
    guide.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  });

  plot.replaceChildren(svg, tip);
}
