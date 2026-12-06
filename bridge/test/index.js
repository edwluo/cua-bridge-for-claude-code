// 职责：让 node --test test/ 能解析目录入口。
// 消费：独立生命周期测试模块。
// 产出：注册 node:test 用例。
require('./bridge.test.mjs');
