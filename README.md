# st-keep-alive — SillyTavern iOS 切后台不断生成 + Bark 通知

在 iPhone 上发完消息就可以切去看视频、听歌、锁屏：生成在**服务器上**继续跑完，Bark 推送通知（带回复开头预览），点通知回到酒馆，错过的内容自动续传进来，正则、世界书、自动保存照常工作。**全程不占用音频**。

## 原理

酒馆原生的生成接口一发现手机断开就会中止生成。本插件分两部分：

- **服务端插件**（`server/index.mjs`）：接收前端交来的生成请求，在服务器本机回连酒馆自己的生成接口，把结果按字节缓存在内存里。手机断不断开都不影响它跑完；完成后由服务器推送 Bark。
- **前端扩展**（`index.js`）：拦截酒馆发往生成接口的请求，转交给服务端插件；连接断了（切后台、断网、反代超时）就按已收到的字节位置自动续传，回到前台时立即重连。酒馆本身感觉不到任何区别。

支持：Chat Completion（OpenAI / Claude / Gemini / 各种中转）、Text Completion、KoboldAI、NovelAI。不使用、也不接触你的 API Key。

## 安装（云服务器 + pm2 + 1Panel）

以下命令在 Termius 里 SSH 到服务器执行。`~/SillyTavern` 换成你酒馆的实际目录。

**1. 安装服务端插件**

```bash
cd ~/SillyTavern/plugins
git clone https://github.com/nuyoah-rena/st-keep-alive
```

**2. 开启服务端插件**

```bash
cd ~/SillyTavern
sed -i 's/^enableServerPlugins: false/enableServerPlugins: true/' config.yaml
grep enableServerPlugins config.yaml   # 应显示 enableServerPlugins: true
```

**3. 重启酒馆**

先看酒馆的 pm2 进程叫什么名字（`name` 那一列）：

```bash
pm2 list
```

把下面第一行的 `sillytavern` 改成你的进程名，再整段复制执行：

```bash
ST_NAME=sillytavern
pm2 restart "$ST_NAME"
sleep 3
pm2 logs "$ST_NAME" --lines 50 --nostream | grep st-keep-alive
```

看到 `[st-keep-alive] loaded v2.3.0` 即成功。

**4. 安装前端扩展**

手机打开酒馆 → 扩展（三个方块图标）→ 安装扩展 → 填入：

```
https://github.com/nuyoah-rena/st-keep-alive
```

装好后在扩展面板展开「iOS 后台保活 + Bark 通知」，应显示 **✅ 已检测到服务端插件**。

**5. 配置 Bark**

填入 Bark App 里的 Key（只要 key 那一段，不是整条网址），勾选「生成完成后推送」，点「测试 Bark」。

### 更新

同样先把 `sillytavern` 改成你的进程名：

```bash
ST_NAME=sillytavern
cd ~/SillyTavern/plugins/st-keep-alive && git pull
pm2 restart "$ST_NAME"
```

前端扩展在酒馆的扩展管理里更新。

### 1Panel 反向代理

无需额外配置：插件的响应已带 `X-Accel-Buffering: no`，OpenResty 不会缓冲；即使反代因为超时断开连接，前端也会自动续传。

## 设置说明

| 设置 | 说明 |
|---|---|
| 由服务器托管生成 | 主开关。关掉则酒馆回到原生行为 |
| 前台时阻止自动锁屏 | 盯着生成时屏幕不会自动熄灭 |
| 仅在切到后台 / 锁屏时推送 | 人在前台看着就不打扰 |
| 隐私模式 | 回复完成的通知不显示正文，标题和内容换成自定义文字（可用 `{{char}}` 代表角色名）；生成失败等系统通知照常显示原因，但标题不带角色名。需要服务端插件 v2.1.0 及以上 |
| 通知显示角色头像 | 通知左侧显示当前角色头像（群聊取发言角色），也可以填自定义头像直链。头像由 iPhone 直接从酒馆地址拉取：酒馆要能从公网用 https 访问；插件只对 `/api/plugins/st-keep-alive/icon/<随机 token>.jpg` 免鉴权放行，其余接口照常需要密码。隐私模式下不自动使用角色头像 |
| 静默生成不推送 | 摘要、表情等后台生成不发通知 |
| 级别 timeSensitive | 专注模式下也会弹出 |

## 刷新网页按钮

添加到主屏幕的酒馆（PWA）没有刷新键。插件在输入框左边第一个按钮弹出的菜单最底部加了「刷新网页」。生成中途刷新也没关系，回复会自动补回（见下）。

## 页面被刷新后自动补回

点 Bark 通知时，Safari 会新开标签页或把原页面重新加载一遍；内存紧张时 iOS 也可能直接把后台标签页重载。这些情况下原页面来不及收完回复，插件会在**打开聊天时自动补回**：

- 检测到最后一条是你的消息、而回复还在服务器上（已完成或仍在生成），就把它补进聊天，正则、思考过程、自动保存照常处理。
- 一条回复只会被一个页面补回。原来那个页面之后醒来，会自动刷新，不会拿半截内容覆盖聊天记录。
- 页面刷新 / 关闭时，酒馆原本会把收到一半的回复存进聊天，插件会拦下这次保存，等补回完整版。
- 需要 API 处于已连接状态；没连上时会提示，连上后自动补回。

目前只补回普通发送和重新生成（regenerate）；**群聊、滑动（swipe）、继续（continue）** 暂不支持补回，这些情况下页面被刷新就需要重新生成。

## 已知局限

- **酒馆服务器重启**会丢失正在进行的生成（任务缓存在内存里）。
- 完成后的结果在服务器内存中保留 30 分钟，超过 30 分钟才回到酒馆就续传不了了。

## 「替身」假滚动 / 假打字能保活吗？

不能。iOS 冻结后台网页，只看页面是否可见、是否在播放媒体，与页面内有没有滚动、输入无关；脚本合成的事件也不会被当作真人操作；而且页面一进后台，所有定时器都会冻结，「替身」自己也跟着停了。所以本插件改为让服务器扛着生成，而不是去骗系统。
