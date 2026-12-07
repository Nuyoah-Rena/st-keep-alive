# 端到端测试

需要一个装好本插件的 SillyTavern（`enableServerPlugins: true`，监听 8000 端口）。

```bash
node test/mock.mjs > /tmp/mock.log &          # 慢速假模型 :9001 + 假 Bark :9002
MOCKLOG=/tmp/mock.log node test/e2e-server.mjs # 服务端协议测试
node test/e2e-browser.cjs                      # 浏览器测试（需要 Playwright + Chromium）
node test/e2e-recover.cjs                      # 页面刷新 / 新开标签页后的补回测试
MOCKLOG=/tmp/mock.log node test/e2e-icon.cjs   # 通知头像 + 刷新网页菜单（需开启 listen 和 basicAuthMode，账号 test/test）
```

假模型按模型名控制速度：`mock-n40-d150` = 40 段，每段间隔 150ms。
