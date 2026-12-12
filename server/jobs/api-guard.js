'use strict';
/* API 用量守门：每小时看一次各源当月用量，过阈值就发一封告警邮件
   - 同一个源、同一个自然月只发一次（标记落在 api-quota.json 的 sent 里，后台可清）
   - 邮件地址与阈值都能在 admin-tools 里改，代码里只留预埋值
*/
const U = require('../usage');
const M = require('../mail');
const C = require('../core');

/* 后台链接前缀：取部署者配的 SITE_BASE，没配就不带域名，只给相对路径提示 */
const SITE = (process.env.SITE_BASE || '').replace(/\/+$/, '');

const TIP = {
  qweather: '和风天气打满后会整站降级到备用源，页面会出现「备用源」角标',
  huafeng: '华风打满后景区页会退到区县站，山头数据会缺',
  uapi: 'UApiPro 是 IP 定位高精度的最后一环，积分见底只会退回市一级，不影响主天气',
  openmeteo: 'Open-Meteo 打满会影响逐小时曲线与格点图',
  mapbox: 'Mapbox 打满会切到高德底图，样式会变但能看',
};

function fmt(n) {
  if (n == null) return '—';
  return Number(n).toLocaleString('zh-CN');
}

module.exports = {
  name: 'api-guard',
  async run() {
    let rep;
    try { rep = U.report(); } catch (e) { return { ok: false, msg: '用量读取失败: ' + e.message }; }

    const c = U.cfg();
    if (c.enabled === false) return { ok: true, msg: '告警已关闭' };
    if (!c.email || !M.ready()) return { ok: true, msg: '未配置收件邮箱或发信服务不可用' };

    const th = Number(c.threshold) || 85;
    const month = rep.month;
    const hot = [];

    for (const s of rep.list) {
      if (!s.quota) continue;
      /* 后台已关掉的源不再告警：关掉就是为了不再用它，还发「额度快满」纯属噪音 */
      if (!C.srcEnabled(s.key)) continue;
      const pct = s.pct || 0;
      const overAbs = s.left != null && s.quota > 0 && s.left <= Math.max(5, Math.round(s.quota * 0.05));
      if (pct < th && !overAbs) continue;
      const key = s.key + ':' + month;
      if (c.sent && c.sent[key]) continue;
      hot.push({ ...s, key });
    }

    if (!hot.length) {
      const worst = rep.list.filter((s) => s.quota).sort((a, b) => (b.pct || 0) - (a.pct || 0))[0];
      return { ok: true, msg: '用量正常' + (worst ? `（最高 ${worst.label} ${worst.pct}%）` : '') };
    }

    const rows = hot.map((s) => `
      <tr>
        <td style="padding:9px 10px;border-bottom:1px solid #eef2f7">${M.esc(s.label)}</td>
        <td style="padding:9px 10px;border-bottom:1px solid #eef2f7;text-align:right;font-variant-numeric:tabular-nums">${fmt(s.month)}</td>
        <td style="padding:9px 10px;border-bottom:1px solid #eef2f7;text-align:right;font-variant-numeric:tabular-nums">${fmt(s.quota)}</td>
        <td style="padding:9px 10px;border-bottom:1px solid #eef2f7;text-align:right;color:${s.pct >= 95 ? '#c0392b' : '#b9770e'};font-weight:600">${s.pct}%${s.precise ? '' : ' *'}</td>
      </tr>`).join('');

    const title = 'API 用量告警：' + hot.map((s) => s.label).join('、');
    const html = M.shell(title, `
      <p style="margin:0 0 14px">以下 API 源的月度用量已过 <b>${th}%</b> 预警线（${month}）：</p>
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead>
          <tr style="color:#6b7a90;font-size:12px">
            <th style="text-align:left;padding:0 10px 6px">来源</th>
            <th style="text-align:right;padding:0 10px 6px">本月已用</th>
            <th style="text-align:right;padding:0 10px 6px">配额</th>
            <th style="text-align:right;padding:0 10px 6px">占比</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="margin:14px 0 0;font-size:12px;color:#7d8899">* 号表示该源没有官方查额接口，是按本地调用次数估算的。</p>
      <p style="margin:10px 0 0;font-size:13px;color:#44536b">${M.esc((TIP[hot[0].key.split(':')[0]] || '打满后会自动降级到备用源，页面不会白屏。'))}</p>
      ${M.btn(SITE + '/admin-tools', '打开后台看用量')}
      <p style="margin:6px 0 0;font-size:12px;color:#8a97a8">同一个月内每个源只提醒一次；改邮箱、改阈值都在后台「API 用量」卡片里。</p>
    `);

    const r = await M.mailgun({
      to: c.email,
      subject: '【' + (SITE.replace(/^https?:\/\//, '') || '天气站') + '】' + title,
      text: '以下 API 源本月用量已超过 ' + th + '%：\n' + hot.map((s) => `${s.label}：已用 ${s.month} / 配额 ${s.quota}（${s.pct}%）`).join('\n') + '\n\n后台：' + SITE + '/admin-tools',
      html,
    });

    if (!r.ok) {
      console.log('[api-guard] 发信失败 ' + (r.msg || r.status));
      return { ok: false, msg: '发信失败：' + (r.msg || r.status) };
    }

    c.sent = c.sent || {};
    hot.forEach((s) => { c.sent[s.key] = Date.now(); });
    U.saveCfg(c);
    console.log('[api-guard] 已告警 ' + hot.map((s) => s.key).join(','));
    return { ok: true, msg: '已发送告警邮件：' + hot.map((s) => s.label).join('、') };
  },
};