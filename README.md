# NeuroBook 多云作品同步插件 (`neko.s3-sync`)

面向 **NeuroBook v2（`0.20.x / 0.21.x`）** 的按作品双向多云同步插件，设计参考 Obsidian **Remotely Save**，一套三方同步引擎原生支持 **4 种最常用存储后端**，并允许每部作品单独切换不同后端：

1. **S3 / 兼容对象存储**：Cloudflare R2、MinIO、RustFS、阿里云 OSS、腾讯云 COS、Backblaze B2、AWS S3
2. **WebDAV**：坚果云、群晖 / 飞牛 / 威联通 NAS、Nextcloud、ownCloud、AList / OpenList、InfiniCLOUD
3. **GitHub / Gitea 仓库**：免装 Git 命令行，仅凭 Personal Access Token 同步并天然保留完整 Git 历史版本
4. **本地 / 挂载目录**：NAS SMB 共享盘（`Z:\...` / `\\NAS\...`）、移动硬盘、OneDrive / iCloud 本地同步盘

---

## 核心特性

- **零第三方运行时依赖**：基于 Bun 原生 `fetch`、`crypto.subtle` 与 `node:crypto`，所有后端协议均打包为轻量单文件。
- **三方比对同步引擎（3-Way Sync）**：
  - 本机通过 NeuroBook `nbook.storage`（`.nbook/storage.sqlite`）独立保存本机上次同步基线，**不随作品上传**；
  - 切换不同后端时自动按后端标识隔离基线，绝不串用不同协议的 ETag；
  - 首次无基线同步时，两端内容 SHA-256 一致则自动对齐基线，不产生冗余冲突副本。
- **多种自动触发方式（按作品可单独覆盖）**：
  - 打开作品时自动同步 / 定时每 N 分钟自动同步 / 离开或关闭时增量兜底同步 / 可选文件变动防抖同步 / 状态栏与侧栏一键手动同步。
- **写作安全与冲突闭环**：
  - 4 种冲突策略（默认保留两份 `.conflict-*` 副本，绝不上传云端、绝不重复刷屏）；
  - 手动合并后删除副本再同步即可自动推送合并结果，也可在侧栏冲突卡片上点击 **「用本地覆盖远端」/「用远端覆盖本地」** 一键解决；
  - 防误删保护阈值 + 强制忽略 `.nbook/locks/**` 与 `.nbook/storage.sqlite*`；
  - 所有连接密钥与密码仅允许保存在本机用户层配置中，绝不写入作品目录。

---

## 安装方式

### 方式一：GitHub 一键在线安装与自动更新（推荐，NeuroBook 0.20.x / 0.21.x）

本插件使用 NeuroBook 官方 `nbooke pack` 规范发布，**无需下载解压、无需装 Bun/Node**：

- **桌面版**：打开 **「设置 → 插件 → 安装…」**，直接填入：
  ```text
  Staruin/neuro-book-s3-sync
  ```
  确认后**重启 NeuroBook** 生效，后续新版本可在插件页自动检查更新。
- **命令行**：
  ```bash
  nbook plugin install Staruin/neuro-book-s3-sync
  ```

### 方式二：离线包安装

打开本仓库的 [Releases 页面](https://github.com/Staruin/neuro-book-s3-sync/releases)，下载最新的 `neko.s3-sync-*.nbook.zip`，直接在插件页安装框或 `nbook plugin install <路径>` 中指定该 `.nbook.zip` 文件即可（无需解压）。

### 方式三：从源码自行构建安装

```bash
bun install
bun test
bun run typecheck
bun run build
bun run pack
nbook plugin install dist
```

---

## 各后端快速配置参考

打开 NeuroBook **「设置 → 插件 → 云端同步」**（在 **用户** 标签下配置连接凭据）：

### 1. Cloudflare R2 / S3
- **Endpoint**：`https://<AccountID>.r2.cloudflarestorage.com`（末尾不要带桶名）
- **Bucket**：存储桶名称；**Region**：`auto`；**Path-Style**：开启
- **Access Key ID / Secret Access Key**：具备该桶 Object Read & Write 权限的 R2 API 令牌

### 2. WebDAV（坚果云 / NAS / Nextcloud / AList）
- **服务器地址**：例如坚果云 `https://dav.jianguoyun.com/dav/`、群晖 `https://nas:5006/neurobook` 或 AList `/dav` 地址
- **用户名 / 密码**：坚果云需在网页「账户信息 → 安全选项」生成**应用专用密码**
- **认证方式**：保持 `自动（Basic 优先，自动兼容 Digest）` 即可

### 3. GitHub / Gitea 仓库
- **API 根地址**：GitHub 保持 `https://api.github.com`；自建 Gitea / Forgejo 填 `https://你的域名/api/v1`
- **Owner / Repo / Branch**：填写私有仓库名与分支（默认 `main`）
- **Personal Access Token**：GitHub Fine-grained PAT 勾选该仓库 `Contents: Read and write`；Gitea 生成具备 `repository` 读写权限的令牌

### 4. 本地 / 挂载目录
- **根目录路径**：填写已挂载的 SMB 盘（如 `Z:\NeuroBookBackup` 或 `\\NAS\Books`）或 OneDrive/iCloud 本地同步文件夹路径（不可与作品目录重叠）

配置完成后点击 **「测试当前后端连接」** 验证通过即可开始使用！
