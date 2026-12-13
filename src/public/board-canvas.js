/**
 * Interactive 19x19 Go Board Canvas Component
 * Supports:
 * - Live Sparring against KataGo (ghost stone hover indicator in user's color, non-spoiler board view)
 * - Fox SGF Game Review (Ownership territory heatmap, LogicalGroup status rings, AI candidate bubbles)
 * - Spatial Grounding tools: Drag-box Region selector, Click Dragon selector, Trial Move placement
 * - Joseki corner viewport & numbered variation preview (VAR_k)
 */
(function () {
  const COLS = 'ABCDEFGHJKLMNOPQRST';
  const SIZE = 19;
  const HOSHI = [
    [3, 3], [9, 3], [15, 3],
    [3, 9], [9, 9], [15, 9],
    [3, 15], [9, 15], [15, 15]
  ];

  function xyToCoord(x, y) {
    if (x < 0 || x >= SIZE || y < 0 || y >= SIZE) return null;
    return `${COLS[x]}${SIZE - y}`;
  }

  function coordToXY(coord) {
    if (!coord || coord === 'PASS') return null;
    const m = /^([A-HJ-T])(1[0-9]|[1-9])$/.exec(String(coord).toUpperCase());
    if (!m) return null;
    return { x: COLS.indexOf(m[1]), y: SIZE - parseInt(m[2], 10) };
  }

  class GoBoardCanvas {
    constructor(canvasEl, options = {}) {
      this.canvas = canvasEl;
      this.ctx = canvasEl.getContext('2d');
      this.onPointClick = options.onPointClick || null;
      this.onRegionSelect = options.onRegionSelect || null;

      this.stones = { B: [], W: [] };
      this.lastMove = null;
      this.lastMoveWinrateDelta = null;
      this.candidates = [];
      this.rootWinrateBlack = 0.5;
      this.currentToPlay = 'B';
      this.ownership = null;
      this.showOwnership = false;
      this.showCandidates = true;
      this.showDragons = false;
      this.dragons = [];

      // Variation / Joseki numbered sequence: [{ color: 'B'|'W', coord: 'Q16', num: 1 }]
      this.overlaySequence = [];

      // Interaction modes: 'sparring' | 'navigate' | 'region' | 'group' | 'trial' | 'recall'
      this.interactionMode = 'sparring';
      this.userStoneColor = 'B';
      this.sparringWaiting = false;

      this.selectedRegion = [];
      this.selectedDragon = null;
      this.trialMove = null;
      this.trialSequence = [];
      this.activeBbox = null;

      this._dragStart = null;
      this._dragCurrent = null;
      this._hoverXY = null;

      this._bindEvents();
      this.render();
    }

    setState(patch) {
      Object.assign(this, patch);
      this.render();
    }

    /**
     * Simulate exact Go capture rules when overlaying a numbered variation/joseki sequence
     * on top of base `this.stones`, ensuring captured base stones AND captured earlier overlay
     * stones (e.g. throw-in / snapback / ko recapture) are cleanly removed from the board!
     */
    _computeEffectiveBoard() {
      const grid = new Array(SIZE * SIZE).fill(null);
      const numGrid = new Array(SIZE * SIZE).fill(null);

      for (const c of this.stones.B || []) {
        const xy = coordToXY(c);
        if (xy) grid[xy.y * SIZE + xy.x] = 'B';
      }
      for (const c of this.stones.W || []) {
        const xy = coordToXY(c);
        if (xy) grid[xy.y * SIZE + xy.x] = 'W';
      }

      const collectGroup = (startX, startY) => {
        const col = grid[startY * SIZE + startX];
        if (!col) return { stones: [], liberties: 0 };
        const visited = new Uint8Array(SIZE * SIZE);
        const libSeen = new Uint8Array(SIZE * SIZE);
        const stones = [];
        let liberties = 0;
        const stack = [[startX, startY]];
        visited[startY * SIZE + startX] = 1;

        while (stack.length > 0) {
          const [cx, cy] = stack.pop();
          stones.push([cx, cy]);
          const nbrs = [];
          if (cx > 0) nbrs.push([cx - 1, cy]);
          if (cx < SIZE - 1) nbrs.push([cx + 1, cy]);
          if (cy > 0) nbrs.push([cx, cy - 1]);
          if (cy < SIZE - 1) nbrs.push([cx, cy + 1]);
          for (const [nx, ny] of nbrs) {
            const nIdx = ny * SIZE + nx;
            const nc = grid[nIdx];
            if (nc === null) {
              if (!libSeen[nIdx]) {
                libSeen[nIdx] = 1;
                liberties++;
              }
            } else if (nc === col && !visited[nIdx]) {
              visited[nIdx] = 1;
              stack.push([nx, ny]);
            }
          }
        }
        return { stones, liberties };
      };

      for (const item of this.overlaySequence || []) {
        if (!item || !item.coord) continue;
        const xy = coordToXY(item.coord);
        if (!xy) continue;
        const idx = xy.y * SIZE + xy.x;
        const color = item.color;
        const opp = color === 'B' ? 'W' : 'B';

        grid[idx] = color;
        numGrid[idx] = item.num;

        // Remove any adjacent opponent groups reduced to 0 liberties
        const nbrs = [];
        if (xy.x > 0) nbrs.push([xy.x - 1, xy.y]);
        if (xy.x < SIZE - 1) nbrs.push([xy.x + 1, xy.y]);
        if (xy.y > 0) nbrs.push([xy.x, xy.y - 1]);
        if (xy.y < SIZE - 1) nbrs.push([xy.x, xy.y + 1]);

        for (const [nx, ny] of nbrs) {
          if (grid[ny * SIZE + nx] === opp) {
            const g = collectGroup(nx, ny);
            if (g.liberties === 0) {
              for (const [sx, sy] of g.stones) {
                grid[sy * SIZE + sx] = null;
                numGrid[sy * SIZE + sx] = null;
              }
            }
          }
        }

        // Defensive guard: remove self group if 0 liberties
        const selfG = collectGroup(xy.x, xy.y);
        if (selfG.liberties === 0) {
          for (const [sx, sy] of selfG.stones) {
            grid[sy * SIZE + sx] = null;
            numGrid[sy * SIZE + sx] = null;
          }
        }
      }

      return { grid, numGrid };
    }

    _getViewport() {
      if (!this.activeBbox) {
        return { minX: 0, minY: 0, maxX: SIZE - 1, maxY: SIZE - 1 };
      }
      const [bx1, by1, bx2, by2] = this.activeBbox;
      return {
        minX: Math.max(0, bx1),
        minY: Math.max(0, by1),
        maxX: Math.min(SIZE - 1, bx2),
        maxY: Math.min(SIZE - 1, by2)
      };
    }

    _computeLayout() {
      const dpr = window.devicePixelRatio || 1;
      const cssSize = Math.min(this.canvas.parentElement.clientWidth || 560, 600);
      if (this.canvas.width !== Math.round(cssSize * dpr)) {
        this.canvas.width = Math.round(cssSize * dpr);
        this.canvas.height = Math.round(cssSize * dpr);
        this.canvas.style.width = `${cssSize}px`;
        this.canvas.style.height = `${cssSize}px`;
      }
      const vp = this._getViewport();
      const colsSpan = Math.max(1, vp.maxX - vp.minX);
      const rowsSpan = Math.max(1, vp.maxY - vp.minY);
      const maxSpan = Math.max(colsSpan, rowsSpan);

      const pad = cssSize * 0.068;
      const cell = (cssSize - pad * 2) / Math.max(4, maxSpan);
      const offsetX = (cssSize - colsSpan * cell) / 2;
      const offsetY = (cssSize - rowsSpan * cell) / 2;

      return { dpr, cssSize, vp, cell, offsetX, offsetY };
    }

    _boardToPixel(x, y, layout) {
      return {
        px: layout.offsetX + (x - layout.vp.minX) * layout.cell,
        py: layout.offsetY + (y - layout.vp.minY) * layout.cell
      };
    }

    _pixelToBoard(px, py, layout) {
      const x = Math.round((px - layout.offsetX) / layout.cell + layout.vp.minX);
      const y = Math.round((py - layout.offsetY) / layout.cell + layout.vp.minY);
      if (x < layout.vp.minX || x > layout.vp.maxX || y < layout.vp.minY || y > layout.vp.maxY) {
        return null;
      }
      if (x < 0 || x >= SIZE || y < 0 || y >= SIZE) return null;
      return { x, y, coord: xyToCoord(x, y) };
    }

    _bindEvents() {
      const getMousePos = (e) => {
        const rect = this.canvas.getBoundingClientRect();
        return { x: e.clientX - rect.left, y: e.clientY - rect.top };
      };

      this.canvas.addEventListener('mousedown', (e) => {
        const pos = getMousePos(e);
        const layout = this._computeLayout();
        const pt = this._pixelToBoard(pos.x, pos.y, layout);
        if (this.interactionMode === 'region' && pt) {
          this._dragStart = pt;
          this._dragCurrent = pt;
          this.render();
        }
      });

      this.canvas.addEventListener('mousemove', (e) => {
        const pos = getMousePos(e);
        const layout = this._computeLayout();
        const pt = this._pixelToBoard(pos.x, pos.y, layout);
        this._hoverXY = pt;
        if (this.interactionMode === 'region' && this._dragStart && pt) {
          this._dragCurrent = pt;
        }
        this.render();
      });

      this.canvas.addEventListener('mouseleave', () => {
        this._hoverXY = null;
        this.render();
      });

      this.canvas.addEventListener('mouseup', (e) => {
        const pos = getMousePos(e);
        const layout = this._computeLayout();
        const pt = this._pixelToBoard(pos.x, pos.y, layout);

        if (this.interactionMode === 'region' && this._dragStart) {
          const endPt = pt || this._dragCurrent || this._dragStart;
          const x1 = Math.min(this._dragStart.x, endPt.x);
          const x2 = Math.max(this._dragStart.x, endPt.x);
          const y1 = Math.min(this._dragStart.y, endPt.y);
          const y2 = Math.max(this._dragStart.y, endPt.y);
          const points = [];
          for (let y = y1; y <= y2; y++) {
            for (let x = x1; x <= x2; x++) {
              points.push(xyToCoord(x, y));
            }
          }
          this._dragStart = null;
          this._dragCurrent = null;
          this.selectedRegion = points;
          this.render();
          if (this.onRegionSelect) this.onRegionSelect(points);
          return;
        }

        if (pt && this.onPointClick) {
          this.onPointClick(pt.coord, pt);
        }
      });

      window.addEventListener('resize', () => this.render());
    }

    render() {
      const layout = this._computeLayout();
      const { ctx } = this;
      const { dpr, cssSize, vp, cell } = layout;

      ctx.save();
      ctx.scale(dpr, dpr);

      // 1. Kaya wood background
      const grad = ctx.createLinearGradient(0, 0, cssSize, cssSize);
      grad.addColorStop(0, '#dcb36c');
      grad.addColorStop(0.5, '#d3a65a');
      grad.addColorStop(1, '#c59648');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, cssSize, cssSize);

      ctx.strokeStyle = 'rgba(110, 72, 20, 0.06)';
      ctx.lineWidth = 1;
      for (let g = 8; g < cssSize; g += 14) {
        ctx.beginPath();
        ctx.moveTo(g, 0);
        ctx.lineTo(g + 12, cssSize);
        ctx.stroke();
      }

      // 2. Grid lines
      ctx.strokeStyle = '#2b1d0e';
      ctx.lineWidth = 1.05;
      for (let x = vp.minX; x <= vp.maxX; x++) {
        const p1 = this._boardToPixel(x, vp.minY, layout);
        const p2 = this._boardToPixel(x, vp.maxY, layout);
        ctx.beginPath();
        ctx.moveTo(p1.px, p1.py);
        ctx.lineTo(p2.px, p2.py);
        ctx.stroke();
      }
      for (let y = vp.minY; y <= vp.maxY; y++) {
        const p1 = this._boardToPixel(vp.minX, y, layout);
        const p2 = this._boardToPixel(vp.maxX, y, layout);
        ctx.beginPath();
        ctx.moveTo(p1.px, p1.py);
        ctx.lineTo(p2.px, p2.py);
        ctx.stroke();
      }

      // 3. Hoshi star points
      ctx.fillStyle = '#231709';
      for (const [hx, hy] of HOSHI) {
        if (hx >= vp.minX && hx <= vp.maxX && hy >= vp.minY && hy <= vp.maxY) {
          const { px, py } = this._boardToPixel(hx, hy, layout);
          ctx.beginPath();
          ctx.arc(px, py, Math.max(2.6, cell * 0.11), 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // 4. Edge coordinates
      ctx.fillStyle = '#3b2813';
      ctx.font = `600 ${Math.max(10, Math.min(13, cell * 0.36))}px "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let x = vp.minX; x <= vp.maxX; x++) {
        const topP = this._boardToPixel(x, vp.minY, layout);
        const botP = this._boardToPixel(x, vp.maxY, layout);
        ctx.fillText(COLS[x], topP.px, Math.max(11, topP.py - cell * 0.62));
        ctx.fillText(COLS[x], botP.px, Math.min(cssSize - 11, botP.py + cell * 0.62));
      }
      for (let y = vp.minY; y <= vp.maxY; y++) {
        const leftP = this._boardToPixel(vp.minX, y, layout);
        const rightP = this._boardToPixel(vp.maxX, y, layout);
        const label = String(SIZE - y);
        ctx.fillText(label, Math.max(12, leftP.px - cell * 0.64), leftP.py);
        ctx.fillText(label, Math.min(cssSize - 12, rightP.px + cell * 0.64), rightP.py);
      }

      // 5. Ownership territory heatmap
      if (this.showOwnership && Array.isArray(this.ownership)) {
        for (let y = vp.minY; y <= vp.maxY; y++) {
          for (let x = vp.minX; x <= vp.maxX; x++) {
            const val = this.ownership[y * SIZE + x] || 0;
            if (Math.abs(val) < 0.18) continue;
            const { px, py } = this._boardToPixel(x, y, layout);
            const side = cell * 0.38 * Math.min(1, Math.abs(val));
            ctx.fillStyle = val > 0 ? 'rgba(15, 20, 28, 0.72)' : 'rgba(255, 255, 255, 0.82)';
            ctx.fillRect(px - side / 2, py - side / 2, side, side);
          }
        }
      }

      // 6. Selected region box
      const regionSet = new Set(this.selectedRegion || []);
      if (this._dragStart && this._dragCurrent) {
        const x1 = Math.min(this._dragStart.x, this._dragCurrent.x);
        const x2 = Math.max(this._dragStart.x, this._dragCurrent.x);
        const y1 = Math.min(this._dragStart.y, this._dragCurrent.y);
        const y2 = Math.max(this._dragStart.y, this._dragCurrent.y);
        for (let y = y1; y <= y2; y++) {
          for (let x = x1; x <= x2; x++) regionSet.add(xyToCoord(x, y));
        }
      }
      if (regionSet.size > 0) {
        ctx.fillStyle = 'rgba(37, 99, 235, 0.22)';
        for (const c of regionSet) {
          const xy = coordToXY(c);
          if (!xy) continue;
          const { px, py } = this._boardToPixel(xy.x, xy.y, layout);
          ctx.fillRect(px - cell * 0.46, py - cell * 0.46, cell * 0.92, cell * 0.92);
        }
      }

      // 7. Stones rendering helper (with full Go capture simulation across overlaySequence!)
      const stoneRadius = cell * 0.465;
      const { grid: effGrid, numGrid: effNumGrid } = this._computeEffectiveBoard();
      const overlayCoords = new Set();
      for (let i = 0; i < SIZE * SIZE; i++) {
        if (effNumGrid[i] !== null) {
          overlayCoords.add(xyToCoord(i % SIZE, Math.floor(i / SIZE)));
        }
      }

      const drawStone = (x, y, color, alpha = 1.0) => {
        if (x < vp.minX || x > vp.maxX || y < vp.minY || y > vp.maxY) return;
        const { px, py } = this._boardToPixel(x, y, layout);
        ctx.save();
        ctx.globalAlpha = alpha;

        ctx.beginPath();
        ctx.arc(px + cell * 0.04, py + cell * 0.05, stoneRadius, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
        ctx.fill();

        const sg = ctx.createRadialGradient(
          px - stoneRadius * 0.32,
          py - stoneRadius * 0.32,
          stoneRadius * 0.1,
          px,
          py,
          stoneRadius
        );
        if (color === 'B') {
          sg.addColorStop(0, '#555b66');
          sg.addColorStop(0.35, '#22252a');
          sg.addColorStop(1, '#0d0f12');
        } else {
          sg.addColorStop(0, '#ffffff');
          sg.addColorStop(0.7, '#eef0f3');
          sg.addColorStop(1, '#cfd4dc');
        }
        ctx.beginPath();
        ctx.arc(px, py, stoneRadius, 0, Math.PI * 2);
        ctx.fillStyle = sg;
        ctx.fill();
        if (color === 'W') {
          ctx.strokeStyle = 'rgba(0,0,0,0.22)';
          ctx.lineWidth = 0.8;
          ctx.stroke();
        }
        ctx.restore();
      };

      // Draw surviving base stones (captured stones are automatically omitted!)
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          const idx = y * SIZE + x;
          if (effGrid[idx] !== null && effNumGrid[idx] === null) {
            drawStone(x, y, effGrid[idx]);
          }
        }
      }

      // 8. Dragon status rings
      if (this.showDragons) {
        for (const d of this.dragons || []) {
          const ringColor =
            d.status === 'alive_strong'
              ? '#16a34a'
              : d.status === 'dead'
                ? '#dc2626'
                : '#f59e0b';
          ctx.strokeStyle = ringColor;
          ctx.lineWidth = 2.2;
          for (const sc of d.stones) {
            const xy = coordToXY(sc);
            if (!xy || xy.x < vp.minX || xy.x > vp.maxX || xy.y < vp.minY || xy.y > vp.maxY) continue;
            const { px, py } = this._boardToPixel(xy.x, xy.y, layout);
            ctx.beginPath();
            ctx.arc(px, py, stoneRadius * 0.68, 0, Math.PI * 2);
            ctx.stroke();
          }
        }
      }

      if (this.selectedDragon) {
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2.8;
        for (const sc of this.selectedDragon.stones || []) {
          const xy = coordToXY(sc);
          if (!xy || xy.x < vp.minX || xy.x > vp.maxX || xy.y < vp.minY || xy.y > vp.maxY) continue;
          const { px, py } = this._boardToPixel(xy.x, xy.y, layout);
          ctx.beginPath();
          ctx.arc(px, py, stoneRadius * 0.85, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      // 9. Last move marker (only if still alive on board & not overwritten by overlay)
      if (this.lastMove && !overlayCoords.has(this.lastMove)) {
        const xy = coordToXY(this.lastMove);
        const lmAlive = xy && effGrid[xy.y * SIZE + xy.x] !== null;
        if (lmAlive && xy.x >= vp.minX && xy.x <= vp.maxX && xy.y >= vp.minY && xy.y <= vp.maxY) {
          const { px, py } = this._boardToPixel(xy.x, xy.y, layout);
          const isBlack = effGrid[xy.y * SIZE + xy.x] === 'B';

          if (
            this.showCandidates &&
            this.interactionMode !== 'sparring' &&
            typeof this.lastMoveWinrateDelta === 'number' &&
            Number.isFinite(this.lastMoveWinrateDelta)
          ) {
            const d = this.lastMoveWinrateDelta;
            const sign = d >= 0 ? '+' : '';
            const label = Math.abs(d) < 0.05 ? '0.0%' : `${sign}${d.toFixed(1)}%`;

            let badgeBg = 'rgba(22, 163, 74, 0.92)'; // Green: good / gain
            if (d <= -5.0) badgeBg = 'rgba(220, 38, 38, 0.94)'; // Red: blunder drop
            else if (d <= -1.5) badgeBg = 'rgba(217, 119, 6, 0.92)'; // Amber: slight drop

            // Outer highlight ring around the played stone
            ctx.strokeStyle = badgeBg;
            ctx.lineWidth = 2.6;
            ctx.beginPath();
            ctx.arc(px, py, stoneRadius * 0.96, 0, Math.PI * 2);
            ctx.stroke();

            // Winrate delta pill badge centered on the played stone
            ctx.beginPath();
            ctx.arc(px, py, stoneRadius * 0.80, 0, Math.PI * 2);
            ctx.fillStyle = badgeBg;
            ctx.fill();

            ctx.fillStyle = '#ffffff';
            ctx.font = `700 ${Math.max(8.5, cell * 0.26)}px "Segoe UI", sans-serif`;
            ctx.fillText(label, px, py + 0.5);
          } else {
            ctx.strokeStyle = isBlack ? '#f8fafc' : '#1e293b';
            ctx.lineWidth = 2.2;
            ctx.beginPath();
            ctx.arc(px, py, stoneRadius * 0.45, 0, Math.PI * 2);
            ctx.stroke();
          }
        }
      }

      // 10. AI Candidate moves — show KataGo objective winrate delta (+X.X% / -X.X%) for current side to play
      if (
        this.showCandidates &&
        this.interactionMode !== 'sparring' &&
        this.interactionMode !== 'recall' &&
        (this.overlaySequence || []).length === 0
      ) {
        const list = (this.candidates || []).slice(0, 5);
        const baseWr = this.currentToPlay === 'B' ? this.rootWinrateBlack : (1 - this.rootWinrateBlack);
        list.forEach((cand, idx) => {
          const xy = coordToXY(cand.move);
          if (!xy || xy.x < vp.minX || xy.x > vp.maxX || xy.y < vp.minY || xy.y > vp.maxY) return;
          const { px, py } = this._boardToPixel(xy.x, xy.y, layout);

          const candWr = this.currentToPlay === 'B' ? (cand.winrate ?? 0.5) : (1 - (cand.winrate ?? 0.5));
          const deltaPct = (candWr - baseWr) * 100;
          const sign = deltaPct >= 0 ? '+' : '';
          const label = Math.abs(deltaPct) < 0.05 ? '0.0%' : `${sign}${deltaPct.toFixed(1)}%`;

          ctx.beginPath();
          ctx.arc(px, py, stoneRadius * 0.86, 0, Math.PI * 2);
          if (idx === 0) {
            ctx.fillStyle = 'rgba(22, 163, 74, 0.88)';
          } else if (deltaPct >= -3.0) {
            ctx.fillStyle = 'rgba(37, 99, 235, 0.80)';
          } else {
            ctx.fillStyle = 'rgba(234, 88, 12, 0.82)';
          }
          ctx.fill();

          ctx.fillStyle = '#ffffff';
          ctx.font = `700 ${Math.max(8.5, cell * 0.27)}px "Segoe UI", sans-serif`;
          ctx.fillText(label, px, py);
        });
      }

      // 11. Trial move / multi-step trial sequence markers (1..3)
      const trialList = Array.isArray(this.trialSequence) && this.trialSequence.length > 0
        ? this.trialSequence
        : (this.trialMove ? [this.trialMove] : []);
      trialList.forEach((tCoord, idx) => {
        if (!tCoord || overlayCoords.has(tCoord)) return;
        const xy = coordToXY(tCoord);
        if (xy && xy.x >= vp.minX && xy.x <= vp.maxX && xy.y >= vp.minY && xy.y <= vp.maxY) {
          const { px, py } = this._boardToPixel(xy.x, xy.y, layout);
          ctx.strokeStyle = '#a855f7';
          ctx.fillStyle = 'rgba(168, 85, 247, 0.34)';
          ctx.lineWidth = 2.4;
          ctx.beginPath();
          ctx.arc(px, py, stoneRadius * 0.78, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = '#ffffff';
          ctx.font = `700 ${Math.max(10.5, cell * 0.38)}px "Segoe UI", sans-serif`;
          ctx.fillText(String(idx + 1), px, py + 0.5);
        }
      });

      // 12. Surviving overlay numbered sequence (VAR_k preview or Joseki — captured moves already removed!)
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          const idx = y * SIZE + x;
          if (effGrid[idx] === null || effNumGrid[idx] === null) continue;
          if (x < vp.minX || x > vp.maxX || y < vp.minY || y > vp.maxY) continue;
          const color = effGrid[idx];
          drawStone(x, y, color, 0.94);
          const { px, py } = this._boardToPixel(x, y, layout);
          ctx.fillStyle = color === 'B' ? '#ffffff' : '#111827';
          ctx.font = `700 ${Math.max(11, cell * 0.42)}px "Segoe UI", sans-serif`;
          ctx.fillText(String(effNumGrid[idx]), px, py + 0.5);
        }
      }

      // 13. Hover ghost stone indicator for live sparring / trial / recall
      if (
        this._hoverXY &&
        !this.sparringWaiting &&
        ['sparring', 'trial', 'recall'].includes(this.interactionMode)
      ) {
        const occupied = effGrid[this._hoverXY.y * SIZE + this._hoverXY.x] !== null;
        if (!occupied) {
          if (this.interactionMode === 'sparring') {
            drawStone(this._hoverXY.x, this._hoverXY.y, this.userStoneColor, 0.48);
          } else {
            const { px, py } = this._boardToPixel(this._hoverXY.x, this._hoverXY.y, layout);
            ctx.beginPath();
            ctx.arc(px, py, stoneRadius * 0.6, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(56, 189, 248, 0.42)';
            ctx.fill();
          }
        }
      }

      ctx.restore();
    }
  }

  window.GoBoardCanvas = GoBoardCanvas;
  window.GoCoords = { xyToCoord, coordToXY };
})();
