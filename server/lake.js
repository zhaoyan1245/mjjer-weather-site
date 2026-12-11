'use strict';
/* 湖泊观景：镜面倒影 / 湖雾 / 晚霞 / 水面日出
 *
 * 为什么单独一个文件：这套指标只对「主体是一整片水面」的景区生效，
 * 和山地、丘陵、平原没有一项共用；混在 scenic.js 里只会让那边继续长胖。
 *
 * 数据全部来自和风 24 小时逐时（qwHourlyRich）：
 *   temp 气温 ℃、hum 相对湿度 %、wind 蒲福风级 0~12、prec 降水量、pop 降水概率、cloud 云量
 *
 * 刻意没做的两件事：
 *   1. 水温滞后——没有湖面水温数据，用气温去猜水温，猜出来的只是气温的移动平均，
 *      不如老老实实说「以下都是气温」；
 *   2. 能见度——数据源不给，雾用露点差反算，不假装知道几米。
 */

/* 露点（Magnus），湿度越高越接近气温，d→0 就是饱和出雾的临界 */
function dew(t, rh) {
  const a = 17.625, b = 243.04;
  const T = Number(t), R = Math.max(1, Math.min(100, Number(rh) || 60));
  const g = Math.log(R / 100) + (a * T) / (b + T);
  return (b * g) / (a - g);
}

function pad2(v) { return (v < 10 ? '0' : '') + v; }

/* 'HH:MM' 平移若干分钟，跨零点回绕 */
function shift(hhmm, min) {
  const p = String(hhmm || '').split(':');
  if (p.length < 2) return '';
  let m = (Number(p[0]) * 60 + Number(p[1]) + min) % 1440;
  if (m < 0) m += 1440;
  return pad2(Math.floor(m / 60)) + ':' + pad2(m % 60);
}

/* 取最接近某个时刻的逐时点 */
function at(hrs, hhmm) {
  if (!hrs || !hrs.length) return null;
  const p = String(hhmm || '').split(':');
  if (p.length < 2) return hrs[0];
  const target = Number(p[0]) * 60 + Number(p[1]);
  let best = hrs[0], bd = 1e9;
  for (const h of hrs) {
    const d = Math.abs(Number(h.hour) * 60 + Number(String(h.time || '0:0').slice(3, 5)) - target);
    if (d < bd) { bd = d; best = h; }
  }
  return best;
}

/* 水面平静度：风级是唯一硬条件，降水把水面打碎。
   3 级（3.4~5.4 m/s）起波纹，倒影开始糊；4 级就只剩轮廓了。 */
function calmScore(h) {
  if (!h) return 0;
  const w = Number(h.wind) || 0;
  let s = w <= 1 ? 100 : w <= 2 ? 88 : w <= 3 ? 62 : w <= 4 ? 32 : 10;
  if (h.prec > 0) s *= 0.4;
  else if (h.pop > 60) s -= 15;
  return Math.max(4, Math.min(100, Math.round(s)));
}

/* 镜面倒影：两个窗口——日出后一小时、日落前一小时，水面通常最静 */
function mirrorOf(hrs, sunObj) {
  const a = calmScore(at(hrs, shift(sunObj.rise, 60)));
  const b = calmScore(at(hrs, shift(sunObj.set, -60)));
  const win = a >= b ? 'morning' : 'evening';
  return { p: Math.max(a, b), win };
}

/* 湖雾：优先读能见度（Open-Meteo 的 visibility 是模式直接算出来的），
   没有能见度时才退回露点差反算。
   两种口径的 note 不一样：能见度给「最低 x km」，露点给「露点差」——
   不把估算包装成观测。 */
function mistOf(hrs) {
  let best = 0, bestH = null, byVis = false;
  for (const h of hrs || []) {
    const hh = Number(h.hour);
    if (!(hh >= 4 && hh <= 9)) continue;
    let s;
    if (h.vis != null && h.vis > 0) {
      /* 能见度分档：500m 以下浓雾、1km 雾、2km 轻雾、5km 以上通透 */
      s = h.vis <= 500 ? 92 : h.vis <= 1000 ? 78 : h.vis <= 2000 ? 55 : h.vis <= 5000 ? 26 : 8;
      if (s > best) { best = s; bestH = h; byVis = true; }
      continue;
    }
    const d = Number(h.temp) - dew(h.temp, h.hum);
    s = d <= 0.5 ? 42 : d <= 1.5 ? 33 : d <= 2.5 ? 22 : d <= 4 ? 10 : 2;
    const w = Number(h.wind) || 0;
    if (w >= 1 && w <= 3) s += 16;        /* 微风把水汽抬起来，又不至于吹散 */
    else if (w >= 5) s -= 14;             /* 风大就混合掉了 */
    if (Number(h.cloud) < 40) s += 10;    /* 晴夜辐射冷却才够狠 */
    if (h.prec > 0) s += 6;               /* 雨后第二天的湖最容易起雾 */
    if (s > best) { best = s; bestH = h; byVis = false; }
  }
  return {
    p: Math.max(2, Math.min(92, Math.round(best))),
    at: bestH ? bestH.time : '',
    vis: byVis && bestH ? bestH.vis : null,
    byVis,
  };
}

