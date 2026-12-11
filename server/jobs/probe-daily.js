'use strict';
/* 景区温度每日体检
 *
 * 为什么要有这个：验收方式一直是「随机抽一个景区，和天气 App 比一下」。
 * 这个方法本身没问题（黑盒对比性价比最高），但它系统性抽不到坏条件——
 * 源故障的那天、逆温的清晨、站点恰好就在山顶的那一档。
 * 之前三个 P0 里没有一个能靠抽查数字发现：
 *   · 景区 7 天图 500，被华风欠费掩盖，不欠费时才会触发；
 *   · 山顶站被限幅削 7℃，只在「站点与目标海拔差 <600m」这一档发作，抽到九华山就是准的；
 *   · 拼音入口 16℃ 偏差，要求人先拼音搜一次、再中文搜一次做对比。
 *
 * 所以每天固定跑一遍 scripts/probe-sites.js：它按「走哪条路」分层采样
 * （路线0 山顶站 / 路线0 半山站 / 精修无站 / 纯名录 / 城市主链路），
 * 而不是按名气挑几个。结果写进 jobs.log，后台能翻。
 * 正常只留一行摘要；超阈值才把明细摊开。
 */

const { execFile } = require('child_process');
const path = require('path');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'probe-sites.js');
const THRESH = 2.0;
const TIMEOUT = 150000;

function run() {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, '--json'], { timeout: TIMEOUT, maxBuffer: 8 << 20 }, (err, stdout) => {
      if (err) return resolve(`探针执行失败：${String(err.message || err).slice(0, 120)}`);
      let j = null;
      try { j = JSON.parse(String(stdout)); } catch (e) { return resolve('探针输出不是合法 JSON'); }
      const recs = (j.recs || []).filter((r) => r && r.ok);
      if (!recs.length) return resolve('没有一个采样点拿到数据（上游全挂？）');

      const withRef = recs.filter((r) => r.diff != null && isFinite(r.diff));
      const bad = withRef.filter((r) => Math.abs(r.diff) > THRESH);
      /* 只数 degraded（主链路整体不可用）。partial 是「某个源缺席」，
         华风配额耗尽后每个点都会带 partial，天天报等于没报。 */
      const down = recs.filter((r) => r.degraded);
      const worst = withRef.slice().sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))[0];

      const head = `采样 ${recs.length} 点，有真值 ${withRef.length} 点，超 ±${THRESH}℃ ${bad.length} 点`;
      const wtxt = worst ? `，最大 ${worst.name} ${worst.diff > 0 ? '+' : ''}${worst.diff}℃` : '';
      const dtxt = down.length ? `，降级 ${down.length} 点` : '';
      if (!bad.length) return resolve(`${head}${wtxt}${dtxt}`);

      const detail = bad
        .map((r) => `${r.name} ${r.diff > 0 ? '+' : ''}${r.diff}℃（${r.source || '-'} / ${r.elevMode || '-'}）`)
        .join('；');
      return resolve(`${head}${wtxt}${dtxt} — ${detail}`);
    });
  });
}

module.exports = { run, THRESH };
