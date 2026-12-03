/**
 * lib/tools.mjs — 15 个视频工厂工具(给 Agent 用)。
 *
 * 不依赖 @deepseek-ai/dsh-tools:注册契约只要求 {name, description, parameters(JSON Schema),
 * output:{schema, render}, execute},这里用一个本地小转换器把简写参数表变成 JSON Schema。
 * 好处是这个包在没装依赖的目录里也能直接跑测试。
 */
const OBJECT_OUTPUT = { type: "object", additionalProperties: true };
const MAX_RENDER_CHARS = 24000;

/** 简写参数表 → JSON Schema(只支持用到的子集)。 */
export function paramSpecToJsonSchema(spec = {}) {
	const properties = {};
	const required = [];
	for (const [key, value] of Object.entries(spec)) {
		const property = {
			type: value.type ?? "string",
			description: value.description ?? "",
		};
		if (value.enum) property.enum = value.enum;
		if (value.items) property.items = value.items;
		if (value.type === "array") property.items = property.items ?? { type: "string" };
		if (value.type === "object") property.additionalProperties = true;
		properties[key] = property;
		if (value.required) required.push(key);
	}
	const schema = { type: "object", properties, additionalProperties: false };
	if (required.length > 0) schema.required = required;
	return schema;
}

function renderValue(_args, value) {
	let text;
	try {
		text = JSON.stringify(value, null, 2);
	} catch {
		text = String(value);
	}
	if (typeof text !== "string") text = String(text);
	if (text.length > MAX_RENDER_CHARS) {
		text = `${text.slice(0, MAX_RENDER_CHARS)}\n…(结果过长已截断)`;
	}
	return [{ type: "text", text }];
}

function tool({ name, description, parameters, execute }) {
	return {
		name,
		description,
		parameters: paramSpecToJsonSchema(parameters),
		output: { schema: OBJECT_OUTPUT, render: renderValue },
		execute,
	};
}

const wrap = (fn) => async (args = {}) => {
	try {
		return await fn(args);
	} catch (error) {
		throw new Error(`[${error.code ?? "error"}] ${error.message ?? String(error)}`);
	}
};

