# EditLume AI

EditLume 在 VS Code 中提供行内代码补全和同文件的下一处编辑建议。输入时，光标处会显示可接受的灰字。修改字段名或函数参数后，EditLume 可以标出另一处相关代码，供你预览和确认。两项功能可共用一个 API，也可分别指定服务地址、协议、模型和密钥。

## 安装

需要 VS Code 桌面版 1.95 或更高版本。EditLume AI 的扩展标识为 `bitlumen.editlume-ai`。在「扩展」视图的「…」菜单中选择「从 VSIX 安装」，打开 `editlume-ai-0.1.1.vsix`。也可以在安装包所在目录执行以下命令。

```sh
code --install-extension editlume-ai-0.1.1.vsix
```

如果安装过其他标识的 EditLume，请先禁用旧扩展，避免命令冲突和重复请求。原有 `editlume.*` 设置继续生效，切换后请按需重新输入 API Key。

## 配置模型

1. 打开受信任的工作区，点击状态栏的「配置 EditLume」，或从命令面板运行「EditLume: 配置 API 和模型」。
2. 如果共用接口，选择「自动补全和下一处编辑」，填写一组地址和密钥，分别输入两个模型 ID。若使用不同服务、协议或密钥，分别为每个功能运行向导。也可以只配置其中一项。
3. 选择协议并输入地址。确认最终请求地址后，输入模型 ID 和 API Key。密钥只填原值，无需添加 `Bearer` 前缀。保存后，所选功能会启用并可自动发送代码片段。
4. 运行「EditLume: 测试模型连接」，分别验证两项功能。测试使用内置示例，检查响应格式，可能产生 API 费用。

| 协议 | 默认追加的路径 | 适用功能 |
| --- | --- | --- |
| `chat` | `/chat/completions` | 自动补全、下一处编辑，适用于 OpenAI 兼容服务 |
| `responses` | `/responses` | 自动补全、下一处编辑，适用于 Responses API |
| `fim` | `/completions` | 仅自动补全，接口需接受光标前文 `prompt` 和后文 `suffix` |

基础地址需包含服务要求的版本路径。例如，选择 `chat` 并填写 `https://api.example.com/v1` 后，请求会发往 `https://api.example.com/v1/chat/completions`。已填写完整标准端点时不会重复追加路径。若网关使用自定义路径，选择「使用完整自定义地址」，或将对应的 `exactUrl` 设为 `true`。

## 在编辑器中使用

| 操作 | 使用方法 |
| --- | --- |
| 接受行内补全 | 在表达式、注释或函数体中输入后稍作停顿。按 `Tab` 接受灰字，按 `Esc` 忽略。沿着灰字继续输入时，编辑器可显示剩余建议。 |
| 跳转并接受下一处编辑 | 状态栏显示建议所在行时，按一次 `Tab` 跳转。核对改动后，再按一次 `Tab` 接受，或按 `Esc` 取消。 |
| 对比修改前后的代码 | 悬停在标记处，或运行「EditLume: 预览下一处编辑的差异」。跳转到多行或较长的修改时，会自动打开只读差异视图。 |
| 手动触发 | 运行「EditLume: 立即触发自动补全」或「EditLume: 预测下一处编辑」。将对应的 `auto` 设为 `false` 可仅保留手动触发。 |
| 暂停或恢复 | 点击状态栏的 EditLume，选择「暂停建议」或「恢复建议」。该操作仅影响当前窗口。 |

灰字、IntelliSense 建议列表和代码片段优先使用 `Tab`。若要让下一处编辑单独使用快捷键，将 `editlume.nextEdit.useTab` 设为 `false`，用 `Alt+]` 跳转、`Alt+Enter` 接受。也可点击状态栏的行号提示执行对应操作。

例如，把一处 `user.name` 改成 `user.displayName` 后，模型可能建议同步修改同一文件中的 `console.log(user.name)`。跳转和预览都不会写入文件。确认后只替换标记的范围，一次撤销即可恢复。移动光标、修改文档或切换编辑器会使当前建议失效。分栏查看同一文件时，在非活动分栏移动光标不会取消当前分栏的行内补全。

## 设置示例

在设置页搜索 `@ext:bitlumen.editlume-ai`。下面的用户级 `settings.json` 示例分别为两个功能指定模型。请将域名和模型 ID 替换为服务商提供的值，再通过「EditLume: 设置或更换 API Key」录入密钥。

```json
{
  "editor.inlineSuggest.enabled": true,
  "editlume.completion.baseUrl": "https://fast.example.com/v1",
  "editlume.completion.protocol": "chat",
  "editlume.completion.model": "your-completion-model",
  "editlume.nextEdit.baseUrl": "https://edit.example.com/v1",
  "editlume.nextEdit.protocol": "responses",
  "editlume.nextEdit.model": "your-edit-model",
  "editlume.exclude": ["**/private/**", "**/*.internal.ts"],
  "editlume.requestsPerMinute": 30
}
```

以下设置分别使用 `editlume.completion.` 和 `editlume.nextEdit.` 前缀。

