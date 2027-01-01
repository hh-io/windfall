// 历史价格:按地区、分类与级联规格(机型 → 芯片 → 内存 → 存储)筛出配置,
// 看单配置历次上架的阶梯走势,或同图对比多档内存/规格的历史价格。
// 已下架的配置照样可查——这正是历史档案存在的理由。
import {
  api, h, icon, emptyState, debounce,
  fmtPrice, fmtAmount, fmtDate, fmtDateTime, fmtDuration, fmtCount, toDate,
} from './lib.js';
import { fmtCap, fmtSize, gbOf, fmtGB } from './spec.js';
import { trendChart, dailyTrend, drawStepChart, saleEnd, groupByConfig, labelConfigs } from './trend.js';

const DAY = 86400000;
const MAX_COMPARE = 6;
const SWATCH = {
  silver: '#E3E4E6', spaceblack: '#2E2E33', space_gray: '#7D7E82', midnight: '#2F3846', starlight: '#EFE3D0',
  skyblue: '#A9C6DE', blue: '#5C7EA8', indigo: '#4B5788', purple: '#B9A7D6', pink: '#F2C1CC', blush: '#EBC7C0',
  orange: '#F09A52', yellow: '#F5D86A', citrus: '#E3DC74', green: '#A8C69F',
};

function colorName(g) {
  const m = /\s[-–—]\s([^-–—]+)$/.exec(g.title || '');
  return m ? m[1].trim() : (g.color ? fmtCap(g.color) : '');
}

function specHeadline(g) {
  const parts = [];
  if (g.size) parts.push(fmtSize(g.size));
  else if (g.model_label) parts.push(g.model_label);
  if (g.chip) parts.push(g.chip);
  if (g.cpu_cores) parts.push(`${g.cpu_cores}核/${g.gpu_cores}核`);
  return parts.length >= 2 ? parts.join(' · ') : g.title;
}

function specTags(g) {
  const parts = [];
  if (g.memory) parts.push(fmtCap(g.memory));
  if (g.storage) parts.push(fmtCap(g.storage));
  if (g.nano) parts.push('纳米纹理');
  return parts;
}

function firstAt(g, cents) {
  for (const x of g.sales) for (const p of x.prices) if (p.cents === cents) return p.at;
  return null;
}

