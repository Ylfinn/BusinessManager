import "./filter-controls.css";

type PeriodKind = "day" | "month" | "year";

const pad = (value: number) => String(value).padStart(2, "0");
const dateValue = (date: Date) => date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate());
const labelFor = (input: HTMLInputElement | HTMLSelectElement) =>
  input.getAttribute("aria-label") || input.labels?.[0]?.firstChild?.textContent?.trim() || input.name || "选择";

function validPeriod(value: string, kind: PeriodKind) {
  if (!value) return true;
  if (kind === "year") return /^\d{4}$/.test(value) && Number(value) >= 2000 && Number(value) <= 2100;
  if (kind === "month") return /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T12:00:00");
  return Number.isFinite(parsed.getTime()) && dateValue(parsed) === value;
}

function validate(input: HTMLInputElement) {
  const kind = input.dataset.periodKind as PeriodKind;
  input.setCustomValidity(validPeriod(input.value, kind) ? "" : kind === "year"
    ? "请输入 2000 至 2100 之间的年份。" : kind === "month" ? "请输入有效月份，例如 2026-09。" : "请输入有效日期，例如 2026-09-03。");
}

export function setPeriodControlKind(input: HTMLInputElement, kind: PeriodKind, value = input.value) {
  input.dataset.periodKind = kind;
  input.type = "text";
  input.value = value;
  input.placeholder = kind === "year" ? "YYYY" : kind === "month" ? "YYYY-MM" : "YYYY-MM-DD";
  input.maxLength = kind === "year" ? 4 : kind === "month" ? 7 : 10;
  input.removeAttribute("min");
  input.removeAttribute("max");
  input.autocomplete = "off";
  input.spellcheck = false;
  validate(input);
}

export function hasOpenFilterPopover() {
  return Boolean(document.querySelector("[data-filter-popover]"));
}

