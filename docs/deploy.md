# 自动上线

每天夜里，`main` 上测过的提交会自动上到服务器，白天合的一起上。换上新版后网站不正常，就自动退回上一版。

## 流程

1. 触发（`.github/workflows/deploy.yml`）：每天北京时间 3 点到 8 点之间一次。GitHub 的定时常常晚几个小时、漏掉很多次，定不准钟点，所以全天每半小时排一次，不在这段时间、或者当晚已经上过的，几秒就结束。哪一晚一次都没跑到，就等下一晚。
   原来是合一个上一个，Stitch 一天能合二十几个，网站就跟着重启二十几次。
2. CI 取 `main` 上最近一个 `test` 通过的提交，装好依赖，打成一个包，用专用钥匙送到服务器。
3. 服务器上的 `scripts/deploy-server.mjs` 接着做：
   - 已经是这一版，就只检查网站正不正常，不重启。
   - 备份数据目录，留最近 5 份。磁盘不够、备份不成，就不上线。
   - 有回答正在写，就等它写完，最多 10 分钟。
   - 换上新版，重启服务，然后检查：跑着的确实是新版；登录页能打开；没登录的看不到内容；首页和一个学习页能打开；5 秒后没有自己停掉。
   - 有一项不对，就换回上一版，再查一遍。
4. 没上成，CI 会变红，并在提交上留言提醒仓库主人。

退回只换代码，不动数据：这几分钟里新问的问题不会丢。备份是留给人用的，防的是新版把数据写坏。

退回的动作在服务器上做，不靠 CI：换到一半断了线，它也会自己做完。

**查不出来的**：线上不会真的问一个问题，那要花额度，也会写进学习记录；提问由 `ci` 用假模型测。页面好不好看、功能是不是想要的，也查不出来。

## 停和恢复

- **先别上线**：仓库 Settings → Secrets and variables → Actions → Variables，把 `VL_DEPLOY` 改成 `off`。改回 `on` 就恢复。
- **现在就上**：Actions → deploy → Run workflow。
- **用回旧代码**：在 `main` 上还原那个提交，合进去等夜里上线；急就手动上一次。
- **用备份恢复数据**：先停服务，把现在的数据目录改个名字留着，再把 `~/vl-deploy/backups/` 里的一份解压到一个新的数据目录，然后启动服务。

## 第一次装

在服务器上，用跑服务的那个用户。`<node>` 是 Node 22 的完整路径。

1. 把现在的代码目录变成第一版，原来的路径改成指向它的链接，服务的配置不用改：

   ```bash
   mkdir -p ~/vl-deploy/releases && mv ~/vibe-learning ~/vl-deploy/releases/first && ln -s ~/vl-deploy/releases/first ~/vibe-learning
   ```

2. 把 `scripts/deploy-server.mjs` 复制到 `~/vl-deploy/`。上线不会更新这一份，以后改了它要重新复制。
3. 让这个用户能重启这一个服务。`sudo visudo -f /etc/sudoers.d/vibe-learning-deploy`，写：

   ```text
   <用户> ALL=(root) NOPASSWD: /usr/bin/systemctl restart vibe-learning.service
   ```

4. 新做一把只给 CI 用的钥匙，公钥加进 `~/.ssh/authorized_keys`，前面写死它只能运行上线脚本：

   ```text
   restrict,command="flock -n ~/vl-deploy/lock <node> ~/vl-deploy/deploy-server.mjs" ssh-ed25519 <公钥>
   ```

   数据目录或端口不是默认的，在 `flock` 前面加上 `VIBE_LEARNING_HOME=…`、`VIBE_LEARNING_PORT=…`。

在 GitHub 上：

1. Settings → Environments 新建 `production`，Deployment branches 只许 `main`。这样 PR 的分支拿不到钥匙。
2. 在这个 environment 里（不是仓库的 Secrets）加三个 secret：`VL_DEPLOY_TARGET`（`用户@地址`）、`VL_DEPLOY_KEY`（私钥）、`VL_DEPLOY_KNOWN_HOSTS`（服务器的公钥指纹那一行，从已经核对过的 `known_hosts` 里抄）。
3. 加仓库变量 `VL_DEPLOY`，值是 `on`。没有这个变量时，`deploy.yml` 什么也不做。
