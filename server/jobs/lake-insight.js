'use strict';
/* 湖温周报：每周让豆包把账本读一遍，写一段人话总结
 *
 * 为什么不把账本原始数字直接丢给模型：
 *   209 个湖 × 每天一行，原始数据上千条，既费 token 又淹没有效信息。
 *   这里先在本地算出「分布 / 异常 / 趋势」三类聚合，只把结论性数字交给模型，
 *   模型负责的是「解释这些数字意味着什么」，不是替我们做统计。
 *
 * 产出落 /data/lake-insight.json，同时给后端接口 ?lakeinsight=1 读，
 * 路径固定、内容覆盖写，不需要数据库——这是一份周报，只有最新一份有意义。
 */

const fs = require('fs');
const path = require('path');
const C = require('../core');
const DB = require('../lakedb');
const BOOK = require('../lakebook');
const P = require('../providers');
const log = require('./log');

const FILE = () => path.join(C.CACHE_DIR, 'lake-insight.json');

function collect() {
  const lakes = DB.allLakes();
  const bands = { cold: 0, cool: 0, mild: 0, warm: 0, hot: 0 };
  const ice = { open: 0, edge: 0, likely: 0 };
  const freezing = [];
  const jumps = [];
  let noData = 0;
  let sumTw = 0;
  let nTw = 0;

  for (const l of lakes) {
    if (l.t_water == null) { noData++; continue; }
    const tw = Number(l.t_water);
    bands[BOOK.bandOf(tw)]++;
    sumTw += tw; nTw++;

    const rec = DB.recentDaily(l.id, 15);
    if (!rec.length) continue;
    let fdd = 0;
    for (const r of rec) if (r.t_min != null && Number(r.t_min) < 0) fdd += -Number(r.t_min);
    const ic = fdd >= 120 ? 'likely' : fdd >= 60 ? 'edge' : 'open';
    ice[ic]++;
    if (ic === 'likely' && freezing.length < 12) freezing.push(l.name);

    /* 单日变化 ≥2℃ 的记一笔：正常湖温一天不该动这么多，多半是数据源切换或极端天气 */
    for (let i = 1; i < rec.length; i++) {
      const a = rec[i - 1].t_water;
      const b = rec[i].t_water;
      if (a == null || b == null) continue;
      const d = Number(b) - Number(a);
      if (Math.abs(d) >= 2 && jumps.length < 10) jumps.push({ name: l.name, date: rec[i - 1].date, d: Math.round(d * 10) / 10 });
    }
  }

  const st = DB.overallStats();
  return {
    lakes: st.lakes, rows: st.rows, from: st.from, to: st.to,
    bands, ice, freezing, jumps, noData,
    avgWater: nTw ? Math.round((sumTw / nTw) * 10) / 10 : null,
    audit: BOOK.audit(),
  };
}

function factText(s) {
  const L = [];
  L.push(`账本覆盖：${s.lakes} 个湖泊/水体，${s.rows} 条日记录，区间 ${s.from || '-'} 至 ${s.to || '-'}。`);
  L.push(`当前水温分布：冰冷 ${s.bands.cold}、偏凉 ${s.bands.cool}、温和 ${s.bands.mild}、温暖 ${s.bands.warm}、炎热 ${s.bands.hot}，平均 ${s.avgWater}℃。`);
  L.push(`封冻判级：可能封冻 ${s.ice.likely}、临界 ${s.ice.edge}、未封冻 ${s.ice.open}。`);
  if (s.freezing.length) L.push(`可能封冻名单（共 ${s.ice.likely} 个，以下仅为前 ${s.freezing.length} 个）：${s.freezing.join('、')}。`);
  if (s.jumps.length) L.push(`单日水温变化 ≥2℃ 的记录：${s.jumps.map((j) => `${j.name} ${j.date} ${j.d > 0 ? '+' : ''}${j.d}℃`).join('；')}。`);
  if (s.audit.staleCount) L.push(`断档：${s.audit.staleCount} 个湖超过 3 天没更新，例如 ${s.audit.stale.slice(0, 5).map((x) => x.name).join('、')}。`);
  if (s.noData) L.push(`尚未建立水温的湖：${s.noData} 个。`);
  return L.join('\n');
}

async function run() {
  const s = collect();
  if (!s.rows) return '账本还没有数据，跳过分析';

  const sys = '你是湖泊水文与天气的分析师，为个人天气站的「湖温周报」写一段简短分析。'
    + '读者是普通游客和钓鱼爱好者，关心的是：现在去湖边是什么体感、哪些湖在结冰、接下来该注意什么。'
    + '严格要求：1) 只用给定数字，不要编造具体气温或事实；2) 不要用「海拔递推」「山脚站」这类山地口径，湖泊的数据来自湖面格点；'
    + '3) 语言平实，不堆形容词，不写「综上所述」；4) 不要自行比较各类占比谁高谁低，也不要推断「占比最高」这种结论，只引用给定数字；5) 输出 JSON。';

  const usr = '统计事实：\n' + factText(s)
    + '\n\n请输出 JSON：{"title":"不超过14字的标题","summary":"60到90字的总述","points":["2到4条要点，每条不超过40字"],"alerts":["0到2条提醒，没有就是空数组"]}';

  let out = null;
  try {
    out = await P.arkChat(sys, usr, 900, 0.4, true);
  } catch (e) {
    log.line('lake-insight', 'ARK 调用异常 ' + e.message);
  }

  let parsed = null;
  if (out) {
    try {
      const t = typeof out === 'string' ? out : (out.text || out.content || '');
      const m = String(t).match(/\{[\s\S]*\}/);
      if (m) parsed = JSON.parse(m[0]);
    } catch (e) { parsed = null; }
  }

  /* 模型不可用也要有产出：用本地聚合兜一份，页面不至于空着 */
  const doc = {
    at: new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' '),
    source: parsed ? 'ark' : 'local',
    title: parsed && parsed.title ? String(parsed.title).slice(0, 30) : '湖温账本概况',
    summary: parsed && parsed.summary ? String(parsed.summary) : factText(s).slice(0, 200),
    points: parsed && Array.isArray(parsed.points) ? parsed.points.slice(0, 4).map((x) => String(x).slice(0, 60)) : [],
    alerts: parsed && Array.isArray(parsed.alerts) ? parsed.alerts.slice(0, 2).map((x) => String(x).slice(0, 60)) : [],
    stats: s,
  };
  try {
    fs.writeFileSync(FILE(), JSON.stringify(doc, null, 1));
  } catch (e) {
    return 'ERR 写文件 ' + e.message;
  }
  return `source=${doc.source} lakes=${s.lakes} rows=${s.rows} title=${doc.title}`;
}

/* 给接口读最新一份 */
function latest() {
  try { return JSON.parse(fs.readFileSync(FILE(), 'utf8')); } catch (e) { return null; }
}

module.exports = { run, latest, collect };

if (require.main === module) {
  run().then((r) => { console.log(r); log.line('lake-insight', r); }).catch((e) => {
    console.error(e); log.line('lake-insight', 'ERR ' + e.message);
  });
}