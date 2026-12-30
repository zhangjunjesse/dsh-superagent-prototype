---
name: superjarvis-self-update
description: 仅用于 SuperJarvis 自升级，准备隔离候选、检查恢复能力，等待用户在网页确认后再核实升级或退回结果。
---

# SuperJarvis 自升级

核实 `ProjectProfile` 对应本项目和目标工作区。按[候选准备与恢复清单](references/staging-checklist.md)从干净提交运行 `scripts/self-update-stage.mjs`，检查发布包、临时服务和真实浏览器，记录待确认版本。

准备完成即停止，向用户说明影响和恢复办法。**必须由用户本人在网页确认升级。未经确认，禁止自动重启正在使用的 4318 服务。** 不能代点按钮、调用切换接口或用命令绕过确认。升级前核实所有状态库及 `hub.sqlite` 的冷备份安排，升级后逐个核对原运行部门、任务和数据。恢复未核实前不得继续。
