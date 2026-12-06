type GoodsSuggestion = { name: string; displayName?: string; categoryName?: string; categoryId?: number; color?: string; size?: string };
type SuggestionResult = { rows: GoodsSuggestion[]; partial?: boolean };

export function mountGoodsSuggestions(root: HTMLElement, search: (value: string, signal: AbortSignal) => Promise<SuggestionResult>) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let disposeActive = () => {};
  root.querySelectorAll<HTMLInputElement>("[data-goods-search]").forEach((input) => {
    const form = input.closest<HTMLFormElement>("form")!;
    let panel: HTMLDivElement | null = null;
    let timer = 0;
    let sequence = 0;
    let request: AbortController | null = null;
    let composing = false;
    let active = -1;
    let suggestions: GoodsSuggestion[] = [];
    const panelId = `goods-suggestions-${form.dataset.listFilter}`;
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-expanded", "false");
    input.autocomplete = "off";

    function close() {
      sequence += 1;
      window.clearTimeout(timer);
      request?.abort(); request = null;
      panel?.remove(); panel = null; active = -1;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-controls");
      input.removeAttribute("aria-activedescendant");
    }
    function position() {
      if (!panel || !input.isConnected) return;
      const rect = input.getBoundingClientRect();
      if (rect.bottom <= 0 || rect.top >= window.innerHeight) { close(); return; }
      const width = Math.min(Math.max(rect.width, 260), 520, window.innerWidth - 16);
      panel.style.width = `${width}px`;
      panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
      const below = window.innerHeight - rect.bottom - 16;
      const above = rect.top - 16;
      const useAbove = below < 170 && above > below;
      panel.style.maxHeight = `${Math.max(80, Math.min(360, useAbove ? above : below))}px`;
      panel.style.top = `${useAbove ? Math.max(8, rect.top - panel.offsetHeight - 6) : rect.bottom + 6}px`;
    }
    function choose(index: number) {
      const row = suggestions[index];
      if (!row) return;
      close();
      input.value = row.name;
      const category = form.querySelector<HTMLInputElement>('[name="categoryIds"]');
      if (category) category.value = row.categoryId ? String(row.categoryId) : "";
      form.dataset.selectedGoods = row.displayName || row.name;
      form.requestSubmit();
    }
    function select(index: number) {
      if (!panel || !suggestions.length) return;
      active = Math.max(0, Math.min(index, suggestions.length - 1));
      panel.querySelectorAll<HTMLElement>('[role="option"]').forEach((option, i) => {
        option.setAttribute("aria-selected", String(i === active));
        if (i === active) { input.setAttribute("aria-activedescendant", option.id); option.scrollIntoView({ block: "nearest" }); }
      });
    }
    function show(rows: GoodsSuggestion[], partial: boolean) {
      panel?.remove();
      panel = document.createElement("div");
      panel.className = "filter-popup goods-suggestions";
      panel.id = panelId;
      panel.dataset.filterPopover = "";
      panel.setAttribute("role", "listbox");
      panel.setAttribute("aria-label", "系统商品建议");
      const unique = new Map<string, GoodsSuggestion>();
      for (const row of rows) {
        if (!row?.name) continue;
        const key = JSON.stringify([row.categoryId || 0, row.name]);
        if (!unique.has(key)) unique.set(key, row);
      }
      suggestions = [...unique.values()].slice(0, 8);
      active = -1;
      suggestions.forEach((row, index) => {
        const option = document.createElement("button");
        option.type = "button"; option.className = "goods-suggestion";
        option.id = `${panelId}-${index}`; option.tabIndex = -1;
        option.setAttribute("role", "option"); option.setAttribute("aria-selected", "false");
        const name = document.createElement("strong"); name.textContent = row.displayName || row.name;
        const description = document.createElement("small"); description.textContent = "查看该商品的颜色与尺寸规格";
        option.append(name, description);
        option.addEventListener("pointerdown", (event) => event.preventDefault());
        option.addEventListener("click", () => choose(index));
        panel!.append(option);
      });
      if (!suggestions.length || partial) {
        const notice = document.createElement("div"); notice.className = "goods-suggestion-note";
        notice.textContent = !suggestions.length ? "暂无匹配建议，可继续输入或直接查询。" : "建议来自已同步商品，主电脑在线时可查询完整数据。";
        panel.append(notice);
      }
      document.body.append(panel); position();
      input.setAttribute("aria-expanded", "true"); input.setAttribute("aria-controls", panelId);
    }
    async function run() {
      window.clearTimeout(timer); timer = 0;
      const value = input.value.trim();
      if (!value || composing || !input.isConnected) { close(); return; }
      request?.abort();
      request = new AbortController();
      const current = ++sequence;
      try {
        const result = await search(value, request.signal);
        if (current !== sequence || !input.isConnected || document.activeElement !== input || input.value.trim() !== value) return;
        show(result.rows, result.partial === true);
      } catch (_error) {
        if (current === sequence) close();
      }
    }
    input.addEventListener("input", () => {
      const category = form.querySelector<HTMLInputElement>('[name="categoryIds"]');
      if (category) category.value = "";
      delete form.dataset.selectedGoods;
      form.querySelector(".catalog-selection")?.remove();
      close();
      if (!composing && input.value.trim()) timer = window.setTimeout(run, 250);
    }, { signal });
    input.addEventListener("compositionstart", () => { composing = true; close(); }, { signal });
    input.addEventListener("compositionend", () => { composing = false; timer = window.setTimeout(run, 250); }, { signal });
    input.addEventListener("keydown", (event) => {
      if (composing || event.isComposing) return;
      if (event.key === "ArrowDown") { event.preventDefault(); if (panel) select(active + 1); else void run(); }
      else if (event.key === "ArrowUp" && panel) { event.preventDefault(); select(active - 1); }
      else if (event.key === "Enter" && panel && active >= 0) { event.preventDefault(); choose(active); }
      else if (event.key === "Escape" && panel) { event.preventDefault(); close(); }
      else if (event.key === "Tab") close();
    }, { signal });
    input.addEventListener("blur", () => queueMicrotask(() => { if (document.activeElement !== input) close(); }), { signal });
    form.addEventListener("submit", close, { signal });
    document.addEventListener("pointerdown", (event) => { if (event.target !== input && !panel?.contains(event.target as Node)) close(); }, { signal });
    window.addEventListener("resize", position, { signal });
    document.addEventListener("scroll", position, { capture: true, passive: true, signal });
    const prior = disposeActive;
    disposeActive = () => { prior(); close(); };
  });
  return () => { lifetime.abort(); disposeActive(); };
}
