'use strict';
/* 华风爱科可用性巡检
 *
 * 为什么需要：免费档只有 500 次/天、5 QPS，超额或超频都返回 403/429。
 * 一旦被限流，熔断会把华风摘掉，景区景观模式就退化成「山脚站 + 直减率」推算，
 * 山头实测那部分信息全部丢失。之前只能等用户刷新碰运气，现在改成主动巡检 +
 * 自动流量切换（failover/failback）。
 *
 * 巡检策略（额度友好）：
 *   - 华风当前「正常出数」时不发任何请求，直接跳过（healthy 快路径）；
 *   - 处于熔断或刚出现过失败时，每 40 分钟做一次「定位 + 实况」两跳探测（≈2 次额度）；
 *   - 当日额度剩余不足 40 次时不再探测，避免把额度吃光影响真正的业务请求；
 *   - 探测成功 → srcResult('huafeng', true) 立刻清零熔断，下一次 bundle 自动切回华风；
 *   - 探测失败 → 记一次失败，让熔断按指数退避继续冷却。
 *
 * 结果写 state.hfProbe，后台工具箱直接读，前端不用管。
 */

const C = require('../core');
const P = require('../providers');
const M = require('../mail');

/* 探测坐标：北京天安门。城市中心比景区点位更稳，且不占景区定位的缓存 */
const PROBE_LAT = 39.9042;
const PROBE_LON = 116.4074;
const MIN_QUOTA_LEFT = 40;
const COOL_SECONDS = 40 * 60;

function nowSec() { return Math.floor(Date.now() / 1000); }

function hfState() {
  const s = C.stateRead();
  return (s.src && s.src.huafeng) || { fail: 0, until: 0, probe: 0 };
}

async function probe(force) {
  const t0 = Date.now();
  const st = hfState();
  const cooling = (st.until || 0) > nowSec();
  const failing = (st.fail || 0) > 0;

  /* 后台把华风关掉了：巡检也一并停，别一边说「已停用」一边每 40 分钟花额度去探它 */
  if (!C.srcEnabled('huafeng')) {
    return { ok: 1, skipped: 'off', msg: '华风已在后台关闭，跳过巡检' };
  }

  if (!force && !cooling && !failing) {
    return { ok: 1, skipped: 'healthy', msg: '华风正常出数，无需探测' };
  }

  const s = C.stateRead();
  const used = (s.quota && s.quota.date === C.ymd()) ? (Number(s.quota.n) || 0) : 0;
  const left = C.CFG.huafeng.quota_day - used;
  if (!force && left < MIN_QUOTA_LEFT) {
    return { ok: 1, skipped: 'quota', msg: `今日额度仅剩 ${left} 次，暂停探测` };
  }

  let result = { t: nowSec(), ok: false, ms: 0, quotaLeft: Math.max(0, left) };
  try {
    const geo = await P.hfKeyByGeo(PROBE_LAT, PROBE_LON);
    if (!geo || !geo.key) {
      const lim = (C.stateRead().limits || {}).huafeng || {};
      result.msg = lim.status === 429
        ? '被限流（HTTP 429，QPS 超限，非额度问题）'
        : (lim.status === 403 ? '返回 403：' + (lim.msg || '无权限') : '定位接口无返回');
      result.status = lim.status || 0;
    } else {
      const n = await P.hfNow(geo.key);
      if (n && isFinite(Number(n.temp))) {
        result = Object.assign(result, {
          ok: true,
          key: geo.key,
          name: geo.name || '',
          temp: n.temp,
          text: n.text || '',
          obsTime: n.obsTime || '',
        });
      } else {
        result.msg = '实况接口无返回';
      }
    }
  } catch (e) {
    result.msg = String((e && e.message) || e).slice(0, 120);
  }

  result.ms = Date.now() - t0;
  C.srcResult('huafeng', result.ok);
  const s2 = C.stateRead();
  const used2 = (s2.quota && s2.quota.date === C.ymd()) ? (Number(s2.quota.n) || 0) : 0;
  result.quotaUsed = used2;
  result.quotaLeft = Math.max(0, C.CFG.huafeng.quota_day - used2);
  result.restored = result.ok;
  s2.hfProbe = result;
  C.stateWrite(s2);
  return Object.assign({ ok: 1 }, result, {
    msg: result.ok
      ? `华风可用，已恢复（${result.name || '探测点'} ${result.temp}℃，${result.ms}ms）`
      : `华风仍不可用：${result.msg || '未知'}（已冷却）`,
  });
}

/* 顺手看一眼 Open-Meteo 的额度：格点 589 个坐标一轮，按坐标计额度，
   免费档 1 万次/天，很容易被自己打光。额度耗尽时前端只有缓存可用，
   后台必须能一眼看出来，否则会误判成「代码坏了」。 */
async function omProbe() {
  const t0 = Date.now();
  const u = 'https://api.open-meteo.com/v1/forecast?latitude=39.9042&longitude=116.4074&current=temperature_2m&timezone=UTC';
  const r = await C.httpJsonRaw(u, 5000);
  let ok = false, msg = '';
  if (r.status === 200 && r.body && r.body.current) { ok = true; msg = '额度正常'; }
  else if (r.status === 429) {
    const why = String((r.body && (r.body.reason || r.body.error)) || '');
    msg = /Daily/i.test(why) ? '每日额度用尽（北京 08:00 重置）' : '分钟级限流，稍后自动恢复';
  } else if (r.status === 0) msg = '超时/网络不通';
  else msg = 'HTTP ' + r.status;
  const s = C.stateRead();
  s.omProbe = { t: nowSec(), ok, status: r.status, msg, ms: Date.now() - t0 };
  C.stateWrite(s);
  return s.omProbe;
}


