# OJ 双队闯关活动

活动位于 `activity/team-duel` 分支。活动服务通过 HTTP 访问现有 OJ，使用自己的域名、Node 24 进程和 SQLite 数据目录。

## 独立部署

在部署主机上为活动单独克隆一份代码，然后安装前端依赖。

```sh
git clone --single-branch --branch activity/team-duel https://github.com/Tishow-Liuche/swufe.OJ.git swufe-oj-activity
cd swufe-oj-activity
npm --prefix packages/frontend ci
```

1. 将 `.env.example` 复制为本目录的 `.env`。填写实际 `OJ_BASE_URL`、`ACTIVITY_PUBLIC_ORIGIN` 和私有活动数据目录。`ACTIVITY_ADMIN_SECRET` 使用至少 24 字符的随机口令，`ACTIVITY_SESSION_KEY` 使用 32 字节随机密钥的十六进制值。两者分别生成，可用 `node -p "require('node:crypto').randomBytes(32).toString('hex')"`。活动账号密码在管理页输入。
2. 在仓库根目录运行 `npm --prefix packages/frontend run activity:build`。自定义子路径时，构建环境与 `.env` 中的 `ACTIVITY_BASE_PATH` 使用同一个值。将 `packages/frontend/dist-activity/` 与本目录部署到同一主机，或者用 `ACTIVITY_ASSETS_DIR` 指定构建产物的路径。
3. 运行 `npm --prefix packages/activity start`，由进程管理器维持一个服务实例。SQLite 数据文件及其 WAL 位于活动数据目录。活动服务默认绑定 `127.0.0.1:4080`。将 `Caddyfile.example` 加入独立域名配置，设置 `ACTIVITY_DOMAIN` 和子路径，Caddy 会保留路径转发给活动服务。
4. 打开 `/activity/manage/`，输入活动管理口令。绑定任一队的 OJ 教师或管理员账号后，就能搜索并导入状态为「比赛预备」的本地题。两队都绑定后才能开始波次，也可以使用两个不同的教师账号。活动通过 OJ 的验题接口提交。将三个固定链接分别发给两台答题电脑和大屏。本次活动期间可以重复打开这些链接。正式开场前可以用活动账号试交一道预备题，核对当前部署的接口、语言和账号权限。两台主机的时钟使用同一时间源。

题目状态在 OJ 的录题或历史录题页设置。题目创建者、管理员或有发布权限的账号可将题目设为「比赛预备」。旧题池中此前导入的公开题可以在 OJ 改好状态后重新导入。

大屏的测试点颜色对应 OJ 已返回的点位。队伍共享题单，成绩取活动提交的首次 AC。某发提交在发往 OJ 后断线且没有取得提交编号时，队员可显式重交。波次作废后可以重新抽题。两队原来的 OJ 评测记录继续遵循 OJ 的留存规则。

## 活动结束后下线

1. 在管理页完成或作废当前波次，然后解除两队的 OJ 账号绑定。
2. 移除 Caddy 中的活动域名配置并重新加载 Caddy，停止活动的 Node 进程并取消其自动启动。用原管理页和大屏链接确认活动入口已下线。
3. 按留存需要备份活动数据，再清理活动专用的部署目录、环境文件和 SQLite 数据目录。
4. 如果活动代码也无需保留，可在 GitHub 仓库的 **Branches** 页面删除 `activity/team-duel`。命令行中也可以在下线后执行 `git push origin --delete activity/team-duel`。

## 验证

```sh
npm --prefix packages/activity test
npm --prefix packages/frontend run activity:build
```

接口测试通过回环地址连接模拟 OJ，覆盖账号绑定、访问权限、抽题、提交幂等、逐测试点结果、胜负判定和旧波次的迟到结果。

## 气球模型

大屏使用从 Grab3D 的 Balloon 模型提取的单只乳胶气球和球结，按题号重新上色，在浏览器中实时打光并绘制系绳。模型随前端本地提供。 [Grab3D 原模型](https://grab3d.com/models/props/balloon/) · [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)
