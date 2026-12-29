# Dovun 自托管服务器部署（多端数据同步）

只在电脑上记事可以跳过部署，直接看[桌面快速开始](../README.md#quick-start)。下面说明当前源码版的自托管方式。旧版 Work With Agent 用户请先备份并核对[历史迁移说明](dovun-migration.md)的适用版本，再更新原有配置。

想用手机打开 Mac 工作区，安装 Mac 0.6.22 后按[扫码步骤](../README.md#用手机打开-mac-工作区)操作，无需自备服务器。需要独立托管数据时，再按下文部署一台常开的服务器。手机和电脑浏览器可以用访问密钥登录同一份服务器数据，桌面应用仍有本机数据，需要同步时再单独对齐。

## 1. 前置条件

- 一台常开的 Linux 服务器（1 核 1G 起步即可，SQLite 个人数据量很小），已安装 Docker 与 docker compose；
- 一个域名，并添加一条 A 记录指向服务器（下文以 `wwa.example.com` 为例）；
- 服务器上已有 nginx（没有的话 `apt install nginx`；不想用 nginx 也可以用任意反代或 Tailscale 私网直连）。

## 2. 启动容器

```bash
git clone https://github.com/ByeByeC/Dovun_personal_dashboard.git work-with-agent
cd work-with-agent

# 生成本部署的访问密钥（请保存到密码管理器）
openssl rand -base64 32

cat > .env <<'EOF'
DOVUN_OWNER_KEY=把上面生成的密钥粘到这里
DOVUN_PUBLIC_URL=https://wwa.example.com
EOF

docker compose up -d --build
docker compose logs -f   # 看到 "API listening" 即启动成功
```

容器只监听宿主机的 `127.0.0.1:12716`，不会直接暴露公网。数据全部落在 `./data/` 目录（数据库、材料文件、快照）。

## 3. HTTPS 与域名（nginx + Let's Encrypt）

```nginx
# /etc/nginx/sites-available/wwa
server {
    server_name wwa.example.com;
    location / {
        proxy_pass http://127.0.0.1:12716;
        proxy_set_header Host $host;                 # 必须：服务按 Host 校验请求
        proxy_set_header X-Forwarded-Proto $scheme;  # 必须：https 下 cookie 加 Secure
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_http_version 1.1;
        proxy_read_timeout 3600s;                    # 聊天是流式响应
        proxy_buffering off;
        client_max_body_size 2g;                     # 快照恢复上传
    }
}
```

```bash
ln -s /etc/nginx/sites-available/wwa /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
apt install certbot python3-certbot-nginx
certbot --nginx -d wwa.example.com
```

境内服务器绑定域名需已完成 ICP 备案；若 443 被阻，可退到非标端口（如 8443，把 `DOVUN_PUBLIC_URL` 改成 `https://wwa.example.com:8443`）或改用 Tailscale 私网访问（`DOVUN_PUBLIC_HTTPS` 设 0 并使用 `http://100.x.x.x` 地址）。

## 4. 客户端接入

- **手机或电脑浏览器**　打开 `DOVUN_PUBLIC_URL`，使用服务器访问密钥登录。上面的 Compose 配置要求显式提供 `DOVUN_OWNER_KEY`。不要把密钥写入 URL 或发送给他人。
- **桌面同步**　先备份两端。在服务器网页的「设置 → 数据」点击「生成同步凭据」。凭据只显示一次。在本机应用的「设置 → 数据 → 对齐到服务器」输入服务器地址和这份同步凭据，确认目标后点「开始对齐」。查看同步状态，按提示处理导入或冲突。若出现 `HISTORY_NOT_IMPORTED`，请停止写入，保留两端原库和最新备份，先核对[历史合并与重新绑定条件](./goal-workspace/dovun-productization/rebind-check.md)。原备份之后编辑过的文档可能还需重新导入。
- **外部 AI 工具**　在服务器的「AI 连接」按需创建单独的连接，已有连接请原位更新。

若使用单独启动的服务器进程且未配置 `DOVUN_OWNER_KEY`，服务会读取服务端数据目录的 `owner-key` 文件。需要生成新密钥时，密钥只保存在该文件中。当前源码版启动日志不会显示密钥。

## 5. 老数据上云（已有本地数据的用户）

以下是快照迁移方式。如果只需要多端同步，请先看[客户端接入](#4-客户端接入)。迁移前先保留两端的备份。

1. 在原桌面应用中打开「设置 → 数据 → 备份与恢复」，点「下载快照」，得到 `dovun-snapshot-*.zip`。
2. 如果服务器尚未创建数据库，在首次启动前把快照改名为 `seed.zip`，放到 `data/snapshots/`。首次启动时会整库导入。
3. 如果服务器已有数据库，在服务器网页的「设置 → 数据 → 备份与恢复」选择快照，使用「并入此快照」。相同 ID 保留服务器记录，补入服务器缺少的记录。
4. 在服务器网页核对任务和资料。需要桌面端继续同步时，按上节操作并核实两端结果。

## 6. 升级

```bash
git pull
docker compose up -d --build
```

新容器启动时会自动执行数据库迁移。浏览器从服务器加载页面，桌面应用单独升级。升级前请确认桌面版本与服务器兼容。

### Dovun Web 增量发布

维护 Dovun Web 实例时，使用仓库中的 `scripts/dovun-web-release.py` 和同目录的 `dovun-web-release-steps.sh`。发布前仍按 `dovun-server-release` 核对实例、实际配置、目标提交、手册和迁移范围。

1. 在运行实例的 Docker 主机导出基线。命令从实际运行容器取得不可变镜像 ID，并在断网容器中读取该镜像的后端文件。将输出的基线 JSON 带到本地构建工作区。

   ```bash
   /path/to/dovun-web-release.py baseline --container "$running_container" > "$baseline_json"
   ```

2. 在装好目标依赖、已生成 Prisma Client 的源码工作区准备补丁。入口从目标提交的 `git archive` 开始，先运行 `release:preflight`（含 i18n），再构建服务端和前端。后端归档只带新增和变更的 `server/dist` 文件，以及目标提交、基线摘要和完整的两端 SHA-256 清单。单独保留完整的前端构建目录。记录标准输出里的 `sha256`、`static_manifest_sha256` 和 `static_files`。

   ```bash
   scripts/dovun-web-release.py prepare \
     --revision "$target_commit" --baseline "$baseline_json" --bundle "$backend_patch" \
     --client-dist "$built_client_dist"
   ```

3. 在现有部署根目录执行发布。先设置下表的实例参数，并让 `TMPDIR` 指向现有流程中有足够空间存放数据库副本的临时目录。基底标签必须指向实际运行的镜像，候选标签须为本次发布独有。门禁重新读取当前镜像并核对基线，逐一校验补丁成员及哈希。基线变化后，重新导出基线并生成补丁。

   ```bash
   /path/to/dovun-web-release.py publish \
     --revision "$target_commit" --bundle "$uploaded_backend_patch" --sha256 "$prepared_sha256" \
     --base "$base_tag" --image "$candidate_tag" --container "$running_container" \
     --client-dist "$staged_client_dist"
   ```

   | 环境变量 | 值 |
   | --- | --- |
   | `DOVUN_WEB_COMPOSE_FILE`、`DOVUN_WEB_CURRENT_OVERRIDE` | 实际运行容器使用的基础 Compose 文件和当前镜像 override。 |
   | `DOVUN_WEB_PROJECT`、`DOVUN_WEB_SERVICE` | 实际 Compose 项目名和服务名，服务名默认为 `app`。 |
   | `DOVUN_WEB_BACKUP_ROOT`、`DOVUN_WEB_PUBLIC_ORIGIN` | 现有备份根目录和公网 HTTPS origin。 |
   | `DOVUN_WEB_RELEASE_KEY`、`DOVUN_WEB_CI_RUN` | 可选回执目录名和 CI run 编号。目录名默认使用候选镜像标签的冒号后部分。 |
   | `DOVUN_WEB_EXTRA_OVERLAY` | 可选的 Prisma 或版本文件装配脚本。使用 `DOVUN_WEB_CONTEXT` 存放相关文件，并追加 Dockerfile 指令。 |
   | `DOVUN_WEB_BUSINESS_PROBE` | 必需的合成业务探针。适配脚本在新库预检和切换后从容器内执行它，例如仓库的 `scripts/dovun-web-widget-smoke.mjs`。 |

默认适配脚本会核对现有 Compose 和数据挂载，保留备份与回滚镜像，用断网的新库和数据库副本做预检，随后执行切换。门禁比对候选镜像和运行容器的完整后端、静态资源清单及产物 SHA。切换后的校验失败会按上一份 Compose override 回滚。公网 server info（含目标 revision）、全部静态资源哈希、合成业务探针和最终运行清单都通过后，才更新 `releases/<release-key>/receipt.json` 和 `current-release.json`，并输出 `status=verified`。回执使用 `dovun.delivery-receipt/v1`，记录 commit、tree、diff SHA、各项检查证据和产物哈希。

候选镜像中的 `client-dist` 必须和目标提交的前端清单完全相同。已有静态目录确实逐文件匹配时可省略 `--client-dist`。容量检查使用各目标路径的 `statvfs` 可用 KiB，读取失败会停止相应阶段。包含迁移的发布仍须单独核对旧版本对新库的兼容性；自动回滚只还原运行镜像，不覆盖线上数据库。

离线回归命令为 `python3 scripts/test-dovun-web-release.py -v`。测试执行真实的目标构建、哈希扫描和合成 SQLite 备份，使用本地替身模拟 Docker、Compose 和公网响应。

## 7. 备份与恢复

- **自动**：容器每天在 `data/snapshots/` 写一份全量快照，保留最近 7 份（`DOVUN_SNAPSHOT_KEEP` 可调）。
- **手动备份**　进入「设置 → 数据 → 备份与恢复」，点「下载快照」。
- **并入**　选择快照后点「并入此快照」。相同 ID 保留当前库记录，补入当前库缺少的记录。设置和登录会话不参与，服务不用重启。
- **覆盖**　选择快照后点「恢复此快照」。程序先备份当前数据，再用快照替换整库，服务会重启。
- **灾难恢复**：保管好 `data/` 目录（或最近一次快照 zip）+ `.env` 里的密钥，即可在任何机器重建。

快照 zip 含完整工作数据（含设置表，其中有 API Key），请妥善保管，不要提交进代码仓库。

## 8. 安全模型

- 服务器登录使用至少 20 个字符的访问密钥，配置方式见[客户端接入](#4-客户端接入)。同一来源 15 分钟内登录失败 10 次后会被限流。登录会话有效七天。
- 服务器模式禁用开发登录链接。本机桌面会话、同步凭据和外部 AI 授权均独立于服务器访问密钥。
- 请求按 Host 白名单（`DOVUN_PUBLIC_URL`/`CLIENT_ORIGIN`）校验，未配置公网地址时全部拒绝。
- 全程 HTTPS（反代终结），会话 cookie 带 `Secure`/`HttpOnly`/`SameSite=Strict`，写操作强制 CSRF。
- 建议的宿主机加固：SSH 密钥登录并禁用密码、防火墙只放行 22/80/443、定期 `apt upgrade`。

## 9. 已知边界

- **离线**　已对齐的电脑可在本机继续记录任务。服务器不可达时先保留本机修改，重连后请查看同步结果和冲突。
- **Agent 接力执行位置**：服务器模式下 CLI agent（codex/claude）在**服务器主机上**执行；服务器未安装这些 CLI 时接力执行不可用。聊天（OpenAI 兼容 API）不受影响。
- **设置与 API Key**：只存在服务器数据库，不会下发给客户端。

## 10. 故障排查

| 症状 | 排查 |
| --- | --- |
| 打不开页面，502 | 容器是否存活（`docker compose ps`）、nginx `proxy_pass` 端口是否 12716 |
| 登录一直「凭据无效」 | 核对部署使用的 `DOVUN_OWNER_KEY`。未配置时由服务器管理员核对数据目录的 `owner-key`，不要在日志中查找密钥。 |
| 登录后所有请求 403 HOST_DENIED | nginx 缺 `proxy_set_header Host $host;`，或 `DOVUN_PUBLIC_URL` 与实际访问域名不一致 |
| cookie 登不上（反复回登录页） | HTTPS 未生效或缺 `X-Forwarded-Proto` 头，Secure cookie 被 http 丢弃 |
| 恢复快照后一直转圈 | 查看日志确认容器以退出码 75 重启（`docker compose ps` 短暂 Exited 属预期） |
| 助手回复失败，界面显示诊断编号 | 按下文「按诊断编号查模型调用」检索容器日志 |

### 按诊断编号查模型调用

助手回复失败时，失败的回复框内会显示诊断编号（`mc_` 加 16 位十六进制，例如 `mc_0123456789abcdef`）。每次模型 HTTP 调用结束时，服务往容器标准输出/标准错误写一行 `[model-http]` 开头的 JSON，`callId` 就是这个编号。这些日志走原来的容器日志通道，没有另建采集服务。

```bash
# 在部署目录执行；按编号找到这一次调用
docker compose logs --no-color --since 72h wwa | grep -F 'mc_0123456789abcdef'
# 用该行里的 runId 找同一次请求的全部模型调用（多轮工具之后的每次调用编号都不同）
docker compose logs --no-color --since 72h wwa | grep -F '[model-http]' | grep -F '"runId":"<runId>"'
```

查询时请限定 `--since`，不要无界扫描全部日志。每行包含的字段：

- `callId`、`runId`、`round`（同一次请求里第几轮模型调用）、`purpose`；`phase` 为 `completed`、`http_error`、`network_error`、`stream_error` 或 `aborted`（用户停止或调用方提前结束）。
- `model`、`stream`、`startedAt`、`durationMs`、HTTP `status`。
- `upstreamRequestId`：从 `x-request-id` 等已知响应头取到的上游请求 ID，只保留 6–128 位的字母、数字和 `_.:-`；不符合或匹配常见凭据格式时省略。向模型供应商报障时提供它。
- `upstreamError`：错误体最多读取 16 KB，且最多等待 1 秒。`bodyState` 表示 `json`、`not_json`、`too_large`、`empty` 或 `unreadable`；只有能识别的 JSON 错误格式才从中取 `code`、`type`、`param` 这几个短标识（只记录已知错误标签、短整数错误码和已知请求字段路径），错误说明文字和原始错误体一律不记录。
- `request`：请求结构摘要，只有消息数量、角色顺序（`s`/`u`/`a`/`t`，过长时保留首尾）、工具调用数与工具结果数、未回应的工具调用数、找不到对应调用的工具结果数、工具结果位置是否异常、图片数量、工具定义数量、请求字节数。只在失败时记录。
- `result`：成功时的输出字符数、工具调用数和用量 token 数。

日志不记录对话正文、系统提示、工具参数值或结果、附件、原始错误体或错误说明、完整地址和查询串，也不记录 Authorization、Cookie 或 API Key。

**日志保留由谁控制**：应用本身不轮转、不删除这些日志，保留时长和大小由运行容器的宿主机 Docker 日志驱动决定（`/etc/docker/daemon.json` 的 `log-driver`/`log-opts`，或 Compose 服务的 `logging` 配置），由服务器管理员负责设置。默认 `json-file` 驱动不设 `max-size` 时会一直保留到容器被删除。线上实例改日志配置属于线上运维操作，需要单独授权。
