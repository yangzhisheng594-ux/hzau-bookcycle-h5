# 华农书循环（网页版）

华中农业大学校内二手教材流转平台。扫码或输入 ISBN 查书，发布闲置教材与求购，锁单后线下交易。

## 功能

- 扫码 / ISBN 查书，自动带出书名、作者、封面
- 发布书籍与求购，按专业、年级浏览
- 下单锁单 48 小时，卖家确认、完成、取消、超时自动释放
- 四档联系方式（企业微信实名 / 仅姓名 / 手机号 / 不留），下单后按档位释放
- 站内订单会话与通知，支持浏览器桌面通知
- 管理后台：书籍分页、用户脱敏、联系方式查看审计

## 技术栈

Vue 3 + Vite（hash 路由）、Express、`node:sqlite`。单端口同时提供页面与接口。

## 本地运行

```bash
npm install
PORT=8400 node server/start.js
```

改动前端后需执行 `npm run build` 才会生效。

## 测试

```bash
npm test
```

## 配置

`server/site-config.json`（管理员口令、运营联系方式、ShowAPI Key）与 `server/mail-config.json`（SMTP 凭据）不入库，模板见 `server/site-config.example.json`。运行期数据落在 `server/data/`。
