<div align="center">

## OneImg

一个面向个人部署场景的 **统一媒体床**，支持图片与视频的上传、展示、预览、提链与权限管理。

基于 `Nuxt` + `Nitro Server API` + `Pinia` + `NeDB` 构建，当前版本以 **OneImg 的 media 模型** 为唯一标准。

</div>

---

## 项目简介

`OneImg` 是一个围绕 **media** 统一设计的轻量媒体系统，适合个人自部署与小团队内部使用。

它适合以下场景：

- **个人自部署媒体床**
- **统一管理图片与视频资源**
- **需要简单账号权限控制的上传系统**
- **希望获得清晰权限与归属模型的媒体服务**

## 当前版本特性

### 媒体能力

- 支持图片与视频统一上传
- 支持点击、拖拽、粘贴、本地多文件上传
- 支持单个 URL 导入与批量 URL 导入
- 支持首页混合媒体瀑布墙展示
- 支持图片查看与视频播放预览
- 支持批量提取以下格式链接：
  - 原始直链
  - Markdown
  - HTML
  - BBCode

### 权限能力

- 支持三级身份：
  - **匿名访客**
  - **普通用户**
  - **管理员**
- 匿名上传开关可由管理员控制
- 普通用户默认只能管理自己的媒体
- 管理员可管理全部媒体、用户、配置与黑名单
- 支持登录鉴权与 API Key 上传调用
- **用户是资源 owner，API Key 只是上传凭证**

### 上传策略

管理员可配置：

- 是否允许匿名公开上传
- 允许上传的媒体扩展名
- 匿名 / 普通用户 / 管理员的上传大小限制
- 网页默认可见性。网页提交时带上界面选择。认证 API（包括 URL 导入）省略 `visibility` 时一律私有，公开须显式提交 `visibility=public`。访客上传总是公开。
- 私有媒体分享 `viewUrl`。接收者须登录且为所有者或管理员。公开媒体可使用 `fullUrl`。API Key 仅在创建和轮换时展示原值一次，列表显示掩码。
- 单文件最多 100 MiB，每进程按通道隔离并发槽位（匿名 2 / 认证 2 / URL 导入 2），超出时返回 429。小文件可使用 JSON，含 Base64 的整个请求体上限为 16 MiB。建议用 multipart 表单，反向代理预留表单开销。

服务端会统一校验：

- 扩展名
- MIME 类型
- 文件大小
- 上传身份与角色权限
- 匿名上传是否允许
- 私有媒体是否有访问权限

## 版本定位

当前 `OneImg` 的目标不是兼容历史图片床心智，而是提供一套结构清晰、权限闭环、上传链路完整的统一媒体系统。

## 快速开始

### 安装依赖

推荐 Node.js 22.24.0 和 pnpm 9.15.9。使用 FFmpeg 的 ffprobe 读取新视频的尺寸和时长，缺少时不显示未知值。Docker 镜像已包含 FFmpeg。单机使用一个进程，队列和播放授权保存在该实例。

```bash
pnpm install --frozen-lockfile
```

### 本地开发

```bash
pnpm dev
```

### 生产构建

```bash
pnpm build
node .output/server/index.mjs
```

### 复跑测试

构建后运行 `pnpm lint`、`pnpm test:all` 和 `pnpm test:ops`。Linux 下 `node test/operations.mjs --capacity` 额外测量两组首屏请求。测试使用一次性数据库，运行恢复测试需先准备下文所列的备份工具。

用 `pnpm exec playwright install chromium` 准备浏览器，再运行 `pnpm test:browser`。安装 ImageMagick、FFmpeg 和 ffprobe 后可用 `bash test/formats.sh` 生成 15 个临时样本并运行浏览器全流程。

### 单机部署建议

推荐用于个人或小规模单机部署，默认使用本地文件与本地数据库目录：

- `db/`
- `uploads/`

建议在生产环境至少配置以下环境变量：

```bash
NODE_ENV=production
JWT_SECRET=请替换为强随机长字符串
PORT=8888
```

Docker Compose 使用绑定挂载。首次部署请先建立空目录 `db` 和 `uploads`，确认容器内的 node 用户（默认 UID 1000）可写这两个目录。已有数据先停写、备份、核对挂载路径和权限。

推荐的单机运行策略：

