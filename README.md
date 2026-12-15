# 个人工作台（Personal Workspace）

零构建的纯本地个人工作台：一个 `index.html` 作为唯一入口，包含三栏仪表盘主页与五个模块内嵌视图（任务管理 / 项目总览 / 文件归档 / 知识库 / 设置中心）。冷灰蓝液态玻璃风格，支持亮/暗主题、全文检索、浏览器本地存储与可选的本地目录自动同步。

> 无服务端、无构建步骤、不上传任何数据到第三方。数据默认只在本机浏览器，可选择授权本地目录后自动落盘为 JSON 文件。

---

## 快速开始

**方式 A —— 直接打开**
用 Chrome / Edge 打开 `index.html` 即可使用（File System Access API 在 `file://` 下可能受限，建议用方式 B）。

**方式 B —— 本地服务（推荐，支持目录授权自动同步）**

需要 Node.js（仅用于启动本地静态服务与文件打开桥接）。

```bash
# 安装依赖（首次）
npm install

# 启动：8080 静态站点 + 8081 本地文件打开桥接
npm start
# 或 Windows 下直接双击 / 运行：
#   powershell -ExecutionPolicy Bypass -File .\start-workspace.ps1
```

然后浏览器访问 <http://127.0.0.1:8080/>。

- `start-workspace.ps1` 会自动检测 8080/8081 端口、按需启动服务并打开浏览器；根目录由脚本所在位置推导，克隆到任意路径都可用。
- 加 `-NoBrowser` 参数可只启动服务不弹浏览器。
- 8081 服务用于在工作台里点击本地文件时，用系统默认程序（文本走 Notepad++，Office/WPS 文档走对应 WPS 程序）打开；白名单限制在项目目录内。

---

## 页面结构

| 视图 | 入口 | 说明 |
|------|------|------|
| 主页 | `index.html` | 三栏仪表盘：任务看板 + 3D 项目卡片堆 + 甘特图 + 智能详情 |
| 任务管理 | `?view=task` | 完整任务 CRUD、四状态看板拖拽、三张 SVG 统计图 |
| 项目总览 | `?view=proj` | KPI 环、时间轴、组合墙、关系图四种可视化 + 里程碑 |
| 文件归档 | `?view=note` | 笔记/资料归档，正文参与全文检索，网格/列表/思维导图三视图 |
| 知识库 | `?view=kb` | 知识条目、AI 沉淀（来源 DOC ID 回溯）、全文检索 |
| 设置中心 | `?view=set` | 品牌标识、主题/密度/启动视图、AI 服务、数据同步、检索、模块偏好、隐私、备份 |

侧栏点击即可在各内嵌视图间切换，URL 的 `?view=` 参数会保留，刷新后仍在当前页。

**品牌自定义**：设置中心 →「通用外观」→「品牌标识」，可修改侧栏 Logo 缩写、品牌名称、副标题，保存后侧栏、浏览器标题与页签图标即时更新。

---

## 数据存放

- **浏览器存储（默认）**：数据存在 localStorage，刷新不丢失。
- **本地目录自动同步（推荐）**：设置中心 →「数据同步」→ 点「授权数据目录」选择项目根目录一次，之后新增/编辑/删除会自动落盘为真实 JSON 文件，可用编辑器和 Grep 检索。句柄存入 IndexedDB，刷新免重复授权。

| 模块 | 数据文件 | localStorage key |
|------|----------|------------------|
| 任务 | `data/tasks.json` | `pw_tasks_v1` |
| 项目 | `data/projects.json` | `pw_projects_v1` |
| 文件归档 | `data/notes.json` | `pw_notes_v1` |
| 知识库 | `data/knowledge.json` | `pw_kb_v1` |

目录授权后会在 `data/` 下生成 `_index.json` 与按项目拆分的检索副本目录（`proj_<id>__<hash>/`）。运行时以全局 JSON / localStorage 为准，项目目录仅用于按项目检索。

**同步机制**：按记录 `id` 增量合并（同 id 取 `updated_at` 较新者，本地独有保留），并带「清空世代」墓碑标记防止已删除记录复活。设置中心提供「诊断同步状态」「从磁盘重新合并」用于排查。

---

## 控制台检索 API

打开浏览器控制台可直接调用：

```js
WorkspaceTasks.search({q:'关键字', priority:'P0'})
WorkspaceTasks.all(); WorkspaceTasks.stats()
WorkspaceProjects.search({q:'关键字', status:'active'})
WorkspaceNotes.search({q:'关键字', category:'技术笔记'})
```

三个模块通过「项目 ID」字符串关联：项目模块定义 ID，任务/笔记在「所属项目」填相同值即关联。检索支持技术术语紧凑匹配（`SHA-256` ↔ `sha256`）与中文单字/二元组索引。

---

## 目录结构

```
.
├── index.html              唯一入口页（含全部内嵌视图与样式逻辑）
├── start-workspace.ps1     Windows 一键启动脚本
├── package.json            依赖与启动命令
├── lib/
│   ├── sync.js             本地目录同步 / 增量合并 / 世代墓碑
│   ├── search-core.js      倒排索引检索核心
│   ├── module-prefs.js     模块偏好
│   ├── open-file-server.js 本地文件打开桥接服务（8081）
│   └── focus-notepad.ps1   窗口激活辅助
├── data/                   JSON 数据副本（.gitignore 已忽略运行时内容）
├── docs/                   设计文档
├── design/                 设计资产
└── .gitignore
```

---

## 限制

- 纯本地网页，数据只在本机，不跨设备同步，无后台提醒。
- 目录授权依赖 File System Access API（Chrome/Edge）；不支持时降级为浏览器存储 + 导出。
- 「项目存储路径」只能指定授权目录下的子目录名，浏览器无法凭绝对路径直接写盘。
- 无服务端，不上传数据到第三方。

## 许可

自用项目，可按需要修改使用。
