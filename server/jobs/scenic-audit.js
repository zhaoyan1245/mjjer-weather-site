'use strict';
/* 景区数据体检（每天 04:10）：纯本地计算，不发外部请求。
   坐标越界、海拔可疑各数一遍，出现新增就发邮件。修复永远走人工确认，
   候选生成与写库都在 admin-tools 里点，不在这跑。 */
const A = require('../scenic-audit');
const U = require('../usage');
const M = require('../mail');

const SITE = (process.env.SITE_BASE || '').replace(/\/+$/, '');

module.exports = {
  name: 'scenic-audit',
  async run() {
    const r = A.audit();
    if (r.err) return { ok: false, msg: r.err };

    const newBad = r.newBad || [];
    const msg = `库内 ${r.total} 条：坐标越界 ${r.bad.length}（新增 ${newBad.length}）、`
      + `海拔可疑 ${r.elevSuspect.length}、人工校正 ${r.patched.length}`;

    if (r.first) return { ok: true, msg: msg + '；首次体检，已建基线（不发信）' };
    if (!newBad.length) return { ok: true, msg };
    if (!M.ready()) return { ok: true, msg: msg + '；发信未配置，只记录' };

    const c = U.cfg();
    if (c.enabled === false || !c.email) return { ok: true, msg: msg + '；未配置收件邮箱' };

    const rows = newBad.slice(0, 30).map((x) => `
      <tr>
        <td style="padding:8px 10px;border-bottom:1px solid #eef2f7">${M.esc(x.name)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eef2f7;color:#6b7a90">${M.esc(x.province)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eef2f7;font-variant-numeric:tabular-nums">${x.lon}, ${x.lat}</td>
      </tr>`).join('');

    const html = M.shell('景区坐标越界：新增 ' + newBad.length + ' 条', `
      <p style="margin:0 0 12px">今天体检发现 <b>${newBad.length}</b> 条景区坐标落在它自己声明的省份之外，这些点已自动拒绝出图（不会拿错坐标取天气），需要人工修。</p>
      <table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="color:#6b7a90;font-size:12px">
          <th style="text-align:left;padding:0 10px 6px">景区</th>
          <th style="text-align:left;padding:0 10px 6px">省份</th>
          <th style="text-align:left;padding:0 10px 6px">当前坐标</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="margin:12px 0 0;font-size:12px;color:#7d8899">只列前 30 条；全量在后台「景区数据」卡片里。</p>
      ${M.btn(SITE + '/admin-tools', '打开后台处理')}
    `);

    const mail = await M.mailgun({
      to: c.email,
      subject: '【' + (SITE.replace(/^https?:\/\//, '') || '天气站') + '】景区坐标越界新增 ' + newBad.length + ' 条',
      text: msg + '\n\n' + newBad.slice(0, 30).map((x) => `${x.name}（${x.province}）${x.lon},${x.lat}`).join('\n'),
      html,
    });
    if (!mail.ok) return { ok: false, msg: msg + '；发信失败 ' + (mail.msg || mail.status) };
    return { ok: true, msg: msg + '；已发告警邮件' };
  },
};