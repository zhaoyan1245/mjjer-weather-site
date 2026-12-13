# 天气站运行时：Node 22 + Python 3（探测/扫描脚本 + 华风 MCP）
FROM node:22-alpine
# 系统 python 只跑探测脚本，保持干净；MCP 的第三方依赖全部装进独立 venv（/opt/mcp-venv），
# 互不污染，也不会因为依赖升级把探测脚本带崩。
# 依赖里有 pydantic_core/cryptography/rpds-py/cffi，PyPI 上都有 cp314-musllinux wheel，
# 不需要编译工具链，装完不额外留 gcc/rust。
# curl 留给容器内命令行探测外部天气/接口（node fetch、python urllib 之外的补充手段）。
RUN apk add --no-cache python3 py3-pip tzdata curl \
 && python3 -m venv /opt/mcp-venv \
 && /opt/mcp-venv/bin/pip install --no-cache-dir weatherwork-consumer-mcp==0.3.4 \
 && pip3 install --no-cache-dir --break-system-packages pypinyin \
 && rm -rf /root/.cache
WORKDIR /app

# 把构建清单塞进镜像，以后 `docker exec weather-node cat /opt/buildinfo/Dockerfile`
# 就能查到这镜像是怎么造出来的，不用去猜宿主机上那份改没改过。
# 说明：这**不是备份**——镜像本身也存在这台 VPS 的 docker 里，VPS 挂了它一起没。
# 真正防丢的是 git 仓库里的同名文件（本地 + 以后推远端）。
COPY Dockerfile docker-compose.yml /opt/buildinfo/
RUN echo "built: $(date -u +%Y-%m-%dT%H:%M:%SZ)" >> /opt/buildinfo/BUILD.txt

# 代码全部烘进镜像：镜像自带可运行的一套，换机器只要 docker save/load + 一个数据卷，
# 不再依赖宿主机 /opt/weather-node 下的那几个目录挂没挂对。
# 运行时数据（用量账本、历史、最近访问、雷达瓦片缓存）不进镜像，走 /data 数据卷。
COPY server ./server
COPY public ./public
COPY scripts ./scripts
COPY mcp ./mcp
RUN mkdir -p /data/cache

EXPOSE 80
