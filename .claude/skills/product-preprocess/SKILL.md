---
name: product-preprocess
description: 将 1688、淘宝、天猫原始商品 JSON 清洗为 canonical 商品，完成类目属性映射、价格计算及合规检测，供浏览器上架 book 使用。适用于商品预处理、商品数据清洗和上架前数据准备。
---

# 商品预处理

将采集结果清洗为一份 canonical 商品，返回发布条件与业务结果。浏览器发布由 `resource/playbooks/doudian-publish-canonical.json` 执行；预处理不构造 addv2 API 参数。

## 入口与输出

Flow 使用 `scripts/preprocess_wrapper.py`，从 stdin 接收 JSON，从 stdout 返回 JSON。日志写 stderr。

```json
{
  "raw": { "offerId": "采集结果中的 ID" },
  "profile": { "店铺配置": "使用完整 shop-profile 记录" },
  "preprocessConfig": { "配置": "使用完整 product-preprocess-config SchemaRecord" },
  "category": { "kind": "auto" },
  "model": "可选：网关 /v1/models 里的 id，例如 gpt-5.6-terra"
}
```

`model` 省略（或空字符串）时，脚本先读 `BCP_PREPROCESS_LLM_MODEL`（默认
`opencode/deepseek-v4.1-flash-free`），拿它去问网关 `/v1/models`：在表里就用它，
不在表里就按 `BCP_PREPROCESS_LLM_MODEL_FALLBACKS`（逗号分隔，默认多模态档优先）
挑第一个可用的。实际使用的模型会以 `[llm] model=…` 打到 stderr，flow 运行日志可见。
显式传 `model` 时不回退：写错立即报错并列出可用模型，避免"以为换了、其实没换"。

Console 的 flow 只继承 PATH/HOME 等系统变量，不继承 `.env`，所以流程里要换模型
只能传 `model` 入参；终端直跑时用环境变量即可。桌面端由 flow runner 额外注入
`BCP_CONSOLE_URL`、`BCP_LLM_URL` 和权限受限的 `BCP_SCRIPT_TOKEN`，脚本经内置入口
访问当前随机端口上的 Console 与模型网关；终端直跑仍读 `CONSOLE_URL` 和
`BCP_LLM_PORT`（或 `BCP_LLM_URL`）。

`raw` 必须传完整采集对象。运行 `doudian-shopprofile` 后，在「选择店铺」中选择
`doudian-shop-profile@1` 快照，确认客服电话和运费，保存为 `shop-profile@2`。
组合发布流程的 `profile` 决定店铺，`product-preprocess-config@4` 只提供定价、文案、
库存和图片策略。旧策略里的店铺可以单独选用。仅接收策略的独立流程仍支持内嵌
`shopProfile`。`category`
可省略，或指定 `{ "kind": "fixed", "leafId": 123 }`；固定类目仍需通过商品适配检查。流程运行表单中
`category` 默认隐藏（`x-bcp-hidden: true`），需要覆盖时走 API/画布参数或让类目解析 book 给出结果。

| 输出 | 内容 |
|---|---|
| `canonical` | 清洗后的商品；处理异常时可能为空对象 |
| `publication` | `canPublish`、`canDraft`、`missingRequired` |
| `outcome` | `status`、`label`、`level`、`reason`、`missingRequired` |
| `phaseTimings` | 可选：总耗时及实际执行的阶段耗时 |

