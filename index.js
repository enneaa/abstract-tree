const {
    Plugin,
    Menu,
    Dialog,
    Setting,
    openEmoji,
    showMessage,
    fetchSyncPost,
    openTab,
    openMobileFileById,
    getFrontend,
} = require("siyuan");

const PAGE = 200;
// 整表/整库扫描的分页大小：减少 SQL 往返次数（200 条一页时首屏要十几轮）
const BULK_PAGE = 2000;
const STATE_KEY = "state";
const THERMAL_KEY = "thermal";
const FIRSTBLOCK_KEY = "firstblocks2";
const REFS_KEY = "refs";
const DIR_KEY = "dirindex";
// 首屏渲染快照：只存可见行（最多 300 行），用于插件启动时零查询先画出列表
const SNAP_KEY = "rendersnap";
const SNAP_ROWS = 300;
const SETTINGS_KEY = "settings";
const VIEW_KEY = "view";
const CACHE_TTL = 10000;
// 目录索引（全部文档 hpath）刷新间隔；文档增删改名另行失效
const DIR_INDEX_TTL = 60000;
// 刷新链路的统一防抖时长（毫秒）
const DEBOUNCE = {
    docSwitch: 200,
    boot: 800,
    dir: 1200,
    snapshot: 1200,
    ws: 3000,
};
const DOCK_TYPE = "abstract-tree-dock";
const STRUCT_CMD = /(create|delete|move|rename|setattr|updateattr|transactions)/i;
const DIR_CMD = /(create|delete|remove|move|rename)/i;
const VIRTUAL_MIN = 400;
const SID_ORPHAN = "__orphan__";
const SID_SEARCH_MORE = "__search_more__";
const SID_SEARCH_EMPTY = "__search_empty__";
const BUCKET_TTL = 300000;
const BUCKET_LIMIT = 500;
const FLAT_LIMIT = 3000;
const CHILD_SQL_NEW = "select c.id as id from blocks c where c.type = 'd' "
    + "and c.hpath like (select p.hpath from blocks p where p.id = '{{CurDocId}}') || '/%' "
    + "and instr(substr(c.hpath, length((select p.hpath from blocks p where p.id = '{{CurDocId}}')) + 2), '/') = 0 "
    + "limit 200";
const ID_RE = /^[0-9]{14}-[0-9a-z]{7}$/;
const PIN_TTL = 1000;
// 查不到元数据的文档（多为索引尚未写入）允许在此时长后重试
const META_MISS_TTL = 30000;
const HIDDEN_ATTR = "custom-abstract-hidden";

const DEFAULT_BUTTONS = {
    refresh: true,
    sort: true,
    expandAll: true,
    collapseAll: true,
};
const METRIC_SORTS = new Set(["thermal", "rot", "gravity"]);

const DEFAULT_SETTINGS = {
    sort: "name-asc",
    exclude: "",
    notebook: "",
    followActiveNotebook: false,
    autoReveal: true,
    autoRefresh: true,
    showOrphan: true,
    displayName: "title",
    showIcon: true,
    startupOpen: false,
    dockPosition: "LeftBottom",
    showRibbonIcon: true,
    expandTargetOnDrop: true,
    maxMenuName: 10,
    buttons: Object.assign({}, DEFAULT_BUTTONS),
    buckets: [],
    bucketTtl: 300,
    orphanLimit: 500,
    // 置顶列表由原生 getPinnedDocs 提供，这里只存每个置顶项的展开方式
    pinPrefs: {},
    // 配置结构版本：改结构时在此加迁移分支
    schema: 1,
};

const SORT_MODES = [
    ["name-asc", "sortNameAsc", "Name A-Z"],
    ["name-desc", "sortNameDesc", "Name Z-A"],
    ["kids-desc", "sortKidsDesc", "Sub-docs high-low"],
    ["updated-desc", "sortUpdatedDesc", "Updated new-old"],
    ["updated-asc", "sortUpdatedAsc", "Updated old-new"],
    ["created-desc", "sortCreatedDesc", "Created new-old"],
    ["created-asc", "sortCreatedAsc", "Created old-new"],
    ["thermal", "sortThermal", "Hotness"],
    ["rot", "sortRot", "Stale rot"],
    ["gravity", "sortGravity", "Density"],
];

const DOCK_POSITIONS = ["LeftTop", "LeftBottom", "RightTop", "RightBottom"];

const escapeHtml = (text) => String(text === undefined || text === null ? "" : text)
    .split("&").join("&amp;")
    .split("<").join("&lt;")
    .split(">").join("&gt;")
    .split('"').join("&quot;");

