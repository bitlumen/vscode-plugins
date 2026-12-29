# BitLumen · 萤火品牌资源 v1.0.0

这是萤火系列的首个正式版本，使用生成式 AI 辅助制作，详见[创作说明](LICENSE.md#创作说明)。品牌版本独立于各插件的版本。后续升级品牌时，再记录版本、变更内容和受影响的素材。

在本地打开 [视觉指南](index.html) 可切换深浅底、复制色值和下载单项素材。也可直接查看[浅底总览](overview.png)、[深底预览](dark.png)和[应用示例](applications.png)。

使用前请阅读[品牌资源许可](LICENSE.md)和[品牌标识使用规范](../TRADEMARK.md)。项目介绍、媒体报道和社区推荐可按许可使用原版图形并等比缩放。

## 选择素材

| 需要的内容 | 位置与用法 |
| --- | --- |
| 品牌或插件标志 | [marks](marks) 中的同名 SVG 是彩色矢量母版。印刷或单色环境选 `-ink` 墨蓝版或 `-white` 反白版 |
| 插件中心图标 | [GitLume](marketplace/gitlume/icon.png) 与 [EditLume](marketplace/editlume/icon.png) 各有独立 256 × 256 透明 PNG。同一目录下提供 `icon-128.png` |
| 网页或文档插图 | [png](png/) 下按名称和边长选用 16、24、32、48、64、128、256、512、1024 像素的正方形 PNG |
| 图文组合 | [lockups](lockups) 内每款都有 SVG、透明 PNG 两种格式。浅色背景选 `-light`，深色背景选 `-dark`。文字已转为路径，无须安装字体 |
| 项目封面与 README | [banners](banners) 中三张 1600 × 480 横幅均有可编辑 SVG 及 PNG。插件商店的图标字段请使用方形 PNG |
| 颜色 | [palette.css](palette.css) 中提供可复制的 CSS 变量 |

## 图形与排版

BitLumen 使用单翅萤火虫。GitLume 右侧的三枚节点表示提交分支。EditLume 的笔尖朝右上方，四角星与笔尖之间保留一小段空隙，表示智能编辑。

- 保持原始比例和透明边距。与标题或其他图形并排时，建议在标志可见轮廓外留出至少一个触角高度的空间。
- 小于等于 32 px 时，优先用对应尺寸的 PNG 或 `-compact.svg`。小尺寸版加粗触角和分支、放大星芒，将笔尖与笔身合为同色。16 px 主要靠整体轮廓区分产品。
- 图文组合适合页眉和署名。空间紧张时保留独立图标，产品名用界面文字显示。中文界面建议使用系统无衬线字体，常规字重用于正文，半粗用于标题。
- 浅底优先用墨蓝文字，深底用纯白文字。杏橙用于强调图形，避免大段浅底橙色正文。

## 配色

| 色名 | HEX | 用途 |
| --- | --- | --- |
| 湖蓝 | `#2886C7` | 身体、触角 |
| 天蓝 | `#87D1F2` | 单翅 |
| 杏橙 | `#FFAF49` | 尾灯、分支、魔笔、字标圆点 |
| 暖白 | `#FFF6E7` | 笔尖与暖色底 |
| 墨蓝 | `#112D46` | 文字、单色标志、深色底 |
| 雾白 | `#F3F9FD` | 浅色底 |
| 纯白 | `#FFFFFF` | 眼睛、反白字标 |

## 官方扩展的 Marketplace 图标

[扩展清单规范](https://code.visualstudio.com/api/references/extension-manifest)要求图标至少为 128 × 128 像素，高分屏使用 256 × 256。[发布指南](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)建议将 PNG 包含在扩展中，通过相对路径引用。发布工具不接受 SVG 作为插件图标。

1. 官方扩展维护者可从 `marketplace/<插件名>/icon.png` 选取对应图标，复制到插件目录下的 `images/icon.png`。第三方插件请使用自己的标识。
2. 在该插件的 `package.json` 顶层加入下面的字段，并把 `images/icon.png` 追加到现有 `files` 数组。保留原有构建文件列表。
3. 打包后检查 VSIX 内的 `extension/images/icon.png`，再验证扩展列表显示效果。

```json
{
  "icon": "images/icon.png"
}
```

各尺寸 PNG 由矢量母版导出。每个扩展只需引用一个图标文件。