组合发布流程在预处理通过、具备填表条件后先运行 `doudian-publish-preview`（只填表并运行抖店「填写检查」，
不保存草稿也不发布，完成后关闭窗口），再由 `review_pipeline.py build` 把 canonical 与检查结果整理成审阅文档，
流程暂停在 `review` 节点等待人工确认/修改/取消。编辑后的 canonical 经 `review_pipeline.py revalidate`
按 `decision` 重新校验、重算 `publication` 并唯一决定 `mode` 后才重跑 `doudian-publish-canonical`；取消则直接输出 `cancelled` 业务结果。
审阅节点禁止修改 `/category`、`/images`、`/qualityReport`、`/source`、`/qualifications`、`/preprocessConfig`、`/brand`、`/listing`、`/shipping`、`/afterSale`、`/pricing`、`/specs`、`/schemaVersion`（可改标题、SKU 价格/库存和类目属性；改类目须重跑预处理/类目解析）。重校验按类目属性表校验 `doudianPropertyId` / 枚举值/自由文本并校验 SKU 规格组合；编辑后重算标题极限词/联系方式/品牌词/长度与毛利风险（与预处理共用 `risk_checks.py`），仅修改引入的新风险阻断发布。图片只要 `checked=true` 或 `qualityReport.risks` 有对应 `/images/{role}/{index}` 风险记录即视为已检测（检测命中风险会保留 `checked=false`，仍允许存草稿）；未检测且无风险记录的图片才拒绝。选择发布但不满足 `canPublish` 时自动降级草稿并写明原因，`canDraft=false` 拒绝。
发布 book 将「解析兼容发布落点（显式透传；仅直接 auto 调用做兼容解析）」「填写检查（平台检查 + 页面错误退草稿）」「提交」拆成独立步骤；预检 flow 固定传 `mode=draft`，预检 book 不接受 auto、不计算发布条件。
组合流入参 `reviewMode` 只控制审阅策略（默认 `off`）：`off` 跳过预检与审阅（不产生上传副作用）直接按 `publication.canPublish` 选发布/草稿；`always` 每次预检并暂停；`onIssues` 预检但仅 `issues` 非空时暂停、无 issues 自动按 `publication.canPublish` 继续。组合流不暴露 `mode`，最终落点仍有唯一决策源，避免与 `reviewMode` 冲突。
预检会向抖店素材库上传图片，但不会保存或发布，取消不回滚素材（审阅卡显式提示）；`uploadVideo` 为 true 时才连同商品主图视频上传，默认 false。表单回读为 DOM 尽力而为并带 `complete`/`truncated`/`limitations`。
`book-preview` / `book-publish` 采用 `verify-before-retry`，失败运行已启动该节点时禁止自动续跑，避免跨运行重复上传或重复发布。

商品属性和值 ID 保存在 `canonical.attributes[].doudianValues`；缺项、错误和检测发现保存在 canonical 中。默认不写商品中间文件。独立预处理可显式传 `persist: { "kind": "file", "path": "..." }` 导出结果；组合上架 Flow 不暴露该参数。

独立命令从采集文件读取，默认也只返回 JSON：

```bash
python3 .claude/skills/product-preprocess/scripts/build_doudian_product.py \
  --capture capture.json --shop-profile shop-profile.json
```

`--no-llm` 只适用于离线验证：类目不做无依据的语义猜测，属性只接受完全匹配，未匹配值留待人工。`--no-project` 跳过合规检测，不能当作已通过检测。图片处理与图床上传仍可能发生，运行前须遵守当前会话的外部操作权限。

## 契约与决策

Schema 真相源是 Console 注册表。运行时通过 GET 获取 canonical 契约，获取失败应明确报告，不退回本地副本。本地 `canonical.schema.json` 是初始化和离线测试使用的存档。原始输入使用 `raw-1688-offer`，店铺配置使用 `shop-profile`，不再登记 `doudian-addv2`。

- `canDraft` 表示具备填表条件；类目缺失、阻断错误、检测失败均不能视为可填表。
- `canPublish` 还要求必填字段齐全且发布校验通过。只看进程退出码无法判断是否已发布。
- `outcome` 是预处理结果；最终发布或草稿结果由发布 book 根据实际回执生成。
- 审阅后发布 book 的 `mode` 由 `revalidate` 输出的 `publish` / `draft` 唯一供给；页面填写检查未通过时仍会退回草稿；回执不完整或不一致时返回待核验。人工确认和重试前核验继续生效。

## 数据处理约束