export function mount(view, { meta, params, setParams }) {
  if (!meta.history_enabled) {
    view.append(emptyState('历史档案未开启', '配置里 history.enabled 为 false,没有可查的记录。'));
    return null;
  }

  const allCategories = [...meta.categories, ...meta.archive_only];
  const initMinMem = Math.max(0, Number(params.get('min_memory_gb')) || 0);
  const initMinSto = Math.max(0, Number(params.get('min_storage_gb')) || 0);
  const st = {
    region: meta.regions.includes(params.get('region')) ? params.get('region') : meta.regions[0],
    category: allCategories.includes(params.get('category')) ? params.get('category') : allCategories[0],
    status: ['on', 'off'].includes(params.get('status')) ? params.get('status') : 'all',
    q: params.get('q') || '',
    sel: params.get('sel') || '',
    range: params.get('range') === '90d' ? '90d' : 'all',
    mode: params.get('mode') === 'compare' ? 'compare' : 'single',
    cmpIds: [],
    cmpCustom: false,
    memMode: initMinMem > 0 ? 'min' : 'exact',
    minMem: initMinMem,
    stoMode: initMinSto > 0 ? 'min' : 'exact',
    minSto: initMinSto,
    dims: {
      model: (params.get('model') || '').split(',').filter(Boolean),
      chip: (params.get('chip') || '').split(',').filter(Boolean),
      memory: initMinMem > 0 ? [] : (params.get('memory') || '').split(',').filter(Boolean),
      storage: initMinSto > 0 ? [] : (params.get('storage') || '').split(',').filter(Boolean),
    },
  };
  const isComparing = () => st.mode === 'compare' && (data?.groups?.length || 0) > 1;
  let data = null;
  let ctrl = null;
  let scrolledInit = false;

  const sub = h('p', { text: '正在读取档案…' });
  const modeWrap = h('div', { class: 'head-right' });
  const filterCard = h('section', { class: 'card hfilters', 'aria-label': '筛选' });
  const topBar = h('div', { class: 'hf-top' });
  const specBar = h('div', { class: 'hf-specs' });
  filterCard.append(topBar, specBar);

  const listEl = h('div', { class: 'hist-list' });
  const detailEl = h('article', { class: 'card hist-detail', 'aria-live': 'polite' });
  const body = h('section', { class: 'hist' }, listEl, detailEl);
  view.append(
    h('header', { class: 'page-head' }, h('div', null, h('h1', { text: '历史价格' }), sub), modeWrap),
    filterCard, body,
  );

  function syncURL() {
    const p = new URLSearchParams();
    p.set('region', st.region);
    p.set('category', st.category);
    if (st.dims.model.length) p.set('model', st.dims.model.join(','));
    if (st.dims.chip.length) p.set('chip', st.dims.chip.join(','));
    if (st.memMode === 'min' && st.minMem > 0) p.set('min_memory_gb', String(st.minMem));
    else if (st.dims.memory.length) p.set('memory', st.dims.memory.join(','));
    if (st.stoMode === 'min' && st.minSto > 0) p.set('min_storage_gb', String(st.minSto));
    else if (st.dims.storage.length) p.set('storage', st.dims.storage.join(','));
    if (st.status !== 'all') p.set('status', st.status);
    if (st.q) p.set('q', st.q);
    if (st.sel) p.set('sel', st.sel);
    if (st.range !== 'all') p.set('range', st.range);
    if (st.mode === 'compare') p.set('mode', 'compare');
    setParams(p);
  }

  function query() {
    const p = new URLSearchParams({ region: st.region, category: st.category, status: st.status });
    if (st.dims.model.length) p.set('model', st.dims.model.join(','));
    if (st.dims.chip.length) p.set('chip', st.dims.chip.join(','));
    if (st.memMode === 'min' && st.minMem > 0) p.set('min_memory_gb', String(st.minMem));
    else if (st.dims.memory.length) p.set('memory', st.dims.memory.join(','));
    if (st.stoMode === 'min' && st.minSto > 0) p.set('min_storage_gb', String(st.minSto));
    else if (st.dims.storage.length) p.set('storage', st.dims.storage.join(','));
    if (st.q) p.set('q', st.q);
    return p;
  }

  function hasAnyFilter() {
    return Boolean(st.dims.model.length || st.dims.chip.length || st.dims.memory.length ||
      st.minMem > 0 || st.dims.storage.length || st.minSto > 0 || st.status !== 'all' || st.q);
  }

  const reloadSoon = debounce(() => load(), 120);

  async function load() {
    ctrl?.abort();
    ctrl = new AbortController();
    listEl.setAttribute('aria-busy', 'true');
    try {
      data = await api('/api/history?' + query(), { signal: ctrl.signal });
    } catch (err) {
      if (err.name === 'AbortError') return;
      data = null;
      listEl.replaceChildren(emptyState('读取失败', err.message));
      detailEl.replaceChildren();
      return;
    } finally {
      listEl.removeAttribute('aria-busy');
    }
    const hadSel = Boolean(st.sel);
    if (!data.groups.some((g) => g.key === st.sel)) st.sel = data.groups[0]?.key || '';
    syncURL();
    renderHead();
    renderModelsBar();
    renderSpecRows();
    renderList();
    renderDetail();
    if (hadSel && !scrolledInit) {
      scrolledInit = true;
      listEl.querySelector('.grp[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
    }
  }

  function renderHead() {
    if (!data.since) {
      sub.textContent = '档案还没有记录:监控跑完第一轮后才会生成。';
    } else {
      sub.textContent = `档案始于 ${fmtDate(data.since, { year: true })},共 ${fmtCount(data.total_sales)} 次售卖。按机型、芯片与内存快速查看或对比历次翻新价。`;
    }
    const canCompare = data.groups.length > 1;
    const comparing = isComparing();
    modeWrap.replaceChildren(
      h('div', { class: 'seg sm', role: 'group', 'aria-label': '展示模式' },
        [['single', '单配置详单'], ['compare', '多规格对比']].map(([v, label]) => h('button', {
          type: 'button',
          'aria-pressed': String(v === 'compare' ? comparing : !comparing),
          disabled: v === 'compare' && !canCompare,
          title: v === 'compare' && !canCompare ? '筛出至少 2 个配置后可同图对比走势' : '',
          onclick: () => {
            st.mode = v;
            if (v === 'compare') {
              body.classList.remove('show-detail');
              view.classList.remove('detail-open');
            }
            syncURL();
            renderHead();
            renderList();
            renderDetail();
          },
        }, label))),
    );
  }

  // ---------- 顶部筛选条(搜索框只在挂载时建一次,避免输入掉字) ----------

  const regionSel = h('select', { class: 'select sm', id: 'f-region', 'aria-label': '地区' },
    meta.regions.map((r) => h('option', { value: r, selected: r === st.region }, r)));
  regionSel.addEventListener('change', () => {
    st.region = regionSel.value;
    st.sel = '';
    load();
  });
  const catSel = h('select', { class: 'select sm', id: 'f-category', 'aria-label': '分类' },
    allCategories.map((c) => h('option', { value: c, selected: c === st.category },
      meta.archive_only.includes(c) ? `${c}(仅归档)` : c)));
  catSel.addEventListener('change', () => {
    st.category = catSel.value;
    st.dims = { model: [], chip: [], memory: [], storage: [] };
    st.minMem = 0;
    st.memMode = 'exact';
    st.minSto = 0;
    st.stoMode = 'exact';
    st.sel = '';
    load();
  });

  const modelPillsEl = h('div', { class: 'hf-models', role: 'group', 'aria-label': '机型' });

  const statusSeg = h('div', { class: 'seg sm', role: 'group', 'aria-label': '在售状态' },
    [['all', '全部'], ['on', '在售'], ['off', '已下架']].map(([v, label]) => h('button', {
      type: 'button', 'aria-pressed': String(st.status === v), 'data-value': v,
      onclick: () => {
        st.status = v;
        syncStatusSeg();
        load();
      },
    }, label)));

  const searchInput = h('input', {
    class: 'input sm hf-search', id: 'f-q', type: 'search', placeholder: '标题关键词或部件号', value: st.q,
    'aria-label': '搜索标题或部件号',
  });
  searchInput.addEventListener('input', debounce(() => {
    st.q = searchInput.value.trim();
    load();
  }, 250));

  topBar.append(
    h('div', { class: 'hf-scope' },
      meta.regions.length > 1 ? regionSel : h('span', { class: 'tag k-mute', text: st.region }),
      allCategories.length > 1 ? catSel : h('span', { class: 'tag k-mute', text: st.category })),
    modelPillsEl,
    h('div', { class: 'hf-right' }, statusSeg, searchInput),
  );

  function syncStatusSeg() {
    for (const b of statusSeg.querySelectorAll('button')) {
      b.setAttribute('aria-pressed', String(b.dataset.value === st.status));
    }
  }

  function renderModelsBar() {
    const opts = mergeSelected(data?.options?.models || [], st.dims.model);
    if (!opts.length) {
      modelPillsEl.replaceChildren();
      return;
    }
    const allBtn = h('button', {
      class: 'pill', type: 'button', 'aria-pressed': String(st.dims.model.length === 0),
      onclick: () => {
        if (!st.dims.model.length) return;
        st.dims.model = [];
        st.dims.chip = [];
        st.dims.memory = [];
        st.dims.storage = [];
        st.minMem = 0;
        st.minSto = 0;
        st.sel = '';
        load();
      },
    }, '全部机型');
    const btns = opts.map((o) => {
      const on = st.dims.model.includes(o.value);
      return h('button', {
        class: ['pill', o.stale && 'ghost'], type: 'button', 'aria-pressed': String(on),
        onclick: () => {
          // 切机型时清掉下级规格(芯片/内存/存储),避免带着 MacBook Pro 的 M5 Pro 切到 Mac Studio 出现空列表。
          st.dims.model = on && st.dims.model.length === 1 ? [] : [o.value];
          st.dims.chip = [];
          st.dims.memory = [];
          st.dims.storage = [];
          st.minMem = 0;
          st.minSto = 0;
          st.sel = '';
          load();
        },
      }, o.label || o.value, h('span', { class: 'c', text: String(o.count) }));
    });
    modelPillsEl.replaceChildren(allBtn, ...btns);
  }

  function toggleDim(key, value) {
    const list = st.dims[key];
    const i = list.indexOf(value);
    if (i >= 0) list.splice(i, 1);
    else list.push(value);
    // 改芯片时不动用户已选内存里仍有效的档位;存储随内存一起交给服务端返回的新候选提示。
    st.sel = '';
    renderSpecRows();
    reloadSoon();
  }

  function switchCapMode(kind, mode, capOpts) {
    const modeField = kind === 'memory' ? 'memMode' : 'stoMode';
    const minField = kind === 'memory' ? 'minMem' : 'minSto';
    if (st[modeField] === mode) return;
    st[modeField] = mode;
    if (mode === 'min') {
      const gbs = st.dims[kind].map(gbOf).filter((g) => g > 0);
      st[minField] = gbs.length ? Math.min(...gbs) : 0;
      st.dims[kind] = [];
    } else {
      if (st[minField] > 0) {
        st.dims[kind] = capOpts.map((o) => o.value).filter((v) => gbOf(v) >= st[minField]);
      }
      st[minField] = 0;
    }
    st.sel = '';
    renderSpecRows();
    load();
  }

  function mergeSelected(opts, selected) {
    const byVal = new Map(opts.map((o) => [o.value, o]));
    const extra = selected.filter((v) => !byVal.has(v)).map((v) => ({ value: v, count: 0, stale: true }));
    return [...opts, ...extra];
  }

  function renderCapRow(kind, label, rawOpts) {
    const modeField = kind === 'memory' ? 'memMode' : 'stoMode';
    const minField = kind === 'memory' ? 'minMem' : 'minSto';
    const merged = mergeSelected(rawOpts, st.dims[kind]);
    if (!merged.length && !(st[minField] > 0)) return null;

    const modeSwitch = h('div', { class: 'seg xs', role: 'group', 'aria-label': `${label}筛选模式` },
      [['exact', '多选'], ['min', '≥ 下限']].map(([m, text]) => h('button', {
        type: 'button', 'aria-pressed': String(st[modeField] === m),
        onclick: () => switchCapMode(kind, m, rawOpts),
      }, text)));

    let pills;
    if (st[modeField] === 'min') {
      const seenGBs = new Set(rawOpts.map((o) => gbOf(o.value)).filter((g) => g > 0));
      const gbs = [...new Set([...seenGBs, st[minField]].filter((g) => g > 0))].sort((a, b) => a - b);
      pills = [
        h('button', {
          class: 'pill', type: 'button', 'aria-pressed': String(!st[minField]),
          onclick: () => { if (st[minField]) { st[minField] = 0; st.sel = ''; load(); } },
        }, '不限'),
        ...gbs.map((gb) => h('button', {
          class: ['pill', !seenGBs.has(gb) && 'ghost'], type: 'button',
          'aria-pressed': String(st[minField] === gb),
          onclick: () => { st[minField] = st[minField] === gb ? 0 : gb; st.sel = ''; load(); },
        }, `≥ ${fmtGB(gb)}`)),
      ];
    } else {
      pills = [
        h('button', {
          class: 'pill', type: 'button', 'aria-pressed': String(!st.dims[kind].length),
          onclick: () => { if (st.dims[kind].length) { st.dims[kind] = []; st.sel = ''; load(); } },
        }, '不限'),
        ...merged.map((o) => h('button', {
          class: ['pill', o.stale && 'ghost'], type: 'button',
          'aria-pressed': String(st.dims[kind].includes(o.value)),
          onclick: () => toggleDim(kind, o.value),
        }, fmtCap(o.value), h('span', { class: 'c', text: String(o.count) }))),
      ];
    }
    return h('div', { class: 'pf-row' },
      h('span', { class: 'pf-lbl', text: label }),
      h('div', { class: 'pf-opts' }, modeSwitch, h('span', { class: 'pf-div', 'aria-hidden': 'true' }), ...pills));
  }

  function renderSpecRows() {
    const opts = data?.options || { chips: [], memory: [], storage: [] };
    const rows = [];

    const chips = mergeSelected(opts.chips || [], st.dims.chip);
    if (chips.length) {
      const modelScope = st.dims.model.length === 1
        ? ((opts.models || []).find((m) => m.value === st.dims.model[0])?.label || st.dims.model[0])
        : '';
      rows.push(h('div', { class: 'pf-row' },
        h('span', { class: 'pf-lbl', title: modelScope ? `已按 ${modelScope} 联动收窄` : '', text: '芯片' }),
        h('div', { class: 'pf-opts' },
          h('button', {
            class: 'pill', type: 'button', 'aria-pressed': String(!st.dims.chip.length),
            onclick: () => { if (st.dims.chip.length) { st.dims.chip = []; st.sel = ''; load(); } },
          }, '不限'),
          chips.map((o) => h('button', {
            class: ['pill', o.stale && 'ghost'], type: 'button',
            'aria-pressed': String(st.dims.chip.includes(o.value)),
            onclick: () => toggleDim('chip', o.value),
          }, o.value, h('span', { class: 'c', text: String(o.count) }))))));
    }

    const memRow = renderCapRow('memory', '内存', opts.memory || []);
    if (memRow) rows.push(memRow);
    const stoRow = renderCapRow('storage', '存储', opts.storage || []);
    if (stoRow) rows.push(stoRow);

    if (hasAnyFilter() && data) {
      const sales = data.groups.reduce((n, g) => n + g.sales.length, 0);
      rows.push(h('div', { class: 'hf-summary' },
        h('span', { class: 'muted', text: `已筛出 ${fmtCount(data.groups.length)} 个配置 · ${fmtCount(sales)} 次售卖` }),
        h('button', {
          class: 'linkish', type: 'button',
          onclick: () => {
            st.dims = { model: [], chip: [], memory: [], storage: [] };
            st.minMem = 0;
            st.memMode = 'exact';
            st.minSto = 0;
            st.stoMode = 'exact';
            st.status = 'all';
            st.q = '';
            st.sel = '';
            searchInput.value = '';
            syncStatusSeg();
            load();
          },
        }, '重置全部筛选')));
    }

    specBar.replaceChildren(...rows);
  }

  // ---------- 左侧配置列表(结构化卡片,颜色与纳米纹理一目了然) ----------

  function renderList() {
    const groups = data.groups;
    const sales = groups.reduce((n, g) => n + g.sales.length, 0);
    const items = [
      h('div', { class: 'meta' },
        h('span', { text: `${fmtCount(groups.length)} 个配置 · ${fmtCount(sales)} 次售卖` }),
        h('span', { text: '按最近上架' })),
    ];
    if (!groups.length) {
      items.push(emptyState(data.since ? '没有匹配的配置' : '档案还是空的',
        data.since ? '换个条件试试,或者点上方「重置全部筛选」。' : '监控跑完第一轮后就会有记录。'));
    }
    for (const g of groups) {
      const last = g.sales[g.sales.length - 1];
      const count = g.on_sale || !last.delisted_at
        ? `${g.sales.length} 次售卖`
        : `${g.sales.length} 次 · 最近 ${fmtDate(last.delisted_at)} 下架`;
      const color = colorName(g);
      const specs = specTags(g);
      const btn = h('button', {
        class: 'grp', type: 'button', 'aria-current': String(g.key === st.sel && !isComparing()),
        title: g.title,
        onclick: () => {
          st.sel = g.key;
          if (st.mode === 'compare') {
            st.mode = 'single';
            renderHead();
          }
          syncURL();
          body.classList.add('show-detail');
          view.classList.add('detail-open');
          scrollTo(0, 0);
          for (const b of listEl.querySelectorAll('.grp')) b.setAttribute('aria-current', String(b === btn));
          renderDetail();
        },
      },
      h('div', { class: 'grp-head' },
        h('span', { class: 'name', text: specHeadline(g) }),
        h('span', { class: ['tag', g.on_sale ? 'k-ok' : 'k-mute'], text: g.on_sale ? '在售' : '已下架' })),
      h('div', { class: 'grp-spec' },
        specs.length ? h('span', { text: specs.join(' · ') }) : null,
        g.color ? h('span', { class: 'grp-color' },
          h('span', { class: ['swc', g.nano && 'nano'], style: { background: SWATCH[g.color] || '#C7C7CC' } }),
          color) : null),
      h('div', { class: 'bottom' },
        h('span', { text: count }),
        h('span', { class: 'num', text: g.low === g.high ? fmtPrice(g.low, g.symbol) : `${fmtPrice(g.low, g.symbol)} – ${fmtAmount(g.high)}` })));
      items.push(btn);
    }
    if (data.truncated) items.push(h('p', { class: 'note info', text: '配置太多,只列出了最近的 300 个。点选上方机型或内存条件缩小范围。' }));
    if (data.unknown_memory > 0 && (st.dims.memory.length || st.minMem > 0)) {
      items.push(h('p', { class: 'note', text: `另有 ${data.unknown_memory} 次售卖缺少内存维度,无法判断是否符合内存条件。开启 http.fill_missing_memory 后,新的记录会自动补齐。` }));
    }
    if (data.bad_lines > 0) {
      items.push(h('p', { class: 'note', text: `档案里有 ${data.bad_lines} 行无法解析,已跳过。` }));
    }
    listEl.replaceChildren(...items);
  }

  // ---------- 右侧详情 / 多规格走势对比 ----------

  let resizeObs = null;
  let drawFrame = 0;

  function renderDetail() {
    resizeObs?.disconnect();
    cancelAnimationFrame(drawFrame);
    const comparing = isComparing();
    body.classList.toggle('is-compare', comparing);
    if (!data?.groups?.length) {
      detailEl.replaceChildren(emptyState('选一个配置', '左侧列表里的每一行是同一配置的全部售卖。'));
      return;
    }
    if (comparing) {
      body.classList.remove('show-detail');
      view.classList.remove('detail-open');
      renderCompare();
      return;
    }
    const g = data.groups.find((x) => x.key === st.sel);
    if (!g) {
      detailEl.replaceChildren(emptyState('选一个配置', '左侧列表里的每一行是同一配置的全部售卖。'));
      return;
    }
    const now = Date.now();
    const last = g.sales[g.sales.length - 1];

    const back = h('button', {
      class: 'btn back', type: 'button', onclick: () => {
        body.classList.remove('show-detail');
        view.classList.remove('detail-open');
      },
    }, icon('back', 16), '全部配置');

    const specLine = [
      g.chip,
      g.cpu_cores && `${g.cpu_cores} 核 CPU`,
      g.gpu_cores && `${g.gpu_cores} 核 GPU`,
      g.memory && `${fmtCap(g.memory)} 内存`,
      g.storage && `${fmtCap(g.storage)} 存储`,
      g.nano && '纳米纹理',
    ].filter(Boolean).join(' · ');

    const priceLink = g.model
      ? `#/prices?${new URLSearchParams({ m: `${g.region}/${g.category}|${g.model}` })}`
      : '#/prices';

    const head = h('div', { class: 'detail-head' },
      h('div', null,
        h('div', { class: 'tags' },
          h('span', { class: ['tag', g.on_sale ? 'k-ok' : 'k-mute'] }, h('span', { class: 'dot' }), g.on_sale ? '在售' : '已下架'),
          h('span', { class: 'tag k-mute mono', text: `${g.region}/${g.category}` }),
          g.model_label ? h('span', { class: 'tag k-mute', text: g.model_label }) : null),
        h('h2', { text: g.title }),
        specLine ? h('p', { text: specLine }) : null),
      h('div', { class: 'detail-acts' },
        h('a', { class: 'btn sm', href: priceLink }, icon('bell', 14), '价格页设提醒'),
        g.on_sale && last.url
          ? h('a', { class: 'btn sm primary', href: last.url, target: '_blank', rel: 'noopener noreferrer' }, '去官网看看', icon('external', 13))
          : null));

    detailEl.replaceChildren(back, head, stats(g, now), chart(g, now), salesTable(g, now));
  }

  function renderCompare() {
    // 切换时间范围、勾选配置等操作会直接重绘对比视图,先清理上一次的 observer 与 rAF。
    resizeObs?.disconnect();
    resizeObs = null;
    cancelAnimationFrame(drawFrame);

    const groups = data.groups;
    const now = Date.now();
    const symbol = groups[0].symbol;
    const days = st.range === '90d' ? 90 : 0;

    // 严格按具体配置(SPU 机型+尺寸、芯片、核心数、内存、存储、纳米纹理)归组,仅合并外观颜色,
    // 绝不跨机型或跨内存/存储压成一条假波动曲线;由用户在下方列表自由勾选最多 6 组对比。
    const configs = labelConfigs(groupByConfig(groups));
    const validIds = new Set(configs.map((c) => c.id));
    st.cmpIds = st.cmpIds.filter((id) => validIds.has(id));
    if (!st.cmpCustom || !st.cmpIds.length) {
      st.cmpCustom = false;
      st.cmpIds = configs.slice(0, MAX_COMPARE).map((c) => c.id);
    }

    const slotById = new Map(st.cmpIds.map((id, idx) => [id, idx]));
    const picked = st.cmpIds
      .map((id) => configs.find((c) => c.id === id))
      .filter(Boolean);
    const series = picked.map((c) => ({
      label: c.label,
      endPrice: true,
      slot: slotById.get(c.id),
      points: dailyTrend(c.groups, { days, now }),
    })).filter((sr) => sr.points.length);

    const rangeSeg = h('span', { class: 'seg sm', role: 'group', 'aria-label': '时间范围' },
      [['90d', '近 3 个月'], ['all', '全部']].map(([v, label]) => h('button', {
        type: 'button', 'aria-pressed': String(st.range === v),
        onclick: () => { st.range = v; syncURL(); renderCompare(); },
      }, label)));

    const resetCmpBtn = st.cmpCustom
      ? h('button', {
        class: 'linkish', type: 'button',
        onclick: () => { st.cmpCustom = false; st.cmpIds = []; renderCompare(); },
      }, '恢复默认')
      : null;

    const chartWrap = h('div', { class: 'cmp-chart' });
    const head = h('div', { class: 'detail-head' },
      h('div', null,
        h('h2', { text: '多规格历史价格对比' }),
        h('p', {
          text: `共 ${configs.length} 个具体配置(仅合并外观颜色,不混画不同机型、内存或存储),当前已选 ${picked.length} 组同图对比;勾选下方配置可自由切换(最多 ${MAX_COMPARE} 组),点配置名查看单品详单。`,
        })),
      h('div', { class: 'detail-acts' }, resetCmpBtn, rangeSeg));

    const togglePick = (id) => {
      st.cmpCustom = true;
      const i = st.cmpIds.indexOf(id);
      if (i >= 0) {
        if (st.cmpIds.length === 1) return;
        st.cmpIds.splice(i, 1);
      } else {
        if (st.cmpIds.length >= MAX_COMPARE) return;
        st.cmpIds.push(id);
      }
      renderCompare();
    };

    const maxRows = 120;
    const topRows = configs.slice(0, maxRows);
    const topIds = new Set(topRows.map((c) => c.id));
    // 放宽筛选后,先前已勾选但排在 120 名之外的配置也置顶保留在表里,避免图上占槽却无法取消勾选。
    const visibleConfigs = [...picked.filter((c) => !topIds.has(c.id)), ...topRows];
    const tableRows = visibleConfigs.map((c) => {
      const slot = slotById.get(c.id);
      const checked = slot !== undefined;
      const full = !checked && st.cmpIds.length >= MAX_COMPARE;
      const rep = c.rep;
      const colorCount = c.groups.length;
      const subParts = [
        ...specTags(rep),
        colorCount > 1 ? `${colorCount} 种外观` : colorName(rep),
        c.changed ? '调过价' : '',
      ].filter(Boolean);
      return h('div', { class: ['cmp-row', checked && 'picked'] },
        h('button', {
          class: ['cmp-chk', checked && `on s${slot}`],
          type: 'button',
          'aria-pressed': String(checked),
          'aria-label': checked ? `从对比图移除 ${c.label}` : `加入对比图 ${c.label}`,
          disabled: full || (checked && st.cmpIds.length === 1),
          title: full ? `最多同时对比 ${MAX_COMPARE} 个配置,先取消一个再选` : (checked ? '取消对比' : '加入对比'),
          onclick: () => togglePick(c.id),
        }, checked ? '✓' : ''),
        h('button', {
          class: 'cmp-name-btn', type: 'button', title: rep.title,
          onclick: () => {
            st.sel = rep.key;
            st.mode = 'single';
            body.classList.add('show-detail');
            view.classList.add('detail-open');
            scrollTo(0, 0);
            syncURL();
            renderHead();
            renderList();
            renderDetail();
          },
        },
        h('span', { class: 'cmp-cfg' },
          h('b', { text: c.label }),
          h('span', { class: 'muted', text: subParts.join(' · ') }))),
        h('span', { class: ['tag', c.onSale ? 'k-ok' : 'k-mute'], text: c.onSale ? '在售' : '已下架' }),
        h('span', { class: 'num r', text: fmtPrice(c.current, rep.symbol) }),
        h('span', { class: 'num r good', text: fmtPrice(c.low, rep.symbol) }),
        h('span', { class: 'num r muted', text: fmtPrice(c.high, rep.symbol) }),
        h('span', { class: 'r muted', text: `${c.salesCount} 次` }));
    });

    const table = h('div', { class: 'cmp-table' },
      h('div', { class: 'cmp-row head' },
        h('span', { text: '对比' }), h('span', { text: '具体配置' }), h('span', { text: '状态' }),
        h('span', { class: 'r', text: '现价 / 末价' }), h('span', { class: 'r', text: '历史最低' }),
        h('span', { class: 'r', text: '历史最高' }), h('span', { class: 'r', text: '上架' })),
      ...tableRows);

    const truncNote = data.truncated
      ? h('p', { class: 'note info', text: '匹配的配置超过 300 个,当前仅基于最近上架的 300 个配置汇总;建议点选上方机型或芯片进一步收窄范围。' })
      : (configs.length > maxRows
        ? h('p', { class: 'note info', text: `共 ${configs.length} 个具体配置,表格仅列出价格最低的前 ${maxRows} 个;可点选上方筛选条件缩小范围。` })
        : null);

    detailEl.replaceChildren(...[head, truncNote, chartWrap, table].filter(Boolean));

    let lastWidth = 0;
    const draw = () => {
      const w = chartWrap.clientWidth || 640;
      if (Math.abs(w - lastWidth) <= 4) return;
      lastWidth = w;
      const fig = series.length
        ? trendChart(series, { symbol, width: w, height: 260 })
        : emptyState('这段时间里没有售卖记录', '切到「全部」看完整历史走势。');
      chartWrap.replaceChildren(fig);
    };
    resizeObs = new ResizeObserver(() => {
      cancelAnimationFrame(drawFrame);
      drawFrame = requestAnimationFrame(draw);
    });
    resizeObs.observe(chartWrap);
    drawFrame = requestAnimationFrame(draw);
  }

  function stats(g, now) {
    const lowAt = firstAt(g, g.low);
    const durations = g.sales.map((x) => saleEnd(x, now) - toDate(x.listed_at).getTime()).sort((a, b) => a - b);
    const median = durations[Math.floor(durations.length / 2)];
    const firstListed = toDate(g.sales[0].listed_at).getTime();
    const lastListed = toDate(g.sales[g.sales.length - 1].listed_at).getTime();
    const every = g.sales.length > 1 ? Math.round((lastListed - firstListed) / DAY / (g.sales.length - 1)) : 0;

    const stat = (k, v, d, good) => h('div', { class: 'stat' },
      h('span', { class: 'k', text: k }), h('span', { class: 'v num', text: v }),
      h('span', { class: ['d', good && 'good'], text: d }));
    return h('div', { class: 'stats' },
      stat(g.on_sale ? '现价' : '最后售价', fmtPrice(g.current, g.symbol),
        g.current === g.low ? '与历史最低持平' : `比历史最低高 ${fmtPrice(g.current - g.low, g.symbol)}`,
        g.current === g.low),
      stat('历史最低', fmtPrice(g.low, g.symbol),
        (lowAt ? `${fmtDate(lowAt)} 首次出现` : '') + (g.high !== g.low ? ` · 最高 ${fmtAmount(g.high)}` : '')),
      stat('上架次数', `${g.sales.length} 次`, every > 0 ? `平均每 ${every} 天一次` : '目前只有这一次'),
      stat('每次在架', `约 ${fmtDuration(median).replace(/ \d+ (时|分)$/, '')}`,
        `中位数 · 最长 ${fmtDuration(durations[durations.length - 1])}`));
  }

  function chart(g, now) {
    const plot = h('div', { class: 'plot' });
    const rangeSeg = h('span', { class: 'seg sm', role: 'group', 'aria-label': '时间范围' },
      [['90d', '近 3 个月'], ['all', '全部']].map(([v, label]) => h('button', {
        type: 'button', 'aria-pressed': String(st.range === v),
        onclick: () => {
          st.range = v;
          syncURL();
          renderDetail();
        },
      }, label)));
    const fig = h('figure', { class: 'chart' },
      h('figcaption', null,
        h('b', { text: `价格走势${g.symbol.trim() ? `(${g.symbol.trim()})` : ''}` }),
        h('span', { class: 'legend' },
          h('span', null, h('span', { class: 'sw-band' }), '在售期间'),
          h('span', null, h('span', { class: 'sw-low' }), '历史最低'),
          rangeSeg)),
      plot);

    let lastWidth = 0;
    resizeObs = new ResizeObserver(() => {
      const w = plot.clientWidth;
      if (w && Math.abs(w - lastWidth) > 4) {
        lastWidth = w;
        cancelAnimationFrame(drawFrame);
        drawFrame = requestAnimationFrame(() => drawStepChart(plot, g, now, st.range, w));
      }
    });
    resizeObs.observe(plot);
    return fig;
  }

  function salesTable(g, now) {
    const rows = [...g.sales].reverse().map((x) => {
      const end = saleEnd(x, now);
      let dur = fmtDuration(end - toDate(x.listed_at).getTime());
      if (x.listed_approx && x.delisted_approx) dur = '未知';
      else if (x.listed_approx) dur = '≥' + dur;
      else if (x.delisted_approx) dur = '≤' + dur;
      const prices = x.prices.map((p, i) => (i === 0 ? fmtPrice(p.cents, g.symbol) : fmtAmount(p.cents))).join(' → ');
      return h('div', { class: 'row' },
        h('span', { class: 'mono', text: (x.listed_approx ? '≤' : '') + fmtDateTime(x.listed_at) }),
        h('span', { class: 'mono muted', text: x.delisted_at ? (x.delisted_approx ? '≤' : '') + fmtDateTime(x.delisted_at) : '在售' }),
        h('span', { text: dur }),
        h('span', { class: 'num', text: prices }),
        x.url && !x.delisted_at
          ? h('a', { class: 'mono', href: x.url, target: '_blank', rel: 'noopener noreferrer', text: x.part_number })
          : h('span', { class: 'mono', text: x.part_number }));
    });
    const approx = g.sales.some((x) => x.listed_approx || x.delisted_approx);
    return h('div', { class: 'sales' },
      h('div', { class: 'row head' }, ['上架', '下架', '在架', '价格变化', '部件号'].map((t) => h('span', { text: t }))),
      rows,
      approx ? h('p', { class: 'foot', text: '带 ≤ 的时刻只知道「不晚于」:建档时商品已在架,或是在程序停止期间下架、事后对账补记。' }) : null);
  }

  load();

  return () => {
    view.classList.remove('detail-open');
    ctrl?.abort();
    resizeObs?.disconnect();
    cancelAnimationFrame(drawFrame);
  };
}
