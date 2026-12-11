'use strict';
/* 景区海拔自动修复（每周日 03:40）
   —— 全量按 DEM 重算山顶海拔，把「安全档」自动落库，其余留候选，跑完发一封周报。

   口径（为什么只自动改这些）：
   · 位移 ≤5km：网格中心就在这座山上，采到的峰是同一座山的山顶，不是邻山；
   · 涨幅 30~1200m：低于 30m 是噪声（改不改对气温没影响），高于 1200m 多半采到别的高山；
   · 原海拔 <300m：这本来就是「山脚值」的画像，改成山顶是纠错而不是猜。
   不满足的一律不写库，只进 peaks-all.json 候选，等人在 admin-tools 里勾。

   坐标一律不动：景区入口的经纬度才对应「我到了这里」，山脚/山顶的差异用海拔表达。
   通知：发到 usage 里配置的告警邮箱，周报含自动修了多少、还剩多少可疑、多少待人工。 */
const fs = require('fs');
const path = require('path');
const A = require('../scenic-audit');
const C = require('../core');
const U = require('../usage');
const M = require('../mail');

const OUT = () => path.join(C.CFG.dataDir, 'peaks-all.json');
const SITE = (process.env.SITE_BASE || '').replace(/\/+$/, '');

/* 自动应用闸门：只改「一眼能确认是山脚值」的 */
const AUTO = { maxMoveKm: 5, minGain: 30, maxGain: 1200, maxOldElev: 300 };

