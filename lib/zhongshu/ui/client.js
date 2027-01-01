/**
 * dsh-fish-xinhai —— 浏览器半侧（路线 B：自带本地 web 服务）。
 *
 * 在「设置 → 插件」配置卡里渲染心海面板：只读库状态快照 + 日常档配置 + 进阶档折叠区。
 * 与后端三个端点：
 *   GET  /api/dsh-fish-xinhai/state     读整份状态快照（只读）
 *   POST /api/dsh-fish-xinhai/settings  写一个白名单路径（value=null = 删除覆盖，回落部署默认）
 *   GET/POST /api/dsh-fish-xinhai/channels  读安全摘要 / 写自持会话场景映射（P2-I）
 *
 * 写法约定（与仓内其它 DSH 插件一致，务必保留）：
 *   - 整个文件是一个 IIFE，返回模块对象；
 *   - REGISTRATION = { id, factory } 经 window.__ModuleLoader__.load() 注册；
 *   - React 不是依赖，由 factory 收到的 loaderRequire("react") 交进来；
 *   - 同时在 CommonJS 下导出 REGISTRATION，便于 Node 侧测试直接加载。
 *
 * 样式只用宿主主题里真实存在的 --dsw-* 变量；写错变量名整条 CSS 会被判非法、静默失效。
 *
 * @module dsh-fish-xinhai/client
 */
