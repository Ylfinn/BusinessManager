'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
class Element {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.className = ''; this.dataset = {}; this.style = {}; this.events = [];
    this.classList = { contains: value => this.className.split(/\s+/).includes(value), add: value => { if (!this.classList.contains(value)) this.className += ' ' + value; },
      remove: value => { this.className = this.className.split(/\s+/).filter(item => item !== value).join(' '); },
      toggle: (value, enabled) => { if (enabled ?? !this.classList.contains(value)) this.classList.add(value); else this.classList.remove(value); } };
  }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); return node; }
  set innerHTML(value) {
    this.html = value; this.children = [];
    for (const match of value.matchAll(/<span class="([^"]*)"[^>]*>([^<]*)<\/span>/g)) { const child = new Element('span'); child.className = match[1]; child.textContent = match[2]; this.children.push(child); }
  }
  get innerHTML() { return this.html || ''; }
  querySelector(selector) {
    const match = node => selector.startsWith('.') ? node.classList.contains(selector.slice(1)) : node.tagName === selector;
    for (const child of this.children) { if (match(child)) return child; const found = child.querySelector(selector); if (found) return found; }
    return null;
  }
  dispatchEvent(event) { this.events.push(event.type); }
}
const calendars = [], state = { filters: { history: { start: '2026-08-01', end: '2026-08-31' } }, filterDrafts: { history: { start: '2026-08-01', end: '2026-08-31' } } };
const context = { state, Event, document: { createElement: tag => new Element(tag), activeElement: { blur() {} } },
  dom: { filters: { querySelectorAll: () => [] } }, text: value => String(value ?? ''), pad2: value => String(value).padStart(2, '0'), nowDateTime: () => '2026-10-15 12:00:00',
  defaultFilterValue: () => '', positionAnchoredPopover() {}, closeAllDatePickers() {}, closeCategoryCascaders() {}, resetTablePagination() {},
  renderTableAndStats() {}, sanitizedFiltersForModule: (_mod, filters) => ({ ...filters }),
  calendarMonth(_date, _nav, onSelect) { calendars.push(onSelect); return new Element('div'); }, calendarNavButton: () => new Element('button') };
vm.createContext(context);
for (const name of ['firstDayOfMonth', 'addMonths', 'parseDateOnly', 'dateRangePicker', 'monthPickerYear', 'monthPicker', 'syncFilterDraftsFromDom', 'applyFilters']) {
  const match = source.match(new RegExp('function ' + name + '\\([^]*?\\n\\}')); assert(match, name); vm.runInContext(match[0], context);
}

const mod = { id: 'history' }, range = context.dateRangePicker(mod, 'start', 'end');
calendars[0]('2026-09-05');
assert.equal(state.filterDrafts.history.end, '');
assert.equal(range.querySelector('.date-range-end').textContent, '结束日期', 'A new range must show its cleared end, not the previously applied end');
context.applyFilters(mod);
assert.equal(state.filters.history.start, '2026-09-05'); assert.equal(state.filters.history.end, '');
calendars.at(-1)('2026-09-20');
assert.equal(range.querySelector('.date-range-end').textContent, '2026-09-20');
context.applyFilters(mod); assert.equal(state.filters.history.end, '2026-09-20');

const draft = {}, month = context.monthPicker({ id: 'ending-rule' }, 'endPeriod', { draft, value: '2026-08', clearable: true, placeholder: '选择月份' });
assert(month.querySelector('.month-picker-trigger').innerHTML.includes('2026年08月'));
month.querySelector('.month-picker-clear').onclick();
assert.equal(month.value, ''); assert.equal(month.__pickerInput.value, '');
assert(month.querySelector('.month-picker-trigger').innerHTML.includes('选择月份'), 'Clearing an existing month must change both visible text and submitted value');
month.value = '2026-09'; assert(month.querySelector('.month-picker-trigger').innerHTML.includes('2026年09月'));
month.value = ''; assert(month.querySelector('.month-picker-trigger').innerHTML.includes('选择月份'));
console.log('RENDERER_DATE_DRAFT_PASS (new range, apply semantics, month clear, programmatic clear, explicit month selection)');
