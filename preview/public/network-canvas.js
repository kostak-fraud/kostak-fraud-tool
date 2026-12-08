const networkPalette = {
  CUSTOMER: ["#60aaff", "C"], WALLET: ["#39c9c0", "W"], MERCHANT: ["#c6a0ff", "M"],
  CARD: ["#6cdab5", "CC"], DEVICE: ["#a0b6cc", "D"], IP_ADDRESS: ["#74bfdf", "IP"],
  IBAN: ["#b1c879", "IB"], BANK_ACCOUNT: ["#ddb275", "BA"], TRANSACTION: ["#9c9bff", "TX"]
};

class KostakNetworkCanvas {
  constructor(canvas, onSelect) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onSelect = onSelect;
    this.positions = new Map();
    this.nodes = new Map();
    this.edges = [];
    this.root = null;
    this.selection = null;
    this.highlight = new Set();
    this.cycles = new Set();
    this.scale = 1;
    this.offset = { x: 0, y: 0 };
    this.width = 0;
    this.height = 0;
    this.pointer = null;
    this.resize = new ResizeObserver(() => this.measure());
    this.resize.observe(canvas);
    canvas.addEventListener("pointerdown", event => this.pointerDown(event));
    canvas.addEventListener("pointermove", event => this.pointerMove(event));
    canvas.addEventListener("pointerup", event => this.pointerUp(event));
    canvas.addEventListener("pointercancel", () => { this.pointer = null; canvas.classList.remove("dragging"); });
    canvas.addEventListener("wheel", event => {
      event.preventDefault();
      this.zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15, this.localPoint(event));
    }, { passive: false });
  }

  measure() {
    const { width, height } = this.canvas.getBoundingClientRect();
    if (!width || !height) return;
    const first = !this.width;
    this.offset.x += (width - this.width) / 2;
    this.offset.y += (height - this.height) / 2;
    this.width = width;
    this.height = height;
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(width * this.dpr);
    this.canvas.height = Math.round(height * this.dpr);
    if (first) this.fit();
    else this.draw();
  }

  setGraph(nodes, edges, root, { highlight = [], cycles = [], fit = false, communities = false } = {}) {
    const oldRoot = this.root;
    this.root = root;
    this.nodes = new Map(nodes.map(node => [node.id, node]));
    this.highlight = new Set(highlight);
    this.cycles = new Set(cycles);
    this.communityMode = communities;
    const group = new Map();
    this.edges = edges.map(edge => {
      const pair = [edge.source, edge.target].sort();
      const key = JSON.stringify(pair);
      const count = group.get(key) || 0;
      group.set(key, count + 1);
      const offset = count % 2 ? 1 + Math.floor(count / 2) : -Math.floor(count / 2);
      return { ...edge, offset: edge.source === pair[0] ? offset : -offset };
    });
    this.layout();
    if (fit || oldRoot !== root) this.fit();
    else this.draw();
  }

  layout() {
    this.positions = new Map();
    const buckets = new Map();
    for (const node of this.nodes.values()) {
      const depth = node.id === this.root ? 0 : Math.max(1, node.depth ?? 2);
      if (!buckets.has(depth)) buckets.set(depth, []);
      buckets.get(depth).push(node);
    }
    for (const [depth, nodes] of buckets) {
      const radius = depth ? Math.max(82 * depth, nodes.length * 10.5) : 0;
      nodes.sort((a, b) => a.type.localeCompare(b.type) || (a.communityId || "").localeCompare(b.communityId || "") || a.id.localeCompare(b.id));
      nodes.forEach((node, index) => {
        const angle = 2 * Math.PI * index / nodes.length + depth * .45;
        this.positions.set(node.id, { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius });
      });
    }
    const nodes = [...this.positions];
    for (let iteration = 0; iteration < 36; iteration++) {
      for (let left = 0; left < nodes.length; left++) {
        const [aId, a] = nodes[left];
        for (let right = left + 1; right < nodes.length; right++) {
          const [bId, b] = nodes[right];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const distance = Math.max(1, Math.hypot(dx, dy));
          if (distance > 68) continue;
          const step = (68 - distance) * .055 / distance;
          if (aId !== this.root) { a.x -= dx * step; a.y -= dy * step; }
          if (bId !== this.root) { b.x += dx * step; b.y += dy * step; }
        }
      }
      for (const edge of this.edges) {
        const a = this.positions.get(edge.source);
        const b = this.positions.get(edge.target);
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const distance = Math.max(1, Math.hypot(dx, dy));
        const step = Math.min(.035, Math.max(0, distance - 105) * .012 / distance);
        if (edge.source !== this.root) { a.x += dx * step; a.y += dy * step; }
        if (edge.target !== this.root) { b.x -= dx * step; b.y -= dy * step; }
      }
    }
  }

  fit() {
    if (!this.width) return;
    const points = this.positions.size ? [...this.positions.values()] : [{ x: 0, y: 0 }];
    const x = points.map(point => point.x);
    const y = points.map(point => point.y);
    const left = Math.min(...x);
    const right = Math.max(...x);
    const top = Math.min(...y);
    const bottom = Math.max(...y);
    this.scale = Math.max(.12, Math.min(1.2, (this.width - 100) / Math.max(140, right - left), (this.height - 80) / Math.max(110, bottom - top)));
    this.offset = { x: (this.width - (left + right) * this.scale) / 2, y: (this.height - (top + bottom) * this.scale) / 2 };
    this.draw();
  }

  zoom(factor, point = { x: this.width / 2, y: this.height / 2 }) {
    const scale = Math.max(.12, Math.min(4, this.scale * factor));
    const ratio = scale / this.scale;
    this.offset.x = point.x - (point.x - this.offset.x) * ratio;
    this.offset.y = point.y - (point.y - this.offset.y) * ratio;
    this.scale = scale;
    this.draw();
  }

  localPoint(event) {
    const bounds = this.canvas.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  pointerDown(event) {
    if (event.button !== 0) return;
    const point = this.localPoint(event);
    this.pointer = { point, origin: point, moved: false };
    this.canvas.setPointerCapture(event.pointerId);
  }

  pointerMove(event) {
    if (!this.pointer) return;
    const point = this.localPoint(event);
    const { origin } = this.pointer;
    if (!this.pointer.moved && Math.hypot(point.x - origin.x, point.y - origin.y) < 4) return;
    this.pointer.moved = true;
    this.offset.x += point.x - this.pointer.point.x;
    this.offset.y += point.y - this.pointer.point.y;
    this.pointer.point = point;
    this.canvas.classList.add("dragging");
    this.draw();
  }

  pointerUp(event) {
    const pointer = this.pointer;
    this.pointer = null;
    this.canvas.classList.remove("dragging");
    if (!pointer || pointer.moved) return;
    const point = this.localPoint(event);
    let nearest = null;
    let distance = 17;
    for (const node of this.nodes.values()) {
      const center = this.screen(node.id);
      const gap = Math.hypot(point.x - center.x, point.y - center.y);
      if (gap > distance) continue;
      distance = gap;
      nearest = node.id;
    }
    if (nearest) { this.onSelect("node", nearest); return; }
    distance = 7;
    for (const edge of this.edges) {
      const coordinates = this.line(edge);
      if (!coordinates) continue;
      const { x1, y1, x2, y2 } = coordinates;
      const length = (x2 - x1) ** 2 + (y2 - y1) ** 2;
      const factor = Math.min(1, Math.max(0, ((point.x - x1) * (x2 - x1) + (point.y - y1) * (y2 - y1)) / length));
      const gap = Math.hypot(point.x - x1 - factor * (x2 - x1), point.y - y1 - factor * (y2 - y1));
      if (gap > distance) continue;
      distance = gap;
      nearest = edge.id;
    }
    if (nearest) this.onSelect("edge", nearest);
  }

  screen(id) {
    const point = this.positions.get(id);
    return point && { x: this.offset.x + point.x * this.scale, y: this.offset.y + point.y * this.scale };
  }

  line(edge) {
    const start = this.screen(edge.source);
    const end = this.screen(edge.target);
    if (!start || !end) return null;
    const length = Math.hypot(end.x - start.x, end.y - start.y);
    if (length < 24) return null;
    const dx = (end.x - start.x) / length;
    const dy = (end.y - start.y) / length;
    const offset = edge.offset * 5;
    return { x1: start.x + dx * 11 - dy * offset, y1: start.y + dy * 11 + dx * offset, x2: end.x - dx * 12 - dy * offset, y2: end.y - dy * 12 + dx * offset, dx, dy };
  }

  select(selection) { this.selection = selection; this.draw(); }

  draw() {
    if (!this.ctx || !this.width) return;
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    for (const edge of this.edges) {
      const line = this.line(edge);
      if (!line) continue;
      const selected = this.selection?.kind === "edge" && this.selection.id === edge.id;
      const color = selected ? "#e8f6ff" : this.highlight.has(edge.id) ? "#5ee4ff" : this.cycles.has(edge.id) ? "#e595ff" : edge.riskContribution ? "#e4a657" : "#536985";
      const { x1, y1, x2, y2, dx, dy } = line;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.globalAlpha = color === "#536985" ? .58 : .94;
      ctx.lineWidth = selected ? 2.8 : this.highlight.has(edge.id) || this.cycles.has(edge.id) ? 2.4 : 1.2;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - dx * 6 + dy * 2.7, y2 - dy * 6 - dx * 2.7);
      ctx.lineTo(x2 - dx * 6 - dy * 2.7, y2 - dy * 6 + dx * 2.7);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    const showLabels = this.nodes.size < 30 || this.scale >= 1.4;
    for (const node of this.nodes.values()) {
      const { x, y } = this.screen(node.id);
      const [color, abbr] = networkPalette[node.type] || ["#bac9d8", "?"];
      const state = node.state === "CONFIRMED_FRAUD" ? "#ff6885" : node.state === "SUSPICIOUS" ? "#f6bd74" : color;
      const selected = this.selection?.kind === "node" && this.selection.id === node.id;
      const root = this.root === node.id;
      if (this.communityMode && node.communityId) {
        let hue = 0;
        for (const char of node.communityId) hue = (hue * 33 + char.charCodeAt(0)) % 360;
        ctx.fillStyle = `hsla(${hue}, 80%, 58%, .22)`;
        ctx.beginPath();
        ctx.arc(x, y, 16, 0, 2 * Math.PI);
        ctx.fill();
      }
      if (selected || root) {
        ctx.strokeStyle = selected ? "#ebf8ff" : "#8dc9fc";
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.arc(x, y, 14, 0, 2 * Math.PI);
        ctx.stroke();
      }
      ctx.fillStyle = "#121e2b";
      ctx.strokeStyle = state;
      ctx.lineWidth = node.state === "NORMAL" ? 1.25 : 2.1;
      ctx.beginPath();
      ctx.arc(x, y, 10, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.font = "bold 8px monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(abbr, x, y);
      const commonLabel = showLabels && (node.type !== "TRANSACTION" || this.nodes.size <= 12 || this.scale >= 1.4);
      if (commonLabel || selected || root || node.state === "CONFIRMED_FRAUD") {
        ctx.font = "11px system-ui, sans-serif";
        ctx.fillStyle = "#d1dfed";
        const text = node.displayName.length > 27 ? `${node.displayName.slice(0, 25)}…` : node.displayName;
        ctx.strokeStyle = "#0c131c";
        ctx.lineWidth = 3;
        ctx.strokeText(text, x, y + 20);
        ctx.fillText(text, x, y + 20);
      }
    }
  }
}
