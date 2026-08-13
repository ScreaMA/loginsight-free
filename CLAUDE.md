# Loginsight-free — 架构与本地编译运行指南

免费、单语言（TypeScript）版本。原 C++ core 已全部用 TS 重写并收成单进程：core 逻辑在 Electron 主进程内直接调用，无子进程、无 JSON 协议、无 base64。

## 仓库结构

- `electron/` — 主进程入口（`main/index.ts`）+ preload + `ipc/platform.ts`（`Platform` 前端能力 + `Backend` 进程内调用 Controller）
- `src/` — 渲染进程：Vue3 + Vite + TS
- `ipc/` — `ipc.d.ts` 协议类型（`IBackend` 接口等）
- `core-ts/` — TS core（纯逻辑，无原生模块）
  - `src/controller.ts` — 命令派发与核心逻辑（原 `controller.cpp`）
  - `src/log/{fileLog,subLog,multiFileLog,monitorLog,logTree,model}.ts` — 日志模型
  - `src/calc/search.ts` — 查找/过滤策略
  - `src/linesegment.ts` — 正则行分段
  - `src/register.ts` — 注册（永久已注册）
  - `src/main.ts` + `ipc-bridge.ts` — 独立 spawn 入口（仅 smoke 测试/调试用，Electron 不走这条）
  - `test/smoke.mjs` — core 冒烟测试；`test/assets/` — 小型测试日志
- `doc/` — 设计文档（`协议设计.md` 为原 JSON 协议，对应 `main.ts`/`ipc-bridge.ts` 的 spawn 模式）
- `electron-builder.json5` — 打包配置（无 C++ binary，自包含）

## 运行原理

### 进程内调用（核心）
`electron/ipc/platform.ts` 的 `Backend` 直接 `import { Controller } from '../../core-ts/src/controller'`，handler 收发 JS 原生值。vite build 把 `core-ts/src` 打进 `dist-electron/main/index.js`。
- **编码边界**：pattern/lines 经 `iconv.encode(s, logEncoding).toString('latin1')` 成字节串（正则偏移=字节偏移）；`getLines.content` Buffer 经 `iconv.decode(buf, logEncoding)` 还原为字符串；路径为明文字符串（Node fs 用 Unicode API，非 ASCII 路径天然支持）。
- **服务端推送**：`Backend.start()` 起 50ms 轮询 `controller.consumeAttrs()`，触发 `rangeChanged`（文件 tailing） / `disconnected`（进程退出）回调。
- **注册**：`initRegister(uid, mydir)` 直接置 `eRegistered`，`canUsePro()` 恒真，无文件大小/功能限制。

### 渲染进程
经 preload 暴露的 `window.host.ipcInvoke(who, func, ...)` → `ipcRenderer.invoke('ipc', '${who}-${func}')` → `dispatcher` 派发到 `Backend`/`Platform`。

## 本地运行

### 工具链
Node 24 / npm。打包用 `electron-builder`；无 C++ 编译，无 xmake/MSVC 依赖。

### 运行前端
```bash
cd D:/code/loginsight-free
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/   # 国内网络
npm install
npm run dev        # 启动 Vite dev server + Electron 窗口
```

### 构建 / 测试
```bash
npm run build              # vue-tsc 类型检查 + vite build + electron-builder 打包
npm run build:core-ts      # 编译 core-ts -> core-ts/dist（smoke 测试需要）
node core-ts/test/smoke.mjs   # core 冒烟测试（openFile/getLines/filter/search/mapLine/syncLogs/exportLog/openMultiFile/closeLog + 边界）
```

### 前端 Vue 版本兼容（白屏根因）
`package.json` 声明 `"vue": "^3.2.47"`，`npm install` 会装到最新 Vue 3.5.x，其默认开启的 **reactive props destructure** 会把项目里 `const { data } = defineProps()` + `toRef(data, key)` 这套 3.2/3.3 老写法当成硬编译错误，导致 `LogView.vue` 编译失败 → vite 500 → 白屏。
修复：`vite.config.ts` 的 `vue()` 插件关闭 `script.propsDestructure`。若升级 Vue/插件需重新评估。

## 关键实现点（保真）
- **字节偏移保真**：正则在 `latin1` 字节串上跑（1 字符=1 字节），与原 C++ 在原始文件字节上跑正则一致；所有偏移均为字节偏移。
- **行切分**（`findNewLine`）：行以 `\n` 结束，前置 `\r` 去除（兼容 `\r\n`/`\r\r\n`）；无尾换行的尾部片段仍索引为一行；0 字节文件打开失败（对应原 C++ 无法 mmap 0 字节）。
- **`getLines.line`**：源/父行号（`cur.index()` = `indexInBlock + block->lineBegin`，子日志 block 是父日志的）→ TS 用 `log.mapToSource(lineIdx)`；`index` 是 `from` 起算计数器。根日志二者相等。
- **`search.index`** = `log.mapToSource(matchLine)`（映射回根行号）；首行特殊处理 `fromChar` 钳位，其余行前向/反向扫描。
- **`filter`**：`SubLog` 存匹配父行号升序数组 + `myFrom`（前裁剪偏移）；`range={myFrom, myFrom+count-1}`，空则 `{1,0}`。
- **`exportLog`**：Windows 下文本模式行尾 `\r\n`（对应原 C++ `ofstream` + `endl`）。
- **`clearLog`**：操作 root，仅 `CAN_CLEAR`（MonitorLog）允许，否则 Fail `"log can't be clear"`。
- **tailing**：`FileLog` 500ms stat，增长则增量索引并激活 `DYNAMIC_RANGE` → 50ms 轮询发 `rangeChanged`；进程退出激活 `MAY_DISCONNECT` → `disconnected`。

## 网络/代理（国内）
本机 Clash 代理 `127.0.0.1:7897`。如需：
```bash
git config --global http.proxy http://127.0.0.1:7897
git config --global https.proxy http://127.0.0.1:7897
# 维护结束后可用 --unset 移除
```

## 注意事项
- `electron/main/index.ts` 的 `collectPcStatus()` 会向 `loginsight.top/api/collect` 上报遥测，网络不通时抛未捕获 rejection（非致命，可忽略或注释掉）。
- 原 C++ core 的迁移比对（`diff*.mjs`）已移除；core 正确性由 `core-ts/test/smoke.mjs` 覆盖（曾在迁移期与 C++ core 逐字节比对通过，见原 `loginsight` 仓）。
