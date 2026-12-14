# AngelBot 桌面试用

## 启动

双击 `Start Trial.cmd` 或 `AngelBot Trial.exe`。首次运行会在同级目录新建 `trial-data`，需要能写入这个目录，也需要系统已安装 WebView2。窗口与托盘会显示「AngelBot · 桌面试用」。

试用的数据库、模型配置、WebView 缓存和日常工作目录均在 `trial-data`。模型凭据使用独立的 Windows 凭据服务，首次请在试用版设置模型。原安装和原会话资料由通常的 AngelBot 入口管理。请使用合成数据试用。试用版不提供 Windows 开机启动。

## 退出与回退

在试用托盘图标上右键选择 `Quit`。桌宠启用时，关闭主窗口只会隐藏窗口；要结束试用进程请选择 `Quit`。

再从原来的快捷方式或开始菜单打开 AngelBot，即回到原版本。要保留试用记录就保留整个文件夹。试用数据与普通版没有自动同步，回退不需要迁移或还原普通版的数据库。

## 构建和验证

在源码目录运行：

```powershell
npm run tauri -- build --no-bundle --config src-tauri/tauri.desktop-trial.conf.json --features desktop-trial
pwsh -File scripts/windows_trial.ps1 -BuiltExecutable src-tauri/target/release/angelbot.exe -TrialDirectory C:/path/AngelBot-Trial
pwsh -File scripts/windows_trial.ps1 -Verify -TrialDirectory C:/path/AngelBot-Trial
```

如指定了 `CARGO_TARGET_DIR`，请将第 2 行的可执行文件参数指向对应的 release 输出。旧构建或已存在的试用目录可保留，打包请选择一个新目录。验证工具启动并关闭它自己创建的试用窗口两次，核对包的 SHA-256、独立数据库和 WebView 数据目录、默认工作目录、正常关闭和重开，以及原有 AngelBot 开机启动项的值。验证在新目录执行，需要 Python 3；已打开试用版时请先退出试用版。
