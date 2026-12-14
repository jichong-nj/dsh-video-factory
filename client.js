/**
 * client.js — 视频工厂浏览器端(DSH Web)。
 *
 * 流程(与用户确认过的版本):
 *   入口 → 项目列表(带状态) → 新建(名称/分辨率/介绍)
 *        → 项目内三个页签:剧本 / 分镜 / 成片
 *   剧本:看全文、改、存为新版本、一键生成分镜、在对话里让 AI 改
 *   分镜:按顺序排列的卡片,可配首尾帧、预览、重生成、调脚本、裁剪、锁定
 *   成片:按剪辑列表导出并直接播放
 *
 * 约束:只 require("react");不引 Harness Client 包;样式只用 --dsw-* token;
 * 所有写操作走宿主 /video-factory/api/* 的同一套 service。
 */
window.__ModuleLoader__.load({
	id: "dsh-video-factory",
	factory(require) {
		const React = require("react");
		const { useState, useEffect, useCallback, useRef } = React;
		const h = React.createElement;

		const API = "/video-factory/api";
		const NS = "video-factory";
		const PKG = "dsh-video-factory";
		const CSS_ID = `${PKG}/vf.css`;
		const POLL_MS = 1300;
		const FRAME = 1 / 24;

		const inject = ["slots"];

		/* ───────── 文案 ───────── */

		const ZH = {
			panel: "视频工厂", title: "视频工厂", subtitle: "项目 · 剧本 · 分镜 · 成片", recentVideos: "最近视频",
			projects: "项目", newProject: "新建项目", newSeries: "新建系列", seriesName: "系列名", newEpisode: "新建集", noSeriesProjects: "以下项目不属于任何系列", noProjects: "还没有视频项目。",
			name: "项目名", resolution: "分辨率", intro: "介绍", create: "创建", cancel: "取消", save: "保存",
			back: "全部项目", loading: "加载中…", refresh: "刷新",
			rename: "重命名", renamed: "已改名",
			status: "状态", statusDraft: "草稿", statusMaking: "制作中", statusDone: "制作完成", statusArchived: "已归档",
			tabScript: "剧本", tabAssets: "素材", tabShots: "分镜", tabFilm: "成片",
			scriptHint: "改完保存为新版本;想让 AI 改,直接在对话里说「按 … 改剧本」,我会读这里的最新版本。",
			saveVersion: "保存为新版本", saveDraft: "存为草稿", version: "版本",
			generateShots: "AI 生成分镜", regenerateShots: "重新生成分镜(会替换现有分镜)",
			aiRevise: "让 AI 改", revising: "改写中…", revised: "AI 已改写,确认后保存为新版本",
			workingPlan: "正在用模型拆分镜", workingPlanHint: "模型要读完整个剧本,通常 20–40 秒,请勿离开此页。",
			workingRevise: "正在改写剧本", workingReviseHint: "模型在读当前剧本并按你的要求重写。",
			workingSave: "正在保存剧本", workingSaveHint: "写入新版本并提交。",
			needRefine: "这一镜还没有提示词", outlineBadge: "待写提示词",
			edit: "编辑", savePlan: "保存方案", mentionHint: "输入 @ 选择角色/场景/道具", quoteWarn: "提示词里有引号台词,会和台词字段冲突", kindCast: "角色", kindLocs: "场景", kindProps: "道具", kindStyle: "风格",
			dialogue: "台词", speaker: "说话人", lineText: "说什么", addDialogue: "添加台词", removeLine: "删除这句",
			inject: "全局提示词", injectTitle: "全局提示词注入", injectPositive: "追加到每条提示词(正向)", injectNegative: "不想要的东西(负面)",
			injectPositiveHint: "例:画面干净,不出现任何文字、字幕、水印、logo。留空则不追加。",
			injectNoNegative: "H3 没有负面提示词入口,不再提供「避免」;不想要的东西请写进正向提示词。", injectSaved: "全局提示词已保存",
			shotName: "镜头名称", shotNamePlaceholder: "例如 镜头1 房间画画", discard: "放弃", unsaved: "未保存", negative: "避免", size: "景别", move: "运镜",
			characters: "角色与素材", register: "登记", entityName: "角色名(如 思思)", entityId: "实体 id(可选,留空自动生成)",
			imagePath: "上传图片(可多选,第一张作为基准)", chooseFile: "选择文件", uploading: "上传中…", noFile: "还没选文件", noEntities: "还没有登记任何角色。登记一次,之后所有提到该角色的分镜都会自动带上。",
			candidates: "{n} 张候选", registered: "已登记 {id}", kindCast: "角色", kindLocs: "场景", kindProps: "道具", kindStyle: "风格",
			importRecipe: "导入工作流", workflowPath: "API 格式工作流(.json)的完整路径", importHint: "在 ComfyUI 里用「导出(API)」保存一份,再把路径贴进来", imported: "已导入 {id}", importFailed: "导入失败",
			needFirstFrame: "先给这个镜头设首帧", needRefs: "先给这个镜头选参考图", recipeDefault: "(项目默认)", refImage: "参考图", useDefault: "跟随项目默认", autoFromCast: "(来自角色)",
			elapsed: "已用 {n} 秒", close: "关闭",
			noModelHint: "当前没有可用模型。可以在对话里让 Agent 用 video_storyboard_split 按场景粗切一版。",
			saveFailedHint: "保存失败,内容还在编辑器里,可以稍后重试。",
			modelReady: "模型:{model}", modelNone: "没有可用模型",
			shooting: "分镜", shot: "分镜", addShot: "新建分镜", emptyShots: "还没有分镜。可以先「一键生成分镜」,或在对话里让我按剧本拆。",
			beat: "剧情摘要", beatHint: "不进提示词;写作时作为依据,也会用来匹配出场角色", prompt: "提示词", duration: "时长(秒)", recipe: "工作流", firstFrame: "首帧", lastFrame: "尾帧",
			promptZh: "中文提示词", promptEn: "英文定稿", words: "词", translate: "翻译成英文", retranslate: "重新翻译", translating: "翻译中…", notTranslated: "尚未翻译", playVoice: "试听", addRef: "加参考素材", removeRef: "从这一镜移除", addRefHint: "只列出有基准图的角色/场景/道具;编号按顺序重排", tabZh: "中文", tabEn: "英文", finalEmptyEn: "还没生成,英文是真正提交给模型的版本", finalEnMissing: "这一份是旧流程生成的,只有中文;点「重新生成」补上英文", zhFailed: "英文已生成,中文回译失败", finalZhMissing: "英文生成了,但中文没翻译成功;点「重新生成」再试,或直接看英文", finalPromptEn: "最终提示词(英文,提交用)", building: "正在按六段结构改写", built: "最终提示词已生成", buildFailed: "生成最终提示词失败", finalPrompt: "最终提示词（给模型）", draftPrompt: "我的提示词（人话）", draftHint: "写细节、动作、情绪,用 @ 引用素材;最终提示词由 AI 按 H3 六段法则改写。", buildPrompt: "生成最终提示词", rebuildPrompt: "重新生成", finalEmpty: "还没生成,点上面的按钮",
			expand: "展开", collapse: "收起", expandHint: "展开看中英文提示词", collapseHint: "收起,只看标题和操作",
			translateHint: "把这一镜最终提交的中文提示词整段译成英文:标记与台词逐字保留,台词不翻译。定稿后渲染优先用英文。",
			enStale: "中文改过了,英文定稿已过期", enSaved: "已生成英文定稿", enFailed: "翻译失败",
			autoFrame: "自动(场景/角色基准)", preview: "预览", remove: "删除",
			moveUp: "上移", moveDown: "下移", lock: "锁定", unlock: "解锁", trim: "入点/出点", toEnd: "到片尾",
			frameBack: "退一帧", frameForward: "进一帧", queued: "已提交", cached: "命中缓存", rendering: "生成中", done: "完成", failed: "失败",
			loadFailed: "加载失败", actionFailed: "操作失败", verified: "素材校验通过", verifyFailed: "有素材缺失",
			confirmed: "已保存", needPrompt: "还没有提示词", noRecipe: "未指定工作流",
			notConfigured: "还没有 recipe。先在 ComfyUI 里导出 API 工作流,再用 video_recipe_save 登记。",
			confirmDelete: "删除这个分镜?已生成的片子会保留。", confirmAgain: "确认删除", duplicate: "复制本镜", insertAfter: "插入新镜", newShotLabel: "新分镜", fullClips: "用完整片段", fullClipsDone: "已改用完整片段,记得重新导出", addShotHint: "在当前分镜后插入一个空镜头", splitHint: "复制本镜后在两镜里分别改", added: "已新增分镜",
			export: "导出成片", exporting: "导出中…", exported: "已导出", playFilm: "播放成片",
			emptyFilm: "分镜都出片后才能导出。", progress: "{n}/{total} 已锁定", history: "提交记录",
			noRender: "尚未出片", trimInvalid: "出点必须大于入点", stateLost: "任务状态丢失,已刷新",
			shotCount: "{n} 个分镜", statusChanged: "状态已更新", splitDone: "已生成 {n} 个分镜",
			truncated: "模型输出被截断,只保留了能解析的部分",
			"state.draft": "草稿", "state.keyframe_ok": "关键帧", "state.rendering": "生成中", "state.rendered": "已出片",
			"state.approved": "已锁定", "state.stale": "待重出",
			assetLibrary: "素材库", canonical: "基准", setCanonical: "设为基准",
			entityDesc: "角色设定", voiceSample: "音色样本", voiceHint: "3–5 秒单人说话,无背景音;渲染时角色会用这个音色(最多 3 个角色)", clearVoice: "清除音色", voiceSaved: "音色已保存", entityDescHint: "一段话写清身份、年龄、身高、性格、音色、关系。外貌交给参考图,这里不要重复描写长相。",
			entityDescPlaceholder: "例:6岁女孩,身高1.2米,好奇心强,胆子不小;说话清脆;是动物王国的新女王",
			editEntity: "编辑", descEmpty: "还没有角色设定", addImages: "补充图片", saveMeta: "保存设定",
			savedLocal: "已保存",
			stop: "停止", stopping: "正在停止…", busyBatch: "一键制作正在运行,先停止或等它结束", busyRender: "还有镜头正在生成,等它完成",
			batchProgress: "{done}/{total}", batchCurrent: "正在生成 {id}", batchStopped: "已停止", batchIdle: "准备中…", batchInterrupted: "已中断(插件重载)", batchFailedCount: "失败 {n} 镜", batchResume: "继续", batchRemaining: "剩 {n} 镜", activeTitle: "正在生成", activeQueued: "排队第 {n}", activeStop: "停止这一镜",
			batch: "一键制作", batchStart: "开始制作", batchSelectAll: "全选", batchClearAll: "全不选", batchPicked: "已选 {n}/{total} 镜", batchLockedCount: "{n} 已锁定", gradeDraft: "预览", gradeFinal: "成品", gradeHigh: "高清 · 原生 1056×608", gradeHd: "超分 · 放大 1728×960", gradeLabel: "档位", renderDraft: "生成预览", renderFinal: "生成成品", renderHigh: "生成高清", renderUpscale: "超分",
			renderBtn: "生成", renderMenuHint: "选一个档位出片:预览 0.2MP / 成品 0.4MP / 高清 0.6MP",
			renderDraftHint: "0.2MP · 最快,先看构图", renderFinalHint: "0.4MP · 正片用", renderHighHint: "0.6MP · 本机上限",
			dialogueInlineHint: "台词直接写在上面的提示词里,例如「@小白-说:再玩一会儿嘛。」", sizeMoveDuration: "景别 / 运镜 / 时长(秒)", cameraTagHint: "景别+运镜会自动生成这个镜头标签,放进提示词",
			saveBeforeTranslate: "有改动,先保存再翻译", enReadonlyHint: "只读,重新翻译才更新", autoTag: "运镜参考",
			requestTitle: "调用请求",
			requestPrompt: "最终提示词", requestInputs: "参考输入", requestGraph: "ComfyUI API 图",
			requestUnavailable: "这一版没有保存请求体(旧版本)",
			enEditableHint: "英文可以直接手改,点保存方案才生效",
			editing: "编辑中", editHint: "编辑提示词、剧情摘要、景别与时长", versions: "历史版本", pickThenConfirm: "点缩略图预览,点右下角圆圈选中,再点确定", confirm: "确定", versionPick: "选择一个版本播放", setDefault: "设为默认", isDefault: "默认",
			playVersion: "播放", lockHint: "锁定后禁止编辑与重渲,需先解锁", lockedBadge: "已锁定", lockNow: "锁定此镜", unlockNow: "解锁", batchWorking: "正在按顺序制作", batchStarting: "提交中…",
			batchDone: "完成 {n} 镜", batchFailed: "{n} 镜失败", fromShot: "起始分镜", toShot: "结束分镜",
			batchHint: "ComfyUI 单队列,会一镜一镜串行跑;失败的镜头不会中断后续。",
		};
		const EN = {
			panel: "Video factory", title: "Video factory", subtitle: "Projects · scripts · shots · films", recentVideos: "Recent videos",
			projects: "Projects", newProject: "New project", newSeries: "New series", seriesName: "Series name", newEpisode: "New episode", noSeriesProjects: "Projects not in a series", noProjects: "No video projects yet.",
			name: "Name", resolution: "Resolution", intro: "Intro", create: "Create", cancel: "Cancel", save: "Save",
			back: "All projects", loading: "Loading…", refresh: "Refresh",
			rename: "Rename", renamed: "Renamed",
			status: "Status", statusDraft: "Draft", statusMaking: "In production", statusDone: "Finished", statusArchived: "Archived",
			tabScript: "Script", tabAssets: "Assets", tabShots: "Shots", tabFilm: "Film",
			scriptHint: "Saving creates a new version. To let the agent edit it, just ask in chat — it reads the latest version here.",
			saveVersion: "Save as new version", saveDraft: "Save draft", version: "Version",
			generateShots: "AI storyboard", regenerateShots: "Regenerate storyboard (replaces shots)",
			aiRevise: "Ask AI to revise", revising: "Revising…", revised: "Revised — review, then save as a new version",
			workingPlan: "Generating the storyboard", workingPlanHint: "The model reads the whole script; usually 20–40 seconds. Stay on this page.",
			workingRevise: "Revising the script", workingReviseHint: "The model is rewriting your script as instructed.",
			workingSave: "Saving the script", workingSaveHint: "Writing a new version and committing.",
			needRefine: "This shot has no prompt yet", outlineBadge: "No prompt",
			edit: "Edit", savePlan: "Save plan", mentionHint: "Type @ to pick a character, location or prop", quoteWarn: "Quoted speech in the prompt conflicts with the dialogue field", kindCast: "Cast", kindLocs: "Location", kindProps: "Prop", kindStyle: "Style",
			dialogue: "Dialogue", speaker: "Speaker", lineText: "Line", addDialogue: "Add line", removeLine: "Remove line",
			inject: "Global prompt", injectTitle: "Global prompt injection", injectPositive: "Appended to every prompt", injectNegative: "Things to avoid",
			injectPositiveHint: "e.g. Clean frame, no text, subtitles, watermarks or logos. Leave empty to skip.",
			injectNoNegative: "H3 has no negative prompt input, so \"avoid\" is gone; put anything unwanted into the positive prompt.", injectSaved: "Global prompt saved",
			shotName: "Shot name", shotNamePlaceholder: "e.g. Shot 1 — drawing in the room", discard: "Discard", unsaved: "Unsaved", negative: "Avoid", size: "Shot size", move: "Camera",
			characters: "Characters & assets", register: "Register", entityName: "Character name", entityId: "Entity id (optional, auto)",
			imagePath: "Upload images (multi-select; first one becomes canonical)", chooseFile: "Choose files", uploading: "Uploading…", noFile: "No file selected", noEntities: "No characters registered yet. Register once; every shot that mentions the name picks it up automatically.",
			candidates: "{n} candidates", registered: "Registered {id}", kindCast: "Character", kindLocs: "Location", kindProps: "Prop", kindStyle: "Style",
			importRecipe: "Import workflow", workflowPath: "Full path to an API-format workflow (.json)", importHint: "In ComfyUI use Export (API) to save one, then paste its path", imported: "Imported {id}", importFailed: "Import failed",
			needFirstFrame: "Set a first frame for this shot", needRefs: "Pick reference images for this shot", recipeDefault: "(project default)", refImage: "Reference", useDefault: "Project default", autoFromCast: "(from cast)",
			elapsed: "{n}s elapsed", close: "Close",
			noModelHint: "No model is available. Ask the agent in chat to run video_storyboard_split for a rough split.",
			saveFailedHint: "Save failed; your text is still in the editor.",
			modelReady: "Model: {model}", modelNone: "No model available",
			shooting: "Shots", shot: "Shot", addShot: "Add shot", emptyShots: "No shots yet. Generate a storyboard, or ask the agent to split the script.",
			beat: "Story beat", beatHint: "Not sent to the prompt — it guides writing and character matching", prompt: "Prompt", duration: "Duration (s)", recipe: "Workflow", firstFrame: "First frame", lastFrame: "Last frame",
			promptZh: "Chinese prompt", promptEn: "English final", words: "words", translate: "Translate to English", retranslate: "Re-translate", translating: "Translating…", notTranslated: "Not translated yet", playVoice: "Preview", addRef: "Add reference", removeRef: "Remove from this shot", addRefHint: "Only entities with a baseline image; indices renumber", tabZh: "中文", tabEn: "English", finalEmptyEn: "Not built yet — English is what gets submitted", finalEnMissing: "Generated by the old flow — Chinese only. Rebuild to add English.", zhFailed: "English built; Chinese translation failed", finalZhMissing: "English is ready but the Chinese pass failed. Rebuild to retry, or read the English tab.", finalPromptEn: "Final prompt (English, submitted)", building: "Rewriting into the six sections", built: "Final prompt saved", buildFailed: "Failed to build the final prompt", finalPrompt: "Final prompt (for the model)", draftPrompt: "My prompt (plain words)", draftHint: "Write details, actions, feelings; @ references assets. AI rewrites it into H3 six sections.", buildPrompt: "Build final prompt", rebuildPrompt: "Rebuild", finalEmpty: "Not built yet — use the button above",
			expand: "Expand", collapse: "Collapse", expandHint: "Show the Chinese and English prompts", collapseHint: "Collapse to just the title and actions",
			translateHint: "Translate this shot's final Chinese prompt as a whole: markers and dialogue stay byte for byte, dialogue is not translated. Rendering prefers the English final once saved.",
			enStale: "Chinese changed — the English final is out of date", enSaved: "English final saved", enFailed: "Translation failed",
			autoFrame: "Auto (scene/character reference)", preview: "Preview", remove: "Delete",
			moveUp: "Move up", moveDown: "Move down", lock: "Lock", unlock: "Unlock", trim: "In / out", toEnd: "to end",
			frameBack: "One frame back", frameForward: "One frame forward", queued: "Submitted", cached: "Cache hit", rendering: "Rendering", done: "Done", failed: "Failed",
			loadFailed: "Failed to load", actionFailed: "Action failed", verified: "Assets verified", verifyFailed: "Some assets are missing",
			confirmed: "Saved", needPrompt: "No prompt", noRecipe: "No workflow",
			notConfigured: "No recipe yet. Export an API workflow from ComfyUI, then register it with video_recipe_save.",
			confirmDelete: "Delete this shot? Rendered media stays on disk.", confirmAgain: "Confirm delete", duplicate: "Duplicate", insertAfter: "Insert shot", newShotLabel: "New shot", fullClips: "Use full clips", fullClipsDone: "Switched to full clips — re-export the film", addShotHint: "Insert an empty shot after this one", splitHint: "Duplicate, then edit each half", added: "Shot added",
			export: "Export film", exporting: "Exporting…", exported: "Exported", playFilm: "Play film",
			emptyFilm: "Every shot needs a render before exporting.", progress: "{n}/{total} locked", history: "Commits",
			noRender: "Not rendered", trimInvalid: "Out must be greater than in", stateLost: "Lost the job state; refreshed",
			shotCount: "{n} shots", statusChanged: "Status updated", splitDone: "Generated {n} shots",
			truncated: "Model output was truncated; only the parseable part was kept",
			"state.draft": "Draft", "state.keyframe_ok": "Keyframe", "state.rendering": "Rendering", "state.rendered": "Rendered",
			"state.approved": "Locked", "state.stale": "Needs re-render",
			assetLibrary: "Asset library", canonical: "Base", setCanonical: "Set as base",
			entityDesc: "Character profile", voiceSample: "Voice sample", voiceHint: "3–5s, single speaker, no background noise; the character will speak with this voice (max 3 per shot)", clearVoice: "Remove voice", voiceSaved: "Voice saved", entityDescHint: "One paragraph: identity, age, height, personality, voice, relationships. Appearance comes from the reference image; do not describe looks here.",
			entityDescPlaceholder: "e.g. 6-year-old girl, 1.2 m tall, curious and brave; clear child voice; the new queen of the animal kingdom",
			editEntity: "Edit", descEmpty: "No profile yet", addImages: "Add images", saveMeta: "Save profile",
			savedLocal: "Saved",
			stop: "Stop", stopping: "Stopping…", busyBatch: "A batch is running — stop it or wait for it to finish", busyRender: "Another shot is still rendering — wait for it", batchProgress: "{done}/{total}", batchCurrent: "Rendering {id}", batchStopped: "Stopped", batchIdle: "Starting…", batchInterrupted: "Interrupted (plugin reload)", batchFailedCount: "{n} failed", batchResume: "Resume", batchRemaining: "{n} left", activeTitle: "Rendering", activeQueued: "queue #{n}", activeStop: "Stop this render",
			batch: "Make all", batchStart: "Start", batchSelectAll: "Select all", batchClearAll: "Clear", batchPicked: "{n}/{total} selected", batchLockedCount: "{n} locked", gradeDraft: "Preview", gradeFinal: "Final", gradeHigh: "High · native 1056×608", gradeHd: "Upscale · 1728×960", gradeLabel: "Grade", renderDraft: "Preview render", renderFinal: "Final render", renderHigh: "High render", renderUpscale: "Upscale",
			renderBtn: "Render", renderMenuHint: "Pick a grade: preview 0.2MP / final 0.4MP / high 0.6MP",
			renderDraftHint: "0.2MP · fastest, check framing", renderFinalHint: "0.4MP · for the film", renderHighHint: "0.6MP · machine limit",
			dialogueInlineHint: "Dialogue goes inline in the prompt above, e.g. \"@Xiaobai-说:再玩一会儿嘛。\"", sizeMoveDuration: "Shot size / camera move / duration (s)", cameraTagHint: "Shot size and camera move become this camera tag inside the prompt",
			saveBeforeTranslate: "Changed — save first, then translate", enReadonlyHint: "Read-only; re-translate to update", autoTag: "camera hint",
			requestTitle: "ComfyUI request",
			requestPrompt: "Final prompt", requestInputs: "Reference inputs", requestGraph: "ComfyUI API graph",
			requestUnavailable: "No request body saved for this version (older render)",
			enEditableHint: "The English can be edited by hand; nothing is saved until you save the plan",
			editing: "Editing", editHint: "Edit the prompt, beat, shot size and duration", versions: "Versions", pickThenConfirm: "Tap a tile to preview, tap the circle to select, then confirm", confirm: "Confirm", versionPick: "Pick a version to play", setDefault: "Set default", isDefault: "default",
			playVersion: "Play", lockHint: "Locked shots cannot be edited or re-rendered until unlocked", lockedBadge: "Locked", lockNow: "Lock", unlockNow: "Unlock", batchWorking: "Rendering in order", batchStarting: "Submitting…",
			batchDone: "{n} shots done", batchFailed: "{n} failed", fromShot: "From shot", toShot: "To shot",
			batchHint: "ComfyUI runs a single queue, so shots render one after another; a failure does not stop the rest.",
		};

		let translate = null;
		function t(key, vars) {
			if (typeof translate === "function") {
				try {
					const value = translate(key, vars);
					if (value !== undefined && value !== null && value !== "" && value !== key) return value;
				} catch {
					/* 退回本地词典 */
				}
			}
			const table = String(navigator?.language ?? "").startsWith("en") ? EN : ZH;
			let text = table[key] ?? ZH[key] ?? key;
			if (vars) for (const [name, value] of Object.entries(vars)) text = text.split(`{${name}}`).join(String(value));
			return text;
		}

		const STATUS = [
			{ id: "draft", key: "statusDraft", tone: "" },
			{ id: "making", key: "statusMaking", tone: "warn" },
			{ id: "done", key: "statusDone", tone: "ok" },
			{ id: "archived", key: "statusArchived", tone: "" },
		];
		const RESOLUTIONS = ["1280x720", "1920x1080", "720x1280", "1080x1920", "1024x1024", "864x1080"];
		const STATE_TONE = { draft: "", keyframe_ok: "warn", rendering: "warn", rendered: "ok", approved: "ok", stale: "err" };

		function aspectOf(label) {
			const [w, h] = String(label).split("x").map(Number);
			if (!w || !h) return "16:9";
			const ratio = w / h;
			if (Math.abs(ratio - 16 / 9) < 0.05) return "16:9";
			if (Math.abs(ratio - 9 / 16) < 0.05) return "9:16";
			if (Math.abs(ratio - 1) < 0.05) return "1:1";
			if (Math.abs(ratio - 4 / 5) < 0.05) return "4:5";
			return w >= h ? "16:9" : "9:16";
		}

		/* ───────── 网络 ───────── */

		async function api(cmd, args = {}) {
			const response = await fetch(`${API}/cmd`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ cmd, args }),
			});
			const payload = await response.json().catch(() => null);
			if (!response.ok || !payload?.ok) throw new Error(payload?.message ?? `${cmd} 失败(${response.status})`);
			return payload.data;
		}

		// "864x480" → "864×480 · 480P"
		const resLabel = (width, height) => {
			if (!width || !height) return "";
			return `${width}×${height} · ${Math.round(Number(height))}P`;
		};

		const fileUrl = (projectId, rel) =>
			rel ? `${API}/file?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(rel)}` : "";

		// 名字的提交判定:去空白、空名不改、同名不改(否则 Enter 后 onBlur 会再提交一次)
		const nextProjectName = (draft, current) => {
			const next = String(draft ?? "").trim();
			if (next === "" || next === String(current ?? "")) return "";
			return next;
		};

		// 成片以磁盘上的导出文件为准(新的在前),而不是"这次会话点了导出才记得"
		const latestExport = (list) => {
			if (!Array.isArray(list)) return null;
			return list.find((item) => item && typeof item.file === "string" && item.file !== "") ?? null;
		};

		// 视频缩略图:宿主按需抽一帧并缓存
		const thumbUrl = (projectId, rel) =>
			rel ? `${API}/thumb?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(rel)}&t=0.6` : "";

		/* ───────── 样式 ───────── */

		function ensureCss() {
			if (typeof document === "undefined" || document.getElementById(CSS_ID)) return;
			const style = document.createElement("style");
			style.id = CSS_ID;
			style.textContent = `
.vf-root,.vf-root *{box-sizing:border-box;}
.vf-root{display:flex;flex-direction:column;height:100%;min-height:0;font-family:var(--dsw-font-family,system-ui);color:var(--dsw-alias-label-primary,#111);}
.vf-head{display:flex;align-items:center;gap:10px;padding:12px 18px;border-bottom:1px solid var(--dsw-alias-border-l2,#e6e6e6);}
.vf-head h2{margin:0;font-size:var(--dsw-font-s-14-font-size,14px);font-weight:600;}
.vf-title-btn{display:inline-flex;align-items:center;gap:6px;border:1px solid transparent;background:transparent;padding:2px 5px;border-radius:6px;font:inherit;font-size:var(--dsw-font-s-14-font-size,14px);font-weight:600;color:inherit;cursor:text;max-width:340px;}
.vf-title-btn:hover{border-color:var(--dsw-alias-border-l3,#ddd);background:var(--dsw-alias-bg-layer-2,#f6f6f6);}
.vf-title-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.vf-title-edit{font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary,#8a8a8a);opacity:0;transition:opacity .12s;}
.vf-title-btn:hover .vf-title-edit{opacity:1;}
.vf-title-input{font:inherit;font-size:var(--dsw-font-s-14-font-size,14px);font-weight:600;padding:2px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l3,#ddd);background:var(--dsw-specific-input-major,transparent);color:inherit;min-width:180px;max-width:340px;}
.vf-sub{color:var(--dsw-alias-label-tertiary,#8a8a8a);font-size:var(--dsw-font-xxs-12-font-size,12px);}
.vf-body{flex:1;min-height:0;overflow:auto;padding:14px 18px;display:flex;flex-direction:column;gap:12px;}
.vf-btn{border:1px solid var(--dsw-alias-border-l2,#ddd);background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;border-radius:var(--dsw-radius-sm,6px);padding:4px 10px;font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:1.6;cursor:pointer;}
.vf-btn:hover{background:var(--dsw-alias-interactive-bg-hover,#f4f4f4);}
.vf-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#2f6fed);outline-offset:1px;}
.vf-btn.primary{background:var(--dsw-alias-state-business-primary,#2f6fed);border-color:transparent;color:#fff;}
.vf-btn.ghost{border-color:transparent;background:transparent;}
.vf-btn.danger:hover{background:var(--dsw-alias-interactive-bg-hover-danger,#fdecec);color:var(--dsw-alias-state-error-primary,#c62828);}
.vf-btn:disabled{opacity:.45;cursor:not-allowed;}
.vf-series{display:flex;flex-direction:column;gap:8px;margin:12px 0;padding:12px 14px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-1,transparent);}
.vf-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px;}
.vf-pcard{text-align:left;border:1px solid var(--dsw-alias-border-l3,#e6e6e6);border-radius:var(--dsw-radius-md,10px);padding:12px;cursor:pointer;background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;display:flex;flex-direction:column;gap:6px;}
.vf-pcard:hover{background:var(--dsw-alias-interactive-bg-hover,#f7f7f7);}
.vf-pcard:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#2f6fed);}
.vf-pcard[aria-current="true"]{border-color:var(--dsw-alias-state-business-primary,#2f6fed);}
.vf-pcard .nm{font-size:var(--dsw-font-s-14-font-size,14px);font-weight:600;}
.vf-recipe-list{display:flex;flex-direction:column;gap:6px;margin:8px 0;max-height:50vh;overflow:auto;}
.vf-recipe-item{display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l3,#e2e8f0);border-radius:8px;}
.vf-recipe-name{font-size:12.5px;font-weight:600;}
.vf-form{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l3,#e6e6e6);border-radius:var(--dsw-radius-md,8px);padding:12px;max-width:520px;}
.vf-form label{font-size:var(--dsw-font-xxs-12-font-size,11px);color:var(--dsw-alias-label-secondary,#666);}
.vf-form input,.vf-form select,.vf-form textarea{font:inherit;font-size:var(--dsw-font-xxs-12-font-size,12px);padding:5px 7px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l3,#ddd);background:var(--dsw-specific-input-major,transparent);color:inherit;width:100%;}
.vf-tabs{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l2,#e6e6e6);}
.vf-tab{border:none;background:transparent;color:var(--dsw-alias-label-secondary,#666);padding:7px 12px;font-size:var(--dsw-font-xxs-12-font-size,13px);cursor:pointer;border-bottom:2px solid transparent;}
.vf-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary,#111);border-bottom-color:var(--dsw-alias-state-business-primary,#2f6fed);font-weight:600;}
.vf-tab:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#2f6fed);}
.vf-script{display:flex;flex-direction:column;gap:8px;flex:1;min-height:0;}
.vf-script textarea{width:100%;min-height:340px;flex:1;font-family:ui-monospace,monospace;font-size:var(--dsw-font-xxs-12-font-size,12px);line-height:1.7;padding:12px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dsw-alias-border-l3,#ddd);background:var(--dsw-specific-input-major,transparent);color:inherit;resize:vertical;}
.vf-cards{display:flex;flex-direction:column;gap:12px;}
/* 竖排一行一镜:左预览右信息。display 只能在这里声明一次,否则会被后面的规则覆盖 */
.vf-card{display:grid;grid-template-columns:260px 1fr;gap:14px;align-items:start;border:1px solid var(--dsw-alias-border-l3,#e6e6e6);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-1,transparent);padding:10px;}
@media (max-width:900px){.vf-card{grid-template-columns:1fr;}}
.vf-slots{grid-column:1/-1;display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:2px 0 4px;border-bottom:1px dashed var(--dsw-alias-border-l3,#e6e6e6);margin-bottom:4px;}
.vf-slots.empty{justify-content:flex-start;border-bottom:none;margin-bottom:0;}
/* 图片和音色一样大的方框:图片在前,音色在后,末尾一个 + */
.vf-slot{position:relative;width:64px;display:flex;flex-direction:column;align-items:center;gap:3px;margin:0;padding:0;border:none;background:transparent;color:inherit;}
.vf-slot img,.vf-slot-ph,.vf-slot-play{width:64px;height:64px;object-fit:cover;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l3,#ddd);background:var(--dsw-alias-bg-layer-2,#f4f4f4);}
.vf-slot-ph{display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary,#999);font-size:11px;}
.vf-slot-play{display:flex;align-items:center;justify-content:center;font-size:22px;cursor:pointer;}
.vf-slot-play:hover{background:var(--dsw-alias-interactive-bg-hover,#eef2ff);}
.vf-slot figcaption{font-size:11px;color:var(--dsw-alias-label-secondary,#666);max-width:76px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.vf-slot-badge{position:absolute;top:-6px;left:-6px;z-index:2;font-size:10px;line-height:1;padding:3px 5px;border-radius:999px;background:#111827;color:#fff;font-weight:600;}
.vf-slot-del{position:absolute;top:-6px;right:-6px;z-index:2;width:17px;height:17px;line-height:1;border-radius:999px;border:none;background:#ef4444;color:#fff;font-size:13px;cursor:pointer;padding:0;}
.vf-slot-add{width:64px;height:64px;border-radius:8px;border:1.5px dashed var(--dsw-alias-border-l3,#cbd5e1);background:transparent;color:var(--dsw-alias-label-secondary,#64748b);font-size:22px;line-height:1;cursor:pointer;}
.vf-slot-add:hover{border-color:var(--dsw-alias-state-business-primary,#2f6fed);color:var(--dsw-alias-state-business-primary,#2f6fed);}
.vf-slot-pin{position:absolute;top:-6px;right:-6px;z-index:3;border:none;background:#f59e0b;color:#fff;border-radius:999px;width:16px;height:16px;font-size:9px;line-height:1;cursor:pointer;padding:0;}
.vf-pick-tabs{display:flex;gap:8px;margin:6px 0 8px;}
.vf-pick-tab{font:inherit;font-size:12px;padding:4px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l3,#e2e8f0);background:transparent;color:inherit;cursor:pointer;}
.vf-pick-tab.on{background:var(--dsw-alias-state-business-primary,#2f6fed);border-color:transparent;color:#fff;}
.vf-asset-card{border:1px solid var(--dsw-alias-border-l3,#e6e6e6);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-1,transparent);padding:10px;display:flex;flex-direction:column;gap:8px;min-width:0;}
.vf-asset-card .vf-id{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.vf-asset-card .vf-label{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.vf-side-recent{padding:8px 4px 0;margin-top:6px;border-top:1px solid var(--dsw-alias-border-l3);}
.vf-side-recent-head{padding:0 7px 5px;color:var(--dsw-alias-label-tertiary);font-size:10px;letter-spacing:.3px;text-transform:uppercase;}
.vf-side-item{appearance:none;width:100%;display:flex;flex-direction:column;gap:1px;align-items:stretch;text-align:left;background:transparent;color:var(--dsw-alias-label-primary);border:0;border-radius:7px;padding:6px 7px;cursor:pointer;font:inherit;}
.vf-side-item:hover{background:var(--dsw-alias-interactive-bg-hover);}
.vf-side-item.active{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2f6fed) 13%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-state-business-primary,#2f6fed);}
.vf-side-item.active .vf-side-name{color:var(--dsw-alias-state-business-primary,#2f6fed);}
.vf-side-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;font-weight:550;}
.vf-side-meta{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:10px;}
.vf-side-entry{position:relative;display:inline-flex;align-items:center;justify-content:center;}
/* 侧栏顶部的大号入口:和工作台同款卡片,副标题换成视频工厂的流程 */
button:has([data-video-factory-entry]){
  min-height:58px;margin:4px 2px 10px;border-radius:12px;
  border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#2f6fed) 24%,transparent);
  background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary,#2f6fed) 16%,transparent),color-mix(in srgb,var(--dsw-alias-state-business-primary,#2f6fed) 4%,transparent));
  box-shadow:0 4px 14px color-mix(in srgb,var(--dsw-alias-state-business-primary,#2f6fed) 12%,transparent);
}
button:has([data-video-factory-entry]):hover{
  border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2f6fed) 55%,transparent);
  background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary,#2f6fed) 22%,transparent),color-mix(in srgb,var(--dsw-alias-state-business-primary,#2f6fed) 7%,transparent));
}
button:has([data-video-factory-entry]) [class*="panelGlyph"] svg{width:26px;height:26px;}
button:has([data-video-factory-entry]) [class*="panelTitle"]{font-size:15px;font-weight:650;line-height:20px;}
button:has([data-video-factory-entry]) [class*="panelTitle"]::after{content:"剧本 · 分镜 · 成片";display:block;font-size:9.5px;font-weight:400;line-height:12px;color:var(--dsw-alias-label-tertiary,#8a929e);letter-spacing:0;}
button:has([data-video-factory-entry]) [class*="panelGlyph"]{overflow:visible;}
.vf-batchbar{display:flex;align-items:center;gap:12px;padding:10px 18px;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-2,#f4f6fa);border-bottom:1px solid var(--dsw-alias-border-l2,#e3e7ee);}
.vf-batchbar-info{display:flex;align-items:baseline;gap:8px;white-space:nowrap;}
.vf-batchbar-count{font-size:var(--dsw-font-s-14-font-size,13px);font-weight:600;}
.vf-batchbar.inline{flex:1;min-width:220px;padding:0;background:transparent;border:0;gap:8px;}
.vf-batchbar-track{flex:1;height:10px;min-width:80px;border-radius:999px;overflow:hidden;background:var(--dsw-alias-bg-layer-1,#e6eaf1);box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l3,#dfe4ec);}
.vf-batchbar-fill{height:100%;border-radius:999px;background:var(--dsw-alias-state-business-primary,#2f6fed);transition:width .4s ease;position:relative;overflow:hidden;}
.vf-batchbar-fill[data-running="1"]::after{content:"";position:absolute;inset:0;background-image:linear-gradient(45deg,rgba(255,255,255,.4) 25%,transparent 25%,transparent 50%,rgba(255,255,255,.4) 50%,rgba(255,255,255,.4) 75%,transparent 75%);background-size:14px 14px;animation:vf-stripes .9s linear infinite;}
@keyframes vf-stripes{from{background-position:0 0}to{background-position:14px 0}}
@media (prefers-reduced-motion: reduce){.vf-batchbar-fill[data-running="1"]::after{animation:none;}}
.vf-asset-card{cursor:pointer;}
.vf-asset-card:hover{border-color:var(--dsw-alias-state-business-primary,#2f6fed);}
.vf-ovl{position:absolute;top:6px;left:6px;right:6px;display:flex;gap:6px;align-items:center;z-index:3;pointer-events:none;}
.vf-ovl>*{pointer-events:auto;}
.vf-chip{appearance:none;border:1px solid #ffffff33;background:#000000a8;color:#fff;border-radius:999px;padding:2px 8px;font-size:11px;line-height:1.6;cursor:pointer;backdrop-filter:blur(2px);}
.vf-chip:disabled{opacity:.5;cursor:default;}
.vf-chip.locked{background:#b26a00d0;border-color:#ffffff44;}
.vf-preview{position:relative;}
.vf-chip.res{margin-left:auto;background:#000000b8;}
.vf-chip.res.solid{margin-left:0;position:absolute;top:6px;right:6px;background:#000000c8;}
.vf-vwrap{position:relative;display:block;}
.vf-vplayer{position:relative;min-width:0;}
/* 版本弹窗要比通用 modal 宽:用双类提高优先级,不然被后面的 .vf-modal 覆盖 */
.vf-modal.vf-vmodal{width:min(1180px,calc(100vw - 48px));display:grid;grid-template-columns:minmax(0,1fr);gap:12px;max-height:88vh;overflow:auto;}
.vf-modal.vf-vmodal[data-side="1"]{grid-template-columns:minmax(0,1fr) 380px;}
@media (max-width:1000px){.vf-modal.vf-vmodal[data-side="1"]{grid-template-columns:minmax(0,1fr);}}
.vf-vmain{display:flex;flex-direction:column;gap:10px;min-width:0;}
.vf-vside{min-width:0;}
.vf-vside .vf-request{max-height:none;height:100%;}
.vf-blist{display:flex;flex-direction:column;gap:1px;flex:1;min-height:0;overflow:auto;padding:8px 12px;}
.vf-brow-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;}
.vf-modal.batch{width:min(560px,calc(100vw - 48px));max-height:78vh;padding:0;gap:0;overflow:hidden;}
.vf-batch-head{display:flex;flex-direction:column;gap:6px;padding:18px 20px 12px;border-bottom:1px solid var(--dsw-alias-border-l3);}
.vf-brow-count{font-size:12px;font-weight:600;}
.vf-batch-foot{display:flex;align-items:center;gap:8px;padding:12px 20px;border-top:1px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);}
.vf-brow{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:6px;cursor:pointer;}
.vf-brow[data-on="1"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2f6fed) 8%,transparent);}
.vf-brow[data-locked="1"]{opacity:.55;cursor:not-allowed;}
.vf-brow[data-locked="1"] input{cursor:not-allowed;}
.vf-brow input{accent-color:var(--dsw-alias-state-business-primary,#2f6fed);}
.vf-brow .vf-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.vf-vgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:10px;max-height:52vh;overflow:auto;padding:2px;margin:8px 0;}
.vf-vcard{position:relative;border:1px solid var(--dsw-alias-border-l3);border-radius:10px;overflow:hidden;background:var(--dsw-alias-bg-layer-1);}
.vf-vcard[data-chosen="1"]{border-color:var(--dsw-alias-state-success-primary,#2e7d32);box-shadow:0 0 0 1px var(--dsw-alias-state-success-primary,#2e7d32);}
.vf-vthumb{position:relative;display:block;width:100%;padding:0;border:0;background:#000;cursor:pointer;aspect-ratio:16/9;}
.vf-vthumb img{width:100%;height:100%;object-fit:cover;display:block;}
.vf-vplay{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;font-size:20px;text-shadow:0 1px 4px #000a;opacity:.85;}
.vf-vthumb:hover .vf-vplay{opacity:1;}
.vf-vmeta{display:flex;align-items:center;gap:4px;padding:4px 6px;}
.vf-vpick{position:absolute;right:6px;bottom:26px;width:22px;height:22px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-success-primary,#2e7d32);font-size:13px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;}
.vf-vpreview{width:100%;max-height:40vh;border-radius:8px;background:#000;margin:6px 0;}
.vf-vers{display:flex;flex-direction:column;gap:6px;max-height:50vh;overflow:auto;margin:6px 0;}
.vf-vers-row{display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;}
.vf-vers-row[data-active="1"]{border-color:var(--dsw-alias-state-success-primary,#2e7d32);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2e7d32) 6%,transparent);}
.vf-mention{position:relative;display:flex;flex-direction:column;}
.vf-mention{position:relative;}
.vf-mention-backdrop{position:absolute;inset:0;padding:8px 10px;border:1px solid transparent;border-radius:6px;white-space:pre-wrap;word-break:break-word;overflow:hidden;pointer-events:none;color:transparent;font:inherit;line-height:1.6;}
.vf-mention-backdrop .vf-mention-mark{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2f6fed) 20%,transparent);color:transparent;border-radius:4px;box-shadow:inset 0 -1px 0 color-mix(in srgb,var(--dsw-alias-state-business-primary,#2f6fed) 45%,transparent);}
.vf-mention textarea{position:relative;background:transparent;font:inherit;line-height:1.6;}
/* 提示词里的 <Picture N>/<Audio N>:和缩略图徽章同色;对不上就红。
   底层是透明文字,只显示背景色块,所以这里不设 color。 */
.vf-mk{color:transparent;border-radius:3px;padding:0 2px;}
.vf-mk-p1{background:rgba(37,99,235,.22);} .vf-mk-p2{background:rgba(22,163,74,.22);}
.vf-mk-p3{background:rgba(220,38,38,.22);} .vf-mk-p4{background:rgba(217,119,6,.24);}
.vf-mk-p5{background:rgba(109,40,217,.22);} .vf-mk-p6{background:rgba(14,116,144,.22);}
.vf-mk-p7{background:rgba(190,24,93,.22);} .vf-mk-p8{background:rgba(55,65,81,.20);} .vf-mk-p9{background:rgba(120,53,15,.22);}
.vf-mk-a1{background:rgba(15,118,110,.30);} .vf-mk-a2{background:rgba(124,58,237,.28);} .vf-mk-a3{background:rgba(180,83,9,.28);}
.vf-mk-bad{background:rgba(239,68,68,.45);box-shadow:inset 0 0 0 1px rgba(185,28,28,.9);}
.vf-slot-badge.badge-p1{background:#1d4ed8;} .vf-slot-badge.badge-p2{background:#15803d;}
.vf-slot-badge.badge-p3{background:#b91c1c;} .vf-slot-badge.badge-p4{background:#b45309;}
.vf-slot-badge.badge-p5{background:#6d28d9;} .vf-slot-badge.badge-p6{background:#0e7490;}
.vf-slot-badge.badge-p7{background:#be185d;} .vf-slot-badge.badge-p8{background:#374151;} .vf-slot-badge.badge-p9{background:#78350f;}
.vf-slot-badge.badge-a1{background:#0f766e;} .vf-slot-badge.badge-a2{background:#7c3aed;} .vf-slot-badge.badge-a3{background:#b45309;}
.vf-slot-badge.badge-bad{background:#ef4444;}
.vf-slot-pin{position:absolute;top:-6px;right:-6px;z-index:2;border:none;background:#f59e0b;color:#fff;border-radius:999px;width:16px;height:16px;font-size:9px;line-height:1;cursor:pointer;padding:0;}
.vf-slot-del{position:absolute;top:-6px;right:-6px;z-index:2;width:17px;height:17px;line-height:1;border-radius:999px;border:none;background:#ef4444;color:#fff;font-size:13px;cursor:pointer;padding:0;}
.vf-slot-del.inline{position:static;width:16px;height:16px;font-size:12px;margin-left:4px;}
.vf-slot-label{font-size:11px;}
.vf-picker{max-width:640px;width:min(640px,92vw);}
.vf-pick-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:10px;max-height:52vh;overflow:auto;padding:4px 0;}
.vf-pick-item{display:flex;flex-direction:column;gap:0;padding:0;border:1px solid var(--dsw-alias-border-l3,#e2e8f0);border-radius:10px;background:transparent;color:inherit;position:relative;}
.vf-pick-item:hover{border-color:var(--dsw-alias-state-business-primary,#2f6fed);}
.vf-pick-main{display:flex;flex-direction:column;align-items:center;gap:6px;padding:10px 8px 8px;border:none;background:transparent;color:inherit;cursor:pointer;font:inherit;width:100%;}
.vf-pick-sub{font-size:10px;color:var(--dsw-alias-label-tertiary,#94a3b8);}
.vf-pick-play{position:absolute;right:6px;top:6px;width:22px;height:22px;border-radius:999px;border:none;background:var(--dsw-alias-state-business-primary,#2f6fed);color:#fff;font-size:10px;cursor:pointer;padding:0;}
.vf-pick-item:hover{border-color:var(--dsw-alias-state-business-primary,#2f6fed);}
.vf-pick-item img{width:72px;height:72px;object-fit:cover;border-radius:8px;}
.vf-pick-icon{width:72px;height:72px;display:flex;align-items:center;justify-content:center;border-radius:8px;background:var(--dsw-alias-bg-layer-2,#f1f5f9);font-size:22px;}
.vf-pick-label{font-size:11px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.vf-slot-pick{font-size:10px;max-width:76px;border:1px solid var(--dsw-alias-border-l3,#ddd);border-radius:6px;background:transparent;color:inherit;padding:1px 2px;cursor:pointer;}
.vf-thumb-wrap{position:relative;display:inline-flex;}
.vf-thumb-del{position:absolute;top:-6px;right:-6px;z-index:2;min-width:16px;height:16px;line-height:1;border-radius:999px;border:none;background:#ef4444;color:#fff;font-size:10px;cursor:pointer;padding:0 3px;}
.vf-slot.selected{outline:2px solid var(--dsw-alias-state-business-primary,#2f6fed);outline-offset:2px;border-radius:8px;}
.vf-slot-del{position:absolute;top:-6px;right:-6px;width:16px;height:16px;line-height:1;border-radius:999px;border:none;background:#ef4444;color:#fff;font-size:11px;cursor:pointer;padding:0;}
.vf-warn{color:#b91c1c;font-size:11px;}
.vf-mention-menu{position:absolute;z-index:6;top:100%;left:0;right:0;margin-top:2px;max-height:220px;overflow:auto;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);box-shadow:0 8px 24px #0003;padding:4px;}
.vf-mention-item{display:flex;align-items:center;gap:6px;padding:4px 8px;border-radius:4px;cursor:pointer;font-size:12px;}
.vf-mention-item[data-active="1"]{background:var(--dsw-alias-interactive-bg-hover);}
.vf-clamp{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;line-height:1.5;}
.vf-thumbs{display:flex;flex-wrap:wrap;gap:6px;}
.vf-thumbs .vf-zoom{position:absolute;right:4px;bottom:4px;width:20px;height:20px;line-height:20px;text-align:center;border-radius:4px;background:#0009;color:#fff;font-size:11px;text-decoration:none;}
.vf-thumb-btn{position:relative;}
.vf-thumb{width:56px;height:56px;object-fit:cover;}
.vf-preview{min-width:0;display:flex;align-items:flex-start;}
.vf-preview video,.vf-preview .ph{width:100%;}
.vf-main{min-width:0;display:flex;flex-direction:column;gap:8px;}
/* 引用素材条:S1=Subject1=Picture1 */
.vf-slots{grid-column:1/-1;display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:2px 0 6px;border-bottom:1px dashed var(--dsw-alias-border-l3,#e6e6e6);margin-bottom:6px;}
.vf-slot{position:relative;width:64px;display:flex;flex-direction:column;align-items:center;gap:3px;margin:0;padding:0;border:none;background:transparent;color:inherit;}
.vf-slot img,.vf-slot-ph,.vf-slot-play{width:64px;height:64px;object-fit:cover;border-radius:6px;border:1px solid var(--dsw-alias-border-l3,#ddd);background:var(--dsw-alias-bg-layer-2,#f4f4f4);}
.vf-slot-ph{display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary,#999);font-size:11px;}
.vf-slot-play{display:flex;align-items:center;justify-content:center;font-size:22px;cursor:pointer;}
.vf-slot figcaption{font-size:11px;color:var(--dsw-alias-label-secondary,#666);max-width:76px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.vf-slot-x{position:absolute;top:-6px;right:-6px;z-index:3;width:17px;height:17px;line-height:1;border-radius:999px;border:none;background:#ef4444;color:#fff;font-size:12px;cursor:pointer;padding:0;}
.vf-slot-plus{width:52px;height:52px;border-radius:8px;border:1.5px dashed var(--dsw-alias-border-l3,#cbd5e1);background:transparent;color:var(--dsw-alias-label-secondary,#64748b);font-size:20px;cursor:pointer;align-self:flex-start;}
.vf-slot-plus:hover{border-color:var(--dsw-alias-state-business-primary,#2f6fed);color:var(--dsw-alias-state-business-primary,#2f6fed);}
.vf-slot-badge{position:absolute;top:-6px;left:-6px;z-index:2;font-size:10px;line-height:1;padding:3px 5px;border-radius:999px;background:#111827;color:#fff;font-weight:600;}
.vf-slot-badge.badge-p1{background:#1d4ed8;} .vf-slot-badge.badge-p2{background:#15803d;}
.vf-slot-badge.badge-p3{background:#b91c1c;} .vf-slot-badge.badge-p4{background:#b45309;}
.vf-slot-badge.badge-p5{background:#6d28d9;} .vf-slot-badge.badge-p6{background:#0e7490;}
.vf-slot-badge.badge-p7{background:#be185d;} .vf-slot-badge.badge-p8{background:#374151;}
.vf-slot-badge.badge-a1{background:#0f766e;}
/* 两块提示词并排,横跨整张卡片,把左侧空白用起来 */
/* 剧情/避免 左右等高等宽 */
.vf-meta-pair{grid-column:1/-1;display:grid;grid-template-columns:1fr 1fr;gap:12px;align-items:stretch;margin:6px 0 2px;}
@media (max-width:900px){.vf-meta-pair{grid-template-columns:1fr;}}
.vf-meta-box{display:flex;flex-direction:column;gap:4px;min-width:0;}
.vf-meta-box textarea{flex:1;min-height:72px;resize:vertical;}
/* 只读态用同样的盒子,只是不能改 */
.vf-box{border:1px solid var(--dsw-alias-border-l3,#ddd);border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-specific-input-major,transparent);padding:6px 8px;font-size:12px;line-height:1.7;white-space:pre-wrap;overflow:auto;word-break:break-word;color:inherit;}
.vf-prompt-box .vf-box{flex:1;min-height:220px;}
.vf-meta-box .vf-box{min-height:72px;}
.vf-box.single{min-height:0;padding:4px 8px;}
.vf-box.mono{font-family:ui-monospace,monospace;font-size:12px;}
/* 小窗对话:浮球 + 右侧面板 */
.vf-chat-ball{position:fixed;right:20px;bottom:20px;z-index:900;width:48px;height:48px;border-radius:50%;border:none;cursor:pointer;font-size:20px;color:#fff;background:var(--dsw-alias-state-business-primary,#2f6fed);box-shadow:0 8px 24px rgba(0,0,0,.18);}
.vf-chat-ball:hover{transform:translateY(-1px);}
.vf-chat-panel{position:fixed;right:16px;bottom:16px;z-index:901;width:380px;max-width:calc(100vw - 32px);height:min(560px,calc(100vh - 32px));display:flex;flex-direction:column;border-radius:14px;border:1px solid var(--dsw-alias-border-l3,#e2e8f0);background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 12px 32px rgba(0,0,0,.18);overflow:hidden;}
.vf-chat-head{display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l2,#eef2f7);}
.vf-chat-title{font-size:12.5px;font-weight:600;margin-right:auto;}
.vf-chat-select{font:inherit;font-size:11px;max-width:96px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,#e2e8f0);background:transparent;color:inherit;padding:2px 4px;}
.vf-chat-close{border:none;background:transparent;font-size:16px;line-height:1;cursor:pointer;color:var(--dsw-alias-label-secondary,#64748b);}
.vf-chat-body{flex:1;overflow:auto;padding:10px;display:flex;flex-direction:column;gap:8px;}
.vf-chat-empty{color:var(--dsw-alias-label-tertiary,#94a3b8);font-size:12px;line-height:1.6;}
.vf-chat-msg{max-width:88%;padding:7px 10px;border-radius:12px;font-size:12.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word;}
.vf-chat-msg.user{align-self:flex-end;background:var(--dsw-alias-state-business-primary,#2f6fed);color:#fff;}
.vf-chat-msg.assistant{align-self:flex-start;background:var(--dsw-alias-bg-layer-2,#f1f5f9);color:inherit;}
.vf-chat-tool{align-self:flex-start;font-size:11px;color:var(--dsw-alias-label-secondary,#64748b);background:var(--dsw-alias-bg-layer-2,#f1f5f9);border-radius:8px;padding:4px 8px;max-width:92%;}
.vf-chat-msg.error{align-self:center;background:#fef2f2;color:#b91c1c;font-size:11.5px;}
.vf-chat-composer{display:flex;align-items:flex-end;gap:6px;padding:8px;border-top:1px solid var(--dsw-alias-border-l2,#eef2f7);}
.vf-chat-input{flex:1;resize:none;font:inherit;font-size:12.5px;line-height:1.5;padding:8px 12px;border-radius:16px;border:1px solid var(--dsw-alias-border-l3,#cbd5e1);background:var(--dsw-specific-input-major,transparent);color:inherit;outline:none;}
.vf-chat-input:focus{border-color:var(--dsw-alias-state-business-primary,#2f6fed);}
.vf-chat-mic,.vf-chat-send{flex:none;width:32px;height:32px;border-radius:50%;border:none;cursor:pointer;font-size:14px;}
.vf-chat-mic{background:var(--dsw-alias-bg-layer-2,#f1f5f9);color:inherit;}
.vf-chat-mic.on{background:#ef4444;color:#fff;}
.vf-chat-send{background:var(--dsw-alias-state-business-primary,#2f6fed);color:#fff;}
.vf-chat-send:disabled{opacity:.4;cursor:default;}
.vf-card-form{grid-column:1/-1;display:flex;flex-direction:column;gap:10px;}

/* 保存/放弃钉在整张卡片最底部,居中 */
.vf-save-row{grid-column:1/-1;display:flex;justify-content:center;gap:12px;padding:10px 0 4px;border-top:1px solid var(--dsw-alias-border-l2,#eef2f7);}
.vf-prompt-pair{grid-column:1/-1;display:grid;grid-template-columns:1fr 1fr;gap:12px;align-items:stretch;margin-top:4px;}
@media (max-width:900px){.vf-prompt-pair{grid-template-columns:1fr;}}
.vf-prompt-box{min-width:0;display:flex;flex-direction:column;gap:6px;}
/* 两栏的标题行压成同一高度,否则右边多个按钮会把下面的输入框顶低 */
.vf-prompt-box .vf-prompt-tag-row{display:flex;align-items:center;gap:8px;min-height:26px;height:26px;overflow:hidden;}
.vf-prompt-box .vf-prompt-tag{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.vf-prompt-box .vf-btn{font-size:11px;line-height:1;padding:0 10px;height:24px;flex:none;}
.vf-prompt-box textarea{flex:1;min-height:220px;}
.vf-prompt-box textarea{width:100%;resize:vertical;}
.vf-tabs-inline{display:flex;gap:4px;margin-right:auto;}
.vf-tab-inline{font:inherit;font-size:11px;padding:3px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l3,#e2e8f0);background:transparent;color:var(--dsw-alias-label-secondary,#64748b);cursor:pointer;}
.vf-tab-inline.on{background:var(--dsw-alias-state-business-primary,#2f6fed);border-color:transparent;color:#fff;}
.vf-final-input{font-family:ui-monospace,monospace;font-size:12px;line-height:1.6;}
.vf-label-input{flex:1;min-width:120px;max-width:420px;font:inherit;font-size:13px;font-weight:600;padding:2px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l3,#d8dee7);background:var(--dsw-specific-input-major,transparent);color:inherit;}
.vf-label-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary,#2f6fed);}
.vf-card[data-state="approved"]{border-color:var(--dsw-alias-state-success-primary,#2e7d32);}
.vf-card video,.vf-card .ph{width:100%;max-height:300px;object-fit:contain;background:#000;border-radius:6px;}
.vf-card textarea{font:inherit;font-size:var(--dsw-font-xxs-12-font-size,12px);padding:6px 8px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l3,#ddd);background:var(--dsw-specific-input-major,transparent);color:inherit;width:100%;resize:vertical;}
.vf-card .ph{display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-layer-2,#0001);color:var(--dsw-alias-label-tertiary,#999);font-size:var(--dsw-font-xxs-12-font-size,12px);border:1px dashed var(--dsw-alias-border-l3,#ddd);}
.vf-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
.vf-col2{display:flex;flex-direction:column;gap:4px;}
.vf-id{font-family:ui-monospace,monospace;font-size:var(--dsw-font-xxs-12-font-size,11px);color:var(--dsw-alias-label-tertiary,#8a8a8a);}
.vf-label{font-size:var(--dsw-font-xs-13-font-size,13px);font-weight:600;}
.vf-beat{font-size:var(--dsw-font-xxs-12-font-size,12px);color:var(--dsw-alias-label-secondary,#555);line-height:1.45;}
.vf-prompt{font-size:var(--dsw-font-xxs-12-font-size,11px);color:var(--dsw-alias-label-tertiary,#888);line-height:1.4;max-height:56px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;}
.vf-prompt.en{color:var(--dsw-alias-label-secondary,#666);}
.vf-en-input{width:100%;font:inherit;font-size:12px;line-height:1.6;padding:8px 10px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l3,#ddd);background:var(--dsw-specific-input-major,transparent);color:inherit;resize:vertical;}
.vf-request{border:1px solid var(--dsw-alias-border-l2,#e6e6e6);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-2,#fafafa);padding:10px;max-height:40vh;overflow:auto;min-width:0;}
.vf-request-title{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary,#555);margin-bottom:4px;}
.vf-req-label{font-size:11px;color:var(--dsw-alias-label-secondary,#555);margin:8px 0 4px;}
.vf-req{max-height:220px;overflow:auto;margin:0;padding:8px 10px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-2,#fafafa);border:1px solid var(--dsw-alias-border-l2,#e6e6e6);font-family:ui-monospace,monospace;font-size:11px;line-height:1.55;white-space:pre-wrap;word-break:break-word;}
.vf-req-meta{display:flex;flex-wrap:wrap;gap:10px;margin:6px 0;}
.vf-req-inputs{margin:0;padding-left:18px;font-size:11px;color:var(--dsw-alias-label-secondary,#555);line-height:1.7;}
.vf-req-details{margin-top:8px;}
.vf-camtag{font-size:11px;font-family:ui-monospace,monospace;color:var(--dsw-alias-label-secondary,#555);margin-bottom:3px;}
.vf-prompt-tag{font-size:10px;letter-spacing:.06em;color:var(--dsw-alias-label-tertiary,#888);margin-bottom:2px;}
.vf-prompt-cols{display:grid;grid-template-columns:1fr 1fr;gap:10px;align-items:start;}
.vf-prompt-col{min-width:0;}
.vf-prompt-cols .vf-prompt{max-height:280px;}
.vf-toggle{font-size:11px;padding:0 8px;color:var(--dsw-alias-label-secondary,#666);}
.vf-menu-wrap{position:relative;display:inline-block;}
.vf-menu-backdrop{position:fixed;inset:0;z-index:19;}
.vf-menu{position:absolute;top:calc(100% + 4px);left:0;z-index:20;display:flex;flex-direction:column;min-width:220px;padding:4px;border:1px solid var(--dsw-alias-border-l2,#e0e0e0);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 8px 24px rgba(0,0,0,.14);}
.vf-menu-item{display:flex;align-items:center;justify-content:space-between;gap:12px;border:none;background:transparent;color:inherit;font:inherit;font-size:12px;text-align:left;padding:6px 8px;border-radius:6px;cursor:pointer;}
.vf-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover,#f4f4f4);}
.vf-menu-hint{color:var(--dsw-alias-label-tertiary,#999);font-size:11px;}
.vf-prompt-col + .vf-prompt-col{border-left:1px solid var(--dsw-alias-border-l2,#e6e6e6);padding-left:10px;}
.vf-prompt-tag-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:2px;}
.vf-prompt-tag-row .vf-prompt-tag{margin-bottom:0;}
.vf-prompt-col .vf-btn{padding:0 6px;font-size:11px;line-height:18px;height:18px;}
.vf-badge{font-size:10px;padding:1px 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l3,#ddd);color:var(--dsw-alias-label-secondary,#666);}
.vf-badge.ok{color:var(--dsw-alias-state-success-primary,#2e7d32);border-color:currentColor;}
.vf-badge.warn{color:var(--dsw-alias-state-warn-primary,#b25b00);border-color:currentColor;}
.vf-badge.err{color:var(--dsw-alias-state-error-primary,#c62828);border-color:currentColor;}
.vf-empty{color:var(--dsw-alias-label-tertiary,#999);font-size:var(--dsw-font-xxs-12-font-size,13px);line-height:1.7;padding:12px 0;}
.vf-err{color:var(--dsw-alias-state-error-primary,#c62828);font-size:var(--dsw-font-xxs-12-font-size,12px);}
.vf-ok{color:var(--dsw-alias-state-success-primary,#2e7d32);font-size:var(--dsw-font-xxs-12-font-size,12px);}
.vf-hint{font-size:var(--dsw-font-xxs-12-font-size,11px);color:var(--dsw-alias-label-tertiary,#999);line-height:1.6;}
.vf-log{font-size:var(--dsw-font-xxs-12-font-size,11px);color:var(--dsw-alias-label-tertiary,#999);display:flex;flex-direction:column;gap:2px;max-height:110px;overflow:auto;}
.vf-spacer{flex:1;}
.vf-sticky{position:sticky;top:0;z-index:2;background:var(--dsw-alias-bg-base,transparent);}
.vf-inline{display:flex;align-items:center;gap:4px;flex-wrap:wrap;}
.vf-inline input{width:76px;font:inherit;font-size:var(--dsw-font-xxs-12-font-size,12px);padding:3px 5px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l3,#ddd);background:var(--dsw-specific-input-major,transparent);color:inherit;}
.vf-inline select{max-width:150px;font:inherit;font-size:var(--dsw-font-xxs-12-font-size,11px);padding:3px 5px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l3,#ddd);background:var(--dsw-specific-input-major,transparent);color:inherit;}
.vf-link{color:var(--dsw-alias-state-business-primary,#2f6fed);text-decoration:underline;font-size:var(--dsw-font-xxs-12-font-size,12px);}
.vf-film{max-width:420px;width:100%;border-radius:8px;background:#000;}
.vf-mask{position:fixed;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;background:#0009;backdrop-filter:blur(1px);}
.vf-modal{width:min(420px,calc(100vw - 48px));background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#111);border:1px solid var(--dsw-alias-border-l3,#ddd);border-radius:var(--dsw-radius-xl,14px);padding:20px;display:flex;flex-direction:column;gap:10px;box-shadow:0 18px 48px #0004;}
.vf-modal-title{font-size:var(--dsw-font-s-14-font-size,14px);font-weight:600;}
.vf-spinner{width:22px;height:22px;border-radius:50%;border:2px solid var(--dsw-alias-border-l3,#ddd);border-top-color:var(--dsw-alias-state-business-primary,#2f6fed);animation:vf-spin .9s linear infinite;}
@keyframes vf-spin{to{transform:rotate(360deg);}}
@media (prefers-reduced-motion: reduce){.vf-spinner{animation-duration:2.4s;}}
.vf-thumb{width:54px;height:54px;object-fit:cover;border-radius:6px;border:1px solid var(--dsw-alias-border-l3,#ddd);background:#0001;}
`;
			document.head.appendChild(style);
		}

		/* ───────── 小组件 ───────── */

		/** 批量列表里每一行的状态:分镜状态 + 档位 + 时间。 */
		function batchRowMeta(item, t) {
			const state = item.shot?.state ?? "draft";
			const key = `state.${state}`;
			const label = typeof t(key) === "string" && t(key) !== key ? t(key) : t("state.draft");
			const grade = item.renderGrade ? ` · ${item.renderGrade === "final" ? t("gradeFinal") : t("gradeDraft")}` : "";
			const when = item.renderAt ? ` · ${new Date(item.renderAt).toLocaleDateString()}` : "";
			return `${label}${grade}${when}`;
		}


		/**
		 * 带 @ 补全的文本框:输入 @ 时列出可引用的实体。
		 * 提交时后端会把 @名字 转成 <Picture N>,所以这里只需要写出名字。
		 */
		function MentionField({ value, onChange, entities, rows = 5, placeholder, slots }) {
			const ref = useRef(null);
			const [menu, setMenu] = useState(null);
			// 选完角色后给一排"可选动词";不选就保持 @角色(不自动补 -)
			const [verbMenu, setVerbMenu] = useState(null);
			const KIND_LABEL = { cast: t("kindCast"), locs: t("kindLocs"), props: t("kindProps"), style: t("kindStyle") };

			const scan = (text, caret) => {
				const before = text.slice(0, caret ?? text.length);
				// 全角 ＠ 也触发补全(中文输入法下很常见)
				const match = /[@＠﹫]([^\s@＠﹫]{0,16})$/.exec(before);
				if (!match) return setMenu(null);
				const query = match[1];
				const items = (entities ?? [])
					.filter((entity) => entity.label && (query === "" || entity.label.includes(query) || (entity.role ?? "").includes(query)))
					.slice(0, 8);
				if (items.length === 0) return setMenu(null);
				setMenu({ query, start: (caret ?? text.length) - query.length - 1, items, index: 0 });
			};

			const pick = (entity) => {
				const element = ref.current;
				const caret = element?.selectionStart ?? String(value ?? "").length;
				const text = String(value ?? "");
				const head = text.slice(0, menu.start);
				const tail = text.slice(caret);
				const inserted = `@${entity.label} `;
				onChange(head + inserted + tail);
				setMenu(null);
				setVerbMenu({ at: head.length + inserted.length });
				requestAnimationFrame(() => {
					if (!element) return;
					element.focus();
					const pos = head.length + inserted.length;
					element.setSelectionRange(pos, pos);
				});
			};

			const pickVerb = (verb) => {
				const element = ref.current;
				const at = verbMenu?.at ?? (element?.selectionStart ?? 0);
				const text = String(value ?? "");
				const next = `${text.slice(0, at)}-${verb}:${text.slice(at)}`;
				onChange(next);
				setVerbMenu(null);
				requestAnimationFrame(() => {
					if (!element) return;
					element.focus();
					const pos = at + verb.length + 2;
					element.setSelectionRange(pos, pos);
				});
			};

			const onKeyDown = (event) => {
				if (!menu) return;
				if (event.key === "ArrowDown") {
					event.preventDefault();
					setMenu({ ...menu, index: (menu.index + 1) % menu.items.length });
				} else if (event.key === "ArrowUp") {
					event.preventDefault();
					setMenu({ ...menu, index: (menu.index - 1 + menu.items.length) % menu.items.length });
				} else if (event.key === "Enter" || event.key === "Tab") {
					event.preventDefault();
					pick(menu.items[menu.index]);
				} else if (event.key === "Escape") {
					event.preventDefault();
					setMenu(null);
				}
			};

			// @素材 + <Picture N>/<Audio N> 高亮:底层 div 渲染富文本,上层 textarea 文字透明。
			// 标记按编号上色(P1 和缩略图 P1 同色);编号越界或该槽为空 → 标红,直接看出对不上。
			const highlight = (text) => {
				const raw = String(text ?? "");
				const labels = (entities ?? []).map((entity) => entity.label).filter(Boolean).sort((a, b) => b.length - a.length);
				const picCount = slots?.pictures?.length ?? 0;
				const audioCount = slots?.audios?.length ?? 0;
				let html = raw
					.replace(/&/g, "&amp;")
					.replace(/</g, "&lt;")
					.replace(/>/g, "&gt;");
				for (const label of labels) {
					const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
					html = html.replace(new RegExp(`([@＠﹫])(${escaped})`, "g"), "$1<mark class=\"vf-mention-mark\">$2</mark>");
				}
				html = html.replace(/&lt;\s*(Picture|Audio)\s*(\d+)\s*&gt;/g, (match, kind, digits) => {
					const index = Number(digits);
					const total = kind === "Picture" ? picCount : audioCount;
					const ok = Number.isInteger(index) && index >= 1 && index <= total;
					const palette = kind === "Picture" ? ((index - 1) % 9) + 1 : ((index - 1) % 3) + 1;
					const cls = ok ? `vf-mk vf-mk-${kind === "Picture" ? "p" : "a"}${palette}` : "vf-mk vf-mk-bad";
					return `<mark class="${cls}">&lt;${kind} ${digits}&gt;</mark>`;
				});
				return html;
			};

			return h(
				"div",
				{ className: "vf-mention" },
				h("div", { className: "vf-mention-backdrop", "aria-hidden": "true", dangerouslySetInnerHTML: { __html: highlight(value) } }),
				h("textarea", {
					ref,
					rows,
					value: value ?? "",
					placeholder,
					onChange: (event) => {
						onChange(event.target.value);
						setVerbMenu(null);
						scan(event.target.value, event.target.selectionStart);
					},
					onKeyDown,
					onClick: (event) => scan(event.target.value, event.target.selectionStart),
					onBlur: () => setTimeout(() => setMenu(null), 120),
				}),
				verbMenu
					? h(
							"div",
							{ className: "vf-mention-menu", role: "listbox" },
							h("div", { className: "vf-mention-item", onMouseDown: (e) => { e.preventDefault(); setVerbMenu(null); } }, "不选,直接打字"),
							["说", "问", "喊", "回答", "低声说", "大声喊", "嘟囔", "笑道"].map((verb) =>
								h("div", { key: verb, className: "vf-mention-item", role: "option", onMouseDown: (e) => { e.preventDefault(); pickVerb(verb); } }, verb),
							),
						)
					: null,
				menu
					? h(
							"div",
							{ className: "vf-mention-menu", role: "listbox" },
							menu.items.map((entity, itemIndex) =>
								h(
									"div",
									{
										key: entity.id,
										className: "vf-mention-item",
										"data-active": itemIndex === menu.index ? "1" : "0",
										role: "option",
										"aria-selected": itemIndex === menu.index,
										onMouseDown: (event) => {
											event.preventDefault();
											pick(entity);
										},
									},
									h("span", { className: "vf-badge" }, KIND_LABEL[entity.kind] ?? entity.kind),
									h("span", null, entity.label),
									entity.role ? h("span", { className: "vf-hint" }, entity.role) : null,
								),
							),
						)
					: null,
			);
		}


		/** 全局提示词注入:一次设置,所有分镜渲染时都追加。 */
		function InjectDialog({ project, onClose, onSaved }) {
			const [positive, setPositive] = useState(project.inject?.positive ?? "");
			const [busy, setBusy] = useState(false);
			const [error, setError] = useState("");

			const save = async () => {
				setBusy(true);
				setError("");
				try {
					await api("project.inject", { project: project.id, positive });
					await onSaved();
					onClose();
				} catch (e) {
					setError(e.message);
				} finally {
					setBusy(false);
				}
			};

			return h(
				"div",
				{ className: "vf-mask", role: "dialog", "aria-modal": "true" },
				h(
					"div",
					{ className: "vf-modal" },
					h("div", { className: "vf-modal-title" }, t("injectTitle")),
					h("label", { className: "vf-hint", htmlFor: "vf-inject-pos" }, t("injectPositive")),
					h("textarea", { id: "vf-inject-pos", rows: 3, value: positive, placeholder: t("injectPositiveHint"), onChange: (e) => setPositive(e.target.value) }),
					h("div", { className: "vf-hint" }, t("injectPositiveHint")),
					h("div", { className: "vf-hint" }, t("injectNoNegative")),
					error ? h("div", { className: "vf-err", role: "alert" }, error) : null,
					h(
						"div",
						{ className: "vf-row" },
						h("button", { className: "vf-btn primary", type: "button", disabled: busy, onClick: save }, busy ? t("loading") : t("save")),
						h("button", { className: "vf-btn", type: "button", onClick: onClose }, t("cancel")),
					),
				),
			);
		}

		/** 批量进度:紧跟在"一键制作"按钮后面,点完就地展开。 */
		function BatchBar({ batch, seconds, onStop, onClose, onResume }) {
			const pct = batch.total > 0 ? (batch.index / batch.total) * 100 : 0;
			const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
			return h(
				"div",
				{ className: "vf-batchbar inline", "aria-live": "polite" },
				h("span", { className: "vf-batchbar-count" }, t("batchProgress", { done: batch.index, total: batch.total })),
				h(
					"span",
					{ className: "vf-hint" },
					batch.status === "running"
						? batch.current
							? t("batchCurrent", { id: batch.current })
							: t("batchIdle")
						: batch.current
							? `停在 ${batch.current}`
							: t("batchIdle"),
				),
				h("span", { className: "vf-hint" }, clock),
				h(
					"div",
					{
						className: "vf-batchbar-track",
						role: "progressbar",
						"aria-valuenow": batch.index,
						"aria-valuemin": 0,
						"aria-valuemax": batch.total,
						title: `${batch.index}/${batch.total}`,
					},
					h("div", {
						className: "vf-batchbar-fill",
						"data-running": batch.status === "running" ? "1" : "0",
						style: { width: `${Math.max(pct, batch.status === "running" ? 2 : 0)}%` },
					}),
				),
				batch.status !== "running"
					? h(
							"span",
							{ className: "vf-hint" },
							batch.status === "cancelled"
								? t("batchStopped")
								: batch.status === "interrupted"
									? t("batchInterrupted")
									: batch.failed > 0
										? `${t("done")} · ${t("batchFailedCount", { n: batch.failed })}`
										: t("done"),
						)
					: null,
				batch.status === "running"
					? h("button", { className: "vf-btn danger", type: "button", onClick: onStop }, t("stop"))
					: h(
							"div",
							{ className: "vf-row" },
							batch.status === "interrupted" && onResume
								? h("button", { className: "vf-btn primary", type: "button", onClick: onResume }, t("batchResume"))
								: null,
							h("button", { className: "vf-btn", type: "button", onClick: onClose }, t("close")),
						),
			);
		}


		function Badge({ state }) {
			return h("span", { className: `vf-badge ${STATE_TONE[state] ?? ""}` }, t(`state.${state ?? "draft"}`));
		}

		function StatusBadge({ status }) {
			const found = STATUS.find((entry) => entry.id === status) ?? STATUS[0];
			return h("span", { className: `vf-badge ${found.tone}` }, t(found.key));
		}

		function ProjectCard({ project, active, onOpen }) {
			const stats = project.stats ?? {};
			return h(
				"button",
				{ className: "vf-pcard", type: "button", "aria-current": active ? "true" : "false", onClick: () => onOpen(project.id) },
				h(
					"div",
					{ className: "vf-row" },
					h("span", { className: "nm" }, project.name),
					h("span", { className: "vf-spacer" }),
					h(StatusBadge, { status: project.status }),
				),
				h("div", { className: "vf-hint" }, `${stats.shots ?? 0} 镜 · ${stats.locked ?? 0} 已锁`),
				h("div", { className: "vf-hint" }, `${project.resolution?.label ?? project.aspect} · 目标 ${project.targetDuration}s`),
			);
		}

		function FramePicker({ label, value, assets, onChange, projectId, disabled }) {
			const asset = assets.find((entry) => entry.id === value);
			return h(
				"div",
				{ className: "vf-inline" },
				h("span", { className: "vf-hint" }, label),
				asset
					? h("img", { className: "vf-thumb", src: fileUrl(projectId, asset.path), alt: asset.id })
					: null,
				h(
					"select",
					{ value: value ?? "", disabled, "aria-label": `${label}`, onChange: (e) => onChange(e.target.value || null) },
					h("option", { value: "" }, t("autoFrame")),
					assets.map((entry) => h("option", { key: entry.id, value: entry.id }, `${entry.id} · ${entry.path.split("/").pop()}`)),
				),
			);
		}

		function TrimRow({ item, onTrim, disabled }) {
			const [inValue, setInValue] = useState(String(item.in ?? 0));
			const [outValue, setOutValue] = useState(item.out === null || item.out === undefined ? "" : String(item.out));
			const [invalid, setInvalid] = useState("");
			useEffect(() => {
				setInValue(String(item.in ?? 0));
				setOutValue(item.out === null || item.out === undefined ? "" : String(item.out));
			}, [item.in, item.out]);
			const snap = (value) => Math.max(0, Math.round(Number(value) / FRAME) * FRAME);
			const submit = (nextIn, nextOut) => {
				if (nextOut !== null && nextOut <= nextIn) {
					setInvalid(t("trimInvalid"));
					return;
				}
				setInvalid("");
				onTrim(item.shot.id, nextIn, nextOut);
			};
			return h(
				"div",
				{ className: "vf-col2" },
				h(
					"div",
					{ className: "vf-inline" },
					h("input", { type: "number", step: "any", min: "0", value: inValue, "aria-label": "in", onChange: (e) => setInValue(e.target.value) }),
					h("button", { className: "vf-btn", type: "button", title: t("frameBack"), disabled, onClick: () => setInValue(String(Math.round(Math.max(0, Number(inValue || 0) - FRAME) * 1000) / 1000)) }, "−1f"),
					h("button", { className: "vf-btn", type: "button", title: t("frameForward"), disabled, onClick: () => setInValue(String(Math.round((Number(inValue || 0) + FRAME) * 1000) / 1000)) }, "+1f"),
					h("span", { className: "vf-hint" }, "→"),
					h("input", { type: "number", step: "any", min: "0", placeholder: t("toEnd"), value: outValue, "aria-label": "out", onChange: (e) => setOutValue(e.target.value) }),
					h("button", { className: "vf-btn", type: "button", disabled, onClick: () => submit(snap(inValue), outValue === "" ? null : snap(outValue)) }, t("save")),
				),
				typeof item.duration === "number" ? h("div", { className: "vf-hint" }, `源片 ${item.duration.toFixed(2)}s`) : null,
				invalid ? h("div", { className: "vf-err", role: "alert" }, invalid) : null,
			);
		}

		function useElapsed(startedAt, active = true, endedAt = null) {
			const [now, setNow] = useState(Date.now());
			// 入参可能是毫秒时间戳(前端造的),也可能是 ISO 字符串(宿主返回的):统一成毫秒
			const started = typeof startedAt === "number" ? startedAt : startedAt ? Date.parse(startedAt) : 0;
			const valid = Number.isFinite(started) && started > 0;
			const ended = endedAt ? (typeof endedAt === "number" ? endedAt : Date.parse(endedAt)) : 0;
			const ticking = active !== false;
			// 任务结束后停表,并把时间定格在结束那一刻
			useEffect(() => {
				if (!valid || !ticking) return undefined;
				const timer = setInterval(() => setNow(Date.now()), 500);
				return () => clearInterval(timer);
			}, [valid, ticking, started]);
			if (!valid) return 0;
			const anchor = !ticking && Number.isFinite(ended) && ended > 0 ? ended : now;
			return Math.max(0, Math.round((anchor - started) / 1000));
		}

		function TaskModal({ task, onClose, onCancel }) {
			const seconds = useElapsed(task?.startedAt);
			if (!task) return null;
			const running = !task.error;
			return h(
				"div",
				{ className: "vf-mask", role: "dialog", "aria-modal": "true", "aria-busy": running ? "true" : "false", "aria-live": "polite" },
				h(
					"div",
					{ className: "vf-modal" },
					h(
						"div",
						{ className: "vf-row" },
						running ? h("span", { className: "vf-spinner", "aria-hidden": "true" }) : null,
						h("span", { className: "vf-modal-title" }, task.error ? t("failed") : task.title),
					),
					h("div", { className: "vf-hint" }, task.error ? task.error : task.detail),
					!running && task.hint ? h("div", { className: "vf-hint" }, task.hint) : null,
					running ? h("div", { className: "vf-hint" }, t("elapsed", { n: seconds })) : null,
					running
						? onCancel
							? h("div", { className: "vf-row" }, h("button", { className: "vf-btn danger", type: "button", onClick: onCancel }, t("stop")))
							: null
						: h("div", { className: "vf-row" }, h("button", { className: "vf-btn primary", type: "button", onClick: onClose }, t("close"))),
				),
			);
		}

		/** 素材库:按类别列出实体与候选图,可直接切换基准;登记入口也在这里。 */
		function CharacterPanel({ project, entities, assets, onChanged, onSetCanonical }) {
			const [open, setOpen] = useState(entities.length === 0);
			const [kind, setKind] = useState("cast");
			const [label, setLabel] = useState("");
			const [entityId, setEntityId] = useState("");
			const [files, setFiles] = useState([]);
			const [busy, setBusy] = useState(false);
			const [error, setError] = useState("");
			const assetById = new Map(assets.map((asset) => [asset.id, asset]));
			const groups = ["cast", "locs", "props", "style"];
			const [editing, setEditing] = useState(null);

			const submit = async () => {
				if (!label.trim() || files.length === 0) return;
				setBusy(true);
				setError("");
				const id = entityId.trim() || autoEntityId(kind, label);
				try {
					for (const file of files) {
						const query = new URLSearchParams({ project: project.id, kind, entityId: id, label: label.trim(), filename: file.name });
						const response = await fetch(`${API}/upload?${query.toString()}`, {
							method: "POST",
							headers: { "content-type": file.type || "application/octet-stream" },
							body: file,
						});
						const payload = await response.json().catch(() => null);
						if (!response.ok || !payload?.ok) throw new Error(payload?.message ?? `上传失败(${response.status})`);
					}
					setLabel("");
					setEntityId("");
					setFiles([]);
					await onChanged(t("registered", { id }));
				} catch (e) {
					setError(e.message);
				} finally {
					setBusy(false);
				}
			};

			return h(
				"div",
				{ className: "vf-col2" },
				editing
					? h(EntityEditor, {
							project,
							entity: entities.find((item) => item.id === editing.id) ?? editing,
							assets,
							onClose: () => setEditing(null),
							onSaved: () => onChanged(t("savedLocal")),
						})
					: null,
				h(
					"div",
					{ className: "vf-row" },
					h("strong", { style: { fontSize: 13 } }, t("assetLibrary")),
					h("span", { className: "vf-hint" }, `${entities.length}`),
					h("span", { className: "vf-spacer" }),
					h("button", { className: "vf-btn primary", type: "button", onClick: () => setOpen((v) => !v) }, open ? t("cancel") : t("register")),
				),
				entities.length === 0 ? h("div", { className: "vf-empty" }, t("noEntities")) : null,
				...groups.map((group) => {
					const list = entities.filter((entity) => entity.kind === group);
					if (list.length === 0) return null;
					return h(
						"div",
						{ key: group, className: "vf-col2" },
						h("div", { className: "vf-hint" }, t(group === "cast" ? "kindCast" : group === "locs" ? "kindLocs" : group === "props" ? "kindProps" : "kindStyle")),
						h(
							"div",
							{ className: "vf-grid" },
							list.map((entity) =>
								h(
									"div",
									{
										key: entity.id,
										className: "vf-asset-card",
										onClick: () => setEditing(entity),
										role: "button",
										tabIndex: 0,
										onKeyDown: (e) => {
											if (e.key === "Enter" || e.key === " ") setEditing(entity);
										},
										title: t("editEntity"),
									},
									h(
										"div",
										{ className: "vf-row" },
										h("span", { className: "vf-label" }, entity.label || entity.id),
										h("span", { className: "vf-id" }, entity.id),
										h("span", { className: "vf-spacer" }),
										h("span", { className: "vf-hint" }, t("candidates", { n: (entity.candidates ?? []).length })),
									),
									h(
										"div",
										{ className: "vf-hint vf-clamp" },
										entity.description?.trim() ? entity.description : t("descEmpty"),
									),
									h(
										"div",
										{ className: "vf-thumbs" },
										(entity.candidates ?? []).map((assetId) => {
											const asset = assetById.get(assetId);
											if (!asset) return null;
											const isCanonical = entity.canonical === assetId;
											return h("button", {
												key: assetId,
												type: "button",
												className: "vf-thumb-btn",
												"data-canonical": isCanonical ? "1" : "0",
												title: isCanonical ? t("canonical") : t("setCanonical"),
												"aria-label": `${entity.label ?? entity.id} ${assetId}`,
												onClick: (e) => {
													e.stopPropagation();
													if (!isCanonical) onSetCanonical(entity.id, assetId);
												},
												style: { padding: 0, border: "none", background: "transparent", cursor: isCanonical ? "default" : "pointer", position: "relative" },
											}, [
												h("img", { className: "vf-thumb", src: fileUrl(project.id, asset.path), alt: `${entity.label ?? entity.id} ${assetId}`, style: isCanonical ? { outline: "2px solid var(--dsw-alias-state-success-primary,#2e7d32)" } : null }),
												h("a", {
													key: "zoom",
													className: "vf-zoom",
													href: fileUrl(project.id, asset.path),
													target: "_blank",
													rel: "noreferrer",
													title: "查看大图",
													onClick: (e) => e.stopPropagation(),
												}, "🔍"),
											]);
										}),
									),
								),
							),
						),
					);
				}),
				open
					? h(
							"div",
							{ className: "vf-form" },
							h(
								"div",
								{ className: "vf-inline" },
								h(
									"select",
									{ "aria-label": t("kindCast"), value: kind, onChange: (e) => setKind(e.target.value) },
									h("option", { value: "cast" }, t("kindCast")),
									h("option", { value: "locs" }, t("kindLocs")),
									h("option", { value: "props" }, t("kindProps")),
									h("option", { value: "style" }, t("kindStyle")),
								),
								h("input", { type: "text", placeholder: t("entityName"), "aria-label": t("entityName"), value: label, onChange: (e) => setLabel(e.target.value) }),
								h("input", { type: "text", placeholder: t("entityId"), "aria-label": t("entityId"), value: entityId, onChange: (e) => setEntityId(e.target.value) }),
							),
							h("label", { className: "vf-hint", htmlFor: "vf-char-file" }, t("imagePath")),
							h("input", {
								id: "vf-char-file",
								type: "file",
								accept: "image/*",
								multiple: true,
								"aria-label": t("chooseFile"),
								onChange: (e) => setFiles(Array.from(e.target.files ?? [])),
							}),
							h("div", { className: "vf-hint" }, files.length === 0 ? t("noFile") : files.map((file) => file.name).join("、")),
							error ? h("div", { className: "vf-err", role: "alert" }, error) : null,
							h(
								"button",
								{ className: "vf-btn primary", type: "button", disabled: busy || !label.trim() || files.length === 0, onClick: submit },
								busy ? t("uploading") : t("register"),
							),
						)
					: null,
			);
		}

		function autoEntityId(kind, label) {
			const prefix = kind === "cast" ? "c" : kind === "locs" ? "l" : kind === "props" ? "p" : "st";
			const ascii = label.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
			return `${prefix}-${ascii || Math.random().toString(36).slice(2, 8)}`;
		}

		/** 角色详情:一段自由文本的设定 + 基准图管理。 */
		function EntityEditor({ project, entity, assets, onClose, onSaved }) {
			const [label, setLabel] = useState(entity.label ?? "");
			const [description, setDescription] = useState(entity.description ?? "");
			const [busy, setBusy] = useState(false);
			const [error, setError] = useState("");
			const [pendingDelete, setPendingDelete] = useState("");
			const byId = new Map(assets.map((asset) => [asset.id, asset]));

			const save = async () => {
				setBusy(true);
				setError("");
				try {
					await api("asset.setMeta", { project: project.id, entityId: entity.id, label: label.trim(), description });
					await onSaved();
					onClose();
				} catch (e) {
					setError(e.message);
				} finally {
					setBusy(false);
				}
			};

			const upload = async (files) => {
				if (!files || files.length === 0) return;
				setBusy(true);
				setError("");
				try {
					for (const file of files) {
						const query = new URLSearchParams({ project: project.id, kind: entity.kind, entityId: entity.id, label: label.trim() || entity.label, filename: file.name });
						const response = await fetch(`${API}/upload?${query.toString()}`, {
							method: "POST",
							headers: { "content-type": file.type || "application/octet-stream" },
							body: file,
						});
						const payload = await response.json().catch(() => null);
						if (!response.ok || !payload?.ok) throw new Error(payload?.message ?? `上传失败(${response.status})`);
					}
					await onSaved();
				} catch (e) {
					setError(e.message);
				} finally {
					setBusy(false);
				}
			};

			return h(
				"div",
				{ className: "vf-mask", role: "dialog", "aria-modal": "true" },
				h(
					"div",
					{ className: "vf-modal" },
					h("div", { className: "vf-modal-title" }, `${entity.label || entity.id} · ${entity.id}`),
					h("label", { className: "vf-hint", htmlFor: "vf-entity-label" }, t("name")),
					h("input", { id: "vf-entity-label", type: "text", value: label, onChange: (e) => setLabel(e.target.value) }),
					h("label", { className: "vf-hint", htmlFor: "vf-entity-desc" }, t("entityDesc")),
					h("textarea", { id: "vf-entity-desc", rows: 6, value: description, placeholder: t("entityDescPlaceholder"), onChange: (e) => setDescription(e.target.value) }),
					h("div", { className: "vf-hint" }, t("entityDescHint")),
					h(
						"div",
						{ className: "vf-thumbs" },
						(entity.candidates ?? []).map((assetId) => {
							const asset = byId.get(assetId);
							if (!asset) return null;
							const canonical = entity.canonical === assetId;
							return h(
								"span",
								{ key: assetId, className: "vf-thumb-wrap" },
								h("img", {
									className: "vf-thumb",
									src: fileUrl(project.id, asset.path),
									alt: assetId,
									title: canonical ? t("canonical") : t("setCanonical"),
									style: canonical ? { outline: "2px solid var(--dsw-alias-state-success-primary,#2e7d32)" } : null,
									onClick: async () => {
										if (canonical) return;
										await api("asset.setCanonical", { project: project.id, entityId: entity.id, assetId });
										await onSaved();
									},
								}),
								h(
									"button",
									{
										className: "vf-thumb-del",
										type: "button",
										disabled: busy,
										title: pendingDelete === assetId ? t("deleteAgain") : t("deleteAsset"),
										onClick: async (e) => {
											e.stopPropagation();
											if (pendingDelete !== assetId) {
												setPendingDelete(assetId);
												return;
											}
											setBusy(true);
											setError("");
											try {
												await api("asset.remove", { project: project.id, assetId });
												setPendingDelete("");
												await onSaved();
											} catch (err) {
												setError(err.message);
												setPendingDelete("");
											} finally {
												setBusy(false);
											}
										},
									},
									pendingDelete === assetId ? "!" : "×",
								),
							);
						}),
					),
					h("input", { type: "file", accept: "image/*", multiple: true, "aria-label": t("addImages"), onChange: (e) => upload(Array.from(e.target.files ?? [])) }),
					h("div", { className: "vf-hint" }, `${t("voiceSample")} · ${t("voiceHint")}`),
					entity.voice ? h("audio", { controls: true, src: fileUrl(project.id, entity.voice), style: { width: "100%" } }) : null,
					h(
						"div",
						{ className: "vf-row" },
						h("input", {
							type: "file",
							accept: "audio/*",
							"aria-label": t("voiceSample"),
							onChange: async (event) => {
								const file = (event.target.files ?? [])[0];
								if (!file) return;
								setBusy(true);
								setError("");
								try {
									const query = new URLSearchParams({ project: project.id, voice: "1", entityId: entity.id, filename: file.name });
									const response = await fetch(`${API}/upload?${query.toString()}`, {
										method: "POST",
										headers: { "content-type": file.type || "application/octet-stream" },
										body: file,
									});
									const payload = await response.json().catch(() => null);
									if (!response.ok || !payload?.ok) throw new Error(payload?.message ?? `上传失败(${response.status})`);
									await onSaved();
									setNotice(t("voiceSaved"));
								} catch (e) {
									setError(e.message);
								} finally {
									setBusy(false);
								}
							},
						}),
						entity.voice
							? h(
									"button",
									{
										className: "vf-btn",
										type: "button",
										disabled: busy,
										onClick: async () => {
											await api("asset.clearVoice", { project: project.id, entityId: entity.id }).catch(() => {});
											await onSaved();
										},
									},
									t("clearVoice"),
								)
							: null,
					),
					error ? h("div", { className: "vf-err", role: "alert" }, error) : null,
					h(
						"div",
						{ className: "vf-row" },
						h("button", { className: "vf-btn primary", type: "button", disabled: busy, onClick: save }, busy ? t("loading") : t("saveMeta")),
						h("button", { className: "vf-btn", type: "button", onClick: onClose }, t("cancel")),
					),
				),
			);
		}

		/** 从本机路径导入 API 格式工作流。 */
		function RecipeImport({ onDone }) {
			// 这个组件只要一个路径输入框;之前重构时把 state 换成了 files,下面的 path 就没定义过
			const [path, setPath] = useState("");
			const [busy, setBusy] = useState(false);
			const [error, setError] = useState("");
			const submit = async () => {
				if (!path.trim()) return;
				setBusy(true);
				setError("");
				try {
					const result = await api("recipe.import", { filePath: path.trim() });
					setPath("");
					await onDone(result);
				} catch (e) {
					setError(e.message);
				} finally {
					setBusy(false);
				}
			};
			return h(
				"div",
				{ className: "vf-form" },
				h("label", { htmlFor: "vf-recipe-path" }, t("workflowPath")),
				h("input", { id: "vf-recipe-path", value: path, placeholder: "/path/to/workflow.api.json", onChange: (e) => setPath(e.target.value) }),
				h("div", { className: "vf-hint" }, t("importHint")),
				error ? h("div", { className: "vf-err", role: "alert" }, error) : null,
				h("button", { className: "vf-btn primary", type: "button", disabled: busy || !path.trim(), onClick: submit }, busy ? t("loading") : t("importRecipe")),
			);
		}

		/**
		 * 引用素材条:把这一镜用到的图/音色排在提示词上方。
		 * S1 = <Subject 1>,对应 <Picture 1>,也就是第 1 张参考图;
		 * 编号和渲染完全一致,不用去数提示词里到底指谁。
		 */
		function RefSlots({ project, slots }) {
			const pictures = slots?.pictures ?? [];
			const audios = slots?.audios ?? [];
			if (pictures.length === 0 && audios.length === 0) return null;
			return h(
				"div",
				{ className: "vf-slots" },
				pictures.map((pic) =>
					h(
						"figure",
						{ className: "vf-slot", key: `p${pic.index}` },
						h("span", { className: `vf-slot-badge badge-p${((pic.index - 1) % 8) + 1}` }, `S${pic.index}`),

						pic.path
							? h("img", { src: fileUrl(project.id, pic.path), alt: pic.label, loading: "lazy" })
							: h("div", { className: "vf-slot-ph" }, "—"),
						h("figcaption", { title: `Subject ${pic.index} · Picture ${pic.index} · ${pic.label}` }, pic.label),
					),
				),
				audios.map((aud) =>
					h(
						"figure",
						{ className: "vf-slot audio", key: `a${aud.index}` },
						h("span", { className: "vf-slot-badge badge-a1" }, `A${aud.index}`),
						h("button", {
							className: "vf-slot-play",
							type: "button",
							title: t("playVoice"),
							onClick: () => { if (aud.path) new Audio(fileUrl(project.id, aud.path)).play().catch(() => {}); },
						}, "🔊"),
						h("figcaption", { title: `${aud.label}${aud.ownerLabel ? ` · ${aud.ownerLabel}` : ""}` }, aud.label),
					),
				),
			);
		}

		/** 工作流选择:全局库里的都能在本集启用,也可以把本集的提升到全局。 */
		function RecipePicker({ projectId, onClose, onChanged }) {
			const [items, setItems] = useState(null);
			const [error, setError] = useState("");
			const load = useCallback(async () => {
				try {
					setItems(await api("recipe.list", { project: projectId }));
				} catch (e) {
					setError(e.message);
				}
			}, [projectId]);
			useEffect(() => {
				load();
			}, [load]);
			const use = async (id) => {
				try {
					await api("recipe.use", { project: projectId, recipeId: id });
					await load();
					onChanged?.();
				} catch (e) {
					setError(e.message);
				}
			};
			const promote = async (id) => {
				try {
					await api("recipe.promote", { project: projectId, recipeId: id });
					await load();
				} catch (e) {
					setError(e.message);
				}
			};
			return h(
				"div",
				{ className: "vf-mask", role: "dialog", "aria-modal": "true", onClick: onClose },
				h(
					"div",
					{ className: "vf-modal", onClick: (e) => e.stopPropagation() },
					h("div", { className: "vf-modal-title" }, "工作流"),
					h("div", { className: "vf-hint" }, "标记「全局」的来自公共工作流库,任何一集都能启用;启用后这一集默认用它。"),
					error ? h("div", { className: "vf-err", role: "alert" }, error) : null,
					h(
						"details",
						{ className: "vf-recipe-import" },
						h("summary", null, "导入新工作流(从本机 API 格式 json)"),
						h(RecipeImport, {
							onDone: async (result) => {
								await load();
								onChanged?.();
								setError("");
								setItems(null);
								await load();
							},
						}),
					),
					items === null
						? h("div", { className: "vf-hint" }, t("loading"))
						: items.length === 0
							? h("div", { className: "vf-empty" }, "还没有工作流。用「导入工作流」加一个,导入的会进全局库。")
							: h(
									"div",
									{ className: "vf-recipe-list" },
									items.map((item) =>
										h(
											"div",
											{ className: "vf-recipe-item", key: item.id },
											h("span", { className: "vf-recipe-name" }, item.name),
											h("span", { className: "vf-hint" }, `${item.kind}${item.scope === "global" ? " · 全局" : " · 本集"}`),
											item.isDefault ? h("span", { className: "vf-badge" }, "默认") : null,
											h("span", { className: "vf-spacer" }),
											item.scope === "project" && !item.enabled
												? h("button", { className: "vf-btn", type: "button", onClick: () => promote(item.id) }, "提升到全局")
												: null,
											h(
												"button",
												{ className: "vf-btn primary", type: "button", disabled: item.isDefault, onClick: () => use(item.id) },
												item.isDefault ? "已启用" : "在本集启用",
											),
										),
									),
								),
					h(
						"div",
						{ className: "vf-row" },
						h("span", { className: "vf-spacer" }),
						h("button", { className: "vf-btn", type: "button", onClick: onClose }, t("close")),
					),
				),
			);
		}

		/** 小窗对话:浮球 → 右侧面板。开局只有模型,没有工具。 */
		function FloatingChat({ projectId, onChanged }) {
			const [open, setOpen] = useState(false);
			const [messages, setMessages] = useState([]);
			const [input, setInput] = useState("");
			const [busy, setBusy] = useState(false);
			const [recording, setRecording] = useState(false);
			const recorderRef = useRef(null);
			const bodyRef = useRef(null);
			const chunksRef = useRef([]);
			const [sessionId, setSessionId] = useState("");
			const [netMode, setNetMode] = useState("off");
			const [netReady, setNetReady] = useState(false);
			useEffect(() => {
				if (!open) return;
				let alive = true;
				(async () => {
					try {
						const opened = await api("chat.open", { project: projectId });
						if (!alive) return;
						setSessionId(opened.sessionId);
						const api2 = hostCtx?.remote?.webTools;
						if (!api2?.searchModeGet) return;
						setNetReady(true);
						const view = await api2.searchModeGet(opened.sessionId);
						const mode = view?.mode ?? "auto";
						// 小窗默认关闭联网:它改的是数据,不需要查外部资料
						if (mode !== "off") {
							await api2.searchModeSet(opened.sessionId, "off").catch(() => {});
							setNetMode("off");
						} else setNetMode(mode);
					} catch {
						/* 联网模式拿不到就不显示这个下拉 */
					}
				})();
				return () => {
					alive = false;
				};
			}, [open, projectId]);
			const changeNetMode = async (next) => {
				setNetMode(next);
				const api2 = hostCtx?.remote?.webTools;
				if (!api2?.searchModeSet || !sessionId) return;
				try {
					await api2.searchModeSet(sessionId, next);
				} catch {}
			};
			const [model, setModel] = useState(() => {
				try { return JSON.parse(localStorage.getItem("vf-chat-model") || "null"); } catch { return null; }
			});

			// 新消息、开始思考、展开面板时都滚到底:否则最新一条永远在折叠线下面
			useEffect(() => {
				const element = bodyRef.current;
				if (element) element.scrollTop = element.scrollHeight;
			}, [messages, busy, open]);

			// 发给真会话;之后轮询 chat.read,把 agent 的动作和回复补进来
			const send = async () => {
				const text = input.trim();
				if (!text || busy) return;
				const next = [...messages, { role: "user", text }];
				const startedAt = Date.now();
				setMessages(next);
				setInput("");
				setBusy(true);
				try {
					// 真会话优先;宿主不让直接发时退回单轮问答(带工具协议那条老路)
					let viaSession = true;
					try {
						await api("chat.open", { project: projectId });
						await api("chat.send", { project: projectId, text });
					} catch {
						viaSession = false;
					}
					if (!viaSession) {
						const out = await api("chat.ask", { project: projectId, messages: next, model: model ?? undefined });
						const calls = (out.toolCalls ?? []).map((call) => ({
							role: "tool",
							text: `${call.name} ${call.args?.shot ?? ""} ${(call.result?.changed ?? []).map((item) => item.field).join("/") || "读取"}`,
						}));
						setMessages([...next, ...calls, { role: "assistant", text: out.text || "(空回答)" }]);
						onChanged?.();
						return;
					}
					let merged = next;
					for (let i = 0; i < 60; i += 1) {
						await new Promise((resolve) => setTimeout(resolve, 800));
						const out = await api("chat.read", { project: projectId }).catch(() => null);
						if (!out) break;
						const actions = (out.actions ?? [])
							.filter((entry) => entry.at >= startedAt)
							.map((entry) => ({ role: "tool", text: entry.text }));
						// 只取本轮:从服务端记录里找到我这条消息之后的内容,别把历史整段倒出来
						const all = out.messages ?? [];
						const at = all.map((entry) => entry.text).lastIndexOf(text);
						const replies = (at >= 0 ? all.slice(at + 1) : all.slice(-2))
							.filter((entry) => entry.role === "assistant")
							.map((entry) => ({ role: "assistant", text: entry.text }));
						merged = [...next, ...actions, ...replies];
						setMessages(merged);
						onChanged?.();
						if (replies.length > 0) break;
					}
					if (!merged.some((entry) => entry.role === "assistant")) {
						setMessages([...merged, { role: "error", text: "已交给 agent,但还没拿到文字回复;数据若已改动,分镜列表会自动刷新。" }]);
					}
				} catch (e) {
					setMessages([...next, { role: "error", text: String(e.message) }]);
				} finally {
					setBusy(false);
				}
			};

			// 录音:浏览器采 → WAV → voice-stream 的 /transcribe → /polish → 写进输入框
			const startRecord = async () => {
				try {
					const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
					const recorder = new MediaRecorder(stream);
					chunksRef.current = [];
					recorder.ondataavailable = (event) => { if (event.data.size > 0) chunksRef.current.push(event.data); };
					recorder.onstop = async () => {
						stream.getTracks().forEach((track) => track.stop());
						setRecording(false);
						try {
							const blob = new Blob(chunksRef.current, { type: recorder.mimeType });
							const wav = await toWavBase64(blob);
							const res = await fetch("/voice-stream-api/transcribe", {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: JSON.stringify({ audioBase64: wav }),
							});
							const payload = await res.json().catch(() => null);
							if (!payload?.ok) throw new Error(payload?.message ?? "识别失败");
							let text = String(payload.data?.text ?? "").trim();
							if (!text) return;
							try {
								const polished = await fetch("/voice-stream-api/polish", {
									method: "POST",
									headers: { "content-type": "application/json" },
									body: JSON.stringify({ text }),
								});
								const pr = await polished.json().catch(() => null);
								if (pr?.ok && typeof pr.data?.text === "string" && pr.data.text.trim() !== "") text = pr.data.text.trim();
							} catch {}
							setInput((prev) => (prev ? `${prev} ${text}` : text));
						} catch (e) {
							setMessages((prev) => [...prev, { role: "error", text: `语音:${e.message}` }]);
						}
					};
					recorder.start();
					recorderRef.current = recorder;
					setRecording(true);
				} catch (e) {
					setMessages((prev) => [...prev, { role: "error", text: `麦克风:${e.message}` }]);
				}
			};
			const stopRecord = () => {
				recorderRef.current?.stop();
				recorderRef.current = null;
			};

			if (!open) {
				return h("button", { className: "vf-chat-ball", type: "button", title: "分镜对话", onClick: () => setOpen(true) }, "💬");
			}
			return h(
				"div",
				{ className: "vf-chat-panel" },
				h(
					"div",
					{ className: "vf-chat-head" },
					h("span", { className: "vf-chat-title" }, "分镜对话"),
					h(
						"select",
						{
							className: "vf-chat-select",
							value: model?.model ?? "",
							title: "模型",
							onChange: (e) => {
								const next = e.target.value ? { model: e.target.value } : null;
								setModel(next);
								try { localStorage.setItem("vf-chat-model", JSON.stringify(next)); } catch {}
							},
						},
						h("option", { value: "" }, "默认模型"),
					),
					netReady
						? h(
								"select",
								{
									className: "vf-chat-select",
									value: netMode,
									title: "联网模式",
									onChange: (e) => changeNetMode(e.target.value),
								},
								h("option", { value: "off" }, "关闭联网"),
								h("option", { value: "auto" }, "智能联网"),
								h("option", { value: "required" }, "始终联网"),
							)
						: null,
					h("button", { className: "vf-chat-close", type: "button", title: "收起", onClick: () => setOpen(false) }, "×"),
				),
				h(
					"div",
					{ className: "vf-chat-body", ref: bodyRef },
					messages.length === 0
						? h("div", { className: "vf-chat-empty" }, "问它这镜怎么改。它能读这一镜、改草稿、换参考图。")
						: messages.map((item, index) =>
								item.role === "tool"
									? h("div", { className: "vf-chat-tool", key: index }, `🔧 ${item.text}`)
									: h("div", { className: `vf-chat-msg ${item.role}`, key: index }, item.text),
							),
					busy ? h("div", { className: "vf-chat-msg assistant" }, "思考中…") : null,
				),
				h(
					"div",
					{ className: "vf-chat-composer" },
					h("textarea", {
						className: "vf-chat-input",
						rows: 2,
						value: input,
						placeholder: recording ? "正在录音…再点一次结束" : "说点什么…",
						onChange: (e) => setInput(e.target.value),
						onKeyDown: (e) => {
							if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
						},
					}),
					h(
						"button",
						{ className: recording ? "vf-chat-mic on" : "vf-chat-mic", type: "button", title: "语音", onClick: () => (recording ? stopRecord() : startRecord()) },
						"🎤",
					),
					h("button", { className: "vf-chat-send", type: "button", disabled: busy || !input.trim(), onClick: send }, "→"),
				),
			);
		}

		/** Blob(webm/ogg) → 16k 单声道 WAV 的 base64 */
		async function toWavBase64(blob) {
			const buffer = await blob.arrayBuffer();
			const ctx = new (window.AudioContext || window.webkitAudioContext)();
			const decoded = await ctx.decodeAudioData(buffer);
			const mono = decoded.getChannelData(0);
			const pcm = new Int16Array(mono.length);
			for (let i = 0; i < mono.length; i += 1) {
				const value = Math.max(-1, Math.min(1, mono[i]));
				pcm[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
			}
			const header = new ArrayBuffer(44);
			const view = new DataView(header);
			const write = (offset, text) => { for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i)); };
			write(0, "RIFF");
			view.setUint32(4, 36 + pcm.byteLength, true);
			write(8, "WAVEfmt ");
			view.setUint32(16, 16, true);
			view.setUint16(20, 1, true);
			view.setUint16(22, 1, true);
			view.setUint32(24, decoded.sampleRate, true);
			view.setUint32(28, decoded.sampleRate * 2, true);
			view.setUint16(32, 2, true);
			view.setUint16(34, 16, true);
			write(36, "data");
			view.setUint32(40, pcm.byteLength, true);
			const bytes = new Uint8Array(44 + pcm.byteLength);
			bytes.set(new Uint8Array(header), 0);
			bytes.set(new Uint8Array(pcm.buffer), 44);
			let binary = "";
			const chunk = 0x8000;
			for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
			await ctx.close();
			return btoa(binary);
		}

		function ShotCard({
			project,
			item,
			index,
			total,
			busy,
			moving,
			busyHint,
			assets,
			entities,
			draft,
			onRender,
			onMove,
			onDelete,
			onDuplicate,
			onInsert,
			onSetDefault,
			onTrim,
			onLock,
			onTranslate,
			onBuildPrompt,
			onFrames,
			onSlots,
			onUnpin,
			recipes,
			onRecipe,
			onEdit,
			onDraftChange,
			onSave,
			onDiscard,
			initialOpen,
		}) {
			const [check, setCheck] = useState(null);
			// 一个「生成 ▾」按钮管三个档位,别在操作条里排三个几乎一样的按钮
			const [gradeMenu, setGradeMenu] = useState(false);
			// 分镜卡默认收起:一屏能看到更多镜;展开才看中英文提示词
			const [open, setOpen] = useState(initialOpen === true);
			const [translating, setTranslating] = useState(false);
			const [building, setBuilding] = useState(false);
			const [finalTab, setFinalTab] = useState("zh");
 // 默认看中文,英文是提交用的那版
			const [trimOpen, setTrimOpen] = useState(false);
			const [confirming, setConfirming] = useState(false);
			const [versionOpen, setVersionOpen] = useState(false);
			const [playing, setPlaying] = useState(null); // 临时播放某个历史版本(不改默认)
			const [picked, setPicked] = useState(null); // 网格里勾选的版本
			const [previewing, setPreviewing] = useState(null); // 网格里点开预览的版本
			const [request, setRequest] = useState(null); // 某一版的最终调用请求
			// 点开某一版就把它当时的调用请求拉过来,直接显示在预览右侧
			useEffect(() => {
				if (!previewing) {
					setRequest(null);
					return undefined;
				}
				let alive = true;
				fetch(`${API}/cmd`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ cmd: "render.request", args: { renderId: previewing } }),
				})
					.then((res) => res.json())
					.then((res) => {
						if (!alive) return;
						setRequest(res?.ok ? res.data : { available: false, reason: res?.message ?? t("requestUnavailable") });
					})
					.catch(() => {
						if (alive) setRequest({ available: false, reason: t("requestUnavailable") });
					});
				return () => {
					alive = false;
				};
			}, [previewing]);
			const { shot } = item;
			const locked = shot.locked === true;
			const versions = item.versions ?? [];
			const viewVersion = playing ? versions.find((v) => v.renderId === playing) : null;
			const itemSize = String(item.resolution ?? "").split("x").map(Number);
			const resText = viewVersion
				? resLabel(viewVersion.width, viewVersion.height)
				: itemSize.length === 2 && itemSize[0] && itemSize[1]
					? resLabel(itemSize[0], itemSize[1])
					: "";
			const playingFile = playing ? versions.find((v) => v.renderId === playing)?.file ?? null : null;
			const src = playingFile ? fileUrl(project.id, playingFile) : item.renderFile ? fileUrl(project.id, item.renderFile) : "";
			const aspect = String(project.aspect ?? "16:9").replace(":", "/");
			const outline = shot.detail === "outline" || !shot.prompt?.positive;
			const recipeLabel = shot.effectiveRecipe || "";
			// 出片阻塞原因由服务端算(它知道项目默认、首帧、素材),这里只翻译
			const blocked = shot.blockedReason ?? (outline ? "needRefine" : !recipeLabel ? "noRecipe" : "");
			const disabledReason = draft
				? ""
				: blocked === "needRefine"
					? t("needRefine")
					: blocked === "needRefs"
						? t("needRefs")
						: blocked === "needFirstFrame"
							? t("needFirstFrame")
						: blocked === "noRecipe"
							? t("noRecipe")
							: "";
			const positive = draft ? draft.prompt?.positive ?? "" : shot.prompt?.positive ?? "";
			// 译的是已落盘的那一版:改了还没保存就不给译,免得译稿对不上
			// 会影响提示词的改动都算脏:提示词正文、景别、运镜(后两者决定镜头标签)
			const promptDirty =
				Boolean(draft) &&
				(String(draft?.prompt?.positive ?? "") !== String(shot.prompt?.positive ?? "") ||
					String(draft?.size ?? "") !== String(shot.shot?.size ?? "") ||
					String(draft?.move ?? "") !== String(shot.shot?.move ?? ""));

			const field = (key, value, rows) =>
				h("textarea", {
					rows: rows ?? 2,
					value,
					"aria-label": key,
					onChange: (e) => onDraftChange(shot.id, { [key]: e.target.value }),
				});

			return h(
				"article",
				{ className: "vf-card", "data-state": shot.state ?? "draft", "data-draft": draft ? "1" : "0", "aria-label": `${shot.id} ${shot.label || shot.beat || ""}` },
				h("div", { className: "vf-preview" },
					h(
						"div",
						{ className: "vf-ovl" },
						h(
							"button",
							{
								className: "vf-chip",
								type: "button",
								title: t("versions"),
								onClick: () => setVersionOpen(true),
								disabled: versions.length === 0,
							},
							`⏱ ${versions.length}`,
						),
						locked ? h("span", { className: "vf-chip locked", title: t("lockHint") }, `🔒 ${t("lockedBadge")}`) : null,
						resText ? h("span", { className: "vf-chip res", title: t("resolution") }, resText) : null,
						playing ? h("button", { className: "vf-chip", type: "button", onClick: () => setPlaying(null) }, "×") : null,
					),
					src
						? h("video", { src, controls: true, preload: "metadata", playsInline: true, style: { aspectRatio: aspect }, "aria-label": t("preview") })
						: h("div", { className: "ph", style: { aspectRatio: aspect } }, draft ? t("unsaved") : disabledReason || t("noRender")),
				),
				h("div", { className: "vf-main" },
				h(
					"div",
					{ className: "vf-row" },
					h("span", { className: "vf-id" }, shot.id),
					draft
						? h("input", {
								className: "vf-label-input",
								type: "text",
								value: draft.label ?? shot.label ?? "",
								placeholder: t("shotNamePlaceholder"),
								"aria-label": t("shotName"),
								onChange: (e) => onDraftChange(shot.id, { label: e.target.value }),
							})
						: h("span", { className: "vf-label" }, shot.label || shot.beat || "—"),
					h("span", { className: "vf-spacer" }),
					outline ? h("span", { className: "vf-badge warn" }, t("outlineBadge")) : null,
					(shot.dialogue?.length ?? 0) > 0 && /["\u201c\u300c][^"\u201d\u300d]{2,}["\u201d\u300d]/.test(positive)
						? h("span", { className: "vf-badge warn", title: t("quoteWarn") }, "!")
						: null,
					draft ? h("span", { className: "vf-badge warn" }, t("unsaved")) : null,
					h(Badge, { state: shot.state }),
					draft
						? h("span", { className: "vf-badge warn" }, t("editing"))
						: h(
								"button",
								{
									className: "vf-btn ghost vf-toggle",
									type: "button",
									"aria-expanded": open,
									title: open ? t("collapseHint") : t("expandHint"),
									onClick: () => setOpen((value) => !value),
								},
								open ? `▾ ${t("collapse")}` : `▸ ${t("expand")}`,
							),
				),

				h(RefSlots, { project, slots: shot.slots }),

				h(
					"div",
					{ className: "vf-row" },
					h("span", { className: "vf-hint" }, `#${index + 1}/${total}`),
					recipes.length > 1
						? h(
								"select",
								{
									"aria-label": t("recipe"),
									value: shot.recipe ?? "",
									disabled: busy,
									onChange: (e) => onRecipe(shot.id, e.target.value),
								},
								h("option", { value: "" }, `${t("useDefault")}${recipeLabel ? ` · ${recipeLabel}` : ""}`),
								recipes.map((item) => h("option", { key: item.id, value: item.id }, `${item.name} (${item.kind})`)),
							)
						: h(
								"span",
								{ className: "vf-hint", title: shot.recipeSource === "project" ? t("recipeDefault") : "" },
								recipeLabel ? `${recipeLabel}${shot.recipeSource === "project" ? ` ${t("recipeDefault")}` : ""}` : t("noRecipe"),
							),
					typeof shot.params?.seed === "number" ? h("span", { className: "vf-hint" }, `seed ${shot.params.seed}`) : null,
					item.renderGrade ? h("span", { className: "vf-badge" }, item.renderGrade === "final" ? t("gradeFinal") : t("gradeDraft")) : null,
					item.renderAt
						? h("span", { className: "vf-hint" }, `${String(new Date(item.renderAt).getHours()).padStart(2, "0")}:${String(new Date(item.renderAt).getMinutes()).padStart(2, "0")}`)
						: null,
					h("span", { className: "vf-hint" }, `cut ${item.in ?? 0}–${item.out ?? "end"}`),
				),

				draft
					? null
					: h(
							"div",
							{ className: "vf-row" },
							h(
								"div",
								{ className: "vf-menu-wrap" },
								h(
									"button",
									{
										className: "vf-btn primary",
										type: "button",
										"aria-haspopup": "menu",
										"aria-expanded": gradeMenu,
										disabled: busy || locked || Boolean(disabledReason) || Boolean(busyHint),
										title: busyHint || disabledReason || t("renderMenuHint"),
										onClick: () => setGradeMenu((value) => !value),
									},
									`${t("renderBtn")} ▾`,
								),
								gradeMenu
									? h(
											React.Fragment,
											null,
											h("div", { className: "vf-menu-backdrop", onClick: () => setGradeMenu(false) }),
											h(
												"div",
												{ className: "vf-menu", role: "menu" },
												[
													{ grade: "draft", label: t("renderDraft"), hint: t("renderDraftHint") },
													{ grade: "final", label: t("renderFinal"), hint: t("renderFinalHint") },
													{ grade: "high", label: t("renderHigh"), hint: t("renderHighHint") },
												].map((item) =>
													h(
														"button",
														{
															key: item.grade,
															type: "button",
															role: "menuitem",
															className: "vf-menu-item",
															onClick: () => {
																setGradeMenu(false);
																onRender(shot.id, item.grade);
															},
														},
														h("span", null, item.label),
														h("span", { className: "vf-menu-hint" }, item.hint),
													),
												),
											),
										)
									: null,
							),
							h("button", {
								className: "vf-btn",
								type: "button",
								title: "按 H3 官方规范检查最终提示词",
								onClick: async () => {
									const res = await fetch(`${API}/cmd`, {
										method: "POST",
										headers: { "content-type": "application/json" },
										body: JSON.stringify({ cmd: "shot.check", args: { project: project.id, shotId: shot.id } }),
									}).then((r) => r.json()).catch(() => null);
									setCheck(res?.ok ? res.data : { ok: false, issues: [{ message: res?.message ?? "检查失败" }] });
								},
							}, "检查"),
							check
								? h("span", { className: "vf-hint", style: { color: check.ok ? "var(--dsw-alias-state-success-primary,#2e7d32)" : "var(--dsw-alias-state-business-primary,#2f6fed)" } },
										check.ok ? "✓ 官方检查通过" : `⚠ ${(check.issues ?? []).length} 个问题:${(check.issues ?? []).map((i) => i.message).join(";")}`)
								: null,
							// 展开只是看;要改(含翻译)得进编辑。编辑入口一直在,不必先展开
							h("button", { className: "vf-btn", type: "button", title: t("editHint"), disabled: busy || locked, onClick: () => onEdit(shot) }, t("edit")),
							h("button", { className: "vf-btn", type: "button", title: t("moveUp"), disabled: index === 0 || moving, onClick: () => onMove(index, index - 1) }, "↑"),
							h("button", { className: "vf-btn", type: "button", title: t("moveDown"), disabled: index === total - 1 || moving, onClick: () => onMove(index, index + 1) }, "↓"),
							h("button", { className: "vf-btn", type: "button", onClick: () => setTrimOpen((v) => !v) }, trimOpen ? t("cancel") : t("trim")),
							h("span", { className: "vf-spacer" }),
							h("button", { className: "vf-btn", type: "button", title: t("lockHint"), onClick: () => onLock(shot) }, locked ? t("unlockNow") : t("lockNow")),
							h("button", { className: "vf-btn", type: "button", title: t("splitHint"), disabled: busy || locked, onClick: () => onDuplicate(shot.id) }, t("duplicate")),
							h("button", { className: "vf-btn", type: "button", title: t("addShotHint"), disabled: busy || locked, onClick: () => onInsert(shot.id) }, t("insertAfter")),
							h(
								"button",
								{
									className: "vf-btn danger",
									type: "button",
									disabled: locked,
									onClick: () => {
										if (locked) return;
										if (!confirming) {
											setConfirming(true);
											setTimeout(() => setConfirming(false), 4000);
											return;
										}
										setConfirming(false);
										onDelete(shot.id);
									},
								},
								confirming ? t("confirmAgain") : t("remove"),
							),
						),



				!draft && trimOpen ? h(TrimRow, { item, onTrim, disabled: busy }) : null,
				versionOpen
					? h(
							"div",
							{ className: "vf-mask", role: "dialog", "aria-modal": "true" },
							h(
								"div",
								{ className: "vf-modal vf-vmodal", "data-side": previewing ? "1" : "0" },
								h(
									"div",
									{ className: "vf-vmain" },
								h("div", { className: "vf-modal-title" }, `${shot.id} · ${t("versions")}(${versions.length})`),
								h("div", { className: "vf-hint" }, t("versionPick")),
								h(
									"div",
									{ className: "vf-vgrid" },
									versions.map((version, versionIndex) => {
										const chosen = (picked ?? shot.active_render) === version.renderId;
										return h(
											"div",
											{ key: version.renderId, className: "vf-vcard", "data-chosen": chosen ? "1" : "0" },
											h(
												"button",
												{
													className: "vf-vthumb",
													type: "button",
													title: t("playVersion"),
													onClick: () => setPreviewing(version.renderId),
												},
												h("img", { src: thumbUrl(project.id, version.file), alt: version.renderId, loading: "lazy" }),
												h("span", { className: "vf-vplay" }, "▶"),
											),
											h(
												"div",
												{ className: "vf-vmeta" },
												h("span", { className: "vf-badge" }, version.grade === "final" ? t("gradeFinal") : t("gradeDraft")),
												h("span", { className: "vf-hint" }, `#${versions.length - versionIndex}`),
												h("span", { className: "vf-hint" }, version.duration ? `${Number(version.duration).toFixed(1)}s` : ""),
											),
											h(
												"button",
												{
													className: "vf-vpick",
													type: "button",
													title: t("setDefault"),
													"aria-pressed": chosen,
													onClick: () => setPicked(version.renderId),
												},
												chosen ? "●" : "○",
											),
										);
									}),
								),
								previewing
									? h(
											"div",
											{ className: "vf-vwrap" },
											h(
												"div",
												{ className: "vf-vplayer" },
												h("video", {
													className: "vf-vpreview",
													src: fileUrl(project.id, versions.find((v) => v.renderId === previewing)?.file ?? ""),
													controls: true,
													autoPlay: true,
												}),
												h(
													"span",
													{ className: "vf-chip res solid" },
													resLabel(versions.find((v) => v.renderId === previewing)?.width, versions.find((v) => v.renderId === previewing)?.height),
												),
											),
										)
									: null,
								h(
									"div",
									{ className: "vf-row" },
									h("span", { className: "vf-hint" }, t("pickThenConfirm")),
									h("span", { className: "vf-spacer" }),
									h(
										"button",
										{
											className: "vf-btn primary",
											type: "button",
											disabled: !picked || picked === shot.active_render,
											onClick: () => {
												onSetDefault(shot.id, picked);
												setVersionOpen(false);
											},
										},
										t("confirm"),
									),
									h("button", { className: "vf-btn", type: "button", onClick: () => setVersionOpen(false) }, t("cancel")),
								),								h("div", { className: "vf-row" }, h("button", { className: "vf-btn", type: "button", onClick: () => setVersionOpen(false) }, t("close"))),
								),
								previewing ? h("div", { className: "vf-vside" }, h(RequestPanel, { request })) : null,
							),
						)
					: null,
				),

				draft || open
					? h(
							"div",
							{ className: "vf-card-form" },
							// 剧情摘要(左)与避免(右)等高等宽;时长在剧情下面
							h(
								"div",
								{ className: "vf-meta-pair" },
								h(
									"div",
									{ className: "vf-meta-box" },
									h("span", { className: "vf-hint" }, `${t("beat")} · ${t("beatHint")}`),
									draft ? field("beat", draft.beat ?? "", 4) : h("div", { className: "vf-box" }, shot.beat || "—"),
									h("span", { className: "vf-hint" }, t("duration")),
									draft
										? h("input", {
												type: "number",
												step: "0.5",
												min: "0.5",
												value: draft.duration ?? 5,
												"aria-label": t("duration"),
												onChange: (e) => onDraftChange(shot.id, { duration: e.target.value }),
											})
										: h("div", { className: "vf-box single" }, `${shot.shot?.duration ?? 5} 秒`),
								),
								h(
									"div",
									{ className: "vf-meta-box" },
									h("span", { className: "vf-hint" }, t("negative")),
									draft ? field("negative", draft.prompt?.negative ?? "", 6) : h("div", { className: "vf-box" }, shot.prompt?.negative || "—"),
								),
							),
							h(
								"div",
								{ className: "vf-prompt-pair" },
								// 左:我的人话草稿(带 @ 素材)
								h(
									"div",
									{ className: "vf-prompt-box" },
									h(
										"div",
										{ className: "vf-prompt-tag-row" },
										h("span", { className: "vf-prompt-tag" }, `${t("draftPrompt")} · ${positive.length} 字`),
										draft ? h("span", { className: "vf-menu-hint" }, t("mentionHint")) : null,
									),
									draft
										? h(MentionField, {
												value: positive,
												rows: 12,
												entities,
												onChange: (next) => onDraftChange(shot.id, { prompt: { ...(draft.prompt ?? {}), positive: next } }),
											})
										: h("div", { className: "vf-box" }, positive || t("needPrompt")),
									h("span", { className: "vf-hint" }, t("dialogueInlineHint")),
								),
								// 右:最终提示词(中/英切换),编辑态可改可生成
								h(
									"div",
									{ className: "vf-prompt-box" },
									h(
										"div",
										{ className: "vf-prompt-tag-row" },
										h(
											"div",
											{ className: "vf-tabs-inline", role: "tablist" },
											h(
												"button",
												{
													className: finalTab === "zh" ? "vf-tab-inline on" : "vf-tab-inline",
													type: "button",
													role: "tab",
													"aria-selected": finalTab === "zh",
													onClick: () => setFinalTab("zh"),
												},
												t("tabZh"),
											),
											h(
												"button",
												{
													className: finalTab === "en" ? "vf-tab-inline on" : "vf-tab-inline",
													type: "button",
													role: "tab",
													"aria-selected": finalTab === "en",
													onClick: () => setFinalTab("en"),
												},
												t("tabEn"),
											),
										),
										draft
											? h(
													"button",
													{
														className: "vf-btn",
														type: "button",
														disabled: busy || building || !positive.trim(),
														title: t("draftHint"),
														onClick: async () => {
															setBuilding(true);
															try {
																await onBuildPrompt(shot);
															} finally {
																setBuilding(false);
															}
														},
													},
													building ? t("building") : draft.prompt?.finalEn || draft.prompt?.final ? t("rebuildPrompt") : t("buildPrompt"),
												)
											: null,
									),
									draft
										? h("textarea", {
												className: "vf-final-input",
												rows: 12,
												value: (finalTab === "zh" ? draft.prompt?.final : draft.prompt?.finalEn) ?? "",
												placeholder:
													finalTab === "zh"
														? draft.prompt?.finalEn && !draft.prompt?.final
															? t("finalZhMissing")
															: t("finalEmpty")
														: draft.prompt?.final
															? t("finalEnMissing")
															: t("finalEmptyEn"),
												"aria-label": finalTab === "zh" ? t("finalPrompt") : t("finalPromptEn"),
												onChange: (e) =>
													onDraftChange(shot.id, {
														prompt: { ...(draft.prompt ?? {}), [finalTab === "zh" ? "final" : "finalEn"]: e.target.value },
													}),
											})
										: h(
												"div",
												{ className: "vf-box mono" },
												(finalTab === "zh" ? shot.prompt?.final : shot.prompt?.finalEn) || (finalTab === "zh" ? t("finalEmpty") : t("finalEmptyEn")),
											),
									h("span", { className: "vf-hint" }, t("draftHint")),
								),
							),
						)
					: null,

				draft
					? h(
							"div",
							{ className: "vf-save-row" },
							h("button", { className: "vf-btn primary", type: "button", disabled: busy || (!positive.trim() && Boolean(shot.prompt?.positive)), onClick: () => onSave(shot.id) }, t("savePlan")),
							h("button", { className: "vf-btn", type: "button", disabled: busy, onClick: () => onDiscard(shot.id) }, t("discard")),
						)
					: null,
			);
		}

		/** 某一版渲染的最终 ComfyUI 调用请求(直接抽在预览右侧)。 */
		function RequestPanel({ request }) {
			const ready = request?.available === true;
			return h(
				"div",
				{ className: "vf-request" },
				h("div", { className: "vf-request-title" }, `${t("requestTitle")} · ${request?.renderId ?? ""}`),
				ready
					? h(React.Fragment, null,
							h(
								"div",
								{ className: "vf-req-meta" },
								h("span", { className: "vf-hint" }, `seed ${request.seed ?? "—"}`),
								request.recipe?.id ? h("span", { className: "vf-hint" }, request.recipe.id) : null,
								request.params?.width ? h("span", { className: "vf-hint" }, `${request.params.width}×${request.params.height}`) : null,
								request.at ? h("span", { className: "vf-hint" }, String(request.at).replace("T", " ").slice(0, 16)) : null,
							),
							h("div", { className: "vf-req-label" }, t("requestPrompt")),
							h("pre", { className: "vf-req" }, request.prompt || ""),
							Object.keys(request.inputs ?? {}).length > 0
								? h(React.Fragment, null,
										h("div", { className: "vf-req-label" }, t("requestInputs")),
										h(
											"ul",
											{ className: "vf-req-inputs" },
											Object.entries(request.inputs).map(([key, value]) => h("li", { key }, `${key} → ${value}`)),
										),
									)
								: null,
							h(
								"details",
								{ className: "vf-req-details" },
								h("summary", null, t("requestGraph")),
								h("pre", { className: "vf-req", style: { maxHeight: "260px" } }, JSON.stringify(request.graph ?? {}, null, 2)),
							),
						)
					: h("div", { className: "vf-hint" }, request?.reason ?? t("requestUnavailable")),
			);
		}

		/** 一键制作:选起止分镜。 */
		function BatchDialog({ items, onCancel, onStart, defaultGrade }) {
			// 默认全选;可逐个勾选(支持跳选),也可以一键全选/全不选
			const selectable = items.filter((item) => item.shot.locked !== true).map((item) => item.shot.id);
			const [picked, setPicked] = useState(() => new Set(selectable));
			const [grade, setGrade] = useState(defaultGrade ?? "draft");
			const toggle = (id) => {
				setPicked((prev) => {
					const next = new Set(prev);
					if (next.has(id)) next.delete(id);
					else next.add(id);
					return next;
				});
			};
			const allOn = picked.size === selectable.length && selectable.length > 0;
			const grades = new Set(items.map((item) => item.renderGrade).filter(Boolean));
			const showGrade = grades.size > 1;
			return h(
				"div",
				{ className: "vf-mask", role: "dialog", "aria-modal": "true" },
				h(
					"div",
					{ className: "vf-modal batch" },
					h(
						"div",
						{ className: "vf-batch-head" },
						h("div", { className: "vf-modal-title" }, t("batch")),
						h("div", { className: "vf-hint" }, t("batchHint")),
						h(
							"div",
							{ className: "vf-row" },
							h(
								"span",
								{ className: "vf-brow-count" },
								t("batchPicked", { n: picked.size, total: items.length }),
								items.length > selectable.length ? h("span", { className: "vf-hint" }, ` · ${t("batchLockedCount", { n: items.length - selectable.length })}`) : null,
							),
							h("span", { className: "vf-spacer" }),
							h(
								"button",
								{
									className: "vf-btn",
									type: "button",
									onClick: () => setPicked(allOn ? new Set() : new Set(selectable)),
								},
								allOn ? t("batchClearAll") : t("batchSelectAll"),
							),
						),
					),
					h(
						"div",
						{ className: "vf-blist" },
						items.map((item) => {
							const lockedShot = item.shot.locked === true;
							const state = item.shot.state ?? "draft";
							const tone = state === "rendered" ? "ok" : state === "approved" ? "warn" : state === "rendering" ? "warn" : "";
							const stateLabel = (() => {
								const key = `state.${state}`;
								const label = t(key);
								return label === key ? t("state.draft") : label;
							})();
							return h(
								"label",
								{
									key: item.shot.id,
									className: "vf-brow",
									"data-on": picked.has(item.shot.id) ? "1" : "0",
									"data-locked": lockedShot ? "1" : "0",
									title: lockedShot ? t("lockHint") : "",
								},
								h("input", {
									type: "checkbox",
									checked: picked.has(item.shot.id),
									disabled: lockedShot,
									onChange: () => (lockedShot ? null : toggle(item.shot.id)),
								}),
								h("span", { className: "vf-brow-title" }, item.shot.label || item.shot.beat || item.shot.id),
								showGrade && item.renderGrade ? h("span", { className: "vf-badge" }, item.renderGrade === "final" ? t("gradeFinal") : t("gradeDraft")) : null,
								h("span", { className: `vf-badge ${tone}` }, stateLabel),
							);
						}),
					),
					h(
						"div",
						{ className: "vf-batch-foot" },
						h("span", { className: "vf-hint" }, t("gradeLabel")),
						h("select", { value: grade, onChange: (e) => setGrade(e.target.value) },
							h("option", { value: "draft" }, t("gradeDraft")),
							h("option", { value: "final" }, t("gradeFinal")),
							h("option", { value: "high" }, t("gradeHigh")),
							h("option", { value: "hd" }, t("gradeHd")),
						),
						h("span", { className: "vf-spacer" }),
						h(
							"button",
							{
								className: "vf-btn primary",
								type: "button",
								disabled: picked.size === 0,
								onClick: () => onStart([...picked], grade),
							},
							t("batchStart"),
						),
						h("button", { className: "vf-btn", type: "button", onClick: onCancel }, t("cancel")),
					),
				),
			);
		}

		/* ───────── 项目内视图 ───────── */

		function ProjectScreen({ projectId, onBack, refreshList }) {
			const [detail, setDetail] = useState(null);
			const [tab, setTab] = useState("script");
			const [error, setError] = useState("");
			const [notice, setNotice] = useState("");
			const [script, setScript] = useState("");
			const [version, setVersion] = useState("");
			const [busyShots, setBusyShots] = useState([]);
			const [moving, setMoving] = useState(false);
			const [exporting, setExporting] = useState(false);
			const [film, setFilm] = useState("");
			const [filmSize, setFilmSize] = useState("");
			const [renaming, setRenaming] = useState(false);
			const [nameDraft, setNameDraft] = useState("");
			const committingName = useRef(false);
			const [model, setModel] = useState(null);
			const [reviseText, setReviseText] = useState("");
			const [task, setTask] = useState(null);
			const [drafts, setDrafts] = useState({});
			const [batchOpen, setBatchOpen] = useState(false);
			const [batch, setBatch] = useState(null);
			const [recipeOpen, setRecipeOpen] = useState(false);
			const [injectOpen, setInjectOpen] = useState(false);
			const [activeRenders, setActiveRenders] = useState([]);
			const activeSeconds = useElapsed(activeRenders[0]?.startedAt ?? null);
			const batchSeconds = useElapsed(batch?.startedAt ?? null);
			const timers = useRef(new Map());
			const pendingRegen = useRef(0);
			const activeRef = useRef(projectId);

			const stopTimers = useCallback(() => {
				for (const timer of timers.current.values()) clearTimeout(timer);
				timers.current.clear();
			}, []);
			useEffect(() => () => stopTimers(), [stopTimers]);

			const load = useCallback(async (id = projectId) => {
				try {
					const data = await api("project.get", { project: id });
					if (activeRef.current !== id) return null;
					setDetail(data);
					setScript(data.script?.text ?? "");
					setVersion(data.script?.current ?? "");
					return data;
				} catch (e) {
					setError(`${t("loadFailed")}: ${e.message}`);
					return null;
				}
			}, [projectId]);

			useEffect(() => {
				activeRef.current = projectId;
				stopTimers();
				setBusyShots([]);
				setTab("script");
				setFilm("");
				setBatch(null);
				setDetail(null);
				setDrafts({});
				// 成片是磁盘上的东西,不是这次会话的记忆:重新进来要按导出的文件恢复,
				// 否则"刚导完能看到、下次进来就没了"
				load(projectId).then((data) => {
					const latest = latestExport(data?.exports);
					if (!latest) return;
					setFilm(latest.file);
					setFilmSize(latest.width && latest.height ? resLabel(latest.width, latest.height) : "");
				});
				api("llm.status").then(setModel).catch(() => setModel({ available: false }));
				// 单镜渲染也要能恢复:以宿主为准拉一次"正在生成"
				const pullActive = async () => {
					try {
						const list = await api("render.active", { project: projectId });
						setActiveRenders(Array.isArray(list) ? list : []);
						if (Array.isArray(list) && list.length > 0) {
							timers.current.set("active", setTimeout(pullActive, 3000));
						}
					} catch {
						/* 忽略 */
					}
				};
				pullActive();
				// 重新进入项目时,批量可能还在后台跑:以宿主状态为准恢复进度条
				api("render.batchStatus", { project: projectId })
					.then((status) => {
						if (!status || status.status === "idle") return;
						// 只有真正结束的批量才做"过期不显示";interrupted 是有待办的状态,必须显示
						const failed = (status.results ?? []).filter((item) => item.status === "failed").length;
						const clean = status.status === "done" && failed === 0;
						if (clean) {
							const finishedAt = Number(status.finishedAt) || Number(status.at ? Date.parse(status.at) : 0) || 0;
							if (Date.now() - finishedAt > 10 * 60 * 1000) return;
						}
						setBatch({
							status: status.status,
							index: status.index ?? 0,
							total: status.total ?? 0,
							current: status.current ?? null,
							startedAt: status.startedAt ?? Date.now(),
						});
						if (status.status === "running") pollBatch();
					})
					.catch(() => {});
			}, [projectId, load, stopTimers]);

			/**
			 * 跑一个会阻塞界面的长任务:显示模态框 + 计时,成功自动关闭,失败留在框里给原因。
			 * 返回 { ok, value } 便于调用方决定后续跳转。
			 */
			const runTask = async (meta, work) => {
				setError("");
				setTask({ title: meta.title, detail: meta.detail, startedAt: Date.now(), error: "" });
				try {
					const value = await work();
					setTask(null);
					return { ok: true, value };
				} catch (e) {
					setTask({ title: meta.title, detail: meta.detail, startedAt: Date.now(), error: e.message });
					return { ok: false, error: e.message };
				}
			};

			const saveScript = async (asDraft) => {
				await runTask(
					{ title: t("workingSave"), detail: t("workingSaveHint") },
					async () => {
						const saved = await api("script.write", { project: projectId, text: script, draft: asDraft });
						await load();
						if (!asDraft) setVersion(saved.version);
						setNotice(`${t("confirmed")}: ${saved.file}`);
					},
				);
			};

			const startEdit = (shot) => {
				setDrafts((list) => ({
					...list,
					[shot.id]: {
						source: "manual",
						label: shot.label ?? "",
						dialogue: (shot.dialogue ?? []).map((entry) => ({ ...entry })),
						beat: shot.beat ?? "",
						prompt: { positive: shot.prompt?.positive ?? "", negative: shot.prompt?.negative ?? "", positiveEn: shot.prompt?.positiveEn ?? "", final: shot.prompt?.final ?? "", finalEn: shot.prompt?.finalEn ?? "" },
						size: shot.shot?.size ?? "",
						move: shot.shot?.move ?? "",
						duration: shot.shot?.duration ?? 5,
					},
				}));
			};

			const switchRecipe = async (shotId, recipe) => {
				try {
					await api("shot.upsert", { project: projectId, shot: { id: shotId, recipe } });
					await load();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			const changeDraft = (shotId, patch) => {
				setDrafts((list) => {
					const current = list[shotId];
					if (!current) return list;
					const next = { ...current, ...patch };
					if (patch.positive !== undefined) next.prompt = { ...current.prompt, positive: patch.positive };
					
					return { ...list, [shotId]: next };
				});
			};

			const dropDraft = (shotId) =>
				setDrafts((list) => {
					const next = { ...list };
					delete next[shotId];
					return next;
				});

			const savePlan = async (shotId) => {
				const draft = drafts[shotId];
				if (!draft) return true;
				setError("");
				try {
					await api("shot.apply", {
						project: projectId,
						shotId,
						plan: {
							label: draft.label,
							dialogue: draft.dialogue ?? [],
							beat: draft.beat,
							prompt: { positive: draft.prompt?.positive ?? "", negative: draft.prompt?.negative ?? "", positiveEn: draft.prompt?.positiveEn ?? "", final: draft.prompt?.final ?? "", finalEn: draft.prompt?.finalEn ?? "" },
							size: draft.size,
							move: draft.move,
							duration: draft.duration,
						},
					});
					dropDraft(shotId);
					await load();
					refreshList();
					return true;
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
					return false;
				}
			};

			const generateShots = async () => {
				if (task) return;
				if ((detail?.timeline?.length ?? 0) > 0 && !pendingRegen.current) {
					pendingRegen.current = Date.now();
					setNotice(t("regenerateShots"));
					setTimeout(() => {
						pendingRegen.current = 0;
					}, 5000);
					return;
				}
				pendingRegen.current = 0;
				// 现查一次模型状态:静默禁用的按钮等于没反馈
				let status = model;
				try {
					status = await api("llm.status");
					setModel(status);
				} catch {
					/* 保留内存里的状态 */
				}
				if (!status?.available) {
					setTask({ title: t("workingPlan"), detail: "", error: t("modelNone"), hint: t("noModelHint"), startedAt: Date.now() });
					return;
				}
				await runTask({ title: t("workingPlan"), detail: t("workingPlanHint") }, async () => {
					const plan = await api("storyboard.plan", { project: projectId });
					await load();
					setTab("shots");
					refreshList();
					const parts = [t("splitDone", { n: plan.created })];
					if (plan.truncated) parts.push(t("truncated"));
					setNotice(parts.join(" · "));
				});
			};

			const revise = async () => {
				if (!reviseText.trim() || task) return;
				await runTask({ title: t("workingRevise"), detail: t("workingReviseHint") }, async () => {
					const result = await api("script.revise", { project: projectId, instruction: reviseText });
					setScript(result.after);
					setReviseText("");
					setNotice(t("revised"));
				});
			};

			const changeStatus = async (status) => {
				try {
					await api("project.status", { project: projectId, status });
					setNotice(t("statusChanged"));
					await load();
					refreshList();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			const markBusy = (shotId, busy) =>
				setBusyShots((list) => (busy ? [...new Set([...list, shotId])] : list.filter((id) => id !== shotId)));

			const pollRender = (renderId, shotId) => {
				const tick = async () => {
					if (activeRef.current !== projectId) return;
					let status;
					try {
						status = await api("render.status", { renderId });
					} catch {
						status = { status: "unknown" };
					}
					if (status.status === "done") {
						markBusy(shotId, false);
						setNotice(`${renderId} ${t("done")}`);
						await load();
						return;
					}
					if (["failed", "cancelled", "timeout", "unknown"].includes(status.status)) {
						markBusy(shotId, false);
						setNotice(`${renderId} ${status.status === "failed" ? t("failed") : t("stateLost")}${status.message ? `: ${status.message}` : ""}`);
						await load();
						return;
					}
					setNotice(`${renderId} ${status.message || t("rendering")}`);
					timers.current.set(renderId, setTimeout(tick, POLL_MS));
				};
				timers.current.set(renderId, setTimeout(tick, POLL_MS));
			};

			const render = async (shotId, grade) => {
				if (busyShots.includes(shotId)) return;
				// 有任务占着 ComfyUI 时直接拒绝,别让它排进队列里干等
				if (batch?.status === "running") {
					setError(t("busyBatch"));
					return;
				}
				if (busyShots.length > 0) {
					setError(t("busyRender"));
					return;
				}
				markBusy(shotId, true);
				setError("");
				try {
					const started = await api("render.submit", { project: projectId, shotId, grade });
					if (started.status === "cached") {
						markBusy(shotId, false);
						setNotice(`${started.renderId} ${t("cached")}`);
						await load();
						return;
					}
					setNotice(`${started.renderId} ${t("queued")}`);
					pollRender(started.renderId, shotId);
				} catch (e) {
					markBusy(shotId, false);
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			const updateShot = async (shotId, patch) => {
				try {
					await api("shot.upsert", { project: projectId, shot: { id: shotId, ...patch } });
					await load();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			// 整份槽位写回(加/减/换序),编号由服务端重算
			const setSlots = async (shotId, patch) => {
				try {
					await api("shot.setSlots", { project: projectId, shotId, ...patch });
					await load();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			// 解除钉死:清掉 refs,这一镜改回「按实体基准实时解析」
			const unpinRefs = async (shotId) => {
				try {
					await api("shot.frames", { project: projectId, shotId, refs: [] });
					await load();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			// 换某一镜的参考槽实体:改 refMap,<Picture N> 顺序会跟着重算
			const setSlot = async (shotId, index, entityId) => {
				try {
					await api("shot.setSlot", { project: projectId, shotId, index, entityId });
					await load();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			const setFrames = async (shotId, patch) => {
				if ("beat" in patch || "prompt" in patch) {
					await updateShot(shotId, { beat: patch.beat, prompt: patch.prompt });
					return;
				}
				try {
					await api("shot.frames", { project: projectId, shotId, ...patch });
					await load();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			/** 一键制作:串行跑一段分镜。进度用顶部进度条显示,不占模态框。 */
			const startBatch = async (shotIds, grade) => {
				setBatchOpen(false);
				setError("");
				try {
					const started = await api("render.batch", { project: projectId, shotIds, grade });
					setBatch({ status: "running", index: 0, total: started.total, current: null, startedAt: Date.now() });
					pollBatch();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			const pollBatch = () => {
				const tick = async () => {
					let status;
					try {
						status = await api("render.batchStatus", { project: projectId });
					} catch {
						timers.current.set("batch", setTimeout(tick, 3000));
						return;
					}
					setBatch((prev) => {
						const index = status.index ?? 0;
						// 每完成一镜刷新一次详情,卡片上就能看到新出的片
						if (!prev || index !== prev.index) load();
						return {
							status: status.status,
							index,
							total: status.total ?? prev?.total ?? 0,
							current: status.current,
							failed: (status.results ?? []).filter((item) => item.status === "failed").length,
							startedAt: prev?.startedAt ?? Date.now(),
						};
					});
					if (status.status === "running") {
						timers.current.set("batch", setTimeout(tick, 2000));
						return;
					}
					refreshList();
					const failed = (status.results ?? []).filter((item) => item.status === "failed").length;
					if (status.status === "cancelled") setNotice(t("batchStopped"));
					else setNotice(`${t("batchDone", { n: (status.total ?? 0) - failed })}${failed > 0 ? ` · ${t("batchFailed", { n: failed })}` : ""}`);
				};
				timers.current.set("batch", setTimeout(tick, 1500));
			};

			const stopBatch = async () => {
				setError("");
				await api("render.cancelBatch", { project: projectId }).catch(() => {});
			};

			const move = async (from, to) => {
				if (moving || !detail) return;
				const ids = detail.timeline.map((entry) => entry.shot.id);
				const [picked] = ids.splice(from, 1);
				ids.splice(to, 0, picked);
				setMoving(true);
				try {
					await api("edit.reorder", { project: projectId, shotIds: ids });
					await load();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				} finally {
					setMoving(false);
				}
			};

			/** 新建空镜头,或复制某一镜(用于把一镜拆成多镜)。 */
			const addShot = async (after, copyFrom) => {
				try {
					const source = copyFrom ? detail?.timeline?.find((entry) => entry.shot.id === copyFrom)?.shot : null;
					const shot = source
						? {
								label: `${source.label} 副本`,
								beat: source.beat,
								shot: { ...source.shot },
								cast: [...(source.cast ?? [])],
								loc: source.loc,
								props: [...(source.props ?? [])],
								style: source.style,
								prompt: { positive: source.prompt?.positive ?? "" },
								dialogue: (source.dialogue ?? []).map((line) => ({ ...line })),
								params: { ...source.params },
							}
						: { label: t("newShotLabel"), beat: "", prompt: { positive: "" } };
					await api("shot.upsert", { project: projectId, shot, after });
					await load();
					refreshList();
					setNotice(t("added"));
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			const setDefaultRender = async (shotId, renderId) => {
				try {
					await api("shot.active", { project: projectId, shotId, renderId });
					await load();
					setNotice(t("setDefault"));
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			const removeShot = async (shotId) => {
				try {
					await api("shot.delete", { project: projectId, shotId });
					await load();
					refreshList();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			const trim = async (shotId, start, end) => {
				try {
					await api("edit.trim", { project: projectId, shotId, in: start, out: end });
					await load();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			// 用 AI 把「我的提示词」改写成 H3 六段最终提示词
			const buildPrompt = async (shot) => {
				try {
					setNotice(`${t("building")}…`);
					// 把当前草稿一起送过去:服务端会按正文重算参考图,条子上的 S 编号随之更新
					const built = await api("shot.buildPrompt", {
						project: projectId,
						shotId: shot.id,
						positive: drafts[shot.id]?.prompt?.positive,
						force: shot.locked === true,
					});
					// 结果要写回本地草稿:textarea 读的是 drafts,不是磁盘
					setDrafts((list) => {
						const draft = list[shot.id];
						if (!draft) return list;
						return { ...list, [shot.id]: { ...draft, prompt: { ...(draft.prompt ?? {}), final: built?.zh ?? "", finalEn: built?.en ?? "" } } };
					});
					await load();
					refreshList();
					// 英文成功、中文失败时要说清楚,否则看起来像"什么都没生成"
					if (built?.zhError) setError(`${t("zhFailed")}: ${built.zhError}`);
					else setNotice(`${t("built")}:${shot.id}`);
				} catch (e) {
					setError(`${t("buildFailed")}: ${e.message}`);
				}
			};

			const translate = async (shot) => {
				try {
					await api("shot.translate", { project: projectId, shotId: shot.id, force: shot.locked === true });
					await load();
					refreshList();
					setNotice(`${t("enSaved")}:${shot.id}`);
				} catch (e) {
					setError(`${t("enFailed")}: ${e.message}`);
				}
			};

			const lock = async (shot) => {
				try {
					await api("shot.lock", { project: projectId, shotId: shot.id, locked: shot.locked !== true });
					await load();
					refreshList();
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			const exportFilm = async () => {
				setExporting(true);
				setError("");
				try {
					const result = await api("export.film", { project: projectId });
					setFilm(result.file);
					setFilmSize(result.width && result.height ? resLabel(result.width, result.height) : "");
					setNotice(`${t("exported")}: ${result.file}`);
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				} finally {
					setExporting(false);
				}
			};

			// 改名:项目名就是剧集名,顶部直接可改;改名不动目录,已渲染的文件不受影响
			const commitName = async () => {
				if (committingName.current) return;
				const next = nextProjectName(nameDraft, detail?.name);
				if (next === "") {
					setRenaming(false);
					return;
				}
				committingName.current = true;
				setRenaming(false);
				try {
					await api("project.update", { project: projectId, patch: { name: next } });
					await load();
					refreshList?.();
					setNotice(`${t("renamed")}: ${next}`);
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				} finally {
					committingName.current = false;
				}
			};

			const timeline = detail?.timeline ?? [];
			const total = timeline.length;
			const locked = timeline.filter((entry) => entry.shot?.state === "approved").length;
			const assets = detail?.assets ?? [];
			const recipes = detail?.recipes ?? [];

			const header = h(
				"div",
				{ className: "vf-head" },
				h("button", { className: "vf-btn ghost", type: "button", onClick: onBack }, "← " + t("back")),
				renaming
					? h("input", {
							className: "vf-title-input",
							value: nameDraft,
							autoFocus: true,
							"aria-label": t("rename"),
							onChange: (e) => setNameDraft(e.target.value),
							onKeyDown: (e) => {
								if (e.key === "Enter") commitName();
								else if (e.key === "Escape") setRenaming(false);
							},
							onBlur: () => commitName(),
						})
					: h(
							"h2",
							null,
							h(
								"button",
								{
									className: "vf-title-btn",
									type: "button",
									title: t("rename"),
									onClick: () => {
										setNameDraft(detail?.name ?? "");
										setRenaming(true);
									},
								},
								h("span", { className: "vf-title-text" }, detail?.name ?? "…"),
								h("span", { className: "vf-title-edit", "aria-hidden": "true" }, "✎"),
							),
						),
				detail ? h(StatusBadge, { status: detail.status }) : null,
				h("span", { className: "vf-sub" }, detail?.resolution?.label ?? ""),
				h("span", { className: "vf-spacer" }),
				detail ? h("span", { className: "vf-hint" }, t("progress", { n: locked, total })) : null,
				detail
					? h(
							"select",
							{ "aria-label": t("status"), value: detail.status, onChange: (e) => changeStatus(e.target.value), style: { fontSize: 12 } },
							STATUS.map((entry) => h("option", { key: entry.id, value: entry.id }, t(entry.key))),
						)
					: null,
				h("button", { className: "vf-btn", type: "button", onClick: () => load() }, t("refresh")),
			);

			if (!detail) {
				return h(
					"div",
					{ className: "vf-root" },
					header,
					h("div", { className: "vf-body" }, error ? h("div", { className: "vf-err", role: "alert" }, error) : h("div", { className: "vf-empty" }, t("loading"))),
				);
			}

			const tabs = h(
				"div",
				{ className: "vf-tabs", role: "tablist" },
				[
					["script", t("tabScript")],
					["assets", `${t("tabAssets")} (${detail.entities?.length ?? 0})`],
					["shots", `${t("tabShots")} (${total})`],
					["film", t("tabFilm")],
				].map(([id, label]) =>
					h("button", {
						key: id, className: "vf-tab", role: "tab", type: "button", "aria-selected": tab === id ? "true" : "false",
						onClick: () => setTab(id),
					}, label),
				),
			);

			const scriptPane = h(
				"div",
				{ className: "vf-script" },
				h(
					"div",
					{ className: "vf-row" },
					detail.script?.versions?.length
						? h(
								"select",
								{ "aria-label": t("version"), value: version, onChange: (e) => { setVersion(e.target.value); api("script.read", { project: projectId, version: e.target.value }).then((data) => setScript(data.text)).catch(() => {}); } },
								detail.script.versions.map((v) => h("option", { key: v, value: v }, v)),
							)
						: h("span", { className: "vf-hint" }, t("version") + ": —"),
					h("span", { className: "vf-spacer" }),
					h("button", { className: "vf-btn", type: "button", disabled: Boolean(task), onClick: () => saveScript(true) }, t("saveDraft")),
					h("button", { className: "vf-btn primary", type: "button", disabled: Boolean(task), onClick: () => saveScript(false) }, t("saveVersion")),
					h(
						"button",
						{ className: "vf-btn primary", type: "button", disabled: Boolean(task), onClick: generateShots },
						total > 0 ? t("regenerateShots") : t("generateShots"),
					),
				),
				h("div", { className: "vf-hint" }, model === null ? t("loading") : model.available ? t("modelReady", { model: model.model }) : t("modelNone")),
				h("textarea", { value: script, onChange: (e) => setScript(e.target.value), "aria-label": t("tabScript"), spellCheck: false }),
				h(
					"div",
					{ className: "vf-inline" },
					h("input", {
						type: "text",
						style: { flex: 1, minWidth: 220 },
						placeholder: t("aiRevise") + "…",
						"aria-label": t("aiRevise"),
						value: reviseText,
						onChange: (e) => setReviseText(e.target.value),
						onKeyDown: (e) => {
							if (e.key === "Enter" && !e.shiftKey) {
								e.preventDefault();
								revise();
							}
						},
					}),
					h("button", { className: "vf-btn", type: "button", disabled: Boolean(task) || !model?.available || !reviseText.trim(), onClick: revise }, task?.title === t("workingRevise") ? t("revising") : t("aiRevise")),
				),
				h("div", { className: "vf-hint" }, t("scriptHint")),
			);

			const assetsPane = h(CharacterPanel, {
				project: detail,
				entities: detail.entities ?? [],
				assets,
				onChanged: async (message) => {
					await load();
					setNotice(message);
					refreshList();
				},
				onSetCanonical: async (entityId, assetId) => {
					try {
						await api("asset.setCanonical", { project: projectId, entityId, assetId });
						await load();
						setNotice(`${entityId} → ${assetId}`);
					} catch (e) {
						setError(`${t("actionFailed")}: ${e.message}`);
					}
				},
			});

			const shotsPane = h(
				"div",
				{ className: "vf-col2" },
				h(
					"div",
					{ className: "vf-row" },
					h(
						"button",
						{
							className: "vf-btn primary",
							type: "button",
							disabled: Boolean(task) || total === 0 || batch?.status === "running",
							title: t("batchHint"),
							onClick: () => setBatchOpen(true),
						},
						t("batch"),
					),
					h("button", { className: "vf-btn", type: "button", onClick: () => setRecipeOpen(true) }, "工作流"),
					batch
						? h(BatchBar, {
								batch,
								seconds: batchSeconds,
								onStop: stopBatch,
								onClose: () => setBatch(null),
								onResume: async () => {
									try {
										const started = await api("render.resume", { project: projectId });
										setBatch({ status: "running", index: 0, total: started.remaining ?? 0, current: null, startedAt: Date.now() });
										pollBatch();
									} catch (e) {
										setError(`${t("actionFailed")}: ${e.message}`);
									}
								},
							})
						: activeRenders.length > 0
							? h(
									"div",
									{ className: "vf-batchbar inline", "aria-live": "polite" },
									h("span", { className: "vf-batchbar-count" }, t("activeTitle")),
									...activeRenders.slice(0, 3).map((item) =>
										h("span", { key: item.renderId, className: "vf-hint" }, `${item.shotId}${item.grade === "final" ? "·成品" : ""}${item.state === "pending" ? ` ${t("activeQueued", { n: item.queuePos })}` : ""}`),
									),
									h("span", { className: "vf-hint" }, `${Math.floor(activeSeconds / 60)}:${String(activeSeconds % 60).padStart(2, "0")}`),
									h(
										"div",
										{ className: "vf-batchbar-track" },
										h("div", { className: "vf-batchbar-fill", "data-running": "1", style: { width: "100%", opacity: 0.5 } }),
									),
									h(
										"button",
										{
											className: "vf-btn danger",
											type: "button",
											onClick: async () => {
												for (const item of activeRenders) await api("render.cancel", { renderId: item.renderId }).catch(() => {});
												setActiveRenders([]);
												await load();
											},
										},
										t("activeStop"),
									),
								)
							: null,
					h(
						"button",
						{
							className: "vf-btn",
							type: "button",
							disabled: Boolean(task) || batch?.status === "running" || total === 0,
							title: t("addShotHint"),
							onClick: () => addShot(timeline[timeline.length - 1]?.shot.id, null),
						},
						t("addShot"),
					),
					h(
						"button",
						{
							className: "vf-btn",
							type: "button",
							title: t("injectTitle"),
							onClick: () => setInjectOpen(true),
						},
						t("inject"),
					),
					h(
						"button",
						{
							className: "vf-btn",
							type: "button",
							title: t("fullClips"),
							disabled: Boolean(task) || total === 0,
							onClick: async () => {
								try {
									await api("edit.useFullClips", { project: projectId });
									await load();
									setNotice(t("fullClipsDone"));
								} catch (e) {
									setError(`${t("actionFailed")}: ${e.message}`);
								}
							},
						},
						t("fullClips"),
					),
				),
				!recipes.length
					? h(
							"div",
							{ className: "vf-row" },
							h("span", { className: "vf-hint" }, "本集还没有启用工作流。"),
							h("button", { className: "vf-btn primary", type: "button", onClick: () => setRecipeOpen(true) }, "选择工作流"),
						)
					: null,
				total === 0
					? h("div", { className: "vf-empty" }, t("emptyShots"))
					: h(
							"div",
							{ className: "vf-cards" },
							timeline.map((item, index) =>
								item.shot?.missing
									? h("div", { key: `${item.shot.id}-missing`, className: "vf-card" }, h("div", { className: "vf-err" }, `${item.shot.id} 丢失`))
									: h(ShotCard, {
											key: item.shot.id,
											project: detail,
											item,
											index,
											total,
											assets,
											entities: detail?.entities ?? [],
											busy: busyShots.includes(item.shot.id) || activeRenders.some((entry) => entry.shotId === item.shot.id),
											busyHint:
												batch?.status === "running"
													? t("busyBatch")
													: busyShots.length > 0 || activeRenders.length > 0
														? t("busyRender")
														: "",
											moving,
											onRender: render,
											onMove: move,
											onDelete: removeShot,
											onSetDefault: setDefaultRender,
											onDuplicate: (shotId) => addShot(shotId, shotId),
											onInsert: (shotId) => addShot(shotId, null),
											onTrim: trim,
											onLock: lock,
											onTranslate: translate,
											onBuildPrompt: buildPrompt,
											onReload: () => load(),
											onFrames: setFrames,
											onSlots: setSlots,
											onUnpin: unpinRefs,
											recipes,
											onRecipe: switchRecipe,
											draft: drafts[item.shot.id] ?? null,
															onEdit: startEdit,
											onDraftChange: changeDraft,
											onSave: savePlan,
											onDiscard: dropDraft,
										}),
							),
						),
				detail.history?.length
					? h("div", null, h("div", { className: "vf-hint" }, t("history")), h("div", { className: "vf-log" }, detail.history.map((entry) => h("div", { key: entry.hash }, `${entry.hash}  ${entry.subject}`))))
					: null,
			);

			const filmPane = h(
				"div",
				{ className: "vf-col2" },
				h(
					"div",
					{ className: "vf-row" },
					h("button", { className: "vf-btn primary", type: "button", disabled: exporting || total === 0, onClick: exportFilm }, exporting ? t("exporting") : t("export")),
					h("span", { className: "vf-hint" }, total === 0 ? t("emptyFilm") : `${t("shotCount", { n: total })} · ${locked} ${t("tabShots")}`),
				),
				film
					? h(
							"div",
							{ className: "vf-col2" },
							h(
								"div",
								{ className: "vf-vwrap" },
								h("video", { className: "vf-film", src: fileUrl(projectId, film), controls: true, playsInline: true }),
								filmSize ? h("span", { className: "vf-chip res solid" }, filmSize) : null,
							),
							h("a", { className: "vf-link", href: fileUrl(projectId, film), target: "_blank", rel: "noreferrer" }, t("playFilm")),
						)
					: h("div", { className: "vf-empty" }, t("emptyFilm")),
			);

			return h(
				"div",
				{ className: "vf-root" },
				header,
				h(
					"div",
					{ className: "vf-body" },
					h("div", { className: "vf-sticky" }, h("div", { className: "vf-err", role: "alert", "aria-live": "assertive" }, error), h("div", { className: "vf-ok", role: "status", "aria-live": "polite" }, notice)),
					tabs,
					tab === "script" ? scriptPane : tab === "assets" ? assetsPane : tab === "shots" ? shotsPane : filmPane,
				),
				h(FloatingChat, { projectId, onChanged: () => load() }),
				recipeOpen
					? h(RecipePicker, { projectId, onClose: () => setRecipeOpen(false), onChanged: () => load() })
					: null,
				batchOpen
					? h(BatchDialog, {
							items: timeline,
							defaultGrade: detail.grade ?? "draft",
							onCancel: () => setBatchOpen(false),
							onStart: startBatch,
						})
					: null,
				injectOpen
					? h(InjectDialog, {
							project: detail,
							onClose: () => setInjectOpen(false),
							onSaved: async () => {
								await load();
								setNotice(t("injectSaved"));
							},
						})
					: null,
				h(TaskModal, {
					task,
					onClose: () => setTask(null),
				}),
			);
		}

		/* ───────── 项目列表 ───────── */

		// apply() 里存一份,浮窗要用 remote 调的搜索模式命令
		let hostCtx = null;

		function View() {
			const [projects, setProjects] = useState([]);
			// 从侧栏点进来时,面板可能刚挂载:先把挂起的目标吃掉
			const [selected, setSelected] = useState(() => {
				if (pendingOpenProject !== "") {
					const id = pendingOpenProject;
					pendingOpenProject = "";
					return id;
				}
				return null;
			});
			// 把"当前打开的项目"广播给侧栏,让它高亮对应那一行
			const firstBroadcast = useRef(true);
			useEffect(() => {
				// 首次挂载且没有选中项时不要广播空值,否则会把刚点出来的高亮冲掉
				if (firstBroadcast.current) {
					firstBroadcast.current = false;
					if (!selected) return;
				}
				window.dispatchEvent(new CustomEvent("video-factory:active", { detail: { projectId: selected ?? "" } }));
			}, [selected]);

			// 侧栏「最近视频」点进来:直接打开那个项目
			useEffect(() => {
				const onOpen = (event) => {
					const id = event?.detail?.projectId;
					if (typeof id === "string" && id !== "") setSelected(id);
				};
				window.addEventListener("video-factory:open", onOpen);
				return () => window.removeEventListener("video-factory:open", onOpen);
			}, []);
			const [loading, setLoading] = useState(true);
			const [error, setError] = useState("");
			const [creating, setCreating] = useState(false);
			const [form, setForm] = useState({ name: "", resolution: "1280x720", brief: "" });
			const [series, setSeries] = useState([]);
			const [seriesForm, setSeriesForm] = useState(null);

			const load = useCallback(async () => {
				try {
					const state = await fetch(`${API}/state`).then((r) => r.json());
					if (!state?.ok) throw new Error(state?.message ?? "state");
					setProjects(state.data.projects ?? []);
					const sres = await fetch(`${API}/cmd`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ cmd: "series.list", args: {} }),
					}).then((r) => r.json());
					if (sres?.ok) setSeries(sres.data ?? []);
				} catch (e) {
					setError(`${t("loadFailed")}: ${e.message}`);
				}
			}, []);

			useEffect(() => {
				(async () => {
					await load();
					setLoading(false);
				})();
			}, [load]);

			const create = async () => {
				if (!form.name.trim()) return;
				try {
					const created = await api("project.create", {
						name: form.name,
						brief: form.brief,
						resolution: form.resolution,
						aspect: aspectOf(form.resolution),
					});
					setCreating(false);
					setForm({ name: "", resolution: "1280x720", brief: "" });
					await load();
					setSelected(created.id);
				} catch (e) {
					setError(`${t("actionFailed")}: ${e.message}`);
				}
			};

			const header = h(
				"div",
				{ className: "vf-head" },
				h("h2", null, t("title")),
				h("span", { className: "vf-sub" }, t("subtitle")),
				h("span", { className: "vf-spacer" }),
				h("button", { className: "vf-btn", type: "button", onClick: load }, t("refresh")),
			);

			if (selected) {
				return h(ProjectScreen, { projectId: selected, onBack: () => setSelected(null), refreshList: load });
			}

			if (loading) return h("div", { className: "vf-root" }, header, h("div", { className: "vf-body" }, h("div", { className: "vf-empty" }, t("loading"))));

			return h(
				"div",
				{ className: "vf-root" },
				header,
				h(
					"div",
					{ className: "vf-body" },
					error ? h("div", { className: "vf-err", role: "alert" }, error) : null,
					h(
						"div",
						{ className: "vf-row" },
						h("strong", { style: { fontSize: 13 } }, t("projects")),
						h("span", { className: "vf-hint" }, `(${projects.length})`),
						h("span", { className: "vf-spacer" }),
						h("button", { className: "vf-btn primary", type: "button", onClick: () => setCreating((v) => !v) }, creating ? t("cancel") : t("newProject")),
					),
					creating
						? h(
								"div",
								{ className: "vf-form" },
								h("label", { htmlFor: "vf-name" }, t("name")),
								h("input", { id: "vf-name", value: form.name, onChange: (e) => setForm({ ...form, name: e.target.value }) }),
								h("label", { htmlFor: "vf-res" }, t("resolution")),
								h(
									"select",
									{ id: "vf-res", value: form.resolution, onChange: (e) => setForm({ ...form, resolution: e.target.value }) },
									RESOLUTIONS.map((r) => h("option", { key: r, value: r }, `${r} (${aspectOf(r)})`)),
								),
								h("label", { htmlFor: "vf-intro" }, t("intro")),
								h("textarea", { id: "vf-intro", rows: 3, value: form.brief, onChange: (e) => setForm({ ...form, brief: e.target.value }) }),
								h("div", { className: "vf-row" },
									h("button", { className: "vf-btn primary", type: "button", onClick: create }, t("create")),
									h("button", { className: "vf-btn", type: "button", onClick: () => setCreating(false) }, t("cancel")),
								),
							)
						: null,
					h(
						"div",
						{ className: "vf-row" },
						h("button", { className: "vf-btn", type: "button", onClick: () => setSeriesForm({ name: "", description: "" }) }, t("newSeries")),
					),
					seriesForm
						? h(
								"div",
								{ className: "vf-card vf-form" },
								h("label", { htmlFor: "vf-series-name" }, t("seriesName")),
								h("input", { id: "vf-series-name", value: seriesForm.name, onChange: (e) => setSeriesForm({ ...seriesForm, name: e.target.value }) }),
								h("label", { htmlFor: "vf-series-desc" }, t("intro")),
								h("textarea", { id: "vf-series-desc", rows: 2, value: seriesForm.description, onChange: (e) => setSeriesForm({ ...seriesForm, description: e.target.value }) }),
								h("div", { className: "vf-row" },
									h("button", {
										className: "vf-btn primary",
										type: "button",
										disabled: !seriesForm.name.trim(),
										onClick: async () => {
											await fetch(`${API}/cmd`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cmd: "series.create", args: seriesForm }) }).catch(() => {});
											setSeriesForm(null);
											await load();
										},
									}, t("create")),
									h("button", { className: "vf-btn", type: "button", onClick: () => setSeriesForm(null) }, t("cancel")),
								),
							)
						: null,
					series.map((item) =>
						h(
							"div",
							{ key: item.id, className: "vf-series" },
							h(
								"div",
								{ className: "vf-row" },
								h("strong", null, `${item.name} · ${item.episodes.length} 集`),
								h("span", { className: "vf-spacer" }),
								h("button", {
									className: "vf-btn",
									type: "button",
									title: t("newEpisode"),
									onClick: async () => {
										await fetch(`${API}/cmd`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cmd: "series.createEpisode", args: { seriesId: item.id } }) }).catch(() => {});
										await load();
									},
								}, `+ ${t("newEpisode")}`),
							),
							h(
								"div",
								{ className: "vf-grid" },
								projects
									.filter((project) => project.series === item.id)
									.map((project) => h(ProjectCard, { key: project.id, project, active: false, onOpen: setSelected })),
							),
						),
					),
					h("div", { className: "vf-hint" }, t("noSeriesProjects")),
					projects.length === 0
						? h("div", { className: "vf-empty" }, t("noProjects"))
						: h(
								"div",
								{ className: "vf-grid" },
								projects.filter((project) => !project.series).map((project) => h(ProjectCard, { key: project.id, project, active: false, onOpen: setSelected })),
							),
				),
			);
		}

		function PanelIcon() {
			return h(
				"span",
				{ className: "vf-side-entry", "data-video-factory-entry": "true" },
				h(
				"svg",
				{ viewBox: "0 0 24 24", width: 18, height: 18, "aria-hidden": "true", fill: "none", stroke: "currentColor", strokeWidth: 1.6 },
				h("rect", { x: 2.6, y: 6.4, width: 18.8, height: 14, rx: 2.2 }),
				h("path", { d: "M2.6 10.6h18.8" }),
				h("path", { d: "M6.4 6.4 8.6 10.6M11 6.4l2.2 4.2M15.6 6.4l2.2 4.2" }),
				h("path", { d: "M9.6 13.4v4.2l4.4-2.1z", fill: "currentColor", stroke: "none" }),
				),
			);
		}

		/* ───────── 插件 ───────── */

		// 面板尚未挂载时点「最近视频」:先把请求记下来,挂载后立即消费
		let pendingOpenProject = "";

		/** 侧栏「最近视频」:照工作台「最近任务」的位置注入,点一下直接进项目。 */
		function installSidebarRecentVideos(ctx, options = {}) {
			if (typeof document === "undefined" || !document.body) return () => undefined;
			let disposed = false;
			let section = null;
			let list = null;
			let timer = null;
			let activeProjectId = "";

			const markActive = () => {
				if (!list) return;
				for (const button of list.querySelectorAll(".vf-side-item")) {
					const selected = activeProjectId !== "" && button.dataset.projectId === activeProjectId;
					button.classList.toggle("active", selected);
					if (selected) button.setAttribute("aria-current", "page");
					else button.removeAttribute("aria-current");
				}
			};

			const openProject = (projectId) => {
				pendingOpenProject = projectId;
				try {
					const layout = ctx.get?.("layout");
					layout?.selectPanel?.("video-factory");
				} catch {
					/* 面板可能还没注册 */
				}
				window.dispatchEvent(new CustomEvent("video-factory:open", { detail: { projectId } }));
			};

			const build = () => {
				section = document.createElement("section");
				section.className = "vf-side-recent";
				section.dataset.videoFactoryRecent = "true";
				const head = document.createElement("div");
				head.className = "vf-side-recent-head";
				head.textContent = t("recentVideos");
				list = document.createElement("div");
				list.className = "vf-side-recent-list";
				section.append(head, list);
			};

			const ago = (iso) => {
				const ms = Date.now() - (Date.parse(iso ?? "") || 0);
				if (!Number.isFinite(ms) || ms < 0) return "";
				const minutes = Math.round(ms / 60000);
				if (minutes < 60) return `${minutes} 分钟前`;
				const hours = Math.round(minutes / 60);
				if (hours < 24) return `${hours} 小时前`;
				return `${Math.round(hours / 24)} 天前`;
			};

			const render = (projects) => {
				if (!list) return;
				list.textContent = "";
				for (const project of projects.slice(0, 3)) {
					const button = document.createElement("button");
					button.type = "button";
					button.className = "vf-side-item";
					button.dataset.projectId = String(project.id);
					button.title = `${project.name} · ${ago(project.updatedAt)}`;
					const name = document.createElement("span");
					name.className = "vf-side-name";
					name.textContent = String(project.name ?? "");
					const meta = document.createElement("span");
					meta.className = "vf-side-meta";
					meta.textContent = `${t(`status${(project.status ?? "draft").replace(/^./, (c) => c.toUpperCase())}`) ?? ""} · ${ago(project.updatedAt)}`;
					button.append(name, meta);
					button.addEventListener("click", () => {
						activeProjectId = String(project.id);
						markActive();
						openProject(project.id);
					});
					list.append(button);
				}
				if (list.childElementCount === 0) {
					const empty = document.createElement("div");
					empty.className = "vf-side-meta";
					empty.textContent = t("noProjects");
					list.append(empty);
				}
				markActive();
			};

			const load = async () => {
				try {
					const response = await fetch(`${API}/state`);
					const payload = await response.json();
					const data = payload?.data ?? payload;
					const projects = [...(data?.projects ?? [])].sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
					if (!disposed) render(projects);
				} catch {
					/* 保留上一次列表 */
				}
			};

			const ensure = () => {
				if (disposed) return;
				// 页面正在卸载 / 无 DOM 环境时安静退出,别让定时器抛异常
				if (typeof document === "undefined" || !document.body) return;
				if (!section) build();
				if (section.isConnected) return;
				const region = document.querySelector('[class*="regionArea"]');
				if (!region) return;
				// 排在工作台「最近任务」下面
				const workbench = region.querySelector('[data-workbench-sidebar-recent="true"]');
				if (workbench) workbench.after(section);
				else region.prepend(section);
			};

			const observer =
				typeof MutationObserver === "function"
					? new MutationObserver(() => ensure())
					: { observe() {}, disconnect() {} };
			observer.observe(document.body, { childList: true, subtree: true });
			const onFocus = () => void load();
			window.addEventListener("focus", onFocus);
			const onActive = (event) => {
				activeProjectId = typeof event?.detail?.projectId === "string" ? event.detail.projectId : "";
				markActive();
			};
			window.addEventListener("video-factory:active", onActive);
			if (options.poll !== false) {
				timer = setInterval(() => {
					ensure();
					void load();
				}, 30_000);
			}
			ensure();
			const dispose = () => {
				disposed = true;
				observer.disconnect();
				window.removeEventListener("focus", onFocus);
				window.removeEventListener("video-factory:active", onActive);
				if (timer) clearInterval(timer);
				section?.remove();
			};
			// 测试用:手动触发刷新与高亮,不依赖定时器
			dispose.refresh = () => load();
			dispose.markActive = () => markActive();
			dispose.ensure = () => ensure();
			void load();
			return dispose;
		}

		function apply(ctx) {
			ensureCss();
			// 侧栏注入失败不能影响面板本身
			ctx.effect(() => {
				try {
					return installSidebarRecentVideos(ctx);
				} catch {
					return () => undefined;
				}
			}, "video-factory: sidebar recent videos");
			try {
				const loc = ctx.get?.("locale");
				if (loc !== undefined && loc !== null) {
					ctx.effect(() => loc.register(NS, { zh: ZH, en: EN }), "video-factory: locale");
					const bound = loc.bind?.(NS);
					if (typeof bound === "function") translate = (key, vars) => bound(key, vars);
				}
			} catch {
				/* 保留浏览器语言回退 */
			}
			// order 紧跟在「工作台」(-10)后面,让它出现在侧栏第二个位置,一眼能找到
			hostCtx = ctx;
			ctx.slots.inject("sidebar.panellist", () =>
				ctx.slots.register({ name: "sidebar.panellist", id: "video-factory", order: -9, label: () => t("panel"), locale: NS }, PanelIcon),
			);
			ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: "video-factory", locale: NS }, View));
		}

		return { name: "video-factory", inject, apply, __test: { api, fileUrl, thumbUrl, latestExport, nextProjectName, aspectOf, ZH, EN, ShotCard, RefSlots, BatchBar, BatchDialog, InjectDialog, RequestPanel, installSidebarRecentVideos, View } };
	},
});
