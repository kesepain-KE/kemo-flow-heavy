# KEMO-FLOW-HEAVY 契约（v1）

本目录是框架的**机器可读契约源**。Rust 内核、TypeScript SDK、前端、CLI 与第三方扩展都只能依赖这里的定义。

## 1. 五套 P0 契约

| # | 契约 | 文件 | 解决 |
| --- | --- | --- | --- |
| 1 | Package Manifest | [`v1/manifest.schema.json`](v1/manifest.schema.json) + [`v1/common.schema.json`](v1/common.schema.json) | 如何注册能力 |
| 2 | Data & Port Schema | [`v1/data.schema.json`](v1/data.schema.json) | 如何传递数据 |
| 3 | Executor Protocol | [`v1/executor.schema.json`](v1/executor.schema.json) | 如何执行能力 |
| 4 | Runtime Event Protocol | [`v1/events.schema.json`](v1/events.schema.json) | 如何追踪运行状态 |
| 5 | UI Registry & Bridge | [`v1/ui.schema.json`](v1/ui.schema.json) | 如何动态扩展界面 |

五套契约互相引用但各自独立升版；跨语言通信统一走 JSON。

## 2. 标识与版本

- **包 ID**（`PackageId`）：反向域名风格、全小写，如 `kemo.builtin.text-tools`；全局唯一。
- **贡献 ID**（`ContributionId`）：包内唯一的小写 slug，如 `text-transform`。
- **能力引用**（`QualifiedRef`）：`<PackageId>/<ContributionId>`，如 `kemo.builtin.executors/typescript`。
- **包版本**：严格 SemVer。
- **框架兼容**：manifest 的 `compat.kemo` 声明支持的框架版本范围。
- **契约版本**：机器可读契约以文件路径 `v1` 表示；manifest 内 `schema_version: 1`。破坏性变更才升 `v2`；在 v1 内允许的演进仅限：新增可选字段、新增枚举值（未知值消费方必须降级为“不支持/告警”，不得崩溃）。

## 3. 扩展发现

注册机扫描以下根目录，按优先级从高到低（同名包 ID 先到先得，后续副本仅告警）：

1. `KEMO_EXTENSION_PATHS`（`os.pathsep` 分隔的开发路径）
2. `<app_data>/extensions`（用户安装目录）
3. `<repo>/extensions/builtin`（随框架分发的内置扩展）

每个扩展是**一个目录**，根下必须有 `kemo.manifest.json`；代码入口相对包目录解析，且不得越出包目录。发现阶段只读取清单，不执行扩展代码。

## 4. 安全边界

- manifest 的 `permissions` 只是**声明**；实际授权由宿主根据安装来源（builtin / verified / user）与运行策略裁决。
- `SecretRef` 只保存引用；明文密钥不得出现在工作流定义、事件、日志、清单或导出文件中。
- 扩展 UI 通过 Bridge 与宿主通信，默认无文件系统、数据库、密钥与进程权限。
- 资源与执行限制由宿主强制；扩展自报的能力（如“可取消”“可恢复”）必须如实声明，宿主不得把未验证能力标记为已生效。

## 5. 静态连线兼容规则（Data & Port）

- 类型（`data_type`）必须一致；`custom` 按 `custom_type` 的 `QualifiedRef` 精确匹配。
- 维度（`dimension`）必须一致：`single` 不隐式升级为 `list`，反之亦然；需要转换时由用户显式接入转换模块。
- 引用类型（`asset_ref` / `artifact_ref` / `secret_ref` / `config_ref`）之间不可隐式转换。
- `object`/`array` 的 `constraints.json_schema` 在连接时做结构兼容预检；无法静态判定的标记为“未知”，运行时再校验，不得把未知标记为已通过。
- 必填端口未连接 → 静态校验失败；可选端口未连接 → 使用 `default` 或空值。
- `control` 与 `config` 端口不承载业务数据；控制信号与配置引用走独立通道。

## 6. 冻结与评审

- v1 契约冻结后，任何**破坏性**修改都必须走新 contract 版本（v2）并同步升级 manifest `schema_version`。
- 新增可选字段、新增 kind/枚举值属于兼容演进，但必须同时更新本文件与消费方默认降级行为。
- 契约变更必须附带示例与契约测试（Rust ↔ TS 双端对同一份 fixtures 校验）。
