# 常见工作流

## 1. 检查某个元素的真实样式

1. `list_pages`；没有页面就 `new_page`。
2. `take_snapshot`（可选 `selector` 只抓子树），或直接知道唯一选择器 / 思源语义定位。
3. `get_css_styles` 传 `selector`、uid 或思源语义字段（`blockId`/`dataType`/`dataSubtype`），按需加：
   - `computedProperties:["border-top-width","gap"]`
   - `customProperties:["--b3-theme-background","--b3-font-size"]`
   - `pseudo:"before"`（`computed`/`customProperties`/`box`/`visible` 读伪元素，`inline` 仍是宿主元素）
   - `includeMatchedRules:true`（看 CSS 来源文件、行号、声明 `value` 与每条声明自己的 `var()` 解析值 `resolved`；规则按特异性/匹配顺序由高到低分页，最终生效计算值以顶层 `computed` 为准，不输出近似 `active`），需要继承链加 `includeInherited:true`，用 `pageSize`/`pageIdx` 分页；默认过滤 user-agent 规则

例：检查菜单项颜色

```json
{"pageId":1,"selector":".b3-menu__item","computedProperties":["color","background-color"]}
{"pageId":1,"blockId":"20241201000000-abcdefg","dataType":"NodeParagraph","computedProperties":["color"]}
```

## 2. 对比桌面 / 移动端或明暗主题

- 默认 `new_page` 走桌面客户端（electron）：直接验证真实桌面壳里的表现。

```json
{}
```

- 需要浏览器前端（例如 desktop/mobile 对比）时显式传 `target:"browser"`：桌面前端 1600x1000；移动端自动使用 390x844 与 iPhone 13 设备参数：

```json
{"target":"browser","frontend":"desktop"}
{"target":"browser","frontend":"mobile"}
```

- 在同一页切换明暗 / 密度 / 视口：

```json
{"pageId":1,"theme":"dark","density":"compact"}
{"pageId":1,"viewport":"1280x720"}
```

`emulate(theme)` 会换主题样式表并等新表加载成功后再写 `data-theme-mode`；`density` 同步 `data-ui-density` 与内存 `appearance.compactMode`（不发 HTTP patch 写工作区配置）并触发 resize。回读交叉校验 DOM 属性与内存配置，不一致报 `PAGE_ACTION_FAILED` 并回滚，overrides 只在成功后提交。移动端不支持 `density:"compact"`，`new_page` 与 mobile 页 `emulate` 都会报 `INVALID_ARGUMENT`。

## 3. 悬停 / 点击后确认样式变化

1. 先读一次：`get_css_styles`；
2. `hover` 或 `click`（`includeSnapshot:true` 可直接拿新快照）；
3. 再 `get_css_styles` 读取同一目标；
4. 需要更复杂的时间序列或批量计算时，用 `evaluate_script` 一次返回 JSON。

`click` / `hover` / `fill` / `type_text` / `upload_file` / `press_key` / `drag` / `evaluate_script` 会在动作期间收集事件反馈：`navigation`、`openedPages`、`dialogs`（动作期间默认 dismiss，可传 `dialogPolicy:"accept"` + `promptText`）、`consoleErrors`（无则不返回）。`includeSnapshot:true` 附加新快照（该页旧 uid 随之失效）。`fill` 是直接设值，测 Protyle 输入链路用 `click` 聚焦后调 `type_text`；`upload_file` 支持 input[type=file] 和 filechooser 两种目标。

示例：悬停后读取颜色

```json
{"pageId":1,"selector":".b3-menu__item"}
{"pageId":1,"selector":".b3-menu__item"}
{"pageId":1,"selector":".b3-menu__item","computedProperties":["color","background-color"]}
```

## 4. 用脚本一次读取多个值

`evaluate_script` 的 `format:"function"`（默认）适合只读表达式：

```json
{"pageId":1,"function":"() => ({ title: document.title, w: innerWidth, nodes: document.querySelectorAll('*').length })"}
```

需要引用快照元素时传 `args`（uid 数组）：

```json
{"pageId":1,"function":"(el) => ({ text: el.textContent, rect: el.getBoundingClientRect().toJSON() })","args":["e5"]}
```

脚本可异步；返回 JSON 可序列化值。`format:"script"` 是 async 脚本体，必须自己 `return`：