// Matches the desktop smart-select/date-picker surface without importing its
// application state or Electron-specific renderer code.
export function mountFilterControls(root: HTMLElement) {
  const lifecycle = new AbortController();
  const signal = lifecycle.signal;
  let popup: { panel: HTMLDivElement; trigger: HTMLElement; width: number; close: () => void } | null = null;
  const button = (text: string, className: string, label?: string) => {
    const node = document.createElement("button");
    node.type = "button";
    node.className = className;
    node.textContent = text;
    if (label) node.setAttribute("aria-label", label);
    return node;
  };
  function close(restoreFocus = false) {
    if (!popup) return;
    const current = popup;
    popup = null;
    current.close();
    current.panel.remove();
    current.trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus && current.trigger.isConnected) current.trigger.focus({ preventScroll: true });
  }
  function position() {
    if (!popup) return;
    const { panel, trigger, width } = popup;
    if (!trigger.isConnected) { close(); return; }
    const gap = innerWidth < 375 ? 4 : 8;
    const rect = (trigger.closest(".filter-date-field") || trigger).getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > innerHeight) { close(); return; }
    panel.style.width = Math.min(width, innerWidth - gap * 2) + "px";
    panel.style.maxHeight = Math.max(120, innerHeight - gap * 2) + "px";
    const height = panel.getBoundingClientRect().height;
    const below = rect.bottom + 6;
    const top = below + height <= innerHeight - gap ? below : Math.max(gap, rect.top - height - 6);
    panel.style.top = Math.min(top, Math.max(gap, innerHeight - height - gap)) + "px";
    panel.style.left = Math.max(gap, Math.min(rect.left, innerWidth - panel.getBoundingClientRect().width - gap)) + "px";
  }
  function open(trigger: HTMLElement, panel: HTMLDivElement, width: number, onClose = () => {}) {
    close();
    panel.dataset.filterPopover = "";
    popup = { panel, trigger, width, close: onClose };
    trigger.setAttribute("aria-expanded", "true");
    document.body.append(panel);
    position();
  }
  document.addEventListener("pointerdown", (event) => {
    const target = event.target as Node;
    if (popup && !popup.panel.contains(target) && !popup.trigger.contains(target)) close();
  }, { capture: true, signal });
  document.addEventListener("keydown", (event) => {
    if (!popup) return;
    if (event.key === "Escape") { event.preventDefault(); close(true); }
    else if (event.key === "Tab") close(true);
  }, { signal });
  document.addEventListener("scroll", position, { capture: true, passive: true, signal });
  window.addEventListener("resize", position, { passive: true, signal });

  root.querySelectorAll<HTMLSelectElement>(".period-form select, .sales-filter-form select, .workspace-filters select, .refresh-controls select").forEach((select) => {
    const label = labelFor(select);
    const wrapper = document.createElement("div");
    wrapper.className = "filter-select";
    select.before(wrapper);
    select.hidden = true;
    select.tabIndex = -1;
    select.setAttribute("aria-hidden", "true");
    const trigger = button("", "filter-select-trigger");
    trigger.dataset.filterSelect = select.id || select.name;
    trigger.dataset.focusKey = "filter-select-" + (select.id || select.name);
    trigger.setAttribute("role", "combobox");
    trigger.setAttribute("aria-label", label);
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    const valueLabel = document.createElement("span");
    const caret = document.createElement("span");
    caret.className = "filter-select-caret";
    caret.setAttribute("aria-hidden", "true");
    trigger.append(valueLabel, caret);
    wrapper.append(select, trigger);
    const sync = () => { valueLabel.textContent = select.selectedOptions[0]?.textContent || "请选择"; trigger.disabled = select.disabled; };
    sync();
    select.addEventListener("change", sync, { signal });
    function show() {
      if (popup?.trigger === trigger) { close(true); return; }
      const panel = document.createElement("div");
      panel.className = "filter-popup filter-select-menu";
      panel.id = "filter-options-" + (select.id || select.name);
      panel.setAttribute("role", "listbox");
      panel.setAttribute("aria-label", label);
      trigger.setAttribute("aria-controls", panel.id);
      for (const option of select.options) {
        const item = button(option.label, "filter-select-option");
        item.dataset.value = option.value;
        item.setAttribute("role", "option");
        item.setAttribute("aria-label", option.label);
        item.setAttribute("aria-selected", String(option.selected));
        item.disabled = option.disabled;
        item.tabIndex = option.selected ? 0 : -1;
        item.addEventListener("click", () => {
          close(true);
          select.value = option.value;
          select.dispatchEvent(new Event("input", { bubbles: true }));
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        panel.append(item);
      }
      panel.addEventListener("keydown", (event) => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const choices = [...panel.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        const current = choices.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
          : (current + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
        choices[next]?.focus({ preventScroll: true });
      });
      open(trigger, panel, Math.max(160, trigger.getBoundingClientRect().width), () => trigger.removeAttribute("aria-controls"));
      (panel.querySelector<HTMLButtonElement>('[aria-selected="true"]') || panel.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus({ preventScroll: true });
    }
    trigger.addEventListener("click", (event) => { event.preventDefault(); show(); }, { signal });
    trigger.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); show(); }
    }, { signal });
  });

  root.querySelectorAll<HTMLInputElement>(".period-form input, .sales-filter-form input[type=date]").forEach((input) => {
    const kind: PeriodKind = input.type === "month" ? "month" : input.type === "number" ? "year" : "day";
    const label = labelFor(input);
    setPeriodControlKind(input, kind);
    input.dataset.focusKey = "filter-date-" + (input.id || input.name);
    const wrapper = document.createElement("div");
    wrapper.className = "filter-date-field";
    input.before(wrapper);
    const trigger = button("", "filter-calendar-trigger", "选择" + label);
    trigger.dataset.filterCalendar = input.id || input.name;
    trigger.dataset.focusKey = "filter-calendar-" + (input.id || input.name);
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-expanded", "false");
    const icon = document.createElement("span");
    icon.className = "filter-calendar-icon";
    icon.setAttribute("aria-hidden", "true");
    trigger.append(icon);
    wrapper.append(input, trigger);
    input.addEventListener("input", () => validate(input), { signal });
    function show(focusCalendar: boolean) {
      if (popup?.trigger === trigger) { close(true); return; }
      const kind = input.dataset.periodKind as PeriodKind;
      const initial = validPeriod(input.value, kind) && input.value ? input.value : dateValue(new Date());
      const parts = initial.split("-").map(Number);
      let view = new Date(parts[0], (parts[1] || 1) - 1, 1);
      let focusDate = kind === "day" && input.value ? input.value : dateValue(new Date());
      const panel = document.createElement("div");
      panel.className = "filter-popup filter-calendar";
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-label", label + (kind === "day" ? "日历" : kind === "month" ? "月份" : "年份"));
      const commit = (value: string) => {
        input.value = value;
        validate(input);
        close();
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        if (input.isConnected) input.focus({ preventScroll: true });
      };
      const shift = (months: number) => { view = new Date(view.getFullYear(), view.getMonth() + months, 1); renderCalendar(); };
      function renderCalendar() {
        panel.replaceChildren();
        const head = document.createElement("div");
        head.className = "filter-calendar-head";
        const title = document.createElement("strong");
        const blockStart = Math.floor(view.getFullYear() / 12) * 12;
        title.textContent = kind === "year" ? blockStart + " — " + (blockStart + 11)
          : view.getFullYear() + " 年" + (kind === "day" ? " " + (view.getMonth() + 1) + " 月" : "");
        const prev = button("‹", "filter-calendar-nav", kind === "day" ? "上一月" : kind === "month" ? "上一年" : "上一组年份");
        const next = button("›", "filter-calendar-nav", kind === "day" ? "下一月" : kind === "month" ? "下一年" : "下一组年份");
        const step = kind === "day" ? 1 : kind === "month" ? 12 : 144;
        prev.addEventListener("click", () => shift(-step));
        next.addEventListener("click", () => shift(step));
        if (kind === "day") {
          head.classList.add("day-view");
          const left = document.createElement("div");
          const right = document.createElement("div");
          left.className = right.className = "filter-calendar-navigation";
          const prevYear = button("«", "filter-calendar-nav", "上一年");
          const nextYear = button("»", "filter-calendar-nav", "下一年");
          prevYear.addEventListener("click", () => shift(-12));
          nextYear.addEventListener("click", () => shift(12));
          left.append(prevYear, prev);
          right.append(next, nextYear);
          head.append(left, title, right);
        } else head.append(prev, title, next);
        panel.append(head);
        const grid = document.createElement("div");
        grid.className = kind === "day" ? "filter-calendar-days" : "filter-calendar-periods";
        if (kind === "day") {
          const weekdays = document.createElement("div");
          weekdays.className = "filter-calendar-weekdays";
          for (const day of ["日", "一", "二", "三", "四", "五", "六"]) { const cell = document.createElement("span"); cell.textContent = day; weekdays.append(cell); }
          panel.append(weekdays);
          const start = new Date(view.getFullYear(), view.getMonth(), 1 - view.getDay());
          for (let index = 0; index < 42; index++) {
            const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index);
            const value = dateValue(day);
            const cell = button(String(day.getDate()), "filter-calendar-day", value);
            cell.dataset.date = value;
            cell.classList.toggle("outside", day.getMonth() !== view.getMonth());
            cell.classList.toggle("selected", value === input.value);
            cell.classList.toggle("today", value === dateValue(new Date()));
            cell.setAttribute("aria-pressed", String(value === input.value));
            cell.tabIndex = value === focusDate ? 0 : -1;
            cell.addEventListener("click", () => commit(value));
            cell.addEventListener("keydown", (event) => {
              const step = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 } as Record<string, number>)[event.key];
              if (!step) return;
              event.preventDefault();
              const target = new Date(day.getFullYear(), day.getMonth(), day.getDate() + step);
              focusDate = dateValue(target);
              view = new Date(target.getFullYear(), target.getMonth(), 1);
              renderCalendar();
              panel.querySelector<HTMLButtonElement>('[data-date="' + focusDate + '"]')?.focus({ preventScroll: true });
            });
            grid.append(cell);
          }
        } else {
          for (let index = 0; index < 12; index++) {
            const value = kind === "month" ? view.getFullYear() + "-" + pad(index + 1) : String(blockStart + index);
            const cell = button(kind === "month" ? (index + 1) + " 月" : value, "filter-calendar-period");
            cell.dataset.period = value;
            cell.classList.toggle("selected", value === input.value);
            cell.disabled = !validPeriod(value, kind);
            cell.addEventListener("click", () => commit(value));
            grid.append(cell);
          }
        }
        panel.append(grid);
        const footer = document.createElement("div");
        footer.className = "filter-calendar-footer";
        if (!input.required) { const clear = button("清除", "filter-calendar-shortcut"); clear.addEventListener("click", () => commit("")); footer.append(clear); }
        const today = button(kind === "day" ? "今天" : kind === "month" ? "本月" : "今年", "filter-calendar-shortcut");
        today.addEventListener("click", () => commit(dateValue(new Date()).slice(0, kind === "day" ? 10 : kind === "month" ? 7 : 4)));
        footer.append(today);
        panel.append(footer);
        position();
      }
      open(trigger, panel, 352);
      renderCalendar();
      if (focusCalendar) (panel.querySelector<HTMLButtonElement>(".selected:not(:disabled)") || panel.querySelector<HTMLButtonElement>(".filter-calendar-day:not(.outside), .filter-calendar-period:not(:disabled)"))?.focus({ preventScroll: true });
    }
    trigger.addEventListener("click", (event) => { event.preventDefault(); show(true); }, { signal });
    input.addEventListener("click", () => { if (!popup || popup.trigger !== trigger) show(false); }, { signal });
    input.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") { event.preventDefault(); show(true); }
    }, { signal });
  });
  return () => { close(); lifecycle.abort(); };
}
