# loginsight-free

Loginsight 的免费、单语言（TypeScript）版本。

原项目采用 Electron 前端 + C++ core 后端（子进程 + JSON over stdin/stdout）的分离架构。本版本将 C++ core 的全部逻辑用 TypeScript 重写，并收成**单进程**：core 逻辑直接在 Electron 主进程内调用，不再有子进程、JSON 协议、base64 编码。

> 本开源代码可用于学习、编译、二次开发，**但禁止用于任何商业用途**。

## 架构

- **前端**：Electron + Vue3 + Vite + TypeScript（`src/`、`electron/`、`ipc/`）
- **Core（TS）**：`core-ts/src/`，纯 TypeScript，无原生模块、无子进程
  - `controller.ts` — 命令派发与核心逻辑（原 C++ `controller.cpp`）
  - `log/fileLog.ts` / `subLog.ts` / `multiFileLog.ts` / `monitorLog.ts` — 日志模型
  - `calc/search.ts` — 查找/过滤（字符串/正则、前向/反向、大小写）
  - `linesegment.ts` — 正则行分段
  - `register.ts` — 注册（已置为永久已注册，免费版）
- **进程内桥接**：`electron/ipc/platform.ts` 的 `Backend` 直接 `import { Controller }` 调用，pattern/内容经 `iconv-lite` 在字节串与字符串间转换（保持正则偏移=字节偏移）。
- **独立 CLI**（仅用于测试/调试 core）：`core-ts/src/main.ts` + `ipc-bridge.ts` 保留原 JSON-lines 协议，供 `core-ts/test/smoke.mjs` 驱动。

## 本地运行

```bash
npm install              # 国内网络：export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
npm run dev              # 启动 Vite dev server + Electron 窗口
```

## 构建

```bash
npm run build            # vue-tsc 类型检查 + vite build + electron-builder 打包
npm run build:core-ts    # （可选）编译 core-ts -> core-ts/dist，供独立 smoke 测试用
node core-ts/test/smoke.mjs   # core 冒烟测试（需先 build:core-ts）
```

打包产物在 `release/`。`electron-builder.json5` 已移除原 C++ binary 的 `extraFiles`，打包自包含。

## 关键实现点

- **字节偏移保真**：正则在 `latin1` 字节串上运行（1 字符 = 1 字节），与原 C++ 在原始文件字节上跑正则的行为一致；行偏移/查找偏移均为字节偏移。
- **行切分**：行以 `\n` 结束，前置 `\r` 去除（兼容 `\r\n` / `\r\r\n`）；无尾换行的尾部片段仍索引为一行（与 C++ 一致）。
- **`getLines.line`**：返回**源/父行号**（非子日志自身序号）——子日志的 `line` 经 `mapToSource` 映射回父行；`index` 才是 `from` 起算的计数器。
- **文件 tailing**：`FileLog` 500ms stat 文件大小变化，追加索引后通过 50ms 轮询触发 `rangeChanged` 事件。
- **Vue 3.5 兼容**：`vite.config.ts` 关闭 `propsDestructure`，避免 3.2/3.3 老写法在 3.5 下编译失败导致白屏。