- 不猜类目、属性值 ID、商家资质或证书号。LLM 通道失败和无匹配应留下明确原因，不能回退为字符串相似度猜测。
- 无 options 的必填资质字段交商家提供。带 options 的推断必须有商品信息证据；不能覆盖来源真值。
- 1688 采集增强字段的消费（raw-1688-offer@4 → canonical-product@11）：
  - `video` → `canonical.images.video`，只保留来源原始视频 URL 与采集时从页面 `<video>` 读到的 `durationSeconds`，**不下载、不转存图床**；发布 book 直接用该 URL 取源上传到抖店主图视频控件（抖店 addV2 对应字段是素材库 `material_video_id`，发布页只暴露 `.mp4` 文件上传）。**必须先校验抖店主图视频上限 60 秒**：超过 60 秒或缺少时长的视频在预处理阶段会被剔除并记 warning，发布 book 上传前也会再次校验并拒绝超限视频。
  - `qualifications` → `canonical.qualifications` 留档，并确定性映射到类目属性（如「商品3C认证码」→「CCC证书编号」）；类目要求的证件图/附件仍需人工提供，资质门只在来源确实带匹配证件图时才免除阻断。
  - `company` → `canonical.source.company` 留档，并确定性映射到类目属性（生产企业名称 / 生产企业地址 / 生产企业统一社会信用代码）。
  - `packInfo` → 按规格匹配写入 `canonical.skus[].weightGram`、`canonical.shipping.weightGram`（最大含包装重量）与 `canonical.shipping.packageDimensionsCm`（最大长宽高），同时确定性映射到类目的含包装最大重量/尺寸等属性。
  - 类目确定后的这些字段映射是对结构化采集事实的确定性填充，不交给 LLM 推断；LLM 只负责类目属性名/枚举值的语义匹配与带 options 的必填兜底。
- 缺失、非正价格以及默认配置中的零库存 SKU 会被剔除；同一商品保留各 SKU 的来源价差异。
- 库存策略（`preprocessConfig.sku`，契约 @4）：`dropZeroStock`（默认 `true`）剔除零库存 SKU；
  `defaultStock` 只在来源库存缺失/null 时替代（明确为 0 不替代）；`minStock`/`maxStock` 夹逼正库存
  （`minStock` 不会把明确 0 抬成可售），且 `minStock <= maxStock`。策略在 canonical 构建阶段应用并
  记 `sku_stock_defaulted` / `sku_stock_clamped_min` / `sku_stock_clamped_max` warning。
- 图片在内存中下载、裁剪、检测并上传，canonical 的 `url` 为可用地址，`sourceUrl` 保留来源。检测不可用必须阻断，不能当作通过。
- 不修改原始采集文件，不擅自删除整个商品，不输出 Cookie 或 Token。

## 价格配置

价格由 `preprocessConfig.pricing` 覆盖店铺配置，金额单位为元；未传新配置时沿用
`shop-profile` 的策略。详见 `product-preprocess-config.example.json`。

图片配置使用 1-based 闭区间，先裁剪再 shuffle，最后按平台上限裁剪；`seed` 可使随机
顺序可复现。AI 敏感词、品牌清洗和 AI 短标题只处理对外文案，AI 失败会阻断商品；正则
替换规则按配置数组顺序执行。

### 预处理会改什么、怎么配置（product-preprocess-config@4）

系统没有独立于规格的 "SKU 名字" 字段：抖店的 SKU 名称由规格名（如 颜色）+ 规格值
（如 红色/A款）组合而来。文案替换覆盖以下目标，用 `text.replaceRules[].targets`
限定，省略 targets 等于四个全部：

| target | canonical 字段 | 说明 |
|---|---|---|
| `title` | `title.text` | 商品标题（`title.sourceText` 永久保留原始标题） |
| `specName` | `specs[].name`、`skus[].specs[].name` | 规格名 |
| `specValue` | `specs[].values[].value`、`skus[].specs[].value` | 规格值（SKU 选项名） |
| `shortName` | `title.shortName` | AI 生成的导购短标题（仅 `enableAiShortTitle=true` 时存在） |

