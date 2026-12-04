# SuperJarvis

这里记录 SuperJarvis 组织派工使用的术语。任务引擎已有的业务术语见[领域模型](docs/001-domain.md#glossary)。

## Language

**直属下级**：从当前 SuperJarvis 往下一层的完整 SuperJarvis 实例，有自己的职责和 Worker。

**Agent Worker**：当前组织中直接执行所分配任务的 Worker。

**虚拟 SuperJarvis Worker**：当前组织中代表某个直属下级的派工入口。任务经这个入口交给下级实例后，由下级在自己的 Worker 中选择执行者。
