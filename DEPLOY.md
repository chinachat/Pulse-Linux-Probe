# 部署与维护指南

## 环境要求

- Docker 20.10+ 和 Docker Compose v2
- 公网部署建议配置域名 + HTTPS 反向代理
- 客户端：任何 Linux 发行版（必备 `bash`、`curl`、`awk`、`free`、`df`、`cron`；`lsblk`/`timeout` 可选。缺必备命令时安装脚本会直接报错中止）

---

## 一、首次部署

> 预构建镜像发布在 GHCR（`ghcr.io/chinachat/pulse-linux-probe:latest`），支持 amd64 / arm64 / armv7 多架构，无需本地构建。

### 1. 获取编排文件（无需克隆仓库）

```bash
curl -O https://raw.githubusercontent.com/chinachat/Pulse-Linux-Probe/main/docker-compose.yml
```

### 2. 创建环境文件

```bash
cat > .env <<EOF
PROBE_ADMIN_PASSWORD=$(openssl rand -base64 24)
PROBE_DATA_KEY=$(openssl rand -base64 32)
PROBE_PUBLIC_URL=https://probe.yourdomain.com
EOF
```

> **安全要求**：`PROBE_ADMIN_PASSWORD` 和 `PROBE_DATA_KEY` 均必填且不能相同，否则服务拒绝启动。

### 3. 配置反向代理（推荐）

**nginx：**

```nginx
server {
    listen 80;
    server_name probe.yourdomain.com;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

**Caddy：**

```bash
caddy reverse-proxy --from probe.yourdomain.com --to localhost:8080
```

配置完成后在 `.env` 中启用：

```bash
echo 'PROBE_TRUST_PROXY=true' >> .env
```

### 4. 启动服务

```bash
docker compose up -d
```

### 5. 验证

```bash
curl http://localhost:8080/api/health
# 预期: {"ok": true, "nodes": 0, "time": ...}
```

### 6. 访问后台

打开 `http://服务器IP:8080` 或 `https://yourdomain.com`，用 `.env` 中设置的用户名（默认 `admin`）和密码登录。

---

## 二、添加监控节点

### 1. 配置 Ping 目标（可选）

进入后台 → 三网 Ping 监测 → 填入各运营商的 `IP:端口`（如 `1.1.1.1:80`）→ 保存。

### 2. 创建 API Key

进入后台 → API 密钥 → 输入备注名称 → 生成 API Key。

### 3. 生成安装命令

点击 API Key 旁边的「客户端安装」→ 点击「复制」→ 在目标 Linux 主机上执行。

### 4. 验证

1-2 分钟后仪表盘出现新节点卡片。

---

## 三、日常维护

### 更新升级

```bash
# 拉取最新镜像并重启（无需克隆/构建）
docker compose pull
docker compose up -d
```

- **`data.enc` 会自动升级为 v2 容器（PBKDF2 密钥派生）**：旧 v1 文件可直接读，首次保存时自动升级；**升级后不可回退到旧版程序**。
- **客户端无自更新**：`agent.sh` 有改动（新采集字段 / 修复）时，需在后台重新生成安装命令并在节点上执行一次（脚本幂等，cron 自动去重）。旧客户端继续可上报，只是缺新字段。
- 升级后详情页若无规格/负载/多盘字段并提示「客户端较旧」，就是还没重装客户端。

### 查看日志

```bash
# 实时日志
docker compose logs -f pulse-probe --tail 50

# 错误日志
docker compose logs pulse-probe | grep -i error
```

### 备份数据

```bash
# 数据卷位置
docker volume inspect pulse-linux-probe_probe-data

# 备份
docker run --rm -v pulse-linux-probe_probe-data:/data -v $(pwd):/backup alpine cp /data/data.enc /backup/data.enc.$(date +%Y%m%d)
```

### 恢复数据

```bash
docker run --rm -v pulse-linux-probe_probe-data:/data -v $(pwd):/backup alpine cp /backup/data.enc /data/data.enc
docker compose restart
```

### 磁盘清理

```bash
# 清理未使用的镜像和卷
docker system prune -a --volumes -f
```

---

## 四、监控面板功能

