/* BookBud 动态人物关系图谱：离线本地 ECharts Graph（无任何外网 CDN 依赖）
 * 监听 cursorSeq 变化，平滑增减已解锁人物节点与有效关系边；点击节点回调展示人物档案卡。
 */
(function (global) {
  "use strict";

  var NODE_PALETTE = {
    warm: ["#3f6b52", "#2f6f6a", "#8a6d3b", "#5a6b8c", "#a05a3c", "#6d5a8c"],
    parchment: ["#6a5a2c", "#3e6b62", "#8a5a2e", "#5b5f7a", "#a45f36", "#6a4a6e"],
    ink: ["#7fb09a", "#7ab3ad", "#d8b25c", "#8fa8cc", "#e39472", "#b39ddb"],
  };

  function BookBudGraph(container, opts) {
    this.el = container;
    this.opts = opts || {};
    this.chart = null;
    this.entities = [];
    this.relations = [];
    this.events = [];
    this.cursorSeq = 0;
    this.selectedId = null;
    this.theme = "warm";
    this._init();
  }

  BookBudGraph.prototype._init = function () {
    if (!global.echarts || typeof global.echarts.init !== "function") {
      this.el.innerHTML = '<div style="padding:24px;font-size:12px;color:#999;text-align:center">ECharts 离线资源未加载（vendor/echarts.min.js）</div>';
      return;
    }
    try {
      this.chart = global.echarts.init(this.el, null, { renderer: "canvas" });
    } catch (error) {
      // 无 canvas 环境（如某些受限渲染器）也不白屏：降级为纯文本提示
      this.el.innerHTML = '<div style="padding:24px;font-size:12px;color:#999;text-align:center">图谱渲染器不可用</div>';
      this.chart = null;
      return;
    }
    var self = this;
    this.chart.on("click", function (params) {
      if (params && params.dataType === "node" && params.data && params.data.entityId) {
        self.selectedId = params.data.entityId;
        if (typeof self.opts.onSelect === "function") self.opts.onSelect(params.data.entityId);
        global.atlasView?.pick(params.data.entityId);
        if (!global.atlasView) self._applySelection();
      }
    });
    if (typeof global.ResizeObserver === "function") {
      this._ro = new global.ResizeObserver(function () { self.resize(); });
      this._ro.observe(this.el);
    }
    global.addEventListener("resize", function () { self.resize(); });
  };

  BookBudGraph.prototype.setTheme = function (theme) {
    this.theme = theme || "warm";
    this._render();
  };

  BookBudGraph.prototype.update = function (knowledge) {
    var data = knowledge || {};
    const reset = this.cursorSeq > data.cursorSeq || !data.entities?.length;
    if (reset) {
      this.chart?.clear?.();
      this.el.querySelectorAll?.(".at-merging").forEach(label => label.remove());
    }
    if (global.atlasView) data = global.atlasView.project(data);
    const merges = [];
    // Record only the names visible at the immediately preceding reading position.
    if (!reset && this.cursorSeq < data.cursorSeq && this.el.offsetWidth && this.chart?.getModel &&
        !global.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      const series = this.chart.getModel()?.getSeriesByIndex(0);
      this.entities.forEach((old,index) => {
        const target = data.entities.find(e => old.name !== e.name && e.aliases?.includes(old.name));
        const point = target && series?.getData().getItemLayout(index);
        if (point) merges.push({name:old.name, id:target.id, start:series.coordinateSystem.dataToPoint(point)});
      });
    }
    this.entities = Array.isArray(data.entities) ? data.entities : [];
    this.relations = Array.isArray(data.relations) ? data.relations : [];
    this.events = Array.isArray(data.events) ? data.events : [];
    this.cursorSeq = Number(data.cursorSeq) || 0;
    if (this.selectedId && !this.entities.some(function (e) { return e.id === this.selectedId; }, this)) this.selectedId = null;
    this._render();
    for (const {name,id,start} of merges) {
      const series = this.chart.getModel().getSeriesByIndex(0);
      const point = series.getData().getItemLayout(this.entities.findIndex(e => e.id === id));
      if (!point) continue;
      const end = series.coordinateSystem.dataToPoint(point);
      const label = document.createElement("span");
      label.className = "at-merging";
      label.textContent = name;
      this.el.appendChild(label);
      const frames = [start,end].map(([x,y],i) => ({
        transform:"translate("+x+"px,"+y+"px) translate(-50%,-50%) scale("+(i?0.45:1)+")",opacity:1-i
      }));
      label.animate(frames,{duration:750,easing:"ease-in-out"}).onfinish = () => label.remove();
    }
  };

  BookBudGraph.prototype._palette = function () {
    return NODE_PALETTE[this.theme] || NODE_PALETTE.warm;
  };

  BookBudGraph.prototype._render = function () {
    if (!this.chart) return;
    var palette = this._palette();
    var factionIndex = Object.create(null);
    var nodes = this.entities.map(function (e, i) {
      if (!(e.faction in factionIndex)) factionIndex[e.faction] = Object.keys(factionIndex).length;
      var color = palette[factionIndex[e.faction] % palette.length];
      var isSelected = e.id === this.selectedId;
      return {
        id: e.id,
        entityId: e.id,
        symbol: e.kind === "item" ? "diamond" : e.kind === "group" ? "roundRect" : "circle",
        name: e.name,
        value: e.firstAppearSeq,
        importance: e.importance,
        symbolSize: e.symbolSize || 32,
        itemStyle: {
          color: color,
          borderColor: isSelected ? "#f0b429" : "rgba(255,255,255,0.75)",
          borderWidth: isSelected ? 3 : 1.5,
          shadowBlur: isSelected ? 16 : 6,
          shadowColor: isSelected ? "rgba(240,180,41,0.65)" : "rgba(0,0,0,0.14)",
        },
        label: { show: true, fontSize: isSelected ? 14 : 12, fontFamily: "Microsoft YaHei", color: this._labelColor(), position: "bottom", distance: 4 },
        category: e.faction || "其他",
        firstAppearSeq: e.firstAppearSeq,
      };
    }, this);

    var edgeColors = { warm: "#c79a3a", tense: "#b05a4a", neutral: "#8a8272" };
    var links = this.relations.map(function (r) {
      return {
        id: JSON.stringify([r.source,r.target,!!r.directed]),
        symbol: ["none",r.directed ? "arrow" : "none"],
        source: r.source,
        target: r.target,
        value: r.label,
        lineStyle: {
          color: edgeColors[r.sentiment] || edgeColors.neutral,
          width: 1.5,
          curveness: 0.12,
          opacity: 0.75,
        },
      };
    });

    var option = {
      animation: !global.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
      backgroundColor: "transparent",
      animationDuration: 420,
      animationDurationUpdate: 420,
      tooltip: {
        trigger: "item",
        confine: true,
        formatter: function (params) {
          if (params.dataType === "node") {
            var ent = this._findEntity(params.data.entityId);
            if (!ent) return "";
            return "<b>" + escapeHtml(ent.name) + "</b>"
              + (ent.faction ? "<br>阵营：" + escapeHtml(ent.faction) : "")
              + "<br>首现 seq " + ent.firstAppearSeq
              + (ent.currentSummary ? "<br>" + escapeHtml(ent.currentSummary) : "");
          }
          if (params.dataType === "edge") return escapeHtml(params.data.value || "");
          return "";
        }.bind(this),
      },
      series: [{
        type: "graph",
        layout: "force",
        roam: true,
        draggable: true,
        scaleLimit: { min: 0.5, max: 2.2 },
        // 分帧计算，避免拖动时每次鼠标移动同步执行数百轮布局。
        force: { repulsion: 420, edgeLength: global.atlasView?.labels() ? [145, 215] : [80, 150], gravity: 0.12, friction: 0.3, layoutAnimation: true },
        emphasis: { focus: "adjacency", lineStyle: { width: 2.5 } },
        data: nodes,
        links: links,
        edgeSymbol: ["none", "none"],
        edgeSymbolSize: [0, 6],
        edgeLabel: {
          show: !!global.atlasView?.labels(), position: "middle", distance: 2,
          formatter: "{c}", fontSize: 11, silent: true,
          color: this._labelColor(), backgroundColor: this.theme === "ink" ? "#262a30" : "#faf6ed",
          padding: [2, 3], borderRadius: 3
        },
      }],
    };
    this.chart.setOption(option, false);
    this._enableCanvasPan();
    if (typeof this.opts.onChange === "function") {
      this.opts.onChange({ entities: this.entities, relations: this.relations, events: this.events, cursorSeq: this.cursorSeq });
    }
  };

  BookBudGraph.prototype._labelColor = function () {
    return this.theme === "ink" ? "#c9cdd2" : "#4a4335";
  };

  BookBudGraph.prototype._applySelection = function () {
    this._render();
  };

  BookBudGraph.prototype._findEntity = function (id) {
    for (var i = 0; i < this.entities.length; i += 1) if (this.entities[i].id === id) return this.entities[i];
    return null;
  };

  BookBudGraph.prototype.select = function (id) {
    this.selectedId = id || null;
    this._render();
  };

  // 本地 ECharts 默认只允许在节点包围框内起拖，每次重绘后都会重设检查器。
  BookBudGraph.prototype._enableCanvasPan = function () {
    const chart = this.chart;
    const series = chart.getModel?.()?.getSeriesByIndex(0);
    if (!series) return;
    const view = chart.getViewOfSeriesModel?.(series);
    view?._controller?.setPointerChecker?.((event, x, y) =>
      x >= 0 && y >= 0 && x < chart.getWidth() && y < chart.getHeight());
    // 力导向默认在松手后立即解锁，导致拖好的节点弹回。只固定实际移动过的节点。
    series.getData().eachItemGraphicEl((node, index) => {
      let moved = false;
      node.on("drag", () => { moved = true; });
      node.on("dragend", () => {
        if (moved) series.forceLayout?.setFixed(index);
        moved = false;
      });
    });
  };

  BookBudGraph.prototype.resize = function () {
    if (!this.chart || !this.el.clientWidth || !this.el.clientHeight) return;
    if (this.chart.getWidth() === this.el.clientWidth && this.chart.getHeight() === this.el.clientHeight) return;
    this.chart.resize();
    this._enableCanvasPan();
  };

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  global.BookBudGraph = BookBudGraph;
})(window);
