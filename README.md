# magpie-antigravity

把 [Antigravity (antigravity.google)](https://antigravity.google) 的模型与 API 接入 [Magpie](https://usemagpie.ai/)。底层走 OpenRouter 兼容端点，适合批量导入 OpenRouter/Antigravity `sk-or-` Key 并管理额度。

## 安装

本地路径（开发/私有部署）：
```sh
magpie plugin on "C:\path\to\magpie-antigravity"
# 或
magpie plugin add C:\path\to\magpie-antigravity
```

GitHub 发布后：
```sh
magpie plugin on github:cat-clash/magpie-antigravity
```

装好后确认：
```sh
magpie plugin list | findstr antigravity-openrouter
```

## 批量导入 Key

支持两种格式（GUI「Import accounts from a file…」或 CLI）：
- `api_keys.json`：`{"provider":"openrouter","count":N,"keys":[{"key":"sk-or-…","email":"…","label":"…"}]}`（由 `api-registrar/clerk_hybrid.py` 生成）
- `keys.txt`：每行一个 `sk-or-…`，可加 `#` 注释与空行

CLI 导入：
```sh
magpie accounts import antigravity-openrouter api_keys.json --yes
```

验证：
```sh
magpie accounts --json   # 应看到 antigravity-openrouter 下的所有账号
magpie provider test antigravity-openrouter
```

## 插件选项

写在 `plugins.json` 对应项的 `options`：
- `referer`：HTTP-Referer，默认 `https://antigravity.google`
- `title`：X-OpenRouter-Title，默认 `antigravity`
- `sort`：补全 `provider.sort`（price/throughput/latency）
- `freeOnly`：true 时只列免费号能直接调用的零价模型

## 发布到 GitHub

```sh
# 在本目录初始化仓库并推送
git init
git add -A
git commit -m "chore: add magpie-antigravity plugin v0.1.0"
git remote add origin https://github.com/cat-clash/magpie-antigravity.git
git branch -M main
git push -u origin main
```

推送完成后即可用 `magpie plugin on github:cat-clash/magpie-antigravity` 安装。

## 行为说明

- 模型目录来自 OpenRouter `/api/v1/models`（公开端点），前 10 分钟内跨账号共享一次。
- 每个账号单独探测 `/api/v1/key`，失效 Key 标记 401/403。
- 批量导入最多 100 条，超出请拆文件；验证并发 8，429/5xx 自动退避重试。
