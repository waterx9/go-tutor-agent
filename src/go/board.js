const crypto = require('node:crypto');

// Standard 19x19 GTP coordinates skip letter 'I'
const COLS = 'ABCDEFGHJKLMNOPQRST';
const SIZE = 19;

function isValidCoord(coord) {
  if (typeof coord !== 'string') return false;
  const upper = coord.trim().toUpperCase();
  if (upper === 'PASS') return true;
  const m = /^([A-HJ-T])(1[0-9]|[1-9])$/.exec(upper);
  return Boolean(m);
}

function coordToXY(coord) {
  if (!coord) return null;
  const upper = coord.trim().toUpperCase();
  if (upper === 'PASS') return { pass: true };
  const m = /^([A-HJ-T])(1[0-9]|[1-9])$/.exec(upper);
  if (!m) return null;
  const x = COLS.indexOf(m[1]);
  const row = parseInt(m[2], 10);
  const y = SIZE - row;
  if (x < 0 || x >= SIZE || y < 0 || y >= SIZE) return null;
  return { x, y };
}

function xyToCoord(x, y) {
  if (x < 0 || x >= SIZE || y < 0 || y >= SIZE) return null;
  return `${COLS[x]}${SIZE - y}`;
}

function sgfToCoord(sgfCoord) {
  if (!sgfCoord || sgfCoord === '' || sgfCoord === 'tt') return 'PASS';
  if (sgfCoord.length !== 2) return null;
  const x = sgfCoord.charCodeAt(0) - 97;
  const y = sgfCoord.charCodeAt(1) - 97;
  if (x < 0 || x >= SIZE || y < 0 || y >= SIZE) return null;
  return xyToCoord(x, y);
}

function coordToSgf(coord) {
  const xy = coordToXY(coord);
  if (!xy || xy.pass) return '';
  return String.fromCharCode(97 + xy.x) + String.fromCharCode(97 + xy.y);
}

function oppositeColor(color) {
  return color === 'B' ? 'W' : 'B';
}

function neighbors(x, y) {
  const out = [];
  if (x > 0) out.push([x - 1, y]);
  if (x < SIZE - 1) out.push([x + 1, y]);
  if (y > 0) out.push([x, y - 1]);
  if (y < SIZE - 1) out.push([x, y + 1]);
  return out;
}

class GoBoard {
  constructor() {
    // 19x19 flat array: null | 'B' | 'W'
    this.grid = new Array(SIZE * SIZE).fill(null);
    this.toPlay = 'B';
    this.moveNumber = 0;
    this.captures = { B: 0, W: 0 }; // stones captured BY Black / White
    this.koIndex = -1;
    this.history = [];
  }

  idx(x, y) {
    return y * SIZE + x;
  }

  get(x, y) {
    return this.grid[y * SIZE + x];
  }

  set(x, y, color) {
    this.grid[y * SIZE + x] = color;
  }

  clone() {
    const b = new GoBoard();
    b.grid = this.grid.slice();
    b.toPlay = this.toPlay;
    b.moveNumber = this.moveNumber;
    b.captures = { B: this.captures.B, W: this.captures.W };
    b.koIndex = this.koIndex;
    b.history = this.history.slice();
    return b;
  }

  _collectGroup(startX, startY) {
    const color = this.get(startX, startY);
    if (!color) return { stones: [], liberties: new Set() };
    const visited = new Set();
    const liberties = new Set();
    const stones = [];
    const stack = [[startX, startY]];
    visited.add(this.idx(startX, startY));

    while (stack.length > 0) {
      const [cx, cy] = stack.pop();
      stones.push([cx, cy]);
      for (const [nx, ny] of neighbors(cx, cy)) {
        const nIdx = this.idx(nx, ny);
        const cell = this.grid[nIdx];
        if (cell === null) {
          liberties.add(nIdx);
        } else if (cell === color && !visited.has(nIdx)) {
          visited.add(nIdx);
          stack.push([nx, ny]);
        }
      }
    }
    return { stones, liberties };
  }

  isLegal(color, coord) {
    const xy = coordToXY(coord);
    if (!xy) return false;
    if (xy.pass) return true;
    const { x, y } = xy;
    const posIdx = this.idx(x, y);
    if (this.grid[posIdx] !== null) return false;
    if (posIdx === this.koIndex) return false;

    const opp = oppositeColor(color);
    this.grid[posIdx] = color;
    let capturesAny = false;
    for (const [nx, ny] of neighbors(x, y)) {
      if (this.get(nx, ny) === opp) {
        const g = this._collectGroup(nx, ny);
        if (g.liberties.size === 0) {
          capturesAny = true;
          break;
        }
      }
    }
    if (capturesAny) {
      this.grid[posIdx] = null;
      return true;
    }
    const selfGroup = this._collectGroup(x, y);
    this.grid[posIdx] = null;
    return selfGroup.liberties.size > 0;
  }