| 参数 | 自动补全默认值 | 下一处编辑默认值 | 用途 |
| --- | --- | --- | --- |
| `enabled` | `true` | `true` | 控制功能开关，未配置地址或模型时不会请求服务 |
| `auto` | `true` | `true` | 停止输入后自动请求建议 |
| `debounceMs` | 220 | 800 | 自动请求前的等待时间，单位为毫秒 |
| `timeoutMs` | 6000 | 12000 | 单次请求的超时时间，单位为毫秒 |
| `maxTokens` | 256 | 1024 | 单次生成的 token 上限 |
| `stream` | `true` | `true` | 请求 SSE 流式响应，接收并校验完成后一次显示建议 |

## 隐私与用量

- **传输范围**　自动补全默认最多发送光标前 4500、后 1500 个字符，可通过 `prefixChars` 和 `suffixChars` 调整。下一处编辑使用当前文档最多 5 条近期修改和 6 个候选片段，每个片段最多 1000 个字符。修改记录包含修改前后的文本，可能包括已删除的原文。未保存的代码也可能发送，短文件可能完整落入上下文范围。
- **下一处编辑**　将 `editlume.nextEdit.includeHistory` 设为 `false`，手动和自动预测都只发送当前文档的候选片段。默认保留替换前后的文本，遇到纯删除记录会省略该条和更早的历史。等待自动预测时主动跳转光标会取消待发送的请求。修改记录或候选片段中识别到疑似凭据时会停止该次预测。检测无法覆盖所有密钥格式，删除文本也无法撤回已发出的请求。
- **文件排除**　不受信任的工作区禁用扩展。EditLume 跳过常见环境文件、私钥、凭据文件、`settings.json` 以及超过 30 万个 UTF-16 代码单元的文档。路径规则无法识别源代码中硬编码的密钥。处理敏感代码前，请先设置 `editlume.exclude` 或暂停建议。
- **连接与密钥**　连接设置由用户或远程主机配置，工作区设置无法覆盖。远程接口要求 HTTPS 和 API Key，本机回环地址允许 HTTP 和空密钥。地址不能包含用户名、密码、查询参数或片段。扩展不跟随重定向。API Key 保存在 VS Code 密钥存储中，按功能和最终请求地址绑定。切换端点后请为该端点设置密钥。运行「EditLume: 清除 API Key」可删除指定功能的密钥。
- **请求与费用**　两项功能在每个窗口合计默认每 60 秒最多发送 30 次请求，连接测试也计入。运行「EditLume: 查看本次会话统计」可以查看请求次数、响应耗时、缓存命中、采纳次数和已知的 token 用量。服务未返回用量或请求被取消时，仍可能产生费用。

## 常见问题

- **配置向导保存失败**　检测到其他窗口修改相关设置或密钥时，向导会停止保存。保存失败时会尝试恢复本次更改。请核对各功能的地址、模型和密钥，再启用建议。批量清除密钥时，已清除的密钥不会恢复，失败项可单独重试。
- **建议被丢弃**　如果模型返回未完成、拒绝生成的结果，或在建议中回传当前 API Key，EditLume 会丢弃本次回复。含有异常控制字符或双向文本控制符的代码也不会写入编辑器。
- **没有灰字**　确认已启用 `editor.inlineSuggest.enabled` 和 `editlume.completion.enabled`，检查工作区信任状态与文件排除规则。悬停在状态栏的 EditLume 上可查看连接错误。
- **请求失败或超时**　核对协议、最终地址和模型 ID。若服务不支持 SSE，请关闭相应的 `stream`。推理模型可能需要更大的 `maxTokens` 或更长的 `timeoutMs`。
- **没有下一处编辑建议**　模型可以返回 `{"edit":null}`。如果响应格式错误、目标原文无法唯一定位、建议直接撤销刚才的修改或文档已经变化，EditLume 会丢弃该建议。

## 从源码打包

使用 Node.js 22.12 或更高版本和 npm，在 `editlume/` 目录中执行以下命令。

```sh
npm ci
npm test
npm run test:vsix
```

验证通过后，当前目录只保留最新的 `editlume-ai-<版本号>.vsix`，自动清理 `out/`、`dist/` 和当前目录的 `*.tsbuildinfo`。替换或删除前会核对包内发布者、插件名和版本。验证失败时保留原包和构建现场。单独执行 `npm run package` 只打包，不验证或清理。

构建时会校验并同步仓库中的 `branding/marketplace/editlume/icon.png`，无需手动复制图标。

用 VS Code 打开该目录，按 F5 可启动扩展开发宿主。

| 验证命令 | 用途 |
| --- | --- |
| `npm run test:host` | 在扩展开发宿主中验证行内补全、独立模型请求、差异预览、接受、取消和撤销。 |
| `npm run test:vsix` | 重新打包，在隔离的 VS Code 配置中安装 VSIX 并验证相同流程。 |

宿主测试使用临时工作区和本机模拟服务。测试行内建议时请让测试窗口保持前台焦点，切换窗口可能使输入或补全等待超时。若未找到桌面版 VS Code，可通过环境变量 `EDITLUME_CODE` 指定可执行文件。