/* ---------- 响应头体检 ----------
 * quotaSync 的准确性完全押在 x-ratelimit-remaining-day 上。
 * 平台哪天换网关/换 WAF 把这一头去掉，额度会悄悄退回「本地自己数」，
 * 功能不崩、精度退化、而且没有任何人会发现。所以这里按「最近有没有响应」判：
 *   近 6 小时内有响应，但最近一次带头已经超过 6 小时 → 判定头没了，发告警。
 * 告警一天最多一封，避免轰炸。 */
const HEADER_ALERT_GAP = 24 * 3600;
const HEADER_SILENT_SEC = 6 * 3600;

async function headerCheck() {
  /* 站点零流量的日子不会有响应样本，头丢了也发现不了。
   * 样本超过 24 小时没更新就主动发一次定位请求（成本 1 次额度），把样本唤活。 */
  const h0 = C.headerState();
  const t0 = nowSec();
  const lastAny = Math.max(Number(h0.lastSeen) || 0, Number(h0.lastMiss) || 0);
  if (lastAny && (t0 - lastAny) > 24 * 3600) {
    await P.hfKeyByGeo(39.9042, 116.4074).catch(() => null);
  }

  const h = C.headerState();
  const t = nowSec();
  const seen = Number(h.seen) || 0;
  const miss = Number(h.miss) || 0;
  const lastSeen = Number(h.lastSeen) || 0;
  const lastMiss = Number(h.lastMiss) || 0;

  const out = { t, seen, miss, lastSeen, lastMiss, ok: true };
  if (seen + miss === 0) return Object.assign(out, { msg: '还没有华风响应样本' });

  /* 最近 6 小时内有响应（有头或没头都算），但已经 6 小时没见到头 */
  const trafficRecent = Math.max(lastSeen, lastMiss) > t - HEADER_SILENT_SEC;
  const silent = !lastSeen || (t - lastSeen) > HEADER_SILENT_SEC;
  if (!trafficRecent || !silent) {
    return Object.assign(out, { msg: `响应头正常（见过 ${seen} 次 / 缺失 ${miss} 次）` });
  }

  out.ok = false;
  out.msg = `最近 6 小时华风响应没有带 x-ratelimit-remaining-day（见过 ${seen} / 缺失 ${miss}），额度已退回本地估算`;

  const st = C.stateRead();
  const last = Number(st.hfHeaderAlert || 0);
  if (t - last < HEADER_ALERT_GAP) {
    return Object.assign(out, { alerted: false, msg: out.msg + '（今日已告警过）' });
  }
  st.hfHeaderAlert = t;
  C.stateWrite(st);

  const html = `<div style="font:14px/1.7 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1d2a38;max-width:620px">
    <h2 style="font-size:17px;margin:0 0 10px">华风限流响应头不见了</h2>
    <p style="margin:0 0 10px">最近 6 小时内有华风请求，但回包都没有 <code>x-ratelimit-remaining-day</code>。</p>
    <table style="border-collapse:collapse;font-size:13px;margin:12px 0">
      <tr><td style="padding:4px 14px 4px 0;color:#5b6b7c">见过该头</td><td><b>${seen}</b> 次</td></tr>
      <tr><td style="padding:4px 14px 4px 0;color:#5b6b7c">缺失</td><td><b>${miss}</b> 次</td></tr>
      <tr><td style="padding:4px 14px 4px 0;color:#5b6b7c">最近一次见到</td><td>${lastSeen ? new Date(lastSeen * 1000).toLocaleString('zh-CN') : '从未'}</td></tr>
    </table>
    <p style="margin:0 0 10px">影响：额度校准失效，本地退回「自己数次数」，上限 ${C.CFG.huafeng.quota_day} 次/天。
    不会误判、不会锁死，但如果同一把 key 还被别处使用，本地数字会偏乐观。</p>
    <p style="margin:0;color:#5b6b7c;font-size:13px">处理：抓一次抓包确认新头名，改 <code>core.js</code> 里 <code>httpJsonRaw</code> 的解析即可。</p>
    ${M.btn((process.env.SITE_BASE || 'https://weather.mjjer.cn') + '/admin-tools', '打开后台')}
  </div>`;

  try {
    const mail = await M.mailgun({
      to: M.CFG().email,
      subject: '【天气站】华风响应的限流头疑似被移除',
      text: out.msg,
      html,
    });
    out.alerted = mail.ok;
    if (!mail.ok) out.msg += '；发信失败 ' + (mail.msg || mail.status);
  } catch (e) {
    out.alerted = false;
    out.msg += '；发信异常 ' + String((e && e.message) || e).slice(0, 80);
  }
  return out;
}

/* 调度器入口：只有冷却中/有失败残留才真正发请求 */
async function run() {
  const om = await omProbe().catch(() => null);
  const hc = await headerCheck().catch(() => null);
  const r = await probe(false);
  const omTxt = om ? `Open-Meteo：${om.ok ? '正常' : om.msg}` : '';
  const hcTxt = hc ? `响应头：${hc.msg}` : '';
  if (r.skipped) return `${r.msg}（跳过）· ${hcTxt} · ${omTxt}`;
  return `${r.msg} · ${hcTxt} · ${omTxt}`;
}

module.exports = { run, probe, hfState, omProbe, headerCheck, COOL_SECONDS };