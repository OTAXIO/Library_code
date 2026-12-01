"""Paper and patent claims using the paired extension."""
from __future__ import annotations

import queue
import threading
import tkinter as tk
import webbrowser
from pathlib import Path
from tkinter import ttk

from bridge import Bridge
from core import SafetyStop, is_assigned_owner
from notices import messages
from pairing_ui import copy_pairing_code
from ui_theme import P, install_theme, style_text
from workflow_service import WorkflowService

BASE = Path(__file__).resolve().parent
VERSION = "0.4.66"
SA_URL = "http://admin.ir.lib.sjtu.edu.cn/#/dataCompare/list"
SCOPES = {"待处理": "pending", "重试跳过项": "skipped", "已完成": "done"}


class App:
    def __init__(self, root, *, service=None, bridge=None, auto_load=True):
        self.root = root
        self.service = service or WorkflowService(BASE)
        self.bridge, self.roster = bridge, None
        self.rosters = {"claim": None, "patent": None}
        self.patent_error = ""
        self.active_mode = "claim"
        self.busy, self.closed = False, False
        self.stop, self.events = threading.Event(), queue.Queue()
        self.last_results = {}
        self.owner = tk.StringVar()
        self.scope = tk.StringVar(value="待处理")
        self.limit = tk.StringVar(value="5")
        self.status = tk.StringVar(value="读取名单后，连接浏览器并开始。")
        self.connection = tk.StringVar(value="浏览器未连接")
        self.counts = tk.StringVar()
        install_theme(root)
        root.title(f"机构知识库 · 认领 {VERSION}")
        root.geometry("760x540")
        root.minsize(660, 430)
        root.attributes("-topmost", True)
        root.protocol("WM_DELETE_WINDOW", self.close)
        self.build()
        self.timer = root.after(100, self.pump)
        if auto_load:
            self.reload_roster()

    def build(self):
        frame = ttk.Frame(self.root, padding=14)
        frame.pack(fill="both", expand=True)
        frame.columnconfigure(0, weight=1)
        frame.rowconfigure(2, weight=1)
        header = ttk.Frame(frame)
        header.grid(row=0, column=0, sticky="ew", pady=(0, 10))
        ttk.Label(header, text="机构知识库", style="Title.TLabel").pack(side="left")
        self.pair_button = ttk.Button(header, text="连接浏览器", command=self.pair)
        self.pair_button.pack(side="right")
        ttk.Label(header, textvariable=self.connection, style="Muted.TLabel").pack(side="right", padx=10)
        controls = ttk.Frame(frame)
        controls.grid(row=1, column=0, sticky="ew", pady=(0, 8))
        ttk.Label(controls, text="负责人").pack(side="left")
        self.owner_box = ttk.Combobox(controls, textvariable=self.owner, state="readonly", width=11)
        self.owner_box.pack(side="left", padx=(6, 14))
        self.owner_box.bind("<<ComboboxSelected>>", lambda _: self.render())
        ttk.Label(controls, text="范围").pack(side="left")
        self.scope_box = ttk.Combobox(controls, textvariable=self.scope, values=list(SCOPES), state="readonly", width=11)
        self.scope_box.pack(side="left", padx=(6, 14))
        self.scope_box.bind("<<ComboboxSelected>>", lambda _: self.render())
        ttk.Label(controls, text="本轮条数").pack(side="left")
        self.limit_box = ttk.Spinbox(controls, textvariable=self.limit, from_=1, to=1000, width=5)
        self.limit_box.pack(side="left", padx=6)
        self.reload_button = ttk.Button(controls, text="重读名单", command=self.reload_roster)
        self.reload_button.pack(side="right")
        self.notebook = ttk.Notebook(frame)
        self.notebook.grid(row=2, column=0, sticky="nsew")
        self.pages, self.trees, self.details = {}, {}, {}
        explanations = {
            "claim": ("论著认领", "单匹配 → 核对并认领（无法认领则跳过并写原因）；零匹配 → 网页备注“需导入”并结项；两条及以上匹配 → 跳过并在名单备注说明，不结项。"),
            "patent": ("专利认领", "1–2 个匹配条目逐项认领；零匹配标注需导入；≥3 条仅名单跳过。请在 SA 专利比对页（http://admin.ir.lib.sjtu.edu.cn/#/saPatentCompare/list）配对。论著在比对结果页配对。"),
        }
        for mode, (title, explanation) in explanations.items():
            page = ttk.Frame(self.notebook, padding=(2, 4))
            page.columnconfigure(0, weight=1)
            page.rowconfigure(1, weight=1)
            self.pages[mode] = page
            self.notebook.add(page, text=title)
            intro = ttk.Frame(page)
            intro.grid(row=0, column=0, sticky="ew", pady=(0, 8))
            ttk.Label(intro, text=explanation, style="Muted.TLabel", wraplength=620).pack(anchor="w")
            table = ttk.Frame(page)
            table.grid(row=1, column=0, sticky="nsew")
            tree = ttk.Treeview(table, columns=("id", "title", "status"), show="headings", height=6)
            for key, label, width in (("id", "名单 ID", 180), ("title", "专利名称" if mode == "patent" else "论文题名", 360), ("status", "状态", 85)):
                tree.heading(key, text=label)
                tree.column(key, width=width, minwidth=70, stretch=key == "title")
            for tag, background, foreground in (("pending", P.amber_soft, P.amber),
                                                ("skipped", P.red_soft, P.red), ("done", P.green_soft, P.green)):
                tree.tag_configure(tag, background=background, foreground=foreground)
            tree.pack(side="left", fill="both", expand=True)
            scroll = ttk.Scrollbar(table, orient="vertical", command=tree.yview)
            scroll.pack(side="right", fill="y")
            tree.configure(yscrollcommand=scroll.set)
            detail = tk.Text(page, height=3, wrap="word")
            style_text(detail)
            detail.grid(row=2, column=0, sticky="ew", pady=(8, 0))
            detail.configure(state="disabled")
            self.trees[mode], self.details[mode] = tree, detail
            tree.bind("<<TreeviewSelect>>", lambda _, selected=mode: self.show_selected(selected))
        self.notebook.bind("<<NotebookTabChanged>>", lambda _: self.render())
        bottom = ttk.Frame(frame)
        bottom.grid(row=3, column=0, sticky="ew", pady=(10, 6))
        actions = ttk.Frame(bottom)
        actions.pack(fill="x")
        self.start_button = ttk.Button(actions, text="开始认领", style="Primary.TButton", command=self.start)
        self.start_button.pack(side="left")
        self.pause_button = ttk.Button(actions, text="暂停", command=self.pause, state="disabled")
        self.pause_button.pack(side="left", padx=8)
        self.skip_button = ttk.Button(actions, text="跳过所选数据", command=self.skip_selected, state="disabled")
        self.skip_button.pack(side="left")
        self.counts_label = ttk.Label(bottom, textvariable=self.counts, style="Muted.TLabel")
        self.counts_label.pack(anchor="e", pady=(4, 0))
        ttk.Label(frame, textvariable=self.status, wraplength=615).grid(row=4, column=0, sticky="ew")
        ttk.Label(frame, text="1 已完成 · 2 已跳过，写入末尾“是否识别”；前方“备注”保存处理说明。",
                  style="Muted.TLabel").grid(row=5, column=0, sticky="w", pady=(5, 0))

    def mode(self):
        return next((mode for mode, page in self.pages.items() if str(page) == self.notebook.select()), "claim")

    def configure_actions(self):
        patent = self.mode() == "patent"
        unavailable = patent and not self.rosters.get("patent")
        for widget in (self.owner_box, self.scope_box):
            widget.configure(state="disabled" if self.busy or unavailable else "readonly")
        retry = self.scope.get() == "重试跳过项"
        self.start_button.configure(text="开始专利认领" if patent else "开始认领", state="disabled" if
                                    self.busy or unavailable or self.scope.get() == "已完成" else "normal")
        self.limit_box.configure(state="disabled" if self.busy or unavailable or retry else "normal")
        selected = self.trees[self.mode()].selection()
        can_skip = (not unavailable and not self.busy and self.scope.get() == "待处理"
                    and is_assigned_owner(self.owner.get()) and len(selected) == 1)
        self.skip_button.configure(state="normal" if can_skip else "disabled")

    @staticmethod
    def service_mode(mode):
        return "paper" if mode == "claim" else mode

    def reload_roster(self):
        if self.busy:
            return
        try:
            try:
                self.rosters["claim"] = self.service.load()
            except (SafetyStop, OSError) as exc:
                self.rosters["claim"] = None
                self.status.set(str(exc))
            try:
                self.rosters["patent"] = self.service.load(kind="patent")
                self.patent_error = ""
            except (SafetyStop, OSError) as exc:
                self.rosters["patent"] = None
                self.patent_error = str(exc)
            # A patent status-column migration may change the shared workbook.
            if self.rosters["claim"] and self.rosters["patent"] and self.rosters["claim"].path == self.rosters["patent"].path:
                self.rosters["claim"] = self.service.read_current()
            self.active_mode = self.mode()
            self.roster = self.rosters[self.mode()]
            owners = sorted({r.owner for roster in self.rosters.values() if roster for r in roster.records if is_assigned_owner(r.owner)})
            self.owner_box["values"] = owners
            if self.owner.get() not in owners:
                self.owner.set(owners[0] if len(owners) == 1 else "")
            self.last_results.clear()
            self.status.set("名单已读取；请选择负责人，只处理所选负责人的任务。")
        except (SafetyStop, OSError) as exc:
            self.roster = None
            self.status.set(str(exc))
        self.render()

    def render(self):
        if self.closed:
            return
        if self.active_mode != self.mode():
            self.rosters[self.active_mode] = self.roster
            self.active_mode = self.mode()
            self.roster = self.rosters.get(self.active_mode, self.roster)
        self.rosters[self.active_mode] = self.roster
        scope = SCOPES.get(self.scope.get(), "pending")
        for mode, tree in self.trees.items():
            selection = tree.selection()
            tree.delete(*tree.get_children())
            for r in self.service.visible(self.rosters.get(mode), self.service_mode(mode), self.owner.get(), scope):
                tag = "done" if r.done else "skipped" if r.skipped else "pending"
                tree.insert("", "end", iid=r.sa_id, values=(r.sa_id, r.title,
                    {"done": "已完成", "skipped": "已跳过", "pending": "待处理"}[tag]), tags=(tag,))
            if selection and tree.exists(selection[0]):
                tree.selection_set(selection[0])
            self.show_selected(mode)
        mode = self.mode()
        rows = self.service.visible(self.roster, self.service_mode(mode), self.owner.get(), "all")
        self.counts.set(f"待处理 {sum(not r.done and not r.skipped for r in rows)}  ·  "
                        f"已跳过 {sum(r.skipped and not r.done for r in rows)}  ·  已完成 {sum(r.done for r in rows)}")
        self.configure_actions()

    def show_selected(self, mode):
        tree, detail = self.trees[mode], self.details[mode]
        selection = tree.selection()
        roster = self.rosters.get(mode)
        record = next((r for r in roster.records if selection and r.sa_id == selection[0]), None) if roster else None
        text = "选择记录可查看原因和批注。已完成任务不会再次执行。"
        if mode == "patent" and not roster:
            text = self.patent_error or "未找到专利名单（需要包含 sa_patent表ID 表头的工作表或 patent.xlsx）"
        if record:
            text = f"{record.title}\n待处理原因：{record.reason or '无'}  ·  数据来源：{record.source or '未记录'}\n备注：{record.remark or '空'}"
            if record.sa_id in self.last_results:
                text += "\n本轮：" + self.last_results[record.sa_id]
        detail.configure(state="normal")
        detail.delete("1.0", "end")
        detail.insert("1.0", text)
        detail.configure(state="disabled")
        self.configure_actions()

    def skip_selected(self):
        if self.busy:
            return
        try:
            mode, scope, owner = self.mode(), SCOPES[self.scope.get()], self.owner.get()
            selected = self.trees[mode].selection()
            if len(selected) != 1:
                raise SafetyStop("请先在列表中只选中一条待处理数据。")
            record = self.service.select_skip(self.roster, self.service_mode(mode), owner, scope, selected[0])
            if not messages.askyesno("跳过所选数据", f"仅跳过这一条？\n\n{record.title}\n名单 ID：{record.sa_id}\n\n"
                "是否识别将写为 2；备注为空时写“手动跳过”，已有备注保留。不认领、不在网页结案。\n"
                "普通批次会跳过它；以后可在“重试跳过项”中处理。", parent=self.root):
                return
            self.set_busy(True)
            result = self.service.skip_selected(self.roster, self.service_mode(mode), owner, scope, record.sa_id, self.bridge)
            self.roster = result.roster
            self.rosters[self.mode()] = self.roster
            self.last_results.update(result.messages)
            self.status.set(result.summary)
        except (SafetyStop, OSError) as exc:
            self.status.set(str(exc))
            messages.showwarning("未跳过", str(exc), parent=self.root)
        finally:
            self.set_busy(False)
            self.render()

    def set_busy(self, value):
        self.busy = value
        mode = self.mode()
        for widget in (self.owner_box, self.scope_box):
            widget.configure(state="disabled" if value else "readonly")
        for widget in (self.limit_box, self.reload_button, self.pair_button):
            widget.configure(state="disabled" if value else "normal")
        for key, page in self.pages.items():
            self.notebook.tab(page, state="disabled" if value and key != mode else "normal")
        self.pause_button.configure(state="normal" if value else "disabled")
        self.configure_actions()

    def open_manual_review(self):
        if self.busy:
            return
        window = getattr(self, 'review_dialog', None)
        if window is not None and window.window.winfo_exists():
            window.window.lift()
            return
        try:
            if not self.roster or not is_assigned_owner(self.owner.get()):
                raise SafetyStop('请先读取名单，并选择负责人。')
            self.roster.assert_unchanged()
            from manual_review_ui import ManualReviewDialog
            selected = self.trees[self.mode()].selection()
            self.review_dialog = ManualReviewDialog(self.root, self.roster, self.apply_manual_review,
                                                     selected[0] if len(selected) == 1 else '', self.owner.get())
        except (SafetyStop, OSError) as exc:
            self.status.set(str(exc))
            messages.showwarning('无法手动核验', str(exc), parent=self.root)

    def apply_manual_review(self, sa_id, state):
        if self.busy:
            raise SafetyStop('当前任务仍在执行，请等待结束后再保存核验。')
        try:
            self.set_busy(True)
            result = self.service.review_selected(self.roster, self.owner.get(), sa_id, state, self.bridge)
            self.roster = result.roster
            self.rosters[self.mode()] = self.roster
            self.last_results.update(result.messages)
            self.status.set(result.summary)
            return result
        finally:
            self.set_busy(False)
            self.render()

    def start(self):
        if self.mode() == "patent" and not self.rosters.get("patent"):
            return
        if self.busy:
            return
        try:
            mode, scope = self.service_mode(self.mode()), SCOPES[self.scope.get()]
            if scope != 'skipped' and not self.limit.get().strip().isdigit():
                raise SafetyStop("本轮条数须为 1–1000 的整数。")
            records = self.service.select(self.roster, mode, self.owner.get(),
                1000 if scope == 'skipped' else int(self.limit.get()), scope)
            if (any(r.matches < 3 for r in records) if mode == "patent" else self.service.needs_browser(records)) and (not self.bridge or not self.bridge.online):
                raise SafetyStop("请先连接浏览器：在 SA 专利比对页扩展中配对。" if mode == "patent" else
                                 "请先连接浏览器：在 SA 比对结果页扩展中配对。")
        except (SafetyStop, KeyError) as exc:
            messages.showwarning("尚未开始", str(exc), parent=self.root)
            return
        self.stop.clear()
        self.set_busy(True)
        self.status.set(f"开始认领 {len(records)} 条，运行中请勿手动操作工作页。")
        roster, bridge, owner = self.roster, self.bridge, self.owner.get()
        def work():
            try:
                progress = lambda text: self.events.put(("progress", text))
                result = self.service.run(roster, records, mode, scope, bridge, self.stop, progress, owner=owner)
                self.events.put(("result", result))
            except Exception as exc:
                from run_diagnostics import safe_text
                token = getattr(bridge, "token", "")
                text = safe_text(exc, (token,) if isinstance(token, str) else ())
                if not isinstance(exc, SafetyStop):
                    text = f"操作异常（{type(exc).__name__}）：{text}；请核验网页，不重复提交。"
                report = getattr(self.service, "last_report_path", "")
                if isinstance(report, str) and report:
                    text += "\n诊断：runtime/run-reports/" + Path(report).name
                self.events.put(("error", text))
        threading.Thread(target=work, daemon=True).start()

    def pause(self):
        if self.busy:
            self.stop.set()
            self.pause_button.configure(state="disabled")
            self.status.set("已请求暂停：等待当前操作回读，不强行中断或重复提交。")

    def pump(self):
        if self.closed:
            return
        while True:
            try:
                kind, value = self.events.get_nowait()
            except queue.Empty:
                break
            if kind == "progress":
                self.status.set(value)
            elif kind == "cross_result":
                outcome, failed = value
                self.set_busy(False)
                self.cross_review.render()
                self.status.set(outcome)
                if failed:
                    messages.showwarning("交叉核验已暂停", outcome, parent=self.root)
            elif kind == "result":
                self.roster, self.last_results = value.roster, value.messages
                self.rosters[self.active_mode] = self.roster
                self.set_busy(False)
                self.render()
                self.status.set(value.summary)
            elif kind == "error":
                # Read only: recover fingerprints after a partially saved transaction.
                try:
                    self.roster = self.service.read_current(kind="patent") if self.active_mode == "patent" else self.service.read_current()
                    self.rosters[self.active_mode] = self.roster
                except (SafetyStop, OSError):
                    self.roster = None
                self.set_busy(False)
                self.render()
                self.status.set(value)
                messages.showwarning("任务已暂停", value, parent=self.root)
        self.connection.set("浏览器已连接" if self.bridge and self.bridge.online else "浏览器未连接")
        self.timer = self.root.after(100, self.pump)

    def pair(self):
        if self.busy:
            return
        window = getattr(self, "pair_window", None)
        if window is not None and window.winfo_exists():
            window.lift()
            return
        try:
            if self.bridge is None:
                self.bridge = Bridge()
        except OSError:
            messages.showwarning("连接服务未启动", "端口 8765 已被占用，请关闭旧助手后重试。", parent=self.root)
            return
        window = self.pair_window = tk.Toplevel(self.root)
        window.title("连接网页扩展")
        window.transient(self.root)
        window.attributes("-topmost", True)
        window.geometry("460x295")
        frame = ttk.Frame(window, padding=16)
        frame.pack(fill="both", expand=True)
        ttk.Label(frame, text="1. 论著在 SA 比对结果页、专利在 SA 专利比对页打开扩展并配对。\n"
                  "2. 保持该比对页打开，在桌面选择负责人和范围后开始认领。\n"
                  "   任务结果将在桌面列表中显示。", wraplength=425).pack(anchor="w", pady=(0, 12))
        token = tk.StringVar(value=self.bridge.token)
        token_entry = ttk.Entry(frame, textvariable=token, state="readonly")
        token_entry.pack(fill="x")
        def select_token(event=None):
            token_entry.selection_range(0, tk.END)
            return "break"
        token_entry.bind("<Control-a>", select_token)
        token_entry.bind("<Control-A>", select_token)
        def copy():
            try:
                copy_pairing_code(window, token.get())
            except Exception as exc:
                from run_diagnostics import safe_text
                token_entry.focus_set()
                select_token()
                detail = safe_text(exc, (token.get(),))
                self.status.set("复制失败：" + detail + "。若为拒绝访问，请从正常桌面启动助手；不要反复配对。")
                return
            self.status.set("配对码已复制，请在 SA 比对页扩展中粘贴。")
        def reset():
            if self.busy:
                return
            try:
                self.bridge.re_pair()
                token.set(self.bridge.token)
                self.status.set("已更换配对码；请重新连接并绑定工作页。")
            except SafetyStop as exc:
                messages.showwarning("等待当前操作", str(exc), parent=window)
        ttk.Button(frame, text="复制配对码", command=copy, style="Primary.TButton").pack(fill="x", pady=8)
        ttk.Button(frame, text="打开 SA 比对页", command=lambda: webbrowser.open(SA_URL)).pack(fill="x")
        ttk.Button(frame, text="重新配对", command=reset).pack(fill="x", pady=8)

    def close(self):
        if self.busy:
            self.pause()
            messages.showwarning("正在安全暂停", "当前操作可能已发送，等待回读结束后再关闭助手。", parent=self.root)
            return
        self.closed = True
        self.root.after_cancel(self.timer)
        if self.bridge:
            self.bridge.close()
        self.root.destroy()


def main():
    root = tk.Tk()
    App(root)
    root.mainloop()


if __name__ == "__main__":
    main()
