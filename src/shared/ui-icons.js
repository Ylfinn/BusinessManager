/* Selected Lucide icons, v1.26.0, ISC license. */
(function installBusinessUIIcons(global) {
  "use strict";

  const icons = Object.freeze({
    "monitor-cog": [
      ["path", { d: "M12 17v4" }], ["path", { d: "m14.305 7.53.923-.382" }],
      ["path", { d: "m15.228 4.852-.923-.383" }], ["path", { d: "m16.852 3.228-.383-.924" }],
      ["path", { d: "m16.852 8.772-.383.923" }], ["path", { d: "m19.148 3.228.383-.924" }],
      ["path", { d: "m19.53 9.696-.382-.924" }], ["path", { d: "m20.772 4.852.924-.383" }],
      ["path", { d: "m20.772 7.148.924.383" }], ["path", { d: "M22 13v2a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7" }],
      ["path", { d: "M8 21h8" }], ["circle", { cx: "18", cy: "6", r: "3" }]
    ],
    "settings-2": [["path", { d: "M14 17H5" }], ["path", { d: "M19 7h-9" }], ["circle", { cx: "17", cy: "17", r: "3" }], ["circle", { cx: "7", cy: "7", r: "3" }]],
    ellipsis: [["circle", { cx: "12", cy: "12", r: "1" }], ["circle", { cx: "19", cy: "12", r: "1" }], ["circle", { cx: "5", cy: "12", r: "1" }]],
    sparkles: [["path", { d: "M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z" }], ["path", { d: "M20 2v4" }], ["path", { d: "M22 4h-4" }], ["circle", { cx: "4", cy: "20", r: "2" }]],
    copy: [["rect", { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" }], ["path", { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" }]],
    check: [["path", { d: "M20 6 9 17l-5-5" }]],
    "chevron-down": [["path", { d: "m6 9 6 6 6-6" }]],
    "arrow-left": [["path", { d: "m12 19-7-7 7-7" }], ["path", { d: "M19 12H5" }]]
  });

  function create(name, options = {}) {
    const definition = Object.hasOwn(icons, name) ? icons[name] : null;
    if (!definition) return document.createTextNode("");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", String(options.strokeWidth || 2));
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.classList.add("ui-lucide-icon");
    definition.forEach(([tag, attrs]) => {
      const child = document.createElementNS("http://www.w3.org/2000/svg", tag);
      Object.entries(attrs).forEach(([key, value]) => child.setAttribute(key, value));
      svg.appendChild(child);
    });
    return svg;
  }

  function label(iconName, value) {
    const fragment = document.createDocumentFragment();
    fragment.append(create(iconName));
    const span = document.createElement("span");
    span.textContent = String(value || "");
    fragment.append(span);
    return fragment;
  }

  global.BusinessUIIcons = Object.freeze({ create, label, names: Object.keys(icons) });
})(window);