- `text.replaceRules`：按顺序执行的正则替换；`replacement` 允许空串或省略（都表示删除匹配内容）。
  例如 `{ "pattern": "【清仓】", "replacement": "", "description": "去标题前缀", "targets": ["title"] }`。
  替换规则在 `text.normalize` 之后执行。把整个规格值（或规格名）替换为空串时，对应规格值和
  引用它的 SKU 会一起剔除并写 `sku_removed_by_text_policy` warning，保证 specs 与 skus 同口径。
- `text.normalize`（默认 `true`）：内置规范化链 = 删除所有空白、非字母数字汉字替换为 `-`、
  去掉首尾 `-`；`false` 时保留来源文案原样（只执行 replaceRules）。默认开启以保持历史行为。
- 其他可配置的预处理选择/变换：
  - `images.main/detail`：1-based 闭区间选择、shuffle、`seed`；越界/超平台上限的图片会截断，
    被截断 URL 记入 `canonical.images.removed`，并写 `main_images_over_limit` / `images_total_over_limit` warning。
  - `images.cropMain` / `images.cropSpec`（默认 `true`）：内存中把主图/规格图中心裁剪为 1:1；
    `false` 保留原比例。
  - `images.dropPlatformArtifacts`（默认 `true`）：剔除 1688 平台生成的二维码/引流图；剔除项记入
    `images.removed` 并写 `platform_artifact_images_dropped` warning；`false` 时保留。
  - `sku.dropZeroStock` / `defaultStock` / `minStock` / `maxStock`：库存策略，见上文。
  - `pricing.*`：定价策略，见上文。
  - `text.removeSensitiveByAi` / `removeBrandByAi` / `enableAiShortTitle`：AI 文案策略。
- 平台硬约束与安全门不是可关闭参数（关掉只会产出一定会被抖店拒绝的商品）：
  - 标题超 60 字符按抖店口径截断并记 `title_truncated` risk；低于 8 字符记 error。
  - 无主图、标题缺失、来源 ID 缺失、无有效 SKU 等阻断；主图/详情图/规格图总量上限来自 canonical 契约。
  - 来源价 ≤ 0 的 SKU 剔除（`sku_price_invalid` warning）；视频超 60 秒或缺失时长被剔除并记 warning；
    `uploadVideo=false` 时 canonical 不保留 `images.video`；AI 清理失败阻断（`preprocess_ai_failed` error）。
  - 来源属性名/值映射到抖店类目属性时，抖店没有对应选项的值会留空并记 `attribute_value_unmapped` warning；
    品牌未映射会回落无品牌并记 pending/warning；这些是"标注但不编造"，详见 `qualityReport`。
- 审计回显：实际生效的完整策略（含默认值与规范化后的 replaceRules）在
  `canonical.preprocessConfig.effective`，图片剔除在 `canonical.images.removed`，文本/图片/属性
  处理结果与原因在 `canonical.qualityReport.{errors,risks,warnings,pending}`。

### 价格计算公式

| strategy | 必填配置 | 计算 |
|---|---|---|
| `fixed_amount` | `markup` | 来源价 + 固定加价 |
| `percentage` | `markupPercent` | 来源价 ×（1 + 百分比）|
| `percentage_plus_fixed` | `markupPercent`、`markupFixed` | 百分比加价后再加固定金额 |
| `min_max` | `minPriceYuan`、`maxPriceYuan` | 加价后限制在上下界内 |

金额保留两位小数。`minMarginYuan` 检查最低毛利，违例保留风险提示；上下界倒置是错误。

## 相关实现

- `scripts/build_doudian_product.py`：图片、类目、属性、价格和检测编排。
- `scripts/preprocess_wrapper.py`：Flow 入出参、异常与业务结果转换。
- `build_canonical.py`、`canonical_overlay.py`：商品结构及属性覆盖合并。
- `validate_doudian_rules.py`：发布硬约束；`unknown` 不等于通过。
- `projection/project.py`：检测发现、缺失属性、发布条件。
- `projection/edit.py`：人工修改工具，独立于自动上架流程。

数据库中的契约和 Flow 变更须由用户执行同步；此 skill 不授予数据库写权限。
