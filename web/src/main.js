import './style.css';
import { defaultPlan, planFor, emptyState, loadState, saveState, mergeBackup, validatePlan } from './storage.js';
import { combination, settleRun, needsSettlement } from './settlement.js';
import { mergeRuns } from './records.js';
import { synchronize, authorized, authorizationRemembered, authorizationStorageKey, reloadAuthorization, setAuthorization, archiveUrl } from './cloud.js';
import { validateSourceStatus, pendingIssue, assertDrawConfirmed } from './source-status.js';

const app = document.querySelector('#app');
const names = { compound_v6: '多窗口复式 V6', auto: '原融合复式', ensemble_fusion: '原融合复式', coverage_v5: '分散覆盖 V5', recent_focus_v3: '近期优先', hit_rate_v4: '命中率模型', balanced_v2: '均衡模型', baseline_v1: '长期基线', uniform_random_v0: '随机对照' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const balls = (values, blue = false) => `<span class="balls">${values.map(n => `<span class="ball ${blue ? 'blue' : ''}">${String(n).padStart(2, '0')}</span>`).join('')}</span>`;
const date = timestamp => new Date(Number(timestamp)).toLocaleString('zh-CN');
let state = emptyState(), data, sourceStatus, page = 'recommend', busy = false, message = '', result;
let stateQueue = Promise.resolve(), syncing, syncAgain = false, lastSync = 0, cloudMessage = '正在准备公开记录同步…';
function commitState(transform) {
  const next = stateQueue.then(async () => {
    const before = state, saved = await saveState(transform(before));
    state = { ...saved, plan: state.plan === before.plan ? saved.plan : state.plan };
    return state;
  });
  stateQueue = next.catch(() => {});
  return next;
}
function withSettlements(current) {
  return { ...current, runs: current.runs.map(run => {
    const draw = data?.draws.find(d => d.issue === run.targetIssue);
    return needsSettlement(run) && draw ? { ...run, settlement: settleRun(draw, run.predictions) } : run;
  }) };
}
function updateCloudStatus() {
  app.querySelectorAll('[data-cloud-status]').forEach(element => { element.textContent = cloudMessage; });
  const indicator = app.querySelector('#authorization-status');
  if (indicator) indicator.textContent = authorizationLabel();
  app.querySelectorAll('[data-sync]').forEach(button => { button.disabled = Boolean(syncing); });
}
function authorizationLabel() {
  return authorized() ? (authorizationRemembered() ? '本设备已记住上传授权' : '浏览器无法记住授权，仅本次打开有效') : '未配置上传授权（仍可自动下载）';
}
async function syncRecords(force = false) {
  if (syncing) { if (force) syncAgain = true; return syncing; }
  if (!force && Date.now() - lastSync < 300000) return;
  lastSync = Date.now();
  cloudMessage = '正在同步 GitHub 公开记录…';
  syncing = (async () => {
    try {
      const response = await synchronize(() => state.runs, async runs => {
        await commitState(current => withSettlements({ ...current, runs: mergeRuns(current.runs, runs) }));
      });
      cloudMessage = response.pending ? `已读取 ${response.count} 条云端记录；本地更新待上传，请配置 GitHub 授权` : `已同步 ${response.count} 条公开记录 · ${new Date().toLocaleTimeString('zh-CN')}`;
      if (response.pending && authorized()) { cloudMessage = '本地新增记录正在继续上传…'; syncAgain = true; }
    } catch (error) { cloudMessage = `${error.message || '网络连接失败'}；未上传记录保留在本机，可稍后同步`; }
    finally {
      syncing = null;
      // Do not replace a form while somebody is editing parameters or authorization.
      if (!busy && !app.contains(document.activeElement?.closest('input, select'))) render();
      else updateCloudStatus();
    }
  })();
  updateCloudStatus();
  await syncing;
  if (syncAgain) { syncAgain = false; await syncRecords(true); }
}
let worker, sequence = 0;
const pending = new Map();
function compute(payload) {
  if (!worker) {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data: response }) => {
      const task = pending.get(response.id);
      pending.delete(response.id);
      if (response.error) task.reject(new Error(response.error)); else task.resolve(response.result);
    };
    worker.onerror = event => {
      for (const task of pending.values()) task.reject(new Error(event.message || '计算环境加载失败'));
      pending.clear(); worker.terminate(); worker = null;
    };
  }
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, base: new URL(import.meta.env.BASE_URL, location.href).href, payload });
  });
}
async function refresh() {
  const stamp = Date.now();
  const [response, statusResponse] = await Promise.all([
    fetch(`${import.meta.env.BASE_URL}data/ssq.json?t=${stamp}`, { cache: 'no-store' }),
    fetch(`${import.meta.env.BASE_URL}data/source-status.json?t=${stamp}`, { cache: 'no-store' }),
  ]);
  if (!response.ok) throw new Error('开奖数据下载失败，请检查网络后重试');
  const next = await response.json();
  if (next.schemaVersion !== 1 || !Array.isArray(next.draws) || next.draws.length < 30 || next.draws[0].issue !== next.latestIssue) throw new Error('网站数据格式异常');
  if (data && next.latestIssue < data.latestIssue) throw new Error('检测到数据回退，请稍后重试');
  if (!statusResponse.ok && next.verification?.policyVersion) throw new Error('开奖确认状态下载失败，请稍后重试');
  sourceStatus = statusResponse.ok ? validateSourceStatus(await statusResponse.json(), next) : null;
  if (data?.latestIssue !== next.latestIssue) result = null;
  data = next;
}
function sourceStatusHtml() {
  if (!sourceStatus) return '';
  const statuses = { healthy: '可用', lagging: '更新滞后', unavailable: '暂不可用', conflict: '数据冲突' };
  const roles = { primary: '主查询', backup: '备用／核验', dates: '日期辅助', observe: '低频观察' };
  const issue = pendingIssue(sourceStatus, data);
  const confirmed = data.verification?.sources?.map(source => source.label).join('、');
  return `<h3>来源检查与交叉确认</h3>${confirmed ? `<p class="small muted">当前第 ${escape(data.latestIssue)} 期已由 ${escape(confirmed)} 确认。</p>` : ''}${issue ? `<p class="notice">已检测到第 ${escape(issue)} 期，等待跨来源确认；请稍后生成推荐。</p>` : ''}<p class="small muted">每日来源健康检查：${escape(new Date(sourceStatus.healthCheckedAt).toLocaleString('zh-CN'))}。这是检查时的快照；每小时仍会查询主源，必要时自动回落。</p><div class="table-scroll"><table><thead><tr><th>来源</th><th>用途</th><th>检查结果</th><th>最近期号</th></tr></thead><tbody>${sourceStatus.sources.map(source => `<tr><td>${escape(source.label)}</td><td>${escape(roles[source.role] || source.role)}</td><td>${escape(statuses[source.status] || source.status)}</td><td>${escape(source.latestIssue || '—')}</td></tr>`).join('')}</tbody></table></div><p class="small muted">同一站点的多个接口只算一个号码来源。江苏福彩仅辅助日期核对；711 初期不参与正式发布决定。</p>`;
}
function planKey(plan) {
  return [data.latestIssue, plan.singleCount, plan.compoundCount, plan.redCount, plan.blueCount, plan.recentWindow].join('|');
}
async function settle() {
  const unsettled = state.runs.filter(r => needsSettlement(r) && data.draws.some(d => d.issue === r.targetIssue));
  if (!unsettled.length) return;
  await commitState(withSettlements);
}
function card(prediction, index) {
  const bets = combination(prediction.redBalls.length, 6) * prediction.blueBalls.length;
  return `<article class="ticket"><div class="row"><strong>${prediction.modelVersion === 'coverage_v5' ? '第 ' + (index + 1) + ' 注' : '方案 ' + (index + 1)}</strong><span class="muted">${prediction.redBalls.length} 红 + ${prediction.blueBalls.length} 蓝 · ${bets} 注 / ¥${bets * 2}</span></div><div class="number-row">${balls(prediction.redBalls)}<span class="separator">＋</span>${balls(prediction.blueBalls, true)}</div><p class="muted">${escape(prediction.note)}</p><details><summary>选号依据与单球评分</summary><ul>${(prediction.reasons || []).map(reason => `<li>${escape(reason)}</li>`).join('')}</ul><div class="table-scroll"><table><thead><tr><th>号码</th><th>综合分</th><th>全历史次数</th><th>遗漏期数</th></tr></thead><tbody>${(prediction.ballDetails || []).map(d => `<tr><td>${escape(d.number ?? d.ball)}</td><td>${escape(d.totalScore ?? d.total ?? d.score)}</td><td>${escape(d.fullCount)}</td><td>${escape(d.missCount)}</td></tr>`).join('')}</tbody></table></div></details></article>`;
}
const percent = value => (value * 100).toFixed(1) + '%';
function evaluationHtml(evaluation, selected = defaultPlan.modelVersion) {
  if (evaluation?.evaluationVersion !== defaultPlan.modelVersion || !Array.isArray(evaluation.modelReports)) return '';
  const reports = evaluation.modelReports;
  const active = reports.find(r => r.version === selected);
  if (!Array.isArray(active?.recent) || reports.some(r => !Number.isFinite(r.selectionScore))) return '';
  const rows = reports.map(r => `<tr class="${r === active ? 'current' : ''}">
    <td>${escape(names[r.version] || r.version)}</td><td>${percent(r.prizeHitRate)}</td>
    <td>${percent(r.recoveryRate)}</td><td>${escape(r.longestMiss)} 期</td>
    <td>${percent(r.atLeastThreeRedRate)}</td><td>${percent(r.blueHitRate)}</td>
    <td>${percent(r.roi)}</td><td>${r.selectionScore.toFixed(2)}</td></tr>`).join('');
  return `<section class="panel"><div class="row"><h2>历史验证</h2><span class="muted">截至 ${escape(evaluation.latestIssue)} 期</span></div>
    <p class="muted">${escape(names[selected])} · 每期 3 注，模拟投入 ¥6</p>
    <div class="trend">${active.recent.map(r => `<div><span>近 ${escape(r.issueCount)} 期</span><strong>${percent(r.prizeHitRate)}</strong>
      <small>中奖 ${escape(r.wins)} 期 · 回本 ${escape(r.recovered)} 期</small></div>`).join('')}</div>
    <h3>同预算对比 · 近 ${escape(active.issueCount)} 期</h3>
    <div class="table-scroll"><table><thead><tr><th>模型</th><th>中奖率</th><th>回本率</th><th>最长未中</th>
      <th>至少 3 红</th><th>蓝球命中</th><th>模拟收益率</th><th>综合分</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="small muted">按期统计，任一注中奖即计 1 期。回本指当期奖金至少 6 元。逐期只用此前开奖，综合分按 6 个窗口计算，不能预测下期开奖。收益只计固定奖金，含已确认的福运奖。</p></section>`;
}
function recommendationHtml() {
  const plan = state.plan;
  const latest = state.runs.find(r => r.sourceIssue === data?.latestIssue &&
    r.plan?.modelVersion === plan.modelVersion && r.plan.recentWindow === plan.recentWindow &&
    r.report?.evaluation?.evaluationVersion === defaultPlan.modelVersion);
  const saved = latest?.report;
  const spread = plan.modelVersion === 'coverage_v5';
  const model = plan.modelVersion === 'auto' ? 'ensemble_fusion' : plan.modelVersion;
  const options = Object.entries(names).filter(([key]) => !['uniform_random_v0', 'ensemble_fusion'].includes(key));
  const shown = result || (saved?.analysis && Array.isArray(saved.predictions) && Array.isArray(saved.narrative) ? saved : null);
  return `<section class="panel"><div class="row"><h2>生成下一期方案</h2><span class="tag">固定预算</span></div>
    <form id="plan"><div class="fields">
      <label>选号模型<select name="modelVersion" ${busy ? 'disabled' : ''}>${options.map(([key, name]) =>
        `<option value="${key}" ${plan.modelVersion === key ? 'selected' : ''}>${name}</option>`).join('')}</select></label>
      <label>近期窗口 / 期<input name="recentWindow" type="number" min="30" max="500" required value="${escape(plan.recentWindow)}" ${busy ? 'disabled' : ''}></label>
    </div><div class="row action-row"><p>${spread ? '3 注单式' : '6 红 3 蓝复式'} · 合计 ¥6</p>
    <button class="primary" type="submit" ${busy || !data || pendingIssue(sourceStatus, data) ? 'disabled' : ''}>${busy ? '计算中，请稍候…' : '生成推荐并保存'}</button></div></form>
    <p class="small muted">默认方案已预先计算。自定义窗口会在浏览器内重新回测，可能需要数分钟。相同参数不重复保存。各方案供对比，请勿叠加投入。</p></section>
    ${shown ? `<section class="panel"><div class="row"><h2>第 ${escape(shown.analysis.targetIssue)} 期推荐</h2>
      <span class="muted">${escape(names[shown.predictions[0]?.modelVersion] || '已保存方案')} · 依据 ${escape(shown.analysis.latestIssue)} 期及之前数据</span></div>
      ${shown.predictions.map(card).join('')}<div class="narrative">${shown.narrative.map(n => `<p>${escape(n)}</p>`).join('')}</div></section>
      ${evaluationHtml(shown.evaluation, shown.predictions[0]?.modelVersion)}` :
      `<section class="empty panel"><h2>${spread ? '三注单式，红蓝球各不重复' : '一组复式，共用六个红球'}</h2>
      <p class="muted">${spread ? '合计覆盖 18 个红球和 3 个蓝球，每注 6 红 1 蓝。' : '同一组红球分别搭配三个不同蓝球。'}</p></section>
      ${data && plan.recentWindow === 500 ? evaluationHtml(data.defaultEvaluation, model) : ''}`}`;
}
function historyHtml() {
  return `<section class="panel"><div class="row"><h2>推荐记录</h2><span class="muted">${state.runs.length} 条记录 · 本地与 GitHub 合并</span></div>${state.runs.length ? state.runs.map(r => `<details class="history"><summary><span><strong>第 ${escape(r.targetIssue)} 期</strong><span class="muted">${date(r.createdAt)}</span></span><span class="tag">${r.settlement ? '已结算' : '待开奖'}</span></summary>${r.predictions.map(card).join('')}${r.settlement ? `<div class="settlement">${r.settlement.betCount} 注 · 投入 ¥${r.settlement.investedAmount} · 固定奖金 ¥${r.settlement.simulatedPrizeAmount} · 最佳红球 ${r.settlement.bestRedHits} 个 · 蓝球${r.settlement.blueHit ? '命中' : '未命中'}<p class="small">${r.settlement.tierCounts.lucky ? '福运奖 ' + escape(r.settlement.tierCounts.lucky) + ' 注，' : ''}一等奖 ${r.settlement.tierCounts.first} 注，二等奖 ${r.settlement.tierCounts.second} 注；这两项浮动奖金未计入收益。</p></div>` : ''}</details>`).join('') : '<p class="empty muted">生成的方案会保存在这里，开奖后自动结算。</p>'}</section><section class="panel"><div class="row"><h2>近期开奖</h2><span class="muted">展示最近 50 期 / 完整数据 ${data?.draws.length || 0} 期</span></div>${(data?.draws || []).slice(0, 50).map(d => `<div class="draw-row"><span><strong>${d.issue}</strong><small>${d.date}</small></span><div class="number-row">${balls(d.redBalls)}${balls([d.blueBall], true)}</div></div>`).join('')}</section>`;
}
function backupHtml() {
  return `<section class="panel cloud-panel"><div class="row"><h2>GitHub 公开记录同步</h2><span class="tag">跨设备共享</span></div><p>推荐、研究报告和结算自动下载到当前浏览器；上传成功后，换手机或电脑打开网站即可读取。所有上传记录公开可见。</p><p class="cloud-status" data-cloud-status>${escape(cloudMessage)}</p><p class="small muted" id="authorization-status">${escape(authorizationLabel())}</p><form id="cloud-auth"><label>GitHub 上传授权<input id="github-token" type="password" autocomplete="off" spellcheck="false" placeholder="粘贴仅授权 wealth 仓库的令牌" required></label><div class="cloud-actions"><button class="primary" type="submit">记住此设备并同步</button><button type="button" data-sync ${syncing ? 'disabled' : ''}>立即同步</button><button type="button" id="clear-auth">清除此设备授权</button></div></form><details class="cloud-help"><summary>如何配置上传授权</summary><p>使用仓库所有者或有写入权限的 GitHub 账号，在 <a href="https://github.com/settings/personal-access-tokens/new?name=Wealth+SSQ+sync&amp;target_name=lingfenglxz&amp;contents=write" target="_blank" rel="noopener noreferrer">GitHub 创建 Fine-grained personal access token</a>。Repository access 选择 Only select repositories → wealth；Repository permissions 中 Contents 选择 Read and write，并设置到期时间。复制令牌到上面的输入框。</p><p>授权保存在此设备的当前浏览器，关闭标签页或重启浏览器后仍可自动上传。每个设备或不同浏览器分别配置；令牌到期或清除浏览器数据后需重新填写。共用这份浏览器配置文件的人也能使用授权；无痕窗口可能无法长期保存。令牌不会写入网站源码、公开记录或 JSON 备份。没有授权也能读取公开记录、生成并保存本地推荐；以后配置授权会补传。</p></details><p class="small muted"><a href="${archiveUrl}" target="_blank" rel="noopener noreferrer">查看仓库记录文件</a> · 新推荐与导入记录在授权有效时自动上传；离线记录在网络恢复后尝试补传。开奖后 Actions 每小时自动结算云端记录。</p></section><section class="panel"><h2>本地备份</h2><p>浏览器保留完整本地副本。上传前清理浏览器会丢失待上传记录，请先同步或导出。</p><div class="backup-grid"><article><h3>导出完整备份</h3><p class="muted">包含 ${state.runs.length} 次推荐、报告和结算；不包含 GitHub 授权。</p><button id="export">下载 JSON 备份</button></article><article><h3>导入并合并</h3><p class="muted">支持本网页、Android 应用及原服务器的双色球备份。相同记录自动合并，号码不同的方案保留各自记录。</p><label class="file-button">选择备份文件<input id="import" type="file" accept=".json,application/json" ${busy ? 'disabled' : ''}></label></article></div></section><section class="panel"><h2>自动更新状态</h2><p>开奖数据由 500 彩票网主查询，故障时自动回落到天吉、新浪等正式来源。新开奖须由两家不同号码来源确认，实际开奖日期核对通过后才发布。GitHub Actions 每小时检查一次，调度可能延迟。</p><dl><dt>当前期号</dt><dd>${escape(data?.latestIssue || '未加载')}</dd><dt>数据发布时间</dt><dd>${data ? new Date(data.publishedAt).toLocaleString('zh-CN') : '—'}</dd><dt>完整历史</dt><dd>${data?.draws.length || 0} 期</dd></dl><button id="refresh" ${busy ? 'disabled' : ''}>检查网站最新数据</button><p class="small muted">网页与 GitHub 直接同步，无需原后端服务器。</p>${sourceStatusHtml()}</section>`;
}
function render() {
  const latest = data?.draws[0];
  app.innerHTML = `<header><div class="brand"><span class="logo">W</span><span>Wealth <small>双色球研究</small></span></div><nav aria-label="主导航">${[['recommend', '推荐'], ['history', '记录与开奖'], ['backup', '数据备份']].map(([id, text]) => `<button data-page="${id}" class="${page === id ? 'active' : ''}">${text}</button>`).join('')}</nav><span class="desktop muted">自动开奖 · 本地计算</span></header><main><div class="title-row"><div><p class="eyebrow">DOUBLE COLOR BALL / RESEARCH</p><h1>${page === 'recommend' ? '下一期，从数据出发' : page === 'history' ? '把每次研究留下来' : '你的数据，由你保管'}</h1></div><button id="top-refresh" ${busy ? 'disabled' : ''}>更新数据 ↻</button></div>${message ? `<div class="notice" role="status">${escape(message)}</div>` : ''}${pendingIssue(sourceStatus, data) ? `<p class="notice">第 ${escape(pendingIssue(sourceStatus, data))} 期结果待确认，暂缓生成推荐。</p>` : ''}<p class="sync-summary small muted" data-cloud-status>${escape(cloudMessage)}</p><section class="latest panel"><div><span class="tag">最新开奖</span><h2>${latest ? `第 ${latest.issue} 期` : '正在加载开奖数据…'}</h2><span class="muted">${latest?.date || ''} · ${data?.draws.length || 0} 期历史</span></div>${latest ? `<div class="number-row">${balls(latest.redBalls)}<span class="separator">＋</span>${balls([latest.blueBall], true)}</div>` : ''}</section>${page === 'recommend' ? recommendationHtml() : page === 'history' ? historyHtml() : backupHtml()}<footer>双色球历史统计与模拟研究 · 量力而行，理性购彩</footer></main>`;
  app.querySelectorAll('[data-page]').forEach(button => button.onclick = () => { page = button.dataset.page; render(); });
  for (const id of ['refresh', 'top-refresh']) app.querySelector('#' + id)?.addEventListener('click', () => perform(async () => { await refresh(); await settle(); void syncRecords(true); message = `已检查，当前最新第 ${data.latestIssue} 期`; }));
  app.querySelector('#plan')?.addEventListener('change', event => {
    const form = new FormData(event.currentTarget);
    state.plan = planFor(form.get('modelVersion'), Number(form.get('recentWindow')));
    result = null;
    if (event.target.name === 'modelVersion') render();
  });
  app.querySelector('#plan')?.addEventListener('submit', event => {
    event.preventDefault();
    perform(async () => {
      validatePlan(state.plan);
      await refresh();
      assertDrawConfirmed(sourceStatus, data);
      const age = (Date.now() - new Date(data.draws[0].date + 'T21:15:00+08:00')) / 86400000;
      if (age > 5) throw new Error('开奖数据已超过 5 天未更新，请先检查 Actions 运行状态；休市期间请等待恢复开奖');
      const key = planKey(state.plan);
      const isDefault = state.plan.recentWindow === defaultPlan.recentWindow;
      const standard = isDefault && state.plan.modelVersion === defaultPlan.modelVersion;
      if (data.defaultEvaluation?.evaluationVersion !== defaultPlan.modelVersion) throw new Error('方案版本已更新，请刷新网站后重试');
      message = standard ? '正在读取最新方案' : '正在浏览器内计算，请保持页面打开'; render();
      const report = standard
        ? { ...data.defaultRecommendation, evaluation: data.defaultEvaluation }
        : await compute({ action: 'recommend', draws: data.draws, plan: state.plan, evaluation: isDefault ? data.defaultEvaluation : state.evaluations[key] });
      const bets = report.predictions.reduce((sum, p) => sum + combination(p.redBalls.length, 6) * p.blueBalls.length, 0);
      const shapeMatches = report.predictions.length === state.plan.singleCount + state.plan.compoundCount &&
        report.predictions.every(p => p.modelVersion === (state.plan.modelVersion === 'auto' ? 'ensemble_fusion' : state.plan.modelVersion) &&
          p.redBalls.length === 6 && p.blueBalls.length === state.plan.blueCount);
      if (!shapeMatches || bets !== 3 || report.analysis.latestIssue !== data.latestIssue) throw new Error('方案号码、预算或开奖期号异常，已停止保存');
      const id = `${key}|${state.plan.modelVersion}`;
      const run = { id, createdAt: Date.now(), targetIssue: report.analysis.targetIssue, sourceIssue: data.latestIssue, plan: { ...state.plan }, predictions: report.predictions, report };
      await commitState(current => ({ ...current, runs: mergeRuns(current.runs, [run]), evaluations: { [key]: report.evaluation } })); result = report;
      await settle(); message = `第 ${run.targetIssue} 期方案已保存；相同参数不重复记录`;
      void syncRecords(true);
    });
  });
  app.querySelector('#export')?.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = `wealth-ssq-${new Date().toISOString().slice(0, 10)}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  app.querySelector('#import')?.addEventListener('change', event => {
    const file = event.target.files[0]; if (!file) return;
    perform(async () => {
      if (file.size > 30 * 1024 * 1024) throw new Error('备份超过 30 MB，请检查文件');
      const backup = JSON.parse(await file.text());
      await commitState(current => withSettlements(mergeBackup(current, backup))); message = `备份已合并，共 ${state.runs.length} 次推荐`;
      void syncRecords(true);
    });
  });
  app.querySelector('#cloud-auth')?.addEventListener('submit', event => {
    event.preventDefault();
    const input = app.querySelector('#github-token');
    setAuthorization(input.value); input.value = '';
    void syncRecords(true);
  });
  app.querySelectorAll('[data-sync]').forEach(button => button.onclick = () => { void syncRecords(true); });
  app.querySelector('#clear-auth')?.addEventListener('click', () => {
    setAuthorization(''); cloudMessage = '已清除本设备上传授权；公开记录仍会自动下载'; updateCloudStatus();
  });
}
async function perform(action) {
  if (busy) return;
  busy = true; message = ''; render();
  try { await action(); } catch (error) { message = error.message; }
  finally { busy = false; render(); }
}
render();
await perform(async () => { state = await loadState(); await refresh(); await settle(); });
void syncRecords(true);
window.addEventListener('online', () => { void syncRecords(true); });
window.addEventListener('storage', event => {
  if (event.key !== authorizationStorageKey && event.key !== null) return;
  reloadAuthorization();
  cloudMessage = authorized() ? '已更新本设备上传授权，正在同步…' : '已清除本设备上传授权；公开记录仍会自动下载';
  updateCloudStatus();
  if (authorized()) void syncRecords(true);
});
window.addEventListener('focus', () => { void syncRecords(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) void syncRecords(); });
setInterval(() => { if (!document.hidden && navigator.onLine) void syncRecords(); }, 300000);
