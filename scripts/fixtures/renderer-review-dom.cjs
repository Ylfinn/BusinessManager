'use strict';
// Small structural DOM for invoking renderer handlers in a VM. These tests
// verify state/payload behavior, not browser layout or rendering fidelity.
module.exports = function reviewDom() {
  const document = {}, nodes = [];
  const dataKey = key => key.slice(5).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.attributes = {};
      if (this.tagName === 'SELECT') this.options = [];
      this.className = ''; this.value = ''; this.type = ''; this.id = ''; this._html = '';
      this.handlers = {}; this.style = { setProperty(key, value) { this[key] = value; } };
      this.classList = {
        contains: name => this.className.split(/\s+/).includes(name),
        add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(' '); },
        remove: (...names) => { this.className = this.className.split(/\s+/).filter(name => !names.includes(name)).join(' '); },
        toggle: (name, force) => { const next = force ?? !this.classList.contains(name); this.classList[next ? 'add' : 'remove'](name); return next; }
      };
      nodes.push(this);
    }
    get parentNode() { return this.parent; }
    get parentElement() { return this.parent; }
    get childNodes() { return this.children; }
    get childElementCount() { return this.children.length; }
    get lastChild() { return this.children.at(-1); }
    get isConnected() { return this === document.body || Boolean(this.parent?.isConnected); }
    set innerHTML(value) { for (const child of this.children) child.parent = null; this.children = []; this._html = String(value); }
    get innerHTML() { return this._html; }
    appendChild(child) { if (typeof child === 'string') child = document.createTextNode(child); child.parent = this; this.children.push(child); return child; }
    append(...children) { children.forEach(child => this.appendChild(child)); }
    prepend(...children) { const prior = this.children; this.children = []; this.append(...children, ...prior); }
    replaceChildren(...children) { this.innerHTML = ''; this.append(...children); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; }
    before(...children) {
      if (!this.parent) return;
      const parent = this.parent, index = parent.children.indexOf(this);
      for (const child of children) child.parent = parent;
      parent.children.splice(index, 0, ...children);
    }
    after(...children) {
      if (!this.parent) return;
      const parent = this.parent, index = parent.children.indexOf(this);
      for (const child of children) child.parent = parent;
      parent.children.splice(index + 1, 0, ...children);
    }
    replaceWith(child) { this.before(child); this.remove(); }
    setAttribute(key, value) {
      this.attributes[key] = String(value);
      if (key.startsWith('data-')) this.dataset[dataKey(key)] = String(value);
      else if (['id', 'class', 'type'].includes(key)) this[key === 'class' ? 'className' : key] = String(value);
    }
    getAttribute(key) { return key.startsWith('data-') ? this.dataset[dataKey(key)] : this.attributes[key]; }
    removeAttribute(key) { delete this.attributes[key]; if (key.startsWith('data-')) delete this.dataset[dataKey(key)]; }
    matches(selector) {
      return selector.split(',').some(raw => {
        let part = raw.trim();
        const negations = [...part.matchAll(/:not\(([^)]+)\)/g)];
        if (negations.some(([, rule]) => this.matches(rule))) return false;
        part = part.replace(/:not\([^)]+\)/g, '');
        if (part.includes(':checked') && !this.checked) return false;
        part = part.replace(':checked', '');
        const tag = part.match(/^[a-z][a-z0-9-]*/i)?.[0];
        if (tag && this.tagName !== tag.toUpperCase()) return false;
        const id = part.match(/#([\w-]+)/)?.[1]; if (id && this.id !== id) return false;
        if ([...part.matchAll(/\.([\w-]+)/g)].some(([, name]) => !this.classList.contains(name))) return false;
        for (const [, key, quote, value] of part.matchAll(/\[([\w-]+)(?:=(['"]?)([^\]'" ]+)\2)?\]/g)) {
          const actual = key.startsWith('data-') ? this.dataset[dataKey(key)] : key === 'class' ? this.className : this[key] ?? this.attributes[key];
          if (value === undefined ? actual === undefined || actual === false : String(actual) !== value) return false;
        }
        return true;
      });
    }
    querySelectorAll(selector) {
      const result = [];
      const visit = parent => { for (const child of parent.children) { if (child.matches?.(selector)) result.push(child); visit(child); } };
      visit(this); return result;
    }
    querySelector(selector) {
      const found = this.querySelectorAll(selector)[0];
      if (found) return found;
      // Template placeholders are materialized only when requested; handler
      // tests never rely on this representation for visual assertions.
      if (!this._html) return null;
      const leaf = selector.trim().split(/\s+(?![^\[]*\])/).at(-1);
      const role = leaf.match(/\[data-role=['"]?([^'"\]]+)/)?.[1];
      const templateTag = role && this._html.match(new RegExp(`<([a-z][a-z0-9-]*)\\b(?=[^>]*data-role=['"]${role}['"])[^>]*>`, 'i'))?.[1];
      const tag = templateTag || leaf.match(/^[a-z][a-z0-9-]*/i)?.[0] || 'div';
      const node = new Element(tag), id = leaf.match(/#([\w-]+)/)?.[1];
      if (id) node.id = id;
      node.className = [...leaf.matchAll(/\.([\w-]+)/g)].map(match => match[1]).join(' ');
      for (const [, key, quote, value] of leaf.matchAll(/\[([\w-]+)(?:=(['"]?)([^\]'" ]+)\2)?\]/g)) node.setAttribute(key, value ?? '');
      return this.appendChild(node);
    }
    closest(selector) { for (let node = this; node; node = node.parent) if (node.matches?.(selector)) return node; return null; }
    contains(child) { for (let node = child; node; node = node.parent) if (node === this) return true; return false; }
    addEventListener(name, handler) { (this.handlers[name] ||= []).push(handler); }
    removeEventListener(name, handler) { this.handlers[name] = (this.handlers[name] || []).filter(value => value !== handler); }
    dispatchEvent(event) { for (const handler of this.handlers[event.type] || []) handler(event); this['on' + event.type]?.(event); }
    focus() { document.activeElement = this; }
    setCustomValidity(value) { this.validationMessage = value; }
  }
  document.createElement = tag => new Element(tag);
  document.createTextNode = value => { const node = new Element('#text'); node.textContent = String(value); return node; };
  document.body = new Element('body'); document.activeElement = document.body;
  document.querySelector = selector => document.body.querySelectorAll(selector)[0] || null;
  document.querySelectorAll = selector => document.body.querySelectorAll(selector);
  document.getElementById = id => document.querySelector('#' + id);
  document.contains = node => document.body.contains(node);
  return { document, Element, nodes };
};