var dsh_fish_xinhai_client = (function () {

	const NS = "dsh-fish-xinhai";
	const STATE_PATH = "/api/" + NS + "/state";
	const SETTINGS_PATH = "/api/" + NS + "/settings";
	const CHANNELS_PATH = "/api/" + NS + "/channels";
	const BENCH_PATH = "/api/" + NS + "/bench";
	// fish 共享控制台「心海」节图标：24 格单路径「双弧点瞳」——上弧偏右、下弧偏左，两段标准圆弧不接合，中间一个实心小点。
	// fish 的 Icon 对不认识的 icon 名会把它当 SVG path 直接画，颜色跟随控制台 currentColor。
	const CONSOLE_ICON = "M7.6 11.2A7.86 7.86 0 0 1 19.1 11.2M4.9 13A7.86 7.86 0 0 0 16.4 13M12.9 12.1A0.9 0.9 0 1 1 11.1 12.1A0.9 0.9 0 1 1 12.9 12.1Z";

	/* 保存后订阅：任何一次 /settings 写入成功，把后端回的整份快照并回面板。 */
	let settingsSavedListener = null;
	function broadcastSettingsSaved(payload) {
		if (typeof settingsSavedListener !== "function") return;
		try { settingsSavedListener(payload); } catch { /* 订阅者出错不该影响保存本身 */ }
	}

	/* ------------------------------------------------------------------ */
	/* 文案                                                                */
	/* ------------------------------------------------------------------ */
	const zh = {
		"panel.title": "心海记忆库",
		"panel.subtitle": "fish 旁路长期记忆：离线副本隔离采集、词法召回补充层。",
		"panel.loading": "读取中…",
		"panel.error": "读取失败：{error}",
		"panel.updated": "更新于 {time}",
		"panel.refresh": "刷新",
		"panel.versionHint": "宿主在激活时把客户端 bundle 读进内存；改完 client.js 需重启 DSH 才生效。版本号变了即说明新构建已加载。",
		"entry.xinhai": "心海",

		"section.status": "库状态（只读）",
		"section.daily": "日常档",
		"section.advanced": "进阶档（谨慎）",
		"section.channels": "会话场景（群聊 / 私聊）",
		"section.bench": "基准抽检（人工校准）",
		"bench.hint": "每次分层随机抽 10 或 20 题，一题一屏，点「同意 / 标错 / 难例」判机标题目标签是否可信。进度存在本机反馈账里，断点续看；不改基准原卷，不改记忆库，也不自动调参。",
		"bench.loading": "正在读取基准抽检…",
		"bench.notReady": "尚未准备基准卷：把整理好的 bank.json 放到心海数据目录的 bench-review 下，再刷新面板。反馈账只写本机，不进仓库。",
		"bench.summary": "已审 {reviewed}/{total} · 剩余 {remaining} · 同意率 {agree}% · 标错率 {wrong}% · 难例率 {hard}%",
		"bench.batch.active": "本轮 {done}/{size}，剩 {remaining} 题",
		"bench.batch.done": "本轮已审完 {done}/{size}",
		"bench.batch.none": "尚未抽题",
		"bench.draw10": "抽 10 题",
		"bench.draw20": "抽 20 题",
		"bench.fresh": "重抽一轮",
		"bench.fresh.hint": "重抽会把当前没用完的轮次换掉，已判过的题仍保留在账里。",
		"bench.position": "第 {index} / {total} 题",
		"bench.query": "查询原句",
		"bench.kind": "题型",
		"bench.kind.positive": "正例（机标：应命中期望会话）",
		"bench.kind.negative": "负例（机标：应沉默不召回）",
		"bench.category": "分类",
		"bench.note": "机标说明",
		"bench.expect": "机标期望上下文",
		"bench.expect.negative": "负例：期望不召回任何条目。",
		"bench.expect.none": "没有取到期望条目上下文（帧库未就绪，或期望会话下没有正文）。",
		"bench.contextUnavailable": "帧库暂不可用，先按查询句与机标说明判断。",
		"bench.agree": "同意",
		"bench.wrong": "标错",
		"bench.hard": "难例",
		"bench.undo": "撤回上一条",
		"bench.saved": "已记录",
		"bench.undone": "已撤回上一条",
		"bench.error": "操作失败：{error}",
		"bench.start": "点上面「抽 10 题」或「抽 20 题」开始一轮抽检。",
		"bench.empty": "这轮已经审完；点上面「抽 10 题」或「抽 20 题」开始下一轮。",
		"bench.done": "整份基准卷都审完了。",
		"advanced.warn": "不知道自己在调什么就别动：这些权重 / 阈值只影响检索排序与门槛，调错会漏召回或塞进无关旧记忆。",
		"section.channels": "会话场景（群聊 / 私聊）",
		"channels.hint": "主人自己的会话场景映射：给某个会话定群聊或私聊，只写心海自持的 channels.json，不动 fish 的。保存后下一轮受众判断即生效。",
		"channels.status": "自持映射",
		"channels.status.hint": "只显示数量与载入状态，不显示任何会话 id。",
		"channels.status.loaded": "已载入 {count} 条（含 fish 生效 {effective} 条）",
		"channels.status.missing": "尚未建立自持映射（生效 {effective} 条）",
		"channels.status.error": "自持映射载入失败（{count} 条）——先修好这份文件，保存会被拒绝。生效 {effective} 条。",
		"channels.sessionId": "会话 ID",
		"channels.sessionId.hint": "填要设置的会话 sessionId（不接受路径或换行）；保存成功后输入框清空，不回显。",
		"channels.sessionId.placeholder": "会话 sessionId",
		"channels.scene": "场景",
		"channels.scene.group": "群聊",
		"channels.scene.private": "私聊",
		"channels.save": "保存映射",
		"channels.clear": "清除映射",
		"channels.saved": "已保存，下一轮起生效",
		"channels.cleared": "已清除，下一轮起生效",
		"channels.needId": "请先填会话 ID。",
		"channels.error": "操作失败：{error}",
		"channels.note": "改的是心海自持映射，不会写 fish 的 channels.json。新加的客户端小节可能要重启 DSH 才显示，后端写入已是热生效。",

		"status.entries": "正文条目",
		"status.frames": "帧",
		"status.sessions": "会话",
		"status.entities": "实体",
		"status.cold": "冷存会话",
		"status.size": "库文件",
		"status.paths": "数据目录",
		"status.tools": "已注册工具",
		"status.reasons": "降级 / 提示",
		"status.noTool": "未注册（检索开关未开）",
		"status.ok": "正常",

		"group.entry": "入口开关",
		"group.ingest": "入库管线",
		"group.score": "召回打分",
		"group.display": "展示出口",
		"group.calib": "标定样本",
		"group.budget": "预算与摘录",
				"group.custom": "本机词表",
		"group.fusion": "融合分量权重",
		"group.identity": "身份类型权重",
		"group.bm25": "BM25 参数",
		"group.threshold": "门槛 / 带",

		"action.saved": "已保存",
		"action.saving": "保存中…",
		"action.save": "保存",
		"action.reset": "恢复默认",
		"action.dirty": "未保存",
		"action.saveError": "保存失败：{error}",

		"switch.on": "开",
		"switch.off": "关",
		"custom.stopSingle.hint": "追加停用单字，逗号分隔；只影响新采集，存量需 refresh 重采。",
		"custom.synonyms.hint": "同义改述组，每行一组：基准词, 扩展词, 扩展词…；只在查询侧扩展召回。",
		"custom.aliases.hint": "同一实体的叫法，每行一组：标准名, 群昵称, 简称…；查询任一叫法都能互通召回。",
		"audience.whitelist.hint": "白名单 QQ 号，逗号分隔；熟人可跨群看本人发言与被 @ 条目。只认号，昵称不参与匹配。",
		"audience.blacklist.hint": "黑名单 QQ 号，逗号分隔；其条目在外人侧一律隐藏。只认号。",
		"idList.placeholder": "123456, 789012",
		"synonyms.placeholder": "电脑, 笔记本, 机器\n开心, 高兴, 快乐",
		"stopSingle.placeholder": "的, 了, 啊",
	};

	const en = {
		"panel.title": "Xinhai Memory",
		"panel.subtitle": "Fish side-channel long-term memory: offline-isolated collection, lexical recall.",
		"panel.loading": "Loading…",
		"panel.error": "Load failed: {error}",
		"panel.updated": "Updated {time}",
		"panel.refresh": "Refresh",
		"panel.versionHint": "The host reads the client bundle into memory at activation; restart DSH after editing client.js. A changed version chip means the new build is loaded.",
		"entry.xinhai": "Xinhai",

		"section.status": "Library status (read-only)",
		"section.daily": "Daily",
		"section.advanced": "Advanced (caution)",
		"advanced.warn": "Do not touch these unless you know what you are doing: weights / thresholds affect ranking and cutoff; wrong values drop recall or pull in irrelevant old memories.",
		"section.bench": "Benchmark review (manual calibration)",
		"bench.hint": "Each round draws 10 or 20 stratified random cases, one case per screen. Mark the machine label as Agree / Wrong / Hard. Progress is kept in a local ledger and resumes where you stopped; the benchmark file, memory store and tuning are never changed.",
		"bench.loading": "Loading benchmark review…",
		"bench.notReady": "No benchmark bank yet: put the prepared bank.json under the Xinhai data directory's bench-review folder, then refresh. The ledger stays local and never enters the repo.",
		"bench.summary": "Reviewed {reviewed}/{total} · left {remaining} · agree {agree}% · wrong {wrong}% · hard {hard}%",
		"bench.batch.active": "This round {done}/{size}, {remaining} left",
		"bench.batch.done": "This round finished {done}/{size}",
		"bench.batch.none": "No round drawn yet",
		"bench.draw10": "Draw 10",
		"bench.draw20": "Draw 20",
		"bench.fresh": "Redraw",
		"bench.fresh.hint": "Redraw replaces an unfinished round; verdicts already recorded stay in the ledger.",
		"bench.position": "Case {index} / {total}",
		"bench.query": "Query",
		"bench.kind": "Type",
		"bench.kind.positive": "Positive (machine label: should hit expected session)",
		"bench.kind.negative": "Negative (machine label: should stay silent)",
		"bench.category": "Category",
		"bench.note": "Machine note",
		"bench.expect": "Expected context",
		"bench.expect.negative": "Negative case: should not recall any entry.",
		"bench.expect.none": "No expected entry context (store unavailable, or the expected session has no text).",
		"bench.contextUnavailable": "Store is unavailable; judge from the query and machine note for now.",
		"bench.agree": "Agree",
		"bench.wrong": "Wrong label",
		"bench.hard": "Hard case",
		"bench.undo": "Undo last",
		"bench.saved": "Recorded",
		"bench.undone": "Last verdict undone",
		"bench.error": "Failed: {error}",
		"bench.start": "Use Draw 10 or Draw 20 above to start a review round.",
		"bench.empty": "This round is finished. Use Draw 10 or Draw 20 above for the next round.",
		"bench.done": "The whole benchmark bank has been reviewed.",
		"section.channels": "Session scenes (group / private)",
		"channels.hint": "Owner-side session scene map: mark a session as group or private. Writes only Xinhai's own channels.json, never fish's. Takes effect on the next audience check.",
		"channels.status": "Own map",
		"channels.status.hint": "Shows counts and load status only — never a session id.",
		"channels.status.loaded": "Loaded {count} entries ({effective} effective with fish)",
		"channels.status.missing": "No own channel map yet ({effective} effective)",
		"channels.status.error": "Own channel map failed to load ({count} entries) — fix the file first; saves will be refused. {effective} effective.",
		"channels.sessionId": "Session ID",
		"channels.sessionId.hint": "The sessionId to set (no paths or newlines). Cleared after a successful save; never echoed back.",
		"channels.sessionId.placeholder": "Session sessionId",
		"channels.scene": "Scene",
		"channels.scene.group": "Group",
		"channels.scene.private": "Private",
		"channels.save": "Save mapping",
		"channels.clear": "Clear mapping",
		"channels.saved": "Saved; takes effect next turn",
		"channels.cleared": "Cleared; takes effect next turn",
		"channels.needId": "Enter a session id first.",
		"channels.error": "Failed: {error}",
		"channels.note": "Writes Xinhai's own map, never fish's channels.json. This new client section may need a DSH restart to appear; backend writes are live immediately.",

		"status.entries": "Entries",
		"status.frames": "Frames",
		"status.sessions": "Sessions",
		"status.entities": "Entities",
		"status.cold": "Cold sessions",
		"status.size": "Database file",
		"status.paths": "Data paths",
		"status.tools": "Registered tools",
		"status.reasons": "Degradation / notes",
		"status.noTool": "None (recall switch off)",
		"status.ok": "OK",

		"group.entry": "Entry switches",
		"group.ingest": "Ingest pipeline",
		"group.score": "Recall scoring",
		"group.display": "Display output",
		"group.calib": "Calibration samples",
		"group.budget": "Budget & excerpt",
				"group.custom": "Local vocab",
		"group.fusion": "Fusion weights",
		"group.identity": "Identity weights",
		"group.bm25": "BM25 params",
		"group.threshold": "Thresholds",

		"action.saved": "Saved",
		"action.saving": "Saving…",
		"action.save": "Save",
		"action.reset": "Reset",
		"action.dirty": "Unsaved",
		"action.saveError": "Save failed: {error}",

		"switch.on": "On",
		"switch.off": "Off",
		"custom.stopSingle.hint": "Extra stop single chars, comma-separated; affects new collection only, existing data needs refresh re-ingest.",
		"custom.synonyms.hint": "Synonym groups, one per line: base, alt, alt…; expands recall on the query side only.",
		"custom.aliases.hint": "Names of the same entity, one per line: canonical, nickname, short…; any variant recalls the same entry.",
		"audience.whitelist.hint": "Whitelist QQ IDs, comma-separated; they can see their own and @-mentioned entries across groups. IDs only, nicknames are not matched.",
		"audience.blacklist.hint": "Blacklist QQ IDs, comma-separated; their entries are hidden on the guest side. IDs only.",
		"idList.placeholder": "123456, 789012",
		"synonyms.placeholder": "computer, laptop\nhappy, glad, joyful",
		"stopSingle.placeholder": "the, of, a",
	};

	/* ------------------------------------------------------------------ */
	/* HTTP                                                                */
	/* ------------------------------------------------------------------ */
	async function getJson(path) {
		const response = await fetch(path, { headers: { accept: "application/json" }, cache: "no-store" });
		const body = await response.json().catch(() => null);
		return { status: response.status, body };
	}
	async function postJsonOrThrow(path, payload) {
		const response = await fetch(path, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
			cache: "no-store",
			body: JSON.stringify(payload),
		});
		const body = await response.json().catch(() => null);
		if (body === null || body.ok !== true) {
			throw new Error(typeof body?.error === "string" ? body.error : "HTTP " + response.status);
		}
		return body;
	}

	/* ------------------------------------------------------------------ */
	// ---- 控制台外壳，从 console/console.js 抄来，别在这里改 ----
	// 侧栏里的「大肥鱼」控制台：几个插件共用这一份，装了哪几个，都只有一个入口、一个页面。
	// 这个文件是原件。各插件的网页脚本里有一份抄好的（两行记号之间），别直接改那份：
	// 改这里，把 REV 加一，再跑 node tools/console-sync.mjs。怎么把新插件接进来，看同一个目录里的 README.md。
	//
	// 每个插件都登记同一个侧栏入口和同一个主页面，只是 priority 不同：DSH 只画数字最小的那个，它卸掉了，下一个自己顶上。
	// 外壳越新数字越小，所以几个插件带的版本不一样时，画出来的总是最新的那份。
	// 各插件自己的页面登记在 globalThis 上的同一本册子里。册子里只有各插件自己的页面和读数，外壳的东西不放进去，新旧几份外壳都读得懂。
	function fishConsole(React) {
	  const REV = 2
	  const ID = 'mochi-fish'
	  const NAME = '大肥鱼'
	  const SIZE_KEY = 'mochi-fish.console.size'
	  const SIZES = [['compact', '紧凑'], ['standard', '标准'], ['large', '大']]
	  const savedSize = () => {
	    try { const v = localStorage.getItem(SIZE_KEY); return SIZES.some(([id]) => id === v) ? v : 'standard' } catch { return 'standard' }
	  }
	  const { createElement: h, useEffect, useRef, useState } = React
	  const hub = globalThis[Symbol.for('mochi-fish.console')] ??= { sections: new Map(), listeners: new Set(), at: undefined }
	  const tell = () => { for (const f of [...hub.listeners]) f() }
	  const listen = f => { hub.listeners.add(f); return () => hub.listeners.delete(f) }
	
	  // ---------------------------------------------------------------- 走到哪一页
	  const SAVED = 'mochi-fish.console.at'
	  const list = () => [...hub.sections.values()].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1))
	  /** 现在该画哪一页：记着的那页的插件卸掉了，就回总览。只装了一个插件时没有总览，直接是它 */
	  function where() {
	    if (!hub.at) try { hub.at = JSON.parse(localStorage.getItem(SAVED)) } catch { /* 存不了就每次从总览开始 */ }
	    const section = hub.sections.get(hub.at?.section) ?? (hub.sections.size === 1 ? list()[0] : undefined)
	    return { section, page: section && (section.pages.find(p => p.id === hub.at?.page) ?? section.pages[0]), query: hub.at?.query }
	  }
	  /** 去某个插件的某一页，不写就是总览。query 交给那一页自己看 */
	  function go(section, page, query) {
	    hub.at = { section, page, query }
	    try { localStorage.setItem(SAVED, JSON.stringify({ section, page })) } catch { /* 同上 */ }
	    tell()
	  }
	
	  // ---------------------------------------------------------------- 各插件的状态
	  /**
	   * 一份会自己刷新的数据：几个地方一起看，只读一次；没人看就不读，窗口藏起来也不读。
	   * 做完一个操作用 set 交回新的，正在路上的那次旧读数就作废。
	   */
	  function feed(load) {
	    let snap = { data: undefined, error: '' }
	    let [seq, last, timer] = [0, 0, undefined]
	    const subs = new Map()
	    const page = globalThis.document
	    const put = next => { snap = next; for (const f of [...subs.keys()]) f() }
	    const set = data => { seq++; last = Date.now(); put({ data, error: '' }) }
	    async function pull() {
	      const mine = ++seq
	      last = Date.now()
	      try {
	        const data = await load()
	        if (mine === seq) put({ data, error: '' })
	      } catch (err) { if (mine === seq) put({ ...snap, error: err.message }) }
	    }
	    function plan() {
	      clearTimeout(timer)
	      if (!subs.size || page?.hidden) return // 藏起来就停表，再露出来由下面的 visibilitychange 接着排
	      timer = setTimeout(async () => { await pull(); plan() }, Math.max(0, last + Math.min(...subs.values()) - Date.now()))
	    }
	    return {
	      get: () => snap, set, pull,
	      subscribe(f, every = 60_000) {
	        if (!subs.size) page?.addEventListener('visibilitychange', plan)
	        subs.set(f, every); plan()
	        return () => { subs.delete(f); if (!subs.size) page?.removeEventListener('visibilitychange', plan); plan() }
	      },
	    }
	  }
	  /** 在页面里看一份数据，every 是多久刷新一次 */
	  function useFeed(source, every) {
	    const [, kick] = useState(0)
	    useEffect(() => source?.subscribe(() => kick(n => n + 1), every), [source, every])
	    return source?.get() ?? { data: undefined, error: '' }
	  }
	  /** 一句话说清一个插件现在怎样。插件自己的 sum 算不出来，不能拖垮整个控制台 */
	  function sumOf(section) {
	    try { return section.sum?.(section.feed?.get() ?? { error: '' }) ?? {} } catch (err) { return { tone: 'bad', text: '读不出状态：' + err.message } }
	  }
	  /** 看着全部插件：有人进来、走了、状态变了，都重画 */
	  function useAll(every) {
	    const [n, kick] = useState(0)
	    useEffect(() => {
	      const again = () => kick(x => x + 1)
	      return listen(again)
	    }, [])
	    const now = list()
	    const who = now.map(s => s.id).join()
	    useEffect(() => {
	      const again = () => kick(x => x + 1)
	      const offs = now.map(s => s.feed?.subscribe(again, Math.max(every, s.every ?? 0)))
	      return () => { for (const off of offs) off?.() }
	    }, [who, every, hub.sections, now.map(s => s.key).join()])
	    return now
	  }
	
	  // ---------------------------------------------------------------- 控件：照 DSH 自己的尺寸和颜色画
	  const ICONS = {
	    fish: 'M3.500 12c1.700-4 4.800-6.300 8.300-6.300 2.900 0 5.100 1.500 6.500 3.900.9-1 1.800-1.700 2.900-2.100-.7 3-.7 6 0 9-1.100-.4-2-1.100-2.900-2.100-1.400 2.400-3.600 3.900-6.500 3.900C8.300 18.300 5.200 16 3.500 12ZM8.200 10.700v.1M12.800 9.200c1.200 1.700 1.200 3.900 0 5.600',
	    home: 'M4 4h6.500v6.500H4zM13.500 4H20v6.500h-6.500zM4 13.500h6.500V20H4zM13.500 13.500H20V20h-6.500z',
	    plug: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4', chevron: 'M9 6l6 6-6 6', refresh: 'M20 5v5h-5M4 19v-5h5M19.700 10A8 8 0 0 0 5.300 7M4.300 14a8 8 0 0 0 14.400 3',
	    external: 'M14 4h6v6M20 4 10.500 13.500M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4', plus: 'M12 5v14M5 12h14', close: 'M6 6l12 12M18 6 6 18',
	    good: 'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM8.500 12.200l2.400 2.400 4.600-5', warn: 'M12 8.500v4.500M12 16v.1M10.600 4.300 3.200 17.200A1.600 1.600 0 0 0 4.600 19.600h14.800a1.600 1.600 0 0 0 1.400-2.400L13.400 4.300a1.600 1.600 0 0 0-2.800 0Z',
	  }
	  const cls = (...names) => names.filter(Boolean).join(' ')
	  /** 图标：给名字，或者直接给 24 格里的一条线 */
	  const Icon = ({ name, size = 16, className }) => h('svg', {
	    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, className: cls('mfc-icon', className),
	  }, h('path', { d: ICONS[name] ?? name }))
	  /** kind：primary 主要的那个，line 普通，quiet 不起眼的，danger 收不回来的 */
	  const Button = ({ kind = 'line', size, icon, busy, disabled, href, className, children, ...rest }) => h(href ? 'a' : 'button', {
	    ...href ? { href, target: '_blank', rel: 'noreferrer' } : { type: 'button', disabled: disabled || busy }, ...rest,
	    className: cls('mfc-btn', 'mfc-btn-' + kind, size === 'sm' && 'mfc-btn-sm', className),
	  }, icon && h(Icon, { name: icon, size: 14 }), children)
	  const Switch = ({ on, onChange, label, disabled }) => h('button', {
	    type: 'button', role: 'switch', className: 'mfc-switch', 'aria-checked': Boolean(on), 'aria-label': label, disabled, 'data-dsh-adapt': 'off', onClick: () => onChange(!on),
	  }, h('span'))
	  /** tone：good 好着，warn 要留意，bad 坏了，live 正在播，不写就是灰的 */
	  const Tag = ({ tone, children }) => h('span', { className: 'mfc-tag', 'data-tone': tone }, children)
	  const Dot = ({ tone, children, ...rest }) => h('span', { ...rest, className: 'mfc-dot', 'data-tone': tone }, children)
	  /** 一组：小标题在外面，卡片里一行一项 */
	  const Group = ({ title, note, action, plain, children, ...rest }) => h('section', { ...rest, className: 'mfc-group' },
	    (title || action) && h('div', { className: 'mfc-group-head' }, h('div', null, title && h('h2', null, title), note && h('p', null, note)), action),
	    plain ? children : h('div', { className: 'mfc-card' }, children))
	  /** 一行：左边说是什么，右边是控件。stack 的控件放到下面占满一行 */
	  const Row = ({ title, note, stack, icon, children, ...rest }) => h('div', { ...rest, className: cls('mfc-row', stack && 'mfc-row-stack') },
	    icon, (title || note) && h('div', { className: 'mfc-row-text' }, title && h('div', { className: 'mfc-row-title' }, title), note && h('div', { className: 'mfc-row-note' }, note)),
	    children && h('div', { className: 'mfc-row-end' }, children))
	  /** 一条要人看见的话 */
	  const Notice = ({ tone, title, action, children, ...rest }) => h('div', { role: tone === 'bad' ? 'alert' : 'note', ...rest, className: 'mfc-notice', 'data-tone': tone },
	    h(Icon, { name: tone === 'good' ? 'good' : 'warn' }), h('div', null, title && h('strong', null, title), children), action)
	  const Empty = ({ children }) => h('p', { className: 'mfc-empty' }, children)
	
	  // ---------------------------------------------------------------- 外壳
	  /** 一个插件的页面坏了，只坏它自己那一块 */
	  class Fence extends (React.Component ?? Object) {
	    constructor(props) { super(props); this.state = { error: undefined } }
	    static getDerivedStateFromError(error) { return { error } }
	    componentDidUpdate(old) { if (old.of !== this.props.of && this.state.error) this.setState({ error: undefined }) }
	    render() {
	      const { error } = this.state
	      return error ? h('div', { className: 'mfc-page' }, h(Notice, { tone: 'bad', title: '这一页画不出来。', action: h(Button, { size: 'sm', onClick: () => this.setState({ error: undefined }) }, '再试一次') }, String(error.message ?? error))) : this.props.children
	    }
	  }
	
	  const Badge = ({ n }) => n > 0 && h('span', { className: 'mfc-badge' }, n)
	  function Nav({ all, at, size, onSize }) {
	    const row = (key, { on, icon, title, tail, child, onClick }) => h('button', {
	      key, type: 'button', className: cls('mfc-nav-row', child && 'mfc-nav-child'), 'aria-current': on ? 'page' : undefined, onClick,
	    }, icon, h('span', { className: 'mfc-nav-title' }, title), tail)
	    const pages = s => s.pages.map(p => row(p.id, {
	      child: true, on: at.page === p, title: p.title, onClick: () => go(s.id, p.id),
	      tail: h(Badge, { n: sumOf(s).todo?.filter(t => t.page === p.id).length }),
	    }))
	    return h('nav', { className: 'mfc-nav', 'aria-label': NAME + '控制台' },
	      h('div', { className: 'mfc-nav-head', 'data-window-drag': true }, '控制台'),
	      h('div', { className: 'mfc-nav-list' },
	        all.length !== 1 && row('', { on: !at.section, icon: h(Icon, { name: 'home' }), title: '总览', onClick: () => go() }),
	        all.map(s => {
	          const sum = sumOf(s)
	          const [open, many, n] = [at.section === s, s.pages.length > 1, sum.todo?.length]
	          return h('div', { key: s.id, className: 'mfc-nav-group', 'data-open': open || undefined },
	            row(s.id, { on: open && !many, icon: h(Icon, { name: s.icon }), title: s.title, onClick: () => go(s.id, open ? at.page.id : undefined),
	              tail: n ? h(Badge, { n }) : sum.tone === 'live' ? h(Dot, { tone: 'live', title: sum.text }) : many && h(Icon, { name: 'chevron', size: 14, className: 'mfc-chevron' }) }),
	            open && many && h('div', { className: 'mfc-nav-children' }, pages(s)))
	        })),
	      // 窄的时候几页排成第二条，不塞在第一条中间
	      at.section?.pages.length > 1 && h('div', { className: 'mfc-nav-list mfc-nav-sub' }, pages(at.section)),
	      // 用户 m01181：让用户自己选界面大小，不按窗口宽度猜。
	      h('div', { className: 'mfc-nav-size' },
	        h('span', { className: 'mfc-nav-size-label' }, '界面大小'),
	        h('div', { className: 'mfc-seg', role: 'group', 'aria-label': '界面大小' },
	          SIZES.map(([id, label]) => h('button', {
	            key: id, type: 'button', className: cls('mfc-seg-btn', size === id && 'on'),
	            'aria-pressed': size === id, onClick: () => onSize?.(id),
	          }, label)))))
	  }
	
	  /** 总览上的一张卡：名字、现在怎样、几样要紧的数、能直接点的按钮 */
	  function Card({ section }) {
	    const [error, setError] = useState('')
	    const [busy, setBusy] = useState(false)
	    const { tone, text, facts = [], acts = [] } = sumOf(section)
	    const act = run => async () => {
	      setBusy(true); setError('')
	      try { await run() } catch (err) { setError(err.message) }
	      setBusy(false)
	    }
	    return h('section', { className: 'mfc-card mfc-tile', 'aria-label': section.title },
	      h('button', { type: 'button', className: 'mfc-tile-head', onClick: () => go(section.id) },
	        h('span', { className: 'mfc-tile-icon' }, h(Icon, { name: section.icon, size: 18 })),
	        h('span', { className: 'mfc-tile-name' }, h('strong', null, section.title), h(Dot, { tone }, text ?? (section.feed ? '正在读取…' : '装好了'))),
	        h(Icon, { name: 'chevron', className: 'mfc-chevron' })),
	      facts.length > 0 && h('dl', { className: 'mfc-facts' }, facts.map(([k, v]) => h('div', { key: k }, h('dt', null, k), h('dd', null, v)))),
	      error && h('p', { role: 'alert', className: 'mfc-bad' }, error),
	      acts.length > 0 && h('div', { className: 'mfc-tile-acts' }, acts.map(a => h(Button, { key: a.text, size: 'sm', kind: a.kind, icon: a.icon, busy, onClick: act(a.run) }, a.text))))
	  }
	  function Overview({ all }) {
	    const todo = all.flatMap(s => (sumOf(s).todo ?? []).map((t, i) => ({ ...t, s, key: s.id + i })))
	    return h('div', { className: 'mfc-page' },
	      h('header', { className: 'mfc-page-head', 'data-window-drag': true }, h('div', null, h('h1', null, '总览'), h('p', null, '装了的插件都在这儿。点一张卡片进去看和改。'))),
	      todo.length > 0 && h(Group, { title: '等你看一眼' }, todo.map(t => h('button', { key: t.key, type: 'button', className: 'mfc-row mfc-todo', onClick: () => go(t.s.id, t.page) },
	        h(Icon, { name: t.s.icon, size: 18 }), h('span', { className: 'mfc-row-text' }, h('span', { className: 'mfc-row-title' }, t.text), h('span', { className: 'mfc-row-note' }, t.s.title)), h(Icon, { name: 'chevron', className: 'mfc-chevron' })))),
	      h('div', { className: 'mfc-tiles' }, all.map(s => h(Card, { key: s.id, section: s }))))
	  }
	
	  function Console() {
	    const all = useAll(5000)
	    const at = where()
	    const { section, page, query } = at
	    const [size, setSize] = useState(savedSize)
	    const pickSize = next => {
	      setSize(next)
	      try { localStorage.setItem(SIZE_KEY, next) } catch { /* 存不了就这一次生效 */ }
	    }
	    const box = useRef(null)
	    useEffect(() => { if (box.current) box.current.scrollTop = 0 }, [section?.id, page?.id])
	    // 窄的时候左边那列变成上面一条：正看着的那一项要露出来
	    const nav = useRef(null)
	    useEffect(() => { for (const el of nav.current?.querySelectorAll('[aria-current]') ?? []) el.scrollIntoView?.({ block: 'nearest', inline: 'center' }) }, [section?.id, page?.id])
	    const body = !section ? h(Overview, { all }) : h(Fence, { of: section.key + page.id },
	      // 同一个插件的几页是同一个组件，换页时它记着的东西不丢
	      page.bare ? h(section.view, { key: section.key, page: page.id, query, go }) : h('div', { className: cls('mfc-page', page.wide && 'mfc-page-wide') },
	        page.heading !== '' && h('header', { className: 'mfc-page-head', 'data-window-drag': true }, h('div', null, h('h1', null, page.heading ?? page.title), page.lead && h('p', null, page.lead))),
	        h(section.view, { key: section.key, page: page.id, query, go })))
	    return h('div', { className: 'mfc', 'data-size': size, ref: nav }, h('div', { className: 'mfc-body' }, h(Nav, { all, at, size, onSize: pickSize }), h('div', { className: cls('mfc-main', page?.bare && 'mfc-main-bare'), ref: box }, body)))
	  }
	
	  // 鱼画得扁，放大一点才和别的图标一样重；多出来的往外让，字还和别的行对齐
	  const Glyph = ({ size = 16 }) => h('span', { style: { display: 'flex', margin: -1 } }, h(Icon, { name: 'fish', size: size + 2 }))
	  /** 侧栏那一行末尾：有几件事等你，或者正在播 */
	  function Trailing() {
	    const sums = useAll(60_000).map(sumOf)
	    const n = sums.reduce((all, s) => all + (s.todo?.length ?? 0), 0)
	    return n ? h('span', { className: 'mfc-badge', title: `${n} 件事等你看一眼` }, n) : sums.some(s => s.tone === 'live') ? h(Dot, { tone: 'live', title: '直播中' }) : null
	  }
	
	  const CSS = `
	.mfc,.mfc-badge,.mfc-dot,.mfc-pointer{
	  --ink:var(--dsw-alias-label-primary,#16181d);--soft:var(--dsw-alias-label-secondary,#4d5360);--dim:var(--dsw-alias-label-tertiary,#7b8190);
	  --line:var(--dsw-alias-border-l2,rgba(128,128,128,.2));--edge:var(--dsw-alias-border-l3,rgba(128,128,128,.24));--stroke:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(128,128,128,.3)));
	  --card:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent));--base:var(--dsw-alias-bg-base,transparent);--module:var(--dsw-alias-bg-module-platform,rgba(128,128,128,.1));
	  --hover:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));--press:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,.18));
	  --fill:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#16181d));--fill-hover:var(--dsw-alias-button-primary-hover,var(--fill));--on-fill:var(--dsw-alias-label-primary-foreground,#fff);
	  --blue:var(--dsw-alias-state-business-primary,#4176e6);--good:var(--dsw-alias-state-success-primary,#21a366);--warn:var(--dsw-alias-state-warn-primary,#c98500);--bad:var(--dsw-alias-state-error-primary,#d93a34);
	  --r-sm:var(--dsw-radius-sm,8px);--r-md:var(--dsw-radius-md,10px);--r-lg:var(--dsw-radius-lg,14px);--r-xl:var(--dsw-radius-xl,16px);
	}
	.mfc{--mfc-k:1;container:mfc / inline-size;width:100%;height:100%}
	.mfc[data-size=compact]{--mfc-k:.9}
	.mfc[data-size=large]{--mfc-k:1.12}
	.mfc-body{display:grid;grid-template-columns:calc(228px * var(--mfc-k)) minmax(0,1fr);width:100%;height:100%;min-height:0;overflow:hidden;color:var(--ink);background:var(--base);font-size:calc(14px * var(--mfc-k));line-height:calc(22px * var(--mfc-k));text-align:start;overflow-wrap:anywhere}
	.mfc *,.mfc-pointer *{box-sizing:border-box}
	.mfc :is(h1,h2,h3,p,dl,dd,ul,ol){margin:0;padding:0}
	.mfc :is(button,input,select,textarea){font:inherit;color:inherit}
	.mfc-icon{flex:none;display:block}
	.mfc :is(button,a,input,select,textarea,summary):focus-visible,.mfc-pointer :focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--blue));outline-offset:2px}
	.mfc-nav{display:flex;flex-direction:column;min-width:0;min-height:0;border-inline-end:.5px solid var(--edge)}
	.mfc-nav-head{flex:none;padding:calc(14px * var(--mfc-k)) 16px calc(10px * var(--mfc-k));font-size:calc(16px * var(--mfc-k));line-height:calc(24px * var(--mfc-k));font-weight:500}
	[data-platform=darwin] [data-sidebar-collapsed] .mfc-nav-head{padding-top:calc(14px + var(--dsh-frame-top-clearance,0px))}
	.mfc-nav-list{flex:1;min-height:0;overflow-y:auto;padding:calc(4px * var(--mfc-k)) 10px calc(24px * var(--mfc-k));display:flex;flex-direction:column;gap:calc(2px * var(--mfc-k))}
	.mfc-nav-group,.mfc-nav-children{display:flex;flex-direction:column;gap:calc(2px * var(--mfc-k))}
	.mfc-nav-children{padding-bottom:6px}
	.mfc .mfc-nav-sub{display:none}
	.mfc-nav-row{display:flex;align-items:center;gap:8px;width:100%;min-height:calc(36px * var(--mfc-k));padding:calc(5px * var(--mfc-k)) 8px;border:0;border-radius:var(--r-md);background:transparent;text-align:start;cursor:pointer}
	.mfc .mfc-nav-row{font-size:calc(14px * var(--mfc-k));line-height:calc(22px * var(--mfc-k));color:var(--ink)}
	.mfc .mfc-nav-child{min-height:calc(32px * var(--mfc-k));padding-inline-start:32px;font-size:calc(13px * var(--mfc-k));line-height:calc(20px * var(--mfc-k));color:var(--soft)}
	.mfc-nav-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
	.mfc .mfc-nav-row[aria-current]{background:var(--hover);color:var(--ink)}
	.mfc-chevron{color:var(--dim);transition:transform .15s}
	.mfc-nav-group[data-open] .mfc-chevron{transform:rotate(90deg)}
	.mfc-nav-size{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:calc(10px * var(--mfc-k)) 16px calc(12px * var(--mfc-k));border-top:.5px solid var(--edge);font-size:calc(12px * var(--mfc-k));line-height:calc(18px * var(--mfc-k));color:var(--dim)}
	.mfc-seg{display:inline-flex;gap:2px;padding:2px;border-radius:var(--r-md);background:var(--module)}
	.mfc-seg-btn{height:calc(24px * var(--mfc-k));padding:0 8px;border:0;border-radius:var(--r-sm);background:transparent;cursor:pointer}
	.mfc .mfc-seg-btn{font-size:calc(12px * var(--mfc-k));line-height:calc(18px * var(--mfc-k));color:var(--soft)}
	.mfc .mfc-seg-btn.on{background:var(--dsw-alias-bg-layer-1,var(--base));color:var(--ink);box-shadow:0 0 0 .5px var(--stroke)}
	.mfc-main{min-width:0;min-height:0;overflow:auto;scrollbar-gutter:stable}
	.mfc-main-bare{overflow:hidden;scrollbar-gutter:auto}
	.mfc-page{display:flex;flex-direction:column;gap:calc(28px * var(--mfc-k));min-height:100%;max-width:calc(820px + 2*clamp(24px,4vw,48px));margin:0 auto;padding:0 clamp(24px,4vw,48px) calc(48px * var(--mfc-k))}
	.mfc-page-wide{max-width:calc(1080px + 2*clamp(24px,4vw,48px))}
	.mfc-page-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap;padding-top:calc(28px * var(--mfc-k));margin-bottom:-4px}
	.mfc-page>:first-child:not(.mfc-page-head){margin-top:calc(28px * var(--mfc-k))}
	.mfc-page-head h1{font-size:calc(20px * var(--mfc-k));line-height:calc(28px * var(--mfc-k));font-weight:500}
	.mfc-page-head p{margin-top:4px;font-size:calc(13px * var(--mfc-k));line-height:calc(20px * var(--mfc-k));color:var(--dim)}
	.mfc-group{display:flex;flex-direction:column;gap:calc(10px * var(--mfc-k));min-width:0}
	.mfc-group-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px}
	.mfc-group-head h2{font-size:calc(13px * var(--mfc-k));line-height:calc(22px * var(--mfc-k));font-weight:500}
	.mfc-group-head p{font-size:calc(12px * var(--mfc-k));line-height:calc(18px * var(--mfc-k));color:var(--dim)}
	.mfc-card{min-width:0;padding:0 16px;border:.5px solid var(--stroke);border-radius:var(--r-xl);background:var(--card)}
	.mfc-row{display:flex;align-items:center;gap:calc(16px * var(--mfc-k));padding:calc(16px * var(--mfc-k)) 0;min-width:0}
	.mfc-row+.mfc-row{border-top:.5px solid var(--line)}
	.mfc-row-stack{flex-direction:column;align-items:stretch;gap:calc(12px * var(--mfc-k))}
	.mfc-row-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:calc(2px * var(--mfc-k))}
	.mfc-row-stack>.mfc-row-text{flex:none}
	.mfc-row-note{font-size:calc(12px * var(--mfc-k));line-height:calc(18px * var(--mfc-k));color:var(--dim)}
	.mfc-row-end{flex:none;display:flex;align-items:center;justify-content:flex-end;gap:calc(8px * var(--mfc-k));max-width:100%}
	.mfc-row-stack>.mfc-row-end{justify-content:flex-start;flex-wrap:wrap}
	.mfc-btn{display:inline-flex;align-items:center;justify-content:center;gap:calc(6px * var(--mfc-k));flex:none;height:calc(32px * var(--mfc-k));padding:0 calc(12px * var(--mfc-k));border:.5px solid transparent;border-radius:var(--r-md);background:transparent;text-decoration:none;white-space:nowrap;cursor:pointer}
	.mfc .mfc-btn,.mfc-pointer .mfc-btn{font-size:calc(13px * var(--mfc-k));line-height:calc(20px * var(--mfc-k));color:var(--ink)}
	.mfc-btn-sm{height:calc(28px * var(--mfc-k));padding:0 calc(10px * var(--mfc-k));border-radius:var(--r-sm)}
	.mfc .mfc-btn-sm{font-size:calc(12px * var(--mfc-k));line-height:calc(18px * var(--mfc-k))}
	.mfc-btn-line{border-color:var(--edge)}
	.mfc-btn-primary,.mfc-pointer .mfc-btn-primary{background:var(--fill)}
	.mfc .mfc-btn-primary,.mfc-pointer .mfc-btn-primary{color:var(--on-fill)}
	.mfc .mfc-btn-quiet{color:var(--soft)}
	.mfc-btn-danger{border-color:var(--edge)}
	.mfc .mfc-btn-danger{color:var(--bad)}
	.mfc-btn:disabled{opacity:.4;cursor:default}
	.mfc-switch{position:relative;flex:none;width:36px;height:20px;padding:2px;border:0;border-radius:999px;corner-shape:round;background:var(--edge);cursor:pointer}
	.mfc-switch>span{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-switch-thumb,#fff);transition:transform .12s ease}
	.mfc-switch[aria-checked=true]{background:var(--fill)}
	.mfc-switch[aria-checked=true]>span{transform:translateX(16px);background:var(--on-fill)}
	.mfc-switch:disabled{opacity:.5;cursor:default}
	.mfc-input,.mfc-select{height:calc(32px * var(--mfc-k));min-width:0;padding:0 calc(10px * var(--mfc-k));border:.5px solid var(--stroke);border-radius:var(--r-md);background:transparent;outline:none}
	.mfc .mfc-input,.mfc .mfc-select{font-size:calc(13px * var(--mfc-k));line-height:calc(20px * var(--mfc-k))}
	.mfc-input::placeholder{color:var(--dim)}
	.mfc-form{display:flex;gap:8px;width:100%}
	.mfc-form>.mfc-input{flex:1}
	.mfc-tag{display:inline-flex;align-items:center;flex:none;padding:1px 8px;border-radius:999px;corner-shape:round;font-size:calc(11px * var(--mfc-k));line-height:calc(17px * var(--mfc-k));font-weight:500;white-space:nowrap;background:var(--module);color:var(--soft)}
	.mfc-tag[data-tone=good]{background:color-mix(in srgb,var(--good) 10%,transparent);color:var(--good)}
	.mfc-tag[data-tone=warn]{background:color-mix(in srgb,var(--warn) 12%,transparent);color:var(--warn)}
	.mfc-tag:is([data-tone=bad],[data-tone=live]){background:color-mix(in srgb,var(--bad) 10%,transparent);color:var(--bad)}
	.mfc-dot{display:inline-flex;align-items:center;gap:6px;min-width:0;font-size:calc(12px * var(--mfc-k));line-height:calc(18px * var(--mfc-k));color:var(--dim)}
	.mfc-dot::before{content:'';flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-state-idle-primary,#a5a9b2)}
	.mfc-dot[data-tone=good]::before{background:var(--good)}
	.mfc-dot[data-tone=warn]::before{background:var(--warn)}
	.mfc-dot:is([data-tone=bad],[data-tone=live])::before{background:var(--bad)}
	.mfc-badge{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;flex:none;min-width:calc(16px * var(--mfc-k));height:calc(16px * var(--mfc-k));padding:0 5px;border-radius:999px;corner-shape:round;background:var(--blue);color:#fff;font-size:calc(10.5px * var(--mfc-k));line-height:calc(16px * var(--mfc-k));font-variant-numeric:tabular-nums}
	.mfc-notice{display:flex;align-items:flex-start;gap:calc(10px * var(--mfc-k));padding:calc(12px * var(--mfc-k)) calc(16px * var(--mfc-k));border-radius:var(--r-lg);background:var(--module);font-size:calc(13px * var(--mfc-k));line-height:calc(20px * var(--mfc-k));white-space:pre-line}
	.mfc-notice>.mfc-icon{margin-top:2px;color:var(--soft)}
	.mfc-notice>div{flex:1;min-width:0}
	.mfc-notice strong{display:block;font-weight:500}
	.mfc-notice[data-tone=warn]{background:color-mix(in srgb,var(--warn) 10%,transparent)}
	.mfc-notice[data-tone=warn]>.mfc-icon{color:var(--warn)}
	.mfc-notice[data-tone=bad]{background:color-mix(in srgb,var(--bad) 8%,transparent)}
	.mfc-notice[data-tone=bad]>.mfc-icon,.mfc-bad{color:var(--bad)}
	.mfc-notice[data-tone=good]>.mfc-icon{color:var(--good)}
	.mfc-notice code,.mfc-code{font-family:ui-monospace,Consolas,"SF Mono",monospace;font-size:12px}
	.mfc .mfc-bad{font-size:12px;line-height:18px}
	.mfc .mfc-empty{padding:calc(28px * var(--mfc-k)) 0;text-align:center;font-size:calc(13px * var(--mfc-k));color:var(--dim)}
	.mfc-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr));gap:12px}
	.mfc-tile{display:flex;flex-direction:column;gap:12px;padding:0 16px 16px}
	.mfc-tile-head{display:flex;align-items:center;gap:12px;width:calc(100% + 32px);margin:0 -16px -12px;padding:16px;border:0;border-radius:var(--r-xl);background:transparent;text-align:start;cursor:pointer}
	.mfc-tile-icon{display:grid;place-items:center;flex:none;width:36px;height:36px;border-radius:var(--r-md);background:var(--module)}
	.mfc-tile-name{flex:1;min-width:0;display:flex;flex-direction:column}
	.mfc-tile-name strong{font-weight:500}
	.mfc-facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(84px,1fr));gap:8px 16px}
	.mfc-facts dt{font-size:12px;line-height:18px;color:var(--dim)}
	.mfc-facts dd{font-size:14px;line-height:22px;font-variant-numeric:tabular-nums}
	.mfc-tile-acts{display:flex;flex-wrap:wrap;gap:calc(8px * var(--mfc-k));margin-top:auto}
	.mfc-todo{width:100%;border:0;background:transparent;text-align:start;cursor:pointer}
	.mfc-todo>.mfc-icon:first-child{color:var(--soft)}
	.mfc-pointer{display:flex;align-items:center;gap:16px;padding:calc(12px * var(--mfc-k)) calc(16px * var(--mfc-k));border:.5px solid var(--stroke);border-radius:var(--r-xl);color:var(--ink);font-size:calc(14px * var(--mfc-k));line-height:calc(22px * var(--mfc-k))}
	.mfc-pointer>span{flex:1}
	.mfc-steps{display:flex;flex-direction:column}
	@media (hover:hover){
	  .mfc-nav-row:hover,.mfc-tile-head:hover,.mfc-btn:not(:disabled,.mfc-btn-primary):hover,.mfc-seg-btn:hover{background:var(--hover)}
	  .mfc-btn-danger:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover-danger,var(--hover))}
	  .mfc-btn-primary:not(:disabled):hover{background:var(--fill-hover)}
	  .mfc-todo:hover .mfc-row-title{text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:.5px}
	}
	@media (pointer:coarse){.mfc .mfc-input,.mfc .mfc-select{font-size:16px}.mfc-nav-row{min-height:44px}}
	@media (prefers-reduced-motion:reduce){.mfc-switch>span,.mfc-chevron{transition:none}}
	/* 窄的时候（手机、右边又开着一栏）：左边那列变成上面两条能横着滑的标签 */
	@container mfc (max-width:719px){
	  .mfc-body{grid-template:auto minmax(0,1fr) / minmax(0,1fr)}
	  .mfc-nav{border-inline-end:0;border-bottom:.5px solid var(--edge)}
	  .mfc-nav-head{display:none}
	  .mfc-nav-list{flex-direction:row;overflow:auto hidden;padding:10px 16px;gap:4px;scrollbar-width:none}
	  [data-platform=darwin] .mfc-nav-list:not(.mfc-nav-sub){padding-inline-start:max(16px,calc(var(--dsh-frame-leading-clearance,0px) + 8px))}
	  .mfc-nav-group{display:contents}
	  .mfc-nav-row{width:auto;flex:none;min-height:32px}
	  .mfc-nav-group[data-open]>.mfc-nav-row{background:var(--hover)}
	  .mfc-nav-row .mfc-chevron{display:none}
	  .mfc-nav-children{display:none}
	  .mfc .mfc-nav-sub{display:flex;padding-block:0 10px}
	  .mfc .mfc-nav-child{padding-inline-start:8px;min-height:28px}
	  .mfc .mfc-nav-size{justify-content:flex-end;padding:0 16px 10px;border-top:0}
	  .mfc-nav-size-label{display:none}
	  .mfc-page{padding-inline:20px;gap:calc(24px * var(--mfc-k))}
	  .mfc-page-head{padding-top:calc(20px * var(--mfc-k))}
	}
	`
	  /** 样式只放一份。几个插件带的外壳不一样新时，留最新的那份 */
	  function paint() {
	    const { document } = globalThis
	    if (!document?.head) return // 测试里没有网页
	    const tag = document.head.querySelector('style[data-mochi-fish-console]')
	    if (Number(tag?.dataset.mochiFishConsole) >= REV) return
	    const next = document.createElement('style')
	    next.dataset.mochiFishConsole = REV
	    next.textContent = CSS
	    tag ? tag.replaceWith(next) : document.head.append(next)
	  }
	
	  // ---------------------------------------------------------------- 接进来
	  /** 同一版外壳里谁先谁后，按包名算出一个小数，几个插件不会撞上 */
	  const lot = pkg => { let n = 7; for (const c of pkg) n = (n * 31 + c.codePointAt(0)) % 1_000_003; return n / 1_000_003 }
	  /** 从别的地方过来：打开控制台，停在某个插件的某一页 */
	  const open = (ctx, section, page) => { go(section, page); ctx.get?.('layout')?.selectPanel(ID) }
	
	  /** dsh-fish 1.4.6 和更早的只把页面登记在「设置」里：也收进来，不让用户两头找。它升上来以后会自己接，这里就让开 */
	  function adopt(slots) {
	    const sync = () => {
	      const [old, now] = [slots.entries('settings.section').find(e => e.options.id === 'fish'), hub.sections.get('fish')]
	      if (now && !now.adopted || old?.component === now?.view) return
	      old ? hub.sections.set('fish', { id: 'fish', title: '大肥鱼', icon: 'fish', order: 10, pages: [{ id: 'all', title: '大肥鱼', heading: '' }], view: old.component, key: 'fish:' + Math.random().toString(36).slice(2), adopted: true }) : hub.sections.delete('fish')
	      tell()
	    }
	    sync()
	    return slots.subscribe('settings.section', sync)
	  }
	
	  /**
	   * 把一个插件接进控制台。
	   * section：id、pkg（包名）、title、icon（ICONS 里的名字，或 24 格里的一条线）、order（小的在前）、
	   * pages（[{ id, title, heading, lead, wide, bare }]，bare 的那页自己画满整块，heading 写成空的就不画标题）、view（组件，收 page、query、go），
	   * feed 和 sum 可以不给：sum(读到的) 返回 { tone, text, todo: [{ text, page }], facts: [[名, 值]], acts: [{ text, run, kind, icon }] }。
	   * every：读一次比较费的，写上最快多久读一次（毫秒）。
	   */
	  /**
	   * 先把页面放进共享册子：别的插件的控制台外壳已经挂上时，不点本插件的按钮也能看见这一节。
	   * 本插件自己的侧栏入口仍由 join 负责登记。
	   */
	  function share(ctx, section) {
	    const mine = { order: 50, icon: 'plug', ...section, key: section.id + ':' + Math.random().toString(36).slice(2) }
	    ctx.effect(() => {
	      paint()
	      hub.sections.set(mine.id, mine)
	      tell()
	      return () => { if (hub.sections.get(mine.id) === mine) { hub.sections.delete(mine.id); tell() } }
	    }, section.pkg + ': console section')
	    return mine
	  }
	
	  function attach(ctx, section, mine) {
	    const { slots } = ctx
	    const priority = -REV - lot(section.pkg)
	    if (slots.entries && slots.subscribe) ctx.effect(() => adopt(slots), section.pkg + ': console adopt')
	    const put = (options, component) => ctx.effect(() => slots.inject(options.name, () => slots.register(options, component), section.pkg + ': ' + options.name), section.pkg + ': ' + options.name)
	    put({ name: 'main', key: ID, priority }, Console)
	    put({ name: 'sidebar.panellist', id: ID, order: 12, label: () => NAME, priority }, Glyph)
	    put({ name: 'sidebar.panellist.trailing', id: ID, priority }, Trailing)
	    // DSH 的插件页里只留一个指路的，设置只有控制台这一处
	    put({ name: 'plugins.bundle.config', key: section.pkg }, () => h('div', { className: 'mfc-pointer' }, h('span', null, `设置和状态都在侧栏的「${NAME}」里。`), h(Button, { kind: 'primary', onClick: () => open(ctx, mine.id) }, '打开控制台')))
	  }
	
	  function join(ctx, section) {
	    const mine = share(ctx, section)
	    attach(ctx, section, mine)
	    return mine
	  }
	
	  return { REV, share, attach, join, go, open, feed, useFeed, h, cls, Icon, Button, Switch, Tag, Dot, Group, Row, Notice, Empty }
	}
	// ---- 控制台外壳完 ----

	/* React（由 loader 注入，不是依赖）                                    */
	/* ------------------------------------------------------------------ */
	let api = null;
	function provideClientReact(value) {
		if (typeof value !== "object" || value === null) {
			throw new Error("client: the loader did not hand over a react module");
		}
		api = value;
	}
	function reactApi() {
		if (api === null) throw new Error("client: react used before clientFactory ran");
		return api;
	}
	const h = (type, props, ...children) => reactApi().createElement(type, props, ...children);
	const useState = (initial) => reactApi().useState(initial);
	const useEffect = (effect, deps) => reactApi().useEffect(effect, deps);
	const useCallback = (callback, deps) => reactApi().useCallback(callback, deps);
	const useRef = (initial) => reactApi().useRef(initial);

	/* ------------------------------------------------------------------ */
	/* 字段标签（缺省回退键名）                                              */
	/* ------------------------------------------------------------------ */
	const LABELS = {
		"features.recallEnabled": "检索工具",
		"features.collectEnabled": "自动采集",
		"features.audienceGateEnabled": "受众门",
		"features.thinkingColdEnabled": "思考冷存",
		"features.toolTraceEnabled": "工具痕迹",
		"features.entitiesEnabled": "实体抽取",
		"features.clusterEnabled": "重复归簇",
		"features.trivialFilterEnabled": "短应答剔除",
		"features.bridgeUnwrapEnabled": "群聊剥壳",
		"features.entityBoostEnabled": "实体加分",
		"features.recallBoostEnabled": "回声抬权",
		"features.identityBoostEnabled": "身份权重",
		"features.coverageDemoteEnabled": "覆盖率降权",
		"features.phraseBoostEnabled": "整段加分",
		"features.dropCoveredSingleEnabled": "覆盖单字去重",
		"features.tagStopwordFloorEnabled": "首句泛词剔除",
		"features.tagMultiCharOnlyEnabled": "首句只认双字",
		"features.markersEnabled": "行内标记",
		"features.evidenceTagEnabled": "证据标注",
		"features.toolTraceLineEnabled": "工具痕迹行",
		"features.latencyLineEnabled": "耗时行",
		"features.usageLogEnabled": "动作记账",
		"features.usageExportEnabled": "标定导词项",

		"budget.resultLimit": "默认返回条数",
		"budget.resultLimitMax": "条数硬顶",
		"budget.listClip": "list 摘录字数",
		"budget.findClip": "find 摘录字数",
		"budget.refClip": "state 摘录字数",
		"budget.readClip": "read 摘录字数",
		"budget.readPerTurn": "read 每轮条数",
		"budget.aroundMin": "read 方向下限",
		"budget.aroundMax": "read 方向上限",
		"budget.list": "list 预算字符",
		"budget.find": "find 预算字符",
		"budget.read": "read 预算字符",
		"budget.state": "state 预算字符",
		"budget.windowMs": "窗口毫秒",
		"budget.windowMaxChars": "窗口累计字符",
		"relevance.minScore": "相关度门槛",
		"relevance.relaxFactor": "放宽轮系数",
		"relevance.phraseIdfFloor": "泛段 idf 下限",
		"relevance.coverageDemoteLambda": "覆盖率降权强度",

		"relevance.weakBand": "压线带倍率",
		"relevance.marginGap": "首末分差阈值",
		"relevance.coverageTagFloor": "来路标注下限",
		"relevance.fusion.trigram": "字符覆盖",
		"relevance.fusion.tag": "首句命中",
		"relevance.fusion.identity": "身份加权",
		"relevance.fusion.recall": "回声抬权",
		"relevance.fusion.entity": "实体命中",
		"relevance.fusion.phrase": "整段子串",
		"relevance.identity.owner": "主人",
		"relevance.identity.heard": "群内听过",
		"relevance.identity.model": "模型",
		"relevance.identity.auto": "自动采集",
		"relevance.identity.plugin": "插件",
		"relevance.identity.external": "外部转述",
		"relevance.identity.unknown": "未知",
		"relevance.bm25.k1": "BM25 k1",
		"relevance.bm25.b": "BM25 b",

		"custom.stopSingle": "停用单字",
		"custom.synonyms": "同义组",
		"custom.aliases": "别名组",
		"audience.whitelist": "白名单号",
		"audience.blacklist": "黑名单号",
	};

	function readPath(obj, path) {
		return path.split(".").reduce((node, seg) => (node === undefined || node === null ? undefined : node[seg]), obj);
	}

	/* ------------------------------------------------------------------ */
	/* 样式（只用真实存在的 --dsw-* token）                                   */
	/* ------------------------------------------------------------------ */
	const CONTROL_HEIGHT = 32;
	const S = {
		page: { flex: "1 1 auto", height: "100%", minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden", color: "var(--dsw-alias-label-primary)", fontSize: 14, lineHeight: "22px" },
		header: { flex: "none", display: "flex", alignItems: "flex-start", gap: 12, padding: "16px 0 12px" },
		titleBlock: { flex: 1, minHeight: 0 },
		title: { margin: 0, fontSize: 20, fontWeight: 600, lineHeight: "28px" },
		subtitle: { margin: "2px 0 0", fontSize: 13, color: "var(--dsw-alias-label-secondary)" },
		updated: { color: "var(--dsw-alias-label-secondary)", fontSize: 12, whiteSpace: "nowrap" },
		versionChip: { display: "inline-block", marginLeft: 8, padding: "0 7px", borderRadius: 999, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-2)", color: "var(--dsw-alias-label-secondary)", fontSize: 12, fontWeight: 400, lineHeight: "19px", verticalAlign: "middle", cursor: "help" },
		scroll: { flex: 1, minHeight: 0, overflowY: "auto", overflowX: "hidden" },
		content: { padding: "6px 0 56px" },

		noticeWarn: { display: "flex", alignItems: "flex-start", gap: 8, margin: "12px 0 0", padding: "10px 14px", borderRadius: "var(--dsw-radius-md, 8px)", fontSize: 13, lineHeight: "20px", border: "1px solid var(--dsw-alias-state-warn-primary)", background: "var(--dsw-alias-bg-layer-2)", color: "var(--dsw-alias-state-warn-label)" },

		sectionCard: { border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "var(--dsw-radius-lg, 12px)", background: "var(--dsw-alias-bg-layer-1)", overflow: "hidden", marginTop: 16 },
		sectionHead: { display: "flex", alignItems: "center", gap: 10, width: "100%", padding: "12px 16px", background: "none", border: "none", cursor: "pointer", textAlign: "left", font: "inherit", color: "inherit" },
		sectionHeadTitle: { flex: 1, minWidth: 0, fontSize: 15, fontWeight: 600 },
		sectionBody: { padding: "4px 16px 16px" },
		groupTitle: { margin: "14px 0 2px", fontSize: 12, fontWeight: 600, color: "var(--dsw-alias-label-secondary)", textTransform: "uppercase", letterSpacing: 0.4 },

		fieldGrid: { display: "grid", gridTemplateColumns: "minmax(110px, 190px) minmax(0, 1fr)", gap: "4px 20px", alignItems: "start", padding: "14px 0", borderTop: "1px solid var(--dsw-alias-border-l1)" },
		fieldGridFirst: { display: "grid", gridTemplateColumns: "minmax(110px, 190px) minmax(0, 1fr)", gap: "4px 20px", alignItems: "start", padding: "6px 0 14px" },
		fieldLabel: { fontSize: 13, fontWeight: 600, lineHeight: "20px", color: "var(--dsw-alias-label-primary)" },
		fieldHint: { marginTop: 3, fontSize: 12, lineHeight: "17px", color: "var(--dsw-alias-label-tertiary)" },
		fieldControl: { minWidth: 0 },
		fieldActions: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 8 },
		value: { fontSize: 13, lineHeight: "20px", overflowWrap: "anywhere", wordBreak: "break-word" },
		valueMuted: { fontSize: 13, lineHeight: "20px", color: "var(--dsw-alias-label-secondary)", overflowWrap: "anywhere", wordBreak: "break-word" },

		input: { width: "100%", minWidth: 0, height: CONTROL_HEIGHT, padding: "0 10px", borderRadius: "var(--dsw-radius-md, 8px)", border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-base)", color: "var(--dsw-alias-label-primary)", fontFamily: "inherit", fontSize: 13, outline: "none", transition: "border-color .12s ease" },
		inputFocus: { borderColor: "var(--dsw-alias-brand-primary)" },
		textarea: { width: "100%", minWidth: 0, minHeight: 64, padding: "8px 10px", borderRadius: "var(--dsw-radius-md, 8px)", border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-base)", color: "var(--dsw-alias-label-primary)", fontFamily: "var(--dsw-font-markdown-code-font-family, ui-monospace, monospace)", fontSize: 13, lineHeight: "20px", outline: "none", resize: "vertical" },

		switchTrack: { boxSizing: "border-box", position: "relative", flex: "0 0 auto", width: 36, height: 20, padding: 2, border: 0, borderRadius: 999, cursor: "pointer", transition: "background .12s ease" },
		switchTrackOn: { background: "var(--dsw-alias-brand-primary)" },
		switchTrackOff: { background: "var(--dsw-alias-border-l3)" },
		switchThumb: { display: "block", width: 16, height: 16, borderRadius: "50%", background: "var(--dsw-alias-label-primary-foreground)", transition: "transform .12s ease, background .12s ease" },
		switchThumbOn: { transform: "translateX(16px)" },
		switchThumbOff: { background: "var(--dsw-alias-switch-thumb)" },
		switchTextOn: { fontSize: 13, color: "var(--dsw-alias-label-primary)" },
		switchTextOff: { fontSize: 13, color: "var(--dsw-alias-label-tertiary)" },

		dirty: { fontSize: 12, color: "var(--dsw-alias-state-warn-label)", whiteSpace: "nowrap" },
		saved: { fontSize: 12, color: "var(--dsw-alias-state-success-primary)", whiteSpace: "nowrap" },
		error: { fontSize: 12, color: "var(--dsw-alias-state-error-primary)", overflowWrap: "anywhere" },
		toolChip: { display: "inline-block", margin: "0 6px 6px 0", padding: "0 8px", borderRadius: 999, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-2)", fontFamily: "var(--dsw-font-markdown-code-font-family, ui-monospace, monospace)", fontSize: 12, lineHeight: "20px" },
		chip: { display: "inline-block", margin: "0 6px 6px 0", padding: "0 8px", borderRadius: 999, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-2)", fontSize: 12, lineHeight: "20px", color: "var(--dsw-alias-label-secondary)" },

		benchCard: { marginTop: 12, padding: "14px 16px", borderRadius: "var(--dsw-radius-md, 8px)", border: "1px solid var(--dsw-alias-border-l1)", background: "var(--dsw-alias-bg-base)" },
		benchQuery: { margin: "4px 0 0", fontSize: 16, lineHeight: "24px", fontWeight: 600, whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
		benchQuote: { margin: "6px 0 0", padding: "10px 12px", borderLeft: "3px solid var(--dsw-alias-border-l3)", background: "var(--dsw-alias-bg-layer-2)", fontSize: 13, lineHeight: "21px", whiteSpace: "pre-wrap", overflowWrap: "anywhere", borderRadius: 4 },
		benchMeta: { marginTop: 8, fontSize: 12, lineHeight: "19px", color: "var(--dsw-alias-label-secondary)", overflowWrap: "anywhere" },
		benchProgress: { marginTop: 8, fontSize: 13, lineHeight: "20px", color: "var(--dsw-alias-label-primary)" },
	};

	/* ------------------------------------------------------------------ */
	/* 小组件                                                              */
	/* ------------------------------------------------------------------ */
	function Button({ variant = "secondary", disabled, onClick, children, title, label }) {
		const base = variant === "primary" ? S.buttonPrimary : variant === "ghost" ? S.buttonGhost : S.button;
		const off = disabled === true;
		return h("button", {
			type: "button",
			style: off ? { ...base, opacity: 0.45, cursor: "default" } : base,
			disabled: off,
			title,
			"aria-label": label,
			onClick: off ? undefined : onClick,
		}, children);
	}

	function SectionCard({ title, open, onToggle, children, tt }) {
		return h("div", { style: S.sectionCard },
			h("button", { type: "button", style: S.sectionHead, "aria-expanded": open, "aria-label": title, onClick: onToggle },
				h("span", { style: S.sectionHeadTitle }, title),
				h("svg", { viewBox: "0 0 16 16", width: 14, height: 14, fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", style: { transition: "transform .15s ease", transform: open ? "rotate(180deg)" : "none" } },
					h("path", { d: "M4 6l4 4 4-4" }))
			),
			open ? h("div", { style: S.sectionBody }, children) : null
		);
	}

	function StatusRow({ label, value, first, children }) {
		return h("div", { style: first ? S.fieldGridFirst : S.fieldGrid },
			h("div", { style: S.fieldLabel }, label),
			h("div", { style: S.fieldControl }, children !== undefined ? children : h("div", { style: S.valueMuted }, value))
		);
	}

	/** 布尔开关：切换即提交。 */
	function BoolField({ name, label, hint, value, disabled, tt }) {
		const [busy, setBusy] = useState(false);
		const [error, setError] = useState(null);
		const [notice, setNotice] = useState(null);
		const on = value === true;
		const locked = busy === true || disabled === true;
		const toggle = useCallback(async (next) => {
			if (busy) return;
			setBusy(true); setError(null); setNotice(null);
			try {
				const body = await postJsonOrThrow(SETTINGS_PATH, { path: name, value: next });
				broadcastSettingsSaved(body);
				setNotice({ message: tt("action.saved") });
				setTimeout(() => setNotice(null), 2200);
			} catch (reason) {
				setError(tt("action.saveError").replace("{error}", reason instanceof Error ? reason.message : String(reason)));
			} finally { setBusy(false); }
		}, [name, busy, tt]);
		return h("div", { style: S.fieldGrid },
			h("div", null,
				h("div", { style: S.fieldLabel }, label),
				hint ? h("div", { style: S.fieldHint }, hint) : null
			),
			h("div", { style: S.fieldControl },
				h("div", { style: S.fieldActions },
					h("button", { type: "button", role: "switch", "aria-checked": on, "aria-label": label, disabled: locked, style: { ...S.switchTrack, ...(on ? S.switchTrackOn : S.switchTrackOff), ...(locked ? { opacity: 0.45, cursor: "default" } : null) }, onClick: () => toggle(!on) },
						h("span", { style: { ...S.switchThumb, ...(on ? S.switchThumbOn : S.switchThumbOff) } })),
					h("span", { style: on ? S.switchTextOn : S.switchTextOff }, tt(on ? "switch.on" : "switch.off")),
					busy ? h("span", { style: S.saved }, tt("action.saving")) : null,
					notice ? h("span", { style: S.saved }, notice.message) : null
				),
				error ? h("div", { style: { ...S.error, marginTop: 6 }, role: "alert" }, error) : null
			)
		);
	}

	/** 数值字段：草稿 + 保存 / 恢复默认；空草稿提交 null 回落部署默认。 */
	function NumberField({ name, label, hint, value, disabled, tt }) {
		const asText = (v) => (v === undefined || v === null ? "" : String(v));
		const [draft, setDraft] = useState(asText(value));
		const [busy, setBusy] = useState(false);
		const [error, setError] = useState(null);
		const [notice, setNotice] = useState(null);
		const [focused, setFocused] = useState(false);
		useEffect(() => { setDraft(asText(value)); }, [value]);
		const dirty = draft !== asText(value);
		const commit = useCallback(async (payloadValue) => {
			if (busy) return;
			setBusy(true); setError(null); setNotice(null);
			try {
				const body = await postJsonOrThrow(SETTINGS_PATH, { path: name, value: payloadValue });
				broadcastSettingsSaved(body);
				if (payloadValue === null) setDraft("");
				setNotice({ message: tt("action.saved") });
				setTimeout(() => setNotice(null), 2200);
			} catch (reason) {
				setError(tt("action.saveError").replace("{error}", reason instanceof Error ? reason.message : String(reason)));
			} finally { setBusy(false); }
		}, [name, busy, tt]);
		return h("div", { style: S.fieldGrid },
			h("div", null,
				h("div", { style: S.fieldLabel }, label),
				hint ? h("div", { style: S.fieldHint }, hint) : null
			),
			h("div", { style: S.fieldControl },
				h("input", {
					style: focused && !disabled ? { ...S.input, ...S.inputFocus } : S.input,
					type: "number", value: draft, disabled: disabled || busy, "aria-label": label,
					onChange: (event) => setDraft(event.target.value),
					onFocus: () => setFocused(true), onBlur: () => setFocused(false),
				}),
				h("div", { style: S.fieldActions },
					h(Button, { variant: dirty ? "primary" : "secondary", disabled: busy || !dirty, onClick: () => commit(draft.trim() === "" ? null : Number(draft)) }, busy ? tt("action.saving") : tt("action.save")),
					h(Button, { variant: "ghost", disabled: busy || draft === "", onClick: () => commit(null) }, tt("action.reset")),
					dirty ? h("span", { style: S.dirty }, tt("action.dirty")) : null,
					notice ? h("span", { style: S.saved }, notice.message) : null
				),
				error ? h("div", { style: { ...S.error, marginTop: 6 }, role: "alert" }, error) : null
			)
		);
	}

	/** 词表字段：stopSingle（逗号分隔单字）。 */
	function StopSingleField({ name, label, hint, value, disabled, tt, placeholder }) {
		const arr = Array.isArray(value) ? value : [];
		const asText = (v) => v.join("，");
		const [draft, setDraft] = useState(asText(arr));
		const [busy, setBusy] = useState(false);
		const [error, setError] = useState(null);
		const [notice, setNotice] = useState(null);
		useEffect(() => { setDraft(asText(Array.isArray(value) ? value : [])); }, [JSON.stringify(value)]);
		const dirty = draft !== asText(arr);
		const parse = () => draft.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
		const commit = useCallback(async (payloadValue) => {
			if (busy) return;
			setBusy(true); setError(null); setNotice(null);
			try {
				const body = await postJsonOrThrow(SETTINGS_PATH, { path: name, value: payloadValue });
				broadcastSettingsSaved(body);
				setNotice({ message: tt("action.saved") });
				setTimeout(() => setNotice(null), 2200);
			} catch (reason) {
				setError(tt("action.saveError").replace("{error}", reason instanceof Error ? reason.message : String(reason)));
			} finally { setBusy(false); }
		}, [name, busy, tt]);
		return h("div", { style: S.fieldGrid },
			h("div", null, h("div", { style: S.fieldLabel }, label), hint ? h("div", { style: S.fieldHint }, hint) : null),
			h("div", { style: S.fieldControl },
				h("input", { style: S.input, type: "text", value: draft, placeholder: placeholder || tt("stopSingle.placeholder"), disabled: disabled || busy, "aria-label": label, onChange: (e) => setDraft(e.target.value) }),
				h("div", { style: S.fieldActions },
					h(Button, { variant: dirty ? "primary" : "secondary", disabled: busy || !dirty, onClick: () => commit(parse()) }, busy ? tt("action.saving") : tt("action.save")),
					h(Button, { variant: "ghost", disabled: busy || draft === "", onClick: () => commit([]) }, tt("action.reset")),
					dirty ? h("span", { style: S.dirty }, tt("action.dirty")) : null,
					notice ? h("span", { style: S.saved }, notice.message) : null
				),
				error ? h("div", { style: { ...S.error, marginTop: 6 }, role: "alert" }, error) : null
			)
		);
	}

	/** 词表字段：synonyms（每行一组：基准, 扩展…）。 */
	function SynonymsField({ name, label, hint, value, disabled, tt }) {
		const arr = Array.isArray(value) ? value : [];
		const asText = (v) => v.map((g) => (Array.isArray(g) ? g : [g]).join("，")).join("\n");
		const [draft, setDraft] = useState(asText(arr));
		const [busy, setBusy] = useState(false);
		const [error, setError] = useState(null);
		const [notice, setNotice] = useState(null);
		useEffect(() => { setDraft(asText(Array.isArray(value) ? value : [])); }, [JSON.stringify(value)]);
		const dirty = draft !== asText(arr);
		const parse = () => draft.split(/\r?\n/).map((line) => line.split(/[,，]/).map((s) => s.trim()).filter(Boolean)).filter((g) => g.length > 0);
		const commit = useCallback(async (payloadValue) => {
			if (busy) return;
			setBusy(true); setError(null); setNotice(null);
			try {
				const body = await postJsonOrThrow(SETTINGS_PATH, { path: name, value: payloadValue });
				broadcastSettingsSaved(body);
				setNotice({ message: tt("action.saved") });
				setTimeout(() => setNotice(null), 2200);
			} catch (reason) {
				setError(tt("action.saveError").replace("{error}", reason instanceof Error ? reason.message : String(reason)));
			} finally { setBusy(false); }
		}, [name, busy, tt]);
		return h("div", { style: S.fieldGrid },
			h("div", null, h("div", { style: S.fieldLabel }, label), hint ? h("div", { style: S.fieldHint }, hint) : null),
			h("div", { style: S.fieldControl },
				h("textarea", { style: S.textarea, value: draft, placeholder: tt("synonyms.placeholder"), disabled: disabled || busy, "aria-label": label, onChange: (e) => setDraft(e.target.value) }),
				h("div", { style: S.fieldActions },
					h(Button, { variant: dirty ? "primary" : "secondary", disabled: busy || !dirty, onClick: () => commit(parse()) }, busy ? tt("action.saving") : tt("action.save")),
					h(Button, { variant: "ghost", disabled: busy || draft === "", onClick: () => commit([]) }, tt("action.reset")),
					dirty ? h("span", { style: S.dirty }, tt("action.dirty")) : null,
					notice ? h("span", { style: S.saved }, notice.message) : null
				),
				error ? h("div", { style: { ...S.error, marginTop: 6 }, role: "alert" }, error) : null
			)
		);
	}

	/** P2-I：主人自己的会话场景映射（只写心海自持 channelsXinhai）。
	 *  客户端 bundle 可能要重启 DSH 才显示这一小节；后端写入是热生效的（写后立即重读 channelMap）。 */
	function ChannelAdminField({ channels, tt }) {
		const [sessionId, setSessionId] = useState("");
		const [scene, setScene] = useState("group");
		const [busy, setBusy] = useState(false);
		const [error, setError] = useState(null);
		const [notice, setNotice] = useState(null);
		const [focused, setFocused] = useState(false);
		const summary = channels && typeof channels === "object" ? channels : {};
		const own = summary.own && typeof summary.own === "object" ? summary.own : { status: "missing", count: 0 };
		const statusKey = own.status === "loaded" ? "channels.status.loaded" : own.status === "error" ? "channels.status.error" : "channels.status.missing";
		const statusText = tt(statusKey)
			.replace("{count}", String(own.count ?? 0))
			.replace("{effective}", String(summary.effectiveCount ?? 0));
		const locked = busy === true;
		const submit = useCallback(async (action) => {
			if (busy) return;
			const id = sessionId.trim();
			if (id === "") { setError(tt("channels.needId")); setNotice(null); return; }
			setBusy(true); setError(null); setNotice(null);
			try {
				const payload = action === "clear"
					? { action: "clear", sessionId: id }
					: { action: "set", sessionId: id, scene };
				const body = await postJsonOrThrow(CHANNELS_PATH, payload);
				if (body.channels) broadcastSettingsSaved({ channels: body.channels });
				setNotice({ message: tt(action === "clear" ? "channels.cleared" : "channels.saved") });
				setSessionId("");
				setTimeout(() => setNotice(null), 2400);
			} catch (reason) {
				setError(tt("channels.error").replace("{error}", reason instanceof Error ? reason.message : String(reason)));
			} finally { setBusy(false); }
		}, [busy, sessionId, scene, tt]);
		return h("div", null,
			h("div", { style: S.fieldHint }, tt("channels.hint")),
			h("div", { style: S.fieldGrid },
				h("div", null,
					h("div", { style: S.fieldLabel }, tt("channels.status")),
					h("div", { style: S.fieldHint }, tt("channels.status.hint"))
				),
				h("div", { style: S.fieldControl }, h("div", { style: S.value }, statusText))
			),
			h("div", { style: S.fieldGrid },
				h("div", null,
					h("div", { style: S.fieldLabel }, tt("channels.sessionId")),
					h("div", { style: S.fieldHint }, tt("channels.sessionId.hint"))
				),
				h("div", { style: S.fieldControl },
					h("input", {
						style: focused ? { ...S.input, ...S.inputFocus } : S.input,
						type: "text", value: sessionId, autoComplete: "off", spellCheck: false,
						disabled: locked, placeholder: tt("channels.sessionId.placeholder"),
						"aria-label": tt("channels.sessionId"),
						onChange: (event) => setSessionId(event.target.value),
						onFocus: () => setFocused(true), onBlur: () => setFocused(false),
					}),
					h("div", { style: S.fieldActions },
						h("select", {
							style: { ...S.input, width: 150 },
							value: scene, disabled: locked, "aria-label": tt("channels.scene"),
							onChange: (event) => setScene(event.target.value),
						},
							h("option", { value: "group" }, tt("channels.scene.group")),
							h("option", { value: "private" }, tt("channels.scene.private"))
						),
						h(Button, { variant: "primary", disabled: locked, onClick: () => submit("set") }, busy ? tt("action.saving") : tt("channels.save")),
						h(Button, { variant: "ghost", disabled: locked, onClick: () => submit("clear") }, tt("channels.clear")),
						notice ? h("span", { style: S.saved }, notice.message) : null
					),
					error ? h("div", { style: { ...S.error, marginTop: 6 }, role: "alert" }, error) : null
				)
			),
			h("div", { style: S.fieldHint }, tt("channels.note"))
		);
	}
	/* ------------------------------------------------------------------ */
	/* 基准抽检（人工校准；一题一屏）                                        */
	/* ------------------------------------------------------------------ */
	function fillTemplate(template, vars) {
		let out = String(template ?? "");
		for (const key of Object.keys(vars)) out = out.split("{" + key + "}").join(String(vars[key]));
		return out;
	}

	function BenchReviewSection({ tt }) {
		const [state, setState] = useState(null);
		const [loading, setLoading] = useState(true);
		const [busy, setBusy] = useState(false);
		const [error, setError] = useState(null);
		const [notice, setNotice] = useState(null);

		const load = useCallback(async () => {
			setLoading(true);
			setError(null);
			try {
				const { status, body } = await getJson(BENCH_PATH);
				if (body && body.ok === true) setState(body);
				else setError(typeof body?.error === "string" ? body.error : "HTTP " + status);
			} catch (reason) {
				setError(reason instanceof Error ? reason.message : String(reason));
			} finally {
				setLoading(false);
			}
		}, []);

		useEffect(() => { load(); }, [load]);

		const send = useCallback(async (payload) => {
			if (busy) return;
			setBusy(true); setError(null); setNotice(null);
			try {
				const body = await postJsonOrThrow(BENCH_PATH, payload);
				setState(body);
				setNotice({ message: tt(payload.action === "undo" ? "bench.undone" : "bench.saved") });
				setTimeout(() => setNotice(null), 1800);
			} catch (reason) {
				setError(tt("bench.error").replace("{error}", reason instanceof Error ? reason.message : String(reason)));
			} finally {
				setBusy(false);
			}
		}, [busy, tt]);

		if (loading && state === null) {
			return h("div", { style: S.fieldHint }, tt("bench.loading"));
		}

		const summary = state?.summary && typeof state.summary === "object" ? state.summary : null;
		const item = state?.item && typeof state.item === "object" ? state.item : null;
		const locked = busy === true;
		const ready = state?.ready === true && summary !== null;
		const batch = summary?.batch && typeof summary.batch === "object" ? summary.batch : null;
		const batchActive = batch?.active === true;
		const allDone = summary !== null && summary.total > 0 && summary.remaining === 0;
		const summaryText = summary
			? fillTemplate(tt("bench.summary"), {
				reviewed: summary.reviewed ?? 0,
				total: summary.total ?? 0,
				remaining: summary.remaining ?? 0,
				agree: summary.agreeRate ?? 0,
				wrong: summary.wrongRate ?? 0,
				hard: summary.hardRate ?? 0,
			})
			: "";
		const batchText = batch
			? fillTemplate(tt(batch.active ? "bench.batch.active" : "bench.batch.done"), {
				done: batch.done ?? 0,
				size: batch.size ?? 0,
				remaining: batch.remaining ?? 0,
			})
			: tt("bench.batch.none");
		const contexts = Array.isArray(item?.contexts) ? item.contexts : [];

		return h("div", null,
			h("div", { style: S.fieldHint }, tt("bench.hint")),
			error ? h("div", { style: { ...S.error, marginTop: 8 }, role: "alert" }, error) : null,
			state !== null && state.ready === false
				? h("div", { style: S.noticeWarn, role: "alert" }, state.error || tt("bench.notReady"))
				: null,
			ready ? h("div", null,
				h("div", { style: S.fieldActions },
					h(Button, { variant: "primary", disabled: locked || allDone, onClick: () => send({ action: "draw", size: 10 }) }, tt("bench.draw10")),
					h(Button, { variant: "secondary", disabled: locked || allDone, onClick: () => send({ action: "draw", size: 20 }) }, tt("bench.draw20")),
					batchActive ? h(Button, { variant: "ghost", disabled: locked, onClick: () => send({ action: "draw", size: batch?.size === 20 ? 20 : 10, fresh: true }) }, tt("bench.fresh")) : null,
					notice ? h("span", { style: S.saved }, notice.message) : null
				),
				batchActive ? h("div", { style: S.fieldHint }, tt("bench.fresh.hint")) : null,
				h("div", { style: S.benchProgress }, summaryText),
				h("div", { style: S.fieldHint }, batchText),
				item ? h("div", { style: S.benchCard },
					h("div", { style: S.fieldHint }, fillTemplate(tt("bench.position"), { index: item.position ?? 0, total: item.batchTotal ?? 0 })),
					h("div", { style: S.fieldLabel }, tt("bench.query")),
					h("div", { style: S.benchQuery }, item.query ?? ""),
					h("div", { style: S.benchMeta },
						tt("bench.kind") + "：" + tt(item.kind === "negative" ? "bench.kind.negative" : "bench.kind.positive") +
						"　·　" + tt("bench.category") + "：" + String(item.category ?? "")
					),
					item.note ? h("div", { style: S.benchMeta }, tt("bench.note") + "：" + String(item.note)) : null,
					h("div", { style: { ...S.fieldGridFirst, paddingBottom: 0 } },
						h("div", null, h("div", { style: S.fieldLabel }, tt("bench.expect"))),
						h("div", { style: S.fieldControl },
							item.kind === "negative"
								? h("div", { style: S.valueMuted }, tt("bench.expect.negative"))
								: item.contextUnavailable === true
									? h("div", { style: S.valueMuted }, tt("bench.contextUnavailable"))
									: contexts.length === 0
										? h("div", { style: S.valueMuted }, tt("bench.expect.none"))
										: contexts.map((ctx, index) => h("div", { key: index },
											ctx.date ? h("div", { style: S.fieldHint }, String(ctx.date)) : null,
											h("div", { style: S.benchQuote }, String(ctx.text ?? ""))
										))
						)
					),
					h("div", { style: { ...S.fieldActions, marginTop: 14 } },
						h(Button, { variant: "primary", disabled: locked, onClick: () => send({ action: "judge", id: item.id, verdict: "agree" }) }, tt("bench.agree")),
						h(Button, { variant: "secondary", disabled: locked, onClick: () => send({ action: "judge", id: item.id, verdict: "wrong" }) }, tt("bench.wrong")),
						h(Button, { variant: "secondary", disabled: locked, onClick: () => send({ action: "judge", id: item.id, verdict: "hard" }) }, tt("bench.hard")),
						h(Button, { variant: "ghost", disabled: locked || summary?.canUndo !== true, onClick: () => send({ action: "undo" }) }, tt("bench.undo"))
					)
				) : h("div", { style: S.benchProgress }, allDone ? tt("bench.done") : (batch ? tt("bench.empty") : tt("bench.start")))
			) : null
		);
	}

	/* ------------------------------------------------------------------ */
	/* 分组配置                                                             */
	/* ------------------------------------------------------------------ */
	const FEATURE_GROUPS = [
		{ key: "entry", title: "group.entry", keys: ["recallEnabled", "collectEnabled", "audienceGateEnabled"] },
		{ key: "ingest", title: "group.ingest", keys: ["thinkingColdEnabled", "toolTraceEnabled", "entitiesEnabled", "clusterEnabled", "trivialFilterEnabled", "bridgeUnwrapEnabled"] },
		{ key: "score", title: "group.score", keys: ["entityBoostEnabled", "recallBoostEnabled", "identityBoostEnabled", "coverageDemoteEnabled", "phraseBoostEnabled", "dropCoveredSingleEnabled", "tagStopwordFloorEnabled", "tagMultiCharOnlyEnabled"] },
		{ key: "display", title: "group.display", keys: ["markersEnabled", "evidenceTagEnabled", "toolTraceLineEnabled", "latencyLineEnabled"] },
		{ key: "calib", title: "group.calib", keys: ["usageLogEnabled", "usageExportEnabled"] },
	];

	const DAILY_NUMBERS = [
		{ group: "group.budget", paths: ["budget.resultLimit", "budget.resultLimitMax", "budget.listClip", "budget.findClip", "budget.refClip", "budget.readClip", "budget.readPerTurn", "budget.aroundMin", "budget.aroundMax", "budget.list", "budget.find", "budget.read", "budget.state", "budget.windowMs", "budget.windowMaxChars"] },
		{ group: "group.threshold", paths: ["relevance.minScore", "relevance.relaxFactor", "relevance.phraseIdfFloor", "relevance.coverageDemoteLambda"] },
	];

	const ADVANCED_NUMBERS = [
		{ group: "group.threshold", paths: ["relevance.weakBand", "relevance.marginGap", "relevance.coverageTagFloor"] },
		{ group: "group.fusion", paths: ["relevance.fusion.trigram", "relevance.fusion.tag", "relevance.fusion.identity", "relevance.fusion.recall", "relevance.fusion.entity", "relevance.fusion.phrase"] },
		{ group: "group.identity", paths: ["relevance.identity.owner", "relevance.identity.heard", "relevance.identity.model", "relevance.identity.auto", "relevance.identity.plugin", "relevance.identity.external", "relevance.identity.unknown"] },
		{ group: "group.bm25", paths: ["relevance.bm25.k1", "relevance.bm25.b"] },
	];

	/* ------------------------------------------------------------------ */
	/* 面板主体                                                            */
	/* ------------------------------------------------------------------ */
	function PanelPage({ tt, localeSubscribe, embedded = false }) {
		const [data, setData] = useState(null);
		const [error, setError] = useState(null);
		const [loadedOnce, setLoadedOnce] = useState(false);
		const [updatedAt, setUpdatedAt] = useState(0);
		const [, setLocaleRevision] = useState(0);
		const [openSections, setOpenSections] = useState({ status: true, bench: true, channels: true, daily: true, advanced: false });
		const generation = useRef(0);
		const inFlight = useRef(null);

		useEffect(() => {
			if (typeof localeSubscribe !== "function") return undefined;
			return localeSubscribe(() => setLocaleRevision((r) => r + 1));
		}, [localeSubscribe]);

		const load = useCallback(async () => {
			generation.current += 1;
			const mine = generation.current;
			const isCurrent = () => generation.current === mine;
			inFlight.current?.abort?.();
			const controller = typeof AbortController === "function" ? new AbortController() : null;
			inFlight.current = controller;
			try {
				const { status, body } = await getJson(STATE_PATH);
				if (!isCurrent()) return;
				if (body === null || body.ok !== true) {
					setData(null);
					setError(typeof body?.error === "string" ? body.error : "HTTP " + status);
					return;
				}
				setData(body); setError(null); setUpdatedAt(Date.now());
			} catch (reason) {
				if (!isCurrent()) return;
				setError(reason instanceof Error ? reason.message : String(reason));
			} finally {
				if (isCurrent()) setLoadedOnce(true);
				if (inFlight.current === controller) inFlight.current = null;
			}
		}, []);

		const applySaved = useCallback((payload) => {
			generation.current += 1;
			inFlight.current?.abort?.();
			inFlight.current = null;
			setData((current) => (current === null ? current : (payload && typeof payload === "object" ? { ...current, ...payload } : current)));
			setUpdatedAt(Date.now());
		}, []);

		useEffect(() => {
			settingsSavedListener = applySaved;
			return () => { if (settingsSavedListener === applySaved) settingsSavedListener = null; };
		}, [applySaved]);

		useEffect(() => {
			let alive = true;
			let timer = null;
			const run = () => { if (alive) load(); };
			const start = () => { if (timer === null) timer = setInterval(run, 30000); };
			const stop = () => { if (timer !== null) { clearInterval(timer); timer = null; } };
			run(); start();
			const onVisibility = () => { if (!alive) return; if (document.visibilityState === "hidden") stop(); else { run(); start(); } };
			document.addEventListener("visibilitychange", onVisibility);
			return () => { alive = false; stop(); document.removeEventListener("visibilitychange", onVisibility); };
		}, [load]);

		const toggleSection = useCallback((key) => setOpenSections((c) => ({ ...c, [key]: !c[key] })), []);

		const effective = data?.effective ?? {};
		const db = data?.db ?? {};
		const tools = Array.isArray(data?.tools) ? data.tools : [];
		const reasons = Array.isArray(db.reasons) ? db.reasons : [];
		const paths = db.paths ?? {};
		// 嵌进 fish 共享控制台时由外层 .mfc-main 负责滚动，这里不再自己锁高度、套第二层滚动条。
		const pageStyle = embedded ? { ...S.page, flex: "none", height: "auto", overflow: "visible" } : S.page;
		const headerStyle = embedded ? { ...S.header, paddingTop: 0 } : S.header;
		const scrollStyle = embedded ? { ...S.scroll, overflow: "visible" } : S.scroll;

		if (loadedOnce === false) {
			return h("div", { style: pageStyle }, h("div", { style: headerStyle }, h("span", { style: S.subtitle }, tt("panel.loading"))));
		}

		const renderNumberGroup = (group, pathsList) => h("div", { key: group + pathsList.join(",") },
			h("div", { style: S.groupTitle }, tt(group)),
			pathsList.map((p) => h(NumberField, { key: p, name: p, label: LABELS[p] || p, value: readPath(effective, p), tt }))
		);

		const renderFeatureGroup = (group) => h("div", { key: group.key },
			h("div", { style: S.groupTitle }, tt(group.title)),
			group.keys.map((k) => {
				const p = "features." + k;
				return h(BoolField, { key: p, name: p, label: LABELS[p] || k, value: readPath(effective, p), tt });
			})
		);

		const sizeText = typeof db.fileMb === "number" ? `${db.fileMb} MB` : "—";
		const pathChips = Object.entries(paths).map(([key, exists]) =>
			h("span", { key, style: S.chip, title: key }, `${key}: ${exists ? tt("status.ok") : "—"}`)
		);

		return h("div", { style: pageStyle },
			h("div", { style: headerStyle },
				h("div", { style: S.titleBlock },
					h("h2", { style: S.title },
						tt("panel.title"),
						data?.plugin?.version ? h("span", { style: S.versionChip, title: tt("panel.versionHint") }, data.plugin.version) : null
					),
					h("p", { style: S.subtitle }, tt("panel.subtitle"))
				),
				h("div", { style: S.updated }, updatedAt ? tt("panel.updated").replace("{time}", clock(updatedAt)) : "")
			),
			h("div", { style: scrollStyle },
				h("div", { style: S.content },
					error ? h("div", { style: S.noticeWarn, role: "alert" }, tt("panel.error").replace("{error}", error)) : null,

					/* 状态（只读） */
					h(SectionCard, { title: tt("section.status"), open: openSections.status, onToggle: () => toggleSection("status"), tt },
						h(StatusRow, { label: tt("status.entries"), value: String(db.entries ?? 0), first: true }),
						h(StatusRow, { label: tt("status.frames"), value: String(db.frames ?? 0) }),
						h(StatusRow, { label: tt("status.sessions"), value: String(db.sessions ?? 0) }),
						h(StatusRow, { label: tt("status.entities"), value: String(db.entities ?? 0) }),
						h(StatusRow, { label: tt("status.cold"), value: String(db.coldSessions ?? 0) }),
						h(StatusRow, { label: tt("status.size"), value: sizeText }),
						h(StatusRow, { label: tt("status.paths") }, h("div", null, pathChips)),
						h(StatusRow, { label: tt("status.tools") }, tools.length === 0
							? h("div", { style: S.valueMuted }, tt("status.noTool"))
							: h("div", null, tools.map((t) => h("span", { key: t.name, style: S.toolChip }, t.name)))
						),
						reasons.length > 0
							? h(StatusRow, { label: tt("status.reasons") }, h("div", null, reasons.map((r, i) => h("div", { key: i, style: S.valueMuted }, r))))
							: null
					),

					/* 基准抽检（人工校准；一题一屏） */
					h(SectionCard, { title: tt("section.bench"), open: openSections.bench, onToggle: () => toggleSection("bench"), tt },
						h(BenchReviewSection, { tt })
					),

					/* P2-I：会话场景（只写心海自持映射） */
					h(SectionCard, { title: tt("section.channels"), open: openSections.channels, onToggle: () => toggleSection("channels"), tt },
						h(ChannelAdminField, { channels: data?.channels ?? null, tt })
					),

					/* 日常档 */
					h(SectionCard, { title: tt("section.daily"), open: openSections.daily, onToggle: () => toggleSection("daily"), tt },
						FEATURE_GROUPS.map(renderFeatureGroup),
						DAILY_NUMBERS.map((g) => renderNumberGroup(g.group, g.paths)),
						h("div", { style: S.groupTitle }, tt("group.custom")),
						h(StopSingleField, { name: "custom.stopSingle", label: LABELS["custom.stopSingle"], hint: tt("custom.stopSingle.hint"), value: readPath(effective, "custom.stopSingle"), tt }),
						h(SynonymsField, { name: "custom.synonyms", label: LABELS["custom.synonyms"], hint: tt("custom.synonyms.hint"), value: readPath(effective, "custom.synonyms"), tt }),
						h(SynonymsField, { name: "custom.aliases", label: LABELS["custom.aliases"], hint: tt("custom.aliases.hint"), value: readPath(effective, "custom.aliases"), tt }),
						h(StopSingleField, { name: "audience.whitelist", label: LABELS["audience.whitelist"], hint: tt("audience.whitelist.hint"), placeholder: tt("idList.placeholder"), value: readPath(effective, "audience.whitelist"), tt }),
						h(StopSingleField, { name: "audience.blacklist", label: LABELS["audience.blacklist"], hint: tt("audience.blacklist.hint"), placeholder: tt("idList.placeholder"), value: readPath(effective, "audience.blacklist"), tt })
					),

					/* 进阶档 */
					h(SectionCard, { title: tt("section.advanced"), open: openSections.advanced, onToggle: () => toggleSection("advanced"), tt },
						h("div", { style: S.noticeWarn }, tt("advanced.warn")),
						ADVANCED_NUMBERS.map((g) => renderNumberGroup(g.group, g.paths))
					)
				)
			)
		);
	}

	function clock(ms) {
		if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
		const date = new Date(ms);
		const pad = (n) => String(n).padStart(2, "0");
		return pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
	}

	/* ------------------------------------------------------------------ */
	/* 挂载                                                                */
	/* ------------------------------------------------------------------ */
	function apply(ctx) {
		ctx.effect(() => {
			try { return ctx.locale.register(NS, { zh, en }); } catch { return () => {}; }
		}, NS + ": dictionaries");

		let translate = (key) => key;
		try { translate = ctx.locale.bind(NS); } catch { /* locale 不可用时按原文渲染 */ }
		const tt = (key) => { try { return translate(key); } catch { return key; } };

		const disposers = [];
		const localeSubscribe = ctx.locale.subscribe.bind(ctx.locale);
		try {
			disposers.push(ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
				name: "plugins.bundle.config",
				key: NS,
				locale: NS,
				inject: () => ({ tt, localeSubscribe }),
			}, PanelPage)));
		} catch (error) {
			console.warn("[" + NS + "] config card registration failed:", error);
		}
		// DSH 前端「设置 → 心海」独立入口：不再只在插件配置卡里找得到。
		const SettingsPage = () => h(PanelPage, { tt, localeSubscribe });
		try {
			disposers.push(ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: NS,
				order: 8,
				label: () => tt("entry.xinhai"),
			}, SettingsPage)));
		} catch (error) {
			console.warn("[" + NS + "] settings section registration failed:", error);
		}
		// fish 1.4.7+ 共享控制台：只往共享册子里登记「心海」一节，不注册侧栏槽位。
		// 用户打开过 fish 的侧栏控制台时，那里会多出心海一页；没打开过也不影响上面的两个入口。
		try {
			const consoleShell = fishConsole(reactApi());
			const XinhaiConsoleView = () => h(PanelPage, { tt, localeSubscribe, embedded: true });
			consoleShell.share(ctx, {
				id: "xinhai",
				pkg: NS,
				title: tt("entry.xinhai"),
				icon: CONSOLE_ICON,
				order: 50,
				pages: [{ id: "panel", title: tt("entry.xinhai"), heading: "", wide: true }],
				view: XinhaiConsoleView,
			});
		} catch (error) {
			console.warn("[" + NS + "] fish console share failed:", error);
		}
		ctx.effect(() => () => { for (const d of disposers.splice(0)) try { d(); } catch { /* 宿主可能已拆除 */ } }, NS + ": ui mounts");
	}

	const inject = ["slots", "locale"];

	function clientFactory(loaderRequire) {
		provideClientReact(loaderRequire("react"));
		return {
			inject,
			apply,
			/** Node 侧测试面：宿主只读 inject/apply。 */
			panel: Object.freeze({
				dictionaries: Object.freeze({ zh, en }),
				paths: Object.freeze({ NS, STATE_PATH, SETTINGS_PATH, CHANNELS_PATH, BENCH_PATH }),
				components: Object.freeze({ PanelPage, SectionCard, StatusRow, BoolField, NumberField, StopSingleField, SynonymsField, ChannelAdminField, BenchReviewSection }),
			}),
		};
	}

	const REGISTRATION = { id: NS, factory: clientFactory };
	if (typeof window !== "undefined") {
		const loader = window.__ModuleLoader__;
		if (loader !== undefined) loader.load(REGISTRATION);
	}
	if (typeof module !== "undefined" && module !== null && module.exports !== undefined) {
		module.exports = REGISTRATION;
	}

	return REGISTRATION;
})();