| 功能 | 说明 |
|------|------|
| 仪表盘 | 节点卡片平铺网格（在线优先、离线置后），CPU/内存/磁盘进度条 |
| 网络速率图 | 每张节点卡内置 canvas 实时速率图（下载/上传双曲线 + 面积渐变） |
| 磁盘监测 | 客户端上报所有本地挂载点（容量/已用/使用率）+ lsblk 块设备树；详情页展示磁盘摘要、总负载率曲线、挂载点表格与硬件盘/分区对应关系（无 lsblk 时退回挂载点视图） |
| Ping 监测 | CT/CU/CM 三网延迟徽章（绿 ≤100 / 黄 ≤300 / 红 >300）+ 丢包率（按所选区间统计） |
| Ping 历史 | CT/CU/CM 延迟折线图 + 共用时间轴的丢包条，带时间刻度（一天按小时）；**悬停显示该时刻数值**，详情页时间轴支持滚轮缩放（Ctrl/⌘+滚轮留给浏览器）、± 按钮、←→ 平移、「最新」回到跟随现在。服务端保留 24 小时（1 分钟粒度，`PROBE_PING_HISTORY`） |
| 地区筛选 | 卡片上方的地区标签栏（国旗 + 数量），点击只看该地区节点 |
| 节点详情 | 点卡片进入整页详情：CPU 型号/核心/主频/L3、发行版全版本号+代号、内核版本、进程/线程数、虚拟化、swap/buff-cache、负载均值；1/6/12/24 小时的负载、内存构成、网络速率曲线；事件日志、按接口快照、分享链接。**需重装客户端才有规格字段**，旧节点只显示它上报过的内容并给出提示 |
| 事件日志 | 读时从已存序列派生，不额外占存储；类型含 CPU/内存/磁盘/iowait 越线、上报缺口、延迟超时/丢包/慢；阈值可在后台调整，连续 3 分钟越线才记一条 |
| 右侧导航 | 节点锚点 + 回到顶部，滚动高亮，移动端滑出面板 |
| 主题切换 | 深色默认 + 浅色模式，选择记忆在 localStorage |
| OS 图标 | 发行版图标与文字同色（CSS mask + currentColor），深浅主题均清晰 |
| 后台管理 | 密钥/节点（网格卡片 + 在线状态 + 最后上报时间 + **来源 IP 显示/复制**）/封禁/账号/Ping 目标/**告警阈值**；每 10 秒自动刷新，焦点在输入框或按钮上时不重绘（不打断编辑） |

> 列表刷新按节点 id 复用卡片，只更新内容变了的卡片（不整块重建，hover/动画/滚动位置不丢）。

---

## 五、systemd 部署（非 Docker）

```bash
cp -r server.py index.html app.js style.css agent.sh /opt/pulse-probe/
cd /opt/pulse-probe
PROBE_ADMIN_PASSWORD='password' PROBE_DATA_KEY='key' ./install-server.sh
```

密码存入 `/etc/pulse-probe/env`（权限 `600`），服务单元不会直接暴露。**改配置改这个文件**（`PORT`/`PROBE_*`），改 systemd unit 本身才需要 `systemctl daemon-reload`。

> 手动复制文件时，`server.py`、`index.html`、`app.js`、`style.css`、`agent.sh` 五个文件都要在 `/opt/pulse-probe/`（缺 `agent.sh` 会导致后台生成安装命令失败）。

---

## 六、安全清单

| 检查项 | 要求 |
|--------|------|
| 密码强度 | 24 字符以上随机字符串 |
| 数据密钥 | 与密码不同，32 字符以上 |
| HTTPS | 生产环境必须使用 |
| 反代 | `PROBE_TRUST_PROXY=true` 仅在有可信反代时开启（只有 `1`/`true`/`yes`/`on` 算开启，默认关闭）。开启后取 `X-Forwarded-For` **最右一跳**（反代追加的真实来源）—— nginx 用 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` 并同时发送 `X-Forwarded-Proto $scheme` |
| 服务器地址 | 已设置 `PROBE_PUBLIC_URL`，否则由请求 `Host` + `X-Forwarded-Proto` 推导（反代不发送该头会得到 `http://`） |
| 数据升级 | 老版本 `data.enc` 可直接使用，首次保存会自动升级为 v2 容器；升级后不可回退到旧版程序 |
| 客户端同步 | 升级镜像后若 `agent.sh` 有改动（新字段/修复），在后台重新生成安装命令并在节点执行一次；旧客户端仍可上报 |
| 防火墙 | 仅开放 443(HTTPS)，8080 仅本地回环 |
| 定期更新 | 关注 GitHub Release |
| 日志审计 | 定期检查 `docker compose logs` 异常登录 |

---

## 七、故障排查

| 症状 | 检查 |
|------|------|
| 服务启动失败 | 确认 `.env` 中 `PROBE_ADMIN_PASSWORD` 和 `PROBE_DATA_KEY` 均已设置且不同 |
| 节点不显示 | `curl localhost:8080/api/nodes` 检查是否有数据；检查客户端 crontab；手动执行 `/usr/local/bin/linux-probe-payload` 看输出 |
| 节点 IP 显示 172.x | 配置反向代理 + `PROBE_TRUST_PROXY=true`（反代需追加 `X-Forwarded-For`） |
| Ping 不显示 | 客户端需重新生成安装命令（嵌入 Ping 目标），后台配置后重新安装 |
| 安装报 `Missing required command: xxx` | 节点缺依赖：装 `bash`、`curl`、`awk`、`free`、`df`、`cron`（`lsblk`/`timeout` 可选） |
| 安装报 `invalid arithmetic operator` / 容量显示 0 KB、1.0 GB | 旧客户端在 32 位 awk 下的大数截断/科学计数法；后台重新生成安装命令重装客户端 |
| 详情页缺规格/负载/多盘字段，提示「客户端较旧」 | 用后台重新生成的安装命令重装节点客户端（新字段需新版 `agent.sh`） |
| 内核版本升级后仍显示旧值 | 重装节点客户端（新版每次实时读 uname，不再缓存内核） |
| 后台 403 错误 | 重新登录获取新 CSRF token |
| 容器权限错误 | 检查数据卷归属（容器以 `pulse` 用户运行）；**不要用 `docker compose down -v`**——`-v` 会删除含 `data.enc` 的数据卷。先备份再排查 |