module.exports = class AbstractTree extends Plugin {

    onload() {
        this.disposed = false;
        this.mobile = this.detectMobile();
        this.busy = false;
        this.tree = null;
        this.settings = Object.assign({}, DEFAULT_SETTINGS);
        this.expanded = new Set();
        this.thermal = new Map();
        this.firstBlockCache = new Map();
        this.bucketCache = new Map();
        this.bucketErrors = new Map();
        this.nameCache = new Map();
        this.iconCache = new Map();
        this.dirKids = null;
        this.dirRoots = null;
        this.dirUp = null;
        this.dirIndexAt = 0;
        this.dirAllDocs = null;
        this.hiddenDocs = new Set();
        this.dirCache = null;
        this.dirSig = "";
        this.refsSig = "";
        this.dirRefreshTimer = 0;
        this.dirTimer = 0;
        this.headingCache = new Map();
        this.metaMiss = new Set();
        this.lastErrors = [];
        this.windowHandlers = null;
        this.refreshSeq = 0;
        this.treeVersion = 0;
        this.renderedVersion = -1;
        this.nativeSettings = false;
        this.searchRows = [];
        this.searchNames = new Map();
        this.searchTimer = null;
        this.searchSeq = 0;
        this.multi = new Set();
        this.selected = "";
        this.activeDocId = "";
        this.lastCtx = "";
        this.search = "";
        this.searchInput = null;
        this.dragId = "";
        this.dragFrom = "";
        this.dragPin = false;
        this.dragBucket = false;
        this.dropId = "";
        this.dropZone = "";
        this.lastDropEl = null;
        this.lastDropZone = "";
        this.hoverTimer = null;
        this.dockEl = null;
        this.listEl = null;
        this.innerEl = null;
        this.winEl = null;
        this.topBar = null;
        this.dock = null;
        this.dockStarted = false;
        // 统一刷新调度：所有防抖来源共用一个定时器，取最早到期时间
        this.refreshTimer = 0;
        this.refreshAt = 0;
        this.refreshBg = false;
        this.rowH = 0;
        this.saveTimer = null;
        this.settingsTimer = null;
        this.dataWriteAt = 0;
        this.docSwitchTimer = 0;
        this.thermalTimer = null;
        this.fbTimer = null;
        this.scrollRaf = 0;
        this.cache = null;
        this.flat = [];
        this.keyCache = [];
        this.scanRows = new Map();
        this.scanAt = "";
        this.refsAt = "";
        this.parsedCache = new Map();
        this.metaCache = new Map();
        this.metricMap = new Map();
        this.bucketInflight = new Map();
        this.notebooks = null;
        this.pinIds = [];
        this.pinsAt = 0;
        this.namePending = new Set();
        this.nameTry = new Map();
        this.metaMissAt = 0;
        this.handlers = null;
        this.stateReady = this.restoreState();
        this.settingsReady = this.restoreSettings();
        this.snapshot = null;
        this.snapPainted = false;
        this.snapTimer = 0;
        this.snapSig = "";
        this.snapReady = this.loadData(SNAP_KEY).then((data) => {
            this.snapshot = data && typeof data === "object" ? data : null;
        }).catch(() => {
            this.snapshot = null;
        });
    }

    onLayoutReady() {
        if (this.disposed) {
            return;
        }
        this.bindGlobalEvents();
        // 设置是异步加载的，必须等它完成再建停靠 / 设置面板，否则会按默认值初始化
        Promise.resolve(this.settingsReady).then(() => {
            if (this.disposed) {
                return;
            }
            this.initLayout();
        }).catch(() => {
            if (!this.disposed) {
                this.initLayout();
            }
        });
    }

    initLayout() {
        try {
            this.nativeSettings = this.initSettingPanel();
        } catch (e) {
            this.nativeSettings = false;
        }
        this.addDockNow();
        if (this.settings.showRibbonIcon) {
            this.addRibbon();
        }
        this.prewarm();
    }

    addDockNow() {
        this.dock = this.addDock({
            config: {
                position: this.settings.dockPosition || "LeftBottom",
                size: {width: 260, height: 260},
                icon: "iconFolder",
                title: this.t("dockTitle", "Abstract Tree"),
            },
            data: {},
            type: DOCK_TYPE,
            init: (dock) => this.initDock(dock),
            destroy: () => {
                this.dockEl = null;
                this.listEl = null;
                this.innerEl = null;
                this.winEl = null;
            },
        });
        if (this.settings.startupOpen) {
            setTimeout(() => {
                try {
                    if (this.dock && typeof this.dock.show === "function") {
                        this.dock.show();
                    }
                } catch (e) {
                    // best effort only
                }
            }, 300);
        }
    }

    addRibbon() {
        if (this.topBar || this.disposed) {
            return;
        }
        this.topBar = this.addTopBar({
            icon: "iconFolder",
            title: this.t("dockTitle", "Abstract Tree"),
            position: "right",
            callback: () => {
                this.locateActiveDoc();
            },
        });
    }

    async onDataChanged() {
        if (this.disposed) {
            return;
        }
        // 自己刚写入的数据回传时跳过，避免形成「写入 → 回调 → 刷新 → 再写入」的循环
        if (Date.now() - (this.dataWriteAt || 0) < 3000) {
            return;
        }
        // 外部存档优先：取消尚未写入的本地合并保存，直接采用落盘后的设置
        if (this.settingsTimer) {
            clearTimeout(this.settingsTimer);
            this.settingsTimer = null;
        }
        const prevNotebook = String(this.settings.notebook || "");
        const prevShowIcon = this.settings.showIcon !== false;
        await this.restoreSettings();
        // 只有笔记本变化才需要重扫；其余设置变更只重建目录层级与桶
        this.invalidate(String(this.settings.notebook || "") !== prevNotebook ? "structure" : "settings");
        // 图标开关影响行结构，树版本不变时也要强制重绘
        if (prevShowIcon !== (this.settings.showIcon !== false)) {
            this.renderedVersion = -1;
        }
        if (this.tree && this.listEl) {
            this.refresh(false).catch(() => {
            });
        }
    }

    onunload() {
        this.disposed = true;
        this.unbindGlobalEvents();
        // 只有存在待写入的合并保存时才落盘，避免在设置尚未加载时覆盖存档
        if (this.settingsTimer) {
            this.flushSettings();
        }
        if (this.docSwitchTimer) {
            clearTimeout(this.docSwitchTimer);
            this.docSwitchTimer = 0;
        }
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (this.thermalTimer) {
            clearTimeout(this.thermalTimer);
            this.thermalTimer = null;
        }
        if (this.fbTimer) {
            clearTimeout(this.fbTimer);
            this.fbTimer = null;
        }
        if (this.dirRefreshTimer) {
            clearTimeout(this.dirRefreshTimer);
            this.dirRefreshTimer = 0;
        }
        if (this.dirTimer) {
            clearTimeout(this.dirTimer);
            this.dirTimer = 0;
        }
        if (this.refsTimer) {
            clearTimeout(this.refsTimer);
            this.refsTimer = 0;
        }
        if (this.searchTimer) {
            clearTimeout(this.searchTimer);
            this.searchTimer = null;
        }
        if (this.hoverTimer) {
            clearTimeout(this.hoverTimer);
            this.hoverTimer = null;
        }
        this.cancelRefresh();
        if (this.scrollRaf) {
            cancelAnimationFrame(this.scrollRaf);
            this.scrollRaf = 0;
        }
        if (this.topBar) {
            this.topBar.remove();
            this.topBar = null;
        }
        if (this.dockEl) {
            this.dockEl.innerHTML = "";
        }
        this.dockEl = null;
        this.listEl = null;
        this.innerEl = null;
        this.winEl = null;
        this.tree = null;
        this.cache = null;
        this.flat = [];
        this.scanRows = new Map();
        this.parsedCache = new Map();
        this.metaCache = new Map();
        this.dirKids = null;
        this.dirRoots = null;
        this.dirUp = null;
        this.dirIndexAt = 0;
        this.hiddenDocs = new Set();
        this.metricMap = new Map();
    }

    // 运行端：desktop / desktop-window（Electron）、mobile、browser-desktop / browser-mobile（Docker、浏览器访问）
    frontend() {
        if (this.frontendValue === undefined) {
            let value = "";
            try {
                if (typeof getFrontend === "function") {
                    value = String(getFrontend() || "");
                }
            } catch (e) {
                value = "";
            }
            this.frontendValue = value;
        }
        return this.frontendValue;
    }

    isElectron() {
        const fe = this.frontend();
        return fe === "desktop" || fe === "desktop-window";
    }

    // 移动端判定：以 getFrontend().endsWith("mobile") 为准（覆盖 mobile / mobile-window / browser-mobile）
    detectMobile() {
        if (this.frontend().endsWith("mobile")) {
            return true;
        }
        return !!(window.siyuan && window.siyuan.mobile);
    }

    t(key, fallback) {
        const value = this.i18n ? this.i18n[key] : "";
        if (typeof value === "string" && value !== "") {
            return value;
        }
        return fallback === undefined ? key : fallback;
    }

    format(key, fallback, map) {
        let text = this.t(key, fallback);
        Object.keys(map || {}).forEach((name) => {
            text = text.split("{" + name + "}").join(map[name]);
        });
        return text;
    }

    short(text) {
        const value = String(text === undefined || text === null ? "" : text);
        const max = Number(this.settings.maxMenuName) || 10;
        if (max <= 0 || value.length <= max) {
            return value;
        }
        return value.slice(0, max) + "…";
    }

    /* ------------------------------ state ------------------------------ */

    async restoreState() {
        try {
            // 并行读取各份存档，减少启动时的串行等待
            const [data, thermal, firstBlocks, refs, dirCache] = await Promise.all([
                this.loadData(STATE_KEY),
                this.loadData(THERMAL_KEY),
                this.loadData(FIRSTBLOCK_KEY),
                this.loadData(REFS_KEY),
                this.loadData(DIR_KEY),
            ]);
            if (dirCache && Array.isArray(dirCache.rows)) {
                this.dirCache = dirCache;
                this.dirSig = String(dirCache.sig || "");
            }
            if (data && Array.isArray(data.expanded)) {
                this.expanded = new Set(data.expanded.filter((key) => typeof key === "string"));
            }
            // 扫描水位与引用边存档绑定：只恢复「引用边已落盘」的水位，否则强制全量一次，避免引用边缺失
            if (data && typeof data.refsAt === "string" && data.refsAt !== "") {
                this.refsAt = data.refsAt;
                this.scanAt = data.refsAt;
            }
            if (thermal && typeof thermal === "object") {
                this.applyThermalData(thermal);
            }
            if (firstBlocks && typeof firstBlocks === "object") {
                Object.keys(firstBlocks).forEach((doc) => {
                    const item = firstBlocks[doc];
                    if (item && typeof item.f === "string") {
                        this.firstBlockCache.set(doc, {dupd: String(item.u || ""), fid: item.f});
                    }
                });
            }
            // 首块解析出的引用边：冷启动直接用它建树，无需全表扫描
            if (refs && typeof refs === "object") {
                Object.keys(refs).forEach((doc) => {
                    const list = refs[doc];
                    if (Array.isArray(list)) {
                        this.parsedCache.set(doc, list.filter((id) => typeof id === "string"));
                    }
                });
                this.refsSig = this.refsSignature();
            }
        } catch (e) {
            this.expanded = new Set();
            this.thermal = new Map();
            this.firstBlockCache = new Map();
        }
    }

    applyThermalData(source) {
        Object.keys(source).forEach((id) => {
            const item = source[id];
            if (item && typeof item.score === "number") {
                this.thermal.set(id, {
                    score: item.score,
                    at: Number(item.at) || Date.now(),
                });
            }
        });
    }

    async restoreSettings() {
        try {
            const data = await this.loadData(SETTINGS_KEY);
            if (data && typeof data === "object") {
                this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
                this.settings.buttons = Object.assign({}, DEFAULT_BUTTONS, data.buttons || {});
                const view = await this.loadData(VIEW_KEY);
                if (view && typeof view === "object") {
                    if (view.pinPrefs && typeof view.pinPrefs === "object") {
                        this.settings.pinPrefs = view.pinPrefs;
                    }
                    // 旧版本的置顶列表，初始化时迁移到原生置顶
                    if (Array.isArray(view.pins)) {
                        this.legacyPins = view.pins;
                    }
                    if (Array.isArray(view.buckets)) {
                        this.settings.buckets = view.buckets;
                    }
                }
                // 旧存档没有 schema：字段向后兼容，补写一次版本号即可（幂等）
                if (data.schema !== DEFAULT_SETTINGS.schema) {
                    this.saveSettings();
                }
            }
            this.sanitizeSettings();
            await this.migratePins();
            await this.loadPins(true);
        } catch (e) {
            this.settings = Object.assign({}, DEFAULT_SETTINGS);
            this.sanitizeSettings();
        }
    }

    sanitizeSettings() {
        // 清理历史版本遗留的无效字段
        ["orphanEmoji", "filter", "defaultNewPath"].forEach((key) => {
            delete this.settings[key];
        });
        Object.keys(this.settings.buttons || {}).forEach((key) => {
            if (!(key in DEFAULT_BUTTONS)) {
                delete this.settings.buttons[key];
            }
        });
        const prefs = this.settings.pinPrefs && typeof this.settings.pinPrefs === "object" ? this.settings.pinPrefs : {};
        const cleanPrefs = {};
        Object.keys(prefs).forEach((id) => {
            if (!ID_RE.test(String(id))) {
                return;
            }
            const pref = prefs[id] || {};
            const out = {};
            if (pref.expandMode === "headings") {
                out.expandMode = "headings";
            }
            if (pref.hideChildren) {
                out.hideChildren = true;
            }
            if (out.expandMode || out.hideChildren) {
                cleanPrefs[id] = out;
            }
        });
        this.settings.pinPrefs = cleanPrefs;
        delete this.settings.pins;
        const buckets = Array.isArray(this.settings.buckets) ? this.settings.buckets : [];
        const seenBuckets = new Set();
        this.settings.buckets = buckets
            .filter((bucket) => bucket && typeof bucket === "object"
                && typeof bucket.id === "string" && bucket.id !== ""
                && typeof bucket.name === "string" && bucket.name !== "")
            .filter((bucket) => {
                if (seenBuckets.has(bucket.id)) {
                    return false;
                }
                seenBuckets.add(bucket.id);
                return true;
            })
            .map((bucket) => {
                const out = Object.assign({}, bucket);
                out.id = String(bucket.id);
                out.name = String(bucket.name);
                out.input = String(bucket.input || "");
                if (out.provider !== "js") {
                    delete out.provider;
                }
                // 与置顶统一极性：hideChildren 真值=隐藏；缺字段的旧桶补默认 true（隐藏子文档），行为不变
                if (out.hideChildren === undefined) {
                    out.hideChildren = true;
                }
                return out;
            });
    }

    saveSettings() {
        // 合并连续写入：拖拽排序、设置面板会短时间多次触发保存
        if (this.settingsTimer) {
            clearTimeout(this.settingsTimer);
        }
        this.settingsTimer = setTimeout(() => {
            this.settingsTimer = null;
            if (this.disposed) {
                return;
            }
            this.flushSettings();
        }, 250);
    }

    // 所有存档写入统一入口：记录写入时间，用于忽略自己写入触发的 dataChanged 回传
    persist(key, value) {
        this.dataWriteAt = Date.now();
        return this.saveData(key, value);
    }

    flushSettings() {
        if (this.settingsTimer) {
            clearTimeout(this.settingsTimer);
            this.settingsTimer = null;
        }
        const pinPrefs = this.settings.pinPrefs || {};
        const buckets = this.settings.buckets || [];
        const config = Object.assign({}, this.settings);
        delete config.pinPrefs;
        delete config.buckets;
        this.persist(SETTINGS_KEY, config).catch(() => {
        });
        this.persist(VIEW_KEY, {pinPrefs: pinPrefs, buckets: buckets}).catch(() => {
        });
    }

    saveState() {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
        }
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            if (this.disposed) {
                return;
            }
            this.persist(STATE_KEY, {
                expanded: Array.from(this.expanded),
                refsAt: String(this.refsAt || ""),
            }).catch(() => {
            });
        }, 1500);
    }

    saveThermal() {
        if (this.thermalTimer) {
            clearTimeout(this.thermalTimer);
        }
        this.thermalTimer = setTimeout(() => {
            this.thermalTimer = null;
            if (this.disposed) {
                return;
            }
            const thermal = {};
            this.thermal.forEach((value, id) => {
                const score = this.decayed(value);
                if (score > 0.01) {
                    thermal[id] = {score: Number(score.toFixed(4)), at: Date.now()};
                }
            });
            const thermalIds = Object.keys(thermal);
            if (thermalIds.length > 2000) {
                thermalIds.sort((a, b) => thermal[b].score - thermal[a].score);
                const kept = {};
                thermalIds.slice(0, 2000).forEach((id) => {
                    kept[id] = thermal[id];
                });
                this.persist(THERMAL_KEY, kept).catch(() => {
                });
                return;
            }
            this.persist(THERMAL_KEY, thermal).catch(() => {
            });
        }, 1500);
    }

    saveFirstBlocks() {
        if (this.fbTimer) {
            clearTimeout(this.fbTimer);
        }
        this.fbTimer = setTimeout(() => {
            this.fbTimer = null;
            if (this.disposed) {
                return;
            }
            const entries = [];
            this.firstBlockCache.forEach((value, doc) => {
                entries.push({doc: doc, upd: String(value.dupd || ""), fid: value.fid});
            });
            if (entries.length > 5000) {
                entries.sort((a, b) => String(b.upd).localeCompare(String(a.upd)));
                entries.length = 5000;
                // 同时裁剪内存缓存，避免长会话里 Map 只增不减
                this.firstBlockCache = new Map(entries.map((entry) => [entry.doc, {dupd: entry.upd, fid: entry.fid}]));
            }
            const data = {};
            entries.forEach((entry) => {
                data[entry.doc] = {u: entry.upd, f: entry.fid};
            });
            this.persist(FIRSTBLOCK_KEY, data).catch(() => {
            });
        }, 3000);
    }

    saveRefs() {
        if (this.refsTimer) {
            clearTimeout(this.refsTimer);
        }
        this.refsTimer = setTimeout(() => {
            this.refsTimer = null;
            if (this.disposed) {
                return;
            }
            const sig = this.refsSignature();
            const at = String(this.scanAt || "");
            if (sig === this.refsSig) {
                // 引用边没变，磁盘存档对当前水位依然有效，只推进水位
                if (at !== this.refsAt) {
                    this.refsAt = at;
                    this.saveState();
                }
                return;
            }
            const data = {};
            this.parsedCache.forEach((list, doc) => {
                if (Array.isArray(list) && list.length > 0) {
                    data[doc] = list;
                }
            });
            this.persist(REFS_KEY, data).then(() => {
                // 引用边真正落盘后才推进水位；中途退出则下次启动全量一次
                this.refsSig = sig;
                this.refsAt = at;
                this.saveState();
            }).catch(() => {
            });
        }, 2000);
    }

    // 引用边的轻量签名：内容未变时不重复写盘（避免每次刷新都上传一份存档）
    refsSignature() {
        let hash = 2166136261;
        const docs = Array.from(this.parsedCache.keys()).sort();
        docs.forEach((doc) => {
            const list = this.parsedCache.get(doc) || [];
            if (list.length === 0) {
                return;
            }
            const line = doc + ":" + list.join(",") + "|";
            for (let i = 0; i < line.length; i += 1) {
                hash ^= line.charCodeAt(i);
                hash = Math.imul(hash, 16777619);
            }
        });
        return docs.length + ":" + (hash >>> 0);
    }

    decayed(value) {
        if (!value) {
            return 0;
        }
        const days = Math.max(0, (Date.now() - value.at) / 86400000);
        return value.score * Math.pow(0.8, days);
    }

    thermalValue(id) {
        return this.decayed(this.thermal.get(id));
    }

    bumpThermal(id) {
        if (!id || !ID_RE.test(id)) {
            return;
        }
        const score = this.thermalValue(id) + 1;
        this.thermal.set(id, {score: score, at: Date.now()});
        this.saveThermal();
    }

    /* ------------------------------ dock ui ------------------------------ */

    // 统一刷新调度：所有防抖来源共用，只保留最早的一次；background 供启动预加载使用
    scheduleRefresh(delay, background) {
        if (this.disposed) {
            return;
        }
        const at = Date.now() + Math.max(0, Number(delay) || 0);
        if (this.refreshTimer) {
            if (this.refreshAt <= at) {
                return;
            }
            clearTimeout(this.refreshTimer);
        }
        this.refreshAt = at;
        this.refreshBg = !!background;
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = 0;
            this.refreshAt = 0;
            const isBg = this.refreshBg;
            this.refreshBg = false;
            this.refresh(false, isBg).catch(() => {
            });
        }, Math.max(0, at - Date.now()));
    }

    cancelRefresh() {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = 0;
        }
        this.refreshAt = 0;
        this.refreshBg = false;
    }

    // 启动预加载：面板尚未打开时也先把树建好，打开面板直接命中内存树
    prewarm() {
        if (this.disposed || this.dockStarted) {
            return;
        }
        this.scheduleRefresh(DEBOUNCE.boot, true);
    }

    initDock(dock) {
        this.dockStarted = true;
        // 面板自己会刷新，取消排队中的启动预加载，避免重复扫描
        this.cancelRefresh();
        this.dockEl = dock.element;
        this.renderSkeleton();
        const boot = () => {
            if (this.disposed || !this.listEl) {
                return;
            }
            // 预加载已完成则直接画内存树；否则先用上次的可见行快照零查询兜底首屏
            if (this.tree) {
                this.renderedVersion = -1;
                this.renderIfChanged();
            } else {
                this.paintSnapshotOnce();
            }
            this.refresh(false).catch(() => {
            });
        };
        Promise.all([this.stateReady, this.settingsReady, this.snapReady]).then(boot).catch(boot);
    }

    paintSnapshotOnce() {
        if (this.snapPainted || this.tree || !this.winEl) {
            return;
        }
        const snap = this.snapshot;
        if (!snap || !Array.isArray(snap.flat) || snap.flat.length === 0) {
            return;
        }
        if (String(snap.scope || "") !== String(this.settings.notebook || "")
            || String(snap.sort || "") !== String(this.settings.sort || "")) {
            return;
        }
        this.snapPainted = true;
        const names = snap.names && typeof snap.names === "object" ? snap.names : {};
        const icons = snap.icons && typeof snap.icons === "object" ? snap.icons : {};
        Object.keys(names).forEach((id) => {
            this.nameCache.set(id, String(names[id] || ""));
        });
        Object.keys(icons).forEach((id) => {
            this.iconCache.set(id, String(icons[id] || ""));
        });
        this.flat = snap.flat;
        this.lastFlatSig = null;
        this.paint(true);
    }

    scheduleSnapshot() {
        if (!this.tree || this.search || !this.winEl) {
            return;
        }
        if (this.snapTimer) {
            clearTimeout(this.snapTimer);
        }
        this.snapTimer = setTimeout(() => {
            this.snapTimer = 0;
            if (this.disposed || !this.tree || this.search || !this.flat.length) {
                return;
            }
            // 渲染时已算过签名，这里直接复用，不再整树重算一遍
            const sig = this.lastFlatSig || this.flatSignature();
            if (sig === this.snapSig) {
                return;
            }
            this.snapSig = sig;
            const names = {};
            const icons = {};
            const flat = [];
            this.flat.slice(0, SNAP_ROWS).forEach((item) => {
                if (!item || !item.id) {
                    return;
                }
                const id = String(item.id);
                const synthetic = this.tree.synthetic ? this.tree.synthetic.get(id) : null;
                const name = synthetic ? String(synthetic.label || "")
                    : String(item.name || this.labelOf(id) || "");
                const icon = synthetic ? "" : (this.blockIconOf(id) || this.iconOf(id));
                names[id] = name;
                if (icon) {
                    icons[id] = icon;
                }
                flat.push({
                    id: id,
                    depth: item.depth || 0,
                    ctx: item.ctx,
                    parentId: item.parentId || "",
                    hasKids: !!item.hasKids,
                    kidCount: item.kidCount || 0,
                    open: this.isExpanded(item.ctx, id),
                    kind: this.nodeKindOf(item, id),
                    name: name,
                    icon: icon,
                    pin: !!item.pin,
                    heading: !!item.heading,
                    level: item.level || 0,
                    docId: item.docId || "",
                    targetId: item.targetId || "",
                    bucket: !!item.bucket,
                    sepTop: !!item.sepTop,
                });
            });
            this.persist(SNAP_KEY, {
                at: Date.now(),
                scope: String(this.settings.notebook || ""),
                sort: String(this.settings.sort || ""),
                flat: flat,
                names: names,
                icons: icons,
            });
        }, DEBOUNCE.snapshot);
    }

    toolbarDefs() {
        return [
            ["refresh", "iconRefresh", this.t("refresh", "Refresh"), () => {
                this.invalidate("all");
                this.refresh(false).catch(() => {
                });
            }],
            ["expandAll", "iconExpand", this.t("expandAll", "Expand all"), () => this.expandAll()],
            ["collapseAll", "iconContract", this.t("collapseAll", "Collapse all"), () => {
                this.expanded.clear();
                this.saveState();
                this.render();
            }],
            ["sort", "iconSort", this.t("sort", "Sort"), (event) => this.showSortMenu(event)],
            ["locate", "iconFocus", this.t("locateActive", "定位当前文档"), () => this.locateActiveDoc()],
        ];
    }

    renderSkeleton() {
        const el = this.dockEl;
        if (!el) {
            return;
        }
        el.innerHTML = "";
        this.renderedVersion = -1;
        // 骨架重建后旧行节点已脱离文档，重置渲染状态，避免签名相同而跳过绘制
        this.lastFlatSig = null;
        this.rowEls = [];
        this.rowKeys = [];
        this.winStart = 0;
        this.winEnd = 0;
        this.lastInnerHeight = null;
        this.lastWinTop = null;
        el.classList.add("abstract-tree", "fn__flex-column");

        // 顶栏与原生面板（文件树/书签/大纲）同构：block__icons + block__logo + search__label + block__icon
        const bar = document.createElement("div");
        bar.className = "block__icons";

        const logo = document.createElement("div");
        logo.className = "block__logo fn__flex-1";
        const logoText = document.createElement("span");
        logoText.className = "fn__ellipsis";
        logoText.textContent = this.t("dockTitle", "Abstract Tree");
        logo.appendChild(logoText);
        bar.appendChild(logo);

        this.searchInput = document.createElement("input");
        this.searchInput.spellcheck = false;
        this.searchInput.className = "b3-text-field search__label fn__none fn__size200";
        this.searchInput.placeholder = this.t("searchPlaceholder", "Search");
        this.searchInput.value = this.search;
        this.searchInput.addEventListener("input", () => {
            this.search = this.searchInput.value.trim();
            this.scheduleSearch();
        });
        // 失焦收起输入框；有过滤词时按钮保持高亮并在提示里带上关键词（同原生面板）
        this.searchInput.addEventListener("blur", () => {
            this.searchInput.classList.add("fn__none");
            const value = this.searchInput.value.trim();
            if (this.searchBtn) {
                this.searchBtn.classList.toggle("block__icon--active", !!value);
                this.searchBtn.setAttribute("aria-label", this.t("search", "Search") + (value ? " " + value : ""));
            }
        });
        this.searchInput.addEventListener("keydown", (event) => {
            if (event.isComposing) {
                return;
            }
            if (event.key === "Escape") {
                event.preventDefault();
                if (this.searchInput.value) {
                    this.searchInput.value = "";
                    this.search = "";
                    this.scheduleSearch();
                }
                this.searchInput.blur();
                return;
            }
            if (event.key === "Enter") {
                const first = (this.searchRows || [])[0];
                if (first) {
                    event.preventDefault();
                    this.openDoc(first.id);
                }
            }
        });
        bar.appendChild(this.searchInput);

        this.searchBtn = this.iconButton("iconSearch", this.t("search", "Search"), () => {
            this.toggleSearch();
        });
        if (this.search) {
            this.searchBtn.classList.add("block__icon--active");
            this.searchBtn.setAttribute("aria-label", this.t("search", "Search") + " " + this.search);
        }
        bar.appendChild(this.searchBtn);
        bar.appendChild(this.spaceEl());
        this.toolbarDefs().forEach((def) => {
            if (def[0] !== "sort" && def[0] !== "locate" && def[0] !== "refresh") {
                return;
            }
            // 定位是常驻功能，不受「工具栏按钮」开关控制
            if (def[0] !== "locate" && (!this.settings.buttons || this.settings.buttons[def[0]] === false)) {
                return;
            }
            bar.appendChild(this.iconButton(def[1], def[2], def[3]));
            bar.appendChild(this.spaceEl());
        });
        bar.appendChild(this.iconButton("iconMore", this.t("more", "More"), (event) => {
            this.showMoreMenu(event);
        }));
        if (!this.mobile) {
            bar.appendChild(this.spaceEl());
            // data-type="min"：dock 会自动接管点击并收起面板（同原生面板顶栏）；移动端面板无收起交互，不显示
            bar.appendChild(this.minButton());
        }

        this.listEl = document.createElement("div");
        this.listEl.className = "abstract-tree__body fn__flex-1";
        this.listEl.setAttribute("tabindex", "0");
        this.innerEl = document.createElement("div");
        this.innerEl.className = "abstract-tree__inner";
        this.winEl = document.createElement("ul");
        this.winEl.className = "abstract-tree__win b3-list b3-list--background";
        this.innerEl.appendChild(this.winEl);
        this.listEl.appendChild(this.innerEl);

        this.listEl.addEventListener("scroll", () => {
            if (this.scrollRaf || this.flat.length <= VIRTUAL_MIN) {
                return;
            }
            this.scrollRaf = requestAnimationFrame(() => {
                this.scrollRaf = 0;
                if (!this.disposed) {
                    this.renderWindow();
                }
            });
        });

        el.appendChild(bar);
        el.appendChild(this.listEl);
        this.bindListEvents();
    }

    // 原生面板图标按钮：ariaLabel + data-position 走思源全局 tooltip
    iconButton(icon, tip, callback, extra) {
        const btn = document.createElement("span");
        btn.className = "block__icon ariaLabel" + (extra ? " " + extra : "");
        btn.setAttribute("data-position", "north");
        btn.setAttribute("aria-label", tip || "");
        btn.innerHTML = '<svg><use xlink:href="#' + icon + '"></use></svg>';
        btn.addEventListener("click", (event) => {
            event.stopPropagation();
            callback(event);
        });
        return btn;
    }

    spaceEl() {
        const el = document.createElement("span");
        el.className = "fn__space";
        return el;
    }

    minButton() {
        const btn = document.createElement("span");
        btn.className = "block__icon ariaLabel";
        btn.setAttribute("data-type", "min");
        btn.setAttribute("data-position", "north");
        btn.setAttribute("aria-label", this.t("min", "最小化"));
        btn.innerHTML = '<svg><use xlink:href="#iconMin"></use></svg>';
        return btn;
    }

    toggleSearch() {
        const input = this.searchInput;
        if (!input) {
            return;
        }
        if (input.classList.contains("fn__none")) {
            input.classList.remove("fn__none");
            input.focus();
            input.select();
            return;
        }
        input.blur();
    }

    /* ------------------------------ global events ------------------------------ */

    bindGlobalEvents() {
        if (typeof window !== "undefined" && !this.windowHandlers) {
            const onRejection = (event) => {
                this.reportError("promise", event && event.reason);
            };
            const onError = (event) => {
                this.reportError("error", event && (event.error || event.message));
            };
            this.windowHandlers = {onRejection: onRejection, onError: onError};
            window.addEventListener("unhandledrejection", onRejection);
            window.addEventListener("error", onError);
        }
        if (this.handlers || !this.eventBus) {
            return;
        }
        this.handlers = {
            switchProtyle: (event) => this.onSwitchProtyle(event),
            wsMain: (event) => this.onWsMain(event),
        };
        this.eventBus.on("switch-protyle", this.handlers.switchProtyle);
        this.eventBus.on("ws-main", this.handlers.wsMain);
    }

    unbindGlobalEvents() {
        if (this.windowHandlers && typeof window !== "undefined") {
            window.removeEventListener("unhandledrejection", this.windowHandlers.onRejection);
            window.removeEventListener("error", this.windowHandlers.onError);
        }
        this.windowHandlers = null;
        if (!this.handlers || !this.eventBus) {
            this.handlers = null;
            return;
        }
        this.eventBus.off("switch-protyle", this.handlers.switchProtyle);
        this.eventBus.off("ws-main", this.handlers.wsMain);
        this.handlers = null;
    }

    onSwitchProtyle(event) {
        if (this.disposed) {
            return;
        }
        const protyle = event && event.detail ? event.detail.protyle : null;
        const id = protyle && protyle.block ? protyle.block.rootID : "";
        if (!id) {
            return;
        }
        const prevDoc = this.activeDocId;
        this.activeDocId = id;
        this.bumpThermal(id);
        if (this.settings.followActiveNotebook) {
            const box = this.docBox(id);
            if (box && box !== this.settings.notebook) {
                if (this.docSwitchTimer) {
                    clearTimeout(this.docSwitchTimer);
                    this.docSwitchTimer = 0;
                }
                this.settings.notebook = box;
                this.saveSettings();
                // 换库必须按新库重扫，不能沿用旧库的引用边与水位
                this.invalidate("structure");
                this.refresh(false).catch(() => {
                });
                return;
            }
        }
        // 只有真正切换了文档才刷新桶，并做短延迟合并：连续点文档时只刷新最终文档
        if (prevDoc && prevDoc !== id) {
            if (this.docSwitchTimer) {
                clearTimeout(this.docSwitchTimer);
            }
            this.docSwitchTimer = setTimeout(() => {
                this.docSwitchTimer = 0;
                if (!this.disposed) {
                    this.refreshBucketsOnDocSwitch();
                }
            }, DEBOUNCE.docSwitch);
        }
        // 自动定位：展开祖先并把当前文档滚动到视野内
        if (!this.settings.autoReveal || !this.tree || !this.isDocId(id)) {
            return;
        }
        const changed = this.expandAncestors(id);
        if (changed) {
            this.render();
        }
        this.reveal(id);
    }

    docBox(id) {
        const item = this.metaCache.get(id);
        return item ? String(item.box || "") : "";
    }

    // 删除类接口在 v3.9.0 起只认 path（不再认 id），getPathByID 一次拿到路径与所属笔记本
    async docRef(id) {
        const res = await fetchSyncPost("/api/filetree/getPathByID", {id: id});
        if (!res || res.code !== 0 || !res.data || !res.data.path) {
            throw new Error((res && res.msg) || "getPathByID failed");
        }
        return {
            notebook: String(res.data.notebook || this.docBox(id)),
            path: String(res.data.path),
        };
    }

    // 目录索引立即失效：新建/删除/隐藏后不等 TTL，避免树上残留或漏掉文档
    dropDirIndex() {
        this.dirKids = null;
        this.dirRoots = null;
        this.dirUp = null;
        this.dirAllDocs = null;
        this.dirIndexAt = 0;
        this.dirCache = null;
    }

    expandAncestors(id) {
        const chains = [];
        const up = (current, chain) => {
            if (chain.length > 10) {
                chains.push(chain);
                return;
            }
            const parents = this.parentsOf(current).filter((p) => !chain.includes(p));
            if (parents.length === 0) {
                chains.push(chain);
                return;
            }
            parents.forEach((parent) => up(parent, chain.concat([parent])));
        };
        up(id, [id]);
        let added = 0;
        chains.forEach((chain) => {
            for (let j = 1; j < chain.length; j++) {
                const parent = j + 1 < chain.length ? chain[j + 1] : "";
                const ctx = this.ctxOf(parent, chain[j]);
                if (!this.expanded.has(ctx)) {
                    this.expanded.add(ctx);
                    added += 1;
                }
            }
        });
        if (added > 0) {
            this.saveState();
        }
        return added > 0;
    }

    invalidate(scope) {
        const target = typeof scope === "string" ? {type: scope} : (scope || {type: "meta"});
        const type = target.type || "meta";
        this.cache = null;
        // 结构失效才需要重扫全库；设置变更只影响目录层级与桶，保留扫描水位
        if (type === "structure" || type === "all") {
            this.scanAt = "";
            this.metaCache.clear();
            this.metaMiss.clear();
            this.parsedCache.clear();
            this.headingCache.clear();
            if (this.pinHeadErrors) {
                this.pinHeadErrors.clear();
            }
        }
        if (type === "structure" || type === "all" || type === "settings") {
            this.dirKids = null;
            this.dirRoots = null;
            this.dirUp = null;
            this.dirAllDocs = null;
            this.dirIndexAt = 0;
            this.hiddenDocs = new Set();
            this.dirCache = null;
        }
        if (type === "settings") {
            this.bucketCache.clear();
            this.bucketErrors.clear();
            if (this.bucketErrorShown) {
                this.bucketErrorShown.clear();
            }
        }
        if (type === "doc" && target.id) {
            this.metaCache.delete(target.id);
            this.metaMiss.delete(target.id);
            this.parsedCache.delete(target.id);
            this.headingCache.delete(target.id);
            if (this.pinHeadErrors) {
                this.pinHeadErrors.delete(target.id);
            }
        }
        if (type === "bucket") {
            if (target.id) {
                this.clearBucketCache(target.id);
            } else {
                this.bucketCache.clear();
                this.bucketErrors.clear();
                if (this.bucketErrorShown) {
                    this.bucketErrorShown.clear();
                }
            }
        }
        return this;
    }

    onWsMain(event) {
        if (this.disposed || !this.settings.autoRefresh) {
            return;
        }
        const detail = event && event.detail ? event.detail : null;
        const cmd = detail ? String(detail.cmd || "") : "";
        if (!cmd || !STRUCT_CMD.test(cmd)) {
            return;
        }
        // 文档增删改名/移动会改变 hpath 层级，目录索引必须重建
        if (DIR_CMD.test(cmd)) {
            this.dirKids = null;
            this.dirRoots = null;
            this.dirUp = null;
            this.dirAllDocs = null;
            this.dirIndexAt = 0;
            this.hiddenDocs = new Set();
            this.dirCache = null;
        }
        // 标脏立即生效（面板未打开也保留），查询与重绘交给统一调度
        if (/delete|remove/i.test(cmd)) {
            this.invalidate("structure");
        } else {
            this.invalidate("meta");
        }
        this.scheduleRefresh(DEBOUNCE.ws);
    }

    /* ------------------------------ data ------------------------------ */

    reportError(scope, err) {
        const msg = String((err && (err.message || err.msg)) || err || "");
        if (!msg) {
            return;
        }
        if (!this.lastErrors) {
            this.lastErrors = [];
        }
        this.lastErrors.push({at: Date.now(), scope: scope, msg: msg});
        if (this.lastErrors.length > 20) {
            this.lastErrors.shift();
        }
        try {
            console.warn("[abstract-tree]", scope, msg);
        } catch (e) {
            // ignore
        }
    }

    async sql(stmt) {
        const res = await fetchSyncPost("/api/query/sql", {stmt: stmt});
        if (!res || res.code !== 0) {
            throw new Error((res && res.msg) || "sql error");
        }
        return Array.isArray(res.data) ? res.data : [];
    }

    stampNow() {
        const now = new Date();
        const pad = (value) => String(value).padStart(2, "0");
        return String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate())
            + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
    }

    parseTime(value) {
        const text = String(value || "");
        if (text.length < 14) {
            return 0;
        }
        const time = new Date(
            Number(text.slice(0, 4)),
            Number(text.slice(4, 6)) - 1,
            Number(text.slice(6, 8)),
            Number(text.slice(8, 10)),
            Number(text.slice(10, 12)),
            Number(text.slice(12, 14)),
        ).getTime();
        return isNaN(time) ? 0 : time;
    }

    cacheKey() {
        return [this.settings.notebook, this.settings.exclude].join("|");
    }

    scanFields(alias) {
        return "(" + alias + ".markdown like '%up:%' or " + alias + ".markdown like '%theme:%' or "
            + alias + ".markdown like '%type:%' or " + alias + ".markdown like '%status:%' or "
            + alias + ".markdown like '%date:%' or " + alias + ".markdown like '%share:%')";
    }

    looksLikeProperty(md) {
        const text = String(md || "").toLowerCase();
        return ["up:", "theme:", "type:", "status:", "date:", "share:", "down:"]
            .some((field) => text.indexOf(field) >= 0);
    }

    async firstChildFlags(ids) {
        if (!ids || ids.length === 0) {
            return new Set();
        }
        const flags = new Set();
        let answered = false;
        let sawField = false;
        for (let i = 0; i < ids.length; i += 100) {
            if (this.disposed) {
                break;
            }
            const chunk = ids.slice(i, i + 100);
            try {
                const res = await fetchSyncPost("/api/block/getBlockTreeInfos", {ids: chunk});
                if (res && res.code === 0 && res.data) {
                    answered = true;
                    chunk.forEach((id) => {
                        const info = res.data[id];
                        if (!info) {
                            return;
                        }
                        const prev = info.previousID !== undefined ? info.previousID
                            : (info.previousId !== undefined ? info.previousId : info.previous);
                        const parentType = info.parentType || info.parent_type || "";
                        if (prev !== undefined) {
                            sawField = true;
                        }
                        if (prev === "" && parentType === "NodeDocument") {
                            flags.add(id);
                        }
                    });
                }
            } catch (e) {
                // ignore this chunk
            }
        }
        if (!answered || !sawField) {
            return null;
        }
        return flags;
    }

    async resolveFirstOrder(rows) {
        return await this.firstChildFlags(rows.map((row) => row.fid).filter((id) => !!id));
    }

    async applyFirstFlags(rows, useCache) {
        if (!rows || rows.length === 0) {
            return;
        }
        const byDoc = new Map();
        rows.forEach((row) => {
            if (!byDoc.has(row.doc)) {
                byDoc.set(row.doc, []);
            }
            byDoc.get(row.doc).push(row);
        });
        const cacheHit = (doc, list) => {
            if (!useCache) {
                return null;
            }
            const cached = this.firstBlockCache.get(doc);
            if (!cached) {
                return null;
            }
            if (cached.dupd !== String(list[0].dupd || "")) {
                return null;
            }
            if (cached.fid !== "" && !list.some((row) => row.fid === cached.fid)) {
                return null;
            }
            return cached;
        };
        const need = [];
        byDoc.forEach((list, doc) => {
            const cached = cacheHit(doc, list);
            if (cached) {
                if (cached.fid !== "") {
                    const chosen = list.find((row) => row.fid === cached.fid);
                    if (chosen) {
                        this.scanRows.set(doc, {md: chosen.md, at: String(chosen.at || "")});
                    }
                } else {
                    this.scanRows.delete(doc);
                }
            } else {
                list.forEach((row) => need.push(row.fid));
            }
        });
        let flags = await this.firstChildFlags(need);
        if (flags && need.length > 0 && flags.size === 0) {
            flags = null;
        }
        byDoc.forEach((list, doc) => {
            if (cacheHit(doc, list)) {
                return;
            }
            let chosen = null;
            if (flags) {
                chosen = list.find((row) => flags.has(row.fid)) || null;
                this.firstBlockCache.set(doc, {
                    dupd: String(list[0].dupd || ""),
                    fid: chosen ? chosen.fid : "",
                });
            } else {
                chosen = list.find((row) => this.looksLikeProperty(row.md)) || null;
            }
            if (chosen) {
                this.scanRows.set(doc, {md: chosen.md, at: String(chosen.at || "")});
            } else {
                this.scanRows.delete(doc);
            }
        });
        if (need.length > 0) {
            this.saveFirstBlocks();
        }
    }

    async scan(full) {
        const where = "b.type != 'd' and b.parent_id = b.root_id and b.markdown like '%((%' and d.type = 'd'";
        const scope = this.settings.notebook ? " and b.box = '" + this.settings.notebook + "'" : "";
        const start = this.stampNow();
        // 引用边缓存为空（首次运行/升级）时必须全量，否则增量只会查变更文档，未变更文档的引用边会丢失
        const useFull = full || this.scanAt === "" || this.firstBlockCache.size === 0
            || this.parsedCache.size === 0;

        if (useFull) {
            const rows = [];
            for (let offset = 0; ; offset += BULK_PAGE) {
                if (this.disposed) {
                    return;
                }
                const page = await this.sql("select b.id as fid, b.root_id as doc, b.markdown as md, b.updated as at, d.updated as dupd "
                    + "from blocks b join blocks d on d.id = b.root_id where " + where + scope
                    + " order by b.root_id limit " + BULK_PAGE + " offset " + offset);
                rows.push.apply(rows, page);
                if (page.length < BULK_PAGE) {
                    break;
                }
            }
            this.scanRows = new Map();
            this.parsedCache.clear();
            if (this.scanAt === "") {
                this.metaCache.clear();
                this.metaMiss.clear();
            }
            await this.applyFirstFlags(rows, true);
        } else {
            // 先找「有块变化或自身变化」的文档，再取这些文档的全部首层块重算首块
            // 这样删掉首块里的双链、调整首块顺序、只改了非首块都能被正确处理
            const base = "b.type != 'd' and b.parent_id = b.root_id and d.type = 'd'";
            const docRows = await this.sql("select distinct b.root_id as doc from blocks b "
                + "join blocks d on d.id = b.root_id where " + base
                + " and (b.updated > '" + this.scanAt + "' or d.updated > '" + this.scanAt + "')" + scope);
            const docs = docRows.map((row) => String(row.doc || "")).filter((doc) => doc);
            const rows = [];
            for (let i = 0; i < docs.length; i += PAGE) {
                if (this.disposed) {
                    return;
                }
                const chunk = docs.slice(i, i + PAGE)
                    .map((doc) => "'" + doc.split("'").join("''") + "'").join(",");
                const page = await this.sql("select b.id as fid, b.root_id as doc, b.markdown as md, b.updated as at, d.updated as dupd "
                    + "from blocks b join blocks d on d.id = b.root_id where " + base
                    + " and b.root_id in (" + chunk + ")" + scope + " order by b.root_id");
                rows.push.apply(rows, page);
            }
            // 按变更文档整体失效（含没有子块的文档，避免残留旧引用边）
            docs.forEach((doc) => {
                this.parsedCache.delete(doc);
                this.metaCache.delete(doc);
            });
            await this.applyFirstFlags(rows, false);
        }

        const metaCond = "type = 'd' and updated > '" + this.scanAt + "'"
            + (this.settings.notebook ? " and box = '" + this.settings.notebook + "'" : "");
        for (let offset = 0; ; offset += BULK_PAGE) {
            if (this.disposed) {
                return;
            }
            const page = await this.sql("select id, type, root_id, content, alias, hpath, box, updated, created, ial "
                + "from blocks where " + metaCond + " order by id limit " + BULK_PAGE + " offset " + offset);
            page.forEach((doc) => {
                this.metaCache.set(doc.id, doc);
                // 文档已无任何子块（例如内容被清空）时，旧首块与引用边必须一起丢弃
                if (!this.scanRows.has(doc.id)) {
                    this.parsedCache.delete(doc.id);
                    this.firstBlockCache.delete(doc.id);
                }
            });
            if (page.length < BULK_PAGE) {
                break;
            }
        }
        this.scanAt = start;
        this.saveState();
    }

    parseDoc(docId) {
        if (this.parsedCache.has(docId)) {
            return this.parsedCache.get(docId);
        }
        const row = this.scanRows.get(docId);
        const md = String((row && row.md) || "");
        const out = [];
        const push = (id) => {
            if (ID_RE.test(id) && id !== docId && !out.includes(id)) {
                out.push(id);
            }
        };

        let index = md.indexOf("((");
        while (index >= 0) {
            push(md.substr(index + 2, 22));
            index = md.indexOf("((", index + 2);
        }

        this.parsedCache.set(docId, out);
        return out;
    }

    isHidden(id) {
        // 唯一事实源：目录索引收集的隐藏文档集合（metaCache 不含隐藏文档，不可作为依据）
        return this.hiddenDocs.has(String(id));
    }

    // 搜索结果里的隐藏文档不在 metaCache（目录索引跳过隐藏文档），从搜索行兜底判定
    searchHidden(id) {
        const row = (this.searchRows || []).find((item) => item.id === id);
        return !!(row && row.hidden);
    }

    isBucketId(id) {
        return id === SID_ORPHAN || String(id).indexOf("__bucket__") === 0;
    }

    // 文档是否能出现在树中：引用树节点，或目录索引里的文档（含仅在目录中的顶层文档）
    isDocId(id) {
        if (!id) {
            return false;
        }
        if (this.tree && this.tree.ids.has(id)) {
            return true;
        }
        if (this.dirUp && this.dirUp.has(id)) {
            return true;
        }
        return !!(this.dirRoots && this.dirRoots.indexOf(id) >= 0);
    }

    bucketIdOf(syntheticId) {
        return String(syntheticId).replace("__bucket__", "");
    }

    currentDocId() {
        const active = String(this.activeDocId || "");
        if (ID_RE.test(active)) {
            return active;
        }
        try {
            const nodes = document.querySelectorAll(".protyle-wysiwyg");
            for (let i = 0; i < nodes.length; i += 1) {
                const node = nodes[i];
                if (!node || node.closest(".fn__none")) {
                    continue;
                }
                const title = node.closest(".protyle") ? node.closest(".protyle").querySelector(".protyle-title") : null;
                const id = title ? title.getAttribute("data-node-id") : "";
                if (ID_RE.test(id)) {
                    return id;
                }
            }
        } catch (e) {
            // ignore
        }
        const selected = String(this.selected || "");
        return ID_RE.test(selected) ? selected : "";
    }

    clearBucketCache(bucketId) {
        Array.from(this.bucketCache.keys()).forEach((key) => {
            if (key === bucketId || key.indexOf(bucketId + "|") === 0) {
                this.bucketCache.delete(key);
            }
        });
        this.bucketErrors.delete(bucketId);
        if (this.bucketErrorShown) {
            this.bucketErrorShown.delete(bucketId);
        }
    }

    bucketSql(bucket) {
        const input = String(bucket.input || "").trim();
        if (!input) {
            return "";
        }
        let probe = input;
        for (;;) {
            const next = probe
                .replace(/^\s+/, "")
                .replace(/^--[^\n]*(?:\n|$)/, "")
                .replace(/^\/\*[\s\S]*?\*\//, "");
            if (next === probe) {
                break;
            }
            probe = next;
        }
        if (!/^(select|with)\b/i.test(probe)) {
            return "";
        }
        return input;
    }

    excludeList() {
        return String(this.settings.exclude || "")
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
    }

    async fillBuckets(list) {
        const excludes = this.excludeList();
        const treeRef = this.tree;
        const queue = list.slice();
        const results = [];
        const worker = async () => {
            while (queue.length > 0) {
                const bucket = queue.shift();
                if (!bucket) {
                    continue;
                }
                const sid = "__bucket__" + bucket.id;
                const errorKey = bucket.id;
                try {
                    const ids = await this.resolveBucket(bucket, this.settings.notebook, excludes);
                    if (this.bucketErrors.has(errorKey)) {
                        // 查询出错时保留上一次的结果，避免桶内容被清空
                        results.push({sid: sid, error: true});
                        continue;
                    }
                    results.push({sid: sid, ids: ids});
                } catch (e) {
                    // keep the previous cached result
                }
            }
        };
        const workers = Math.min(4, queue.length);
        await Promise.all(Array.from({length: workers}, () => worker()));
        if (this.disposed || this.tree !== treeRef) {
            // 树已被重建时丢弃旧结果，新树会从 bucketCache 读取已写入的查询结果
            return;
        }
        let changed = !!this.bucketMetaDirty;
        this.bucketMetaDirty = false;
        results.forEach((result) => {
            if (!result || result.error || !this.tree || !this.tree.synthetic.has(result.sid)) {
                return;
            }
            const old = this.tree.kids.get(result.sid) || [];
            const next = result.ids || [];
            // 差量：顺序与内容完全一致时保留原数组，避免无意义的引用替换
            if (old.length === next.length && old.every((id, index) => id === next[index])) {
                return;
            }
            changed = true;
            this.tree.kids.set(result.sid, next);
        });
        // 结果没变就不重绘，避免刷新时桶区域无意义地重建和跳动
        if (!changed) {
            return;
        }
        // 树对象就是缓存里的同一个对象，桶子级已在原地更新，无需让整树缓存失效
        this.render();
    }

    bucketTtl() {
        const seconds = Number(this.settings.bucketTtl);
        if (!isFinite(seconds) || seconds <= 0) {
            return BUCKET_TTL;
        }
        return Math.max(1000, Math.min(3600000, seconds * 1000));
    }

    bucketProvider(bucket) {
        if (bucket && bucket.provider) {
            return bucket.provider;
        }
        return bucket && bucket.js ? "js" : "sql";
    }

    bucketUsesDoc(bucket) {
        const input = String((bucket && bucket.input) || "");
        return /\bdocId\b/.test(input) || /\{\{(CurDocId|CurRootId)\}\}/.test(input);
    }

    expandBucketVars(text, docId) {
        const source = String(text || "");
        if (source.indexOf("{{") < 0) {
            return source;
        }
        const now = new Date();
        const pad = (value) => String(value).padStart(2, "0");
        const year = String(now.getFullYear());
        const values = {
            CurDocId: String(docId || ""),
            CurRootId: String(docId || ""),
            yyyy: year,
            MM: pad(now.getMonth() + 1),
            dd: pad(now.getDate()),
            yy: year.slice(-2),
            today: year + pad(now.getMonth() + 1) + pad(now.getDate()),
        };
        return source.replace(/\{\{(CurDocId|CurRootId|yyyy|MM|dd|yy|today)\}\}/g,
            (match, key) => (values[key] === undefined ? "" : values[key]));
    }

    bucketCacheKey(bucket, docId) {
        const id = String((bucket && bucket.id) || "");
        if (!this.bucketUsesDoc(bucket)) {
            return id;
        }
        const doc = docId === undefined ? this.currentDocId() : String(docId || "");
        return id + "|" + doc;
    }

    async resolveBucket(bucket, notebook, excludes) {
        const provider = this.bucketProvider(bucket);
        const key = this.bucketCacheKey(bucket)
            + "|" + String(notebook || "") + "|" + excludes.join("\n");
        const running = this.bucketInflight.get(key);
        if (running) {
            // 同一桶同范围的查询合并为一个，快速展开/刷新/切文档不会叠加执行
            return running;
        }
        let task;
        task = (async () => {
            try {
                return await this.loadBucketDocs(bucket, notebook, excludes);
            } finally {
                if (this.bucketInflight.get(key) === task) {
                    this.bucketInflight.delete(key);
                }
            }
        })();
        this.bucketInflight.set(key, task);
        return task;
    }

    reportBucketError(bucketId, msg) {
        const text = String(msg || "");
        if (!text) {
            return;
        }
        this.bucketErrors.set(bucketId, text);
        if (!this.bucketErrorShown) {
            this.bucketErrorShown = new Map();
        }
        // 同一错误只提示一次，避免自动刷新时反复弹窗；测试运行由面板自行展示
        if (bucketId !== "__preview__" && this.bucketErrorShown.get(bucketId) !== text) {
            this.bucketErrorShown.set(bucketId, text);
            showMessage(text, 6000, "error");
        }
    }

    async loadBucketDocs(bucket, notebook, excludes) {
        const jsMode = this.bucketProvider(bucket) === "js";
        let stmt = this.bucketSql(bucket);
        if (!jsMode && !stmt) {
            const msg = this.t("bucketSqlInvalid", "仅支持 SELECT / WITH 查询");
            this.reportError("bucket-sql", msg);
            this.reportBucketError(bucket.id, msg);
            return [];
        }
        const input = String(bucket.input || "");
        const needsDoc = /\{\{(CurDocId|CurRootId)\}\}/.test(input);
        const currentDoc = (jsMode || needsDoc) ? this.currentDocId() : "";
        if ((needsDoc || (jsMode && this.bucketUsesDoc(bucket))) && !currentDoc) {
            this.reportBucketError(bucket.id, this.t("bucketNoDoc", "请先打开一个文档"));
            return [];
        }
        if (!jsMode) {
            stmt = this.expandBucketVars(stmt, currentDoc);
        }
        const limit = BUCKET_LIMIT;
        const cacheKey = this.bucketCacheKey(bucket, currentDoc);
        const cached = this.bucketCache.get(cacheKey);
        if (cached && Date.now() - (cached.at || 0) < this.bucketTtl()) {
            // 结构失效会清空元信息但保留桶缓存，这里补齐缺失的 type/root_id，
            // 否则块结果会被当成文档，点击跳转失效
            const missing = cached.ids.filter((id) => !this.metaCache.has(id));
            if (missing.length > 0) {
                await this.fetchMetaFast(missing);
                // 元信息补齐后节点类型可能从文档变为块，需要重绘一次以更新 dataset.kind
                this.bucketMetaDirty = true;
            }
            return cached.ids;
        }
        if (jsMode) {
            try {
                const code = this.expandBucketVars(input, currentDoc);
                const AsyncFunction = Object.getPrototypeOf(async function () {
                }).constructor;
                const fn = new AsyncFunction("api", "docId", "kit", code);
                const esc = (value) => String(value === undefined || value === null ? "" : value)
                    .split("'").join("''");
                const kitApi = {
                    sql: (statement) => this.sql(statement),
                    docId: currentDoc || this.currentDocId(),
                    where: (cond) => this.sql("select * from blocks where " + String(cond || "")),
                    backlink: (id, max) => this.sql("select * from blocks where id in ("
                        + "select block_id from refs where def_block_id = '" + esc(id) + "')"
                        + " order by updated desc" + (max ? " limit " + (Number(max) || 0) : "")),
                    attr: (name, value, op) => this.sql("SELECT B.* FROM blocks AS B WHERE B.id IN ("
                        + "SELECT A.block_id FROM attributes AS A WHERE A.name = '" + esc(name) + "'"
                        + (value === undefined || value === null || value === ""
                            ? "" : " AND A.value " + (op === "like" ? "like" : "=") + " '" + esc(value) + "'")
                        + ")"),
                    request: async (path, payload, method) => {
                        const verb = String(method || "POST").toUpperCase();
                        try {
                            const response = await fetch(path, {
                                method: verb,
                                headers: {"Content-Type": "application/json"},
                                body: verb === "GET" ? undefined : JSON.stringify(payload || {}),
                            });
                            const res = await response.json();
                            return res && res.code === 0 ? res.data : null;
                        } catch (e) {
                            return null;
                        }
                    },
                };
                const out = await fn(kitApi, currentDoc || this.currentDocId(), kitApi);
                const raw = Array.isArray(out) ? out : [];
                // 允许返回 id 字符串或块对象；块对象可带 title/icon 作为元数据提示
                const hints = new Map();
                const collected = [];
                raw.forEach((value) => {
                    if (value && typeof value === "object") {
                        const id = String(value.id || "");
                        if (!ID_RE.test(id)) {
                            return;
                        }
                        collected.push(id);
                        if (value.type && value.box !== undefined) {
                            const row = Object.assign({}, this.metaCache.get(id) || {}, value, {id: id});
                            if (!row.content && row.title) {
                                row.content = String(row.title);
                            }
                            this.metaCache.set(id, row);
                            this.metaMiss.delete(id);
                        } else if (value.title || value.icon) {
                            hints.set(id, value);
                        }
                        return;
                    }
                    const id = String(value);
                    if (ID_RE.test(id)) {
                        collected.push(id);
                    }
                });
                const unique = Array.from(new Set(collected)).slice(0, limit);
                if (hints.size > 0) {
                    await this.fetchMetaFast(unique);
                    hints.forEach((hint, id) => {
                        const meta = this.metaCache.get(id);
                        if (meta) {
                            if (hint.title && !meta.content && !meta.hpath) {
                                meta.content = String(hint.title);
                            }
                            if (hint.icon) {
                                const ial = String(meta.ial || "");
                                if (ial.indexOf('icon="') < 0) {
                                    meta.ial = ial + ' icon="' + String(hint.icon) + '"';
                                }
                                this.iconCache.set(id, String(hint.icon));
                            }
                        }
                        if (hint.title) {
                            this.nameCache.set(id, String(hint.title));
                        }
                    });
                }
                this.bucketErrors.delete(bucket.id);
                if (this.bucketErrorShown) {
                    this.bucketErrorShown.delete(bucket.id);
                }
                this.bucketCache.set(cacheKey, {ids: unique, at: Date.now()});
                return unique;
            } catch (e) {
                this.reportError("bucket-js", e);
                this.reportBucketError(bucket.id,
                    this.format("bucketJsFail", "JS 错误：{msg}", {msg: String((e && e.message) || e)}));
                return [];
            }
        }
        let rows = [];
        try {
            rows = await this.sql(stmt);
        } catch (e) {
            this.reportError("bucket-sql", e);
            this.reportBucketError(bucket.id,
                this.format("bucketSqlFail", "查询错误：{msg}", {msg: String((e && e.message) || e)}));
            return cached ? cached.ids : [];
        }
        const ids = [];
        rows.forEach((row) => {
            const keys = Object.keys(row || {});
            let id = "";
            if (row && row.id) {
                id = String(row.id);
            } else if (row && row.doc) {
                id = String(row.doc);
            } else if (keys.length > 0 && row[keys[0]] !== null && row[keys[0]] !== undefined) {
                id = String(row[keys[0]]);
            }
            if (!ID_RE.test(id) || ids.includes(id)) {
                return;
            }
            ids.push(id);
        });
        let list = ids.slice(0, limit);
        // 取全部结果的元数据：块结果需要 type/subtype 才能选图标，
        // 同时避免只加载前 40 条导致后面的结果被过滤掉
        if (list.length > 0) {
            await this.fetchMetaFast(list);
        }
        const post = String(bucket.post || "");
        if (post) {
            if (post === "fb2p") {
                // 先补容器元数据，否则拿不到父块的 type，会退回文档
                const parents = [];
                list.forEach((id) => {
                    const item = this.metaCache.get(id);
                    const parentId = item ? String(item.parent_id || "") : "";
                    if (parentId && !this.metaCache.has(parentId)) {
                        parents.push(parentId);
                    }
                });
                if (parents.length > 0) {
                    await this.fetchMetaFast(parents);
                }
            }
            const mapped = [];
            list.forEach((id) => {
                const item = this.metaCache.get(id);
                if (!item || item.type === "d") {
                    mapped.push(id);
                    return;
                }
                if (post === "b2doc") {
                    mapped.push(this.toDoc(id));
                    return;
                }
                let target = "";
                const parentId = String(item.parent_id || "");
                if (parentId) {
                    const parent = this.metaCache.get(parentId);
                    if (parent && ["l", "b", "s", "i"].indexOf(String(parent.type)) >= 0) {
                        target = parentId;
                    }
                }
                // 优先落到最近的容器块（列表项 / 引述 / 超级块）；
                // 没有容器块时保留原块，避免与「所属文档」结果重合
                mapped.push(target || id);
            });
            list = Array.from(new Set(mapped.filter((value) => value)));
            if (list.length > 0) {
                await this.fetchMetaFast(list);
            }
        }
        const filtered = list.filter((id) => {
            const item = this.metaCache.get(id);
            if (!item) {
                return false;
            }
            // 「所属文档」映射后必须都是文档；「块所在容器」允许容器块或原块
            if (post === "b2doc" && item.type !== "d") {
                return false;
            }
            if (notebook && String(item.box || "") !== notebook) {
                return false;
            }
            if (this.isHidden(id)) {
                return false;
            }
            const path = String(item.hpath || "");
            return !excludes.some((prefix) => path && path.indexOf(prefix) === 0);
        });
        this.bucketErrors.delete(bucket.id);
        if (this.bucketErrorShown) {
            this.bucketErrorShown.delete(bucket.id);
        }
        this.bucketCache.set(cacheKey, {ids: filtered, at: Date.now()});
        return filtered;
    }

    toDoc(id) {
        const raw = String(id || "");
        const item = this.metaCache.get(raw);
        return item && item.type !== "d" ? String(item.root_id || raw) : raw;
    }

    async buildTree() {
        await this.loadDirIndex();
        await this.pruneDeletedDocs();
        // 引用边来源：本次扫描到的文档 ∪ 从存档恢复的首块引用（冷启动无需全表扫描）
        const docIds = new Set(this.parsedCache.keys());
        this.scanRows.forEach((row, docId) => docIds.add(docId));
        const refSet = new Set();
        docIds.forEach((docId) => {
            this.parseDoc(docId).forEach((ref) => {
                refSet.add(docId);
                refSet.add(ref);
            });
        });
        await this.fetchMetaFast(Array.from(refSet));

        const resolvedDoc = (raw) => this.toDoc(raw);
        const resolvedSet = new Set();
        refSet.forEach((raw) => {
            const docId = resolvedDoc(raw);
            if (docId) {
                resolvedSet.add(docId);
            }
        });
        await this.fetchMetaFast(Array.from(resolvedSet));

        const name = (id) => {
            const item = this.metaCache.get(id);
            if (item) {
                return item.content || item.hpath || id;
            }
            return id;
        };
        const hpathOf = (id) => {
            const item = this.metaCache.get(id);
            return item ? String(item.hpath || "") : "";
        };
        const boxOf = (id) => {
            const item = this.metaCache.get(id);
            return item ? String(item.box || "") : "";
        };

        const excludes = this.excludeList();
        const notebook = this.settings.notebook || "";

        const kids = new Map();
        const ups = new Map();
        const ids = new Set();
        const kidSets = new Map();
        const upSets = new Map();

        docIds.forEach((docId) => {
            this.parseDoc(docId).forEach((ref) => {
                const child = resolvedDoc(docId);
                const parent = resolvedDoc(ref);
                if (!child || !parent || child === parent) {
                    return;
                }
                if (!this.metaCache.has(child)) {
                    return;
                }
                if (!this.metaCache.has(parent)) {
                    return;
                }
                if (notebook !== "" && (boxOf(child) !== notebook || boxOf(parent) !== notebook)) {
                    return;
                }
                if (this.isHidden(child) || this.isHidden(parent)) {
                    return;
                }
                const childPath = hpathOf(child);
                const parentPath = hpathOf(parent);
                const hit = excludes.some((prefix) => (childPath && childPath.indexOf(prefix) === 0)
                    || (parentPath && parentPath.indexOf(prefix) === 0));
                if (hit) {
                    return;
                }
                if (!kids.has(parent)) {
                    kids.set(parent, []);
                    kidSets.set(parent, new Set());
                }
                if (!kidSets.get(parent).has(child)) {
                    kidSets.get(parent).add(child);
                    kids.get(parent).push(child);
                }
                if (!ups.has(child)) {
                    ups.set(child, []);
                    upSets.set(child, new Set());
                }
                if (!upSets.get(child).has(parent)) {
                    upSets.get(child).add(parent);
                    ups.get(child).push(parent);
                }
                ids.add(parent);
                ids.add(child);
            });
        });

        const synthetic = new Map();
        const pendingBuckets = [];

        // 未关联桶：无父文档（顶层且无人引用）也没有任何子级（无有效引用子文档——引用死链不算，
        // 无目录子文档）的文档，从根部收进桶，避免孤立文档散落在根列表。
        // 先于动态桶注册，渲染时显示在动态桶之上
        let orphanSet = null;
        if (this.settings.showOrphan) {
            const orphans = (this.dirRoots || []).filter((id) => !ups.has(id)
                && (kids.get(id) || []).length === 0
                && !(this.dirKids && (this.dirKids.get(id) || []).length > 0));
            if (orphans.length > 0) {
                // 显示数量上限：非法或 <=0 回落默认；orphanSet 仍用全集，截断外的文档照样从根部排除
                const cap = Math.max(1, Number(this.settings.orphanLimit) > 0
                    ? Math.floor(Number(this.settings.orphanLimit)) : BUCKET_LIMIT);
                kids.set(SID_ORPHAN, orphans.slice(0, cap));
                synthetic.set(SID_ORPHAN, {
                    label: this.t("orphanRoot", "未关联"),
                    icon: "iconInbox",
                });
                orphanSet = new Set(orphans);
            }
        }

        const prevTree = this.tree;
        const prevKids = (sid) => (prevTree && prevTree.kids ? (prevTree.kids.get(sid) || []) : []);
        const bucketDefs = (this.settings.buckets || []).filter((bucket) => bucket && bucket.id && bucket.name);
        for (const bucket of bucketDefs) {
            const sid = "__bucket__" + bucket.id;
            const cachedBucket = this.bucketCache.get(this.bucketCacheKey(bucket));
            const fresh = cachedBucket && (Date.now() - (cachedBucket.at || 0)) < this.bucketTtl();
            const idsNow = cachedBucket && Array.isArray(cachedBucket.ids) ? cachedBucket.ids : [];
            if (idsNow.length > 0) {
                kids.set(sid, idsNow);
            } else if (prevKids(sid).length > 0) {
                // 缓存被刷新清空时先保留旧结果占位，等新查询完成再替换
                kids.set(sid, prevKids(sid));
            }
            synthetic.set(sid, {label: String(bucket.name), icon: "iconFile", emoji: String(bucket.emoji || "")});
            if (!cachedBucket && this.bucketUsesDoc(bucket)) {
                this.bucketErrors.delete(bucket.id);
            }
            // 只有缓存缺失或过期才在后台刷新时重新加载；「展开时刷新」只在用户主动展开时生效，
            // 否则每次自动刷新都会重跑所有展开的桶，造成侧栏持续闪烁
            const expanded = this.isExpanded(this.ctxOf("", sid), sid);
            if (expanded && !fresh) {
                pendingBuckets.push(bucket);
            }
        }
        this.pendingBuckets = pendingBuckets;

        this.metricMap = new Map();
        const memoGravity = new Map();
        const visiting = new Set();
        const gravityOf = (id) => {
            if (memoGravity.has(id)) {
                return memoGravity.get(id);
            }
            if (visiting.has(id)) {
                return 0;
            }
            visiting.add(id);
            let total = 0;
            (kids.get(id) || []).forEach((kid) => {
                total += 1 + gravityOf(kid);
            });
            visiting.delete(id);
            memoGravity.set(id, total);
            return total;
        };
        const now = Date.now();
        ids.forEach((id) => {
            const item = this.metaCache.get(id);
            const stamp = item ? this.parseTime(item.updated) : 0;
            const days = stamp ? Math.max(0, (now - stamp) / 86400000) : 3650;
            this.metricMap.set(id, {
                gravity: gravityOf(id),
                rot: days * (kids.get(id) || []).length,
                thermal: this.thermalValue(id),
            });
        });

        this.metaCache.forEach((item, id) => {
            if (!this.iconCache.has(id)) {
                const iconMatch = String(item.ial || "").match(/icon="([^"]*)"/);
                if (iconMatch && iconMatch[1]) {
                    this.iconCache.set(id, iconMatch[1]);
                }
            }
        });

        // 根：无目录父的文档；已被其它根的分支（引用 ∪ 目录）覆盖的不再单独作根，
        // 避免重复出现在根部；被自己子树引用时仍保留为根，防止整棵子树消失
        const kidLists = (id) => {
            const out = (kids.get(id) || []).slice();
            (this.dirKids ? this.dirKids.get(id) || [] : []).forEach((kid) => {
                if (out.indexOf(kid) < 0) {
                    out.push(kid);
                }
            });
            return out;
        };
        let treeRoots;
        if (Array.isArray(this.dirRoots)) {
            const rootSet = new Set(this.dirRoots);
            const covered = new Set();
            this.dirRoots.forEach((start) => {
                const stack = kidLists(start);
                const seen = new Set(stack);
                while (stack.length > 0) {
                    const id = stack.pop();
                    if (id !== start && rootSet.has(id)) {
                        covered.add(id);
                    }
                    kidLists(id).forEach((kid) => {
                        if (!seen.has(kid)) {
                            seen.add(kid);
                            stack.push(kid);
                        }
                    });
                }
            });
            treeRoots = this.dirRoots.filter((id) => !covered.has(id) && !(orphanSet && orphanSet.has(id)));
        } else {
            treeRoots = Array.from(ids).filter((id) => !ups.has(id));
        }

        this.pruneCaches(ids, kids);

        return {
            kids: kids,
            ups: ups,
            ids: ids,
            roots: treeRoots,
            name: name,
            meta: this.metaCache,
            synthetic: synthetic,
        };
    }

    pruneCaches(treeIds, kids) {
        const keep = new Set(treeIds);
        (kids || new Map()).forEach((list, key) => {
            if (!this.isBucketId(key)) {
                return;
            }
            (list || []).forEach((id) => keep.add(id));
        });
        this.bucketCache.forEach((entry) => {
            if (!entry || !Array.isArray(entry.ids)) {
                return;
            }
            entry.ids.forEach((id) => keep.add(id));
        });
        this.pinIds.forEach((id) => keep.add(String(id)));
        (this.dirKids || new Map()).forEach((list, key) => {
            keep.add(String(key));
            (list || []).forEach((id) => keep.add(String(id)));
        });
        (this.dirRoots || []).forEach((id) => keep.add(String(id)));
        [this.selected, this.activeDocId].forEach((id) => {
            if (id) {
                keep.add(String(id));
            }
        });
        const stale = [];
        this.metaCache.forEach((value, id) => {
            if (!keep.has(id)) {
                stale.push(id);
            }
        });
        stale.forEach((id) => {
            this.metaCache.delete(id);
            this.metaMiss.delete(id);
        });
        const staleNames = [];
        this.nameCache.forEach((value, id) => {
            if (!keep.has(id)) {
                staleNames.push(id);
            }
        });
        staleNames.forEach((id) => {
            this.nameCache.delete(id);
            this.iconCache.delete(id);
        });
    }

    async fetchMetaFast(ids) {
        if (!Array.isArray(ids) || ids.length === 0) {
            return;
        }
        // 之前判定为缺失的文档，索引写入后要能重新取到
        if (this.metaMiss.size > 0 && Date.now() - this.metaMissAt > META_MISS_TTL) {
            this.metaMiss.clear();
            this.metaMissAt = 0;
        }
        const missing = [];
        ids.forEach((id) => {
            if (id && !this.metaCache.has(id) && !this.metaMiss.has(id) && !missing.includes(id)) {
                missing.push(id);
            }
        });
        if (missing.length === 0) {
            return;
        }
        const setRows = (rows) => {
            rows.forEach((row) => {
                this.metaCache.set(row.id, row);
                this.metaMiss.delete(row.id);
                this.nameTry.delete(row.id);
                if (row.content) {
                    this.nameCache.set(row.id, String(row.content));
                }
                const iconMatch = String(row.ial || "").match(/icon="([^"]*)"/);
                if (iconMatch && iconMatch[1]) {
                    this.iconCache.set(row.id, iconMatch[1]);
                }
            });
        };
        const query = async (chunk) => {
            const list = chunk.map((id) => "'" + String(id).split("'").join("''") + "'").join(",");
            return await this.sql("select id, type, subtype, root_id, parent_id, content, alias, hpath, box, updated, created, ial "
                + "from blocks where id in (" + list + ")");
        };
        for (let offset = 0; offset < missing.length; offset += 128) {
            if (this.disposed) {
                return;
            }
            const chunk = missing.slice(offset, offset + 128);
            let rows = [];
            try {
                rows = await query(chunk);
            } catch (e) {
                continue;
            }
            setRows(rows);
            if (rows.length < chunk.length) {
                const rest = chunk.filter((id) => !this.metaCache.has(id));
                for (let sub = 0; sub < rest.length; sub += 50) {
                    if (this.disposed) {
                        return;
                    }
                    const part = rest.slice(sub, sub + 50);
                    try {
                        setRows(await query(part));
                    } catch (e) {
                        // ignore
                    }
                    part.forEach((id) => {
                        if (!this.metaCache.has(id)) {
                            this.metaMiss.add(id);
                            this.metaMissAt = Date.now();
                        }
                    });
                }
            }
        }
    }

    renderIfChanged() {
        // 版本号只在 buildTree 重建树对象时递增；桶等原地更新走 render() 直绘
        if ((this.treeVersion || 0) === this.renderedVersion) {
            return;
        }
        this.renderedVersion = this.treeVersion || 0;
        this.render();
    }

    refresh(full, background) {
        this.refreshFailed = false;
        if (this.listEl && (!this.tree || this.tree.ids.size === 0)) {
            this.renderedVersion = -1;
            this.renderIfChanged();
        }
        return Promise.resolve(this.doRefresh(full, background)).finally(() => {
            if (this.disposed || (this.refreshFailed && !this.tree)) {
                return;
            }
            if (!this.tree || this.tree.ids.size === 0) {
                this.renderedVersion = -1;
            }
            this.renderIfChanged();
        });
    }

    async doRefresh(full, background) {
        // background 用于启动预加载：面板还没打开（无 listEl）时也允许建树
        if (this.disposed || (!this.listEl && !background)) {
            return;
        }
        this.refreshSeq += 1;
        const seq = this.refreshSeq;
        try {
            await this.stateReady;
            await this.settingsReady;
            if (this.disposed || seq !== this.refreshSeq) {
                return;
            }
            // 置顶列表来自原生，别的设备或原生文件树改动后要跟上
            await this.loadPins();
            if (this.disposed || seq !== this.refreshSeq) {
                return;
            }
            const key = this.cacheKey();
            if (!full && this.cache && this.cache.key === key && (Date.now() - this.cache.at) < CACHE_TTL) {
                this.tree = this.cache.tree;
                this.renderIfChanged();
                // 预加载只建树不查桶；这里补上展开的桶
                this.drainPendingBuckets();
                return;
            }
            await this.scan(!!full);
            if (this.disposed || seq !== this.refreshSeq) {
                return;
            }
            const tree = await this.buildTree();
            if (this.disposed || seq !== this.refreshSeq) {
                return;
            }
            this.tree = tree;
            this.treeVersion = (this.treeVersion || 0) + 1;
            this.cache = {key: key, at: Date.now(), tree: tree};
            // buildTree 已解析完所有首块，引用边可落盘供下次冷启动直接使用
            this.saveRefs();
            this.renderIfChanged();
            this.drainPendingBuckets();
        } catch (e) {
            if (this.disposed || seq !== this.refreshSeq) {
                return;
            }
            this.tree = null;
            this.refreshFailed = true;
            this.flat = [];
            this.rowEls = [];
            this.rowKeys = [];
            this.lastFlatSig = null;
            if (this.winEl) {
                this.winEl.innerHTML = "";
                const empty = document.createElement("div");
                empty.className = "b3-list--empty";
                empty.textContent = this.format("loadFail", "Load failed: {msg}",
                    {msg: String((e && e.message) || e)});
                this.winEl.appendChild(empty);
            }
            if (this.innerEl) {
                this.innerEl.style.height = "0px";
                this.lastInnerHeight = "0px";
            }
        }
    }

    // 统一消费 buildTree 标记的待刷新桶；面板未打开时保留，等打开后的刷新再查
    drainPendingBuckets() {
        const pending = this.pendingBuckets;
        if (!pending || pending.length === 0 || !this.listEl) {
            return;
        }
        this.pendingBuckets = [];
        this.fillBuckets(pending).catch(() => {
        });
    }

    /* ------------------------------ display ------------------------------ */

    labelOf(id) {
        const tree = this.tree;
        const item = tree ? tree.meta.get(id) : null;
        if (!item) {
            return tree ? tree.name(id) : id;
        }
        const mode = this.settings.displayName;
        if (mode === "alias" && item.alias) {
            return String(item.alias);
        }
        if (mode === "path") {
            const parts = String(item.hpath || "").split("/");
            const tail = parts[parts.length - 1];
            if (tail) {
                return tail;
            }
        }
        return tree.name(id);
    }

    emojiFromCode(code) {
        const text = String(code || "");
        if (!text) {
            return "";
        }
        if (/^[0-9a-fA-F]{2,8}$/.test(text)) {
            try {
                return String.fromCodePoint(parseInt(text, 16));
            } catch (e) {
                return "";
            }
        }
        return text.length <= 4 ? text : "";
    }

    iconOf(id) {
        const item = this.tree ? this.tree.meta.get(id) : null;
        if (!item) {
            const cachedIcon = this.iconCache ? this.iconCache.get(id) : "";
            return cachedIcon ? this.emojiFromCode(cachedIcon) : "";
        }
        const ial = String(item.ial || "");
        const match = ial.match(/icon="([^"]*)"/);
        if (!match) {
            return "";
        }
        const raw = match[1];
        if (raw && this.iconCache) {
            this.iconCache.set(id, raw);
        }
        if (!raw) {
            return "";
        }
        if (/^[0-9a-fA-F]{2,8}$/.test(raw)) {
            try {
                return String.fromCodePoint(parseInt(raw, 16));
            } catch (e) {
                return "";
            }
        }
        if (raw.length <= 4 && raw.indexOf("/") < 0 && raw.indexOf(":") < 0) {
            return raw;
        }
        return "";
    }

    blockIconOf(id) {
        const item = this.tree ? this.tree.meta.get(id) : null;
        const type = String((item && item.type) || "");
        if (!type || type === "d") {
            return "";
        }
        const subtype = String((item && item.subtype) || "").toLowerCase();
        if (type === "h") {
            return /^h[1-6]$/.test(subtype) ? "icon" + subtype.toUpperCase() : "iconHeadings";
        }
        if (type === "l") {
            if (subtype === "t") {
                return "iconCheck";
            }
            if (subtype === "o") {
                return "iconOrderedList";
            }
            return "iconList";
        }
        if (type === "i") {
            // 列表项按子类型细分：待办条目用复选框图标，有序条目用有序列表图标
            if (subtype === "t") {
                return "iconCheck";
            }
            if (subtype === "o") {
                return "iconOrderedList";
            }
            return "iconListItem";
        }
        const map = {
            p: "iconParagraph",
            b: "iconQuote",
            c: "iconCode",
            t: "iconTable",
            m: "iconMath",
            s: "iconSuper",
            av: "iconDatabase",
            html: "iconHTML5",
            iframe: "iconGlobe",
            video: "iconVideo",
            audio: "iconRecord",
            widget: "iconBoth",
            query_embed: "iconSQL",
            tb: "iconLine",
            custom: "iconPlugin",
        };
        return map[type] || "iconParagraph";
    }

    /* ------------------------------ sorting ------------------------------ */

    metricValue(id, key) {
        const item = this.metricMap.get(id);
        return item ? item[key] : 0;
    }

    compare(a, b) {
        const tree = this.tree;
        const folderA = this.hasKidsOf(a);
        const folderB = this.hasKidsOf(b);
        if (folderA !== folderB) {
            return folderA ? -1 : 1;
        }
        const mode = this.settings.sort;
        const nameA = String(this.labelOf(a) || "");
        const nameB = String(this.labelOf(b) || "");
        const byName = () => nameA.localeCompare(nameB, "zh");
        if (mode === "name-desc") {
            return nameB.localeCompare(nameA, "zh");
        }
        if (mode === "kids-desc") {
            return (this.kidsOf(b).length - this.kidsOf(a).length) || byName();
        }
        if (mode === "updated-desc" || mode === "updated-asc") {
            const itemA = tree.meta.get(a);
            const itemB = tree.meta.get(b);
            const ta = this.parseTime(itemA ? itemA.updated : "");
            const tb = this.parseTime(itemB ? itemB.updated : "");
            return (mode === "updated-desc" ? tb - ta : ta - tb) || byName();
        }
        if (mode === "created-desc" || mode === "created-asc") {
            const itemA = tree.meta.get(a);
            const itemB = tree.meta.get(b);
            const ta = this.parseTime(itemA ? itemA.created : "");
            const tb = this.parseTime(itemB ? itemB.created : "");
            return (mode === "created-desc" ? tb - ta : ta - tb) || byName();
        }
        if (mode === "thermal") {
            return (this.metricValue(b, "thermal") - this.metricValue(a, "thermal")) || byName();
        }
        if (mode === "rot") {
            return (this.metricValue(b, "rot") - this.metricValue(a, "rot")) || byName();
        }
        if (mode === "gravity") {
            return (this.metricValue(b, "gravity") - this.metricValue(a, "gravity")) || byName();
        }
        return byName();
    }

    /* ------------------------------ render ------------------------------ */

    ctxOf(parentId, id) {
        return (parentId || "root") + " > " + id;
    }

    isExpanded(ctx, id) {
        return this.expanded.has(ctx) || this.expanded.has(id);
    }

    walk(id, depth, path, parentId) {
        if (this.flat.length >= FLAT_LIMIT) {
            return;
        }
        const kids = this.kidsOf(id).filter((kid) => !path.includes(kid));
        if (this.isBucketId(id)) {
            kids.sort((a, b) => String(this.labelOf(a)).localeCompare(String(this.labelOf(b)), "zh"));
        } else {
            kids.sort((a, b) => this.compare(a, b));
        }
        const ctx = this.ctxOf(parentId, id);
        const open = this.isExpanded(ctx, id);
        this.flat.push({
            id: id,
            depth: depth,
            ctx: ctx,
            parentId: parentId,
            hasKids: kids.length > 0,
            kidCount: kids.length,
            tag: "",
        });
        if (open) {
            kids.forEach((kid) => this.walk(kid, depth + 1, path.concat([kid]), id));
        }
    }

    scheduleSearch() {
        if (this.searchTimer) {
            clearTimeout(this.searchTimer);
        }
        this.searchSeq += 1;
        if (!this.search) {
            this.searchRows = [];
            this.searchNames = new Map();
            this.render();
            return;
        }
        this.searchTimer = setTimeout(() => {
            this.searchTimer = null;
            this.runSearch().catch(() => {
            });
        }, 250);
    }

    async runSearch() {
        // 搜索刻意不做 notebook / exclude / hidden 过滤：保持全库范围，
        // 被隐藏或排除的文档仍能通过搜索找到并恢复
        const query = String(this.search || "").trim();
        if (!query) {
            this.searchRows = [];
            this.searchNames = new Map();
            this.render();
            return;
        }
        const seq = ++this.searchSeq;
        try {
            // 复用原生全局搜索接口：中文分词、相关度排序、分页都由思源处理
            const res = await fetchSyncPost("/api/search/fullTextSearchBlock", {
                query: query,
                method: 0,
                types: {document: true},
                paths: [],
                groupBy: 0,
                orderBy: 0,
                page: 1,
                pageSize: 200,
            });
            if (seq !== this.searchSeq) {
                return;
            }
            const blocks = res && res.code === 0 && res.data && Array.isArray(res.data.blocks)
                ? res.data.blocks : [];
            this.searchRows = blocks.map((row) => {
                const id = String((row && row.id) || "");
                // 原生返回带 <mark> 高亮的片段，展示时去掉标签
                const name = String((row && row.content) || "").replace(/<\/?mark>/g, "")
                    || String((row && row.hPath) || "")
                    || id;
                const ial = row && row.ial;
                const hidden = !!(ial && typeof ial === "object"
                    && String(ial[HIDDEN_ATTR] || "") === "1");
                return {id: id, name: name, hidden: hidden};
            }).filter((row) => row.id);
            this.searchNames = new Map(this.searchRows.map((row) => [row.id, row.name]));
        } catch (e) {
            if (seq !== this.searchSeq) {
                return;
            }
            this.searchRows = [];
            this.searchNames = new Map();
        }
        if (this.disposed) {
            return;
        }
        this.render();
    }

    noteRow(id, text, depth, error) {
        return {
            id: id,
            depth: depth || 0,
            ctx: "note",
            parentId: "",
            hasKids: false,
            kidCount: 0,
            tag: "",
            note: text,
            noteError: !!error,
        };
    }

    renderPinsIntoFlat() {
        if (!this.tree) {
            return;
        }
        const pins = this.pinIds.filter((id) => !this.isHidden(id));
        pins.forEach((id) => {
            const pref = this.pinPref(id);
            const startIndex = this.flat.length;
            const mode = String(pref.expandMode || "");
            if (mode === "headings") {
                const ctx = this.ctxOf("", id);
                const open = !pref.hideChildren && this.isExpanded(ctx, id);
                this.flat.push({
                    id: id,
                    depth: 0,
                    ctx: ctx,
                    parentId: "",
                    hasKids: !pref.hideChildren,
                    kidCount: 0,
                    tag: "",
                    pin: true,
                    open: open,
                });
                if (open) {
                    const cachedHeads = this.headingCache.get(id);
                    // 文档更新后大纲可能已变化：后台刷新，先保留旧大纲避免闪烁
                    if (cachedHeads && cachedHeads.updated !== this.docStamp(id)) {
                        this.loadPinHeadings(id, true);
                    }
                    if (cachedHeads) {
                        const nodes = cachedHeads.list.map((head, index) => ({
                            key: head.id || (id + "#" + index),
                            level: head.level,
                            title: head.title,
                            targetId: head.id || "",
                            parentKey: "",
                            kids: [],
                        }));
                        const stack = [];
                        nodes.forEach((node) => {
                            while (stack.length > 0 && stack[stack.length - 1].level >= node.level) {
                                stack.pop();
                            }
                            node.parentKey = stack.length > 0 ? stack[stack.length - 1].key : "";
                            if (stack.length > 0) {
                                stack[stack.length - 1].kids.push(node);
                            }
                            stack.push(node);
                        });
                        const walkHeads = (list, depth) => {
                            list.forEach((node) => {
                                const ctx = "pin:" + id + ":" + node.key;
                                const open = node.kids.length > 0 && this.isExpanded(ctx, node.key);
                                this.flat.push({
                                    id: node.key,
                                    depth: Math.min(6, depth),
                                    ctx: ctx,
                                    parentId: id,
                                    hasKids: node.kids.length > 0,
                                    kidCount: node.kids.length,
                                    level: node.level,
                                    name: node.title,
                                    heading: true,
                                    docId: id,
                                    targetId: node.targetId,
                                    noDrag: true,
                                    open: open,
                                });
                                if (open && node.kids.length > 0) {
                                    walkHeads(node.kids, depth + 1);
                                }
                            });
                        };
                        walkHeads(nodes.filter((node) => node.parentKey === ""), 1);
                    } else {
                        this.loadPinHeadings(id);
                    }
                }
            } else if (pref.hideChildren) {
                this.flat.push({
                    id: id,
                    depth: 0,
                    ctx: this.ctxOf("", id),
                    parentId: "",
                    hasKids: false,
                    kidCount: 0,
                    tag: "",
                    pin: true,
                });
            } else {
                this.walk(id, 0, [id], "");
            }
            if (this.flat[startIndex]) {
                this.flat[startIndex].pin = true;
            }
        });
    }

    render(force) {
        if (!this.listEl) {
            return;
        }
        this.flat = [];
        const tree = this.tree;
        if (!tree) {
            this.paint(force);
            return;
        }

        if (tree.ids.size === 0 && tree.synthetic.size === 0
            && !(Array.isArray(this.dirRoots) && this.dirRoots.length > 0)) {
            this.paint(force);
            return;
        }

        if (this.search) {
            const rows = this.searchRows || [];
            if (rows.length === 0) {
                this.flat.push(this.noteRow(SID_SEARCH_EMPTY, this.t("searchEmpty", "No matching documents"), 0));
                this.paint(force);
                return;
            }
            rows.forEach((row) => {
                this.flat.push({
                    id: row.id,
                    depth: 0,
                    ctx: this.ctxOf("search", row.id),
                    parentId: "",
                    hasKids: false,
                    kidCount: 0,
                    tag: "",
                    name: row.name,
                    hl: this.search,
                });
            });
            if (rows.length >= 200) {
                this.flat.push(this.noteRow(SID_SEARCH_MORE,
                    this.t("searchTruncated", "Only the first 200 results are shown"), 0));
            }
            this.paint(force);
            return;
        }

        this.renderPinsIntoFlat();
        const pinCount = this.flat.length;
        const roots = tree.roots.slice();
        roots.sort((a, b) => this.compare(a, b));
        roots.forEach((id) => this.walk(id, 0, [id], ""));
        Array.from(tree.synthetic.keys()).forEach((sid) => {
            const bucketItems = tree.kids.get(sid) || [];
            const bucketCtx = this.ctxOf("", sid);
            this.flat.push({
                id: sid,
                depth: 0,
                ctx: bucketCtx,
                parentId: "",
                hasKids: true,
                kidCount: bucketItems.length,
                tag: "",
            });
            if (!this.isExpanded(bucketCtx, sid)) {
                return;
            }
            const leafOnly = this.bucketHideChildren(sid);
            bucketItems.forEach((kid) => {
                if (leafOnly) {
                    this.flat.push({
                        id: kid,
                        depth: 1,
                        ctx: this.ctxOf(sid, kid),
                        parentId: sid,
                        hasKids: false,
                        kidCount: 0,
                        tag: "",
                    });
                } else {
                    this.walk(kid, 1, [kid], sid);
                }
            });
        });
        const firstCustom = this.flat.findIndex((item) => this.isBucketId(item.id));
        if (firstCustom >= 0) {
            this.flat[firstCustom].sepTop = true;
        }
        if (pinCount > 0 && this.flat.length > pinCount) {
            this.flat[pinCount].sepTop = true;
        }
        // 元数据没到位的行先不画，避免闪出一串文档 id
        if (this.fillPendingNames()) {
            return;
        }
        this.paint(force);
        this.scheduleSnapshot();
    }

    fillPendingNames() {
        const pending = [];
        this.flat.forEach((item) => {
            if (!item || item.heading || item.note || item.name) {
                return;
            }
            const id = String(item.id || "");
            if (!ID_RE.test(id)) {
                return;
            }
            if (this.tree && this.tree.synthetic && this.tree.synthetic.has(id)) {
                return;
            }
            if (this.metaCache.has(id) || this.metaMiss.has(id) || this.namePending.has(id)
                || (this.nameTry.get(id) || 0) >= 2) {
                return;
            }
            pending.push(id);
        });
        if (pending.length === 0) {
            return false;
        }
        pending.forEach((id) => {
            this.namePending.add(id);
            this.nameTry.set(id, (this.nameTry.get(id) || 0) + 1);
        });
        this.fetchMetaFast(pending).then(() => {
            pending.forEach((id) => this.namePending.delete(id));
            this.render();
        }).catch(() => {
            pending.forEach((id) => this.namePending.delete(id));
        });
        return true;
    }

    paint(force) {
        const sig = this.flatSignature();
        if (!force && sig === this.lastFlatSig) {
            return;
        }
        this.lastFlatSig = sig;
        this.renderWindow();
    }

    rowKey(item) {
        if (item.note) {
            return "n:" + item.depth + ":" + item.note + (item.noteError ? "!" : "");
        }
        const id = String(item.id);
        const tree = this.tree;
        const synthetic = tree && tree.synthetic ? tree.synthetic.get(id) : null;
        const rawName = synthetic ? synthetic.label : (item.name || this.labelOf(id));
        const label = String(rawName);
        const open = item.open !== undefined ? !!item.open : this.isExpanded(item.ctx, id);
        let iconKey;
        if (item.heading) {
            iconKey = "H" + (Number(item.level) || 0);
        } else if (synthetic) {
            iconKey = "s:" + (synthetic.icon || "") + ":" + (synthetic.emoji || "");
        } else {
            iconKey = this.blockIconOf(id) + ":" + this.iconOf(id);
        }
        // 图标开关会改变行结构，必须计入签名，否则切换后签名不变、界面不重绘
        if (this.settings.showIcon === false) {
            iconKey = "off";
        }
        return [id, item.ctx, item.depth, item.parentId || "", label, item.hl || "",
            item.hasKids ? 1 : 0, item.kidCount, open ? 1 : 0,
            item.pin ? 1 : 0, item.heading ? 1 : 0, item.sepTop ? 1 : 0,
            this.selected === id ? "S" : "", this.multi.has(id) ? "M" : "", iconKey].join("\u0001");
    }

    flatSignature() {
        let hash = 7;
        const keys = new Array(this.flat.length);
        this.flat.forEach((item, index) => {
            const key = this.rowKey(item);
            keys[index] = key;
            for (let i = 0; i < key.length; i++) {
                hash = (hash * 31 + key.charCodeAt(i)) | 0;
            }
            hash = (hash * 31 + 1) | 0;
        });
        this.keyCache = keys;
        return hash + ":" + this.flat.length;
    }

    setInnerHeight(px) {
        const value = px + "px";
        if (this.lastInnerHeight === value) {
            return;
        }
        this.lastInnerHeight = value;
        this.innerEl.style.height = value;
    }

    renderWindow() {
        if (!this.winEl || !this.innerEl) {
            return;
        }
        const total = this.flat.length;
        const rowH = this.rowH || 28;
        this.setInnerHeight(Math.max(total * rowH, 40));
        if (total === 0) {
            this.rowEls = [];
            this.rowKeys = [];
            this.winStart = 0;
            this.winEnd = 0;
            const empty = document.createElement("div");
            empty.className = "b3-list--empty";
            empty.textContent = this.t("emptyHint",
                "暂无内容。在文档首块写 ((父文档 '标题')) 即可建立父子关系");
            this.winEl.replaceChildren(empty);
            return;
        }
        let start = 0;
        let end = total;
        if (total > VIRTUAL_MIN) {
            const scrollTop = this.listEl ? this.listEl.scrollTop : 0;
            const height = this.listEl && this.listEl.clientHeight ? this.listEl.clientHeight : 400;
            start = Math.max(0, Math.floor(scrollTop / rowH) - 10);
            end = Math.min(total, start + Math.ceil(height / rowH) + 20);
        }
        const top = (start * rowH) + "px";
        if (this.lastWinTop !== top) {
            this.lastWinTop = top;
            this.winEl.style.top = top;
        }
        // 复用签名未变的行节点，只替换真正变化的行，避免刷新时整块重建造成闪烁
        const oldEls = this.rowEls || [];
        const oldKeys = this.rowKeys || [];
        // 复用 paint 时算好的行 key，避免可见行二次计算
        const cache = this.keyCache && this.keyCache.length === total ? this.keyCache : null;
        const keys = [];
        for (let i = start; i < end; i++) {
            keys.push(cache ? cache[i] : this.rowKey(this.flat[i]));
        }
        const sameWindow = this.winStart === start && this.winEnd === end
            && oldEls.length === keys.length
            && keys.every((key, index) => key === oldKeys[index]);
        if (sameWindow) {
            return;
        }
        const nextEls = [];
        const nextKeys = [];
        const frag = document.createDocumentFragment();
        for (let i = start; i < end; i++) {
            const item = this.flat[i];
            const key = keys[i - start];
            const index = i - start;
            let el = null;
            if (oldKeys[index] === key && oldEls[index]) {
                el = oldEls[index];
            }
            if (!el) {
                el = this.buildItem(item);
            }
            nextEls.push(el);
            nextKeys.push(key);
            frag.appendChild(el);
        }
        this.rowEls = nextEls;
        this.rowKeys = nextKeys;
        this.winStart = start;
        this.winEnd = end;
        this.winEl.replaceChildren(frag);
        if (!this.rowH && this.winEl.firstElementChild) {
            const measured = this.winEl.firstElementChild.offsetHeight || 28;
            this.rowH = Math.min(Math.max(measured, 20), 60);
            // 实测行高后立即用真实高度修正占位，避免下一次刷新才改变高度造成跳动
            this.setInnerHeight(Math.max(total * this.rowH, 40));
        }
    }

    buildItem(item) {
        if (item.note) {
            const note = document.createElement("li");
            note.className = "b3-list-item ft__on-surface ft__smaller"
                + (item.noteError ? " ft__error" : "");
            note.textContent = String(item.note);
            if (item.depth) {
                note.style.marginLeft = (item.depth * 16) + "px";
            }
            return note;
        }
        const tree = this.tree;
        const id = item.id;
        const kind = this.nodeKindOf(item, id);
        const caps = this.nodeCapabilities(kind);
        const synthetic = tree && tree.synthetic ? tree.synthetic.get(id) : null;
        const blockIcon = !synthetic && !item.heading ? this.blockIconOf(id) : "";
        const syntheticEmoji = synthetic && synthetic.emoji ? this.emojiFromCode(synthetic.emoji) : "";
        const emoji = blockIcon ? "" : (syntheticEmoji || (synthetic ? "" : (item.icon || this.iconOf(id))));
        const rawName = synthetic ? synthetic.label : (item.name || this.labelOf(id));
        const label = String(rawName);
        const open = item.open !== undefined ? !!item.open : this.isExpanded(item.ctx, id);

        const el = document.createElement("li");
        const active = this.selected === id;
        el.className = "b3-list-item b3-list-item--hide-action"
            + (active ? " b3-list-item--focus" : "")
            + (this.multi.has(id) ? " abstract-tree__multi" : "")
            + (item.sepTop ? " abstract-tree__sep-top" : "");
        el.dataset.id = id;
        el.dataset.kind = kind;
        el.setAttribute("role", "treeitem");
        el.setAttribute("aria-level", String(item.depth + 1));
        el.setAttribute("aria-selected", active ? "true" : "false");
        if (item.hasKids) {
            el.setAttribute("aria-expanded", open ? "true" : "false");
        }
        el.dataset.parent = item.parentId || "";
        el.dataset.ctx = item.ctx;
        if (item.pin) {
            el.dataset.pin = "1";
        }
        if (item.heading) {
            el.dataset.heading = "1";
            el.dataset.doc = item.docId || "";
            el.dataset.target = item.targetId || "";
        }
        const indent = item.depth * 16;
        el.dataset.depth = String(item.depth);
        el.style.marginLeft = indent + "px";
        const dragAllowed = !this.mobile && !item.noDrag
            && ((kind === "bucket" && id !== SID_ORPHAN) || (caps.drag && !synthetic));
        if (dragAllowed) {
            el.setAttribute("draggable", "true");
        }

        const arrow = item.hasKids
            ? '<svg class="b3-list-item__arrow' + (open ? " b3-list-item__arrow--open" : "")
            + '"><use xlink:href="#iconRight"></use></svg>'
            : "";
        const graphic = 'class="b3-list-item__graphic" data-doc-icon="1" style="width:16px;height:16px;font-size:16px"';
        const graphicStatic = 'class="b3-list-item__graphic" style="width:16px;height:16px;font-size:16px"';
        // showIcon 关闭时不渲染图标占位，行内只保留展开箭头与标题
        let iconHtml = "";
        if (this.settings.showIcon !== false) {
            if (item.heading) {
                const level = Number(item.level) || 0;
                const headIcon = level >= 1 && level <= 6 ? "iconH" + level : "iconHeadings";
                iconHtml = '<span ' + graphicStatic + '><svg><use xlink:href="#' + headIcon + '"></use></svg></span>';
            } else if (emoji) {
                iconHtml = '<span ' + graphic + ' data-emoji="1"></span>';
            } else {
                const icon = synthetic ? synthetic.icon : (blockIcon || "iconFile");
                iconHtml = '<span ' + (blockIcon ? graphicStatic : graphic)
                    + '><svg><use xlink:href="#' + icon + '"></use></svg></span>';
            }
        }
        el.innerHTML = '<span class="b3-list-item__toggle'
            + (item.hasKids ? " b3-list-item__toggle--hl" : "")
            + '">' + arrow + '</span>'
            + iconHtml
            + '<span class="b3-list-item__text"></span>'
            + '<span class="b3-list-item__action" role="button" tabindex="0"><svg><use xlink:href="#iconMore"></use></svg></span>';
        const emojiEl = el.querySelector("[data-emoji]");
        if (emojiEl) {
            emojiEl.textContent = emoji;
        }
        const text = el.querySelector(".b3-list-item__text");
        if (text) {
            if (item.hl) {
                const query = String(item.hl);
                const pos = label.toLowerCase().indexOf(query.toLowerCase());
                if (pos >= 0) {
                    text.appendChild(document.createTextNode(label.slice(0, pos)));
                    const mark = document.createElement("span");
                    mark.className = "abstract-tree__hl";
                    mark.textContent = label.slice(pos, pos + query.length);
                    text.appendChild(mark);
                    text.appendChild(document.createTextNode(label.slice(pos + query.length)));
                } else {
                    text.textContent = label;
                }
            } else {
                text.textContent = label;
            }
            text.setAttribute("title", label);
        }
        return el;
    }

    reveal(id) {
        if (!this.listEl) {
            return;
        }
        let index = -1;
        if (this.lastCtx) {
            index = this.flat.findIndex((item) => item.id === id && item.ctx === this.lastCtx);
        }
        if (index < 0) {
            index = this.flat.findIndex((item) => item.id === id);
        }
        this.selected = id;
        const rowH = this.rowH || 28;
        this.listEl.scrollTop = Math.max(0, index * rowH - 100);
        this.paint(true);
        const node = this.winEl ? this.winEl.querySelector('[data-id="' + id + '"]') : null;
        if (node) {
            const height = this.listEl.clientHeight || 0;
            const base = parseInt(this.winEl.style.top, 10) || 0;
            const target = Math.max(0, base + node.offsetTop - Math.max(0, (height - node.offsetHeight) / 2));
            this.listEl.scrollTop = target;
        }
    }

    // 定位当前文档：展开祖先并把当前文档滚动到视野内
    locateActiveDoc() {
        const id = this.currentDocId();
        if (!id || !this.tree) {
            showMessage(this.t("nothingToFocus", "当前文档不在树中"));
            return;
        }
        if (!this.isDocId(id)) {
            showMessage(this.t("focusMissing", "当前文档不在树中"), 3000);
            return;
        }
        const changed = this.expandAncestors(id);
        if (changed) {
            this.render();
        }
        this.reveal(id);
    }

    // 折叠某节点的整棵子树（含各层展开状态），用于同级手风琴
    collapseBranch(nodeId, parentId, seen) {
        if (!nodeId || seen.has(nodeId)) {
            return;
        }
        seen.add(nodeId);
        this.expanded.delete(this.ctxOf(parentId, nodeId));
        this.expanded.delete(nodeId);
        this.kidsOf(nodeId).forEach((kid) => this.collapseBranch(kid, nodeId, seen));
    }

    // 展开某文档时折叠其他同级文档的子树（主树区手风琴）
    collapseSiblings(id, parentId) {
        if (!this.tree) {
            return;
        }
        const siblings = parentId ? this.kidsOf(parentId) : (this.tree.roots || []);
        const seen = new Set([id]);
        siblings.forEach((sib) => {
            if (sib !== id) {
                this.collapseBranch(sib, parentId, seen);
            }
        });
    }

    expandAll() {
        if (!this.tree) {
            return;
        }
        const queue = [];
        const roots = this.tree.roots;
        roots.forEach((id) => queue.push([id, ""]));
        let count = 0;
        let head = 0;
        while (head < queue.length && count < 3000) {
            const pair = queue[head];
            head += 1;
            const id = pair[0];
            const parentId = pair[1];
            const kids = this.kidsOf(id);
            if (kids.length > 0) {
                this.expanded.add(this.ctxOf(parentId, id));
            }
            kids.forEach((kid) => queue.push([kid, id]));
            count += 1;
        }
        this.saveState();
        this.render();
    }

    /* ------------------------------ events ------------------------------ */

    clearDragClasses() {
        this.lastDropEl = null;
        this.lastDropZone = "";
        if (!this.listEl) {
            return;
        }
        this.listEl.querySelectorAll(".b3-list-item").forEach((el) => {
            el.classList.remove("abstract-tree__drop", "abstract-tree__drop-before", "abstract-tree__drop-after", "abstract-tree__drop-deny");
        });
    }

    dropZoneOf(event, item, flat) {
        const rect = item.getBoundingClientRect();
        if (!rect.height) {
            return "inside";
        }
        const ratio = (event.clientY - rect.top) / rect.height;
        if (flat) {
            return ratio < 0.5 ? "before" : "after";
        }
        if (ratio < 0.25) {
            return "before";
        }
        if (ratio > 0.75) {
            return "after";
        }
        return "inside";
    }

    bindListEvents() {
        const body = this.listEl;
        if (!body) {
            return;
        }

        body.addEventListener("click", (event) => {
            const item = event.target.closest(".b3-list-item");
            if (!item || !item.dataset.id) {
                return;
            }
            const id = item.dataset.id;
            if (id === SID_SEARCH_MORE) {
                return;
            }
            const ctx = item.dataset.ctx || this.ctxOf(item.dataset.parent || "", id);
            if (event.target.closest("[data-doc-icon]")) {
                event.stopPropagation();
                if (this.isBucketId(id)) {
                    const iconBucket = (this.settings.buckets || []).find((entry) => entry.id === this.bucketIdOf(id));
                    if (iconBucket) {
                        this.openBucketIcon(iconBucket, {x: event.clientX, y: event.clientY});
                    }
                } else {
                    this.openIcon(id, {x: event.clientX, y: event.clientY});
                }
                return;
            }
            if (item.dataset.heading === "1"
                && !event.target.closest(".b3-list-item__toggle")
                && !event.target.closest(".b3-list-item__action")) {
                event.preventDefault();
                this.selected = id;
                this.paint(true);
                this.openDocAndReveal(item.dataset.doc || "", item.dataset.target || "");
                return;
            }
            const multiKey = event.ctrlKey || event.metaKey;
            if (event.target.closest(".b3-list-item__action")) {
                event.stopPropagation();
                this.showItemMenu(event, item);
                return;
            }
            if (event.target.closest(".b3-list-item__toggle")) {
                if (this.isBucketId(id)) {
                    this.toggleBucket(id, ctx);
                    return;
                }
                if (this.isExpanded(ctx, id)) {
                    this.expanded.delete(ctx);
                    this.expanded.delete(id);
                } else {
                    // 主树区手风琴：展开时折叠其他同级文档的子树（置顶行不参与）
                    if (item.dataset.pin !== "1") {
                        this.collapseSiblings(id, item.dataset.parent || "");
                    }
                    this.expanded.add(ctx);
                }
                this.saveState();
                this.render();
                return;
            }
            if (this.isBucketId(id)) {
                this.selected = id;
                this.toggleBucket(id, ctx);
                return;
            }
            if (multiKey) {
                if (this.multi.has(id)) {
                    this.multi.delete(id);
                } else {
                    this.multi.add(id);
                }
                this.selected = id;
                this.paint(true);
                return;
            }
            if (this.multi.size > 0) {
                this.multi.clear();
            }
            this.selected = id;
            this.lastCtx = ctx;
            this.paint(true);
            if (item.dataset.kind === "block") {
                // 块结果：打开所属文档并定位到该块
                this.openDocAndReveal(this.toDoc(id), id);
            } else {
                this.openDoc(id);
            }
        });

        body.addEventListener("contextmenu", (event) => {
            // 移动端长按由 touchstart 计时器统一处理，避免 contextmenu 先弹一次、随后的 click 又把它关掉
            if (this.mobile) {
                event.preventDefault();
                return;
            }
            const item = event.target.closest(".b3-list-item");
            if (!item) {
                event.preventDefault();
                this.showBackgroundMenu(event);
                return;
            }
            const id = item.dataset.id;
            if (!id) {
                event.preventDefault();
                return;
            }
            event.preventDefault();
            if (this.multi.size > 1 && this.multi.has(id)
                && item.dataset.heading !== "1" && item.dataset.pin !== "1"
                && !this.isBucketId(id)) {
                this.showMultiMenu(event);
                return;
            }
            this.showItemMenu(event, item);
        });

        body.addEventListener("keydown", (event) => {
            if (!this.flat.length) {
                return;
            }
            const index = this.flat.findIndex((item) => item.id === this.selected);
            const current = index >= 0 ? this.flat[index] : null;
            if (event.key === "ArrowDown") {
                event.preventDefault();
                const next = this.flat[Math.min(this.flat.length - 1, index + 1)];
                if (next) {
                    this.selected = next.id;
                    this.lastCtx = next.ctx;
                    this.reveal(next.id);
                }
            } else if (event.key === "ArrowUp") {
                event.preventDefault();
                const prev = this.flat[Math.max(0, index - 1)];
                if (prev) {
                    this.selected = prev.id;
                    this.lastCtx = prev.ctx;
                    this.reveal(prev.id);
                }
            } else if (event.key === "ArrowRight") {
                if (!current) {
                    return;
                }
                event.preventDefault();
                if (current.hasKids && !this.isExpanded(current.ctx, current.id)) {
                    if (!current.pin) {
                        this.collapseSiblings(current.id, current.parentId || "");
                    }
                    this.expanded.add(current.ctx);
                    this.saveState();
                    this.render();
                    this.reveal(current.id);
                }
            } else if (event.key === "ArrowLeft") {
                if (!current) {
                    return;
                }
                event.preventDefault();
                if (this.isExpanded(current.ctx, current.id)) {
                    this.expanded.delete(current.ctx);
                    this.saveState();
                    this.render();
                    this.reveal(current.id);
                } else if (current.parentId) {
                    this.reveal(current.parentId);
                }
            } else if (event.key === "Enter") {
                if (!current) {
                    return;
                }
                event.preventDefault();
                const meta = this.tree ? this.tree.meta.get(current.id) : null;
                if (meta && meta.type !== "d" && meta.root_id) {
                    this.openDocAndReveal(String(meta.root_id), current.id);
                } else {
                    this.openDoc(current.id);
                }
            }
        });

        body.addEventListener("dragstart", (event) => {
            const item = event.target.closest(".b3-list-item");
            if (!item || !item.dataset.id) {
                return;
            }
            const id = item.dataset.id;
            const isBucket = this.isBucketId(id);
            this.dragId = id;
            this.dragFrom = item.dataset.parent || "";
            this.dragPin = !isBucket && item.dataset.pin === "1";
            this.dragBucket = isBucket;
            if (event.dataTransfer) {
                event.dataTransfer.setData("text/plain", this.dragId);
                event.dataTransfer.effectAllowed = "move";
            }
        });

        body.addEventListener("dragover", (event) => {
            if (!this.dragId) {
                return;
            }
            const item = event.target.closest(".b3-list-item");
            if (!item) {
                event.preventDefault();
                return;
            }
            if (item.dataset.id === this.dragId) {
                return;
            }
            if (this.dragBucket) {
                // 动态桶只在桶区内部排序
                if (!this.isBucketId(item.dataset.id)) {
                    return;
                }
            } else if (this.dragPin) {
                if (item.dataset.pin !== "1") {
                    return;
                }
            } else if (this.isBucketId(item.dataset.id) && item.dataset.id !== SID_ORPHAN) {
                return;
            }
            event.preventDefault();
            // 置顶与动态桶都是平铺列表，只区分前后
            const flat = this.dragBucket || this.dragPin || item.dataset.pin === "1";
            const zone = this.dropZoneOf(event, item, flat);
            // 同一行同一区域不重复清/加 class，减少 dragover 高频 DOM 操作
            if (this.lastDropEl !== item || this.lastDropZone !== zone) {
                this.clearDragClasses();
                this.lastDropEl = item;
                this.lastDropZone = zone;
                item.classList.add(zone === "inside" ? "abstract-tree__drop"
                    : (zone === "before" ? "abstract-tree__drop-before" : "abstract-tree__drop-after"));
            }
            this.dropId = item.dataset.id;
            this.dropZone = zone;
            if (this.settings.expandTargetOnDrop && zone === "inside" && item.dataset.ctx
                && !this.isExpanded(item.dataset.ctx, this.dropId)) {
                const hoverCtx = item.dataset.ctx;
                if (this.hoverTimer) {
                    clearTimeout(this.hoverTimer);
                }
                this.hoverTimer = setTimeout(() => {
                    this.hoverTimer = null;
                    if (this.disposed) {
                        return;
                    }
                    this.expanded.add(hoverCtx);
                    this.saveState();
                    this.render();
                }, 500);
            }
        });

        body.addEventListener("dragleave", () => {
            if (this.hoverTimer) {
                clearTimeout(this.hoverTimer);
                this.hoverTimer = null;
            }
        });

        let pressTimer = 0;
        let pressRow = null;
        let pressPos = null;
        let pressHold = null;
        let suppressClickUntil = 0;
        const resetPress = () => {
            if (pressTimer) {
                clearTimeout(pressTimer);
                pressTimer = 0;
            }
            pressRow = null;
            pressPos = null;
            pressHold = null;
        };
        body.addEventListener("touchstart", (event) => {
            const item = event.target.closest(".b3-list-item");
            const touch = event.touches && event.touches[0] ? event.touches[0] : null;
            // 空白处也允许长按（弹出新建菜单）
            pressRow = item && item.dataset.id ? item : null;
            pressPos = touch ? {x: touch.clientX, y: touch.clientY} : {x: 16, y: 100};
            pressHold = null;
            if (pressTimer) {
                clearTimeout(pressTimer);
            }
            pressTimer = setTimeout(() => {
                pressTimer = 0;
                // 长按成立：先记住位置，等手指抬起后再弹菜单
                pressHold = {row: pressRow, pos: pressPos || {x: 16, y: 100}};
            }, 500);
        }, {passive: true});
        body.addEventListener("touchmove", (event) => {
            const touch = event.touches && event.touches[0] ? event.touches[0] : null;
            if (!pressPos || !touch || (event.touches && event.touches.length > 1)) {
                return;
            }
            if (Math.abs(touch.clientX - pressPos.x) > 10 || Math.abs(touch.clientY - pressPos.y) > 10) {
                resetPress();
            }
        }, {passive: true});
        body.addEventListener("touchend", () => {
            const hold = pressHold;
            resetPress();
            if (!hold || this.disposed) {
                return;
            }
            // 抑制长按抬起后紧随的 click，避免它被当成“点击外部”立刻关闭菜单
            suppressClickUntil = Date.now() + 600;
            setTimeout(() => {
                if (this.disposed) {
                    return;
                }
                const fake = {clientX: hold.pos.x, clientY: hold.pos.y};
                if (hold.row) {
                    this.showItemMenu(fake, hold.row);
                } else {
                    this.showBackgroundMenu(fake);
                }
            }, 80);
        }, {passive: true});
        body.addEventListener("touchcancel", resetPress, {passive: true});
        body.addEventListener("click", (event) => {
            if (Date.now() < suppressClickUntil) {
                event.stopPropagation();
                event.preventDefault();
            }
        }, true);

        body.addEventListener("drop", (event) => {
            const childId = this.dragId;
            const fromId = this.dragFrom;
            const zone = this.dropZone;
            const dragPin = this.dragPin;
            const dragBucket = this.dragBucket;
            this.clearDragClasses();
            this.dragId = "";
            this.dragFrom = "";
            this.dragPin = false;
            this.dragBucket = false;
            this.dropId = "";
            this.dropZone = "";
            if (!childId) {
                return;
            }
            event.preventDefault();
            const item = event.target.closest(".b3-list-item");
            if (dragBucket) {
                if (!item) {
                    return;
                }
                const targetId = item.dataset.id;
                if (!this.isBucketId(targetId) || targetId === childId) {
                    return;
                }
                this.moveBucketTo(this.bucketIdOf(childId), this.bucketIdOf(targetId),
                    zone === "before" ? "before" : "after");
                return;
            }
            const targetPin = !!(item && item.dataset.pin === "1");
            if (dragPin) {
                // 拖到空白处不做处理；取消置顶只走菜单
                if (!item || !targetPin) {
                    return;
                }
                this.movePinTo(childId, item.dataset.id, zone === "before" ? "before" : "after");
                return;
            }
            if (targetPin) {
                this.movePinTo(childId, item.dataset.id, zone === "before" ? "before" : "after");
                return;
            }
            if (!item) {
                if (fromId) {
                    this.requestDetach(childId, fromId);
                }
                return;
            }
            const targetId = item.dataset.id;
            if (!targetId || (this.isBucketId(targetId) && targetId !== SID_ORPHAN)) {
                return;
            }
            const append = event.ctrlKey || event.metaKey;
            if (zone === "inside" || !zone) {
                this.requestMove(childId, fromId, targetId, append);
                return;
            }
            const targetParent = item.dataset.parent || "";
            if (!targetParent) {
                if (fromId) {
                    this.requestDetach(childId, fromId);
                }
                return;
            }
            this.requestMove(childId, fromId, targetParent, append, targetId);
        });
    }

    openDoc(id) {
        const errors = [];
        if (this.mobile) {
            let opener = null;
            try {
                if (typeof openMobileFileById === "function") {
                    opener = openMobileFileById;
                } else if (window.siyuan && typeof window.siyuan.openMobileFileById === "function") {
                    opener = window.siyuan.openMobileFileById;
                } else if (typeof window.openMobileFileById === "function") {
                    opener = window.openMobileFileById;
                }
            } catch (e) {
                errors.push("resolve: " + ((e && e.message) || e));
            }
            if (opener) {
                try {
                    opener(this.app, id);
                    return;
                } catch (e) {
                    errors.push("openMobileFileById: " + ((e && e.message) || e));
                }
            } else {
                errors.push("openMobileFileById: missing");
            }
        }
        try {
            if (typeof openTab === "function") {
                openTab({app: this.app, doc: {id: id, action: ["cb-get-all"], zoomIn: false}});
                return;
            }
            errors.push("openTab: missing");
        } catch (e) {
            errors.push("openTab: " + ((e && e.message) || e));
        }
        if (this.isElectron()) {
            try {
                window.open("siyuan://blocks/" + id, "_blank");
                return;
            } catch (e) {
                errors.push("window.open: " + ((e && e.message) || e));
            }
        }
        showMessage(this.format("openFail", "Open failed: {msg}", {msg: errors.join(" | ")}), 8000, "error");
    }

    openDocRight(id) {
        try {
            openTab({app: this.app, doc: {id: id, action: ["cb-get-all"]}, position: "right"});
            return;
        } catch (e) {
            this.openDoc(id);
        }
    }

    openDocWindow(id) {
        // siyuan:// 自定义协议只在 Electron 客户端注册；Docker / 浏览器端没有深链路由，菜单中不展示该项
        if (!this.isElectron()) {
            return;
        }
        try {
            window.open("siyuan://blocks/" + id, "_blank");
        } catch (e) {
            showMessage(String((e && e.message) || e));
        }
    }

    locateInTree(id) {
        this.search = "";
        this.searchRows = [];
        this.searchNames = new Map();
        if (this.searchInput) {
            this.searchInput.value = "";
            this.searchInput.classList.add("fn__none");
        }
        if (this.searchBtn) {
            this.searchBtn.classList.remove("block__icon--active");
            this.searchBtn.setAttribute("aria-label", this.t("search", "Search"));
        }
        const changed = this.expandAncestors(id);
        if (changed) {
            this.render();
        }
        this.reveal(id);
    }

    // 文档条目通用菜单：主树、置顶区、动态桶里的文档行共用同一套菜单项
    addDocItems(menu, id, opts) {
        const options = opts || {};
        if (!options.skipPin) {
            menu.addItem({
                icon: this.isPinned(id) ? "iconUnpin" : "iconPin",
                label: this.isPinned(id) ? this.t("pinRemove", "Remove from quick access") : this.t("pinAdd", "Add to quick access"),
                click: () => this.togglePin(id, !this.isPinned(id)),
            });
        }
        if (this.search && this.tree) {
            menu.addItem({
                icon: "iconFocus",
                label: this.t("locateInTree", "在树中定位"),
                click: () => this.locateInTree(id),
            });
        }
        if (!this.mobile) {
            menu.addItem({
                icon: "iconOpen",
                label: this.t("openRight", "在右侧打开"),
                click: () => this.openDocRight(id),
            });
            if (this.isElectron()) {
                menu.addItem({
                    icon: "iconOpen",
                    label: this.t("openWindow", "在新窗口打开"),
                    click: () => this.openDocWindow(id),
                });
            }
        }
        menu.addItem({
            icon: "iconQuote",
            label: this.t("newRefChild", "新建引用子文档"),
            click: () => this.requestCreate(id, "ref"),
        });
        menu.addItem({
            icon: "iconAdd",
            label: this.t("newDirChild", "新建目录子文档"),
            click: () => this.requestCreate(id, "dir"),
        });
        menu.addItem({
            icon: "iconEdit",
            label: this.t("rename", "Rename"),
            click: () => this.openRename(id),
        });
        if (!options.skipHide) {
            const hidden = this.isHidden(id) || this.searchHidden(id);
            menu.addItem({
                icon: hidden ? "iconEye" : "iconEyeoff",
                label: hidden ? this.t("unhide", "Show in tree") : this.t("hide", "Hide from tree"),
                click: () => this.toggleHidden(id),
            });
        }
        menu.addItem({
            icon: "iconCopy",
            label: this.t("copyId", "Copy ID"),
            click: () => this.copyId(id),
        });
        menu.addItem({
            icon: "iconQuote",
            label: this.t("copyRef", "复制块引用"),
            click: () => this.copyRef(id, this.labelOf(id)),
        });
        menu.addItem({
            icon: "iconCopy",
            label: this.t("duplicate", "创建副本"),
            click: () => this.duplicateDoc(id),
        });
        menu.addItem({
            icon: "iconTrashcan",
            label: this.t("delete", "Delete"),
            click: () => this.requestDelete(id),
        });
    }

    showMenu(event, id) {
        const menu = new Menu("abstract-tree-menu");
        this.addDocItems(menu, id, {});
        menu.open({x: event.clientX, y: event.clientY, isLeft: true});
    }

    showMultiMenu(event) {
        const ids = Array.from(this.multi);
        const docs = ids.filter((id) => this.nodeKindOf(null, id) === "doc");
        const menu = new Menu("abstract-tree-multi");
        if (docs.length > 0) {
            const allPinned = docs.every((id) => this.isPinned(id));
            menu.addItem({
                icon: allPinned ? "iconUnpin" : "iconPin",
                label: allPinned ? this.t("pinRemove", "Remove from quick access") : this.t("pinAdd", "Add to quick access"),
                click: () => this.setPinnedMany(docs, !allPinned),
            });
            menu.addItem({
                icon: "iconEyeoff",
                label: this.t("hide", "Hide from tree"),
                click: () => {
                    this.hideMany(docs).catch(() => {
                    });
                },
            });
        }
        menu.addItem({
            icon: "iconTrashcan",
            label: this.format("deleteMany", "Delete {n} items", {n: String(ids.length)}),
            click: () => this.requestDeleteMany(ids),
        });
        menu.open({x: event.clientX, y: event.clientY, isLeft: true});
    }

    // 置顶列表走原生 getPinnedDocs，插件只额外保存展开方式
    pinPref(id) {
        return (this.settings.pinPrefs || {})[id] || {};
    }

    async loadPins(force) {
        const now = Date.now();
        if (!force && this.pinsAt && now - this.pinsAt < PIN_TTL) {
            return;
        }
        try {
            const res = await fetchSyncPost("/api/filetree/getPinnedDocs", {});
            if (res && res.code === 0 && Array.isArray(res.data)) {
                this.pinIds = res.data
                    .filter((item) => item && !item.unavailable && ID_RE.test(String(item.id || "")))
                    .map((item) => String(item.id));
                this.pinsAt = now;
            }
        } catch (e) {
            // 取不到就沿用上一次的置顶列表
        }
    }

    // 旧版本把置顶存在插件里，升级后一次性并入原生置顶
    async migratePins() {
        const legacy = Array.isArray(this.legacyPins) ? this.legacyPins : [];
        this.legacyPins = null;
        const ids = [];
        const prefs = Object.assign({}, this.settings.pinPrefs || {});
        legacy.forEach((pin) => {
            if (!pin || !ID_RE.test(String(pin.id || ""))) {
                return;
            }
            const id = String(pin.id);
            if (ids.indexOf(id) >= 0) {
                return;
            }
            ids.push(id);
            const pref = {};
            if (pin.expandMode === "headings") {
                pref.expandMode = "headings";
            }
            if (pin.hideChildren) {
                pref.hideChildren = true;
            }
            if (pref.expandMode || pref.hideChildren) {
                prefs[id] = pref;
            }
        });
        this.settings.pinPrefs = prefs;
        if (ids.length === 0) {
            return;
        }
        try {
            await fetchSyncPost("/api/filetree/updatePinnedDocs", {
                ids: ids,
                action: "pin",
                targetID: "",
                after: false,
            });
            this.saveSettings();
        } catch (e) {
            // 迁移失败时保留旧数据，下次启动重试
            this.legacyPins = legacy;
        }
    }

    async updatePinned(ids, action, targetID, after) {
        const res = await fetchSyncPost("/api/filetree/updatePinnedDocs", {
            ids: ids,
            action: action,
            targetID: targetID || "",
            after: !!after,
        });
        if (!res || res.code !== 0) {
            throw new Error((res && res.msg) || "updatePinnedDocs failed");
        }
        this.pinsAt = 0;
        await this.loadPins(true);
    }

    async movePinTo(sourceId, targetId, position) {
        if (!ID_RE.test(String(sourceId || "")) || !ID_RE.test(String(targetId || "")) || sourceId === targetId) {
            return;
        }
        try {
            await this.updatePinned([sourceId], "pin", targetId, position !== "before");
        } catch (e) {
            showMessage(this.format("pinFail", "Pin failed: {msg}",
                {msg: String((e && e.message) || e)}), 4000, "error");
        }
        this.render();
    }

    isPinned(id) {
        return this.pinIds.indexOf(String(id)) >= 0;
    }

    savePinPrefs() {
        this.saveSettings();
        this.render();
    }

    async togglePin(id, add) {
        try {
            await this.updatePinned([id], add ? "pin" : "unpin");
            if (!add) {
                const prefs = this.settings.pinPrefs || {};
                if (prefs[id]) {
                    delete prefs[id];
                    this.saveSettings();
                }
            }
            showMessage(add ? this.t("pinAdded", "Pinned") : this.t("pinRemoved", "Unpinned"), 2000);
        } catch (e) {
            showMessage(this.format("pinFail", "Pin failed: {msg}",
                {msg: String((e && e.message) || e)}), 4000, "error");
            return;
        }
        this.render();
    }

    async setPinnedMany(ids, add) {
        if (ids.length === 0) {
            return;
        }
        try {
            await this.updatePinned(ids, add ? "pin" : "unpin");
        } catch (e) {
            showMessage(this.format("pinFail", "Pin failed: {msg}",
                {msg: String((e && e.message) || e)}), 4000, "error");
            return;
        }
        this.render();
    }

    async hideMany(ids) {
        if (this.busy || ids.length === 0) {
            return;
        }
        this.busy = true;
        let failed = 0;
        try {
            for (const id of ids) {
                try {
                    const attrs = {};
                    attrs[HIDDEN_ATTR] = "1";
                    const res = await fetchSyncPost("/api/attr/setBlockAttrs", {id: id, attrs: attrs});
                    if (!res || res.code !== 0) {
                        failed += 1;
                    }
                } catch (e) {
                    failed += 1;
                }
            }
            this.multi.clear();
            this.invalidate("structure");
            showMessage(failed > 0
                ? this.format("hidePartial", "Hidden with {n} failures", {n: String(failed)})
                : this.t("hiddenDone", "Hidden from tree"), 3000, failed > 0 ? "error" : undefined);
            await this.refresh(false);
        } finally {
            this.busy = false;
        }
    }

    // 删除对账：WS 事件可能丢失，用目录索引的文档全集筛出可疑项，再按 SQL 复核清理
    async pruneDeletedDocs() {
        const known = this.dirAllDocs;
        if (!known || known.size === 0) {
            return;
        }
        const candidates = new Set();
        const add = (id) => {
            const key = String(id || "");
            if (key && ID_RE.test(key) && !known.has(key)) {
                candidates.add(key);
            }
        };
        this.scanRows.forEach((row, id) => add(id));
        this.parsedCache.forEach((list, id) => add(id));
        this.firstBlockCache.forEach((row, id) => add(id));
        this.metaCache.forEach((item, id) => {
            if (String(item && item.type) === "d") {
                add(id);
            }
        });
        if (candidates.size === 0) {
            return;
        }
        const ids = Array.from(candidates);
        const alive = new Set();
        for (let i = 0; i < ids.length; i += PAGE) {
            if (this.disposed) {
                return;
            }
            const chunk = ids.slice(i, i + PAGE).map((id) => "'" + id + "'").join(",");
            const rows = await this.sql("select id from blocks where type = 'd' and id in (" + chunk + ")");
            rows.forEach((row) => alive.add(String(row.id)));
        }
        ids.forEach((id) => {
            if (alive.has(id)) {
                return;
            }
            this.scanRows.delete(id);
            this.parsedCache.delete(id);
            this.firstBlockCache.delete(id);
            this.headingCache.delete(id);
            this.metaMiss.delete(id);
            this.nameCache.delete(id);
            this.iconCache.delete(id);
            const item = this.metaCache.get(id);
            if (item && String(item.type) === "d") {
                this.metaCache.delete(id);
            }
        });
    }

    // 目录子文档索引：一次取全库文档的 id/hpath，按 hpath 前缀还原目录层级。
    // 与首块引用图（tree.kids）并列，二者合并后即「子文档」。
    async loadDirIndex() {
        if (this.dirKids && (Date.now() - this.dirIndexAt) < DIR_INDEX_TTL) {
            return;
        }
        // 冷启动：先用上次存档的目录索引建树（首屏不等 SQL），再后台刷新对齐
        if (!this.dirKids && this.dirCache && Array.isArray(this.dirCache.rows)
            && String(this.dirCache.scope || "") === String(this.settings.notebook || "")) {
            this.applyDirRows(this.dirCache.rows.map((row) => this.decodeDirRow(row)));
            this.dirIndexAt = Number(this.dirCache.at) || 0;
            if (Date.now() - this.dirIndexAt >= DIR_INDEX_TTL) {
                this.scheduleDirRefresh();
            }
            return;
        }
        await this.reloadDirIndex();
    }

    scheduleDirRefresh() {
        if (this.dirRefreshTimer) {
            return;
        }
        this.dirRefreshTimer = setTimeout(() => {
            this.dirRefreshTimer = 0;
            if (this.disposed || !this.listEl) {
                return;
            }
            this.reloadDirIndex().then(() => {
                if (this.disposed) {
                    return;
                }
                // 目录结构可能已变化，重建一次树（走增量扫描，不做全量）
                this.cache = null;
                this.refresh(false).catch(() => {
                });
            }).catch(() => {
            });
        }, DEBOUNCE.dir);
    }

    async queryDirRows() {
        const notebook = String(this.settings.notebook || "");
        const scope = notebook ? " and box = '" + notebook.split("'").join("''") + "'" : "";
        const rows = [];
        try {
            for (let offset = 0; ; offset += BULK_PAGE) {
                if (this.disposed) {
                    return null;
                }
                const page = await this.sql("select id, 'd' as type, content, alias, hpath, box, updated, created, ial "
                    + "from blocks where type = 'd'" + scope + " order by hpath limit " + BULK_PAGE + " offset " + offset);
                rows.push.apply(rows, page);
                if (page.length < BULK_PAGE) {
                    break;
                }
            }
        } catch (e) {
            this.reportError("dir-index", e);
            return null;
        }
        return rows;
    }

    async reloadDirIndex() {
        const rows = await this.queryDirRows();
        if (rows === null) {
            // 目录索引失败时保留已有结构（缓存或上次结果），没有才退化为仅引用子文档
            if (!this.dirKids) {
                this.dirKids = new Map();
                this.dirRoots = [];
                this.dirUp = new Map();
            }
            // 文档全集不可信，本次跳过删除对账
            this.dirAllDocs = null;
            this.dirIndexAt = Date.now();
            return;
        }
        this.applyDirRows(rows);
        this.dirIndexAt = Date.now();
        this.saveDirIndex(rows, String(this.settings.notebook || ""));
        this.dirCache = null;
    }

    decodeDirRow(row) {
        const ial = (Number(row.h) === 1 ? HIDDEN_ATTR + '="1" ' : "")
            + (row.e ? 'icon="' + String(row.e) + '"' : "");
        return {
            id: String(row.i || ""),
            type: "d",
            content: String(row.c || ""),
            alias: String(row.a || ""),
            hpath: String(row.p || ""),
            box: String(row.b || ""),
            updated: String(row.u || ""),
            created: String(row.t || ""),
            ial: ial,
        };
    }

    saveDirIndex(rows, scope) {
        if (this.dirTimer) {
            clearTimeout(this.dirTimer);
        }
        this.dirTimer = setTimeout(() => {
            this.dirTimer = 0;
            if (this.disposed) {
                return;
            }
            const packed = rows.map((row) => {
                const ial = String(row.ial || "");
                const iconMatch = ial.match(/icon="([^"]*)"/);
                return {
                    i: String(row.id || ""),
                    p: String(row.hpath || ""),
                    b: String(row.box || ""),
                    c: String(row.content || ""),
                    a: String(row.alias || ""),
                    u: String(row.updated || ""),
                    t: String(row.created || ""),
                    e: iconMatch ? iconMatch[1] : "",
                    h: ial.indexOf(HIDDEN_ATTR + '="1"') >= 0 ? 1 : 0,
                };
            });
            const bookScope = String(scope === undefined ? this.settings.notebook || "" : scope || "");
            const sig = this.dirSignature(packed, bookScope);
            if (sig === this.dirSig) {
                return;
            }
            this.dirSig = sig;
            this.persist(DIR_KEY, {
                at: Date.now(),
                scope: bookScope,
                sig: sig,
                rows: packed,
            }).catch(() => {
            });
        }, 2000);
    }

    dirSignature(packed, scope) {
        let hash = 2166136261;
        const prefix = String(scope || "") + "\n";
        for (let i = 0; i < prefix.length; i += 1) {
            hash ^= prefix.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        packed.forEach((row) => {
            const line = row.i + "|" + row.p + "|" + row.b + "|" + row.c + "|" + row.a + "|"
                + row.u + "|" + row.t + "|" + row.e + "|" + row.h + "\n";
            for (let i = 0; i < line.length; i += 1) {
                hash ^= line.charCodeAt(i);
                hash = Math.imul(hash, 16777619);
            }
        });
        return packed.length + ":" + (hash >>> 0);
    }

    applyDirRows(rows) {
        const excludes = this.excludeList();
        // hpath 只在笔记本内唯一，必须带上 box 作为键，避免跨库同名路径串层级
        const byPath = new Map();
        const hiddenIds = new Set();
        const allDocs = new Set();
        rows.forEach((row) => {
            const id = String(row.id || "");
            byPath.set(String(row.box || "") + "\n" + String(row.hpath || ""), id);
            if (ID_RE.test(id)) {
                allDocs.add(id);
            }
            if (ID_RE.test(id) && String(row.ial || "").indexOf(HIDDEN_ATTR + '="1"') >= 0) {
                hiddenIds.add(id);
            }
        });
        const kids = new Map();
        const roots = [];
        const up = new Map();
        rows.forEach((row) => {
            const id = String(row.id || "");
            const path = String(row.hpath || "");
            if (!ID_RE.test(id)) {
                return;
            }
            if (excludes.some((prefix) => path && path.indexOf(prefix) === 0)) {
                return;
            }
            // 「不参与建树」只作用于文档自身：隐藏文档不出现，子文档向上挂到最近的可见祖先
            if (hiddenIds.has(id)) {
                return;
            }
            // 目录子文档未必被任何文档引用，这里顺带补齐元信息，避免标题退化为 ID
            this.metaCache.set(id, row);
            this.metaMiss.delete(id);
            if (row.content) {
                this.nameCache.set(id, String(row.content));
            } else {
                this.nameCache.delete(id);
            }
            const iconMatch = String(row.ial || "").match(/icon="([^"]*)"/);
            if (iconMatch && iconMatch[1]) {
                this.iconCache.set(id, iconMatch[1]);
            } else {
                this.iconCache.delete(id);
            }
            const box = String(row.box || "");
            const slash = path.lastIndexOf("/");
            let parentPath = slash > 0 ? path.slice(0, slash) : "";
            let parentId = "";
            while (parentPath) {
                parentId = String(byPath.get(box + "\n" + parentPath) || "");
                if (!parentId || parentId === id) {
                    parentId = "";
                    break;
                }
                if (!hiddenIds.has(parentId)) {
                    break;
                }
                // 父级也是隐藏文档，继续向上找可见祖先；顶层都隐藏时提升为根
                const pSlash = parentPath.lastIndexOf("/");
                parentPath = pSlash > 0 ? parentPath.slice(0, pSlash) : "";
                parentId = "";
            }
            if (!parentId) {
                roots.push(id);
                return;
            }
            up.set(id, parentId);
            if (!kids.has(parentId)) {
                kids.set(parentId, []);
            }
            kids.get(parentId).push(id);
        });
        this.dirKids = kids;
        this.dirRoots = roots;
        this.dirUp = up;
        this.hiddenDocs = hiddenIds;
        // 该笔记本现存文档全集（含隐藏），用于删除对账
        this.dirAllDocs = allDocs;
    }

    // 子文档 = 首块引用 ∪ 目录子文档（去重，保持各自顺序）
    kidsOf(id) {
        const tree = this.tree;
        const out = [];
        const seen = new Set();
        const add = (list) => {
            (list || []).forEach((kid) => {
                if (kid && !seen.has(kid)) {
                    seen.add(kid);
                    out.push(kid);
                }
            });
        };
        add(tree && tree.kids ? tree.kids.get(id) : null);
        if (this.dirKids && ID_RE.test(String(id))) {
            add(this.dirKids.get(id));
        }
        return out;
    }

    hasKidsOf(id) {
        if (this.tree && (this.tree.kids.get(id) || []).length > 0) {
            return true;
        }
        return !!(this.dirKids && (this.dirKids.get(id) || []).length > 0);
    }

    // 父文档来源：引用父文档 ∪ 目录父文档
    parentsOf(id) {
        const out = [];
        const seen = new Set();
        const add = (list) => {
            (list || []).forEach((parent) => {
                if (parent && !seen.has(parent)) {
                    seen.add(parent);
                    out.push(parent);
                }
            });
        };
        add(this.tree && this.tree.ups ? this.tree.ups.get(id) : null);
        if (this.dirUp && ID_RE.test(String(id))) {
            add([this.dirUp.get(id)]);
        }
        return out;
    }

    docStamp(id) {
        const item = this.metaCache.get(String(id || ""));
        return item ? String(item.updated || "") : "";
    }

    loadPinHeadings(docId, force) {
        if (!this.pinHeadLoading) {
            this.pinHeadLoading = new Set();
        }
        if (!this.pinHeadErrors) {
            this.pinHeadErrors = new Set();
        }
        if (this.pinHeadLoading.has(docId) || (!force && this.headingCache.has(docId))) {
            return;
        }
        this.pinHeadLoading.add(docId);
        fetchSyncPost("/api/block/getBlockKramdown", {id: docId}).then((res) => {
            const data = res && res.data ? res.data : {};
            const text = typeof data === "string" ? data : String(data.kramdown || "");
            const list = [];
            const lines = text.split("\n");
            let inFence = false;
            for (let i = 0; i < lines.length; i += 1) {
                const rawLine = lines[i];
                if (/^\s*(```|~~~)/.test(rawLine)) {
                    inFence = !inFence;
                    continue;
                }
                if (inFence) {
                    continue;
                }
                const match = /^(#{1,6})\s+(.*)$/.exec(rawLine);
                if (!match) {
                    continue;
                }
                let headId = "";
                for (let j = i + 1; j < Math.min(i + 3, lines.length); j += 1) {
                    const line = lines[j].trim();
                    if (!line.startsWith("{:")) {
                        continue;
                    }
                    const idMatch = /id="([^"]+)"/.exec(line);
                    if (idMatch) {
                        headId = idMatch[1];
                    }
                    break;
                }
                list.push({id: headId, level: match[1].length, title: match[2].trim()});
            }
            this.headingCache.set(docId, {list: list, updated: this.docStamp(docId)});
            this.pinHeadErrors.delete(docId);
        }).catch(() => {
            const old = this.headingCache.get(docId);
            this.headingCache.set(docId, {
                list: old && Array.isArray(old.list) ? old.list : [],
                updated: this.docStamp(docId),
            });
            this.pinHeadErrors.add(docId);
        }).then(() => {
            this.pinHeadLoading.delete(docId);
            if (!this.disposed) {
                this.render();
            }
        });
    }

    openDocAndReveal(docId, blockId) {
        if (!blockId) {
            if (docId) {
                this.openDoc(docId);
            }
            return;
        }
        // 移动端与书签+ 一致：用 openMobileFileById 打开块
        if (this.mobile) {
            let mobileOpener = null;
            try {
                if (typeof openMobileFileById === "function") {
                    mobileOpener = openMobileFileById;
                } else if (window.siyuan && typeof window.siyuan.openMobileFileById === "function") {
                    mobileOpener = window.siyuan.openMobileFileById;
                }
            } catch (e) {
                mobileOpener = null;
            }
            if (mobileOpener) {
                try {
                    mobileOpener(this.app, blockId);
                    return;
                } catch (e) {
                    // fall through
                }
            }
        }
        // 桌面端与书签+ 一致：只把块 ID 交给 openTab，打开与定位全部由思源原生完成，
        // 插件不再二次滚动，避免“先打开再跳一次”的卡顿
        try {
            let opener = null;
            if (typeof openTab === "function") {
                opener = openTab;
            } else if (window.siyuan && typeof window.siyuan.openTab === "function") {
                opener = window.siyuan.openTab;
            }
            if (opener) {
                opener({app: this.app, doc: {id: blockId}});
                return;
            }
        } catch (e) {
            // fall through
        }
        try {
            if (typeof openBlockByID === "function") {
                openBlockByID(blockId);
                return;
            }
            if (window.siyuan && typeof window.siyuan.openBlockByID === "function") {
                window.siyuan.openBlockByID(blockId);
                return;
            }
        } catch (e) {
            // fall through
        }
        // 旧版本兜底：打开文档后轮询滚动
        if (docId) {
            this.openDoc(docId);
        }
        let attempt = 0;
        const tick = () => {
            if (this.disposed) {
                return;
            }
            const el = document.querySelector(".protyle:not(.fn__none) [data-node-id=\"" + blockId + "\"]")
                || document.querySelector("[data-node-id='" + blockId + "']");
            if (el) {
                try {
                    el.scrollIntoView({block: "center"});
                } catch (e) {
                    // ignore
                }
                el.classList.add("protyle-wysiwyg--hl");
                setTimeout(() => {
                    el.classList.remove("protyle-wysiwyg--hl");
                }, 1600);
                return;
            }
            attempt += 1;
            if (attempt > 15) {
                return;
            }
            setTimeout(tick, 200);
        };
        setTimeout(tick, 300);
    }

    nodeKindOf(item, id) {
        const dataset = item && item.dataset ? item.dataset : {};
        const nodeId = id || dataset.id || (item && item.id) || "";
        if (!nodeId) {
            return "note";
        }
        // 首屏快照行直接带上类型，树尚未建好时也能正确渲染/响应
        if (item && item.kind) {
            return item.kind;
        }
        if ((item && item.heading) || dataset.heading === "1") {
            return "heading";
        }
        if ((item && item.pin) || dataset.pin === "1") {
            return "pin";
        }
        if (this.isBucketId(nodeId)) {
            return "bucket";
        }
        const meta = this.tree ? this.tree.meta.get(nodeId) : null;
        if (meta && meta.type && meta.type !== "d") {
            return "block";
        }
        return "doc";
    }

    nodeCapabilities(kind) {
        switch (kind) {
            case "heading":
                return {open: false, expand: false, pin: false, hide: false, drag: false, menu: true};
            case "pin":
                return {open: true, expand: true, pin: true, hide: false, drag: true, menu: true};
            case "bucket":
                return {open: false, expand: true, pin: false, hide: false, drag: true, menu: true};
            case "block":
                return {open: true, expand: false, pin: false, hide: false, drag: false, menu: true};
            case "doc":
                return {open: true, expand: true, pin: true, hide: true, drag: true, menu: true};
            default:
                return {open: false, expand: false, pin: false, hide: false, drag: false, menu: false};
        }
    }

    showItemMenu(event, row) {
        const id = row ? row.dataset.id : "";
        if (!id) {
            return;
        }
        const kind = row.dataset.kind || this.nodeKindOf(row);
        switch (kind) {
            case "heading":
                this.showHeadingMenu(event, row.dataset.target || "", row.dataset.doc || "", this.rowText(row));
                return;
            case "pin":
                this.showPinMenu(event, id);
                return;
            case "bucket":
                this.showBucketMenu(event, id);
                return;
            case "block":
                this.showBlockMenu(event, id);
                return;
            case "doc":
                this.showMenu(event, id);
                return;
            default:
                return;
        }
    }

    rowText(row) {
        const el = row ? row.querySelector(".b3-list-item__text") : null;
        return el ? el.textContent : "";
    }

    showHeadingMenu(event, targetId, docId, name) {
        const menu = new Menu("abstract-tree-heading");
        if (docId || targetId) {
            menu.addItem({
                icon: "iconFocus",
                label: this.t("locate", "Locate in document"),
                click: () => this.openDocAndReveal(docId, targetId),
            });
        }
        if (name) {
            menu.addItem({
                icon: "iconCopy",
                label: this.t("copyHeading", "Copy heading text"),
                click: () => this.copyText(name),
            });
        }
        if (targetId) {
            menu.addItem({
                icon: "iconCopy",
                label: this.t("copyId", "Copy ID"),
                click: () => this.copyId(targetId),
            });
            menu.addItem({
                icon: "iconCopy",
                label: this.t("copyRef", "Copy block reference"),
                click: () => this.copyRef(targetId, name),
            });
        }
        menu.open({x: event.clientX, y: event.clientY, isLeft: true});
    }

    showBlockMenu(event, id) {
        const meta = this.tree ? this.tree.meta.get(id) : null;
        const rootId = meta ? String(meta.root_id || "") : "";
        const content = meta ? String(meta.content || "") : "";
        const menu = new Menu("abstract-tree-block");
        if (rootId && rootId !== id) {
            menu.addItem({
                icon: "iconFile",
                label: this.t("openOwnerDoc", "Open owning document"),
                click: () => this.openDoc(rootId),
            });
        }
        if (content) {
            menu.addItem({
                icon: "iconCopy",
                label: this.t("copyContent", "Copy content"),
                click: () => this.copyText(content),
            });
        }
        menu.addItem({
            icon: "iconCopy",
            label: this.t("copyId", "Copy ID"),
            click: () => this.copyId(id),
        });
        menu.addItem({
            icon: "iconCopy",
            label: this.t("copyRef", "Copy block reference"),
            click: () => this.copyRef(id, content),
        });
        menu.open({x: event.clientX, y: event.clientY, isLeft: true});
    }

    showPinMenu(event, id) {
        const menu = new Menu("abstract-tree-pin");
        const pref = this.pinPref(id);
        const modeValue = String(pref.expandMode || "");
        [
            ["", "pinExpandDocs", "子文档"],
            ["headings", "pinExpandHeadings", "标题大纲"],
            ["hide", "pinExpandNone", "不显示子项"],
        ].forEach((entry) => {
            const active = entry[0] === "hide"
                ? !!pref.hideChildren
                : (!pref.hideChildren && modeValue === entry[0]);
            const modeItem = {
                label: this.t(entry[1], entry[2]),
                click: () => {
                    const prefs = this.settings.pinPrefs || (this.settings.pinPrefs = {});
                    const next = {};
                    if (entry[0] === "hide") {
                        next.hideChildren = true;
                    } else if (entry[0] === "headings") {
                        next.expandMode = "headings";
                    }
                    if (next.expandMode || next.hideChildren) {
                        prefs[id] = next;
                    } else if (prefs[id]) {
                        delete prefs[id];
                    }
                    this.savePinPrefs();
                },
            };
            if (active) {
                modeItem.icon = "iconCheck";
            }
            menu.addItem(modeItem);
        });
        this.addDocItems(menu, id, {skipPin: true});
        menu.addItem({icon: "iconClose", label: this.t("pinRemove", "取消置顶"), click: () => this.togglePin(id, false)});
        menu.open({x: event.clientX, y: event.clientY, isLeft: true});
    }

    refreshBucket(sid) {
        if (!this.tree || this.disposed) {
            return Promise.resolve();
        }
        if (sid === SID_ORPHAN) {
            // 内置桶：内容随建树自动计算，刷新即重建整树
            return this.refresh(false);
        }
        const bucketId = this.bucketIdOf(sid);
        const bucket = (this.settings.buckets || []).find((item) => item.id === bucketId);
        if (!bucket) {
            return Promise.resolve();
        }
        this.clearBucketCache(bucketId);
        return this.fillBuckets([bucket]).catch(() => {
        });
    }

    refreshBucketsOnDocSwitch() {
        if (this.disposed || !this.tree) {
            return;
        }
        // 面板不可见时不做桶查询，避免后台空跑；下次展开/刷新时按缓存处理
        if (!this.listEl || !document.body.contains(this.listEl)) {
            return;
        }
        const list = (this.settings.buckets || []).filter((bucket) => bucket && bucket.id
            && (bucket.refreshOnDocSwitch === "always" || this.bucketUsesDoc(bucket)));
        if (list.length === 0) {
            return;
        }
        const reload = [];
        list.forEach((bucket) => {
            const sid = "__bucket__" + bucket.id;
            if (bucket.refreshOnDocSwitch === "always") {
                this.clearBucketCache(bucket.id);
            }
            this.bucketErrors.delete(bucket.id);
            if (this.isExpanded(this.ctxOf("", sid), sid)) {
                // 展开的桶先保留旧结果，等新查询返回后原地替换，避免中间出现空档跳动
                reload.push(bucket);
            } else {
                // 折叠的桶不在视野内，直接清空，展开时再按需加载
                this.tree.kids.set(sid, []);
            }
        });
        this.cache = null;
        if (reload.length > 0) {
            this.fillBuckets(reload).catch(() => {
            });
        }
    }

    toggleBucket(id, ctx) {
        if (this.disposed || !this.tree) {
            return;
        }
        if (this.isExpanded(ctx, id)) {
            this.expanded.delete(ctx);
            this.expanded.delete(id);
            this.saveState();
            this.render();
            return;
        }
        this.expanded.add(ctx);
        this.saveState();
        const bucketId = this.bucketIdOf(id);
        const bucket = (this.settings.buckets || []).find((item) => item.id === bucketId);
        if (!bucket) {
            this.render();
            return;
        }
        const policy = String(bucket.refreshOnExpand || "");
        const cached = this.bucketCache.get(this.bucketCacheKey(bucket));
        const fresh = cached && (Date.now() - (cached.at || 0)) < this.bucketTtl();
        const needLoad = !cached || policy === "always" || !fresh;
        if (!needLoad) {
            this.render();
            return;
        }
        this.clearBucketCache(bucketId);
        this.render();
        this.fillBuckets([bucket]).catch(() => {
        });
    }

    bucketHideChildren(sid) {
        const bucket = (this.settings.buckets || []).find((item) => item.id === this.bucketIdOf(sid));
        if (!bucket) {
            return false;
        }
        // 与置顶同极性：hideChildren 真值=隐藏；sanitizeSettings 已为旧桶补过默认值
        return !!bucket.hideChildren;
    }

    showBucketMenu(event, sid) {
        const menu = new Menu("abstract-tree-bucket");
        menu.addItem({
            icon: "iconRefresh",
            label: this.t("bucketRefresh", "Refresh bucket"),
            click: () => this.refreshBucket(sid),
        });
        menu.addItem({
            icon: "iconCopy",
            label: this.t("bucketCopyLinks", "Copy as link list"),
            click: () => this.copyBucketLinks(sid),
        });
        menu.addItem({
            icon: "iconRef",
            label: this.t("bucketCopyRefs", "Copy as reference list"),
            click: () => this.copyBucketLinks(sid, true),
        });
        const bucketId = this.bucketIdOf(sid);
        const error = this.bucketErrors.get(bucketId);
        if (error) {
            menu.addItem({
                icon: "iconInfo",
                label: this.t("bucketViewError", "查看错误"),
                click: () => showMessage(error, 10000, "error"),
            });
        }
        const bucket = (this.settings.buckets || []).find((item) => item.id === bucketId);
        if (bucket) {
            menu.addItem({
                icon: "iconEdit",
                label: this.t("bucketEdit", "Edit bucket"),
                click: () => this.openBucketDialog(bucket),
            });
            menu.addItem({
                icon: "iconTrashcan",
                label: this.t("bucketDelete", "Delete bucket"),
                click: () => {
                    if (!window.confirm(this.t("bucketDeleteConfirm", "删除后不可恢复，确定删除？"))) {
                        return;
                    }
                    this.settings.buckets = (this.settings.buckets || []).filter((item) => item.id !== bucketId);
                    this.saveBuckets();
                },
            });
        }
        menu.open({x: event.clientX, y: event.clientY, isLeft: true});
    }

    saveBuckets() {
        this.bucketCache.clear();
        this.bucketErrors.clear();
        if (this.bucketErrorShown) {
            this.bucketErrorShown.clear();
        }
        this.saveSettings();
        this.cache = null;
        this.refresh(false).catch(() => {
        });
    }

    moveBucketTo(sourceId, targetId, position) {
        if (!sourceId || !targetId || sourceId === targetId) {
            return;
        }
        const list = (this.settings.buckets || []).slice();
        const sourceIndex = list.findIndex((item) => item && item.id === sourceId);
        const targetIndex = list.findIndex((item) => item && item.id === targetId);
        if (sourceIndex < 0 || targetIndex < 0) {
            return;
        }
        const moved = list.splice(sourceIndex, 1)[0];
        let insertAt = targetIndex - (sourceIndex < targetIndex ? 1 : 0);
        if (position !== "before") {
            insertAt += 1;
        }
        list.splice(insertAt, 0, moved);
        this.settings.buckets = list;
        this.saveBuckets();
    }

    openBucketIcon(bucket, position) {
        if (typeof openEmoji !== "function") {
            return;
        }
        try {
            openEmoji({
                position: position || undefined,
                selectedCB: (value) => {
                    bucket.emoji = String(value || "");
                    this.saveBuckets();
                },
            });
        } catch (e) {
            // ignore
        }
    }

    async copyBucketLinks(sid, asRef) {
        const tree = this.tree;
        let ids = tree ? (tree.kids.get(sid) || []) : [];
        if (tree && ids.length === 0) {
            const bucket = (this.settings.buckets || []).find((item) => "__bucket__" + item.id === sid);
            if (bucket) {
                await this.fillBuckets([bucket]).catch(() => {
                });
                ids = this.tree ? (this.tree.kids.get(sid) || []) : [];
            }
        }
        if (ids.length === 0 || !this.tree) {
            showMessage(this.t("nothingToCopy", "Nothing to copy"), 3000);
            return;
        }
        const text = ids.map((id) => {
            const title = String(this.tree.name(id) || id).replace(/\n/g, " ");
            if (asRef) {
                // 标题里有单引号时不带标题，避免引用语法被截断
                const safe = title.indexOf("'") >= 0 ? "" : title;
                return "* ((" + id + (safe ? " '" + safe + "'" : "") + "))";
            }
            return "- [" + title + "](siyuan://blocks/" + id + ")";
        }).join("\n");
        const ok = await this.writeClipboard(text);
        if (!ok) {
            showMessage(this.t("copyFail", "Copy failed"), 3000, "error");
            return;
        }
        const key = asRef ? "copiedRefs" : "copiedCount";
        const fallback = asRef ? "Copied {n} references" : "Copied {n} links";
        showMessage(this.format(key, fallback, {n: String(ids.length)}), 3000);
    }

    jsTemplates() {
        return [
            {
                label: this.t("bucketTplJsRandom", "随机 10 篇（标题非空）"),
                name: this.t("bucketTplJsRandom", "随机 10 篇（标题非空）"),
                input: "const rows = await api.sql(\"select id, content from blocks where type = 'd' order by random() limit 40\");\n"
                    + "return rows.filter((row) => String(row.content || '').trim()).slice(0, 10).map((row) => row.id);",
            },
            {
                label: this.t("bucketTplJsDiff", "它引用但未引用它的文档"),
                name: this.t("bucketTplJsDiff", "它引用但未引用它的文档"),
                input: "const out = await api.sql(\"select distinct t.root_id as id from refs r \"\n"
                    + "  + \"join blocks b on b.id = r.block_id join blocks t on t.id = r.def_block_id \"\n"
                    + "  + \"where b.root_id = '\" + docId + \"'\");\n"
                    + "const back = await api.sql(\"select distinct b.root_id as id from refs r \"\n"
                    + "  + \"join blocks b on b.id = r.block_id join blocks t on t.id = r.def_block_id \"\n"
                    + "  + \"where t.root_id = '\" + docId + \"'\");\n"
                    + "const backSet = new Set(back.map((row) => row.id));\n"
                    + "return Array.from(new Set(out.map((row) => row.id))).filter((id) => id && !backSet.has(id));",
            },
            {
                label: this.t("bucketTplJsHot", "近 7 天被引用最多"),
                name: this.t("bucketTplJsHot", "近 7 天被引用最多"),
                input: "const rows = await api.sql(\"select t.root_id as id, count(*) as c from refs r \"\n"
                    + "  + \"join blocks b on b.id = r.block_id join blocks t on t.id = r.def_block_id \"\n"
                    + "  + \"where b.updated > strftime('%Y%m%d%H%M%S','now','localtime','-7 day') \"\n"
                    + "  + \"group by t.root_id order by c desc limit 20\");\n"
                    + "return rows.map((row) => row.id);",
            },
            {
                label: this.t("bucketTplJsRecent", "最近使用的文档"),
                name: this.t("bucketTplJsRecent", "最近使用的文档"),
                input: "// 最近使用的文档（最多 16 个）\n"
                    + "const recents = await kit.request('/api/storage/getRecentDocs', {});\n"
                    + "const ids = (recents || []).map((doc) => doc.rootID || doc.id).filter(Boolean);\n"
                    + "return Array.from(new Set(ids)).slice(0, 16);",
            },
            {
                label: this.t("bucketTplJsTodo", "最近文档里有未完成待办"),
                name: this.t("bucketTplJsTodo", "最近文档里有未完成待办"),
                input: "const recents = await kit.request('/api/storage/getRecentDocs', {});\n"
                    + "const list = (recents || []).slice(0, 40);\n"
                    + "const out = [];\n"
                    + "for (const doc of list) {\n"
                    + "  const id = doc.rootID || doc.id;\n"
                    + "  if (!id) continue;\n"
                    + "  const res = await kit.request('/api/block/getBlockKramdown', {id: id});\n"
                    + "  if (res && String(res.kramdown || '').indexOf('- [ ]') >= 0) out.push(id);\n"
                    + "  if (out.length >= 10) break;\n"
                    + "}\n"
                    + "return out;",
            },
            {
                label: this.t("bucketTplJsStale", "碰过但今天没开"),
                name: this.t("bucketTplJsStale", "碰过但今天没开"),
                input: "const recents = await kit.request('/api/storage/getRecentDocs', {});\n"
                    + "const rows = await api.sql(\"select id from blocks where type = 'd' and updated >= strftime('%Y%m%d','now','localtime')\");\n"
                    + "const today = new Set(rows.map((r) => r.id));\n"
                    + "const ids = (recents || []).map((d) => d.rootID || d.id).filter(Boolean);\n"
                    + "return Array.from(new Set(ids)).filter((id) => !today.has(id)).slice(0, 12);",
            },
            {
                label: this.t("bucketTplJsDeep", "大纲至少三层"),
                name: this.t("bucketTplJsDeep", "大纲至少三层"),
                input: "const rows = await api.sql(\"select id from blocks where type = 'd' order by updated desc limit 60\");\n"
                    + "const out = [];\n"
                    + "for (const row of rows) {\n"
                    + "  const res = await kit.request('/api/block/getBlockKramdown', {id: row.id});\n"
                    + "  if (/^###\\s/m.test(String((res && res.kramdown) || ''))) out.push(row.id);\n"
                    + "  if (out.length >= 12) break;\n"
                    + "}\n"
                    + "return out;",
            },
            {
                label: this.t("bucketTplJsReread", "随机重温三篇"),
                name: this.t("bucketTplJsReread", "随机重温三篇"),
                input: "const recents = await kit.request('/api/storage/getRecentDocs', {});\n"
                    + "const pool = (recents || []).map((d) => d.rootID).filter(Boolean);\n"
                    + "for (let i = pool.length - 1; i > 0; i -= 1) {\n"
                    + "  const j = Math.floor(Math.random() * (i + 1));\n"
                    + "  const tmp = pool[i]; pool[i] = pool[j]; pool[j] = tmp;\n"
                    + "}\n"
                    + "return pool.slice(0, 3);",
            },
        ];
    }

    sqlTemplates() {
        const fmt = "%Y%m%d%H%M%S";
        return [
            {
                label: this.t("bucketTplRecent", "Updated in 7 days"),
                name: this.t("bucketTplRecent", "Updated in 7 days"),
                input: "select id from blocks where type = 'd' and updated > strftime('" + fmt
                    + "','now','localtime','-7 day') order by updated desc limit 200",
            },
            {
                label: this.t("bucketTplCreated", "Created in 30 days"),
                name: this.t("bucketTplCreated", "Created in 30 days"),
                input: "select id from blocks where type = 'd' and created > strftime('" + fmt
                    + "','now','localtime','-30 day') order by created desc limit 200",
            },
            {
                label: this.t("bucketTplStale", "Stale 90 days"),
                name: this.t("bucketTplStale", "Stale 90 days"),
                input: "select id from blocks where type = 'd' and updated < strftime('" + fmt
                    + "','now','localtime','-90 day') order by updated asc limit 200",
            },
            {
                label: this.t("bucketTplNoChild", "No sub-docs"),
                name: this.t("bucketTplNoChild", "No sub-docs"),
                input: "select d.id as id from blocks d where d.type = 'd' and not exists "
                    + "(select 1 from blocks c where c.type = 'd' and c.parent_id = d.id) limit 200",
            },
            {
                label: this.t("bucketTplThisDay", "On this day"),
                name: this.t("bucketTplThisDay", "On this day"),
                input: "select id from blocks where type = 'd' and substr(created,5,4) = strftime('%m%d','now','localtime') limit 50",
            },
            {
                label: this.t("bucketTplRandom", "Random walk"),
                name: this.t("bucketTplRandom", "Random walk"),
                input: "select id from blocks where type = 'd' order by random() limit 20",
            },
            {
                label: this.t("bucketTplUpdated", "Recently updated"),
                name: this.t("bucketTplUpdated", "Recently updated"),
                input: "select id from blocks where type = 'd' order by updated desc limit 20",
            },
            {
                label: this.t("bucketTplCurDocChild", "Sub-docs of current doc"),
                name: this.t("bucketTplCurDocChild", "Sub-docs of current doc"),
                input: CHILD_SQL_NEW,
            },
            {
                label: this.t("bucketTplCurDocRef", "首块引用当前文档"),
                name: this.t("bucketTplCurDocRef", "首块引用当前文档"),
                input: "select d.id as id from blocks d where d.type = 'd' "
                    + "and exists (select 1 from blocks r where r.parent_id = d.id and r.type != 'd' "
                    + "and r.id = (select x.id from blocks x where x.parent_id = d.id and x.type != 'd' order by x.rowid limit 1) "
                    + "and r.markdown like '%{{CurDocId}}%') limit 200",
            },
            {
                label: this.t("bucketTplAllBacklinks", "当前文档的全部反链"),
                name: this.t("bucketTplAllBacklinks", "当前文档的全部反链"),
                input: "select distinct b.root_id as id from refs r join blocks b on b.id = r.block_id "
                    + "where r.def_block_id = '{{CurDocId}}' limit 200",
            },
            {
                label: this.t("bucketTplOutgoing", "当前文档引用的文档"),
                name: this.t("bucketTplOutgoing", "当前文档引用的文档"),
                input: "select distinct t.root_id as id from refs r join blocks b on b.id = r.block_id "
                    + "join blocks t on t.id = r.def_block_id where b.root_id = '{{CurDocId}}' limit 200",
            },
            {
                label: this.t("bucketTplNotebook", "当前笔记本的文档"),
                name: this.t("bucketTplNotebook", "当前笔记本的文档"),
                input: "select id from blocks where type = 'd' "
                    + "and box = (select box from blocks where id = '{{CurDocId}}') limit 200",
            },
            {
                label: this.t("bucketTplHighlight", "随机高亮片段"),
                name: this.t("bucketTplHighlight", "随机高亮片段"),
                input: "select id from blocks where type in ('p','i','h') and markdown like '%==%' order by random() limit 20",
            },
            {
                label: this.t("bucketTplTag", "按标签（改标签）"),
                name: this.t("bucketTplTag", "按标签（改标签）"),
                input: "select distinct root_id as id from blocks where tag like '%#标签#%' limit 200",
            },
            {
                label: this.t("bucketTplIal", "按自定义属性（改属性）"),
                name: this.t("bucketTplIal", "按自定义属性（改属性）"),
                input: "select distinct root_id as id from blocks where ial like '%custom-status%' limit 200",
            },
            {
                label: this.t("bucketTplTodoAll", "全库未完成待办"),
                name: this.t("bucketTplTodoAll", "全库未完成待办"),
                input: "select distinct root_id as id from blocks where type = 'i' and subtype = 't' "
                    + "and markdown like '%[ ]%' limit 200",
            },
            {
                label: this.t("bucketTplPath", "按路径（改路径）"),
                name: this.t("bucketTplPath", "按路径（改路径）"),
                input: "select id from blocks where type = 'd' and hpath like '/笔记/%' limit 200",
            },
        ];
    }


    // 生成可直接交给 AI 的规则编写提示词
    bucketAiPrompt(jsMode, current) {
        const lines = [
            "我在思源笔记插件「动态面板」里维护「动态桶」规则，请在下面的约束内帮我"
                + (jsMode ? "编写或改写 JS 规则。" : "编写或改写 SQL 规则。"),
            "",
        ];
        if (jsMode) {
            lines.push(
                "运行方式：代码作为 async 函数体执行。",
                "可用接口：",
                "- docId：当前文档 ID",
                "- api.sql(sql)：执行 SQL，返回行数组",
                "- api.where(\"type = 'd' and box = '...'\")：按 where 条件查询 blocks",
                "- api.backlink(id, max)：查询反链块",
                "- api.attr(name, value, op)：按自定义属性查块，op 可为 \"=\" 或 \"like\"",
                "- api.request(path, payload, method)：调用思源 API，返回 data",
                "返回值：块 ID 字符串数组，或 {id, title, icon} 对象数组（title/icon 仅用于展示）。",
                "blocks 表常用字段：id, parent_id, root_id, type, subtype, content, markdown, alias, hpath, box, created, updated, ial。",
            );
        } else {
            lines.push(
                "要求：单条 SELECT 或 WITH 查询，不要分号，不要写操作语句。",
                "结果必须包含 id 列（块的 ID），或第一列就是块 ID。",
                "可用表：",
                "- blocks(id, parent_id, root_id, type, subtype, content, markdown, alias, hpath, box, created, updated, ial)",
                "- refs(id, block_id, root_id, def_block_id, def_block_root_id, def_block_parent_id, content)",
                "- attributes(id, name, value, block_id, root_id)",
                "常用条件：文档 type = 'd'；待办 type = 'i' and subtype = 't'；引用关系用 refs.def_block_id。",
            );
        }
        lines.push(
            "模板变量（运行前会被替换）：{{CurDocId}} 当前文档 ID、{{CurRootId}} 当前根文档 ID、"
                + "{{yyyy}} {{MM}} {{dd}} {{yy}} {{today}}。",
            "只读查询，不要修改数据；结果最多取 500 条，建议自行 limit。",
        );
        if (current) {
            lines.push("", jsMode ? "我当前的 JS：" : "我当前的 SQL：", current);
        }
        lines.push("", "请直接输出可粘贴的" + (jsMode ? " JS 代码" : " SQL") + "，并用一两句话说明查询含义。");
        return lines.join("\n");
    }

    openBucketDialog(bucket) {
        const editing = !!bucket;
        const box = this.dialog(
            editing ? this.t("bucketEdit", "Edit bucket") : this.t("bucketNew", "New bucket"),
            '<div class="b3-label__text">' + escapeHtml(this.t("bucketName", "Name")) + '</div>'
            + '<input class="b3-text-field fn__block" data-role="name">'
            + '<div class="b3-label__text abstract-tree__gap">' + escapeHtml(this.t("bucketMode", "模式")) + '</div>'
            + '<select class="b3-select fn__block" data-role="bmode">'
            + '<option value="sql">SQL</option>'
            + '<option value="js">JS</option>'
            + '</select>'
            + '<div class="abstract-tree__gap" data-role="tplwrap"></div>'
            + '<div class="b3-label__text abstract-tree__gap" data-role="hint"></div>'
            + '<textarea class="b3-text-field fn__block abstract-tree__code" rows="8" data-role="input"></textarea>'
            + '<div class="abstract-tree__row abstract-tree__gap">'
            + '<button type="button" class="b3-button b3-button--outline" data-role="btest">'
            + escapeHtml(this.t("bucketTest", "测试运行")) + '</button>'
            + '<button type="button" class="b3-button b3-button--outline" data-role="bprompt">'
            + escapeHtml(this.t("bucketAiPrompt", "复制 AI 提示词")) + '</button>'
            + '</div>'
            + '<div class="b3-label__text abstract-tree__gap" data-role="btestout"></div>'
            + '<div class="b3-label__text abstract-tree__gap">' + escapeHtml(this.t("bucketPost", "结果显示")) + '</div>'
            + '<select class="b3-select fn__block" data-role="bpost">'
            + '<option value="">' + escapeHtml(this.t("bucketPostNone", "原块（直接显示）")) + '</option>'
            + '<option value="fb2p">' + escapeHtml(this.t("bucketPostFb2p", "块所在容器")) + '</option>'
            + '<option value="b2doc">' + escapeHtml(this.t("bucketPostDoc", "所属文档")) + '</option>'
            + '</select>'
            + '<div class="abstract-tree__row abstract-tree__gap">'
            + '<div class="b3-label__text">' + escapeHtml(this.t("bucketRefreshOnExpand", "展开时刷新")) + '</div>'
            + '<input class="b3-switch fn__flex-center" type="checkbox" data-role="bexpand">'
            + '</div>'
            + '<div class="abstract-tree__row">'
            + '<div class="b3-label__text">' + escapeHtml(this.t("bucketRefreshOnSwitch", "切换文档时刷新")) + '</div>'
            + '<input class="b3-switch fn__flex-center" type="checkbox" data-role="bswitch">'
            + '</div>'
            + '<div class="abstract-tree__row abstract-tree__gap">'
            + '<div class="b3-label__text">' + escapeHtml(this.t("bucketShowDocs", "显示子文档")) + '</div>'
            + '<input class="b3-switch fn__flex-center" type="checkbox" data-role="bchildren">'
            + '</div>', (root) => {
                const nameEl = root.querySelector('[data-role="name"]');
                const inputEl = root.querySelector('[data-role="input"]');
                const name = nameEl ? nameEl.value.trim() : "";
                const input = inputEl ? inputEl.value.trim() : "";
                if (!name) {
                    showMessage(this.t("bucketNameRequired", "Name is required"), 3000, "error");
                    return false;
                }
                if (!input) {
                    showMessage(this.t("bucketInputRequired", "Rule is required"), 3000, "error");
                    return false;
                }
                const childEl = root.querySelector('[data-role="bchildren"]');
                const expandEl = root.querySelector('[data-role="bexpand"]');
                const switchEl = root.querySelector('[data-role="bswitch"]');
                const extra = {
                    post: (root.querySelector('[data-role="bpost"]') || {}).value || "",
                    refreshOnExpand: expandEl && expandEl.checked ? "always" : "",
                    refreshOnDocSwitch: switchEl && switchEl.checked ? "always" : "",
                    js: (root.querySelector('[data-role="bmode"]') || {}).value === "js",
                    // 默认不展开条目自身的子文档（引用 ∪ 目录）
                    hideChildren: !(childEl && childEl.checked),
                };
                const list = (this.settings.buckets || []).slice();
                if (editing) {
                    const index = list.findIndex((item) => item.id === bucket.id);
                    if (index >= 0) {
                        // 保留 emoji 等未在对话框里编辑的字段
                        const next = Object.assign({}, bucket, {id: bucket.id, name: name, input: input}, extra);
                        delete next.type;
                        delete next.sort;
                        delete next.limit;
                        list[index] = next;
                    }
                } else {
                    list.push(Object.assign({id: String(Date.now()), name: name, input: input}, extra));
                }
                this.settings.buckets = list;
                this.saveSettings();
                this.invalidate({type: "bucket", id: editing ? bucket.id : ""});
                this.refresh(false).catch(() => {
                });
                return true;
            }, this.t("save", "Save"));
        const root = box.element;
        const nameEl = root.querySelector('[data-role="name"]');
        const inputEl = root.querySelector('[data-role="input"]');
        const hintEl = root.querySelector('[data-role="hint"]');
        const tplWrap = root.querySelector('[data-role="tplwrap"]');
        const postEl = root.querySelector('[data-role="bpost"]');
        const expandEl = root.querySelector('[data-role="bexpand"]');
        const switchEl = root.querySelector('[data-role="bswitch"]');
        const childEl = root.querySelector('[data-role="bchildren"]');
        if (childEl) {
            childEl.checked = editing ? bucket.hideChildren === false : false;
        }
        if (postEl) {
            postEl.value = editing ? String(bucket.post || "") : "";
        }
        if (expandEl) {
            expandEl.checked = editing ? String(bucket.refreshOnExpand || "") === "always" : false;
        }
        if (switchEl) {
            switchEl.checked = editing ? String(bucket.refreshOnDocSwitch || "") === "always" : false;
        }
        const testBtn = root.querySelector('[data-role="btest"]');
        const testOut = root.querySelector('[data-role="btestout"]');
        if (testBtn) {
            testBtn.addEventListener("click", async () => {
                const input = inputEl ? inputEl.value.trim() : "";
                if (!input) {
                    if (testOut) {
                        testOut.textContent = this.t("bucketInputRequired", "Rule is required");
                    }
                    return;
                }
                const temp = {
                    id: "__preview__",
                    input: input,
                    js: !!(modeEl && modeEl.value === "js"),
                    post: (postEl && postEl.value) || "",
                };
                testBtn.setAttribute("disabled", "disabled");
                const started = Date.now();
                try {
                    const ids = await this.loadBucketDocs(temp, this.settings.notebook, this.excludeList());
                    const error = this.bucketErrors.get("__preview__");
                    this.clearBucketCache("__preview__");
                    if (!testOut) {
                        return;
                    }
                    if (error) {
                        testOut.textContent = error;
                        return;
                    }
                    if (ids.length === 0) {
                        testOut.textContent = this.t("bucketEmpty", "无结果");
                        return;
                    }
                    const names = ids.slice(0, 10).map((id) => this.labelOf(id) || id);
                    testOut.textContent = this.format("bucketTestResult", "共 {n} 条：{names}",
                        {n: String(ids.length), names: names.join(" / ")}) + " · " + (Date.now() - started) + "ms";
                } catch (e) {
                    if (testOut) {
                        testOut.textContent = String((e && e.message) || e);
                    }
                } finally {
                    testBtn.removeAttribute("disabled");
                }
            });
        }
        const modeEl = root.querySelector('[data-role="bmode"]');
        if (modeEl) {
            modeEl.value = editing && bucket.js ? "js" : "sql";
            modeEl.addEventListener("change", () => {
                updateHint();
                refreshTemplates().catch(() => {
                });
            });
        }
        const promptBtn = root.querySelector('[data-role="bprompt"]');
        if (promptBtn) {
            promptBtn.addEventListener("click", () => {
                const jsMode = !!(modeEl && modeEl.value === "js");
                const text = this.bucketAiPrompt(jsMode, inputEl ? inputEl.value.trim() : "");
                this.writeClipboard(text).then((ok) => {
                    if (ok) {
                        showMessage(this.t("bucketPromptCopied", "已复制提示词"), 3000);
                        return;
                    }
                    showMessage(this.t("copyFail", "Copy failed"), 3000, "error");
                });
            });
        }
        const updateHint = () => {
            if (hintEl) {
                const jsMode = modeEl && modeEl.value === "js";
                hintEl.textContent = jsMode
                    ? this.t("bucketJsHint", "返回块 ID 数组；可用 api.sql / kit.request，docId 为当前文档 ID")
                    : this.t("bucketHintSql", "SQL returning document ids (column id/doc or first column)");
            }
        };
        const buildTemplateSelect = (rawList) => {
            if (!tplWrap) {
                return;
            }
            const list = rawList || [];
            tplWrap.innerHTML = "";
            if (!list || list.length === 0) {
                return;
            }
            const select = document.createElement("select");
            select.className = "b3-select fn__block";
            const placeholder = document.createElement("option");
            placeholder.value = "";
            placeholder.textContent = this.t("bucketTplPick", "Apply template…");
            select.appendChild(placeholder);
            list.forEach((tpl, index) => {
                const option = document.createElement("option");
                option.value = String(index);
                option.textContent = tpl.label;
                select.appendChild(option);
            });
            select.addEventListener("change", () => {
                if (select.value === "") {
                    return;
                }
                const tpl = list[Number(select.value)];
                if (tpl) {
                    if (inputEl) {
                        inputEl.value = tpl.input;
                    }
                    if (nameEl) {
                        nameEl.value = tpl.name || "";
                    }
                    const tplMode = this.jsTemplates().some((item) => item.input === tpl.input) ? "js" : "sql";
                    if (modeEl && modeEl.value !== tplMode) {
                        modeEl.value = tplMode;
                        updateHint();
                        refreshTemplates().catch(() => {
                        });
                    }
                }
                select.value = "";
            });
            tplWrap.appendChild(select);
        };
        const refreshTemplates = async () => {
            if (modeEl && modeEl.value === "js") {
                buildTemplateSelect(this.jsTemplates());
                return;
            }
            buildTemplateSelect(this.sqlTemplates());
        };
        if (nameEl) {
            nameEl.value = editing ? bucket.name : "";
        }
        if (inputEl) {
            inputEl.value = editing ? bucket.input : "";
        }
        updateHint();
        refreshTemplates().catch(() => {
        });
        if (nameEl) {
            nameEl.focus();
        }
    }

    showBackgroundMenu(event) {
        const menu = new Menu("abstract-tree-bg");
        menu.addItem({
            icon: "iconAdd",
            label: this.t("newDoc", "新建文档"),
            click: () => this.requestCreate(""),
        });
        menu.addItem({
            icon: "iconAdd",
            label: this.t("bucketNew", "New bucket"),
            click: () => this.openBucketDialog(null),
        });
        menu.addItem({
            icon: "iconRefresh",
            label: this.t("refresh", "Refresh"),
            click: () => {
                this.cache = null;
                this.refresh(false).catch(() => {
                });
            },
        });
        menu.open({x: event.clientX, y: event.clientY, isLeft: true});
    }

    showMoreMenu(event) {
        const pos = {clientX: event.clientX, clientY: event.clientY};
        const buttons = this.settings.buttons || {};
        const menu = new Menu("abstract-tree-more");
        if (buttons.expandAll !== false) {
            menu.addItem({icon: "iconExpand", label: this.t("expandAll", "Expand all"), click: () => this.expandAll()});
        }
        if (buttons.collapseAll !== false) {
            menu.addItem({icon: "iconContract", label: this.t("collapseAll", "Collapse all"), click: () => {
                this.expanded.clear();
                this.saveState();
                this.render();
            }});
        }
        menu.addItem({
            icon: "iconSettings",
            label: this.t("settings", "Settings"),
            click: () => this.openNativeSetting(),
        });
        menu.open({x: pos.clientX, y: pos.clientY, isLeft: true});
    }

    addSortItems(menu, modes) {        modes.forEach((mode) => {
            const item = {label: this.t(mode[1], mode[2]), click: () => {
                this.settings.sort = mode[0];
                this.saveSettings();
                this.render();
            }};
            if (this.settings.sort === mode[0]) {
                item.icon = "iconCheck";
            }
            menu.addItem(item);
        });
    }

    showSortMenu(event) {
        const pos = {clientX: event.clientX, clientY: event.clientY};
        const menu = new Menu("abstract-tree-sort");
        this.addSortItems(menu, SORT_MODES.filter((mode) => !METRIC_SORTS.has(mode[0])));
        menu.open({x: pos.clientX, y: pos.clientY, isLeft: true});
    }

    // 与思源原生一致：移动端走 JSAndroid/JSHarmony/WKWebView 桥，桌面/浏览器端走 navigator.clipboard，
    // 最后兜底 execCommand("copy")。Docker 常用 http + 局域网 IP 访问，非安全上下文里 clipboard 不可用，必须靠兜底
    async writeClipboard(text) {
        const value = String(text == null ? "" : text);
        try {
            if (window.JSAndroid && typeof window.JSAndroid.writeClipboard === "function") {
                window.JSAndroid.writeClipboard(value);
                return true;
            }
            if (window.JSHarmony && typeof window.JSHarmony.writeClipboard === "function") {
                window.JSHarmony.writeClipboard(value);
                return true;
            }
            if (window.webkit && window.webkit.messageHandlers
                && window.webkit.messageHandlers.setClipboard) {
                window.webkit.messageHandlers.setClipboard.postMessage(value);
                return true;
            }
        } catch (e) {
            // fall through
        }
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(value);
                return true;
            }
        } catch (e) {
            // fall through
        }
        try {
            const area = document.createElement("textarea");
            area.value = value;
            area.setAttribute("readonly", "");
            area.style.position = "fixed";
            area.style.left = "-9999px";
            document.body.appendChild(area);
            area.select();
            area.setSelectionRange(0, value.length);
            const ok = document.execCommand("copy");
            document.body.removeChild(area);
            return !!ok;
        } catch (e) {
            return false;
        }
    }

    copyId(id) {
        this.writeClipboard(id).then((ok) => {
            if (ok) {
                showMessage(this.t("copied", "Copied"));
                return;
            }
            // 复制失败时把 ID 显示出来，移动端/浏览器仍可手动复制
            showMessage(id, 5000);
        });
    }

    duplicateDoc(id) {
        fetchSyncPost("/api/filetree/duplicateDoc", {id: id}).then((r) => {
            if (!r || r.code !== 0) {
                showMessage((r && r.msg) || this.t("copyFail", "Copy failed"), 4000, "error");
                return;
            }
            this.invalidate("all");
            this.refresh(false).catch(() => {
            });
            showMessage(this.t("duplicated", "已创建副本"));
        }).catch(() => {
            showMessage(this.t("copyFail", "Copy failed"), 3000, "error");
        });
    }

    copyRef(id, text) {
        const anchor = String(text || "").replace(/'/g, "").trim();
        this.copyText(anchor ? "((" + id + " '" + anchor + "'))" : "((" + id + "))");
    }

    copyText(text) {
        const value = String(text || "");
        this.writeClipboard(value).then((ok) => {
            if (ok) {
                showMessage(this.t("copied", "Copied"));
                return;
            }
            showMessage(this.t("copyFail", "Copy failed"), 3000, "error");
        });
    }

    /* ------------------------------ dialogs ------------------------------ */

    dialog(title, content, onOk, okText) {
        const box = new Dialog({
            title: title,
            content: '<div class="b3-dialog__content">' + content + '</div>'
                + '<div class="b3-dialog__action">'
                + '<button class="b3-button b3-button--cancel">' + escapeHtml(this.t("cancel", "Cancel")) + '</button>'
                + '<div class="fn__space"></div>'
                + '<button class="b3-button b3-button--text">' + escapeHtml(okText || this.t("confirm", "OK")) + '</button>'
                + '</div>',
            width: "520px",
        });
        const cancel = box.element.querySelector(".b3-button--cancel");
        const ok = box.element.querySelector(".b3-button--text");
        if (cancel) {
            cancel.addEventListener("click", () => box.destroy());
        }
        if (ok) {
            ok.addEventListener("click", () => {
                const result = onOk(box.element);
                if (result !== false) {
                    box.destroy();
                }
            });
        }
        return box;
    }

    confirm(title, html, onOk) {
        this.dialog(title, '<div class="fn__pre-wrap">' + html + '</div>', () => {
            onOk();
        });
    }

    /* ------------------------------ settings ------------------------------ */

    async loadNotebooks() {
        if (this.notebooks) {
            return this.notebooks;
        }
        try {
            const res = await fetchSyncPost("/api/notebook/lsNotebooks", {});
            if (res && res.code === 0 && res.data && Array.isArray(res.data.notebooks)) {
                this.notebooks = res.data.notebooks
                    .filter((nb) => !nb.closed)
                    .map((nb) => ({id: nb.id, name: nb.name}));
            } else {
                this.notebooks = [];
            }
        } catch (e) {
            this.notebooks = [];
        }
        return this.notebooks;
    }

    settingFields() {
        const notebooks = window.siyuan && Array.isArray(window.siyuan.notebooks) ? window.siyuan.notebooks : [];
        return [
            {
                key: "sort", type: "select", titleKey: "settingsSort", fallback: "Sort",
                options: SORT_MODES.map((mode) => [mode[0], this.t(mode[1], mode[2])]),
            },
            {
                key: "showOrphan", type: "switch", titleKey: "settingsShowOrphan", fallback: "Show unlinked bucket",
            },
            {
                key: "orphanLimit", type: "number", titleKey: "settingsOrphanLimit", fallback: "Max unlinked docs",
            },
            {
                key: "displayName", type: "select", titleKey: "settingsDisplayName", fallback: "Display name",
                options: [
                    ["title", this.t("displayTitle", "Title")],
                    ["alias", this.t("displayAlias", "Alias")],
                    ["path", this.t("displayPath", "Path tail")],
                ],
            },
            {
                key: "maxMenuName", type: "number", titleKey: "settingsMaxMenu", fallback: "Menu name length",
                min: 0, max: 60, fallbackValue: 10,
            },
            {
                key: "showIcon", type: "switch", titleKey: "settingsShowIcon", fallback: "Show icons",
            },
            {
                key: "notebook", type: "select", titleKey: "settingsNotebook", fallback: "Notebook",
                options: [["", this.t("allNotebooks", "All notebooks")]].concat(
                    notebooks.map((nb) => [nb.id, nb.name || nb.id]),
                ),
            },
            {
                key: "followActiveNotebook", type: "switch",
                titleKey: "settingsFollowNotebook", fallback: "Follow active notebook",
            },
            {
                key: "dockPosition", type: "select", titleKey: "settingsDock", fallback: "Dock position",
                options: DOCK_POSITIONS.map((pos) => [pos, pos]),
            },
            {
                key: "exclude", type: "area", titleKey: "settingsExclude", fallback: "Excluded paths",
                placeholder: "/空间/滴答",
            },
            {
                key: "bucketTtl", type: "number", titleKey: "settingsBucketTtl", fallback: "Bucket cache TTL (seconds)",
                min: 1, max: 3600, fallbackValue: 300,
            },
            {key: "autoReveal", type: "switch", titleKey: "settingsAutoReveal", fallback: "Auto reveal"},
            {key: "autoRefresh", type: "switch", titleKey: "settingsAutoRefresh", fallback: "Auto refresh"},
            {key: "expandTargetOnDrop", type: "switch", titleKey: "settingsExpandOnDrop", fallback: "Expand target on drop"},
            {key: "startupOpen", type: "switch", titleKey: "settingsStartupOpen", fallback: "Open on startup"},
            {key: "showRibbonIcon", type: "switch", titleKey: "settingsRibbon", fallback: "Top bar icon"},
        ];
    }

    syncSettingPanel() {
        const els = this.settingEls || {};
        this.settingFields().forEach((field) => {
            const el = els[field.key];
            if (!el) {
                return;
            }
            if (field.type === "switch") {
                el.checked = !!this.settings[field.key];
            } else {
                const value = this.settings[field.key];
                el.value = value === undefined || value === null ? "" : String(value);
            }
        });
        Object.keys(DEFAULT_BUTTONS).forEach((key) => {
            const el = els["btn_" + key];
            if (el) {
                el.checked = this.settings.buttons[key] !== false;
            }
        });
    }

    openNativeSetting() {
        this.syncSettingPanel();
        if (this.setting && typeof this.setting.open === "function") {
            this.setting.open(this.displayName || this.name);
            return;
        }
        showMessage(this.t("settingsUnavailable", "当前环境不支持原生设置面板"), 4000, "error");
    }

    initSettingPanel() {
        if (typeof Setting !== "function") {
            return false;
        }
        let panel;
        try {
            panel = new Setting({
                confirmCallback: () => this.applySettingPanel(),
            });
        } catch (e) {
            return false;
        }
        this.setting = panel;
        this.settingEls = {};

        const makeSelect = (key, options, current) => {
            const el = document.createElement("select");
            el.className = "b3-select fn__size200";
            options.forEach((entry) => {
                const option = document.createElement("option");
                option.value = entry[0];
                option.textContent = entry[1];
                if (entry[0] === current) {
                    option.selected = true;
                }
                el.appendChild(option);
            });
            this.settingEls[key] = el;
            return el;
        };
        const makeSwitch = (key, checked) => {
            const el = document.createElement("input");
            el.type = "checkbox";
            el.className = "b3-switch fn__flex-center";
            el.checked = !!checked;
            this.settingEls[key] = el;
            return el;
        };
        const makeText = (key, value, placeholder) => {
            const el = document.createElement("input");
            el.className = "b3-text-field fn__size200";
            el.value = value || "";
            if (placeholder) {
                el.placeholder = placeholder;
            }
            this.settingEls[key] = el;
            return el;
        };
        const makeArea = (key, value, placeholder) => {
            const el = document.createElement("textarea");
            el.className = "b3-text-field fn__block";
            el.rows = 3;
            el.value = value || "";
            if (placeholder) {
                el.placeholder = placeholder;
            }
            this.settingEls[key] = el;
            return el;
        };

        this.settingFields().forEach((field) => {
            panel.addItem({
                title: this.t(field.titleKey, field.fallback),
                createActionElement: () => {
                    if (field.type === "select") {
                        return makeSelect(field.key, field.options, this.settings[field.key]);
                    }
                    if (field.type === "switch") {
                        return makeSwitch(field.key, this.settings[field.key]);
                    }
                    if (field.type === "area") {
                        return makeArea(field.key, this.settings[field.key], field.placeholder);
                    }
                    const current = this.settings[field.key];
                    return makeText(field.key, current === undefined || current === null ? "" : String(current), field.placeholder);
                },
            });
        });
        Object.keys(DEFAULT_BUTTONS).forEach((key) => {
            panel.addItem({
                title: this.t("button" + key.charAt(0).toUpperCase() + key.slice(1), key),
                createActionElement: () => makeSwitch("btn_" + key, this.settings.buttons[key] !== false),
            });
        });
        return true;
    }

    applySettingPanel() {
        const els = this.settingEls || {};
        const readField = (field) => {
            const el = els[field.key];
            if (!el) {
                return undefined;
            }
            if (field.type === "switch") {
                return !!el.checked;
            }
            if (field.type === "number") {
                const raw = String(el.value).trim();
                if (raw === "") {
                    return field.fallbackValue;
                }
                let num = Number(raw);
                if (isNaN(num)) {
                    return undefined;
                }
                if (field.min !== undefined) {
                    num = Math.max(field.min, num);
                }
                if (field.max !== undefined) {
                    num = Math.min(field.max, num);
                }
                return num;
            }
            return el.value;
        };
        const prevNotebook = String(this.settings.notebook || "");
        this.settingFields().forEach((field) => {
            const value = readField(field);
            if (value !== undefined) {
                this.settings[field.key] = value;
            }
        });
        Object.keys(DEFAULT_BUTTONS).forEach((key) => {
            const el = els["btn_" + key];
            if (el) {
                this.settings.buttons[key] = !!el.checked;
            }
        });
        this.saveSettings();
        // 只有换库需要全量重扫；其它设置只重建视图，避免无谓的全表查询
        this.invalidate(String(this.settings.notebook || "") !== prevNotebook ? "structure" : "settings");
        if (this.settings.showRibbonIcon) {
            this.addRibbon();
        } else if (this.topBar) {
            this.topBar.remove();
            this.topBar = null;
        }
        if (this.listEl) {
            this.renderSkeleton();
        }
        this.refresh(false).catch(() => {
        });
    }

    /* ------------------------------ writes ------------------------------ */

    isDescendant(candidate, ancestor) {
        if (!this.tree) {
            return false;
        }
        // 引用子与目录子同等对待：任一关系上的后代都算后代，避免拖出混合环
        const stack = this.kidsOf(ancestor).slice();
        const seen = new Set();
        while (stack.length > 0) {
            const id = stack.pop();
            if (id === candidate) {
                return true;
            }
            if (seen.has(id)) {
                continue;
            }
            seen.add(id);
            this.kidsOf(id).forEach((kid) => stack.push(kid));
        }
        return false;
    }

    siblingParentOf(id) {
        if (!this.tree) {
            return "";
        }
        const parents = this.tree.ups.get(id) || [];
        if (parents.length === 0) {
            return "";
        }
        return parents[0];
    }

    requestMove(childId, fromId, toId, append, anchorSibling) {
        if (this.busy || !this.tree) {
            return;
        }
        if (!fromId) {
            append = true;
        }
        if (toId === childId) {
            showMessage(this.t("selfDrop", "Cannot drop here"));
            return;
        }
        if (this.isBucketId(toId)) {
            return;
        }
        if (this.isDescendant(toId, childId)) {
            showMessage(this.t("cycle", "Cycle"), 4000, "error");
            return;
        }
        const tree = this.tree;
        const action = append ? this.t("actionAppend", "add parent") : this.t("actionMove", "change parent");
        const html = escapeHtml(this.format("moveConfirm",
            'Change the parent of "{child}" from "{from}" to "{to}"?', {
                child: String(this.short(tree.name(childId)) || ""),
                from: fromId ? String(this.short(tree.name(fromId)) || "") : this.t("noParent", "Unlinked"),
                to: String(this.short(tree.name(toId)) || ""),
            }));
        this.confirm(this.t("moveTitle", "Change parent") + " · " + action, html, () => {
            this.doMove(childId, fromId, toId, append).catch(() => {
            });
        });
        void anchorSibling;
    }

    async doMove(childId, fromId, toId, append) {
        if (this.busy) {
            return;
        }
        this.busy = true;
        try {
            await this.updateParentRef(childId, fromId, toId, append);
            this.expanded.add(this.ctxOf(toId, childId));
            if (this.settings.expandTargetOnDrop) {
                this.expanded.add(this.ctxOf("", toId));
            }
            this.saveState();
            this.invalidate({type: "doc", id: childId});
            showMessage(this.t("moveDone", "Parent updated"));
            await this.refresh(false);
        } catch (e) {
            showMessage(this.format("moveFail", "Update failed: {msg}",
                {msg: String((e && e.message) || e)}), 6000, "error");
        } finally {
            this.busy = false;
        }
    }

    async firstBlock(childId) {
        const rows = await this.sql("select b.id as fid, b.markdown as md from blocks b "
            + "where b.parent_id = '" + childId + "' and b.type != 'd' and b.markdown like '%((%' "
            + "order by b.rowid limit 200");
        if (rows.length === 0) {
            return null;
        }
        const flags = await this.firstChildFlags(rows.map((row) => row.fid));
        if (flags) {
            const hit = rows.find((row) => flags.has(row.fid));
            if (hit) {
                return hit;
            }
        }
        const property = rows.find((row) => this.looksLikeProperty(row.md));
        return property || rows[0];
    }

    tokenFor(parentId) {
        const parentName = String((this.tree && this.tree.name(parentId)) || "");
        const anchor = parentName.split("'").join("’");
        return "((" + parentId + " '" + anchor + "'))";
    }

    async writeBlock(id, markdown) {
        const res = await fetchSyncPost("/api/block/updateBlock", {
            id: id,
            dataType: "markdown",
            data: markdown,
        });
        if (!res || res.code !== 0) {
            throw new Error((res && res.msg) || "updateBlock failed");
        }
    }

    async updateParentRef(childId, oldParentId, newParentId, append) {
        const block = await this.firstBlock(childId);
        if (!block) {
            throw new Error(this.t("noOldRef", "No first block"));
        }
        const markdown = String(block.md || "");
        const token = this.tokenFor(newParentId);
        if (append) {
            if (markdown.indexOf("((" + newParentId) >= 0) {
                return;
            }
            const next = markdown + "\nup: " + token;
            await this.writeBlock(block.fid, next);
            return;
        }
        const start = markdown.indexOf("((" + oldParentId);
        if (start < 0) {
            throw new Error(this.t("noOldRef", "No link to the old parent"));
        }
        const end = markdown.indexOf("))", start);
        if (end < 0) {
            throw new Error(this.t("noOldRef", "No link to the old parent"));
        }
        const next = markdown.slice(0, start) + token + markdown.slice(end + 2);
        if (next === markdown) {
            return;
        }
        await this.writeBlock(block.fid, next);
    }

    requestDetach(childId, parentId) {
        if (this.busy || !this.tree) {
            return;
        }
        const html = escapeHtml(this.format("detachConfirm",
            'Remove "{child}" from "{parent}"?', {
                child: String(this.short(this.tree.name(childId)) || ""),
                parent: String(this.short(this.tree.name(parentId)) || ""),
            }));
        this.confirm(this.t("detachTitle", "Remove parent"), html, () => {
            this.doDetach(childId, parentId).catch(() => {
            });
        });
    }

    async doDetach(childId, parentId) {
        if (this.busy) {
            return;
        }
        this.busy = true;
        try {
            const block = await this.firstBlock(childId);
            if (!block) {
                throw new Error(this.t("noOldRef", "No first block"));
            }
            const markdown = String(block.md || "");
            const start = markdown.indexOf("((" + parentId);
            if (start < 0) {
                throw new Error(this.t("noOldRef", "No link to the old parent"));
            }
            const end = markdown.indexOf("))", start);
            if (end < 0) {
                throw new Error(this.t("noOldRef", "No link to the old parent"));
            }
            let next = markdown.slice(0, start) + markdown.slice(end + 2);
            next = next.split("up: \\n").join("").split("up: <br>").join("");
            const tailIndex = next.lastIndexOf("up:");
            if (tailIndex >= 0 && next.slice(tailIndex + 3).trim() === "") {
                next = next.slice(0, tailIndex);
            }
            if (next.trim() === "" || next.trim() === "up:") {
                throw new Error(this.t("lastParent", "This is the only parent link, editing would empty the block"));
            }
            await this.writeBlock(block.fid, next);
            this.invalidate({type: "doc", id: childId});
            showMessage(this.t("detachDone", "Parent removed"));
            await this.refresh(false);
        } catch (e) {
            showMessage(this.format("moveFail", "Update failed: {msg}",
                {msg: String((e && e.message) || e)}), 6000, "error");
        } finally {
            this.busy = false;
        }
    }

    requestCreate(parentId, mode) {
        if (this.busy || this.isBucketId(parentId)) {
            return;
        }
        // 直接创建，不再弹确认框
        this.createDoc(parentId, mode).catch(() => {
        });
    }

    // 思源节点 ID：yyyyMMddHHmmss + 7 位 36 进制字符，与 Lute.NewNodeID 同格式
    newNodeId() {
        const now = new Date();
        const pad = (value) => String(value).padStart(2, "0");
        const stamp = String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate())
            + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
        const chars = "0123456789abcdefghijklmnopqrstuvwxyz";
        let rand = "";
        for (let i = 0; i < 7; i++) {
            rand += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return stamp + "-" + rand;
    }

    // 原生新建文档管线：planDocCreate 出计划，逐步 createDocByParent 执行
    // purpose=document/reference 决定用「新建文档」还是「块引用新建文档」的保存位置
    // placement=child 作为 contextID 的子文档，configured 跟随笔记本设置
    async createDocByPlan(opts) {
        const planRes = await fetchSyncPost("/api/filetree/planDocCreate", {
            notebook: opts.notebook,
            contextID: opts.contextID,
            purpose: opts.purpose,
            title: opts.title,
            placement: opts.placement,
            reuse: false,
            id: opts.id,
        });
        if (!planRes || planRes.code !== 0 || !planRes.data) {
            throw new Error((planRes && planRes.msg) || "planDocCreate failed");
        }
        const plan = planRes.data;
        if (plan.ambiguity) {
            throw new Error(this.t("createAmbiguous", "文档祖先不明确，请在文件树中选中父文档后重试"));
        }
        if (plan.existingID) {
            return String(plan.existingID);
        }
        const steps = plan.steps || [];
        if (steps.length === 0) {
            throw new Error((planRes && planRes.msg) || "planDocCreate failed");
        }
        if (opts.markdown) {
            // 初始内容交给内核随文档一起落盘，保证引用块就是第一个块
            steps[steps.length - 1].markdown = opts.markdown;
        }
        let created = "";
        for (const step of steps) {
            const res = await fetchSyncPost("/api/filetree/createDocByParent", step);
            if (!res || res.code !== 0 || !res.data || !("document" in res.data)) {
                throw new Error((res && res.msg) || "createDocByParent failed");
            }
            created = String(res.data.id || "");
        }
        return created;
    }

    // 原生要求 contextID 是真实文档，根级新建时用当前选中或库内任一文档
    async contextDocId(box, preferId) {
        if (preferId) {
            const rows = await this.sql("select id from blocks where type = 'd' and id = '" + preferId
                + "' and box = '" + box + "' limit 1");
            if (rows.length > 0) {
                return String(rows[0].id);
            }
        }
        const rows = await this.sql("select id from blocks where type = 'd' and box = '" + box + "' limit 1");
        return rows.length > 0 ? String(rows[0].id) : box;
    }

    // mode: "ref" 走块引用新建（首块引用父文档，位置随块引用新建设置）；"dir" 作为父文档的目录子文档
    async createDoc(parentId, mode) {
        if (this.busy) {
            return;
        }
        this.busy = true;
        try {
            const refMode = mode === "ref" && !!parentId;
            let box = this.settings.notebook;
            let parentTitle = "";
            if (parentId && this.tree) {
                const rows = await this.sql("select box, content from blocks where id = '" + parentId + "' limit 1");
                if (rows.length === 0) {
                    throw new Error("parent document not found");
                }
                box = rows[0].box;
                parentTitle = String(rows[0].content || "").split("'").join("’");
            }
            if (!box) {
                const notebooks = await this.loadNotebooks();
                if (notebooks.length === 0) {
                    throw new Error("no notebook");
                }
                box = notebooks[0].id;
            }
            const newId = await this.createDocByPlan({
                notebook: box,
                contextID: parentId || await this.contextDocId(box, this.selected),
                purpose: refMode ? "reference" : "document",
                placement: parentId && !refMode ? "child" : "configured",
                // 空标题交给内核，由它写 title=未命名文档 并置 custom-sy-title-empty，与原生一致
                title: "",
                markdown: refMode ? "((" + parentId + " '" + parentTitle + "'))" : "",
                id: this.newNodeId(),
            });
            if (parentId) {
                this.expanded.add(parentId);
                if (newId) {
                    this.expanded.add(this.ctxOf(parentId, newId));
                }
            }
            this.saveState();
            // 目录子文档不含引用，只能靠目录索引上树，必须立即失效
            this.dropDirIndex();
            this.invalidate("structure");
            showMessage(this.t("newDocDone", "Document created"));
            await this.refresh(false);
            if (newId) {
                this.selected = newId;
                this.openDoc(newId);
            }
        } catch (e) {
            showMessage(this.format("createFail", "Create failed: {msg}",
                {msg: String((e && e.message) || e)}), 6000, "error");
        } finally {
            this.busy = false;
        }
    }

    openRename(id) {
        if (!this.tree) {
            return;
        }
        const current = String(this.tree.name(id) || "");
        const box = this.dialog(this.t("rename", "Rename"),
            '<div class="b3-dialog__content"><input class="b3-text-field fn__block" data-role="title"></div>', async (root) => {
                const input = root.querySelector('[data-role="title"]');
                const title = input ? input.value.trim() : "";
                if (!title || title === current) {
                    return true;
                }
                try {
                    // v3.9.0 起 renameDoc 也只认 path，id 不再生效
                    const ref = await this.docRef(id);
                    const res = await fetchSyncPost("/api/filetree/renameDoc", {
                        notebook: ref.notebook,
                        path: ref.path,
                        title: title,
                    });
                    if (!res || res.code !== 0) {
                        throw new Error((res && res.msg) || "renameDoc failed");
                    }
                    this.metaCache.delete(id);
                    this.dropDirIndex();
                    this.invalidate({type: "doc", id: id});
                    showMessage(this.t("renameDone", "Renamed"));
                    await this.refresh(false);
                } catch (e) {
                    showMessage(this.format("renameFail", "Rename failed: {msg}",
                        {msg: String((e && e.message) || e)}), 6000, "error");
                }
                return true;
            }, this.t("save", "Save"));
        const input = box.element.querySelector('[data-role="title"]');
        if (input) {
            input.value = current;
            input.focus();
            input.select();
        }
    }

    async requestDelete(id) {
        if (this.busy || !this.tree) {
            return;
        }
        let name = String(this.short(this.tree.name(id)) || "");
        let subCount = 0;
        try {
            // 与原生一致：删除前取一次文档信息，确认框里显示标题与子文档数
            const info = await fetchSyncPost("/api/block/getDocInfo", {id: id});
            if (info && info.code === 0 && info.data) {
                name = String(this.short(info.data.name || "") || name);
                subCount = Number(info.data.subFileCount) || 0;
            }
        } catch (e) {
            // 取不到详情就用树里的标题，仍然允许删除
        }
        const html = escapeHtml(subCount > 0
            ? this.format("deleteConfirmSub", 'Delete "{name}" and its {n} sub-documents?',
                {name: name, n: String(subCount)})
            : this.format("deleteConfirm", 'Delete "{name}"?', {name: name}))
            + '<div class="fn__hr"></div><div class="ft__smaller ft__on-surface">'
            + escapeHtml(this.t("deleteHistoryHint", "You can restore it from Data History.")) + '</div>';
        this.confirm(this.t("delete", "Delete"), html, () => {
            this.deleteDoc(id).catch(() => {
            });
        });
    }

    requestDeleteMany(ids) {
        if (this.busy || ids.length === 0) {
            return;
        }
        const html = escapeHtml(this.format("deleteManyConfirm", "Delete {n} documents?", {n: String(ids.length)}))
            + '<div class="fn__hr"></div><div class="ft__smaller ft__on-surface">'
            + escapeHtml(this.t("deleteHistoryHint", "You can restore it from Data History.")) + '</div>';
        this.confirm(this.t("delete", "Delete"), html, () => {
            this.deleteMany(ids).catch(() => {
            });
        });
    }

    async deleteDoc(id) {
        try {
            // v3.9.0 起 removeDoc 只认 path，id 不再生效
            const ref = await this.docRef(id);
            const res = await fetchSyncPost("/api/filetree/removeDoc", {notebook: ref.notebook, path: ref.path});
            if (!res || res.code !== 0) {
                throw new Error((res && res.msg) || "removeDoc failed");
            }
            showMessage(this.t("deleteDone", "Deleted"));
            this.dropDirIndex();
            this.invalidate("structure");
            await this.refresh(false);
        } catch (e) {
            showMessage(this.format("deleteFail", "Delete failed: {msg}",
                {msg: String((e && e.message) || e)}), 6000, "error");
        }
    }

    async deleteMany(ids) {
        if (this.busy) {
            return;
        }
        this.busy = true;
        try {
            const refs = await Promise.all(ids.map((id) => this.docRef(id).catch(() => null)));
            const paths = refs.filter((ref) => ref && ref.path).map((ref) => ref.path);
            let failed = refs.length - paths.length;
            if (paths.length > 0) {
                // 批量删除走 removeDocs，一次请求完成
                const res = await fetchSyncPost("/api/filetree/removeDocs", {paths: paths});
                if (!res || res.code !== 0) {
                    failed += paths.length;
                }
            }
            this.multi.clear();
            this.dropDirIndex();
            this.invalidate("structure");
            showMessage(failed > 0
                ? this.format("deletePartial", "Deleted with {n} failures", {n: String(failed)})
                : this.t("deleteDone", "Deleted"), 4000, failed > 0 ? "error" : undefined);
            await this.refresh(false);
        } finally {
            this.busy = false;
        }
    }

    openIcon(id, position) {
        // 图标选择走原生 openEmoji；仅在不可用时提示
        if (typeof openEmoji !== "function") {
            showMessage(this.t("iconUnavailable", "Icon list unavailable"), 4000, "error");
            return;
        }
        try {
            openEmoji({
                position: position || undefined,
                selectedCB: (value) => {
                    this.applyIcon(id, String(value || ""));
                },
            });
        } catch (e) {
            showMessage(this.t("iconUnavailable", "Icon list unavailable"), 4000, "error");
        }
    }

    async applyIcon(id, value) {
        try {
            const res = await fetchSyncPost("/api/attr/setBlockAttrs", {
                id: id,
                attrs: {icon: value},
            });
            if (!res || res.code !== 0) {
                throw new Error((res && res.msg) || "setBlockAttrs failed");
            }
            this.metaCache.delete(id);
            this.iconCache.delete(id);
            this.invalidate({type: "doc", id: id});
            await this.refresh(false);
        } catch (e) {
            showMessage(this.format("iconFail", "Set icon failed: {msg}",
                {msg: String((e && e.message) || e)}), 6000, "error");
        }
    }

    async toggleHidden(id) {
        if (!this.tree) {
            return;
        }
        const hidden = this.isHidden(id) || this.searchHidden(id);
        try {
            const attrs = {};
            attrs[HIDDEN_ATTR] = hidden ? "" : "1";
            const res = await fetchSyncPost("/api/attr/setBlockAttrs", {id: id, attrs: attrs});
            if (!res || res.code !== 0) {
                throw new Error((res && res.msg) || "setBlockAttrs failed");
            }
            this.metaCache.delete(id);
            // 同步隐藏事实源：目录索引 60s 内不重建，靠这里保持 isHidden 即时准确
            if (hidden) {
                this.hiddenDocs.delete(id);
            } else {
                this.hiddenDocs.add(id);
            }
            // 目录层级需要重建：隐藏文档要从目录索引移除，其子文档向上嫁接；存档同步作废
            this.dropDirIndex();
            this.invalidate({type: "doc", id: id});
            showMessage(hidden ? this.t("unhidden", "Shown in tree") : this.t("hiddenDone", "Hidden from tree"));
            await this.refresh(false);
        } catch (e) {
            showMessage(this.format("hideFail", "Hide failed: {msg}",
                {msg: String((e && e.message) || e)}), 6000, "error");
        }
    }
};

