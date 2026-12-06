/* Selected Lucide icons, ISC license. */
(() => {
  const icons = {
    "layout-dashboard": [["rect",{x:3,y:3,width:7,height:9,rx:1}],["rect",{x:14,y:3,width:7,height:5,rx:1}],["rect",{x:14,y:12,width:7,height:9,rx:1}],["rect",{x:3,y:16,width:7,height:5,rx:1}]],
    "key-round": [["path",{d:"m21 2-2 2"}],["circle",{cx:8,cy:15,r:5}],["path",{d:"m12 11 5-5"}],["path",{d:"m15 6 3 3"}]],
    users: [["path",{d:"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"}],["circle",{cx:9,cy:7,r:4}],["path",{d:"M22 21v-2a4 4 0 0 0-3-3.87"}],["path",{d:"M16 3.13a4 4 0 0 1 0 7.75"}]],
    "monitor-smartphone": [["rect",{width:14,height:10,x:1,y:3,rx:2}],["path",{d:"M5 21h4"}],["path",{d:"M7 13v8"}],["rect",{width:8,height:14,x:15,y:7,rx:2}],["path",{d:"M18 11h2"}]],
    "database-backup": [["ellipse",{cx:12,cy:5,rx:9,ry:3}],["path",{d:"M3 5v7c0 1.66 4.03 3 9 3 .94 0 1.85-.05 2.68-.14"}],["path",{d:"M3 12v7c0 1.66 4.03 3 9 3 1.21 0 2.36-.08 3.38-.24"}],["path",{d:"M16 19h6"}],["path",{d:"m19 16 3 3-3 3"}]],
    "package-check": [["path",{d:"m16 16 2 2 4-4"}],["path",{d:"M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2-1.14"}],["polyline",{points:"3.29 7 12 12 20.71 7"}],["line",{x1:12,y1:22,x2:12,y2:12}]],
    "scroll-text": [["path",{d:"M8 21h12a2 2 0 0 0 2-2v-2H10v2a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v3h4"}],["path",{d:"M19 17V5a2 2 0 0 0-2-2H4"}],["path",{d:"M15 8h-5"}],["path",{d:"M15 12h-5"}]],
    activity: [["path",{d:"M22 12h-4l-3 9L9 3l-3 9H2"}]],
    "shield-check": [["path",{d:"M20 13c0 5-3.5 7.5-8 9-4.5-1.5-8-4-8-9V5l8-3 8 3v8Z"}],["path",{d:"m9 12 2 2 4-4"}]],
    menu: [["line",{x1:4,x2:20,y1:6,y2:6}],["line",{x1:4,x2:20,y1:12,y2:12}],["line",{x1:4,x2:20,y1:18,y2:18}]],
    "refresh-cw": [["path",{d:"M21 12a9 9 0 0 0-15-6.7L3 8"}],["path",{d:"M3 3v5h5"}],["path",{d:"M3 12a9 9 0 0 0 15 6.7L21 16"}],["path",{d:"M16 16h5v5"}]],
    "user-round": [["circle",{cx:12,cy:8,r:5}],["path",{d:"M20 21a8 8 0 0 0-16 0"}]],
    plus: [["path",{d:"M5 12h14"}],["path",{d:"M12 5v14"}]],
    search: [["circle",{cx:11,cy:11,r:8}],["path",{d:"m21 21-4.3-4.3"}]],
    copy: [["rect",{width:14,height:14,x:8,y:8,rx:2,ry:2}],["path",{d:"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"}]],
    download: [["path",{d:"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"}],["polyline",{points:"7 10 12 15 17 10"}],["line",{x1:12,y1:15,x2:12,y2:3}]],
    "chevron-left": [["path",{d:"m15 18-6-6 6-6"}]],
    "chevron-right": [["path",{d:"m9 18 6-6-6-6"}]],
    "chevron-down": [["path",{d:"m6 9 6 6 6-6"}]],
    x: [["path",{d:"M18 6 6 18"}],["path",{d:"m6 6 12 12"}]],
    check: [["path",{d:"m20 6-11 11-5-5"}]],
    "alert-triangle": [["path",{d:"m21.73 18-8-14a2 2 0 0 0-3.46 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"}],["path",{d:"M12 9v4"}],["path",{d:"M12 17h.01"}]],
    "circle-check": [["circle",{cx:12,cy:12,r:10}],["path",{d:"m9 12 2 2 4-4"}]],
    "circle-x": [["circle",{cx:12,cy:12,r:10}],["path",{d:"m15 9-6 6"}],["path",{d:"m9 9 6 6"}]],
    "circle-pause": [["circle",{cx:12,cy:12,r:10}],["line",{x1:10,x2:10,y1:15,y2:9}],["line",{x1:14,x2:14,y1:15,y2:9}]],
    "hard-drive": [["line",{x1:22,x2:2,y1:12,y2:12}],["path",{d:"M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z"}],["line",{x1:6,x2:6.01,y1:16,y2:16}],["line",{x1:10,x2:10.01,y1:16,y2:16}]],
    clock: [["circle",{cx:12,cy:12,r:10}],["polyline",{points:"12 6 12 12 16 14"}]],
    "cloud-check": [["path",{d:"m17 15-5.5 5.5L9 18"}],["path",{d:"M5 17.74A7 7 0 1 1 15.71 9h1.79a4.5 4.5 0 0 1 1.5 8.74"}]],
    "file-key": [["path",{d:"M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"}],["polyline",{points:"14 2 14 8 20 8"}],["circle",{cx:10,cy:15,r:2}],["path",{d:"m12 15 3 0"}],["path",{d:"m14 15 0 2"}]],
    ban: [["circle",{cx:12,cy:12,r:10}],["path",{d:"m4.9 4.9 14.2 14.2"}]],
    "sliders-horizontal": [["line",{x1:21,x2:14,y1:4,y2:4}],["line",{x1:10,x2:3,y1:4,y2:4}],["line",{x1:21,x2:12,y1:12,y2:12}],["line",{x1:8,x2:3,y1:12,y2:12}],["line",{x1:21,x2:16,y1:20,y2:20}],["line",{x1:12,x2:3,y1:20,y2:20}],["line",{x1:14,x2:14,y1:2,y2:6}],["line",{x1:8,x2:8,y1:10,y2:14}],["line",{x1:16,x2:16,y1:18,y2:22}]],
    "external-link": [["path",{d:"M15 3h6v6"}],["path",{d:"M10 14 21 3"}],["path",{d:"M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"}]],
    server: [["rect",{width:20,height:8,x:2,y:2,rx:2,ry:2}],["rect",{width:20,height:8,x:2,y:14,rx:2,ry:2}],["line",{x1:6,x2:6.01,y1:6,y2:6}],["line",{x1:6,x2:6.01,y1:18,y2:18}]],
    loader: [["path",{d:"M21 12a9 9 0 1 1-6.2-8.56"}]],
    inbox: [["polyline",{points:"22 12 16 12 14 15 10 15 8 12 2 12"}],["path",{d:"M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"}]],
    "ellipsis-vertical": [["circle",{cx:12,cy:12,r:1}],["circle",{cx:12,cy:5,r:1}],["circle",{cx:12,cy:19,r:1}]]
  };
  function create(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2"); svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true"); svg.classList.add("ui-icon");
    (icons[name] || []).forEach(([tag, attrs]) => { const node = document.createElementNS("http://www.w3.org/2000/svg", tag); Object.entries(attrs).forEach(([key,value]) => node.setAttribute(key, value)); svg.append(node); });
    return svg;
  }
  function hydrate(root = document) { root.querySelectorAll("[data-icon]").forEach((node) => { node.replaceChildren(create(node.dataset.icon)); }); }
  window.SellerIcons = Object.freeze({ create, hydrate });
  document.addEventListener("DOMContentLoaded", () => hydrate());
})();