- 默认关闭匿名上传，仅在明确需要时开启
- 已登录网页上传使用登录令牌；`API Key` 仅用于外部脚本或第三方工具
- 尽量使用 `multipart/form-data` 上传，避免大体积 base64 请求
- URL 导入仅允许公网 HTTP/HTTPS 资源，系统会拒绝本地和内网地址
- 首次部署后请及时修改初始化管理员密码，并设置站点 `siteUrl`

## 目录结构

- `app/`：前端页面、组件、状态管理
- `server/api/`：后端接口
- `server/utils/`：媒体、鉴权、通知、审核等工具逻辑
- `server/plugins/`：数据库初始化与服务端插件
- `db/`：本地数据库目录
- `uploads/`：本地上传文件目录

## 初始化说明

首次启动时，如果当前没有管理员账户，系统会自动创建临时管理员：

- 用户名：`oneimg-admin`
- 密码：输出在启动日志中

> 首次登录会引导你到设置页修改管理员密码。管理员可在设置中填写对外显示的求助方式，在 API 页管理用户与上传凭证。

## 默认支持格式

### 图片格式

- `jpg`
- `jpeg`
- `png`
- `gif`
- `webp`
- `avif`
- `svg`
- `bmp`
- `ico`
- `apng`
- `tiff` / `tif`

### 视频格式

- `mp4`
- `webm`
- `mov`

> 实际可上传格式以后台策略为准。BMP 支持未压缩的 24 位样本，MOV 支持 QuickTime 标识。TIFF 在站内生成 PNG 预览。动画、图标、SVG、BMP 等不适合重编码的文件保留原件。视频能否播放取决于浏览器和编码。

## 数据与备份

生产默认在 `/app`，开发默认在项目根目录。设置 `ONEIMG_DATA_DIR` 可指定其他根目录。根目录下应同时有 `db/` 和 `uploads/`。数据库包括 `users.db`、`media.db`、`settings.db`、`apikeys.db`、`moderation_tasks.db` 和 `ip_blacklist.db`。旧版 `images.db` 仅保留为迁移快照。

**停写后做快照**。需要 Linux、Bash、rsync、flock、GNU coreutils 和 Node.js。先停止单机服务，再在项目目录运行以下命令。示例备份根目录要位于数据目录之外，由管理员单独保护。

```bash
export ONEIMG_DATA_DIR=/app
export BACKUP_ROOT=/root/oneimg-backups
node scripts/check-data.mjs "$ONEIMG_DATA_DIR" --strict
bash scripts/backup.sh
```

脚本验证数据库状态、文件长度、归属、待审任务和 SHA-256 清单。异常时返回非零，失败快照不会参与轮换。相同上传文件可使用硬链接，切勿原地修改快照。超过七天的已验证快照会轮换，至少保留上一份。请另存一份离机备份，外置密钥单独保管。

**恢复演练**。把 `SNAPSHOT` 设为上一步输出的快照目录。目标目录须尚不存在，父目录须已存在。脚本不覆盖运行库。

```bash
bash scripts/restore.sh "$SNAPSHOT" /srv/oneimg-restored
node scripts/check-data.mjs /srv/oneimg-restored --strict
```

确保服务账号能进入恢复目录、读写其子目录。恢复原有密钥环境，将新实例的 `ONEIMG_DATA_DIR` 指向恢复目录。先在隔离端口核对用户、媒体归属、公开与私有访问、通知配置和队列，再切换流量。保留原目录，禁止两个进程共用同一数据根目录。

管理员可在统计页恢复软删除的文件。回收站保留 30 天，每日清理。手动清空前先获取 `GET /api/settings/cleanup?kind=trash` 或 `kind=nsfw`，确认条目后提交对应的 `revision` 到清空接口。收到 409 时请重新展示并确认清单。

## 当前标准数据模型

系统内部以 `media` 为唯一标准，核心字段包括：

- `uuid`
- `filename`
- `originalName`
- `format`
- `mimeType`
- `mediaType`
- `size`
- `width`
- `height`
- `duration`
- `visibility`
- `ownerId`
- `ownerName`
- `ownerRole`
- `uploadedByType`
- `apiKeyId`
- `isDeleted`
- `isNsfw`
- `moderationStatus`

## 推荐验收清单