  play(color, coord) {
    const xy = coordToXY(coord);
    if (!xy) throw new Error(`Invalid coordinate: ${coord}`);
    const upperCoord = xy.pass ? 'PASS' : xyToCoord(xy.x, xy.y);

    if (xy.pass) {
      this.koIndex = -1;
      this.moveNumber += 1;
      this.toPlay = oppositeColor(color);
      this.history.push({ color, coord: 'PASS', captured: [] });
      return { captured: [] };
    }

    const { x, y } = xy;
    const posIdx = this.idx(x, y);
    if (this.grid[posIdx] !== null) {
      throw new Error(`Point ${upperCoord} is already occupied`);
    }
    if (posIdx === this.koIndex) {
      throw new Error(`Illegal Ko recapture at ${upperCoord}`);
    }

    const opp = oppositeColor(color);
    this.grid[posIdx] = color;

    const capturedCoords = [];
    let singleCapturedIdx = -1;
    for (const [nx, ny] of neighbors(x, y)) {
      if (this.get(nx, ny) === opp) {
        const g = this._collectGroup(nx, ny);
        if (g.liberties.size === 0) {
          for (const [sx, sy] of g.stones) {
            const sIdx = this.idx(sx, sy);
            this.grid[sIdx] = null;
            singleCapturedIdx = sIdx;
            capturedCoords.push(xyToCoord(sx, sy));
          }
        }
      }
    }

    const selfGroup = this._collectGroup(x, y);
    if (selfGroup.liberties.size === 0) {
      // Revert suicide move
      this.grid[posIdx] = null;
      for (const c of capturedCoords) {
        const cxy = coordToXY(c);
        this.set(cxy.x, cxy.y, opp);
      }
      throw new Error(`Illegal suicide move at ${upperCoord}`);
    }

    if (
      capturedCoords.length === 1 &&
      selfGroup.stones.length === 1 &&
      selfGroup.liberties.size === 1
    ) {
      this.koIndex = singleCapturedIdx;
    } else {
      this.koIndex = -1;
    }

    this.captures[color] += capturedCoords.length;
    this.moveNumber += 1;
    this.toPlay = opp;
    this.history.push({ color, coord: upperCoord, captured: capturedCoords });
    return { captured: capturedCoords };
  }

  getLegalMoves(color = this.toPlay, allowMoves = null) {
    const allowSet = Array.isArray(allowMoves) && allowMoves.length > 0
      ? new Set(allowMoves.map((m) => m.toUpperCase()))
      : null;
    const legal = [];
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        if (this.get(x, y) !== null) continue;
        const coord = xyToCoord(x, y);
        if (allowSet && !allowSet.has(coord)) continue;
        if (this.isLegal(color, coord)) {
          legal.push(coord);
        }
      }
    }
    return legal;
  }

  boardHash() {
    const str = this.grid.map((c) => c || '.').join('') + '|' + this.toPlay + '|' + this.koIndex;
    return 'sha1:' + crypto.createHash('sha1').update(str).digest('hex').slice(0, 20);
  }

  bboxHash(bbox, toPlay = this.toPlay) {
    const [minX, minY, maxX, maxY] = bbox;
    const parts = [`${minX},${minY},${maxX},${maxY}`, toPlay];
    for (let y = minY; y <= maxY; y++) {
      let row = '';
      for (let x = minX; x <= maxX; x++) {
        row += this.get(x, y) || '.';
      }
      parts.push(row);
    }
    return 'lhash:' + crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 20);
  }

  toInitialStonesObject() {
    const B = [];
    const W = [];
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const c = this.get(x, y);
        if (c === 'B') B.push(xyToCoord(x, y));
        else if (c === 'W') W.push(xyToCoord(x, y));
      }
    }
    return { B, W };
  }

  static fromSetup(initialStones = null, moves = [], nextToPlay = null) {
    const board = new GoBoard();
    if (initialStones) {
      for (const c of initialStones.B || []) {
        const xy = coordToXY(c);
        if (xy && !xy.pass) board.set(xy.x, xy.y, 'B');
      }
      for (const c of initialStones.W || []) {
        const xy = coordToXY(c);
        if (xy && !xy.pass) board.set(xy.x, xy.y, 'W');
      }
      // Enforce Go rule invariant: initial setup must never leave zero-liberty zombie chains
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          if (board.get(x, y) !== null) {
            const g = board._collectGroup(x, y);
            if (g.liberties.size === 0) {
              throw new Error(`Illegal board setup: zero-liberty chain at ${xyToCoord(x, y)}`);
            }
          }
        }
      }
    }
    for (const m of moves) {
      const color = m.color || m.c || board.toPlay;
      const coord = m.coord || m.m;
      if (board.isLegal(color, coord)) {
        board.play(color, coord);
      }
    }
    if (nextToPlay) board.toPlay = nextToPlay;
    return board;
  }
}

module.exports = {
  SIZE,
  COLS,
  GoBoard,
  isValidCoord,
  coordToXY,
  xyToCoord,
  sgfToCoord,
  coordToSgf,
  oppositeColor,
  neighbors
};
