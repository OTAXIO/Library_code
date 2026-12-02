/* Executed only on the paired page, in the page's JS world. Uses the existing
 * dataCompare component and its own UI methods. One fixed, observed public
 * business-client request can fill a verified intake note without toggling an
 * already-processed task. No credentials, auth internals or generic API proxy. */
async function runSACommand(command) {
  let submitted = false;
  let releaseReadOnlyPicker = null;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const stop = message => { throw new Error(message); };
  const pageKind = location.hash.split("?")[0] === "#/saPatentCompare/list" ? "patent" : "paper";
  const patent = pageKind === "patent";
  const pageFields = patent ? {id:"saPatentId", component:"saPatentCompare", current:"currentSaPatentId"} :
    {id:"saLzkId", component:"dataCompare", current:"currentSaLzkId"};
  const itemIds = row => String(row.itemId || "").split(",").map(x=>x.trim()).filter(Boolean);
  const check = () => {
    const u = new URL(location.href);
    if (u.hostname !== "admin.ir.lib.sjtu.edu.cn" || !["http:", "https:"].includes(u.protocol) ||
        u.hash.split("?")[0] !== (patent ? "#/saPatentCompare/list" : "#/dataCompare/list")) stop("已离开比对结果页或登录失效，请人工返回并重新核验");
    if (!Number.isFinite(command.expires) || Date.now() >= command.expires - 2500)
      stop("操作时限已到，停止后续动作；请核验已发出请求的结果");
  };
  const wait = async (predicate, label, timeout=35000) => {
    const deadline = Math.min(Date.now() + timeout, command.expires - 2500);
    while (Date.now() < deadline) {
      check();
      if (predicate()) return;
      await sleep(120);
    }
    stop(label + (submitted ? "超时。不要重复提交，先检查网页" :
      "超时。本次命令未提交写入；请检查网页窗口后重新定位"));
  };
  const visible = element => !!element && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
  const visibleAll = selector => [...document.querySelectorAll(selector)].filter(visible);
  const plain = value => {
    const el = document.createElement("textarea");
    el.innerHTML = String(value ?? "").replace(/<br\s*\/?\s*>/gi, "\n").replace(/<[^>]*>/g, "");
    return el.value;
  };
  // Chrome's extension messaging may reorder object keys. Compare content, not
  // serialization order, while preserving meaningful array order and types.
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  const equal = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
  // The desktop selects and verifies the roster owner; the page cannot see it.
  const assignedOwner = owner => typeof owner === "string" && !!owner && owner === owner.trim() && owner !== "（未分配）";
  const keys = ["id", pageFields.id, "itemId", "matchCount", "markStatus", "reason", "title", "titleValue",
    "doi", "doiValue", "wos", "wosValue", "claimStatus", "gh", "qr", "updateTime", "updateUsername", "remark", ...(patent ? ["zlmc", "zlh", "sqh", "markType", "zlmcSame", "zlhSame", "sqhSame"] : [])];
  const snap = row => {
    for (const key of ["id", pageFields.id, "itemId", "gh"]) {
      if (row[key] != null && typeof row[key] !== "string") stop("网页编号不是文本，可能已丢失精度；停止写入");
    }
    if (!["待处理", "已处理"].includes(row.markStatus)) stop("未知标记状态，需人工处理");
    if (!Number.isInteger(Number(row.matchCount)) || Number(row.matchCount) < 0) stop("匹配数量格式异常");
    const result = {};
    for (const key of keys) {
      const value = patent && key === "gh" ? String(row[key] ?? "").trim() : row[key] ?? "";
      if (!["string", "boolean", "number"].includes(typeof value)) stop("网页字段类型发生变化，停止操作");
      result[key] = value;
    }
    return result;
  };
  let claimIdentity = null;
  const reassignmentActions = ["prepare_reassignment", "inspect_reassignment", "cancel_reassignment", "submit_reassignment"];
  try {
    check();
    if (patent && !["status", "search", "inspect_claim", "prepare_claim", "submit_claim", "complete"].includes(command.action))
      stop("专利页不支持此命令");
    const scan = command.action === "cross_review_page";
    if (scan && command.page_size !== undefined &&
        (!Number.isInteger(command.page_size) || command.page_size < 1 || command.page_size > 1000))
      stop("复核 page_size 必须是 1–1000 的整数，未操作页面");
    if (![ "cross_review_page", "status", "search", "open_metadata", "open_claim", "inspect_claim", "prepare_claim", "submit_claim", "repair_correspondent", ...reassignmentActions, "link", "complete"].includes(command.action)) stop("不支持的命令");
    if (!scan && (typeof command.sa_id !== "string" || !command.sa_id || command.sa_id.length > 160)) stop("名单 ID 不合法");
    if (command.close_detail !== undefined &&
        (command.action !== "search" || typeof command.close_detail !== "boolean"))
      stop("只读详情收起参数无效，未操作窗口");
    const roots = [...document.querySelectorAll("*")].map(el => el.__vue__).filter(Boolean);
    const found = new Set(), visited = new Set();
    const visit = vm => {
      if (!vm || visited.has(vm)) return;
      visited.add(vm);
      if (vm.$options?.name === pageFields.component) found.add(vm);
      for (const child of vm.$children || []) visit(child);
    };
    roots.forEach(visit);
    if (found.size !== 1) stop("未找到唯一的比对页面组件，可能未登录或页面已升级");
    const vm = [...found][0];
    if (!vm.searchForm || !Array.isArray(vm.tableData) || !vm.page || typeof vm.getData !== "function") stop("页面结构不兼容");
    const query = async (filters = {}, page = 1) => {
      check();
      const defaults = {[pageFields.id]: command.sa_id, matchCount: null, claimStatus: "", markStatus: "",
        titleValue: "", doiValue: "", wosValue: "", qr: "", gh: "", reason: "", markType: null,
        updateUsername: "", createTimeRange: [], updateTimeRange: []};
      if (patent) {
        delete defaults.titleValue; delete defaults.doiValue; delete defaults.wosValue;
        Object.assign(defaults, {zlmc:"", zlh:"", sqh:""});
      }
      if (Object.keys(vm.searchForm).sort().join() !== Object.keys(defaults).sort().join()) stop("检索字段发生变化，需更新适配器");
      Object.assign(vm.searchForm, defaults, filters);
      vm.page.currentPage = page;
      const previous = vm.tableData;
      const request = vm.getData();
      if (!request || typeof request.then !== "function") stop("查询方法结构发生变化");
      let finished = false, failure;
      request.then(() => { finished = true; }, error => { failure = error; finished = true; });
      await wait(() => finished && !vm.loading, "查询记录");
      if (failure || vm.tableData === previous) stop("查询未取得新数据，可能登录失效或后台报错");
    };
    if (scan) {
      if (!assignedOwner(command.owner) || !Number.isInteger(command.page) || command.page < 1 ||
          command.page > 10000 || vm.loading || visibleAll(".el-dialog, .el-message-box, .el-drawer").length)
        stop("无法确认复核范围或有打开的操作窗口");
      const filters = {saLzkId: "", markStatus: "已处理", updateUsername: command.owner};
      const originalSize = vm.page.pageSize;
      try {
        if (command.page_size !== undefined) vm.page.pageSize = command.page_size;
        await query(filters, command.page);
        if (vm.page.currentPage !== command.page ||
            Object.entries(filters).some(([key, value]) => vm.searchForm[key] !== value))
          stop("复核查询的筛选条件已变化");
        const rows = vm.tableData.map(snap);
        if (rows.some(row => row.updateUsername !== command.owner || row.markStatus !== "已处理" || !row.saLzkId))
          stop("复核查询混入其他处理人或状态");
        return {ok: true, data: {protocol: 1, owner: command.owner, page: command.page,
          total: Number(vm.page.total), page_size: command.page_size ?? Number(vm.page.pageSize), rows}};
      } finally {
        if (command.page_size !== undefined) vm.page.pageSize = originalSize;
      }
    }
    const fresh = async () => {
      await query();
      if (Number(vm.page.total) !== 1 || vm.tableData.length !== 1) stop("名单 ID 未返回唯一结果，停止自动操作");
      const row = vm.tableData[0];
      if (row[pageFields.id] !== command.sa_id) stop("网页结果与名单 ID 不完全相同");
      snap(row);
      return row;
    };
    // Status never opens/closes a drawer. A previous read of THIS record can
    // leave its read-only detail visible; that must not block journal recovery.
    // Other records, edits, claim selections and unknown windows still stop.
    if (command.action === "status") {
      const guardSurface = () => {
        const windows = visibleAll(".el-dialog, .el-message-box, .el-drawer");
        if (!windows.length) return;
        const detail = vm.$refs?.compareDetailDrawer;
        const surfaces = (detail?.$children || []).filter(child => child.$options?.name === "ElDrawer");
        const ui = surfaces.length === 1 ? surfaces[0] : null, panel = ui?.$refs?.drawer;
        const childOpen = Object.values(detail?.$refs || {}).some(child =>
          child?.drawer === true || child?.dialogVisible === true || child?.dialogModalVisible === true);
        if (windows.length !== 1 || windows[0] !== panel || !panel?.isConnected ||
            !panel.matches(".el-drawer") || !ui.$el?.contains?.(panel) || ui.visible !== true ||
            detail.dialogVisible !== true || detail[pageFields.current] !== command.sa_id ||
            detail.dialogLoading || childOpen || vm.$refs?.compareStatusDialog?.dialogVisible)
          stop("网页有未关闭的窗口，请人工处理后再预检");
      };
      guardSurface();
      if (vm.loading) stop("列表仍在加载，请等待后重查");
      const row = snap(await fresh());
      guardSurface();
      return {ok: true, data: {row, page_kind: pageKind, non_sjtu_completion_protocol: 1, import_completion_protocol: 1,
        metadata_completion_protocol: 4, metadata_detail_protocol: 1, publisher_metadata_protocol: 2,
        publisher_journal_protocol: 2, publisher_correspondent_protocol: 2,
        native_claim_response_protocol:typeof vm.$http?.request==='function'?1:0,
        claim_queue_protocol:4, non_institution_author_protocol:1, need_import_protocol:1}};
    }
    const drawer = vm.$refs?.compareDetailDrawer;
    if (!drawer || typeof drawer.show !== "function") stop("未识别到比对详情组件");
    // A CompareDetailDrawer contains other drawers, some appended to body.
    // Bind to its direct ElDrawer instance + wrapper, never a global count or
    // the first descendant. ElDrawer's `closed` event also clears detail data.
    const drawerSurface = (owner, label, property = "dialogVisible") => {
      const candidates = (owner?.$children || []).filter(child => child.$options?.name === "ElDrawer");
      if (candidates.length !== 1) stop(label + "窗口结构未唯一识别，请人工关闭窗口后重试或更新扩展");
      const ui = candidates[0], root = ui.$el;
      if (typeof ui.closeDrawer !== "function" || typeof ui.$on !== "function" || typeof ui.$off !== "function")
        stop(label + "窗口结构不兼容（关闭方法或事件接口缺失），停止自动关闭");
      // Element UI can leave a logically-open drawer at an inert lazy root.
      // Some builds mount one non-interactive placeholder DIV (occasionally
      // with text) before creating the wrapper. Accept that shape only for a
      // read-only search; a stale logical-open flag is reconciled below. Never
      // dismiss a visible window or treat an interactive child as inert.
      const emptyComment = root?.nodeType === 8 && owner[property] === false && ui.visible !== true;
      const controls = root?.nodeType === 1 ?
        [...root.querySelectorAll("input, textarea, select, button, [role='dialog'], [contenteditable='true']")]
          .filter(visible) : [];
      const windows = visibleAll(".el-dialog, .el-message-box, .el-drawer");
      const nestedWindows = root?.nodeType === 1 ?
        root.querySelectorAll(".el-drawer, .el-drawer__wrapper, .el-dialog, .el-message-box").length : 0;
      const logicallyClosed = owner[property] === false && ui.visible !== true;
      const inertDiv = root?.nodeName === "DIV" &&
        command.action === "search" && label === "只读详情" && ui.rendered !== true &&
        root.childElementCount <= 1 &&
        controls.length === 0 && windows.length === 0 &&
        (logicallyClosed || (!root.matches(".el-drawer, .el-drawer__wrapper") && !ui.$refs?.drawer));
      const emptyRoot = emptyComment || inertDiv;
      // A closed, unrendered ElDrawer may retain an old panel ref or use a
      // drawer-class root. Neither is an open window if no controls/windows
      // are visible. Revalidate the actual panel after show() materializes it.
      if (ui.rendered !== true && emptyRoot && (logicallyClosed || !ui.$refs?.drawer))
        return {owner, ui, wrapper: null, panel: null, unrendered: true};
      // Different Element UI builds place the wrapper at the component root,
      // below a root container, or above the component's root element.
      let boundarySelector = ".el-drawer__wrapper";
      let wrappers = root?.nodeType === 1 ?
        (root.matches(".el-drawer__wrapper") ? [root] :
          root.closest(".el-drawer__wrapper") ? [root.closest(".el-drawer__wrapper")] :
            [...root.querySelectorAll(".el-drawer__wrapper")]) : [];
      // The production build uses a container without the legacy wrapper.
      // Use this ElDrawer's own panel ref to establish ownership; nested or
      // unrelated drawers are never selected from a global list.
      const ownPanel = ui.$refs?.drawer;
      if (wrappers.length === 0 && ownPanel?.matches?.(".el-drawer") && root?.contains?.(ownPanel)) {
        const container = ownPanel.closest(".el-drawer__container");
        const containers = root.matches(".el-drawer__container") ? [root] :
          [...root.querySelectorAll(".el-drawer__container")].filter(element => {
            const parent = element.parentElement?.closest(".el-drawer__container, .el-drawer");
            return !parent || !root.contains(parent);
          });
        if (container && containers.length === 1 && containers[0] === container) {
          boundarySelector = ".el-drawer__container";
          wrappers = [container];
        }
      }
      const wrapper = wrappers.length === 1 ? wrappers[0] : null;
      // Ref names are private implementation details. If absent, resolve a
      // unique panel inside THIS wrapper, excluding every nested drawer.
      const panels = wrapper ? [...wrapper.querySelectorAll(".el-drawer")]
        .filter(element => element.closest(boundarySelector) === wrapper) : [];
      const panel = ui.$refs?.drawer || (panels.length === 1 ? panels[0] : null);
      if (!wrapper?.isConnected || !panel?.matches?.(".el-drawer") ||
          panel.closest(boundarySelector) !== wrapper || panels.length !== 1 || panels[0] !== panel)
        stop(label + "窗口结构不兼容（根节点 " + (root?.nodeName || "无") +
          "，wrapper " + wrappers.length + " 个，直属面板 " + panels.length +
          " 个，rendered=" + String(ui.rendered) +
          "，逻辑开启=" + String(owner[property] === true) +
          "，UI可见=" + String(ui.visible === true) +
          "，子节点=" + String(root?.childElementCount ?? -1) +
          "，已挂载=" + String(root?.isConnected === true) +
          "，内部窗口=" + nestedWindows + "，可见控件=" + controls.length +
          "，全页可见窗口=" + windows.length +
          "，面板引用=" + String(panel?.nodeType === 1) +
          "，引用为抽屉=" + String(panel?.matches?.(".el-drawer") === true) +
          "，引用可见=" + String(panel?.nodeType === 1 && visible(panel)) +
          "，引用在根内=" + String(root?.contains?.(panel) === true) +
          "，引用有外框=" + String(!!panel?.closest?.(".el-drawer__wrapper")) +
          "，引用有容器=" + String(!!panel?.closest?.(".el-drawer__container")) +
          "，根可见=" + String(root?.nodeType === 1 && visible(root)) +
          "），停止自动关闭");
      return {owner, ui, wrapper, panel};
    };
    if (visibleAll(".el-dialog, .el-message-box").length)
      stop("网页存在未关闭的编辑/确认弹窗，请先人工处理并关闭");
    let detailSurface = drawerSurface(drawer, "只读详情");
    const previousClaim = drawer.$refs?.claimDetail;
    const claimSurface = previousClaim ? drawerSurface(previousClaim, "认领", "drawer") : null;
    if (claimSurface?.unrendered && previousClaim.drawer)
      stop("认领窗口状态与页面不一致，请人工核验，不能自动关闭");
    let closingClaim = !!claimSurface && (previousClaim.drawer || visible(claimSurface.wrapper) || visible(claimSurface.panel));
    const safeWindows = () => {
      if (visibleAll(".el-dialog, .el-message-box").length)
        stop("网页存在未关闭的编辑/确认弹窗，请先人工处理并关闭");
      const allowed = [detailSurface.panel, closingClaim ? claimSurface?.panel : null];
      const others = visibleAll(".el-drawer").filter(panel => !allowed.includes(panel));
      if (others.length) stop("网页另有 " + others.length + " 个查看/编辑或未知抽屉窗口，请人工处理并关闭；不会自动丢弃修改");
      if (drawer.$refs?.compareStatusDialog?.dialogVisible)
        stop("详情中的状态编辑窗口尚未关闭，请先人工处理");
      if (drawer.$refs?.itemEdit?.drawer || drawer.$refs?.itemEdit?.dialogVisible)
        stop("元数据编辑窗口尚未关闭，请先保存或取消，程序不会丢弃修改");
    };
    const cleanClaim = () => {
      const recoveryRead = ["search", "inspect_reassignment"].includes(command.action) &&
        command.authorization?.approved === true && command.authorization.sa_id === command.sa_id &&
        command.authorization.item_id === previousClaim.ids &&
        equal(previousClaim.__saReassignment, command.authorization);
      const ownedPreviousRead = command.action === "search" &&
        typeof previousClaim.__saAssistant === "string" && previousClaim.__saAssistant &&
        previousClaim.__saAssistant === drawer[pageFields.current] &&
        previousClaim.tableData?.id === previousClaim.ids;
      if (previousClaim.__saAssistant !== command.sa_id && !ownedPreviousRead && !recoveryRead || previousClaim.loading ||
          previousClaim.tableData?.metadata?.author?.some(author => author.data))
        stop("认领窗口存在人工操作或未保存选择，请先人工处理并关闭");
    };
    const closeDrawer = async (surface, property, label, guard = () => {}) => {
      const {owner, ui, wrapper, panel} = surface;
      safeWindows(); guard();
      if (owner[property] && typeof ui.beforeClose === "function") stop(label + "有额外关闭确认，请人工关闭后继续");
      let closed = !owner[property];
      const onClosed = () => { closed = true; };
      ui.$on("closed", onClosed);
      try {
        if (owner[property]) ui.closeDrawer(); // Same public UI lifecycle as its close button; once only.
        await vm.$nextTick();
        await wait(() => {
          safeWindows(); guard();
          if (owner[property] || ui.visible) stop(label + "窗口被重新打开或拒绝关闭，请人工处理");
          const current = drawerSurface(owner, label, property);
          if (current.ui !== ui || current.wrapper !== wrapper || current.panel !== panel)
            stop(label + "窗口在关闭时被替换，请重新定位");
          return closed && !visible(wrapper) && !visible(panel);
        }, label, 5000);
      } finally {
        ui.$off("closed", onClosed);
      }
    };
    safeWindows();
    if (closingClaim) {
      // If the user already closed a claim drawer, just wait for its animation;
      // do not issue a second close or require ownership of that manual action.
      const needsClose = previousClaim.drawer;
      await closeDrawer(claimSurface, "drawer", "收起已查找的认领窗口", needsClose ? cleanClaim : () => {});
      closingClaim = false;
      await wait(() => !drawer.dialogLoading, "等待详情刷新", 10000);
    }
    const closeReadOnlyDetail = () => {
      if (drawer.dialogLoading) stop("详情仍在加载，请等待后重查");
      const id = drawer[pageFields.current];
      return closeDrawer(detailSurface, "dialogVisible", "关闭只读详情", () => {
        if (drawer[pageFields.current] !== id && drawer[pageFields.current] !== "")
          stop("关闭期间详情目标已变化，请重新定位");
      });
    };
    if (detailSurface.unrendered && drawer.dialogVisible === true) {
      if (command.action !== "search")
        stop("只读详情状态与页面不一致，请先重新定位，不能继续修改");
      if (drawer.dialogLoading) stop("只读详情仍在加载，请等待后重查");
      safeWindows();
      drawer.dialogVisible = false; // No panel exists: reconcile UI state only.
      await vm.$nextTick();
      await wait(() => drawer.dialogVisible !== true && detailSurface.ui.visible !== true,
        "重置未渲染的只读详情", 2000);
      safeWindows();
    }
    if (drawer.dialogVisible) {
      if (drawer.dialogLoading) stop("详情仍在加载，请等待后重查");
      // Re-reading the same record needs a fresh request, not a close/reopen
      // cycle that can race the previous `closed` callback and clear new data.
      if (drawer[pageFields.current] !== command.sa_id) await closeReadOnlyDetail();
    } else if (visible(detailSurface.wrapper) || visible(detailSurface.panel)) {
      await closeReadOnlyDetail(); // A user-initiated close may still be animating.
    }
    if (vm.loading) stop("列表仍在加载，请等待后重查");
    let row = await fresh();
    const before = snap(row);
    if (patent) row = {...row, gh: before.gh};
    if (patent && ["inspect_claim", "prepare_claim", "submit_claim"].includes(command.action) &&
        (!/^[0-9]{1,40}$/.test(command.item_id || "") || !itemIds(row).includes(command.item_id) ||
         itemIds(row).length !== Number(row.matchCount) || new Set(itemIds(row)).size !== itemIds(row).length))
      stop("专利认领必须指定属于该行的单个 item_id");
    if (command.action !== "search") {
      if (!command.expected || Object.keys(command.expected).sort().join() !== [...keys].sort().join() ||
          !keys.every(key => before[key] === command.expected[key]))
        stop("网页数据在核验后已变化。请只读重查并再次核验，不能覆盖新数据");
    }
    let patentDetail = null;
    const showDetail = async () => {
      check();
      safeWindows();
      if (drawer.dialogVisible && drawer[pageFields.current] !== command.sa_id)
        stop("查询期间详情目标已变化，请重新定位");
      vm.showItemId(row);
      await vm.$nextTick();
      await wait(() => drawer.dialogVisible && !drawer.dialogLoading, "读取对比详情");
      // Modern details load staff cards through a second asynchronous native
      // reader. Await that public reader so closure never compares a half-
      // refreshed card with a completed preflight snapshot.
      if (Array.isArray(drawer.compareRows) && typeof drawer.refreshCompareData === "function") {
        const read = drawer.refreshCompareData();
        if (read && typeof read.then === "function") await read;
        await wait(() => drawer.dialogVisible && !drawer.dialogLoading, "等待读取完整作者详情");
      }
      if (detailSurface.unrendered)
        await wait(() => detailSurface.ui.rendered === true ||
          !!detailSurface.ui.$refs?.drawer?.matches?.(".el-drawer") ||
          !!detailSurface.ui.$el?.querySelector?.(".el-drawer"), "渲染只读详情", 5000);
      detailSurface = drawerSurface(drawer, "只读详情");
      safeWindows();
      if (drawer[pageFields.current] !== command.sa_id) stop("详情 ID 不一致");
      if (patent) {
        await wait(() => Array.isArray(drawer.matchedItemCards) && drawer.matchedItemCards.every(c=>c.loading === false), "读取专利匹配卡片");
        const left = drawer.leftData;
        if (!left || left.id !== command.sa_id || typeof left.gh !== "string" ||
            left.gh.trim() !== row.gh || typeof left.xm !== "string" || !left.xm.trim() || /[()（）]/.test(left.xm))
          stop("专利 SA 姓名或完整工号与行不一致");
        const ids = itemIds(row);
        if (ids.length !== Number(row.matchCount) || new Set(ids).size !== ids.length ||
            drawer.matchedItemCards.length !== ids.length) stop("专利匹配卡片数量与行不一致");
        const cards = drawer.matchedItemCards.map(c => {
          if (typeof c.itemId !== "string" || !ids.includes(c.itemId)) stop("专利卡片平台号与行不一致");
          const template = document.createElement("template");
          template.innerHTML = String(c.claimStatusHtml ?? "");
          const content = template.content;
          const states = [...content.querySelectorAll(".claim-info__status")].map(x=>x.textContent.trim());
          const labels = [...content.querySelectorAll(".claim-info__label")].map(x=>x.textContent.trim());
          const values = [...content.querySelectorAll(".claim-info__value")].map(x=>x.textContent.trim());
          // Patent cards also occur as plain labelled HTML. Remove action
          // buttons and accept only one explicit state and one name/staff pair.
          // Partial/changed structured cards never fall back to text guessing.
          if (!states.length && !labels.length && !values.length) {
            content.querySelectorAll("button, script, style").forEach(x=>x.remove());
            const text = content.textContent.trim();
            states.push(...(text.match(/认领不一致|未认领|已认领/g) || []));
            if (states.length === 1 && states[0] !== "未认领") {
              const identities = [...text.matchAll(/姓名\s*[：:]?\s*(.*?)\s*工号\s*[：:]?\s*([A-Za-z0-9]{1,40})(?![A-Za-z0-9])/g)];
              // An ambiguous identity leaves labels empty, so the card becomes unknown.
              if (identities.length === 1 && (text.match(/姓名/g)||[]).length === 1 && (text.match(/工号/g)||[]).length === 1) {
                labels.push("姓名", "工号"); values.push(identities[0][1].trim(), identities[0][2]);
              }
            }
          }
          // A card whose state cannot be read (for example its claim page does
          // not open) is reported as unknown and never counted as claimed, so
          // the other item of the same patent can still be handled.
          let state = states.length === 1 && ["已认领","未认领","认领不一致"].includes(states[0]) ? states[0] : "unknown";
          let name="", staff="";
          if (!["未认领", "unknown"].includes(state)) {
            if (equal(labels,["姓名","工号"]) && values.length === 2 && values[0] && /^[A-Za-z0-9]{1,40}$/.test(values[1]))
              [name,staff]=values;
            else state = "unknown";
          }
          return Object.fromEntries([...[["itemId",c.itemId]],
            ...["title","applicationNumber","authorization","publicationNumber","inventor","patentHolder"].map(k=>[k,plain(c[k])]),
            ["claimed",state==="已认领"],["state",state],["name",name],["staff_id",staff],["claim_text",plain(c.claimStatusHtml)]]);
        });
        if (new Set(cards.map(c=>c.itemId)).size !== ids.length) stop("专利卡片平台号重复");
        patentDetail = {left:{...left,gh:left.gh.trim()}, cards};
        const selected = cards.find(c=>c.itemId === command.item_id);
        return [{label:"认领状态",sa:`${left.xm.trim()}(${left.gh.trim()})`,
          library:selected?.claimed && selected.staff_id === row.gh ? "已认领" : "未认领"}];
      }
      // The current site replaced the two stored arrays with computed
      // compareRows and filters out rows whose BOTH sides are empty. Keep the
      // legacy contract, but never mistake a missing component for blank data.
      const modern = Array.isArray(drawer.compareRows);
      let values = modern ? [...drawer.compareRows] :
        Number(row.matchCount) === 1 ? drawer.compareData : drawer.saLzkCompareData;
      if (modern) {
        if (drawer.leftData?.id !== command.sa_id || Number(row.matchCount) === 1 &&
            (drawer.itemData?.id !== String(row.itemId || "").replace(/^,/, "") ||
             !drawer.itemData.metadata || typeof drawer.itemData.metadata !== "object") ||
            !Array.isArray(drawer.displayFields) || typeof drawer.getValueByKey !== "function")
          stop("新版详情的来源/平台号未确认，不能读取或修改");
        for (const [label, key] of [["DOI", "doi"], ["WOS记录号", "wosId"]]) {
          if (values.some(value => value.label === label)) continue;
          const defs = drawer.displayFields.filter(value => value.label === label && value.key === key);
          if (defs.length !== 1 ||
              plain(drawer.getValueByKey(drawer.leftData, key, defs[0].altKeys)).trim() ||
              plain(drawer.getValueByKey(drawer.itemData, key, defs[0].altKeys)).trim())
            stop("新版详情省略字段的空值未确认：" + label);
          values.push({label, compareLeftValue: "", compareRightValue: ""});
        }
      }
      if (!Array.isArray(values) || !values.length) stop("详情为空，不能据此继续修改");
      const card = (html, expected) => {
        const template = document.createElement("template");
        template.innerHTML = String(html ?? "");
        const labels = [...template.content.querySelectorAll(".claim-info__label")].map(el => el.textContent.trim());
        const fields = [...template.content.querySelectorAll(".claim-info__value")].map(el => el.textContent.trim());
        if (!equal(labels, expected) || fields.length !== labels.length || fields.some(value => !value))
          stop("新版认领卡片字段不完整，不能推断作者或人员编号");
        return fields;
      };
      return values.map(value => {
        let left = value.compareLeftValue ?? value.leftValue, right = value.compareRightValue ?? value.rightValue;
        if (modern && value.label === "认领状态") {
          const [name, staff] = card(left, ["姓名", "工号"]);
          if (!/^[A-Za-z0-9]{1,40}$/.test(staff) || staff !== row.gh || staff !== drawer.leftData.gh ||
              name !== drawer.leftData.name || /[()（）]/.test(name)) stop("新版认领卡片与 SA 人员信息不一致");
          left = `${name}(${staff})`;
          const template = document.createElement("template");
          template.innerHTML = String(right ?? "");
          const states = [...template.content.querySelectorAll(".claim-info__status")].map(el => el.textContent.trim());
          if (states.length !== 1 || !["已认领", "未认领", "认领不一致"].includes(states[0])) stop("新版本库认领状态未唯一确认");
          // The current site's loadClaimData produces 已认领 only for the
          // scholar found by this SA's gh and renders that person's wno here.
          // Confirm the actual card, not just the status word or name aliases.
          let claimedStaff = "";
          if (states[0] !== "未认领") {
            [, claimedStaff] = card(right, ["姓名", "工号"]);
            if (!/^[A-Za-z0-9]{1,40}$/.test(claimedStaff) ||
                (states[0] === "已认领" ? claimedStaff !== staff : claimedStaff === staff))
              stop("本库已认领人员编号与 SA 不一致，不能结案");
          }
          claimIdentity = {sa_staff_id: staff, library_staff_id: claimedStaff, state: states[0]};
          right = states[0]; // Do not concatenate the adjacent 认领 action button.
        } else if (modern && value.label === "作者信息") {
          const role = html => {
            const [name, first, corresponding] = card(html, ["署名", "第一作者", "通讯作者"]);
            if (![first, corresponding].every(flag => ["是", "否"].includes(flag))) stop("作者角色标记未明确，未推断");
            return `署名：${name}\n是否第一作者：${first}\n是否通讯作者：${corresponding}`;
          };
          left = role(left);
          if (String(right ?? "").trim() === "") {
            const claims = values.filter(v => v.label === "认领状态");
            const template = document.createElement("template");
            template.innerHTML = String(claims[0]?.compareRightValue ?? claims[0]?.rightValue ?? "");
            const states = [...template.content.querySelectorAll(".claim-info__status")].map(el => el.textContent.trim());
            if (claims.length !== 1 || !equal(states, ["未认领"]))
              stop("本库作者卡片为空且未确认未认领状态，停止核验");
            right = ""; // A genuinely unbound person has no role card yet. Never invent 否.
          } else right = role(right);
        }
        return {label: plain(value.label), sa: plain(left), library: plain(right)};
      });
    };
    if (command.action === "search") {
      let comparison;
      try {
        comparison = await showDetail();
      } finally {
        // A rejected comparison can still leave its detail open. Release only
        // this record, using the same guards as a successful queue read.
        if (command.close_detail === true && drawer.dialogVisible &&
            drawer[pageFields.current] === command.sa_id) await closeReadOnlyDetail();
      }
      return {ok: true, data: {row: before, comparison, page_kind: pageKind, ...(patent ? patentDetail : {}), import_completion_protocol: 1,
        metadata_completion_protocol: 4, metadata_detail_protocol: 1, publisher_metadata_protocol: 2, publisher_journal_protocol: 2,
        staff_claim_protocol: 1, claim_identity: claimIdentity, closed_rework_protocol: 1, publisher_correspondent_protocol: 2,
        native_claim_response_protocol:typeof vm.$http?.request==='function'?1:0,
        claim_queue_protocol:4, non_institution_author_protocol:1,
        detail_released: command.close_detail === true}};
    }
    if (command.action === "repair_correspondent") {
      await showDetail();
      const {candidate, evidence, person} = command;
      const item = drawer.itemData, itemId = String(row.itemId || "").replace(/^,/, "");
      const titleKey = value => String(value || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      const trustedRole=evidence?.protocol===1&&/^10\.20517\/[A-Za-z0-9.()-]+$/.test(candidate?.doi||'')&&
        evidence.url==='https://www.oaepublish.com/articles/'+candidate.doi.slice(9)||
        evidence?.protocol===2&&candidate?.source==='ACL官方论文集'&&candidate.kind==='publisher-verified-v1'&&
        /^[a-f0-9]{64}$/.test(candidate.primary_evidence_sha256??'')&&
        /^https:\/\/aclanthology\.org\/\d{4}\.[a-z0-9-]+\.\d+\/$/.test(candidate.primary_url??'')&&
        candidate.doi==='10.18653/v1/'+candidate.primary_url.slice(25,-1)&&evidence.url===candidate.primary_url&&
        evidence.pdf_url===candidate.primary_url.slice(0,-1)+'.pdf'&&equal(evidence.correspondent_names,candidate.correspondent_names);
      if (row.markStatus !== "待处理" || Number(row.matchCount) !== 1 || itemId !== command.item_id ||
          item?.id !== itemId || command.staff_id !== row.gh || person?.wno !== row.gh ||
          typeof person.id !== "string" || !person.id || claimIdentity?.state !== "已认领" ||
          claimIdentity.library_staff_id !== row.gh || !trustedRole ||
          candidate?.sjtu !== true || evidence.title !== candidate?.title ||
          evidence.doi !== candidate?.doi || evidence.candidate_sha256 !== candidate?.sha256 ||
          !Array.isArray(evidence.correspondent_names) || !evidence.correspondent_names.includes(command.author) ||
          !/^[0-9a-f]{64}$/.test(evidence.source_sha256 || "") ||
          titleKey(candidate.title) !== titleKey(row.titleValue) ||
          !equal(item.metadata?.doi, [candidate.doi]) ||
          !Array.isArray(item.metadata?.title) || item.metadata.title.length !== 1 ||
          titleKey(item.metadata.title[0]) !== titleKey(candidate.title))
        stop("出版社通讯作者证据、工号、已认领身份或平台号不一致，未保存");
      const matches = item.metadata.author.filter(a => a.order === command.order &&
        a.fullname === command.author && a.scholarId === person.id);
      if (matches.length !== 1 || item.metadata.author.filter(a => a.scholarId === person.id).length !== 1 ||
          matches[0].correspondent !== false || matches[0].ownCorrespondent === true || matches[0].commonCorrespondent === true)
        stop("通讯作者原标记或原学者身份不唯一，未保存");
      const original = JSON.parse(JSON.stringify(item.metadata));
      const oldCorrespondents = original.author.filter(a => a.correspondent === true ||
        a.ownCorrespondent === true || a.commonCorrespondent === true).map(a => a.fullname);
      if (original.correspondent != null && (!Array.isArray(original.correspondent) ||
          original.correspondent.length && !equal(original.correspondent, oldCorrespondents)))
        stop("原文献通讯作者文本与逐作者标记冲突，未覆盖其他通讯作者信息");
      const editor = drawer.$refs?.itemEdit;
      if (!editor || editor.drawer || editor.dialogVisible) stop("另有元数据编辑表单，未覆盖");
      drawer.editItem(itemId);
      await vm.$nextTick();
      await wait(() => editor.drawer && editor.$refs?.itemModelEdit?.ruleForm?.id === itemId &&
        editor.$refs.itemModelEdit.loading === false, "读取原生通讯作者编辑表单");
      const form = editor.$refs.itemModelEdit;
      if (typeof form.onSubmit !== "function" || typeof form.onCorrespondentChange !== "function" ||
          !form.validInfo?.author?.customConfig?.correspondent ||
          !Array.isArray(form.ruleForm.metadata?.author) || form.ruleForm.updateTime !== item.updateTime)
        stop("原生角色编辑器结构或版本不一致，未保存");
      const normalizeAuthors = authors => authors.map(a => ({...a,
        institutionOrderNums: typeof a.institutionOrderNums === "string" ?
          a.institutionOrderNums.split(",").map(Number) : a.institutionOrderNums}));
      if (!equal(normalizeAuthors(form.ruleForm.metadata.author), original.author) ||
          !equal(form.ruleForm.metadata.title, original.title) || !equal(form.ruleForm.metadata.doi, original.doi))
        stop("编辑表单与原生作者快照不一致，未保存");
      const beforeForm = JSON.parse(JSON.stringify(form.ruleForm));
      const selected = form.ruleForm.metadata.author.find(a => a.order === command.order);
      selected.correspondent = true;
      form.onCorrespondentChange(selected);
      const expectedForm = JSON.parse(JSON.stringify(beforeForm));
      expectedForm.metadata.author.find(a => a.order === command.order).correspondent = true;
      const expected = JSON.parse(JSON.stringify(original));
      expected.author.find(a => a.order === command.order).correspondent = true;
      expected.correspondent = expected.author.filter(a => a.correspondent === true ||
        a.ownCorrespondent === true || a.commonCorrespondent === true).map(a => a.fullname);
      await vm.$nextTick();
      if (!equal(form.ruleForm, expectedForm) || drawer[pageFields.current] !== command.sa_id ||
          !equal(drawer.itemData.metadata, original) || visibleAll(".el-dialog, .el-message-box").length)
        stop("保存前表单或原文献发生变化，未提交");
      submitted = true;
      form.onSubmit(); // One native UI save; an unknown result is never retried.
      await sleep(250);
      await wait(() => form.loading === false, "等待原生通讯作者保存请求");
      // This site's editor intentionally remains open after saving. Success
      // comes from a fresh server read, never from a window closing or toast.
      if (typeof drawer.refreshCompareData !== "function") stop("缺少原生保存回读方法");
      const savedRead = drawer.refreshCompareData();
      if (savedRead && typeof savedRead.then === 'function') await savedRead;
      await wait(() => !drawer.dialogLoading, "读取已保存文献");
      const semantic = metadata => {
        const value = JSON.parse(JSON.stringify(metadata));
        const roles = ["ownFirst", "commonFirst", "ownCorrespondent", "commonCorrespondent"];
        const noFirst = !value.author.some(a => a.ownFirst === true || a.commonFirst === true);
        for (const author of value.author) {
          if (typeof author.institutionOrderNums === "string") author.institutionOrderNums = author.institutionOrderNums.split(",").map(Number);
          for (const role of roles) if (author[role] == null) author[role] = false;
          // Observed native save initializes an absent first-role annotation.
          // This is readback normalization, never a source-based role decision.
          if (noFirst && author.order === 1) author.ownFirst = true;
        }
        const correspondents = value.author.filter(a => a.correspondent === true ||
          a.ownCorrespondent === true || a.commonCorrespondent === true).map(a => a.fullname);
        if (value.correspondent != null && (!Array.isArray(value.correspondent) ||
            value.correspondent.length && !equal(value.correspondent, correspondents)))
          stop("通讯作者文本与逐作者标记回读不一致，保留断点");
        value.correspondent = correspondents;
        for (const institution of value.authorInstitution || []) delete institution.claimStatus;
        const clean = (v, key) => {
          if (key === "year" && Array.isArray(v)) v = v.map(String);
          if (key === "issued_date" && Array.isArray(v)) v = v.map(x => new Date(x).getTime());
          if (Array.isArray(v)) {const a=v.map(x=>clean(x)).filter(x=>x!==undefined);return a.length?a:undefined;}
          if (v && typeof v === "object") {
            const a=Object.fromEntries(Object.keys(v).sort().map(k=>[k,clean(v[k],k)]).filter(([,x])=>x!==undefined));
            return Object.keys(a).length?a:undefined;
          }
          return v == null || v === "" ? undefined : v;
        };
        return clean(value);
      };
      if (drawer.itemData.id !== itemId || !equal(semantic(drawer.itemData.metadata), semantic(expected)))
        stop("保存后元数据未精确匹配只改一个通讯作者标记，停止结案并保留断点");
      if (editor.drawer) {
        if (typeof editor.handleCloses !== "function" || editor.$refs.itemModelEdit !== form ||
            !equal(semantic(form.ruleForm.metadata), semantic(drawer.itemData.metadata)))
          stop("已保存编辑器存在其他未提交变化，未自动关闭");
        editor.handleCloses(); // Only OUR fully read-back, clean saved form.
      }
      await wait(() => !visibleAll(".el-drawer").some(p => p !== detailSurface.panel), "等待已保存编辑器关闭", 5000);
      const comparison = await showDetail();
      return {ok: true, data: {verified: true, row: snap(await fresh()), comparison,
        item_id: itemId, staff_id: row.gh, scholar_id: person.id, order: command.order, correspondent: true}};
    }
    if (["inspect_claim", "prepare_claim", "submit_claim", ...reassignmentActions].includes(command.action)) {
      const reassignment = reassignmentActions.includes(command.action);
      const inspecting = ["inspect_claim", "inspect_reassignment"].includes(command.action);
      const cancelling = command.action === "cancel_reassignment";
      const submitting = ["submit_claim", "submit_reassignment"].includes(command.action);
      if (submitting && command.confirmed !== true) stop("缺少本条作者认领的人工确认");
      // A closed row may be corrected only when its existing note already
      // records the claim (alone or beside another note such as
      // "DOI和WOSID SA未提交；已认领"). The note itself is never rewritten.
      const claimNote = remark => remark === "" ||
        remark.split(/[；;，,\s]+/).map(part => part.trim()).includes("已认领");
      const closedReassignment = reassignment && command.owner === "谭勋策" &&
        row.updateUsername === command.owner && typeof row.remark === "string" && claimNote(row.remark);
      if (!inspecting && row.markStatus !== "待处理" && !closedReassignment)
        stop("该记录已处理，不自动认领");
      const ids = patent ? [command.item_id] : String(row.itemId || "").replace(/^,/, "").split(",").filter(Boolean);
      if (!patent && (Number(row.matchCount) !== 1 || ids.length !== 1)) stop("自动认领需要唯一匹配条目");
      const comparison = await showDetail();
      const fields = comparison.filter(field => field.label === "认领状态");
      if (fields.length !== 1) stop("未找到唯一的认领状态字段");
      const saText = fields[0].sa.trim();
      const groups = [...saText.matchAll(/\(([^()]*)\)|（([^（）]*)）/g)];
      if (groups.length !== 1 || (saText.match(/[()（）]/g) || []).length !== 2) stop("SA 括号编号为空或不唯一");
      const staffId = (groups[0][1] || groups[0][2] || "").trim();
      if (!/^[A-Za-z0-9]{1,40}$/.test(staffId)) stop("SA 括号编号不是完整工号文本");
      if (command.sa_text !== saText || command.staff_id !== staffId) stop("SA 提交编号或姓名在读取后发生变化，请重新定位");
      if (patent && command.roster_staff_id !== staffId) stop("专利名单完整工号未确认");
      if ((row.gh && row.gh !== staffId) || (command.roster_staff_id && command.roster_staff_id !== staffId))
        stop("SA 括号编号与名单/网页工号不一致，请人工核对");
      const authorization = command.authorization;
      if (reassignment && (!authorization || authorization.version !== 1 ||
          typeof authorization.version !== "number" || authorization.sa_id !== command.sa_id || authorization.item_id !== ids[0] ||
          authorization.staff_id !== staffId || !/^[A-Za-z0-9]{1,40}$/.test(authorization.previous_staff_id ?? "") ||
          authorization.previous_staff_id === staffId || !Number.isSafeInteger(authorization.author_order) ||
          authorization.author_order < 1 || authorization.approved !== true))
        stop("缺少这条记录、作者序号及新旧完整工号的明确纠正授权");
      const claim = drawer.$refs?.claimDetail;
      if (!claim || !["getItemDetail", "handleSelect", "handleClaim", "getShows"].every(key => typeof claim[key] === "function"))
        stop("作者认领页面结构已变化，请更新扩展");
      const oldTable = claim.tableData;
      if (patent) drawer.handleClaim(ids[0]); else drawer.handleClaim();
      await wait(() => claim.drawer && !claim.loading && claim.tableData !== oldTable, "打开作者认领页");
      const guard = () => {
        check();
        if (!claim.drawer || claim.ids !== ids[0] || claim.tableData?.id !== ids[0] || claim.auth !== true ||
            drawer[pageFields.current] !== command.sa_id || !Array.isArray(claim.tableData?.metadata?.author))
          stop("认领页面目标、权限或作者数据不一致");
      };
      guard();
      claim.__saAssistant = command.sa_id;
      claim.activeName = "author";
      await vm.$nextTick();
      const authorsSnapshot = () => claim.tableData.metadata.author.map((author, index) => {
        if (typeof author.fullname !== "string" || !author.fullname.trim() ||
            !/^[1-9][0-9]*$/.test(String(author.order)) ||
            (author.scholarId != null && typeof author.scholarId !== "string") ||
            (author.id != null && typeof author.id !== "string")) stop("作者行编号或署名格式未知");
        const relations = claim.tableData.itemAuthorRelationVOs?.[String(author.order)] ?? [];
        if (!Array.isArray(relations) || relations.some(relation => typeof relation.scholarId !== "string" ||
            !Number.isInteger(relation.status) || relation.status < 0 || relation.status > 10)) stop("作者认领关系格式未知");
        const orders = author.institutionOrderNums;
        const institutions = claim.tableData.metadata.authorInstitution;
        const foreign = claim.getShows(orders) === false && Array.isArray(orders) && orders.length > 0 &&
          Array.isArray(institutions) && orders.every(order => Number.isInteger(order) && order > 0 &&
            typeof institutions[order - 1]?.address === "string" && institutions[order - 1].address.trim() &&
            !/Shanghai\s+(?:Jiao\s*Tong|Jiaotong)\s+Univ|上海交通大学/i.test(institutions[order - 1].address));
        return {index, id: author.id ?? "", order: author.order, fullname: author.fullname,
          scholarId: author.scholarId ?? "", eligible: author.belongToCurrentInstitution !== false &&
            claim.getShows(author.institutionOrderNums) === true,
          ...(foreign ? {non_institution: true, institution_orders: [...orders]} : {}),
          relations: relations.map(r => ({scholarId: r.scholarId, status: r.status}))};
      });
      const authors = authorsSnapshot();
      if (new Set(authors.map(author => String(author.order))).size !== authors.length) stop("作者序号重复，不能自动认领");
      if (claim.tableData.metadata.author.some(author => author.data)) stop("已有未提交的学者选择，请人工核对");
      const available = authors.filter(author => author.eligible && !author.scholarId);
      // Selecting a row here only opens the search dialog. No scholar is bound
      // until the second, explicitly confirmed command revalidates everything.
      const target = reassignment ? authors.find(author => author.order === authorization.author_order) :
        inspecting ? authors.find(author => author.eligible) || authors[0] :
        submitting ? authors.find(author => author.index === command.author_index) : available[0] || authors[0];
      if (!target || (submitting || reassignment) && !target.eligible || !reassignment && !inspecting && target.scholarId)
        stop("所选作者不可认领或已有认领，不能覆盖");
      claim.handleSelect(target.index, claim.index, claim.tableData.metadata.author[target.index]);
      await vm.$nextTick();
      const modal = claim.$refs?.authorModal;
      if (!modal || !["getScholarData", "sureAuthor"].every(key => typeof modal[key] === "function") ||
          !modal.dialogModalVisible || modal.authorIndex !== target.index || !modal.queryForm)
        stop("选择学者窗口结构不兼容");
      const pickerRoot = modal.$el;
      const ownsPicker = element => pickerRoot && (pickerRoot === element || pickerRoot.contains(element));
      const pickerDialogs = visibleAll(".el-dialog").filter(ownsPicker);
      if (pickerDialogs.length !== 1) stop("无法唯一识别程序打开的选择作者窗口，请人工处理");
      const waitForPickerClose = async () => {
        await wait(() => {
          guard();
          if (modal.dialogModalVisible) stop("选择作者窗口被重新打开，请人工处理");
          if (claim.activeName !== "author") stop("作者认领标签已切换，请重新定位");
          if (modal.$el !== pickerRoot) stop("选择作者窗口所属组件已变化，请人工处理");
          // Element UI 2.12 destroy-on-close replaces the inner .el-dialog
          // before its leave animation ends. The component root stays stable.
          // Re-resolve only within that owner; never wait out a foreign modal.
          const ownDialogs = visibleAll(".el-dialog").filter(ownsPicker);
          if (ownDialogs.length > 1) stop("选择作者窗口出现多个直属候选，请人工处理");
          if (visibleAll(".el-dialog, .el-message-box").some(element => !ownDialogs.includes(element)))
            stop("网页出现其他操作窗口，请人工处理");
          return ownDialogs.length === 0;
        }, "等待选择作者窗口关闭", 5000);
      };
      // showDialog starts an initial name search. Let it finish before changing
      // filters so its late response cannot masquerade as the ID lookup.
      await wait(() => !modal.loading, "等待初始人员查询");
      guard();
      const initialQuery = JSON.stringify(modal.queryForm);
      const closePicker = async () => {
        modal.dialogModalVisible = false;
        await vm.$nextTick();
        await waitForPickerClose();
      };
      // Registered before any lookup can stop: a failed lookup (empty name,
      // no unique person) must not strand this picker and block every later row.
      releaseReadOnlyPicker = async () => {
        // Only OUR picker, still on its initial or exact-ID query, with no
        // scholar selected and no foreign dialog. An unknown write never gets here.
        const query = modal.queryForm || {};
        const ownQuery = JSON.stringify(query) === initialQuery ||
          query.name === "" && query.institutionId === "" && query.typeIdentity === "" &&
          [staffId, authorization?.previous_staff_id].filter(Boolean).includes(query.wno);
        if (modal.dialogModalVisible && modal.$el === pickerRoot && modal.authorIndex === target.index &&
            ownQuery && !claim.tableData.metadata.author.some(a => a.data) &&
            visibleAll(".el-dialog, .el-message-box").every(ownsPicker)) {
          guard(); await closePicker();
        }
      };
      const allowedFilters = ["id", "institutionId", "wno", "typeIdentity", "name", "scholarId"];
      if (Object.keys(modal.queryForm).some(key => !allowedFilters.includes(key))) stop("人员查询字段已变化");
      const lookup = async wno => {
        modal.queryForm = {id: claim.tableData.metadata.author[target.index].id,
          institutionId: "", wno, typeIdentity: "", name: ""};
        modal.page = {current: 1, size: 10};
        await vm.$nextTick();
        const oldPeople = modal.tableData;
        const request = modal.getScholarData();
        if (!request || typeof request.then !== "function") stop("人员查询方法不兼容");
        let finished = false, failure;
        request.then(() => {finished = true;}, error => {failure = error; finished = true;});
        await wait(() => finished && !modal.loading, "按完整工号/学号查询");
        guard();
        if (failure || modal.tableData === oldPeople || !Array.isArray(modal.tableData)) stop("人员查询没有返回新数据");
        if (Number(modal.total) !== 1 || modal.tableData.length !== 1) stop("工号/学号未返回唯一人员，请人工处理");
        const result = modal.tableData[0];
        if (typeof result.wno !== "string" || result.wno !== wno || typeof result.id !== "string" || !result.id)
          stop("查询人员的工号/学号不完全一致，不能认领");
        return result;
      };
      const previousPerson = reassignment ? await lookup(authorization.previous_staff_id) : null;
      // A failed lookup (no unique person, empty name) is retried 3 more times
      // in the same picker; only then is it a definite "author not found".
      let person, names, name, lastFailure;
      for (let attempt = 0; attempt <= 3 && !person; attempt++) {
        try {
          if (attempt) await new Promise(resolve => setTimeout(resolve, 1000));
          const found = await lookup(staffId);
          if (found.aliases != null && !Array.isArray(found.aliases)) stop("学者别名格式未知");
          const foundName = found.nameCn || found.nameEn;
          if (typeof foundName !== "string" || !foundName.trim()) stop("人员姓名为空");
          person = found; name = foundName;
          names = [found.nameCn, found.nameEn, ...(found.aliases || []).map(alias => alias.nameAlias)]
            .filter(n => typeof n === "string" && n.trim()).map(n => n.trim());
        } catch (error) {
          if (/超时|窗口|已切换|已变化|暂停/.test(error.message)) throw error;
          lastFailure = error.message;
        }
      }
      if (!person) stop("未找到作者（重试 3 次）：" + lastFailure);
      if (JSON.stringify(authorsSnapshot()) !== JSON.stringify(authors)) stop("查找期间作者数据发生变化");
      const prepared = {item_id: ids[0], staff_id: staffId, sa_text: saText,
        person: {id: person.id, wno: person.wno, name, names: [...new Set(names)]}, authors,
        ...(authors.some(a => a.non_institution) ? {institutions:canonical(claim.tableData.metadata.authorInstitution)} : {})};
      let verifyReassignment = null;
      // Identity comes from the exact wno query -> scholar ID -> author row.
      // A matching display name, alias or even a status card alone is no proof.
      if (command.action === "inspect_claim") {
        const claimed = authors.filter(a => a.scholarId === person.id);
        await closePicker();
        return {ok: true, data: {row: before, comparison, prepared,
          verified: true, claimed: claimed.length === 1, staff_id: staffId,
          scholar_id: person.id, author: claimed.length === 1 ? claimed[0].fullname : "",
          order: claimed.length === 1 ? claimed[0].order : null}};
      }
      if (reassignment) {
        if (!previousPerson || previousPerson.id === person.id || typeof claim.cancelClaims !== "function")
          stop("新旧工号未对应两个不同的学者，或原生撤销方法不可用");
        const metadata = () => canonical({...claim.tableData.metadata,
          author: claim.tableData.metadata.author.map(({scholarId, claimStatus, data, ...rest}) => rest)});
        Object.assign(prepared, {authorization, previous_person: {id: previousPerson.id, wno: previousPerson.wno},
          metadata: metadata()});
        const original = command.prepared;
        const personKey = p => p && {id: p.id, wno: p.wno};
        // The native claim updates this target's scholar identity category
        // (for example a master's student -> PhD student with a different wno).
        // It is a person attribute, not an authorship/affiliation/paper field.
        // Cancelling likewise clears this target's historyScholarId, the
        // site's own record of the previous claimant.
        // All other authors and every other metadata field remain frozen.
        // chrome.scripting.executeScript drops null-valued properties of the
        // command it delivers, while the live page keeps them. An empty field
        // is the same fact either way, so compare without null properties.
        const dense = value => Array.isArray(value) ? value.map(dense) : value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).filter(([, v]) => v != null).map(([k, v]) => [k, dense(v)])) : value;
        const metadataKey = m => m && dense(canonical({...m,author:m.author?.map((a,i)=>{
          if(i!==target.index)return a;
          const {scholarIdentityCategory,historyScholarId,...rest}=a;return rest;
        })}));
        const verifyChange = expected => {
          const after = authorsSnapshot();
          // Name the part that differs (field paths only, never values), so a
          // refusal can be diagnosed from the read-only inspection.
          const firstDiff = (a, b, path) => {
            if (JSON.stringify(a) === JSON.stringify(b)) return "";
            if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
              for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])]) {
                const found = firstDiff(a[key], b[key], path + "." + key);
                if (found) return found;
              }
            }
            return path + "(" + (a === undefined ? "原无" : b === undefined ? "现无" : typeof a + "/" + typeof b) + ")";
          };
          const changed = !original ? ["缺少准备快照"] : [
            !equal(original.authorization, authorization) && "授权",
            (original.staff_id !== staffId || original.item_id !== ids[0] || original.sa_text !== saText) && "工号或平台号",
            !equal(personKey(original.person), personKey(prepared.person)) && "新工号学者",
            !equal(original.previous_person, prepared.previous_person) && "原工号学者",
            !equal(metadataKey(original.metadata), metadataKey(metadata())) &&
              "论文元数据" + firstDiff(metadataKey(original.metadata), metadataKey(metadata()), ""),
            (!Array.isArray(original.authors) || original.authors.length !== after.length) && "作者数量",
          ].filter(Boolean);
          if (changed.length) stop("工号、学者或论文快照已变化，停止纠正：" + changed.join("；").slice(0, 300));
          for (let i=0;i<after.length;i++) {
            const old = original.authors[i], now = after[i];
            if (i !== target.index) {
              if (!equal(old, now)) stop("其他作者的认领发生变化，未继续纠正");
            } else if (!equal({...old, scholarId: expected, relations: []}, {...now, relations: []}) ||
                old.scholarId !== previousPerson.id) stop("目标作者行或原认领关系未确认");
          }
          if (after.some(a => a.index !== target.index && a.scholarId === person.id)) stop("目标工号已绑定其他作者行");
          return after;
        };
        verifyReassignment = verifyChange;
        if (command.action === "prepare_reassignment") {
          if (claimIdentity?.state !== "认领不一致" || claimIdentity.library_staff_id !== previousPerson.wno ||
              target.scholarId !== previousPerson.id || authors.some(a => a.scholarId === person.id))
            stop("授权的旧工号与这行现有认领不一致，未撤销任何关系");
          await closePicker();
          return {ok: true, data: {row: before, comparison, prepared, verified: true, stage: "original"}};
        }
        if (command.action === "inspect_reassignment") {
          const state = target.scholarId === previousPerson.id ? "original" :
            target.scholarId === person.id ? "claimed" : target.scholarId === "" ? "cancelled" : "unknown";
          if (state === "unknown") stop("作者现有认领不属于本次两个工号");
          verifyChange(target.scholarId);
          await closePicker();
          return {ok: true, data: {row: before, comparison, verified: true, stage: state,
            claimed: state === "claimed", staff_id: staffId, scholar_id: person.id,
            author: target.fullname, order: target.order}};
        }
        if (cancelling) {
          if (command.confirmed !== true) stop("缺少已授权的单条撤销确认");
          verifyChange(previousPerson.id);
          if (!equal(original.authors[target.index], target)) stop("撤销前目标作者的认领关系已变化");
          if (claimIdentity?.state !== "认领不一致" || claimIdentity.library_staff_id !== previousPerson.wno)
            stop("撤销前原工号卡片未确认，未提交撤销");
          await closePicker(); guard(); check();
          const oldTable = claim.tableData;
          claim.__saReassignment = canonical(authorization);
          submitted = true; claim.__saAssistant = null;
          claim.cancelClaims(claim.tableData.metadata.author[target.index]);
          await wait(() => !claim.loading && claim.tableData !== oldTable, "撤销原工号认领后回读");
          guard(); verifyChange("");
          claim.__saAssistant = command.sa_id;
          return {ok: true, data: {row: before, verified: true, stage: "cancelled", staff_id: staffId,
            scholar_id: person.id, author: target.fullname, order: target.order}};
        }
        verifyChange("");
      }
      if (authors.some(author => author.scholarId === person.id || author.relations.some(r => r.scholarId === person.id && r.status >= 6)))
        stop("该工号已存在认领关系，请人工核验，不重复提交");
      if (!submitting) {
        await closePicker();
        const exact = available.filter(author => names.includes(author.fullname.trim()));
        return {ok: true, data: {row: before, comparison, prepared,
          suggested_index: exact.length === 1 ? exact[0].index : null}};
      }
      const claimFacts = value => {
        if (!value || !Array.isArray(value.authors)) return null;
        return {item_id:value.item_id,staff_id:value.staff_id,sa_text:value.sa_text,
          person:{id:value.person?.id,wno:value.person?.wno},
          authors:value.authors.map(a=>({...a,relations:[...(a.relations||[])].sort((l,r)=>
            String(l.scholarId).localeCompare(String(r.scholarId))||l.status-r.status)}))};
      };
      if (!reassignment && !equal(claimFacts(prepared), claimFacts(command.prepared)))
        stop("人员或作者数据已变化，请重新查找并确认");
      if (target.relations.some(r => r.scholarId === person.id && r.status >= 1 && r.status <= 5))
        stop("该作者已有非本人作品记录，需人工核查，不能自动覆盖");
      if (target.relations.some(r => r.status >= 6)) stop("该作者已有其他有效认领关系，不能自动覆盖");
      if (!modal.dialogModalVisible || modal.authorIndex !== target.index || modal.queryForm.wno !== staffId ||
          modal.queryForm.name !== "" || modal.queryForm.institutionId !== "" || modal.queryForm.typeIdentity !== "")
        stop("人员查询窗口被修改，请重新查找");
      modal.sureAuthor(person);
      await vm.$nextTick();
      await waitForPickerClose();
      guard();
      const selected = claim.tableData.metadata.author[target.index];
      if (modal.dialogModalVisible || selected.data?.scholarId !== person.id || selected.data?.wno !== staffId ||
          selected.data?.name !== name || JSON.stringify(authorsSnapshot()) !== JSON.stringify(authors))
        stop("选择人员后的作者行校验失败");
      if (claim.activeName !== "author") stop("作者认领标签已切换，请重新定位");
      if (visibleAll(".el-dialog, .el-message-box").length)
        stop("网页出现其他操作窗口，请人工处理");
      const beforeWrite = claim.tableData;
      if (reassignment) claim.__saReassignment = canonical(authorization);
      submitted = true;
      claim.__saAssistant = null; // Never silently close an uncertain write.
      if (typeof vm.$http?.request === 'function') {
        // The site's native helper sends POST query parameters and swallows
        // Axios errors. Keep those observed parameters, also supply the same
        // typed JSON body, and let the EXISTING client apply its crypto/auth.
        // Accept HTTP 400 into its normal response decoder: that decoder is
        // skipped by the site's generic HTTP-error handler. Never read keys,
        // session headers or credentials, and never resend this request.
        const payload = {fullName:selected.fullname,itemId:claim.ids,
          scholarId:selected.data.scholarId,order:selected.order};
        let rejection = null;
        try {
          const response = await vm.$http.request({url:'/api/cspace-data/itemClaim/claimAuthor',
            method:'post',params:{...payload},data:{...payload},
            timeout:Math.max(1000,command.expires-Date.now()-5000),
            validateStatus:status => status >= 200 && status < 300 || status === 400});
          if (response?.data?.success !== true || !Number.isInteger(response.data.code)) throw response;
        } catch (error) {
          const data=error?.data;
          if (data?.success !== false || !Number.isInteger(data.code) ||
              ![200,400].includes(error.status) || typeof data.msg !== 'string' || !data.msg.trim())
            stop('认领接口未返回可解析的业务回执，未自动重试');
          rejection={status:error.status,code:data.code,message:data.msg.slice(0,500)};
        }
        guard();
        const refreshed = claim.getItemDetail();
        if (refreshed && typeof refreshed.then === 'function') await refreshed;
        await wait(() => !claim.loading && claim.tableData !== beforeWrite, '读取实际作者关系');
        guard();
        if (rejection) {
          // A rejection may advance the queue only after an independent native
          // read proves every author/relationship stayed unchanged.
          if (!equal(authorsSnapshot(), authors)) stop('后台拒绝但作者关系已变化，保留未知写入断点');
          claim.__saAssistant=command.sa_id;
          return {ok:true,data:{row:before,claimed:false,verified:false,rejected:true,
            claim_response_protocol:1,unchanged:true,staff_id:staffId,scholar_id:person.id,
            order:target.order,rejection}};
        }
      } else {
        claim.handleClaim(selected); // Legacy site's same existing UI submit.
        await wait(() => !claim.loading && claim.tableData !== beforeWrite, "认领结果回读");
      }
      guard();
      const after = authorsSnapshot();
      if (verifyReassignment) verifyReassignment(person.id);
      const confirmed = after.filter(author => author.order === target.order && author.fullname === target.fullname && author.scholarId === person.id);
      if (confirmed.length !== 1 || after.filter(author => author.scholarId === person.id).length !== 1)
        stop("认领结果未匹配目标作者与学者，需人工核验");
      // Only a verified write may restore ownership, allowing a subsequent
      // read-only search to close this clean drawer. Uncertain writes stay open.
      claim.__saAssistant = command.sa_id;
      return {ok: true, data: {row: before, claimed: true, verified: true,
        staff_id: staffId, scholar_id: person.id, author: target.fullname, order: target.order}};
    }
    if (["open_metadata", "open_claim"].includes(command.action)) {
      const ids = String(row.itemId || "").replace(/^,/, "").split(",").filter(Boolean);
      if (Number(row.matchCount) !== 1 || ids.length !== 1) stop("编辑或认领需要唯一匹配条目；多条匹配请人工选择");
      await showDetail();
      check();
      if (command.action === "open_metadata") drawer.editItem(ids[0]);
      else drawer.handleClaim();
      return {ok: true, data: {row: before, manual: true}};
    }
    if (patent) {
      const note = command.note;
      if (command.action !== "complete" || !command.reviewed || !assignedOwner(command.owner) ||
          !["已认领", "需导入"].includes(note) || row.markStatus !== "待处理" || row.remark && row.remark !== note)
        stop("专利结案状态或备注不符合要求");
      if (note === "需导入") {
        if (Number(row.matchCount) !== 0 || itemIds(row).length) stop("仅零匹配专利可标注需导入");
      } else {
        // An item whose claim page cannot be opened may be listed as unclaimable;
        // every other item, and at least one, must read back claimed to row.gh.
        const unclaimable = command.unclaimable ?? [];
        if (!Array.isArray(unclaimable) || new Set(unclaimable).size !== unclaimable.length ||
            unclaimable.some(id => !itemIds(row).includes(id)) || unclaimable.length >= itemIds(row).length)
          stop("无法认领条目列表不符合要求");
        await showDetail();
        if (![1,2].includes(Number(row.matchCount)) ||
            !patentDetail.cards.every(c=>unclaimable.includes(c.itemId) || c.claimed && c.staff_id===row.gh))
          stop("尚未确认可认领专利条目全部认领给目标工号");
        await closeReadOnlyDetail();
      }
      row = await fresh();
      if (!equal(snap(row), before)) stop("专利结案前行已改变");
      const modal = vm.$refs?.compareStatusDialog || drawer.$refs?.compareStatusDialog;
      if (!modal || typeof modal.show !== "function" || typeof modal.handleConfirm !== "function") stop("状态弹窗结构不兼容");
      modal.show(row); await vm.$nextTick();
      if (!modal.dialogVisible || modal.currentRow?.[pageFields.id] !== command.sa_id || modal.currentRow.markStatus !== "待处理")
        stop("专利状态弹窗目标不一致");
      modal.editForm.remark = note; await vm.$nextTick(); check(); submitted=true;
      modal.handleConfirm();
      await wait(()=>!modal.dialogVisible && !vm.loading,"提交专利状态");
      const after=snap(await fresh());
      if (after.markStatus!=="已处理" || after.remark!==note) stop("专利结案回读不一致");
      return {ok:true,data:{row:after,verified:true,page_kind:pageKind}};
    }
    const presetNotes = ["已认领", "DOI和WOSID SA未提交", "通讯作者修正"];
    const note = typeof command.note === "string" ? command.note.trim() : "";
    const noteParts = note.split(/[；;]/).map(part => part.trim()).filter(Boolean);
    const knownShortNote = noteParts.length > 0 && noteParts.every(part => presetNotes.includes(part));
    const nonSJTU = note === "非交大";
    const nonInstitutionAuthor = note === "非交大作者";
    const imported = note === "已入库";
    const needImport = note === "需导入";
    if (!command.reviewed || !note || (note.length < 6 && !knownShortNote && !nonSJTU && !nonInstitutionAuthor && !imported && !needImport) || note.length > 2000)
      stop("缺少人工核验及处理备注");
    const processedImport = command.action === "complete" && imported &&
      !!command.metadata_imported_evidence && row.markStatus === "已处理";
    const processedClaim = command.action === "complete" && note === "已认领" &&
      !!command.staff_claim_evidence && row.markStatus === "已处理";
    if (row.markStatus !== "待处理" && !processedImport && !processedClaim) stop("记录已经处理，禁止再次切换状态");
    if (needImport) {
      // Hand-off note only: a still-pending zero-match row with no library item.
      // No import, claim or metadata change; the status dialog writes once.
      if (command.action !== "complete" || !assignedOwner(command.owner) || Number(row.matchCount) !== 0 ||
          String(row.itemId ?? "").replace(/^,/, "") || row.markStatus !== "待处理" || row.remark && row.remark !== note)
        stop("不是未处理的零匹配记录或已有其他备注，未标注需导入");
    }
    if (nonInstitutionAuthor) {
      const proof=command.non_institution_author_evidence, p=proof?.prepared, a=proof?.author;
      if (command.action!=="complete" || !assignedOwner(command.owner) || Number(row.matchCount)!==1 ||
          !p || p.staff_id!==row.gh || p.person?.wno!==row.gh || !p.person?.id ||
          p.item_id!==String(row.itemId||"").replace(/^,/,"") || a?.non_institution!==true ||
          a.eligible!==false || a.scholarId!=="" || !Array.isArray(p.authors) ||
          p.authors.filter(x=>equal(x,a)).length!==1 || !Array.isArray(p.institutions) ||
          !Array.isArray(a.institution_orders) || !a.institution_orders.length || row.remark && row.remark!==note)
        stop("非交大作者证据未完整确认，未结案");
      const comparison=await showDetail();
      const native=drawer.itemData?.metadata, target=native?.author?.[a.index];
      const identityFields = fields => (Array.isArray(fields)?fields:[]).filter(x=>
        ["题名","DOI","WOS记录号"].includes(x.label));
      const unitFor = (units,order) => Array.isArray(units)?units.filter(x=>String(x.order)===String(order)):[];
      if (!equal(identityFields(comparison),identityFields(command.expected_comparison)) || !target || target.order!==a.order ||
          target.fullname!==a.fullname || target.scholarId ||
          !equal(target.institutionOrderNums,a.institution_orders) ||
          !a.institution_orders.every(order=>Number.isInteger(order) && order>0 &&
            unitFor(native.authorInstitution,order).length===1 && unitFor(p.institutions,order).length===1 &&
            typeof unitFor(native.authorInstitution,order)[0].address==="string" &&
            unitFor(native.authorInstitution,order)[0].address.trim() &&
            unitFor(native.authorInstitution,order)[0].address===unitFor(p.institutions,order)[0].address &&
            !/Shanghai\s+(?:Jiao\s*Tong|Jiaotong)\s+Univ|上海交通大学/i.test(unitFor(native.authorInstitution,order)[0].address)))
        stop("非交大作者或单位资料已变化，未结案");
      await closeReadOnlyDetail();
    }
    if (imported) {
      const metadata=!!command.metadata_imported_evidence;
      if(metadata&&command.imported_evidence)stop("结案证明来源冲突");
      const proof = metadata?command.metadata_imported_evidence:command.imported_evidence, c = proof?.candidate, b = proof?.batch;
      const norm = value => String(value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g," ").trim();
      // Only public-metadata titles use the same presentation policy as
      // metadata_identity.title_key. No words, digits or internal punctuation
      // are discarded; WOS and all unrelated actions retain strict matching.
      const metadataTitle = value => {
        if (typeof value !== "string" || value.length > 16000) stop("入库题名格式待核验");
        const decoded = document.createElement("textarea");
        decoded.innerHTML = value.replace(/<[^>]+>/g, "");
        const text = decoded.value;
        if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) stop("入库题名格式待核验");
        const key = norm(text).replace(/[\u2010-\u2014\u2212]/g, "-")
          .replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
          .replace(/\s*-\s*/g, "-").replace(/[ .]+$/g, "").replace(/\s+/g, "");
        if (!key) stop("入库题名为空，未结案");
        return key;
      };
      const titleKey = metadata ? metadataTitle : norm;
      const doi = value => norm(value).replace(/^(?:https?:\/\/doi\.org\/|doi:)\s*/,"");
      const wos = value => {const v=String(value??"").trim().toUpperCase();return v&&!v.startsWith("WOS:")?"WOS:"+v:v;};
      const journal=c?.document_type==='journal-article';
      const primary=c?.kind==='publisher-verified-v1'&&/^[a-f0-9]{64}$/.test(c.primary_evidence_sha256??'')&&
        c.fields?.[journal?'URL':'相关网址']===c.primary_url&&(
        journal&&c.model_name==='期刊论文'&&/^10\.\d{4,9}\/\S+$/.test(c.doi)&&(
          c.source==='Nature出版社'&&c.doi.startsWith('10.1038/')&&c.primary_url==='https://www.nature.com/articles/'+c.doi.slice(8)||
          c.source==='SciOpen出版社'&&c.doi.startsWith('10.26599/')&&String(c.primary_url).toLowerCase()==='https://www.sciopen.com/article/'+c.doi)||
        !journal&&c.source==='ICLR官方论文集'&&/^https:\/\/proceedings\.iclr\.cc\/paper_files\/paper\/\d{4}\/hash\/[a-f0-9]{32}-Abstract-Conference\.html$/.test(c.primary_url)||
        !journal&&c.source==='PMLR官方论文集'&&/^https:\/\/proceedings\.mlr\.press\/v\d+\/[a-z0-9]+\.html$/.test(c.primary_url)||
        !journal&&c.source==='ACL官方论文集'&&/^https:\/\/aclanthology\.org\/\d{4}\.[a-z0-9-]+\.\d+\/$/.test(c.primary_url)&&c.doi==='10.18653/v1/'+c.primary_url.slice(25,-1));
      if (command.action !== "complete" || !assignedOwner(command.owner) || Number(row.matchCount) !== 1 ||
          !proof || !/^\d{1,40}$/.test(proof.item_id??"") ||
          String(row.itemId??"").replace(/^,/,"") !== proof.item_id || !c ||
          ["title","doi","wos","sha256","affiliation","authors"].some(key=>typeof c[key]!=="string") ||
          !c.title.trim() || !c.authors.trim() || c.doi && !/^10\.\d{4,9}\/\S+$/.test(doi(c.doi)) ||
          !/^[a-f0-9]{64}$/.test(c.sha256) || (metadata ? (!primary&&(c.kind!=='crossref-openalex-v1'||c.source!=='Crossref+OpenAlex'||
            !c.doi||!/^https:\/\/api\.crossref\.org\/works\//.test(c.crossref_url??'')||!/^https:\/\/openalex\.org\/W\d+$/.test(c.openalex_url??'')))||
            c.sjtu!==true||c.wos!==''||!Array.isArray(c.author_names)||
            !c.author_names.length||c.author_names.join(';')!==c.authors||!Array.isArray(c.addresses)||
            c.addresses.join(';')!==c.affiliation||!/^[a-f0-9]{64}$/.test(proof.xlsx_sha256??'') : !/^WOS:\d{15}$/.test(c.wos)) ||
          !/\bShanghai\s+(?:Jiao\s*Tong|Jiaotong)\s+Univ(?:ersity)?\b|上海交通大学/i.test(c.affiliation) ||
          !b || typeof b.id!=="string" || !b.id || typeof b.modelId!=="string" || !b.modelId ||
          b.source!==(metadata?'人工提交':'WOS') || b.instructions!=="SA补充-"+command.sa_id || String(b.status)!=="2" ||
          [["total","1"],["actual","1"],["fail","0"]].some(([key,value])=>
            !["string","number"].includes(typeof b[key]) || String(b[key])!==value))
        stop("缺少成功单篇入库、推送及平台关联证据，不能提交已入库结案");
      const d=doi(row.doiValue), u=wos(row.wosValue);
      if ((!metadata&&!d&&!u) || metadata&&u || titleKey(row.titleValue)!==titleKey(c.title) || d&&d!==doi(c.doi) || u&&u!==c.wos ||
          row.remark && row.remark!==note) stop("入库文献与 SA 不符或已有其他备注，未结案");
      const comparison=await showDetail();
      const field=(rows,label,side)=>{
        const fields=Array.isArray(rows)?rows.filter(f=>f.label===label):[];
        if(fields.length!==1 || typeof fields[0][side]!=="string")stop("缺少入库文献详情："+label);
        return fields[0][side];
      };
      if (metadata && field(comparison, "认领状态", "library").trim() !== "已认领")
        stop("已入库但作者尚未认领，不能直接结案");
      if (metadata) {
        if ([["increase","1"],["duplicateSkip","0"],["duplicateIncreaseUpdate","0"],
            ["duplicateOverallCoverage","0"]].some(([key,value])=>String(b[key])!==value))
          stop("不是已核验的新增入库，不提交入库结案");
        for (const label of ["认领状态", "作者信息", "交大是否第一单位"]) for (const side of ["sa", "library"])
          if (field(comparison,label,side)!==field(command.expected_comparison,label,side))
            stop("结案前作者或单位详情改变，未覆盖");
        for (const label of ["是否第一作者", "是否通讯作者"]) {
          const flags=["sa","library"].map(side=>[...field(comparison,"作者信息",side)
            .matchAll(new RegExp(label+"\\s*[：:]\\s*([是否])(?=\\s|$)","g"))].map(match=>match[1]));
          if (flags.some(values=>values.length!==1)||flags[0][0]!==flags[1][0])
            stop("作者角色未一致确认，未结案");
        }
        const units=["sa","library"].map(side=>field(comparison,"交大是否第一单位",side).trim());
        if (units.some(value=>!["是","否"].includes(value))||units[0]!==units[1])
          stop("第一单位未一致确认，未结案");
      }
      for(const [label,key,normalize] of [["题名","title",titleKey],["DOI","doi",doi],["WOS记录号","wos",wos]]) {
        if(normalize(field(comparison,label,"library"))!==normalize(c[key]))stop("入库后的本库文献不一致："+label);
        const saValue=key==="title"?row.titleValue:key==="doi"?row.doiValue:row.wosValue;
        if(normalize(field(comparison,label,"sa"))!==normalize(saValue))stop("入库后的 SA 文献不一致："+label);
        for(const side of ["sa","library"])
          if(field(comparison,label,side)!==field(command.expected_comparison,label,side))
            stop("入库相关详情已变化，未结案");
      }
      // Intake closure asserts only 已入库: no claims or role/unit edits.
      await closeReadOnlyDetail();
      row=await fresh();
      if(!equal(snap(row),before))stop("入库结案前网页记录改变，未覆盖");
    }
    if (nonSJTU) {
      // A short negative is not a general remark shortcut. Require the actual
      // Full Record metadata, strong paper identity and every author address.
      const c = command.non_sjtu_evidence;
      const norm = value => String(value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
      const empty = value => ["", "—", "-", "无", "null"].includes(value);
      const doi = value => {const v=norm(value).replace(/^(?:https?:\/\/doi\.org\/|doi:)\s*/, "");
        if(empty(v))return ""; if(!/^10\.\d{4,9}\/\S+$/.test(v))stop("非交大核验 DOI 格式不明确"); return v;};
      const wos = value => {const v=norm(value).toUpperCase(); if(empty(norm(value)))return "";
        if(!/^(?:WOS:)?\d{15}$/.test(v))stop("非交大核验 WOS 号格式不明确"); return "WOS:"+v.replace(/^WOS:/, "");};
      if (command.action !== "complete" || !assignedOwner(command.owner) || Number(row.matchCount) !== 0 || row.itemId ||
          !c || ["title", "doi", "wos", "authors", "affiliation", "sha256"].some(key => typeof c[key] !== "string") ||
          !/^[a-f0-9]{64}$/.test(c.sha256) || !/^WOS:\d{15}$/.test(c.wos)) stop("缺少未处理零匹配任务的完整非交大证据");
      const d=doi(row.doiValue), u=wos(row.wosValue);
      if ((!d && !u) || norm(row.titleValue)!==norm(c.title) || d && d!==doi(c.doi) || u && u!==wos(c.wos))
        stop("非交大 TXT 与当前 SA 文献未获强匹配，不能结案");
      if (row.remark && row.remark !== note || /第一作者|共同一作|共同第一|首位作者|作者顺序|通讯作者|通信作者|第一单位|第一署名单位/.test(String(row.reason ?? "")))
        stop("非交大结案遇到其他备注或作者/单位判断，停止覆盖");
      const a=c.affiliation;
      if (!a.trim() || !c.authors.trim() || /\bShanghai\s+(?:Jiao\s*Tong|Jiaotong)\s+Univ(?:ersity)?\b|上海交通大学/i.test(a) ||
          /\.\.\.|…|\bet\s+al\b|\b(?:unknown|unavailable|missing)\b/i.test(a+";"+c.authors)) stop("交大署名存在或单位证据不足，不能批注非交大");
      const groups=[...a.matchAll(/\[([^\[\]]+)\]([^\[\]]+)/g)];
      const clean=value=>value.replace(/^[\s;]+|[\s;]+$/g, "");
      const name=value=>norm(value).replace(/^[ ,.;]+|[ ,.;]+$/g, "");
      const institution=/\b(?:Univ(?:ersity)?|Inst(?:itute)?|Acad(?:emy)?|College|Hosp(?:ital)?|Lab(?:orator(?:y|ies))?|Cent(?:er|re)|Group|Corp(?:oration)?|Company)\b|大学|学院|研究所|医院|公司/i;
      if (!groups.length || clean(a.slice(0,groups[0].index)) ||
          groups.some((g,i)=>!institution.test(g[2]) || !clean(g[2]) || i && clean(a.slice(groups[i-1].index+groups[i-1][0].length,g.index))) ||
          clean(a.slice(groups.at(-1).index+groups.at(-1)[0].length))) stop("非交大作者单位记录不完整");
      const authors=c.authors.split(';').map(name).filter(Boolean);
      const mapped=new Set(groups.flatMap(g=>g[1].split(';').map(name).filter(Boolean)));
      if(!authors.length || authors.some(author=>!mapped.has(author))) stop("未覆盖全部作者单位，不能批注非交大");
    }
    const selected = presetNotes.filter(preset => note.includes(preset));
    if (selected.length) {
      const comparison = await showDetail();
      const field = (rows, label, side) => {
        if (!Array.isArray(rows)) stop("缺少上次核验的详情，请重新查询");
        const matches = rows.filter(item => item.label === label);
        if (matches.length !== 1 || typeof matches[0][side] !== "string") stop("备注所需详情字段不完整：" + label);
        return matches[0][side].trim();
      };
      const needed = new Set();
      if (selected.includes("已认领")) {
        needed.add("认领状态"); needed.add("作者信息");
        if (Number(row.matchCount) !== 1 || field(comparison, "认领状态", "library") !== "已认领")
          stop("尚未回读到唯一条目已认领，不能提交“已认领”备注");
        if (command.staff_claim_evidence) {
          const p = command.staff_claim_evidence;
          const native = drawer.itemData?.metadata?.author;
          if (!assignedOwner(command.owner) || !p || p.verified !== true || p.claimed !== true ||
              p.row?.saLzkId !== command.sa_id || p.row?.gh !== row.gh || p.row?.itemId !== row.itemId || p.staff_id !== row.gh ||
              typeof p.scholar_id !== "string" || !p.scholar_id || !Array.isArray(native) ||
              claimIdentity?.state !== "已认领" || claimIdentity.library_staff_id !== p.staff_id ||
              native.filter(a => a.scholarId === p.scholar_id).length !== 1 ||
              native.filter(a => a.scholarId === p.scholar_id && a.order === p.order && a.fullname === p.author).length !== 1)
            stop("按工号核验的学者与目标作者行不一致，未结案");
        }
      }
      if (selected.includes("DOI和WOSID SA未提交")) {
        needed.add("DOI"); needed.add("WOS记录号");
        if (field(comparison, "DOI", "sa") || field(comparison, "WOS记录号", "sa"))
          stop("SA 的 DOI 和 WOS ID 并非同时为空，不能提交双缺失备注");
      }
      if (selected.includes("通讯作者修正")) {
        needed.add("作者信息");
        if (!/是否通讯作者\s*[：:]\s*[是否](?:\s|$)/.test(field(comparison, "作者信息", "library")))
          stop("本库通讯作者标记未知，请先修正并重新核验");
      }
      for (const label of needed) for (const side of ["sa", "library"]) {
        if (field(comparison, label, side) !== field(command.expected_comparison, label, side))
          stop("备注相关详情在确认后发生变化，请重新查询和核验");
      }
      await closeReadOnlyDetail();
    }
    if (command.action === "complete") {
      const modal = vm.$refs.compareStatusDialog;
      if (!modal || typeof modal.show !== "function" || typeof modal.handleConfirm !== "function") stop("状态弹窗结构不兼容");
      if (processedImport || processedClaim) {
        // CompareStatusDialog.handleConfirm ALWAYS toggles its source status.
        // Do not call it, fake a pending currentRow, or reopen a processed task.
        // Its observed dc7a.i contract is this fixed endpoint + JSON row body.
        // The page's public client handles its own transport/authentication.
        if (row.remark !== note) {
          if (row.remark || typeof vm.$http !== "function") stop("已有其他备注或公开保存客户端不可用");
          check(); submitted = true;
          const response = await vm.$http({url:"/api/cspace-middle/saLzkCompare/updateCompareData",
            method:"post",data:{...row,markStatus:"已处理",remark:note}});
          if (response?.status !== 200 || response.data?.code !== 200 || response.data?.success === false)
            stop("补写备注回执未确认，只读核验，不重复提交");
        }
      } else {
        vm.handleEdit(row);
        await vm.$nextTick();
        if (!modal.dialogVisible || modal.currentRow?.saLzkId !== command.sa_id || modal.currentRow.markStatus !== "待处理") stop("状态弹窗的目标不一致");
        modal.editForm.remark = command.note.trim();
        await vm.$nextTick();
        check();
        submitted = true;
        modal.handleConfirm();
        await wait(() => !modal.dialogVisible, "提交处理状态");
      }
    } else {
      if (!/^[0-9]{1,40}$/.test(command.item_id || "")) stop("平台唯一号必须是完整数字文本，不支持多号合并");
      if (String(row.itemId || "").replace(/^,/, "") === command.item_id) stop("平台唯一号没有变化，无需重复写入");
      vm.handleEditItem(row);
      await wait(() => visibleAll(".el-message-box").length === 1, "平台号编辑框", 6000);
      const modal = visibleAll(".el-message-box")[0];
      if (!modal.textContent.includes("请输入匹配条目的平台唯一号")) stop("出现未识别的弹窗，不填写或确认");
      const inputs = [...modal.querySelectorAll("input")].filter(visible);
      const buttons = [...modal.querySelectorAll("button")].filter(button => visible(button) && button.textContent.trim() === "确定");
      if (inputs.length !== 1 || buttons.length !== 1 || buttons[0].disabled) stop("平台号弹窗控件不唯一");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(inputs[0], command.item_id);
      inputs[0].dispatchEvent(new Event("input", {bubbles: true}));
      await vm.$nextTick();
      check();
      const oldData = vm.tableData;
      submitted = true;
      buttons[0].click();
      await wait(() => !visible(modal) && vm.tableData !== oldData && !vm.loading, "保存平台号");
    }
    // A successful toast alone is insufficient. Read back the actual record.
    await wait(() => !vm.loading, "等待列表刷新");
    row = await fresh();
    const after = snap(row);
    if (command.action === "complete") {
      if (row.markStatus !== "已处理" || String(row.remark ?? "").trim() !== command.note.trim())
        stop("状态或备注回读不一致，写入结果需人工核验");
    } else if (String(row.itemId || "").replace(/^,/, "") !== command.item_id) stop("平台唯一号回读不一致，需人工核验");
    return {ok: true, data: {row: after, verified: true}};
  } catch (error) {
    if (!submitted && releaseReadOnlyPicker) {
      try {await releaseReadOnlyPicker();} catch { /* Preserve any foreign/changed window. */ }
    }
    return {ok: false, error: (submitted ? "【已发出写入，禁止自动重试】" : "【已暂停】") + error.message};
  }
}
if (typeof module !== "undefined") module.exports = {runSACommand};