- 匿名上传开关是否正常
- 图片与视频上传是否正常
- 私有媒体直链权限是否正常
- 批量提链是否正常
- API Key 是否绑定到真实用户
- 管理员是否可管理全部媒体、用户与配置

## 已知说明

- 当前内容安全流程主要针对**图片内容**生效
- 当前版本重点是稳定性、权限正确性和一致性
- 公开且已过审的媒体响应使用 `private, max-age=0, must-revalidate` 配合 ETag（浏览器可命中 304，同时避免 CDN 覆写长 TTL 导致软删除/撤回延迟）；私有/待审/失败媒体仍使用 `private, no-store, max-age=0`。同一浏览器的同源标签页通过 BroadcastChannel 同步网页删除。旧的 CDN 长缓存要单独清理。第三方页面在同一文档中可能复用已解码像素，已下载的文件无法远程撤回。
- 构建期默认将静态资源目录版本化（`/_nuxt/v<version>-<gitSha>/`，可通过 `NUXT_APP_BUILD_ASSETS_DIR` 覆盖），避免 CDN 混用旧 JS 与新 CSS。
- 审核关闭、失败或旧任务中断时，待处理媒体不会自动公开。管理员可在统计页查看，配置可用的审核服务后重新送审。

## 隐私与出站行为（务必阅读）

- **内容安全检测会把图片发送到第三方服务**（nsfwdet.com 或自建 nsfw_detector）。涉及隐私的图片请勿开启，或自建检测服务。
- **部署提醒**：审核提供商故障时媒体保持隐藏（fail-close），不会重新公开待审内容。
- **URL 导入**会由服务端向目标地址发起下载请求（出站）；内网/回环/云元数据地址已被强制拒绝。
- **通知渠道**（Webhook/Telegram/邮件/Server酱）由管理员配置，同样禁止指向内网地址；通知密钥在数据库中加密存储。
- URL 导入默认**不再伪造 Referer/Origin** 绕过防盗链；如确需开启，设置环境变量 `ONEIMG_SPOOF_REFERER=1` 并自担合规责任。
- **生产部署请务必在后台配置固定的站点 URL（siteUrl）**，否则外链将依据请求 Host 头推断，存在被污染的风险。

### JWT 存储说明

登录令牌保存在 localStorage，有效期 7 天。退出登录只清除本机登录状态及本浏览器的播放授权，改密会撤销所有设备的旧登录。受保护视频使用最长一小时的同站 HttpOnly 播放授权，逐次验证账号和文件权限。

新部署建议独立配置两个长期随机密钥。已有部署需保留原有密钥来源，随意替换或新增主密钥可能导致旧通知配置无法解密。旧版 Webhook 地址与请求头在重新保存后加密，历史数据库记录和既有快照仍需保护。自定义消息模板请勿嵌入凭据。

## 环境变量参考

| 变量 | 说明 |
|---|---|
| `JWT_SECRET` | JWT 签名密钥（不设则自动生成并持久化到数据库） |
| `ONEIMG_SECRET_KEY` | 通知加密主密钥。未设置时优先沿用库内 jwtSecret，再回退到环境 JWT_SECRET |
| `TRUST_PROXY` | 仅在源站只接受可信反代请求，反代会覆盖 X-Forwarded-For 时设为 1。使用 CDN 时按可信来源还原访客地址 |
| `ONEIMG_DATA_DIR` | 覆盖数据/上传目录（默认 `/app/db`、`/app/uploads`） |
| `ONEIMG_SPOOF_REFERER` | `1` 时 URL 导入伪造目标站 Referer（默认关闭） |
| `NSFWDET_API_KEY` | nsfwdet 检测服务密钥（仅服务端） |
| `TELEGRAM_API_URL` | Telegram Bot API 反代地址 |

## 常见问题

### 如何重置管理员？

先停机并完成备份。以服务用户运行，确认 `ONEIMG_DATA_DIR` 指向原数据根目录。输入现有管理员用户名和新密码。脚本保留用户 ID 和文件归属，并撤销旧登录。

```bash
read -r -p '用户名 ' account
read -rs -p '新密码 ' secret
printf '%s\n' "$secret" | node scripts/reset-password.mjs "$account"
unset secret
```

## 开源协议

本项目使用 [Apache License 2.0](LICENSE)。
