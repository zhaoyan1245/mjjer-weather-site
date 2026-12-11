#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成拼音索引库 /data/pinyin.db（供搜索框「全拼 / 简拼」联想）

为什么单独一个库，不往 scenic.db 里加列：
    scenic.db 由 scenic-import 整表重建，加进去的列下次导入就没了；
    而且拼音是派生数据，景区名一改就得重算，放在一起容易互相拖累。
    所以拆成 pinyin.db 一张表，随时可以整库删掉重建。

为什么要把多音字单列一张字典：
    pypinyin 默认按最常见读音走，「重庆」会变成 zhongqing、「六安」变成 liuan，
    可用户打的一定是 chongqing / luan。地名多音字就那么几十个，手工覆盖最省事。

生成时机：
    景区库有增删（scenic-import 之后）重跑一次即可，运行期不依赖 pypinyin。
    容器里没装 pypinyin 时：pip3 install --break-system-packages pypinyin

用法：
    docker exec weather-node python3 /app/scripts/build_pinyin.py
"""

import os
import sqlite3
import sys
from pathlib import Path

try:
    from pypinyin import lazy_pinyin, Style, load_phrases_dict
except ImportError:
    print("缺少 pypinyin：docker exec weather-node pip3 install --break-system-packages pypinyin", file=sys.stderr)
    sys.exit(2)

SRC = Path("/data/scenic.db")
DST = Path("/data/pinyin.db")

# 地名多音字覆盖：键是整词，值是按字拆开的读音（无声调）
PHRASES = {
    "重庆": ["chong", "qing"],
    "厦门": ["xia", "men"],
    "六安": ["lu", "an"],
    "蚌埠": ["beng", "bu"],
    "亳州": ["bo", "zhou"],
    "丽水": ["li", "shui"],
    "台州": ["tai", "zhou"],
    "单县": ["shan", "xian"],
    "番禺": ["pan", "yu"],
    "乐清": ["yue", "qing"],
    "洞头": ["dong", "tou"],
    "长白山": ["chang", "bai", "shan"],
    "长白": ["chang", "bai"],
    "大栅栏": ["da", "shi", "lan"],
    "十里堡": ["shi", "li", "pu"],
    "解州": ["xie", "zhou"],
    "浒墅关": ["xu", "shu", "guan"],
    "甪直": ["lu", "zhi"],
    "犍为": ["qian", "wei"],
    "邛崃": ["qiong", "lai"],
    "郫县": ["pi", "xian"],
    "什邡": ["shi", "fang"],
    "绵竹": ["mian", "zhu"],
    "尉犁": ["yu", "li"],
    "婺源": ["wu", "yuan"],
    "黟县": ["yi", "xian"],
    "歙县": ["she", "xian"],
    "枞阳": ["zong", "yang"],
    "涡阳": ["guo", "yang"],
    "濉溪": ["sui", "xi"],
    "砀山": ["dang", "shan"],
    "盱眙": ["xu", "yi"],
    "泗洪": ["si", "hong"],
    "邳州": ["pi", "zhou"],
    "睢宁": ["sui", "ning"],
    "沭阳": ["shu", "yang"],
    "赣榆": ["gan", "yu"],
    "牟平": ["mu", "ping"],
    "芝罘": ["zhi", "fu"],
    "徂徕": ["cu", "lai"],
    "兖州": ["yan", "zhou"],
    "鄄城": ["juan", "cheng"],
    "郓城": ["yun", "cheng"],
    "单父": ["shan", "fu"],
    "濮阳": ["pu", "yang"],
    "浚县": ["xun", "xian"],
    "武陟": ["wu", "zhi"],
    "沁阳": ["qin", "yang"],
    "淅川": ["xi", "chuan"],
    "郏县": ["jia", "xian"],
    "柘城": ["zhe", "cheng"],
    "睢县": ["sui", "xian"],
    "泌阳": ["bi", "yang"],
    "泌阳": ["bi", "yang"],
    "秭归": ["zi", "gui"],
    "猇亭": ["xiao", "ting"],
    "郧阳": ["yun", "yang"],
    "监利": ["jian", "li"],
    "耒阳": ["lei", "yang"],
    "汨罗": ["mi", "luo"],
    "醴陵": ["li", "ling"],
    "攸县": ["you", "xian"],
    "郴州": ["chen", "zhou"],
    "耒水": ["lei", "shui"],
    "芷江": ["zhi", "jiang"],
    "会同": ["hui", "tong"],
    "通道": ["tong", "dao"],
    "婺城": ["wu", "cheng"],
    "嵊州": ["sheng", "zhou"],
    "鄞州": ["yin", "zhou"],
    "瓯海": ["ou", "hai"],
    "缙云": ["jin", "yun"],
    "青田": ["qing", "tian"],
    "遂昌": ["sui", "chang"],
    "松阳": ["song", "yang"],
    "景宁": ["jing", "ning"],
    "龙泉": ["long", "quan"],
    "庆元": ["qing", "yuan"],
    "浦江": ["pu", "jiang"],
    "磐安": ["pan", "an"],
    "婺源县": ["wu", "yuan", "xian"],
    "武夷": ["wu", "yi"],
    "邵武": ["shao", "wu"],
    "建瓯": ["jian", "ou"],
    "尤溪": ["you", "xi"],
    "霞浦": ["xia", "pu"],
    "柘荣": ["zhe", "rong"],
    "屏南": ["ping", "nan"],
    "长汀": ["chang", "ting"],
    "上杭": ["shang", "hang"],
    "武平": ["wu", "ping"],
    "连城": ["lian", "cheng"],
    "漳平": ["zhang", "ping"],
    "华安": ["hua", "an"],
}


def build_dict():
    """把整词读音喂给 pypinyin，让它按词而不是按字判断"""
    load_phrases_dict({k: [[c] for c in v] for k, v in PHRASES.items()})


def py_of(name):
    """返回 (全拼, 首字母)"""
    full = lazy_pinyin(name, style=Style.NORMAL, errors="ignore")
    ini = lazy_pinyin(name, style=Style.FIRST_LETTER, errors="ignore")
    # 只保留字母数字，防止名字里的括号、间隔号混进去
    f = "".join(ch for ch in "".join(full) if ch.isalnum()).lower()
    i = "".join(ch for ch in "".join(ini) if ch.isalnum()).lower()
    return f, i


def main():
    if not SRC.exists():
        print(f"没有 {SRC}", file=sys.stderr)
        return 2
    build_dict()
    src = sqlite3.connect(str(SRC))
    rows = src.execute("SELECT name, rank FROM scenic").fetchall()
    src.close()

    # 先写 .tmp，建完再原子替换：重建要一两秒，这期间线上查询不能看到空库
    tmp = DST.with_name(DST.name + ".tmp")
    if tmp.exists():
        tmp.unlink()
    dst = sqlite3.connect(str(tmp))
    dst.execute("CREATE TABLE pinyin (name TEXT PRIMARY KEY, py TEXT NOT NULL, pyi TEXT NOT NULL, rank INTEGER DEFAULT 0)")
    dst.execute("CREATE INDEX idx_py ON pinyin(py)")
    dst.execute("CREATE INDEX idx_pyi ON pinyin(pyi)")

    n = 0
    for name, rank in rows:
        if not name:
            continue
        f, i = py_of(name)
        if not f:
            continue
        dst.execute("INSERT OR REPLACE INTO pinyin(name, py, pyi, rank) VALUES (?,?,?,?)",
                    (name, f, i, int(rank or 0)))
        n += 1
    real = dst.execute("SELECT COUNT(*) FROM pinyin").fetchone()[0]
    dst.commit()
    dst.execute("VACUUM")
    dst.commit()
    dst.close()
    os.replace(tmp, DST)
    # 注意报的是**入库行数**不是遍历条数：scenic 里有 14 个跨省同名景区（二郎山 3 条、
    # 九龙山 2 条…），name 做主键时会被 INSERT OR REPLACE 合并掉，报 2570 是骗人的。
    dup = n - real
    note = f"，合并同名 {dup} 条" if dup > 0 else ""
    print(f"OK|拼音索引 {real} 条{note} -> {DST} ({DST.stat().st_size // 1024} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())