'use strict';
/* 中国天气网景区站巡检
 *
 * 为什么需要：景区模式里「山头实测」这一层，数据来自中国天气网的
 * d1.weather.com.cn/sk_2d/{站号}.html —— 网页内部接口，不是官方 API，
 * 没有 key、没有配额、也没有任何稳定性承诺。站号写死在 scenic.js 的 TABLE 里，
 * 一旦某个站号被下架或改了返回格式，页面会静默退化成「按海拔推算」，
 * 用户看到的只是一个不同的数字，没人会发现源头已经断了。
 *
 * 判定三件事（任一不过就算这个站不可用）：
 *   1. 能拿到响应，且能从 `var dataSK={...}` 里抠出对象、带 temp；
 *   2. 气压 qy 能反算海拔（44330 米制压高公式），且落在目标海拔 ±300m 内；
 *   3. 反算海拔 > 300m —— 低于这个数的说明抓到的是山下城区站（九华山踩过坑）。
 *
 * 成本：全部站点一轮 5~6 个 GET，接口无配额，30 分钟一次对站点毫无压力。
 * 结果写 state.cnProbe，后台工具箱直接读。
 */

const C = require('../core');
const P = require('../providers');
const S = require('../scenic');

const PEAK_BAND = 250;      /* 与峰顶差 250m 内：可以直接当作该峰的实测 */
const BASE_DOWN = 900;      /* 山腰站最低可以低于峰顶 900m，再低就没参考价值了 */
const BASE_UP = 200;        /* 也不允许高出峰顶太多，那多半是隔壁站的串值 */
const MIN_MOUNTAIN = 300;   /* 低于此海拔基本可以断定不是山上站 */

function nowSec() { return Math.floor(Date.now() / 1000); }

/* 气压 → 海拔（国际标准大气近似），与 scenic-temp.js 里同一套公式 */
function presToElev(p) {
  const v = Number(p);
  if (!(v > 0) || v > 1080) return null;
  return Math.round(44330 * (1 - Math.pow(v / 1013.25, 0.1903)));
}

/* 从景区表里挑出所有配了站号的景点 */
function stations() {
  const out = [];
  let tbl = {};
  try { tbl = S.scenicTable ? S.scenicTable() : {}; } catch (e) { tbl = {}; }
  for (const name of Object.keys(tbl)) {
    const v = tbl[name];
    if (v && v.cn) out.push({ name, cn: String(v.cn), elev: Number(v.elev) || 0 });
  }
  return out;
}

async function run(opts) {
  /* 手动触发时调度器传 { force: true }：跳过 8 分钟内存缓存，探真实上游 */
  const force = !!(opts === true || (opts && opts.force === true));
  const t0 = Date.now();
  /* 中国天气网被后台关掉后，巡检也停：它探的是同一批站号，留着只会白打请求 */
  if (!C.srcEnabled('cnweather')) return { ok: 1, skipped: 'off', msg: '中国天气网已在后台关闭，跳过巡检' };
  const list = stations();
  if (!list.length) {
    const s = C.stateRead();
    s.cnProbe = { t: nowSec(), ok: false, msg: '景区表里没有配置站号', items: [] };
    C.stateWrite(s);
    return { ok: 0, msg: '景区表里没有配置站号' };
  }

  const items = [];
  for (const st of list) {
    const one = { name: st.name, cn: st.cn, target: st.elev, ok: false };
    try {
      const d = force ? await P.cnSkFresh(st.cn) : await P.cnSk(st.cn);
      if (!d) {
        one.msg = '无返回（站号失效或被拦）';
      } else if (d.stale) {
        /* 抓取失败时 cnSk 会把过期缓存带 stale:true 返回——
           以前只判「是不是对象」，于是断更的站永远显示可用，这条巡检等于白跑 */
        one.msg = '抓取失败，只剩过期缓存（站号可能已下架或被拦）';
      } else if (!isFinite(Number(d.temp))) {
        one.msg = '返回里没有气温字段';
      } else {
        const pe = presToElev(d.pressure);
        one.temp = Number(d.temp);
        one.city = d.city || '';
        one.pressure = d.pressure != null ? d.pressure : null;
        one.stElev = pe;
        one.time = d.time || d.obsTime || '';
        const gap = Math.abs(pe - st.elev);
        if (pe == null) {
          one.msg = '气压缺失，无法校验是否为山顶站';
        } else if (pe <= MIN_MOUNTAIN) {
          one.msg = `气压 ${d.pressure}hPa 反算仅 ${pe}m，疑似山下城区站（站名「${d.city || '?'}」）`;
        } else if (gap <= PEAK_BAND) {
          /* 站点就落在这个峰的高度带里，直接采信 */
          one.ok = true;
          one.mode = 'peak';
          one.msg = `山顶站实测 ${one.temp}℃，反算 ${pe}m，与目标 ${st.elev}m 差 ${gap}m`;
        } else if (pe >= st.elev - BASE_DOWN && pe <= st.elev + BASE_UP) {
          /* 山腰站：数据可用，但要靠海拔梯度推到峰顶，不能算「实测」 */
          one.ok = true;
          one.mode = 'base';
          one.msg = `山腰站 ${one.temp}℃（${pe}m），比目标 ${st.elev}m 低 ${st.elev - pe}m，按海拔推`;
        } else {
          one.msg = `反算 ${pe}m 与目标 ${st.elev}m 差 ${gap}m，超出可用范围`;
        }
      }
    } catch (e) {
      one.msg = '异常：' + String((e && e.message) || e).slice(0, 80);
    }
    items.push(one);
  }

  const good = items.filter((x) => x.ok).length;
  const res = {
    t: nowSec(),
    ok: good > 0,
    total: items.length,
    good,
    ms: Date.now() - t0,
    items,
    peak: items.filter((x) => x.mode === 'peak').length,
    base: items.filter((x) => x.mode === 'base').length,
    msg: good === items.length
      ? `全部 ${items.length} 个景区站可用（山顶站 ${items.filter((x) => x.mode === 'peak').length} 个，山腰站 ${items.filter((x) => x.mode === 'base').length} 个）`
      : good === 0
        ? '所有景区站都取不到，山顶实测已全部退化为海拔推算'
        : `${good}/${items.length} 可用，失效：` +
          items.filter((x) => !x.ok).map((x) => x.name).join('、'),
  };

  const s = C.stateRead();
  s.cnProbe = res;
  C.stateWrite(s);
  return res;
}

module.exports = { run };