/* 晚霞：日落前 45 分钟的云量，30~60 最出片——太晴烧不起来，太厚直接压死 */
function glowOf(hrs, sunObj) {
  const h = at(hrs, shift(sunObj.set, -45));
  if (!h) return 0;
  const c = Number(h.cloud) || 0;
  let s;
  if (c < 20) s = 26 + c;
  else if (c <= 70) s = 90 - Math.abs(45 - c) * 0.45;
  else s = 48 - (c - 70) * 1.2;
  if (h.prec > 0) s *= 0.45;
  else if (h.pop > 70) s -= 12;
  return Math.max(5, Math.min(95, Math.round(s)));
}

/* 水面日出：和山地同一套算法，但湖面海拔低于山顶，云量影响更直接 */
function sunViewOf(hrs, sunObj) {
  const hr = at(hrs, sunObj.rise);
  if (!hr) return 0;
  let v = 100 - Number(hr.cloud) * 0.85 - Number(hr.pop) * 0.35 - (Number(hr.hum) >= 95 ? 15 : 0);
  if (/雾|霾/u.test(String(hr.text || ''))) v -= 25;
  return Math.max(5, Math.min(96, Math.round(v)));
}

function levelOf(v) {
  if (v >= 80) return '极佳';
  if (v >= 65) return '不错';
  if (v >= 50) return '一般';
  if (v >= 35) return '较差';
  return '不宜';
}

/* 主入口：返回和山地完全相同的结构（items / score / level），
   前端那套通用渲染不用改，指标换掉就行 */
function landscape(hrs, sunObj, elev) {
  if (!hrs || !hrs.length || !sunObj) return { items: [], score: 0, level: '--' };

  const mirror = mirrorOf(hrs, sunObj);
  const mist = mistOf(hrs);
  const glow = glowOf(hrs, sunObj);
  const sunV = sunViewOf(hrs, sunObj);

  let popSum = 0;
  for (const h of hrs) popSum += Number(h.pop) || 0;
  const popAvg = hrs.length ? popSum / hrs.length : 0;
  const rain = Math.max(0, Math.min(100, Math.round(100 - popAvg * 1.05)));

  const items = [
    {
      key: 'mirror', label: '镜面倒影', p: mirror.p,
      note: mirror.win === 'morning' ? '清晨风最小时水面最静' : '黄昏风小时水面最静',
    },
    {
      key: 'mist', label: '湖雾', p: mist.p,
      note: mist.byVis && mist.vis != null
        ? `最低能见度约 ${(mist.vis / 1000).toFixed(1)} km（${mist.at}）`
        : (mist.p >= 45 ? `约 ${mist.at} 起雾，远景会糊，近岸出片` : '露点差大，湖面难起雾'),
    },
    {
      key: 'glow', label: '晚霞', p: glow,
      note: glow >= 70 ? '日落时段云量合适，容易烧云' : '云量不合适，不一定有霞',
    },
    {
      key: 'sunrise', label: '水面日出', p: sunV,
      note: `日出 ${sunObj.rise}，湖面比山顶更早见到光`,
    },
    /* 这一项是「不下雨的概率」，和山地的 rain（真降雨概率）方向相反，
       所以不能也叫「降雨」，否则 88 会被读成「88% 要下雨」 */
    { key: 'rain', label: '无雨', p: rain, note: `未来 24 小时平均降水概率约 ${Math.round(popAvg)}%` },
  ];

  const idx = 0.28 * mirror.p + 0.20 * mist.p + 0.16 * glow + 0.12 * sunV + 0.24 * rain;
  const score = Math.max(0, Math.min(100, Math.round(idx)));
  return { items, score, level: levelOf(score) };
}

/* 游船安全：不进总分，单独给一条硬提示。
 * 判据用阵风（gust），拿不到阵风才退回平均风——
 * 停不停航看的是瞬时最大风，平均风 3 级、阵风 7 级那天照样封湖。
 * 阈值按内陆湖常见码头口径上移一档：阵风 5 级起白浪，6 级颠簸，7 级停航。 */
function boat(hrs) {
  if (!hrs || !hrs.length) return null;
  let mx = 0, worst = null, hasGust = false;
  for (const h of hrs) {
    const g = h.gust != null ? h.gust : h.wind;
    if (h.gust != null) hasGust = true;
    if (Number(g) > mx) { mx = Number(g); worst = h; }
  }
  const at_ = worst ? worst.time : '';
  const kmh = worst && worst.gustKmh != null ? worst.gustKmh : null;
  const unit = hasGust ? '阵风 ' : '';
  const tail = kmh ? '（' + kmh + ' km/h）' : '';
  if (mx >= 7) return { ok: false, level: 'stop', maxWind: mx, kmh, at: at_, note: unit + mx + ' 级' + tail + '，游船通常停航' };
  if (mx >= 6) return { ok: false, level: 'risky', maxWind: mx, kmh, at: at_, note: unit + mx + ' 级' + tail + '，小船颠簸，留意码头通知' };
  if (mx >= 5) return { ok: true, level: 'care', maxWind: mx, kmh, at: at_, note: unit + mx + ' 级' + tail + '，湖面起白浪，坐船尚可' };
  return { ok: true, level: 'good', maxWind: mx, kmh, at: at_, note: '风力不大，湖面平稳' };
}

