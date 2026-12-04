# 开源组件更新计划（oss-watch）

> 生成：2026-12-04T07:11:35.000Z ｜ 登记组件有更新 **25** 个 ｜ 直接依赖有更新 **26** 个
> 使用：Agent 按清单组批 → 逐项升级 → 按 gate 过门禁 → 独立 AI 评审和必需检查满足后按协议 §1/§9.5 合并。破坏性/大版本升级须显著标注迁移、回归与回滚证据，按 §3 执行；人保留叫停与回滚权。

## 一、登记组件更新（待处理：AI 组批执行，独立 AI 审查与机器门禁放行）

| 组件 | 现版 | 最新 | 周期 | 门禁 | 备注 |
|---|---|---|---|---|---|
| `dsh-im 多平台 IM 接入插件` | 4.21.2 | **5.11.0** | monthly | standard | 钉钉/企微/飞书官方通道首批启用；安装走 pin 版本 + integrity 校验；观察名单（微信 iLink、Wha |
| `yaml` | 2.9.0 | **2.9.1** | monthly | standard | bundle 与技能 YAML 解析器；与 yaml-governance（治理固定解析器）同版。【2026-09-19 |
| `js-yaml` | 4.3.2 | **5.5.0** | monthly | standard | dsh CLI 配置解析依赖；随 dsh 锁定树升级。【2026-09-19】dsh 0.1.5-rc.2 声明 ^4. |
| `Commander` | 15.0.0 | **15.1.0** | monthly | standard | dsh CLI 参数解析；随 dsh 锁定树升级 |
| `Execa` | 10.0.1 | **10.2.1** | monthly | standard | 子进程调用封装（随 dsh vendor 基线声明，非本仓直接依赖）；【2026-09-19】dsh 锁定树实测仍为 1 |
| `ws` | 8.21.3 | **8.23.1** | monthly | full | WebSocket 服务端；升级后过实时通道与重连用例 |
| `Agent Client Protocol SDK` | 1.4.0 | **2.12.1** | monthly | full | 外部客户端（编辑器）接入协议；协议字段演进需与 dsh 的 acp 形态联调 |
| `NATS Server（内嵌事件总线）` | v2.11.17 | **v2.15.3** | monthly | full | 桌面进程继续使用既有 JetStream 数据目录。本批升级到 2.11 线可取到的补丁版本；跨 2.12、2.14、2 |
| `three.js` | 0.186.0 | **0.187.0** | monthly | full | 3D 渲染；与 @react-three/fiber、drei、postprocessing、three-stdlib  |
| `@react-three/fiber` | 9.7.0 | **9.8.2** | monthly | full | React 19 适配线；与 three 主版本绑定，同批升级 |
| `@react-three/drei` | 10.7.8 | **10.7.9** | monthly | full | 随 fiber/three 同批升级 |
| `@react-three/postprocessing` | 3.1.1 | **3.2.2** | monthly | full | 后处理特效；随 three 同批升级 |
| `pixi.js` | 6.5.10 | **8.23.0** | monthly | full | 当前锁 v6 线（pixi-live2d-display 兼容上限）；升级 v7/v8 必须同步替换 live2d 显示 |
| `Electron` | 44.12.1 | **45.6.1** | monthly | full | 桌面壳（正式产品形态）；升级必须过打包载荷校验、真实窗口响应式与托盘/夜班行为验收 |
| `Playwright` | 1.63.0 | **1.65.2** | weekly | full | E2E 与 computer-use 浏览器驱动共用；升级必须重建 Linux 视觉基线（CNB ui-gate 在同一 |
| `@axe-core/playwright` | 4.13.0 | **4.14.1** | monthly | standard | 与 @playwright/test 版本矩阵敏感，同批升级 |
| `typescript-governance（别名固定解析器）` | 5.9.3 | **7.0.2** | monthly | standard | 治理脚本的固定解析器，不随主 TypeScript 升级；改动需与 sync/install-ui-governance |
| `yaml-governance（别名固定解析器）` | 2.9.0 | **2.9.1** | monthly | standard | 与 sync/base-scope.json#uiGovernanceCapability.yamlDependency |
| `jsdom` | 30.1.0 | **31.0.1** | monthly | standard | DOM 测试环境；升级后跑三端单测 |
| `Node.js` | 24.23.0 | **v27.0.0-alpha.0.2.0** | monthly | full | GitHub 构建与桌面载荷锁定同一 Node 24 LTS 版本。桌面需同时更新官方摘要和随附 npm 的运行依赖锁。 |
| `pnpm` | 10.14.0 | **12.26.0** | monthly | standard | lockfile v9 格式；升级必须九仓同步（packageManager 字段），否则 frozen-lockfil |
| `npm（桌面载荷安装器）` | 11.21.3 | **12.2.3** | monthly | standard | 载荷安装器版本与 package-lock.json 绑定；升级需重跑 runtime:deps:refresh/ver |
| `Playwright（Python · computer-use 工具链）` | >=1.40.0 | **1.65.3** | monthly | standard | 与 Node 侧 @playwright/test 独立版本线；浏览器二进制由 playwright install 管 |
| `mlx-audio（既有个人克隆工位）` | 0.5.5 | **0.6.9** | monthly | standard | 保留已安装且实测的 0.5.5，女声安装器只校验版本。织伴默认使用独立 CPU ONNX 后端；现有影视和个人克隆模型配 |
| `ONNX Runtime（织伴 CPU 女声推理）` | 1.30.0 | **1.32.0** | monthly | standard | 固定并实测 1.30.0，显式 CPUExecutionProvider；导入前禁用遥测。不改 Node 或行业依赖锁。 |

