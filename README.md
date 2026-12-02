# dsh-work-memory-convenience — 工作记忆 + 规则插件

DeepSeek Harness（DSH）bundle 插件：给每个对话一个可切换的「工作对话模式」。
工作模式开启时，该对话会把规则文件注入上下文作为底线约束，并在会话结束时自动
做「三分类收尾」（记住 / 归档 / skill 候选）；关闭时插件完全静默、不触碰任何文件夹。

## 功能

- **按会话的工作模式开关**：每个对话的输入框上方出现「工作对话模式」开关，
  只作用于当前对话，随时可开可关。
- **左侧栏 🧠 入口面板**：随时修改三个文件夹路径（保存即时生效）+
  一键在系统文件管理器中打开任意一个文件夹。
- **三个文件夹**：
  - **持久记忆文件夹（规则层）**：工作模式开启时把文件夹下所有 `*.md`
    读入上下文作为底线规则；收尾时把「该记住的」追加进去。
  - **无用文件夹**：一次性问答（解释概念 / 查资料 / 聊生活）总结后归档进去，
    可还原、不真删。
  - **Skill 文件夹**：反复用到的工具/任务低频（前 5 次）写入候选清单，不自动安装。
- **文件命名**：写入的文件统一命名为
  `文件夹名称.当前对话名称.日期.小时.md`，方便回溯来源。
- **两个内置工具**：
  - `work_memory_save` —— 把一条「该记住的」规则/纠正/用户偏好立即写入持久记忆文件夹；
  - `work_memory_status` —— 查看工作模式状态、三个文件夹配置与规则文件数量。

## 安装

```bash
npm i dsh-work-memory-convenience
```

通过 DSH 插件管理器（plugin manager / install_bundle）把该包装进你的 profile 后，
左侧栏会出现 🧠 入口，对话输入框上方出现工作模式开关。

## 配置

- 左侧栏面板（或插件设置页）里改三个文件夹路径，保存后**即时生效**，无需重启宿主。
- 面板状态（三个文件夹路径 + 每个会话的开关状态）持久化在插件目录的
  `panel-state.json` 中；首次安装的默认路径来自 `cordis.patch.yml`
  （`memoryDir` / `archiveDir` / `skillDir`）。
- 其他可调参数（收尾分类用的 provider/model、是否低频询问 skill 等）见
  `cordis.patch.yml` 与插件 Config。

## 行为流程

1. **工作模式开启**：`agent/pre-step` 第 1 步读取规则文件夹的 `*.md`，
   以规则消息注入上下文，作为底线约束。
2. **会话结束 / 收尾**（`session/disposed`）：用 LLM 对本会话做三分类——
   - 该记住的（纠正 / 反复指令 / 用户偏好、信息、要求）→ 追加写入持久记忆文件夹的规则文件；
   - 一次性问答 → 写归档文件进无用文件夹；
   - 常用任务/工具 → 低频追加 Skill 文件夹候选清单。
3. **工作模式关闭**：整个插件不跑，三个文件夹一概不动。

## 技术要点

- Host/Client 通信走 webServer 鉴权 HTTP 路由：
  `GET/POST /work-memory/state`（state 支持 `?sessionId=` 按会话查开关）、
  `POST /work-memory/open`（打开文件夹）。
- 客户端注册 `sidebar.panellist` + `main`（左侧栏面板）与
  `conversation.input.dock`（会话内开关），纯 `React.createElement`，无构建步骤。
- 当前对话名称读取自宿主 `session_projcache` 投影文件（`record.rows.title.val`）。

## License

MIT