module.exports = {
  name: 'scenic-peaks',
  async run() {
    const a = A.audit();
    if (a.err) return { ok: false, msg: a.err };
    const suspect = (a.elevSuspect || []).length;
    if (!suspect) return { ok: true, msg: '海拔无疑似项，跳过' };

    /* 分段跑，避免长时间占用；SRTM 限速 1 req/s */
    const all = [];
    let offset = 0;
    const PAGE = 60;
    while (offset < suspect) {
      let seg = [];
      try {
        seg = await A.peaks({ limit: PAGE, offset, levels: '', all: 1 });
      } catch (e) {
        return { ok: false, msg: '找峰失败: ' + e.message + '（已出 ' + all.length + ' 条）' };
      }
      const done = seg.filter((x) => !x.err);
      /* SRTM 免费额度每天 1000 次，超了整片 400 —— 失败率过半就收手，别把额度耗在重试上 */
      if (seg.length >= 10 && done.length / seg.length < 0.5) {
        return { ok: false, msg: `DEM 限流（本批 ${seg.length} 条只成功 ${done.length} 条），下周再跑` };
      }
      if (!done.length) break;
      all.push(...done);
      offset += seg.length;
      if (seg.length < PAGE) break;
    }

    /* 涨不动（≤20m）= DEM 也认为它就是低海拔，记进「已核实」，以后体检不再报它 */
    const flat = all.filter((x) => !isFinite(x.gain) || x.gain <= 20);
    if (flat.length) {
      try {
        A.markVerified(flat.map((x) => ({
          name: x.name, province: x.province, elev: (x.old && x.old.elev) || 0, peak: (x.next && x.next.elev) || 0,
        })));
      } catch (e) { /* 白名单写失败不影响主流程 */ }
    }

    const clean = all.filter((x) => isFinite(x.gain) && x.gain > 20);
    try {
      fs.writeFileSync(OUT(), JSON.stringify(clean));
    } catch (e) {
      return { ok: false, msg: '写 peaks-all.json 失败: ' + e.message };
    }

    /* 安全档自动落库 */
    const auto = clean.filter((x) => x.moveKm <= AUTO.maxMoveKm
      && x.gain >= AUTO.minGain && x.gain <= AUTO.maxGain
      && (Number(x.old && x.old.elev) || 0) < AUTO.maxOldElev);
    let applied = [];
    if (auto.length) {
      const items = auto.map((x) => ({
        name: x.name, province: x.province || '', lat: x.old.lat, lon: x.old.lon, elev: x.next.elev,
        note: `周任务自动修：DEM 取峰 ${x.next.elev}m（原 ${x.old.elev}m，位移 ${x.moveKm}km）`,
      }));
      try {
        const r = A.apply(items);
        applied = r.done || [];
      } catch (e) {
        return { ok: false, msg: '自动写库失败: ' + e.message };
      }
    }

    const after = A.audit();
    const low = clean.filter((x) => x.risk === 'low').length;
    const mid = clean.filter((x) => x.risk === 'mid').length;
    const high = clean.length - low - mid;
    const manual = clean.length - applied.length;

    const head = `自动修 ${applied.length} 条；候选 ${clean.length} 条（≤4km ${low} / 4~8km ${mid} / >8km ${high}）；`
      + `新核实低海拔 ${flat.length} 条；剩余海拔可疑 ${(after.elevSuspect || []).length} 条`;

    /* 周报：自动修了东西，或者有新候选才发，别每周刷空信 */
    const cfg = U.cfg();
    const can = M.ready() && cfg.enabled !== false && cfg.email;
    if (!can || (!applied.length && !manual)) {
      return { ok: true, msg: head + (can ? '' : '；发信未配置或未开启，只记录') };
    }

    const rows = applied.slice(0, 40).map((n) => {
      const x = auto.find((y) => y.name === n);
      return `<tr>
        <td style="padding:7px 9px;border-bottom:1px solid #eef2f7">${M.esc(n)}</td>
        <td style="padding:7px 9px;border-bottom:1px solid #eef2f7;color:#6b7a90">${M.esc(x ? x.province : '')}</td>
        <td style="padding:7px 9px;border-bottom:1px solid #eef2f7;font-variant-numeric:tabular-nums">${x ? x.old.elev + ' → ' + x.next.elev + ' m' : ''}</td>
        <td style="padding:7px 9px;border-bottom:1px solid #eef2f7;color:#6b7a90">${x ? x.moveKm + ' km' : ''}</td>
      </tr>`;
    }).join('');

    const html = M.shell('景区海拔周报：自动修正 ' + applied.length + ' 条', `
      <p style="margin:0 0 12px">本周按 DEM 重算了 <b>${clean.length}</b> 条候选，其中 <b>${applied.length}</b> 条落在安全档（位移 ≤${AUTO.maxMoveKm}km、涨幅 ${AUTO.minGain}~${AUTO.maxGain}m），已自动写库；坐标保持不变，只改海拔。</p>
      ${rows ? `<table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead><tr style="color:#6b7a90;font-size:12px">
          <th style="text-align:left;padding:0 9px 6px">景区</th>
          <th style="text-align:left;padding:0 9px 6px">省份</th>
          <th style="text-align:left;padding:0 9px 6px">海拔</th>
          <th style="text-align:left;padding:0 9px 6px">峰值位移</th>
        </tr></thead><tbody>${rows}</tbody></table>` : '<p style="margin:0">本周没有可自动修的条目。</p>'}
      <p style="margin:16px 0 0;font-size:13px;color:#2b3a4d">
        还需人工确认 <b>${manual}</b> 条（位移大、涨幅异常或原地形不明），
        剩余海拔可疑 <b>${(after.elevSuspect || []).length}</b> 条。
      </p>
      <p style="margin:8px 0 0;font-size:13px;color:#2b3a4d">
        另有 <b>${flat.length}</b> 条经 DEM 复核确认就是低海拔（名字带「山」但实为低丘/平地景区），
        已记入「已核实」清单，以后不再进可疑列表。
      </p>
      <p style="margin:8px 0 0;font-size:12px;color:#7d8899">自动档只改「位移 ≤${AUTO.maxMoveKm}km + 涨幅 ${AUTO.minGain}~${AUTO.maxGain}m + 原海拔 <${AUTO.maxOldElev}m」，其余一律不动——宁可漏改，不能把错换成「看着像对」。</p>
      ${M.btn(SITE + '/admin-tools', '打开后台看候选')}
    `);

    const mail = await M.mailgun({
      to: cfg.email,
      subject: '【' + (SITE.replace(/^https?:\/\//, '') || '天气站') + '】景区海拔周报：自动修 ' + applied.length + ' 条',
      text: head + '\n\n' + applied.slice(0, 40).map((n) => n).join('\n'),
      html,
    });
    if (!mail.ok) return { ok: false, msg: head + '；发信失败 ' + (mail.msg || mail.status) };
    return { ok: true, msg: head + '；已发周报' };
  },
};