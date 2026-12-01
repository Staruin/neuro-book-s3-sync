# NeuroBook S3 / R2 作品同步插件 (`neko.s3-sync`)

面向 **NeuroBook v2（`0.18.0+`）** 的按作品双向同步插件，设计参考 Obsidian **Remotely Save**，原生适配 **Cloudflare R2** 以及 MinIO、RustFS、AWS S3 等任意 S3 兼容对象存储。

---

## 核心特性

- **零依赖轻量 S3 / R2 客户端**：基于 Bun 原生 Web Crypto（AWS Signature V4）与 `fetch`，原生支持 Cloudflare R2（`region: auto`、`forcePathStyle: true`、中文文件名 RFC 3986 编码），避开 AWS SDK v3 在 R2 上的 CRC32 校验兼容问题。
- **三方比对同步引擎（3-Way Sync）**：
  - 本机通过 NeuroBook `nbook.storage`（`.nbook/storage.sqlite`）独立保存本机上次同步基线，**不随作品上传**；
  - 自动区分本地修改、远端更新、单边删除与双端并发冲突；
  - 首次无基线同步时，若两端文件内容 SHA-256 一致，自动对齐基线而不产生冗余冲突副本。
- **多种自动触发方式（按作品可单独覆盖）**：
  - **打开作品时自动同步**（默认开启）
  - **定时自动同步**（每 N 分钟，默认 5 分钟，设为 0 关闭）
  - **离开或关闭时自动同步**（监听窗口离开 + 进程有序关闭 `onStop` 增量兜底，限时 12 秒，安全落在 NeuroBook 20 秒停止上限内）
  - **文件变动防抖同步**（可选，默认关闭，避免高频写入请求）
  - **手动触发**：状态栏条目、侧栏控制台（双向同步 / 预览变更 / 仅上传 / 仅下载）、命令面板。
- **写作数据安全保护**：
  - **4 种冲突策略**：默认 **保留两份（生成 `*.conflict-YYYYMMDD-HHmmss.ext` 副本）**，并可选按最新时间覆盖 / 本地优先 / 远端优先；
  - **防误删保护**：单次同步若将删除超过阈值比例（默认 50% 且 ≥ 3 个文件）或清空非空书库，自动中止并提示人工确认；
  - **严格忽略保护**：强制忽略 `.nbook/locks/**`、`.nbook/storage.sqlite*`、`.git/**`、临时文件（`*.tmp`、`~$*` 等），仅按白名单同步 `.nbook/project.json` 与 `.nbook/settings.json`；
  - **凭据隔离**：`Access Key ID` 与 `Secret Access Key` 仅允许保存在本机用户层配置中，绝不写入作品目录或上传到云端。

---

## 安装方式

### 方式一：从 GitHub Releases 直接下载安装（推荐，另一台设备免装 Bun/Node）

1. 打开本仓库的 [Releases 页面](https://github.com/Staruin/neuro-book-s3-sync/releases)，下载最新版的 `neko-s3-sync-v*.zip` 并解压，得到 `neko-s3-sync` 文件夹。
2. 在 NeuroBook 桌面版中打开 **「设置 → 插件 → 安装…」**，填入解压后的 `neko-s3-sync` 文件夹完整路径并确认（或命令行执行 `nbook plugin install <解压目录>`）。
3. **重启 NeuroBook** 后生效。

### 方式二：从源码自行构建安装

```bash
bun install
bun test
bun run typecheck
bun run build
nbook plugin install dist
```

也可以在 NeuroBook 桌面版的 **「设置 → 插件 → 安装…」** 中填入本仓库的 `dist` 目录完整路径，然后**重启 NeuroBook** 生效。

---

## Cloudflare R2 快速配置指南

1. 在 Cloudflare 控制台进入 **R2 Object Storage**：
   - 创建一个私有存储桶（例如 `my-neurobook`）；
   - 点击 **管理 R2 API 令牌（Manage R2 API Tokens）**，创建一枚具备该桶 **对象读与写（Object Read & Write）** 权限的令牌，记下 `Access Key ID` 与 `Secret Access Key`；
   - 在存储桶设置页复制 **S3 API 端点**（形如 `https://<AccountID>.r2.cloudflarestorage.com`，**不要带末尾的桶名**）。
2. 打开 NeuroBook **「设置 → 插件 → S3 / R2 同步」**（确保处于 **用户** 标签下）：
   - **S3 Endpoint 地址**：`https://<AccountID>.r2.cloudflarestorage.com`
   - **存储桶名称（Bucket）**：填写你的 R2 桶名
   - **区域（Region）**：保持 `auto`
   - **Access Key ID / Secret Access Key**：填入 R2 API 令牌
   - **使用 Path-Style 寻址**：保持开启
   - **云端基础前缀目录**：默认 `neuro-book`
3. 点击 **「测试 S3 / R2 连接」**，确认提示连接成功即可。
4. 在另一台设备安装本插件并填入相同 R2 连接信息后，新建/打开同名作品（或在「本作品」设置里将「云端作品目录名」设为一致），点击同步即可完成多设备协作。

---

## 目录结构与开发规范

```text
neuro-book-s3-sync/
├── plugin.ts                 # 插件静态描述符（声明全部设置项）
├── shared/
│   ├── contracts.ts          # 插件身份、设置项、RPC 合同与命令定义
│   ├── sync-types.ts         # 纯类型定义（快照、Manifest、计划、日志）
│   ├── ignore.ts             # 忽略规则纯函数引擎
│   ├── s3-xml.ts             # S3 ListObjectsV2/Error XML 解析与 RFC 3986 编码
│   └── sync-planner.ts       # 核心三方比对同步规划器（纯函数）
├── backend/
│   ├── s3-client.ts          # 零依赖 AWS SigV4 S3/R2 客户端
│   ├── local-fs.ts           # 本地工作区扫描与混合安全读写（WorkspaceFiles + 原子写）
│   ├── sync-runner.ts        # 并发执行器、状态机与 Manifest 管理
│   └── plugin.ts             # server（测试连接）与 project（作品全生命周期同步）入口
├── web/
│   ├── sync-store.ts         # 浏览器响应式状态与 RPC 订阅
│   ├── S3SyncView.vue        # 侧栏同步控制台
│   ├── S3SettingsPage.vue    # 设置页（脱敏密钥 + 连接测试 + 分层配置）
│   └── plugin.ts             # 浏览器双入口（工作台视图/状态栏/命令 + 懒加载设置页）
├── locales/                  # 中英文国际化目录（zh-CN / en-US）
└── tests/                    # Bun 单元测试与双设备端到端集成测试
```

### 常用开发命令

```bash
bun test              # 运行单元测试与双设备模拟同步测试
bun run typecheck     # TypeScript + Vue 严格类型检查
bun run build         # 生产构建到 dist/
bun run dev           # 生成带时间戳的开发版本构建（便于覆盖升级）
```
