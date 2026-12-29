# BitLumen VS Code 插件

| 插件 | 用途 |
| --- | --- |
| [GitLume](gitlume/README.md) | 浏览 Git 历史、提交图和代码归属，管理暂存与提交，使用自定义模型生成提交说明 |

## 本地开发

使用 Node.js 22.12 以上版本和 npm。可在仓库根目录执行以下命令。

```sh
npm --prefix gitlume ci
npm --prefix gitlume test
npm --prefix gitlume run package
```

调试时用 VS Code 打开 `gitlume/`，按 F5 启动扩展开发宿主。安装和使用方法见 [GitLume 使用说明](gitlume/README.md)。

## 仓库约定

插件共用根目录的 Git 历史和 [.gitignore](.gitignore)。每个插件使用同级目录，单独维护依赖、锁文件、版本号、测试与 VSIX 包。添加插件时请同时更新上方索引。
