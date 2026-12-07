---
name: semantic-browser
description: 低 Token 语义浏览器自动化与 MCP 调用规范：用紧凑的 @eN 语义快照替代昂贵截图，支持持久登录态、节区按需展开、增量 diff 与真实 Chrome 直连。适用于 AI Agent 网页 QA 测试、后台填表、多步交互与结构化信息提取。
---

# Semantic Browser（低 Token 语义浏览器 Skill）

## 核心原则

1. **先选通道**：
   - 纯公开静态页 / 接口：优先使用轻量 HTTP 抓取；
   - 需要 JS 渲染、登录态、点击、输入、上传或 E2E QA 回归：使用 `semantic-browser`（CLI 或 MCP）。
2. **默认用 `state`，不用 `screenshot`**：
   - 视觉截图每张约消耗 `1,300+` tokens 且坐标易漂移；
   - `@eN` 语义快照通常仅 `200–800` tokens，直接给出可交互控件类型、名称与 `@eN` 引用。
   - 仅在需要核查视觉排版/Canvas 时调用 `screenshot`（且只返回文件路径）。
3. **每次页面变化后必须重新 `state`**：
   - `@eN` 引用在每次 `state` 调用时会重新编号；导航、弹窗或提交表单后必须刷新 `state`，禁止复用旧 ref。
4. **遇人机验证即停（Human-in-the-Loop）**：
   - 若页面返回 `challenge` 提示，严禁无头死循环重试或尝试绕过；立即切 `browser_login` 打开可见窗口交由人工完成验证，确认后再继续。

## 标准工作流（CLI & MCP 通用）

```bash
# 1. 打开目标页面并获取概览快照
semantic-browser open https://example.com
semantic-browser state

# 2. 长页面先按 @sec_X 节区下钻，或用 --diff 只看变化
semantic-browser state --mode section --section @sec_2
semantic-browser state --diff

# 3. 精确执行交互（点击 / 输入 / 文件上传）
semantic-browser click @e3
semantic-browser type @e2 "hello" --clear --submit
semantic-browser upload @e5 ./sample.pdf

# 4. 动作后重新获取快照确认状态变更
semantic-browser state
```

## MCP 批量快路径（Real Chrome Direct 模式）

当目标站点已在日常 Chrome 中登录（macOS 需一次性开启 `Chrome 菜单 → 视图/View → 开发者/Developer → 允许 Apple 事件中的 JavaScript`）时，优先使用 `browser_real_run` 在单次调用内完成「读状态 → 点击/输入 → 回读校验」：

```json
{
  "steps": [
    { "op": "state" },
    {
      "op": "act",
      "includeState": true,
      "actions": [
        { "op": "click", "ref": "@e3" },
        { "op": "type", "ref": "@e5", "text": "test", "clear": true }
      ]
    }
  ]
}
```

## 合规与安全边界

- 仅用于授权的 QA 测试、个人效率自动化与合规网页操作，严禁用于绕过访问控制或自动化解验证码。
- 持久化浏览器 Profile 目录（默认 `~/.semantic-browser/profiles/`，权限 `700`）等价凭证，切勿提交到版本库或分享给他人。