```json
{"pageId":1,"format":"script","function":"return document.querySelectorAll('.protyle-wysiwyg *').length"}
```

## 5. 排查前端报错

1. `new_page` / `navigate_page` 后执行操作；
2. 先看动作结果是否已经附带 `consoleErrors`；popup / Electron 新窗口会自动注册，可用动作返回的 `openedPages` 或 `list_pages` 找到 `pageId`；
3. `list_console_messages`（可加 `types:["error","warning"]`）看摘要和稳定 `id`，再用 `get_console_message` 按 `id` 读取完整文本、位置、参数摘要与堆栈；
4. 插件资源 404、主题 CSS 加载失败或思源 API 请求异常：`list_network_requests` 按 `resourceTypes` / `methods` / `onlyFailed` / `urlContains` 过滤，再用 `get_network_request` 看请求/响应头、POST 数据和响应体；超大响应体返回 `preview` 与 `filePath`；
5. 原生 JS 弹窗：在 browser/CDP 目标下，动作期间用 `dialogPolicy` 控制，动作外弹窗在 `list_dialogs` 为 `pending` 并用 `handle_dialog` 处理（处理后可消除 `DIALOG_OPEN`）；Electron 桌面壳的原生同步弹窗不走 CDP，需用户在桌面手动关闭（思源 `.b3-dialog` DOM 弹窗仍可直接 click）；
6. 页面卡顿/加载慢：先 `get_performance_metrics` 看 Navigation/Paint/LCP、资源传输体积、最慢资源与 CDP 累计任务/布局耗时；需要干净加载指标时先 `navigate_page(reload)` 再读取；
7. 需要详细堆栈/计算时用 `evaluate_script` / `get_css_styles`。

## 6. 截图交付

- 只看图：`take_screenshot` 不传 `filePath`，返回 image content；超过约 2 MB 的大图会自动保存到 `os.tmpdir()/siyuan-devtools-artifacts` 并返回 `autoSaved:true` 与 `filePath`（不内联 base64）。
- 交付/批量：传 `filePath`，如 `{"pageId":1,"filePath":"shots/desktop-dark.png"}`，返回 `{filePath,bytes}`。
- 单元素：同时传 `uid` 或 `selector`，不要同时传 `fullPage:true`。

## 7. 与 vite-plugin-siyuan 联调

`vite-plugin-siyuan` 的 `vite build --watch`（项目里的 `pnpm dev`）需要思源内核已运行，它不负责启动客户端。

1. 先调用 `new_page`（默认 electron）打开思源客户端，确保内核在运行，再启动项目的 `pnpm dev`。
2. watch 期间保持客户端和 MCP/daemon 存活：`sdc stop` 或 MCP 退出会关闭由它拉起的桌面端和内核。
3. 用 `take_snapshot` / `get_css_styles` / `take_screenshot` 验收构建结果；产物变化由插件广播 `reloadUI`。
4. 验收结束后停止 watch 即可，**不要手动退出可调试的思源客户端**（不要点「退出应用」或杀进程）：保持其运行方便用户检查，也方便后续轮次继续用 `list_pages` 复用同一页面。需要释放时才执行 `sdc stop` 或让 MCP 退出（只回收它 launch 的桌面端和内核；attach 的用户客户端不会被关闭）。

已有手动启动的普通思源客户端时内核也已就绪；若接着用 devtools 的 electron 模式检查界面，仍需按硬规则处理远程调试端口。

## 8. 思源语义定位与 Accessibility 快照

- 已知块 ID：直接用 `blockId`（匹配 `data-node-id`），如 `{"pageId":1,"blockId":"20241201000000-abcdefg"}`。
- 已知节点类型：用 `dataType`（如 `NodeHeading`）并可加 `dataSubtype`（如 `h2`）；命中多个时报 `SELECTION_AMBIGUOUS`，需再加 `blockId` 或改用唯一 `selector`。
- 需要浏览器原生角色/名称（通用网页、第三方插件 UI）时：`take_snapshot` 传 `mode:"accessibility"`，再使用返回的 uid 定位；思源业务属性（`data-node-id`/`data-type`）仍以默认 `mode:"dom"` 为准。
- 严格 UID 代次：同一页面每次 `take_snapshot` 使该页旧 uid 报 `STALE_UID`（其他页面的快照不影响本页 uid）。