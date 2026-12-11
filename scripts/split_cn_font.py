#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把整份中文字体切成 unicode-range 分片，给网页按需加载用

为什么分片：全量 GB2312 子集是 928KB，首屏全下太重；切成 ~250 字一片后，
浏览器只会下载页面上真正出现的字符所在的那几片，首屏通常 3~6 片、100~200KB。

用法：
  python3 split_cn_font.py <源字体.ttf> <输出目录> <前缀> [--weight 400]
产出：<前缀>-NN.woff2  若干片 + fonts.css（@font-face 规则）
"""

import os
import subprocess
import sys

ASCII = ''.join(chr(i) for i in range(0x20, 0x7F))
PUNCT = '℃℉°′″—…“”‘’《》〈〉（）【】〔〕·×÷≈≤≥％‰→←↑↓①②③④⑤⑥⑦⑧⑨⑩'


def charset():
    cs = set(ASCII) | set(PUNCT)
    for hi in range(0xA1, 0xFF):
        for lo in range(0xA1, 0xFF):
            try:
                cs.add(bytes([hi, lo]).decode('gb2312'))
            except Exception:
                pass
    return sorted(cs, key=ord)


def ranges(cps):
    out = []
    start = prev = cps[0]
    for c in cps[1:]:
        if c == prev + 1:
            prev = c
            continue
        out.append((start, prev))
        start = prev = c
    out.append((start, prev))
    return out


def ur_text(rs):
    parts = []
    for a, b in rs:
        parts.append('U+%X' % a if a == b else 'U+%X-%X' % (a, b))
    return ','.join(parts)


def main():
    src, outdir, prefix = sys.argv[1], sys.argv[2], sys.argv[3]
    weight = '400'
    if '--weight' in sys.argv:
        weight = sys.argv[sys.argv.index('--weight') + 1]
    os.makedirs(outdir, exist_ok=True)

    cs = charset()
    # 第一片固定放 ASCII + 标点：每页都要用，单独一片方便 preload
    base = [c for c in cs if ord(c) < 0x2E80 and c not in '　']
    cjk = [c for c in cs if c not in base]
    chunks = [base]
    step = 250
    for i in range(0, len(cjk), step):
        chunks.append(cjk[i:i + step])

    css = ['/* 由 scripts/split_cn_font.py 生成，勿手改 */']
    total = 0
    for i, ch in enumerate(chunks):
        name = '%s-%02d.woff2' % (prefix, i)
        path = os.path.join(outdir, name)
        txt = ''.join(ch)
        subprocess.run(['pyftsubset', src, '--text=' + txt, '--flavor=woff2',
                        '--layout-features=kern,liga', '--no-hinting',
                        '--output-file=' + path], check=True)
        size = os.path.getsize(path)
        total += size
        css.append(
            '@font-face{font-family:"HarmonySansWeb";font-style:normal;font-weight:%s;'
            'font-display:swap;src:url("/fonts/%s") format("woff2");unicode-range:%s}'
            % (weight, name, ur_text(ranges([ord(c) for c in ch]))))
    with open(os.path.join(outdir, 'fonts.css'), 'w', encoding='utf-8') as f:
        f.write('\n'.join(css) + '\n')
    print('%d 片，合计 %.1f KB，第一片（ASCII+标点）%.1f KB'
          % (len(chunks), total / 1024, os.path.getsize(os.path.join(outdir, chunks and '%s-00.woff2' % prefix)) / 1024))


if __name__ == '__main__':
    main()