# A股分析面板

手机版 A股实时技术分析面板。

主要功能：

- A股大盘与全球市场
- 早盘集合竞价选股
- 盘中自适应选股
- 尾盘隔夜策略
- 连板梯队、自选股和K线分析
- 资金流向、龙虎榜及财经日历

本工具仅用于行情分析和策略复盘，不构成投资建议。

竞价归档工作流：工作日北京时间 09:25 起自动更新，节假日按 `trading-holidays.json` 自动跳过。
09:25 实时生成的定稿会标记为实盘记录；收盘后补算的历史数据统一标记为「回填重建（仅复盘）」，不会伪装成当天发布过的推荐。

## iPhone / iPad 当作 App 安装（PWA）

1. 用 Safari 打开 https://yuovo.github.io/a-share-analysis-panel/
2. 点底部“分享” → “添加到主屏幕” → “添加”
3. 之后从主屏幕图标启动：全屏无地址栏，名称“A股智研”，带离线外壳缓存（`sw.js`）与独立启动画面配置（`manifest.json`）

说明：这是无需上架 App Store 的“主屏幕 Web App”。真实 `.ipa`（Xcode/Capacitor 打包、签名、TestFlight）需要 Mac 和 Apple Developer 账号。