## 二、执行剧本（逐项）

1. 每项单独 commit：`pnpm update <pkg>@<latest>`（工作区包用 `pnpm -C <包目录> update`）→ 更新 `oss-components.json` 的 current
2. 门禁：smoke=`pnpm typecheck`｜standard=+`pnpm test`｜full=+`pnpm suite`｜runtime-gate=+`bash scripts/dsh-gate.sh`
3. 失败立即回滚该批并在本文件标「⛔ 阻塞」；全绿 → push 并标「✅ 已发布(hash)」
4. dsh 永远单独一批；发布前建议先做仓库快照（git bundle）

## 三、新能力评估（人工裁决区 · 大版本升级必填）

> 底层升级常带来新能力而非仅修复。下列大跨度项请逐项评估「能否产品化」，结论写回本文件。

| 组件 | 跨度 | 发布说明 | 新能力线索与产品化设想（人工填写） |
|---|---|---|---|
| `dsh-im 多平台 IM 接入插件` | 4.21.2 → 5.11.0（⚠ major） | 见 repo releases |  |
| `yaml` | 2.9.0 → 2.9.1（minor/patch） | 见 repo releases |  |
| `js-yaml` | 4.3.2 → 5.5.0（⚠ major） | 见 repo releases |  |
| `Commander` | 15.0.0 → 15.1.0（minor/patch） | 见 repo releases |  |
| `Execa` | 10.0.1 → 10.2.1（minor/patch） | 见 repo releases |  |
| `ws` | 8.21.3 → 8.23.1（minor/patch） | 见 repo releases |  |
| `Agent Client Protocol SDK` | 1.4.0 → 2.12.1（⚠ major） | 见 repo releases |  |
| `NATS Server（内嵌事件总线）` | v2.11.17 → v2.15.3（minor/patch） | 见 repo releases |  |
| `three.js` | 0.186.0 → 0.187.0（minor/patch） | 见 repo releases |  |
| `@react-three/fiber` | 9.7.0 → 9.8.2（minor/patch） | 见 repo releases |  |
| `@react-three/drei` | 10.7.8 → 10.7.9（minor/patch） | 见 repo releases |  |
| `@react-three/postprocessing` | 3.1.1 → 3.2.2（minor/patch） | 见 repo releases |  |
| `pixi.js` | 6.5.10 → 8.23.0（⚠ major） | 见 repo releases |  |
| `Electron` | 44.12.1 → 45.6.1（⚠ major） | 见 repo releases |  |
| `Playwright` | 1.63.0 → 1.65.2（minor/patch） | 见 repo releases |  |
| `@axe-core/playwright` | 4.13.0 → 4.14.1（minor/patch） | 见 repo releases |  |
| `typescript-governance（别名固定解析器）` | 5.9.3 → 7.0.2（⚠ major） | 见 repo releases |  |
| `yaml-governance（别名固定解析器）` | 2.9.0 → 2.9.1（minor/patch） | 见 repo releases |  |
| `jsdom` | 30.1.0 → 31.0.1（⚠ major） | 见 repo releases |  |
| `Node.js` | 24.23.0 → v27.0.0-alpha.0.2.0（⚠ major） | 见 repo releases |  |
| `pnpm` | 10.14.0 → 12.26.0（⚠ major） | 见 repo releases |  |
| `npm（桌面载荷安装器）` | 11.21.3 → 12.2.3（⚠ major） | 见 repo releases |  |
| `Playwright（Python · computer-use 工具链）` | >=1.40.0 → 1.65.3（⚠ major） | 见 repo releases |  |
| `mlx-audio（既有个人克隆工位）` | 0.5.5 → 0.6.9（minor/patch） | 见 repo releases |  |
| `ONNX Runtime（织伴 CPU 女声推理）` | 1.30.0 → 1.32.0（minor/patch） | 见 repo releases |  |