export function buildToolDefs(service) {
	return [
		tool({
			name: "video_project_list",
			description: "列出视频工厂里的全部项目,含每个项目的分镜数、已锁定数、时间线长度。",
			parameters: {},
			execute: wrap(async () => ({ root: service.store.root, projects: service.listProjects() })),
		}),
		tool({
			name: "video_project_create",
			description:
				"新建一个视频项目。只问三件事:名称、分辨率、介绍(画幅由分辨率推导)。模型/帧率/帧数不在这里定。",
			parameters: {
				name: { type: "string", required: true, description: "项目名,例如「私4的动物王国」" },
				aspect: { type: "string", enum: ["16:9", "9:16", "1:1", "4:5"], description: "画幅,默认 16:9" },
				brief: { type: "string", description: "一句话说明要做什么" },
				targetDuration: { type: "number", description: "目标成片时长(秒),默认 60" },
				resolution: { type: "string", description: "分辨率,如 1280x720;不传按画幅给 720p" },
			},
			execute: wrap(async (args) => service.createProject(args)),
		}),
		tool({
			name: "video_project_get",
			description:
				"读取项目详情:项目规格、分镜列表、剪辑列表(timeline,已按 order 排好)、素材实体、可用 recipe、剧本版本、最近提交。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id(v-…)" },
			},
			execute: wrap(async (args) => service.getProject(args.project)),
		}),
		tool({
			name: "video_project_inject",
			description:
				"设置全局提示词注入:对项目里所有分镜统一生效(例如不出现字幕、统一风格)。positive 追加到正向提示词;negative 会写进负面提示词,若工作流没有负面输入则并入正向——英文定稿前加「Avoid:」,中文提示词前加「避免:」。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				positive: { type: "string", description: "追加到每条提示词的文字,如「画面干净,不出现任何文字、字幕、水印」" },
				negative: { type: "string", description: "不想要的东西,如「字幕,文字,水印,logo」" },
			},
			execute: wrap(async (args) => service.setInjection(args.project, args)),
		}),
		tool({
			name: "video_project_update",
			description: "修改项目规格:风格 prompt/refs、默认 recipe、档位(draft/final)、目标时长、状态。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				patch: { type: "object", description: "要合并的字段,如 {grade:'final', style:{prompt:'水彩绘本风'}}" },
			},
			execute: wrap(async (args) => service.updateProject(args.project, args.patch ?? {})),
		}),
		tool({
			name: "video_script_write",
			description:
				"写剧本。默认提升为新版本(v1、v2…);draft=true 时写入 script/draft.md(讨论中的草稿),不进正式版本。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				text: { type: "string", required: true, description: "Markdown 剧本正文" },
				draft: { type: "boolean", description: "true = 写草稿,false = 提升为正式版本" },
				version: { type: "string", description: "指定版本名(如 v3),默认自动递增" },
			},
			execute: wrap(async (args) => service.writeScript(args.project, args)),
		}),
		tool({
			name: "video_script_read",
			description: "读当前剧本正文(默认最新正式版本,可指定版本)。改剧本前先读它。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				version: { type: "string", description: "版本名,如 v2;省略取最新" },
			},
			execute: wrap(async (args) => service.readScript(args.project, args.version)),
		}),
		tool({
			name: "video_storyboard_plan",
			description:
				"用模型读剧本拆分镜(优先于 video_storyboard_split):模型返回 JSON 分镜,校验后整板替换。"
				+ "没有可用模型时会报 no-model,此时改用 video_storyboard_split 或 video_storyboard_apply。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				version: { type: "string", description: "用哪个剧本版本,默认最新" },
			},
			execute: wrap(async (args) => service.planStoryboard(args.project, args)),
		}),
		tool({
			name: "video_script_revise",
			description:
				"用模型按一句要求改剧本,只返回改后的正文(不落盘)。确认后用 video_script_write 存成新版本。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				instruction: { type: "string", required: true, description: "修改要求,如「把结尾改得温暖一些」" },
				version: { type: "string", description: "改哪个版本,默认最新" },
			},
			execute: wrap(async (args) => service.reviseScript(args.project, args)),
		}),
		tool({
			name: "video_storyboard_split",
			description:
				"一键生成分镜:把剧本按场景标题(## )或空行段落切成镜头,替换整块分镜板。确定性的粗切,适合先铺一版再让模型细化。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				version: { type: "string", description: "用哪个剧本版本切,默认最新" },
			},
			execute: wrap(async (args) => service.splitStoryboard(args.project, args)),
		}),
		tool({
			name: "video_storyboard_apply",
			description:
				"直接写入一整套分镜(比自动切分更聪明:由你按剧本写好每条)。默认替换现有分镜;每条字段与 video_shot_upsert 相同。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shots: { type: "array", items: { type: "object" }, required: true, description: "分镜数组" },
				replace: { type: "boolean", description: "是否替换现有分镜,默认 true" },
			},
			execute: wrap(async (args) => service.applyStoryboard(args.project, args.shots, { replace: args.replace !== false })),
		}),
		tool({
			name: "video_shot_refine",
			description:
				"用模型细化单个分镜的生成提示词(80–200 字,含主体/动作/环境/光线/镜头语言),同时校正景别运镜时长。"
				+ "拆分镜后每镜都该细化一次再出片。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotId: { type: "string", required: true, description: "分镜 id" },
			},
			execute: wrap(async (args) => service.refineShot(args.project, args.shotId)),
		}),
		tool({
			name: "video_storyboard_refine",
			description:
				"批量细化:对还没有提示词(或指定)的分镜逐镜调模型细化,后台跑。返回 total,用 video_storyboard_refine_status 查进度。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotIds: { type: "array", items: { type: "string" }, description: "只细化这些分镜;省略则细化全部未细化的" },
			},
			execute: wrap(async (args) => service.refineStoryboard(args.project, args)),
		}),
		tool({
			name: "video_storyboard_refine_status",
			description: "查批量细化的进度:status / done / total / current / errors。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
			},
			execute: wrap(async (args) => service.refineStatus(args.project)),
		}),
		tool({
			name: "video_storyboard_mentionize",
			description: "把提示词里的 <Picture N> 改写成 @角色名(人类可读);渲染时会自动转义回 <Picture N>。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
			},
			execute: wrap(async (args) => service.mentionizeShots(args.project)),
		}),
		tool({
			name: "video_storyboard_backfill_cast",
			description: "把分镜里提到的角色(按名字匹配实体)写进 shot.cast。渲染时的同框尺寸约束依赖它。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
			},
			execute: wrap(async (args) => service.backfillCast(args.project)),
		}),
		tool({
			name: "video_shot_lock",
			description: "锁定/解锁一个分镜。锁定后禁止改提示词、细化、重渲、删除,必须先解锁。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotId: { type: "string", required: true, description: "分镜 id" },
				locked: { type: "boolean", description: "true 锁定,false 解锁" },
			},
			execute: wrap(async (args) => service.setShotLock(args.project, args.shotId, args.locked !== false)),
		}),
		tool({
			name: "video_shot_check",
			description: "按 MiniMax H3 官方规范检查一个分镜最终会提交的提示词:六段结构、台词位置、说话人编号、音色定义、字数。不调用模型,毫秒级。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotId: { type: "string", required: true, description: "分镜 id" },
			},
			execute: wrap(async (args) => {
				const result = service.checkShot(args.project, args.shotId);
				return { shotId: result.shotId, ok: result.ok, issues: result.issues, prompt: result.text };
			}),
		}),
		tool({
			name: "video_shot_translate",
			description: "把这个分镜最终会提交的中文提示词译成英文并保存为英文定稿(prompt.positiveEn)。标记与台词逐字保留,校验不过会带报错重试一次。落盘后渲染优先用英文。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotId: { type: "string", required: true, description: "分镜 id" },
				force: { type: "boolean", description: "锁定也照样翻译(默认拒绝)" },
			},
			execute: wrap(async (args) => service.translateShot(args.project, args.shotId, args)),
		}),
		tool({
			name: "video_shot_upscale",
			description: "把一个已出片的分镜放大成高清版本(独立记录,不覆盖原片)。engine=lanczos 用 ffmpeg 插值(秒级),engine=ai 用 ComfyUI 4x-UltraSharp(本机实测约 30 分钟/5 秒镜头)。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotId: { type: "string", required: true, description: "分镜 id" },
				renderId: { type: "string", description: "要放大哪个版本;省略则用当前默认版本" },
				factor: { type: "number", description: "放大倍数,默认 2" },
				engine: { type: "string", description: "lanczos(默认)或 ai" },
			},
			execute: wrap(async (args) => service.upscaleShot(args.project, args)),
		}),
		tool({
			name: "video_shot_active",
			description: "把某个历史渲染版本设为该分镜的默认版本(预览与导出都用它)。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotId: { type: "string", required: true, description: "分镜 id" },
				renderId: { type: "string", required: true, description: "渲染 id,如 r-1a2b3c4d" },
			},
			execute: wrap(async (args) => service.setActiveRender(args.project, args.shotId, args.renderId)),
		}),
		tool({
			name: "video_shot_frames",
			description:
				"设置某分镜的首帧/尾帧/参考图槽位(素材 id)。首帧留空会回落到场景/角色基准图;"
				+ "refs 按顺序对应 recipe 的 ref1..refN(参考生视频用)。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotId: { type: "string", required: true, description: "分镜 id" },
				first: { type: "string", description: "首帧素材 id(a0001),null 清空" },
				last: { type: "string", description: "尾帧素材 id,null 清空" },
				refs: { type: "array", items: { type: "string" }, description: "参考图素材 id 数组,按槽位顺序" },
			},
			execute: wrap(async (args) => service.setShotFrames(args.project, args)),
		}),
		tool({
			name: "video_project_status",
			description: "改项目状态:draft(草稿)/ making(制作中)/ done(制作完成)/ archived(已归档)。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				status: { type: "string", required: true, enum: ["draft", "making", "done", "archived"], description: "新状态" },
			},
			execute: wrap(async (args) => service.setStatus(args.project, args.status)),
		}),
		tool({
			name: "video_shot_upsert",
			description:
				"新增或更新一个分镜。不带 id 即新增(id 自动分配 s0001…,默认追加到末尾;给 after 则插到该分镜之后)。分镜无顺序字段:顺序在剪辑列表里。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shot: {
					type: "object",
					required: true,
					description:
						"分镜字段:{id?, label, beat, shot:{size,move,duration}, cast:[实体id], loc, props, style, prompt:{positive,negative}, recipe, params:{seed,frames,fps,width,height}}",
				},
				after: { type: "string", description: "新增时插到这个分镜之后(省略则追加到末尾)" },
			},
			execute: wrap(async (args) => service.upsertShot(args.project, args.shot ?? {})),
		}),
		tool({
			name: "video_shot_delete",
			description: "删除一个分镜(同时从剪辑列表移除;已渲染的 mp4 保留在磁盘上,可回滚)。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotId: { type: "string", required: true, description: "分镜 id,如 s0007" },
			},
			execute: wrap(async (args) => service.deleteShot(args.project, args.shotId)),
		}),
		tool({
			name: "video_shot_reorder",
			description:
				"按给定顺序重排剪辑列表。只传需要靠前的分镜 id 即可,未列出的保持原相对顺序排在后面。重排不改变任何文件名。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotIds: { type: "array", items: { type: "string" }, required: true, description: "新的顺序" },
			},
			execute: wrap(async (args) => service.reorder(args.project, args.shotIds)),
		}),
		tool({
			name: "video_edit_full_clips",
			description: "把剪辑列表里所有分镜的出点清空,改用完整片段。旧项目曾被「计划时长」截短,导出前可先跑一次。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				edit: { type: "string", description: "剪辑列表 id,默认 ep01" },
			},
			execute: wrap(async (args) => service.useFullClips(args.project, args)),
		}),
		tool({
			name: "video_shot_trim",
			description:
				"设置某个分镜在剪辑列表里的入点/出点(秒)。永不裁原片:in/out 只是引用,原片保留。帧级微调由 UI 以 1/24 秒步进调用这里。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotId: { type: "string", required: true, description: "分镜 id" },
				in: { type: "number", description: "入点秒,默认 0" },
				out: { type: "number", description: "出点秒;不传表示到片尾" },
			},
			execute: wrap(async (args) => service.trim(args.project, args)),
		}),
		tool({
			name: "video_asset_add",
			description:
				"把一个图片/视频文件登记为某实体的参考素材(复制进 assets/<类别>/<实体>/,按 sha256 去重)。"
				+ "首次登记会自动设为该实体的基准(canonical);换基准请用 video_asset_set_canonical。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				kind: { type: "string", enum: ["cast", "locs", "props", "style"], required: true, description: "素材类别" },
				entityId: { type: "string", required: true, description: "实体 id,如 c-abu" },
				sourcePath: { type: "string", required: true, description: "源文件绝对路径" },
				label: { type: "string", description: "实体显示名,如「阿布」" },
				role: { type: "string", description: "定位说明" },
				setCanonical: { type: "boolean", description: "是否同时设为基准" },
			},
			execute: wrap(async (args) => service.addAsset(args.project, args)),
		}),
		tool({
			name: "video_asset_set_canonical",
			description: "把某实体当前生效的参考图切到另一个已登记素材。已用旧基准渲染的分镜应视为 stale。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				entityId: { type: "string", required: true, description: "实体 id" },
				assetId: { type: "string", required: true, description: "素材 id,如 a0012" },
			},
			execute: wrap(async (args) => service.setCanonical(args.project, args)),
		}),
		tool({
			name: "video_asset_set_meta",
			description:
				"设置实体的元数据。这些字段会在渲染时注入提示词:heightMeters(同框比例)、role/voice/relation/notes(表演与音色)。"
				+ "注意:外貌、发型、服装不要写进这些字段——那由参考图决定,写文字会冲突。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				entityId: { type: "string", required: true, description: "实体 id" },
				description: { type: "string", description: "角色设定(一段自由文本):身份、年龄、身高、性格、音色、关系。外貌交给参考图,不要写长相。" },
				heightMeters: { type: "number", description: "身高(米),可选;写进 description 里就不必单独给" },
				role: { type: "string", description: "定位/性格,例如「森林里的大老虎,先急躁后憨厚」" },
				voice: { type: "string", description: "音色,例如「低沉男声,说话慢」「6 岁清脆童声」" },
				relation: { type: "string", description: "与其他角色的关系,例如「思思的引路者」" },
				notes: { type: "string", description: "表演约束,例如「不会说人话,只低吼」" },
			},
			execute: wrap(async (args) => service.setEntityMeta(args.project, args)),
		}),
		tool({
			name: "video_asset_voice",
			description: "给角色上传音色样本(wav/mp3,3–5 秒,单人、无背景音)。渲染时自动注入 <Audio N>,让角色用这个音色说话。最多 3 个角色同时带音色。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				entityId: { type: "string", required: true, description: "实体 id" },
				sourcePath: { type: "string", description: "音频文件绝对路径;留空则清除" },
			},
			execute: wrap(async (args) => (args.sourcePath ? service.setEntityVoice(args.project, args) : service.clearEntityVoice(args.project, args))),
		}),
		tool({
			name: "video_asset_verify",
			description: "校验素材 manifest:文件缺失、哈希不符、被引用但未登记。gitignore + 外部备份方案(§6.7)的配套检查。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
			},
			execute: wrap(async (args) => service.verify(args.project)),
		}),
		tool({
			name: "video_recipe_list",
			description: "列出可用 recipe(项目级覆盖全局)。recipe 把「提示词/种子/帧数」翻译成具体 ComfyUI 节点字段。",
			parameters: {
				project: { type: "string", description: "项目 id;省略则只看全局" },
			},
			execute: wrap(async (args) => ({ recipes: service.listRecipes(args.project) })),
		}),
		tool({
			name: "video_recipe_save",
			description:
				"保存一个 recipe。file 指向 API 格式工作流(相对 recipe 所在目录);params 是 {逻辑名: '节点id.inputs.字段'} 映射。",
			parameters: {
				project: { type: "string", description: "项目 id;省略则存全局" },
				recipe: { type: "object", required: true, description: "recipe 定义,含 id/kind/file/params/needs/grades" },
			},
			execute: wrap(async (args) => service.saveRecipe(args.recipe, { projectId: args.project })),
		}),
		tool({
			name: "video_recipe_import",
			description:
				"从一份 ComfyUI 导出的 API 格式工作流自动生成 recipe:复制进项目 recipes/api/,推断提示词/种子/首帧/帧数等映射,并说明哪些认出来了、哪些没认出来。"
				+ "导入后务必用 video_recipe_validate 校验,并真跑一镜确认。",
			parameters: {
				project: { type: "string", description: "项目 id;省略则存全局" },
				filePath: { type: "string", required: true, description: "API 格式工作流 JSON 的绝对路径" },
				id: { type: "string", description: "recipe id,默认从文件名推" },
				name: { type: "string", description: "显示名" },
				kind: { type: "string", enum: ["t2i", "t2v", "i2v", "r2v"], description: "覆盖自动推断的类型" },
			},
			execute: wrap(async (args) => service.importRecipe(args.project, args)),
		}),
		tool({
			name: "video_recipe_validate",
			description: "离线校验 recipe:工作流是否为 API 格式、每个参数映射目标节点是否存在、needs 是否都有映射。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				recipeId: { type: "string", required: true, description: "recipe id" },
			},
			execute: wrap(async (args) => service.validateRecipe(args.project, args.recipeId)),
		}),
		tool({
			name: "video_render",
			description:
				"提交一次分镜渲染,立即返回 renderId(异步执行,不要同步等)。参数相同会命中已有文件(指纹相同,秒回)。"
				+ "渲染完成后自动落地 mp4、写 r-*.json、设为该分镜的 active_render。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotId: { type: "string", required: true, description: "分镜 id" },
				seed: { type: "number", description: "覆盖种子;不传用分镜里存的值或随机" },
				grade: { type: "string", enum: ["draft", "final", "high", "hd"], description: "档位: draft(预览 0.2MP)/ final(成品 0.4MP)/ high(高清 0.6MP)/ hd(成品+2×超分),默认项目档位" },
				recipe: { type: "string", description: "临时换一个 recipe" },
			},
			execute: wrap(async (args) => service.render(args.project, args)),
		}),
		tool({
			name: "video_series_list",
			description: "列出所有系列(每个系列有独立的角色/场景/道具库)及其下的集。",
			parameters: {},
			execute: wrap(async () => ({ series: service.listSeries() })),
		}),
		tool({
			name: "video_series_create",
			description: "新建一个系列:一个故事宇宙,有自己的角色/场景/道具库,下面可以有多集。",
			parameters: {
				name: { type: "string", required: true, description: "系列名,如「思思的动物王国」" },
				description: { type: "string", description: "一句话简介" },
			},
			execute: wrap(async (args) => service.createSeries(args)),
		}),
		tool({
			name: "video_series_create_episode",
			description: "在系列下新建一集:创建项目,并把系列库里的角色/场景/道具复制过来。",
			parameters: {
				seriesId: { type: "string", required: true, description: "系列 id(s-…)" },
				name: { type: "string", description: "集标题,默认「第 N 集」" },
				aspect: { type: "string", description: "画幅,默认跟随系列" },
				targetDuration: { type: "number", description: "目标时长(秒)" },
				inherit: { type: "string", enum: ["link", "copy"], description: "素材继承方式:link(默认,软链引用,不复制)/ copy(复制独立副本)" },
			},
			execute: wrap(async (args) => service.createEpisode(args.seriesId, args)),
		}),
		tool({
			name: "video_series_attach",
			description: "把一个已有项目挂到现成系列下:项目素材复制进系列库,项目成为该系列的一集。",
			parameters: {
				seriesId: { type: "string", required: true, description: "系列 id(s-…)" },
				project: { type: "string", required: true, description: "项目 id" },
			},
			execute: wrap(async (args) => service.attachProjectToSeries(args.seriesId, args.project)),
		}),
		tool({
			name: "video_series_pack",
			description: "把整个系列(含角色/场景素材库)打包成 zip 备份。",
			parameters: { seriesId: { type: "string", required: true, description: "系列 id(s-…)" } },
			execute: wrap(async (args) => service.exportSeriesPack(args.seriesId)),
		}),
		tool({
			name: "video_series_promote",
			description: "把一个现有项目提升为系列:项目素材复制进系列库,该项目成为第 1 集。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				name: { type: "string", description: "系列名,默认用项目名" },
			},
			execute: wrap(async (args) => service.promoteProjectToSeries(args.project, { name: args.name })),
		}),
		tool({
			name: "video_project_sync",
			description: "对账:以磁盘记录 + ComfyUI 队列为准,修正分镜与渲染状态(在跑/已出片/已取消)。状态对不上时先跑它。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
			},
			execute: wrap(async (args) => service.reconcile(args.project)),
		}),
		tool({
			name: "video_project_heal",
			description: "自愈:把卡在「生成中」但其实没有任务在跑的分镜放回去(有成品就标已出片,没有就回草稿)。插件重载中断批量后常见。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
			},
			execute: wrap(async (args) => service.healStuckShots(args.project)),
		}),
		tool({
			name: "video_render_recover",
			description: "补收渲染:有些任务在 ComfyUI 里已经跑完,但插件当时超时/失败了。这个工具回查 ComfyUI 历史,把产物下载进项目。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				shotId: { type: "string", description: "只补收这个分镜;省略则全项目" },
			},
			execute: wrap(async (args) => service.recoverRenders(args.project, args)),
		}),
		tool({
			name: "video_render_batch",
			description:
				"一键制作:按剪辑顺序串行渲染一段分镜(ComfyUI 单队列,一次只跑一个)。"
				+ "返回 total;用 video_render_batch_status 查进度,出错的分镜不会中断后续。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				from: { type: "string", description: "起始分镜 id,默认第一个" },
				to: { type: "string", description: "结束分镜 id,默认最后一个" },
				shotIds: { type: "array", items: { type: "string" }, description: "手选要渲染的分镜 id(可跳选);给了它就不用 from/to" },
				seed: { type: "number", description: "统一覆盖种子(可选)" },
				grade: { type: "string", enum: ["draft", "final", "high", "hd"], description: "档位: draft(预览 0.2MP)/ final(成品 0.4MP)/ high(高清 0.6MP)/ hd(成品+2×超分),默认项目档位" },
			},
			execute: wrap(async (args) => service.renderBatch(args.project, args)),
		}),
		tool({
			name: "video_render_batch_status",
			description: "查一键制作的进度:status / index / total / current / results(每镜结果)。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
			},
			execute: wrap(async (args) => service.batchStatus(args.project)),
		}),
		tool({
			name: "video_render_cancel",
			description: "取消一镜正在跑的渲染(中断 ComfyUI 里的任务,记录标为已取消)。批量请用批量停止。",
			parameters: {
				renderId: { type: "string", required: true, description: "video_render 返回的 renderId" },
			},
			execute: wrap(async (args) => service.cancelRender(args.renderId)),
		}),
		tool({
			name: "video_render_resume",
			description: "中途被打断的一键制作可以接着跑:按磁盘快照里没完成的分镜继续。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
			},
			execute: wrap(async (args) => service.resumeBatch(args.project)),
		}),
		tool({
			name: "video_render_active",
			description: "列出当前真正在跑的渲染(队列里查得到的),含所在分镜、档位与排队位置。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
			},
			execute: wrap(async (args) => service.activeRenders(args.project)),
		}),
		tool({
			name: "video_render_status",
			description: "查一次渲染任务的状态(queued/running/done/failed)与队列位置。",
			parameters: {
				renderId: { type: "string", required: true, description: "video_render 返回的 renderId" },
			},
			execute: wrap(async (args) => service.renderStatus(args.renderId)),
		}),
		tool({
			name: "video_export",
			description:
				"按剪辑列表导出成片:每段按 in/out 现切、统一编码后拼接。原片不动,可重复导出。",
			parameters: {
				project: { type: "string", required: true, description: "项目 id" },
				edit: { type: "string", description: "剪辑列表 id,默认 ep01" },
				width: { type: "number", description: "覆盖输出宽" },
				height: { type: "number", description: "覆盖输出高" },
			},
			execute: wrap(async (args) => service.exportFilm(args.project, args)),
		}),
	];
}

export function registerTools(ctx, service) {
	const tools = ctx?.tools;
	if (!tools || typeof tools.register !== "function") return () => {};
	const disposers = [];
	for (const def of buildToolDefs(service)) {
		try {
			const dispose = tools.register(def);
			if (typeof dispose === "function") disposers.push(dispose);
		} catch (error) {
			ctx?.logger?.warn?.(`[video-factory] 工具注册失败 ${def.name}: ${String(error?.message ?? error)}`);
		}
	}
	return () => {
		for (const dispose of disposers) {
			try {
				dispose();
			} catch {
				/* 卸载失败不阻塞 */
			}
		}
	};
}
