# Changelog

## 0.2.2 (2026-12-25)

- 支持 NeuroBook 0.21.x，保留 0.20.x 兼容性。
- 设置页和同步侧栏改用插件自带的提示条，解决 0.21.x 移除 SDK 的 `Banner` 后界面加载失败的问题。

## 0.2.1 (2026-12-17)

### 升级与兼容
- **适配 NeuroBook 0.20.x**：升级 `@notnotype/nb-plugin-sdk` 至 `^0.20.1`，将插件兼容范围设为 `engines.neurobook: "^0.20.0"`，解决升级到 NeuroBook 0.20 后因兼容起点提升导致插件未登记的问题。
- **采用官方 `nbooke pack` 发布规范**：补全 `license`（MIT）、`repository`、`keywords` 清单字段，升级 GitHub Actions 自动发布 `neko.s3-sync-<version>.nbook.zip` 与 `nbook-plugin.json`，支持在 NeuroBook 0.20+ 中直接通过 `Staruin/neuro-book-s3-sync` 一键安装与检查更新。

## 0.2.0 (2026-12-02)

### 新增
- **多后端同步平台架构**：保留原插件 ID（`neko.s3-sync`）与既有 S3/R2 配置，支持在「用户」层设全局默认后端，也可在「本作品」层为单部作品单独切换后端：
  - **S3 / Cloudflare R2**：原生适配 R2、MinIO、RustFS、阿里云 OSS、腾讯云 COS、Backblaze B2、AWS S3（兼容 0.1.x 既有基线）。
  - **WebDAV**：兼容坚果云、群晖/飞牛 NAS、Nextcloud、ownCloud、AList/OpenList、InfiniCLOUD；采用 `Depth: 1` 逐层列举、自动递归 `MKCOL` 建目录，并支持 Basic 与 Digest 认证自动切换。
  - **GitHub / Gitea 仓库**：纯 REST API 双向同步（无需安装 git 命令行），基于 Git Trees API 快速扫描，写入自动串行防分支冲突，天然保留完整 Git 历史版本。
  - **本地 / 挂载目录**：支持 NAS SMB 共享盘、移动硬盘及 OneDrive / iCloud 本地目录，内置自循环路径重叠保护与原子写入。
- **界面升级**：设置页按所选后端动态展示对应连接表单与快捷提示，统一「测试当前后端连接」按钮；侧栏卡片与右下角状态栏实时显示当前同步后端标签。

## 0.1.2 (2026-12-01)

### 修复与增强
- **修复冲突副本无限循环问题**：在本地 Manifest 中持久化待处理冲突记录（`pendingConflicts`，向后兼容 0.1.1 存储）：
  - 冲突副本尚在本地且远端未变时，后续同步自动跳过该文件，不再重复生成多个 `.conflict-*` 副本；
  - 手动合并进原文件并删除 `.conflict-*` 副本后，再次同步自动将本地合并结果上传覆盖云端并解除冲突；
  - 忽略引擎自动排除 `*.conflict-YYYYMMDD-HHmmss*`，绝不将冲突副本上传到 R2 污染其他设备。
- **侧栏新增单文件一键解决冲突**：每条冲突文件卡片直接提供 **「用本地覆盖云端」** 与 **「用云端覆盖本地」** 按钮，执行后自动更新基线并清理本地冲突副本。

## 0.1.1 (2026-12-01)

### 优化
- 侧栏「最近同步记录」中的触发来源标签中文化（`打开时`、`定时`、`变更自动`、`关闭时`、`离开时`、`手动`），并同步补充英文目录翻译。

## 0.1.0 (2026-12-01)

### 新增
- 初版发布，适配 NeuroBook `0.18.0+` 与 `@notnotype/nb-plugin-sdk@0.18.0`。
- 内置零依赖 AWS Signature V4 S3 / Cloudflare R2 客户端（支持 `region: auto`、`forcePathStyle`、分页列举、中文路径编码与连接测试）。
- 实现按作品粒度的三方比对双向同步引擎（`bidirectional` / `push` / `pull`），支持本地基线持久化与首次无基线同内容自动去重。
- 支持 4 种同步触发时机：打开作品时、离开/关闭时（窗口事件 + `onStop` 12 秒限时兜底）、每 N 分钟定时、可选文件变更防抖。
- 支持 4 种冲突策略（默认保留两份 `.conflict-*` 副本）与防误删保护阈值，并强制排除 `.nbook/locks/**` 与 `.nbook/storage.sqlite*`。
- 提供侧栏同步控制台（含变更预览与同步历史）、状态栏实时状态条目、命令面板快捷命令与专用设置页（AK/SK 密码脱敏与一键测试连接）。
- 提供完整的单元测试、双设备模拟集成测试及中英文双语界面（`zh-CN` / `en-US`）。