## 四、直接依赖更新（全量清单扫描结果）

| 包 | 现版 | 最新 | 类型 | 备注 |
|---|---|---|---|---|
| `@agentclientprotocol/sdk` | 1.4.0 | 2.12.1 | dev | 随 dsh 批次 |
| `@axe-core/playwright` | 4.13.0 | 4.14.1 | dev | — |
| `@playwright/test` | 1.63.0 | 1.65.2 | dev | — |
| `@react-three/drei` | 10.7.8 | 10.7.9 | prod | — |
| `@react-three/fiber` | 9.7.0 | 9.8.2 | prod | — |
| `@react-three/postprocessing` | 3.1.1 | 3.2.2 | prod | — |
| `@types/node` | 24.19.4 | 26.6.11 | dev | — |
| `@types/three` | 0.186.0 | 0.187.0 | dev | — |
| `@types/ws` | 8.18.1 | 8.18.2 | dev | 随 dsh 批次 |
| `commander` | 15.0.0 | 15.1.0 | prod | 随 dsh 批次 |
| `electron` | 44.12.1 | 45.6.1 | dev | — |
| `execa` | 10.0.1 | 10.2.1 | dev | 随 dsh 批次 |
| `js-yaml` | 4.3.2 | 5.5.0 | prod | 随 dsh 批次 |
| `jsdom` | 30.1.0 | 31.0.1 | dev | — |
| `node-addon-require-builtin` | 0.1.9 | 0.1.10 | prod | 随 dsh 批次 |
| `pixi.js` | 6.5.10 | 8.23.0 | prod | — |
| `postprocessing` | 6.39.5 | 6.39.6 | prod | — |
| `three` | 0.186.0 | 0.187.0 | prod | — |
| `typescript-governance` | 5.9.3 | 7.0.2 | dev | — |
| `ws` | 8.21.3 | 8.23.1 | dev | 随 dsh 批次 |
| `yaml` | 2.9.0 | 2.9.1 | dev/prod | — |
| `yaml-governance` | 2.9.0 | 2.9.1 | dev | — |
| `av` | 18.1.0 | 19.0.2 | python | — |
| `numpy` | 2.5.3 | 2.5.5 | python | — |
| `opencv-python` | 5.0.0.93 | 5.1.0.95 | python | — |
| `Pillow` | 12.3.0 | 13.0.0 | python | — |

> 说明：直接依赖含传递层升级线索；批量升级前先按「登记组件」批次处理运行时关键路径，避免一次跨度过大。

## 附：复核项（未取到上游版本；AI 重试 / 人工兜底）

- `@deepseek-ai/cordis-plugin-hmr`：上游查询失败或需人工核对
- `@deepseek-ai/dsh-settings-file`：上游查询失败或需人工核对
- `@deepseek-ai/dsh-workflow-worker-thread`：上游查询失败或需人工核对

