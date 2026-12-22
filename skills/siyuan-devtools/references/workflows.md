# 常见工作流

## 1. 检查某个元素的真实样式

1. `list_pages`；没有页面就 `new_page`。
2. `take_snapshot`（可选 `selector` 只抓子树），或直接知道唯一选择器。
3. `get_css_styles` 传 `selector` 或 uid，按需加：
   - `computedProperties:["border-top-width","gap"]`
   - `customProperties:["--b3-theme-background","--b3-font-size"]`
   - `pseudo:"before"`（`computed`/`customProperties`/`box`/`visible` 读伪元素，`inline` 仍是宿主元素）

例：检查菜单项颜色

```json
{"pageId":1,"selector":".b3-menu__item","computedProperties":["color","background-color"]}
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

`emulate(theme)` 会换主题样式表并等新表加载，不会出现半套样式的闪烁。

## 3. 悬停 / 点击后确认样式变化

1. 先读一次：`get_css_styles`；
2. `hover` 或 `click`（`includeSnapshot:true` 可直接拿新快照）；
3. 再 `get_css_styles` 读取同一目标；
4. 需要更复杂的时间序列或批量计算时，用 `evaluate_script` 一次返回 JSON。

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
2. `list_console_messages`（可加 `types:["error","warning"]`）查看错误；
3. 需要详细堆栈/计算时用 `evaluate_script` / `get_css_styles`。

## 6. 截图交付

- 只看图：`take_screenshot` 不传 `filePath`，返回 image content。
- 交付/批量：传 `filePath`，如 `{"pageId":1,"filePath":"shots/desktop-dark.png"}`，返回 `{filePath,bytes}`。
- 单元素：同时传 `uid` 或 `selector`，不要同时传 `fullPage:true`。

## 7. 与 vite-plugin-siyuan 联调

`vite-plugin-siyuan` 的 `vite build --watch`（项目里的 `pnpm dev`）需要思源内核已运行，它不负责启动客户端。

1. 先调用 `new_page`（默认 electron）打开思源客户端，确保内核在运行，再启动项目的 `pnpm dev`。
2. watch 期间保持客户端和 MCP/daemon 存活：`sdc stop` 或 MCP 退出会关闭由它拉起的桌面端和内核。
3. 用 `take_snapshot` / `get_css_styles` / `take_screenshot` 验收构建结果；产物变化由插件广播 `reloadUI`。
4. 验收结束后停止 watch 即可，**不要手动退出可调试的思源客户端**（不要点「退出应用」或杀进程）：保持其运行方便用户检查，也方便后续轮次继续用 `list_pages` 复用同一页面。需要释放时才执行 `sdc stop` 或让 MCP 退出（只回收它 launch 的桌面端和内核；attach 的用户客户端不会被关闭）。

已有手动启动的普通思源客户端时内核也已就绪；若接着用 devtools 的 electron 模式检查界面，仍需按硬规则处理远程调试端口。