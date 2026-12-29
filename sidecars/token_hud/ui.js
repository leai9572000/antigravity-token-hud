(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const appEl = $('app');
  const state = { inFlight: false, timer: null, data: null };

  const sidecarFetch = (...args) => {
    const fn = window.sidecar && window.sidecar.fetch ? window.sidecar.fetch.bind(window.sidecar) : window.fetch.bind(window);
    return fn(...args);
  };

  function currentConversation() {
    return (window.sidecar && window.sidecar.conversationId) || params.get('conversationId') || '';
  }

  /* ----------------------------- theme ----------------------------- */

  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background,#f7f7f8)';
    document.body.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    const nums = (color.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = color.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  }

  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

  /* --------------------------- formatting -------------------------- */

  function fmtTokens(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    const abs = Math.abs(n);
    if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (abs >= 1e4) return `${(n / 1e3).toFixed(1)}K`;
    if (abs >= 1e3) return `${(n / 1e3).toFixed(2)}K`;
    return String(Math.round(n));
  }

  function pct(fraction, digits = 1) {
    if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return '—';
    return `${(Math.max(0, Math.min(1, fraction)) * 100).toFixed(digits)}%`;
  }

  function sharePct(fraction) {
    if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return '—';
    return `${(Math.max(0, fraction) * 100).toFixed(1)}%`;
  }

  function fmtUsd(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    if (n > 0 && n < 0.01) return '<$0.01';
    return `$${n.toFixed(2)}`;
  }

  function clamp01(value) {
    return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function fmtClock(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function fmtReset(iso) {
    if (!iso) return '';
    const when = new Date(iso);
    const t = when.getTime();
    if (!Number.isFinite(t)) return '';
    const diff = t - Date.now();
    let relative;
    if (diff <= 0) relative = '即将刷新';
    else if (diff < 3600_000) relative = `${Math.max(1, Math.round(diff / 60_000))} 分钟后刷新`;
    else if (diff < 86400_000) relative = `${Math.floor(diff / 3600_000)} 小时 ${Math.floor((diff % 3600_000) / 60_000)} 分后刷新`;
    else relative = `${Math.floor(diff / 86400_000)} 天 ${Math.floor((diff % 86400_000) / 3600_000)} 小时后刷新`;
    const stamp = `${pad2(when.getMonth() + 1)}-${pad2(when.getDate())} ${pad2(when.getHours())}:${pad2(when.getMinutes())}`;
    return `${stamp} · ${relative}`;
  }

  function prettyModel(raw) {
    if (typeof raw !== 'string' || !raw) return '未知模型';
    const effort = raw.match(/-(low|medium|high|xhigh)$/i);
    let base = effort ? raw.slice(0, -effort[0].length) : raw;
    if (/^gemini-4-/i.test(base)) base = `Gemini 4 ${base.slice(9)}`;
    else if (/^gemini-/i.test(base)) base = `Gemini ${base.slice(7)}`;
    else if (/^claude-/i.test(base)) base = `Claude ${base.slice(7)}`;
    const words = base.split('-').filter(Boolean).map((w) => w.length <= 3 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1));
    let out = words.join(' ');
    if (effort) out += ` (${effort[1][0].toUpperCase()}${effort[1].slice(1).toLowerCase()})`;
    return out;
  }

  /* ----------------------------- render ---------------------------- */

  function setState(value, text) {
    appEl.dataset.state = value;
    $('live-text').textContent = text;
  }

  function showEmpty(title, note) {
    $('empty').classList.remove('hidden');
    $('content').classList.add('hidden');
    $('empty-title').textContent = title;
    $('empty-note').textContent = note || '';
  }

  function renderQuota(quota) {
    const box = $('quota-rows');
    const note = $('quota-note');
    const stamp = $('quota-stamp');
    box.replaceChildren();
    note.className = 'note';
    note.textContent = '';
    stamp.textContent = '—';

    if (!quota || quota.ok !== true) {
      note.textContent = quota && quota.error ? quota.error : '额度暂时读不到。';
      note.className = 'note error';
      return;
    }

    stamp.textContent = quota.fetchedAt ? `更新 ${fmtClock(quota.fetchedAt)}` : '—';
    const buckets = (quota.gemini && Array.isArray(quota.gemini.buckets)) ? quota.gemini.buckets.slice() : [];
    buckets.sort((a, b) => {
      const rank = (w) => (w === '5h' ? 0 : w === 'weekly' ? 1 : 2);
      return rank(a.window) - rank(b.window);
    });

    if (buckets.length === 0) {
      note.textContent = '没有读到 Gemini 池子的额度分组。';
      return;
    }

    for (const bucket of buckets) {
      const remaining = bucket.remainingFraction;
      const used = typeof remaining === 'number' ? 1 - clamp01(remaining) : null;
      const row = document.createElement('div');
      row.className = 'quota-row';
      if (typeof remaining === 'number') {
        if (remaining <= 0.08) row.classList.add('bad');
        else if (remaining <= 0.2) row.classList.add('warn');
      }

      const line = document.createElement('div');
      line.className = 'quota-line';
      const title = document.createElement('span');
      title.className = 'quota-title';
      title.textContent = bucket.window === '5h' ? '5 小时额度' : bucket.window === 'weekly' ? '每周额度' : (bucket.displayName || '额度');
      const side = document.createElement('span');
      side.className = 'quota-side';
      const remEl = document.createElement('span');
      remEl.className = 'quota-remaining';
      remEl.textContent = typeof remaining === 'number' ? `剩余 ${pct(remaining)}` : '剩余 —';
      const usedEl = document.createElement('span');
      usedEl.className = 'quota-used';
      usedEl.textContent = used !== null ? `已用 ${pct(used)}` : '';
      side.append(remEl, usedEl);
      line.append(title, side);

      const bar = document.createElement('div');
      bar.className = 'bar quota-bar';
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', title.textContent);
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(Math.round(clamp01(remaining) * 100)));
      const fill = document.createElement('div');
      fill.className = 'bar-fill';
      fill.style.width = `${(typeof remaining === 'number' ? clamp01(remaining) : 0) * 100}%`;
      bar.appendChild(fill);

      row.append(line, bar);
      const reset = document.createElement('div');
      reset.className = 'quota-reset';
      reset.textContent = bucket.resetTime ? fmtReset(bucket.resetTime) : '';
      if (reset.textContent) row.appendChild(reset);
      box.appendChild(row);
    }

    if (quota.gemini && quota.gemini.displayName) {
      note.textContent = `${quota.gemini.displayName} · 五小时平滑额度 + 每周上限`;
    }
  }

  const USAGE_HINT = '今日按自然日、本周按自然周累计；额度重置不清零。清理对话记录后，额度计算会不准确。';
  const INCOMPLETE_HINT = '本机今日/本周独立累计；检测到本周期含其它设备用量或历史缺失，等待本机触发一次额度刷新即可校准周额度。';

  function usageReason(reason) {
    switch (reason) {
      case 'no-quota':
        return '额度暂时读不到';
      case 'no-weekly-bucket':
        return '没有读到 Gemini 每周额度';
      case 'no-reset-time':
        return '周额度重置时间未知';
      case 'no-fraction':
        return '周额度余量未知';
      case 'reset-pending':
        return '周额度刷新中，稍后重试';
      case 'usage-too-low':
        return '本周官方已用不足 1%';
      case 'no-local-week-usage':
        return '本机本周暂无记录';
      case 'incomplete-local-history':
        return '等待首次额度刷新';
      case 'no-cap-yet':
        return '还没有可用的周额度估算';
      default:
        return '暂时无法估算';
    }
  }

  function renderLocalQuota(localQuota) {
    const info = localQuota || {};
    const note = $('usage-quota-note');
    const stamp = $('usage-quota-stamp');
    const today = info.today || {};
    const week = info.week || {};
    const todayPct = $('usage-today-pct');
    const weekPct = $('usage-week-pct');
    const todaySub = $('usage-today-sub');
    const weekSub = $('usage-week-sub');

    note.textContent = info.reason === 'incomplete-local-history' ? INCOMPLETE_HINT : USAGE_HINT;
    note.title = '今日按自然日、本周按周一至今累计，仅统计本机对话记录、不随额度重置清零；多设备共用账号时会自动按本机增量校准周额度。';

    const todayCostText = typeof today.costUsd === 'number' && Number.isFinite(today.costUsd) ? `本机 ${fmtUsd(today.costUsd)}` : '—';
    const weekCostText = typeof week.costUsd === 'number' && Number.isFinite(week.costUsd) ? `本机 ${fmtUsd(week.costUsd)}` : '—';

    const estimated = info.estimated === true && typeof info.capUsd === 'number' && Number.isFinite(info.capUsd);
    if (!estimated) {
      stamp.textContent = info.reason === 'incomplete-local-history' ? '等待首次额度刷新' : '—';
      todayPct.textContent = '—';
      weekPct.textContent = '—';
      todaySub.textContent = todayCostText;
      weekSub.textContent = week.costUsd > 0 ? weekCostText : usageReason(info.reason);
      if (info.reason && info.reason !== 'incomplete-local-history') {
        note.textContent = `${usageReason(info.reason)}。${USAGE_HINT}`;
      }
      return;
    }

    const sourceNote =
      info.capSource === 'saved'
        ? ' · 沿用上次'
        : info.capSource === 'delta'
          ? ' · 增量校准'
          : '';
    stamp.textContent = `周额度 ≈ ${fmtUsd(info.capUsd)}${sourceNote}${info.rough ? ' · 粗估' : ''}`;
    todayPct.textContent = sharePct(info.todayShare);
    weekPct.textContent = sharePct(info.weekShare);
    todaySub.textContent = todayCostText;
    weekSub.textContent = weekCostText;
  }

  function render(data) {
    if (!data || data.ok !== true) {
      showEmpty('暂时读不到数据', '稍后会自动重试。');
      return;
    }

    renderQuota(data.quota);
    renderLocalQuota(data.localQuota);

    if (!data.found) {
      showEmpty('还没有可读取的会话', data.message || '在 Antigravity 里开始一轮对话后，这里会出现数据。');
      return;
    }

    $('empty').classList.add('hidden');
    $('content').classList.remove('hidden');

    const last = data.lastCall || {};
    const totals = data.totals || {};
    const context = data.context || {};
    const used = typeof context.usedTokens === 'number' ? context.usedTokens : null;
    const max = typeof context.maxTokens === 'number' && context.maxTokens > 0 ? context.maxTokens : null;
    const fraction = typeof context.usedFraction === 'number' ? clamp01(context.usedFraction) : null;

    $('context-pct').textContent = fraction !== null ? pct(fraction) : '—';
    $('context-used').textContent = fmtTokens(used);
    $('context-max').textContent = max !== null ? fmtTokens(max) : '上限未知';
    $('context-fill').style.width = fraction !== null ? `${fraction * 100}%` : '0%';
    $('context-bar').setAttribute('aria-valuenow', String(fraction !== null ? Math.round(fraction * 100) : 0));
    $('context-bar').classList.toggle('danger', fraction !== null && fraction >= 0.9);
    $('context-note').textContent = max !== null ? '最近一次调用的上下文占用' : '最近一次调用 · 上限未知';

    const modelLabel = prettyModel(data.model);
    $('model').textContent = modelLabel;
    $('model').title = data.model || '';

    const speed = data.speed || {};
    $('speed').textContent = typeof speed.latestTps === 'number' ? String(speed.latestTps) : '—';
    $('speed-sub').textContent = typeof speed.avgTps === 'number'
      ? `近 ${speed.samples} 次平均 ${speed.avgTps} tok/s`
      : '等待下一轮生成';

    $('cache').textContent = last && typeof last.cacheHitRate === 'number' ? pct(last.cacheHitRate) : '—';
    $('cache-sub').textContent = totals && typeof totals.cacheHitRate === 'number'
      ? `本次 ${last && typeof last.cacheHitRate === 'number' ? pct(last.cacheHitRate) : '—'} · 会话 ${pct(totals.cacheHitRate)}`
      : '—';

    $('tokens').textContent = totals ? fmtTokens(totals.totalTokens) : '—';
    if (totals) {
      $('tokens-sub').textContent = `输入 ${fmtTokens(totals.promptTokens)} · 输出 ${fmtTokens(totals.outputTokens)}`;
      $('tokens').title = `输入 ${totals.promptTokens}（未缓存 ${totals.uncachedInputTokens} + 缓存读取 ${totals.cacheReadTokens}）· 输出 ${totals.outputTokens}`;
    } else {
      $('tokens-sub').textContent = '—';
      $('tokens').title = '';
    }

    $('calls').textContent = data.calls != null ? String(data.calls) : '—';

    const conv = data.conversationId || '';
    $('session').textContent = conv ? `会话 ${conv.slice(0, 8)}…` : '会话 —';
    $('session').title = conv;
    $('updated').textContent = data.lastCall && data.lastCall.at ? `更新 ${fmtClock(data.lastCall.at)}` : '—';
  }

  /* ----------------------------- polling --------------------------- */

  function schedule(ms) {
    clearTimeout(state.timer);
    state.timer = setTimeout(refresh, ms);
  }

  async function refresh() {
    if (state.inFlight) return;
    if (document.hidden) {
      schedule(4000);
      return;
    }
    state.inFlight = true;
    try {
      const conversationId = currentConversation();
      const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
      const res = await sidecarFetch(`/api/stats${query}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.data = data;
      render(data);
      setState('live', '实时');
      schedule(2000);
    } catch (error) {
      setState('error', '重试中');
      if (!state.data) {
        showEmpty('连接不上 Antigravity 的本地数据接口', '插件会继续重试；检查 Antigravity 是否仍在运行。');
      }
      schedule(3000);
    } finally {
      state.inFlight = false;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });

  setState('loading', '连接中');
  refresh();
})();