/* AI 结论：湖泊自己一套提示词和兜底文案。
 *
 * 为什么要单独写：山地那套 prompt 里写死了「登山观景顾问」「值得上山」
 * 「别上山」「山顶温度低，注意保暖防风」，套到湖上会说出「山上别用伞」这类话。
 * 湖泊的提醒应该是防风、防晒、游船看码头通知、清晨凉。
 *
 * forbid 是给 scenic.js 的校验用的：生成结果里一旦出现山地词，直接判不合格，
 * 走兜底文案，不让它上线。 */
function aiSpec(ctx, sun, land, now, extra) {
  const p = {};
  for (const it of land.items || []) p[it.key] = it.p;
  const w = (extra && extra.water) || null;
  const b = (extra && extra.boat) || null;

  const sys = '你是湖泊出片顾问，说话像常年在湖边拍照的人。用两句话回答：'
    + '第一句直接给结论——湖景分 65 以上说“值得去”，50 到 64 说“可以碰碰运气”，50 以下说“不太建议专程跑一趟”；'
    + '第二句挑一个最突出的项（镜面倒影、湖雾、晚霞、水面日出里概率最高的那个）说它的情况，再补一句跟水有关的提醒：'
    + '防风、防晒、游船先看码头通知、清晨岸边凉。'
    + '不超过 80 个汉字，口语，不用术语。'
    + '这是湖不是山：禁止出现“上山、山顶、登山、上顶、台阶、云海、雾凇、海拔、失温”这些山地说法。'
    + '禁止：概率模型、置信度、数据源、融合、校准、指数。'
    + '数字只能引用给你的数值。降水只能说“降水概率”或“下雨概率”。'
    + '概率高于 55% 的项不要用“难见/看不到/无缘”描述；低于 30% 的项不要正面推荐。'
    + '只输出两句话，不要 JSON，不要分点。';

  const usr = `湖景分 ${land.score}（${land.level}）。${ctx.scenic}（湖区高程 ${ctx.elev} 米），当前 ${now.temp}℃，${now.text || '天气不明'}。`
    + `今天日出 ${sun.rise}、日落 ${sun.set}，傍晚金色时刻 ${sun.gSet[0]}–${sun.gSet[1]}。`
    + `镜面倒影 ${p.mirror}%，湖雾 ${p.mist}%，晚霞 ${p.glow}%，水面日出 ${p.sunrise}%，全天无雨概率 ${p.rain}%。`
    + (w ? `湖面水温约 ${w.est}℃（${w.approx ? '按近几天均温粗估' : `按过去 ${w.days} 天均温估算`}，仅供参考）。` : '')
    + (w && w.ice !== 'open' ? `积寒 ${w.fdd}℃，湖面${w.ice === 'likely' ? '可能已封冻' : '边缘可能结薄冰'}。` : '')
    + (b ? `全天阵风最大 ${b.maxWind} 级，出现在 ${b.at}。` : '');

  return {
    sys,
    usr,
    /* 输出校验：出现任何一个山地词就判不合格 */
    forbid: /上山|山顶|上顶|登山|台阶|云海|雾凇|海拔|失温/u,
    /* 兜底文案：LLM 挂了或不合格时用它，同样是湖泊口径 */
    fallback() {
      const verdict = land.score >= 65 ? '值得去' : land.score >= 50 ? '可以碰碰运气' : '不太建议专程跑一趟';
      const parts = [];
      if (p.mirror >= 70) parts.push('水面平静，倒影条件好');
      else if (p.glow >= 65) parts.push('傍晚云量合适，容易出霞');
      else if (p.mist >= 55) parts.push('清晨可能起雾');
      else parts.push('湖面风不大');
      parts.push(`降水概率约 ${Math.round(100 - p.rain)}%`);
      let tail = '湖边比城区凉，带件外套。';
      if (w && w.band === 'cold') tail = '水温很低，别下水，岸边注意结冰。';
      else if (b && !b.ok) tail = '风大，游船可能停航，先问码头。';
      else if (w && w.ice === 'likely') tail = '湖面可能已封冻，别踩冰面。';
      return `湖景 ${land.score} 分，${verdict}。日出 ${sun.rise}、日落 ${sun.set}，${parts.join('、')}。${tail}`;
    },
  };
}

module.exports = { landscape, boat, aiSpec, dew, mirrorOf, mistOf, glowOf, shift, calmScore };