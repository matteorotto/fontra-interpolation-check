// Controlla interpolazione — plugin per Fontra
//
// Quando un glifo non si interpola, Fontra dice soltanto "paths are not
// compatible". Questo plugin confronta i master del glifo punto per punto e
// dice che cosa non corrisponde e dove:
// - un punto in più o in meno (e che punto è: doppio, su un tratto dritto,
//   che divide una curva…);
// - un tratto dritto in un master e curvo in un altro (anche quando la curva ha
//   le maniglie ritratte o allineate e sembra dritta);
// - un punto iniziale diverso, un contorno che gira al contrario, contorni in
//   ordine diverso, aperti o chiusi, contorni in più (anche minuscoli, doppi o
//   di un punto solo), componenti e ancore diversi, componenti che a loro volta
//   non si interpolano;
// - e anche quello che si interpola ma viene storto (punto iniziale, direzione,
//   ordine dei contorni): lo segnala come avviso.
//
// Nell'editor un'etichetta in alto a sinistra sul disegno dice subito se il
// glifo si interpola. Cliccandola si apre il pannello con i problemi: clic su
// un problema → il plugin va in quel master, seleziona i punti e li inquadra;
// sul disegno i punti sono cerchiati in rosso. Dal menu File si controlla
// tutto il font (anche dalla panoramica).
//
// Il plugin non modifica niente.

const EDITOR_KEY = "__interpolationCheckPlugin";
const OVERVIEW_KEY = "__interpolationCheckOverview";
const OVERVIEW_POLL_MS = 1500;
const LAYER_ID = "fontra.plugin.interpolation-check";
const PANEL_TAG = "fontra-interpolation-check-panel";
const BADGE_TAG = "fontra-interpolation-check-badge";
const DIALOG_TAG = "fontra-interpolation-check-dialog";
const SETTINGS_KEY = "fontra-plugin-interpolation-check-settings";
const MENU_TITLE = "Controlla l'interpolazione del font…";
const VIEW_MENU_TITLE = "Controlla interpolazione";

const SAME = 0.5; // unità: due punti più vicini di così sono uno sopra l'altro
const ON_LINE = 1; // unità: un punto più vicino di così a una linea ci sta sopra
const GAP_COST = 0.3; // allineamento dei punti: costo di un punto senza corrispondente
const KIND_COST = 0.05; // allineamento dei punti: linea contro curva
const UNMATCHED_CONTOUR_COST = 0.5;

// ---------------------------------------------------------------------------
// Utilità
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHTML(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function loadJSON(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "null");
    return value ?? fallback;
  } catch (error) {
    return fallback;
  }
}

function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    // spazio del browser non disponibile: pazienza
  }
}

const round = (v) => Math.round(v);
const xy = (p) => `${round(p.x)}, ${round(p.y)}`;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function distToLine(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return dist(p, a);
  return Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / len;
}

// p sta sul segmento a–b (non solo sulla retta)
function onSegment(p, a, b) {
  if (distToLine(p, a, b) > ON_LINE) return false;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) return dist(p, a) < ON_LINE;
  const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  return t > -0.01 && t < 1.01;
}

function boxOf(points) {
  let xMin = Infinity;
  let yMin = Infinity;
  let xMax = -Infinity;
  let yMax = -Infinity;
  for (const p of points) {
    if (p.x < xMin) xMin = p.x;
    if (p.y < yMin) yMin = p.y;
    if (p.x > xMax) xMax = p.x;
    if (p.y > yMax) yMax = p.y;
  }
  if (xMin === Infinity) return null;
  return { xMin, yMin, xMax, yMax, w: xMax - xMin, h: yMax - yMin };
}

function normalizer(box) {
  if (!box) return () => [0, 0];
  const sx = Math.max(box.w, 1);
  const sy = Math.max(box.h, 1);
  return (p) => [(p.x - box.xMin) / sx, (p.y - box.yMin) / sy];
}

const nd = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// ---------------------------------------------------------------------------
// Contorni e tratti
// Un contorno è { closed, pts: [{ x, y, t, s, i }] }: t = 0 punto sul
// contorno, 1 maniglia quadratica, 2 maniglia cubica; s = punto liscio;
// i = numero del punto nel glifo (serve per selezionarlo).
// ---------------------------------------------------------------------------

function readContours(path) {
  const coordinates = path?.coordinates || [];
  const pointTypes = path?.pointTypes || [];
  const contourInfo = path?.contourInfo || [];
  const contours = [];
  let start = 0;
  for (const info of contourInfo) {
    const pts = [];
    for (let i = start; i <= info.endPoint; i++) {
      const type = pointTypes[i] || 0;
      pts.push({ x: coordinates[2 * i], y: coordinates[2 * i + 1], t: type & 0x07, s: type & 0x08 ? 1 : 0, i });
    }
    contours.push({ closed: !!info.isClosed, pts });
    start = info.endPoint + 1;
  }
  return contours;
}

// Come Fontra decide se due master hanno la stessa struttura: per ogni
// contorno se è chiuso e il tipo di ogni punto (il punto liscio non conta)
function contourSignature(contour) {
  return (contour.closed ? "c" : "o") + contour.pts.map((p) => p.t).join("");
}

function pathSignature(contours) {
  return contours.map(contourSignature).join("|");
}

function reverseContour(contour) {
  if (!contour.closed || contour.pts.length < 2) return { closed: contour.closed, pts: [...contour.pts].reverse() };
  const [first, ...rest] = contour.pts;
  return { closed: true, pts: [first, ...rest.reverse()] };
}

function contourArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    s += a.x * b.y - b.x * a.y;
  }
  return s / 2;
}

// Il contorno come elenco di tratti: ogni tratto parte da un punto sul
// contorno e arriva al successivo, con 0 maniglie (linea), 2 (curva) o 1+
// (curva quadratica)
function toSegments(contour) {
  const pts = contour.pts;
  const first = pts.findIndex((p) => p.t === 0);
  if (first < 0) return null;
  if (!contour.closed && first !== 0) return null;
  const order = contour.closed ? [...pts.slice(first), ...pts.slice(0, first)] : pts;
  const segments = [];
  for (const p of order) {
    if (p.t === 0) segments.push({ on: p, offs: [] });
    else segments[segments.length - 1].offs.push(p);
  }
  return segments;
}

function segmentKind(seg) {
  const offs = seg.offs;
  if (!offs.length) return "line";
  if (offs.length === 2 && offs.every((p) => p.t === 2)) return "cubic";
  if (offs.every((p) => p.t === 1)) return `quad${offs.length}`;
  return `other${offs.length}`;
}

function nextOn(segments, k, closed) {
  if (k + 1 < segments.length) return segments[k + 1].on;
  return closed ? segments[0].on : null;
}

// Una curva che sembra dritta: le maniglie sono dentro i punti (ritratte) o
// sulla linea tra i due punti
function hiddenCurve(seg, end) {
  if (!end || !seg.offs.length) return null;
  const p0 = seg.on;
  const offs = seg.offs;
  const retracted = offs.every((h) => dist(h, p0) < SAME || dist(h, end) < SAME);
  if (retracted) return "retracted";
  if (offs.every((h) => onSegment(h, p0, end))) return "onLine";
  return null;
}

// ---------------------------------------------------------------------------
// Abbinamento (algoritmo ungherese) per i contorni
// ---------------------------------------------------------------------------

function hungarian(cost) {
  // cost: matrice quadrata n × n; restituisce assign[riga] = colonna
  const n = cost.length;
  const INF = 1e18;
  const u = new Array(n + 1).fill(0);
  const v = new Array(n + 1).fill(0);
  const p = new Array(n + 1).fill(0);
  const way = new Array(n + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(n + 1).fill(INF);
    const used = new Array(n + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = INF;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0);
  }
  const assign = new Array(n).fill(-1);
  for (let j = 1; j <= n; j++) if (p[j]) assign[p[j] - 1] = j - 1;
  return assign;
}

function contourFeatures(contours) {
  const all = contours.flatMap((c) => c.pts);
  const norm = normalizer(boxOf(all));
  return contours.map((c) => {
    const box = boxOf(c.pts);
    const [x0, y0] = norm({ x: box.xMin, y: box.yMin });
    const [x1, y1] = norm({ x: box.xMax, y: box.yMax });
    return {
      cx: (x0 + x1) / 2,
      cy: (y0 + y1) / 2,
      w: x1 - x0,
      h: y1 - y0,
      sign: Math.sign(contourArea(c.pts)),
      closed: c.closed,
      n: c.pts.length,
      sig: contourSignature(c),
    };
  });
}

// Quale contorno di questo master corrisponde a quale contorno del riferimento
function matchContours(refContours, contours) {
  const fr = contourFeatures(refContours);
  const ft = contourFeatures(contours);
  const size = Math.max(fr.length, ft.length);
  if (!size) return { pairs: [], extra: [], missing: [] };
  const cost = [];
  for (let i = 0; i < size; i++) {
    const row = [];
    for (let j = 0; j < size; j++) {
      if (i >= fr.length || j >= ft.length) {
        row.push(UNMATCHED_CONTOUR_COST);
        continue;
      }
      const a = fr[i];
      const b = ft[j];
      let c = Math.hypot(a.cx - b.cx, a.cy - b.cy) + 0.5 * (Math.abs(a.w - b.w) + Math.abs(a.h - b.h));
      if (a.sign !== b.sign) c += 0.2;
      if (a.closed !== b.closed) c += 0.1;
      if (a.sig !== b.sig) c += 0.03 + 0.1 * Math.min(1, Math.abs(a.n - b.n) / Math.max(a.n, b.n, 1));
      if (i !== j) c += 0.001; // a parità, l'ordine del file
      row.push(c);
    }
    cost.push(row);
  }
  const assign = hungarian(cost);
  const pairs = [];
  const extra = [];
  const missing = [];
  const usedT = new Set();
  for (let i = 0; i < size; i++) {
    const j = assign[i];
    if (i < fr.length && j < ft.length && j >= 0 && cost[i][j] < UNMATCHED_CONTOUR_COST) {
      pairs.push([i, j]);
      usedT.add(j);
    } else if (i < fr.length) missing.push(i);
  }
  for (let j = 0; j < ft.length; j++) if (!usedT.has(j)) extra.push(j);
  return { pairs, extra, missing };
}

// ---------------------------------------------------------------------------
// Allineamento dei punti di due contorni corrispondenti
// ---------------------------------------------------------------------------

function rotate(list, k) {
  return k ? [...list.slice(k), ...list.slice(0, k)] : list;
}

// Allinea due sequenze di punti (programmazione dinamica, come un "diff"):
// match = punti corrispondenti, del = punto del riferimento che qui manca,
// ins = punto di questo master in più
function dpAlign(rN, rK, tN, tK) {
  const n = rN.length;
  const m = tN.length;
  const W = m + 1;
  const D = new Float64Array((n + 1) * W);
  const B = new Uint8Array((n + 1) * W);
  for (let i = 1; i <= n; i++) {
    D[i * W] = i * GAP_COST;
    B[i * W] = 1;
  }
  for (let j = 1; j <= m; j++) {
    D[j] = j * GAP_COST;
    B[j] = 2;
  }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const match = D[(i - 1) * W + j - 1] + nd(rN[i - 1], tN[j - 1]) + (rK[i - 1] === tK[j - 1] ? 0 : KIND_COST);
      const del = D[(i - 1) * W + j] + GAP_COST;
      const ins = D[i * W + j - 1] + GAP_COST;
      let best = match;
      let b = 0;
      if (del < best) {
        best = del;
        b = 1;
      }
      if (ins < best) {
        best = ins;
        b = 2;
      }
      D[i * W + j] = best;
      B[i * W + j] = b;
    }
  }
  const ops = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const b = i > 0 && j > 0 ? B[i * W + j] : i > 0 ? 1 : 2;
    if (b === 0) {
      ops.push({ type: "match", i: i - 1, j: j - 1 });
      i--;
      j--;
    } else if (b === 1) {
      ops.push({ type: "del", i: i - 1 });
      i--;
    } else {
      ops.push({ type: "ins", j: j - 1 });
      j--;
    }
  }
  ops.reverse();
  return { cost: D[n * W + m], ops };
}

// Il modo migliore di far corrispondere il contorno tc al contorno rc: con
// quale punto iniziale, in quale direzione, con quali punti in più o in meno
function alignContours(rc, tc) {
  const rSegs = toSegments(rc);
  if (!rSegs) return null;
  const rNorm = normalizer(boxOf(rc.pts));
  const rN = rSegs.map((s) => rNorm(s.on));
  const rK = rSegs.map(segmentKind);
  const n = rSegs.length;
  const tNorm = normalizer(boxOf(tc.pts));
  const cyclic = rc.closed && tc.closed;
  const variants = [{ reversed: false, contour: tc }];
  if (rc.closed === tc.closed && tc.pts.length > 1) variants.push({ reversed: true, contour: reverseContour(tc) });

  let best = null;
  let identity = null;
  const consider = (candidate) => {
    const penalty = (candidate.k ? 0.02 : 0) + (candidate.reversed ? 0.03 : 0);
    candidate.score = candidate.cost + penalty;
    if (!best || candidate.score < best.score) best = candidate;
  };

  const prepared = [];
  for (const variant of variants) {
    const segs = toSegments(variant.contour);
    if (!segs) continue;
    const tN = segs.map((s) => tNorm(s.on));
    const tK = segs.map(segmentKind);
    prepared.push({ ...variant, segs, tN, tK });
  }
  if (!prepared.length) return null;

  // Stesso numero di punti sul contorno: si provano tutti i punti iniziali
  let structureOK = false;
  const direct = [];
  for (const v of prepared) {
    const m = v.segs.length;
    if (m !== n) continue;
    const rotations = cyclic ? m : 1;
    for (let k = 0; k < rotations; k++) {
      let cost = 0;
      let kindsOK = true;
      for (let i = 0; i < n; i++) {
        const j = (i + k) % m;
        cost += nd(rN[i], v.tN[j]);
        if (rK[i] !== v.tK[j]) {
          cost += KIND_COST;
          kindsOK = false;
        }
      }
      const candidate = { reversed: v.reversed, k, cost, kindsOK, v };
      direct.push(candidate);
      if (!v.reversed && k === 0) identity = candidate;
    }
  }
  if (direct.length) {
    let bestDirect = null;
    for (const c of direct) {
      const score = c.cost + (c.k ? 0.02 : 0) + (c.reversed ? 0.03 : 0);
      if (!bestDirect || score < bestDirect.score) bestDirect = { ...c, score };
    }
    if (bestDirect.kindsOK) {
      structureOK = true;
      best = {
        ...bestDirect,
        ops: Array.from({ length: n }, (_, i) => ({ type: "match", i, j: i })),
      };
    }
  }

  if (!structureOK) {
    // Punti in più o in meno (o tratti di tipo diverso): allineamento con
    // salti, a partire dai punti iniziali più promettenti
    for (const v of prepared) {
      const m = v.segs.length;
      let ks = [0];
      if (cyclic) {
        const byStart = Array.from({ length: m }, (_, k) => k).sort((a, b) => nd(rN[0], v.tN[a]) - nd(rN[0], v.tN[b]));
        const byDirect = direct.filter((c) => c.v === v).sort((a, b) => a.cost - b.cost).map((c) => c.k);
        ks = [...new Set([0, ...byStart.slice(0, 6), ...byDirect.slice(0, 4)])];
      }
      for (const k of ks) {
        const tN = rotate(v.tN, k);
        const tK = rotate(v.tK, k);
        const { cost, ops } = dpAlign(rN, rK, tN, tK);
        consider({ reversed: v.reversed, k, cost, ops, v });
      }
    }
  }

  const v = best.v;
  const tSegs = rotate(v.segs, best.k);
  const identityMean = identity ? identity.cost / n : null;
  return {
    rSegs,
    tSegs,
    ops: best.ops,
    reversed: best.reversed,
    k: best.k,
    structureOK,
    bestMean: best.cost / Math.max(n, 1),
    identityMean,
  };
}

// Che punto è il punto sul contorno numero j dei tratti segs
function describePoint(segs, j, closed) {
  const m = segs.length;
  const p = segs[j].on;
  const prevSeg = j > 0 ? segs[j - 1] : closed ? segs[m - 1] : null;
  const prevOn = prevSeg?.on || null;
  const next = nextOn(segs, j, closed);
  if ((prevOn && dist(prevOn, p) < SAME) || (next && dist(next, p) < SAME)) {
    return { type: "duplicate", text: "un punto doppio (due punti uno sopra l'altro)", short: "punto doppio" };
  }
  const inStraight = prevSeg && (!prevSeg.offs.length || hiddenCurve(prevSeg, p));
  const outStraight = !segs[j].offs.length || hiddenCurve(segs[j], next);
  if (prevOn && next && inStraight && outStraight && onSegment(p, prevOn, next)) {
    return { type: "onLine", text: "un punto su un tratto dritto (non si vede: sta sulla linea)", short: "punto su un tratto dritto" };
  }
  if (prevSeg?.offs.length && segs[j].offs.length) {
    const a = prevSeg.offs[prevSeg.offs.length - 1];
    const b = segs[j].offs[0];
    if (p.s || distToLine(p, a, b) < ON_LINE) {
      return { type: "splitCurve", text: "un punto che divide una curva in due", short: "punto a metà di una curva" };
    }
  }
  if (!closed && (j === 0 || j === m - 1)) return { type: "end", text: "un punto all'estremità del contorno aperto", short: "estremità" };
  return { type: "corner", text: "un punto (un angolo)", short: "punto" };
}

function kindName(kind) {
  if (kind === "line") return "dritto";
  if (kind === "cubic") return "curvo";
  if (kind.startsWith("quad")) return "curvo (curva quadratica)";
  return "curvo";
}

// ---------------------------------------------------------------------------
// Il confronto di due master
// ---------------------------------------------------------------------------

// Un problema: { key, level: "error" | "warning", title, detail, marks, points,
// refMarks, refPoints, select }. marks sono nel master controllato, refMarks
// nel master di riferimento: [{ x, y, kind: "bad" | "missing" | "ref" | "start" }]
// points/refPoints: numeri dei punti da selezionare.

class Diagnosis {
  constructor(ref, master, refName, refCount = 1) {
    this.ref = ref;
    this.master = master;
    this.refName = refName;
    // dove sono gli altri master uguali al riferimento
    this.others = refCount > 1 ? `in ${refName} e negli altri master uguali` : `in ${refName}`;
    this.problems = [];
  }

  add(problem) {
    this.problems.push({
      level: "error",
      detail: "",
      marks: [],
      points: [],
      refMarks: [],
      refPoints: [],
      selection: [],
      ...problem,
    });
  }

  run() {
    this.checkAdvance();
    this.checkComponents();
    this.checkAnchors();
    this.checkPaths();
    return this.problems;
  }

  checkAdvance() {
    for (const [key, label] of [
      ["xAdvance", "La larghezza"],
      ["yAdvance", "L'altezza (avanzamento verticale)"],
      ["verticalOrigin", "L'origine verticale"],
    ]) {
      const a = this.ref.glyph[key];
      const b = this.master.glyph[key];
      const has = (v) => v !== undefined && v !== null;
      if (has(a) !== has(b)) {
        this.add({
          key: `advance:${key}`,
          title: `${label} c'è ${has(b) ? "qui" : `in ${this.refName}`} e non ${has(b) ? `in ${this.refName}` : "qui"}`,
          detail: "Fontra non può interpolare un valore che manca in un master.",
        });
      }
    }
  }

  checkComponents() {
    const a = (this.ref.glyph.components || []).map((c) => c.name);
    const b = (this.master.glyph.components || []).map((c) => c.name);
    if (a.join("\u0000") === b.join("\u0000")) return;
    const comps = this.master.glyph.components || [];
    const refComps = this.ref.glyph.components || [];
    const markOf = (c) => ({ x: c.transformation?.translateX || 0, y: c.transformation?.translateY || 0 });
    const sortedA = [...a].sort().join("\u0000");
    const sortedB = [...b].sort().join("\u0000");
    if (sortedA === sortedB) {
      this.add({
        key: "components:order",
        title: "I componenti sono in un ordine diverso",
        detail: `Qui: ${b.join(", ")}. In ${this.refName}: ${a.join(", ")}. Fontra abbina i componenti per posizione nell'elenco: rimettili nello stesso ordine (pannello Selection Info, oppure cancellali e aggiungili di nuovo nell'ordine giusto).`,
        marks: comps.map((c, i) => ({ ...markOf(c), kind: "bad", label: String(i + 1) })),
        refMarks: refComps.map((c, i) => ({ ...markOf(c), kind: "ref", label: String(i + 1) })),
        selection: comps.map((_, i) => `component/${i}`),
      });
      return;
    }
    const count = (list) => list.reduce((m, n) => m.set(n, (m.get(n) || 0) + 1), new Map());
    const ca = count(a);
    const cb = count(b);
    const extra = [];
    const missing = [];
    for (const [name, n] of cb) for (let k = 0; k < n - (ca.get(name) || 0); k++) extra.push(name);
    for (const [name, n] of ca) for (let k = 0; k < n - (cb.get(name) || 0); k++) missing.push(name);
    const extraContours = this.master.contours.length - this.ref.contours.length;
    for (const name of extra) {
      const index = b.indexOf(name);
      this.add({
        key: `components:extra:${name}`,
        title: `Un componente in più: «${name}»`,
        detail: `Qui c'è il componente «${name}», in ${this.refName} no.${extraContours < 0 ? ` In ${this.refName}, al suo posto, forse ci sono i suoi contorni (il componente è stato scomposto).` : ""}`,
        marks: index >= 0 ? [{ ...markOf(comps[index]), kind: "bad" }] : [],
        selection: index >= 0 ? [`component/${index}`] : [],
      });
    }
    for (const name of missing) {
      const index = a.indexOf(name);
      this.add({
        key: `components:missing:${name}`,
        title: `Manca il componente «${name}»`,
        detail: `In ${this.refName} c'è il componente «${name}», qui no.${extraContours > 0 ? " Qui forse è stato scomposto in contorni (ci sono contorni in più): rimettilo come componente." : ""}`,
        refMarks: index >= 0 ? [{ ...markOf(refComps[index]), kind: "ref" }] : [],
      });
    }
    if (!extra.length && !missing.length) {
      this.add({ key: "components:other", title: "I componenti non corrispondono", detail: `Qui: ${b.join(", ")}. In ${this.refName}: ${a.join(", ")}.` });
    }
  }

  checkAnchors() {
    const anchors = this.master.glyph.anchors || [];
    const refAnchors = this.ref.glyph.anchors || [];
    const names = anchors.map((a) => a.name);
    const refNames = refAnchors.map((a) => a.name);
    if ([...names].sort().join("\u0000") === [...refNames].sort().join("\u0000")) return;
    const count = (list) => list.reduce((m, n) => m.set(n, (m.get(n) || 0) + 1), new Map());
    const c = count(names);
    const rc = count(refNames);
    for (const [name, n] of c) {
      const have = rc.get(name) || 0;
      if (n <= have) continue;
      const indices = names.map((x, i) => (x === name ? i : -1)).filter((i) => i >= 0);
      const label = name === "" ? "senza nome" : `«${name}»`;
      this.add({
        key: `anchors:extra:${name}`,
        title: have ? `L'ancora ${label} c'è ${n} volte (in ${this.refName} ${have})` : `Un'ancora in più: ${label}`,
        detail: have ? "Probabilmente un'ancora è stata copiata due volte: una è sopra l'altra." : `In ${this.refName} non c'è.`,
        marks: indices.map((i) => ({ x: anchors[i].x, y: anchors[i].y, kind: "bad" })),
        selection: indices.map((i) => `anchor/${i}`),
      });
    }
    for (const [name, n] of rc) {
      const have = c.get(name) || 0;
      if (have >= n) continue;
      const index = refNames.indexOf(name);
      const label = name === "" ? "senza nome" : `«${name}»`;
      this.add({
        key: `anchors:missing:${name}`,
        title: have ? `L'ancora ${label} c'è ${have} volte qui e ${n} in ${this.refName}` : `Manca l'ancora ${label}`,
        detail: `In ${this.refName} c'è. Aggiungila anche qui (o toglila là).`,
        refMarks: index >= 0 ? [{ x: refAnchors[index].x, y: refAnchors[index].y, kind: "ref" }] : [],
      });
    }
  }

  checkPaths() {
    const refContours = this.ref.contours;
    const contours = this.master.contours;
    if (!refContours.length && !contours.length) return;
    const { pairs, extra, missing } = matchContours(refContours, contours);
    const rawSame = pathSignature(refContours) === pathSignature(contours);

    // Contorni in più
    for (const j of extra) this.extraContour(j);
    for (const i of missing) this.missingContour(i);

    // Ordine dei contorni
    const sorted = [...pairs].sort((a, b) => a[0] - b[0]);
    const order = sorted.map((p) => p[1]);
    const inOrder = order.every((j, k) => k === 0 || j > order[k - 1]);
    if (!inOrder) {
      const moved = sorted.filter(([i, j]) => i !== j).slice(0, 6);
      const sameCount = refContours.length === contours.length;
      this.add({
        key: `contours:order:${order.join(",")}`,
        level: sameCount && rawSame ? "warning" : "error",
        title: "I contorni sono in un ordine diverso",
        detail:
          moved.map(([i, j]) => `il contorno ${j + 1} qui corrisponde al contorno ${i + 1} di ${this.refName}`).join("; ") +
          ". " +
          (sameCount && rawSame
            ? "Si interpola lo stesso, ma durante l'interpolazione i contorni si scambiano di posto (le forme si deformano)."
            : "Fontra abbina i contorni per posizione: così confronta contorni diversi tra loro.") +
          " Per sistemare: «Imposta punto iniziale» non basta; taglia e incolla i contorni nell'ordine giusto, oppure ridisegna l'ordine copiando il master giusto.",
        marks: sorted.filter(([i, j]) => i !== j).map(([i, j]) => ({ ...this.contourCenter(contours[j]), kind: "bad", label: String(j + 1) })),
        points: sorted.filter(([i, j]) => i !== j).flatMap(([i, j]) => contours[j].pts.map((p) => p.i)),
        refMarks: sorted.filter(([i, j]) => i !== j).map(([i]) => ({ ...this.contourCenter(refContours[i]), kind: "ref", label: String(i + 1) })),
      });
    }

    for (const [i, j] of pairs) this.comparePair(i, j, rawSame);
  }

  contourCenter(contour) {
    const box = boxOf(contour.pts);
    return { x: (box.xMin + box.xMax) / 2, y: (box.yMin + box.yMax) / 2 };
  }

  extraContour(j) {
    const contour = this.master.contours[j];
    const box = boxOf(contour.pts);
    const center = this.contourCenter(contour);
    const ons = contour.pts.filter((p) => p.t === 0);
    let what;
    const twin = this.master.contours.findIndex(
      (other, k) =>
        k !== j &&
        other.pts.length === contour.pts.length &&
        contour.pts.every((p) => other.pts.some((q) => dist(p, q) < SAME))
    );
    if (contour.pts.length === 1) what = `un punto isolato (un contorno fatto di un punto solo) in ${xy(contour.pts[0])}: quasi non si vede`;
    else if (twin >= 0) what = `un contorno doppio: è esattamente sopra il contorno ${twin + 1}, per questo non si vede`;
    else if (box.w < 2 || box.h < 2 || Math.abs(contourArea(contour.pts)) < 4) what = `un contorno minuscolo o piatto (${round(box.w)} × ${round(box.h)}) in ${xy(center)}`;
    else what = `un contorno di ${plural(ons.length, "punto", "punti")} in ${xy(center)}, grande ${round(box.w)} × ${round(box.h)}`;
    this.add({
      key: `contour:extra:${j}`,
      title: `Un contorno in più (contorno ${j + 1})`,
      detail: `Qui c'è ${what}. In ${this.refName} non c'è. Se non serve, selezionalo e cancellalo; se serve, va aggiunto anche negli altri master.`,
      marks: [{ ...center, kind: "bad", r: Math.max(box.w, box.h) / 2 }],
      points: contour.pts.map((p) => p.i),
    });
  }

  missingContour(i) {
    const contour = this.ref.contours[i];
    const box = boxOf(contour.pts);
    const center = this.contourCenter(contour);
    // dove dovrebbe essere qui: stessa posizione relativa nel glifo
    const refBox = boxOf(this.ref.contours.flatMap((c) => c.pts));
    const box2 = boxOf(this.master.contours.flatMap((c) => c.pts));
    let estimate = center;
    if (refBox && box2) {
      const norm = normalizer(refBox)(center);
      estimate = { x: box2.xMin + norm[0] * Math.max(box2.w, 1), y: box2.yMin + norm[1] * Math.max(box2.h, 1) };
    }
    const ons = contour.pts.filter((p) => p.t === 0);
    this.add({
      key: `contour:missing:${i}`,
      title: `Manca un contorno (il contorno ${i + 1} di ${this.refName})`,
      detail: `In ${this.refName} c'è un contorno di ${plural(ons.length, "punto", "punti")} in ${xy(center)}, grande ${round(box.w)} × ${round(box.h)}. Qui manca${contour.pts.length === 1 ? " (là è un punto isolato: probabilmente va cancellato là)" : ""}.`,
      marks: [{ ...estimate, kind: "missing", r: Math.max(box.w, box.h) / 2 }],
      refMarks: [{ ...center, kind: "ref", r: Math.max(box.w, box.h) / 2 }],
      refPoints: contour.pts.map((p) => p.i),
    });
  }

  comparePair(ri, tj, rawSame) {
    const rc = this.ref.contours[ri];
    const tc = this.master.contours[tj];
    const label = `Contorno ${tj + 1}`;
    if (rc.closed !== tc.closed) {
      const open = tc.closed ? rc : tc;
      const ends = [open.pts[0], open.pts[open.pts.length - 1]];
      this.add({
        key: `contour:${tj}:open`,
        title: `${label}: ${tc.closed ? "chiuso qui, aperto" : "aperto qui, chiuso"} in ${this.refName}`,
        detail: tc.closed
          ? `In ${this.refName} il contorno è aperto: le due estremità sono in ${xy(ends[0])} e ${xy(ends[1])}. Chiudilo là (unisci le due estremità).`
          : `Qui il contorno è aperto: le due estremità sono in ${xy(ends[0])} e ${xy(ends[1])}${dist(ends[0], ends[1]) < SAME ? " (una sopra l'altra: sembra chiuso, ma non lo è)" : ""}. Chiudilo: trascina un'estremità sull'altra.`,
        marks: tc.closed ? [] : ends.map((p) => ({ ...p, kind: "bad" })),
        points: tc.closed ? [] : ends.map((p) => p.i),
        refMarks: tc.closed ? ends.map((p) => ({ ...p, kind: "ref" })) : [],
        refPoints: tc.closed ? ends.map((p) => p.i) : [],
      });
    }

    const sameSig = contourSignature(rc) === contourSignature(tc);
    const a = alignContours(rc, tc);
    if (!a) {
      if (!sameSig) {
        this.add({
          key: `contour:${tj}:points`,
          title: `${label}: ${plural(tc.pts.length, "punto", "punti")} qui, ${rc.pts.length} in ${this.refName}`,
          detail: "Il contorno non ha punti sul contorno (solo maniglie): il plugin non riesce a dire dove sta la differenza.",
          points: tc.pts.map((p) => p.i),
        });
      }
      return;
    }
    const { rSegs, tSegs, ops } = a;
    const closed = rc.closed && tc.closed;
    const n = rSegs.length;
    const m = tSegs.length;
    let structural = false;

    // Punti in più e in meno
    for (const op of ops) {
      if (op.type === "ins") {
        structural = true;
        const p = tSegs[op.j].on;
        const d = describePoint(tSegs, op.j, closed && tc.closed);
        const extraHandles = tSegs[op.j].offs;
        this.add({
          key: `contour:${tj}:extra:${d.type}:${op.j}`,
          title: `${label}: un punto in più — ${d.short}`,
          detail: `Qui c'è ${d.text} in ${xy(p)}. In ${this.refName} il contorno ha ${plural(n, "punto", "punti")} (senza contare le maniglie), qui ${m}.` +
            (d.type === "duplicate"
              ? " Cancella uno dei due punti (è selezionato: premi ⌫)."
              : d.type === "onLine"
                ? " Cancellalo (è selezionato: premi ⌫): la forma non cambia."
                : ` Toglilo qui, oppure aggiungi il punto corrispondente ${this.others}.`),
          marks: [{ ...p, kind: "bad" }],
          points: [p.i, ...extraHandles.map((h) => h.i)],
        });
      } else if (op.type === "del") {
        structural = true;
        const p = rSegs[op.i].on;
        const d = describePoint(rSegs, op.i, rc.closed);
        // dove sarebbe qui: tra i punti corrispondenti ai vicini
        const estimate = this.estimatePosition(a, op.i);
        this.add({
          key: `contour:${tj}:missing:${d.type}:${op.i}`,
          title: `${label}: manca un punto — in ${this.refName} c'è ${d.short === "punto" ? "un punto" : `un ${d.short}`}`,
          detail: `In ${this.refName} c'è ${d.text} in ${xy(p)}; qui manca${estimate ? ` (dovrebbe stare più o meno in ${xy(estimate)})` : ""}. In ${this.refName} il contorno ha ${plural(n, "punto", "punti")} (senza contare le maniglie), qui ${m}.` +
            (d.type === "duplicate"
              ? ` È un punto doppio: probabilmente va tolto ${this.others}.`
              : d.type === "onLine"
                ? ` Non cambia la forma: aggiungi un punto qui sulla linea, oppure toglilo ${this.others}.`
                : ` Aggiungi il punto qui, oppure toglilo ${this.others}.`),
          marks: estimate ? [{ ...estimate, kind: "missing" }] : [],
          refMarks: [{ ...p, kind: "ref" }],
          refPoints: [p.i],
        });
      }
    }

    // Tratti dritti contro curvi
    for (const op of ops) {
      if (op.type !== "match") continue;
      const rs = rSegs[op.i];
      const ts = tSegs[op.j];
      const rk = segmentKind(rs);
      const tk = segmentKind(ts);
      if (rk === tk) continue;
      structural = true;
      const rEnd = nextOn(rSegs, op.i, rc.closed);
      const tEnd = nextOn(tSegs, op.j, tc.closed);
      let title;
      let detail;
      const tHidden = hiddenCurve(ts, tEnd);
      const rHidden = hiddenCurve(rs, rEnd);
      const hiddenText = (h) =>
        h === "retracted"
          ? "è una curva con le maniglie ritratte (nascoste dentro i punti): sembra dritta, ma ha due maniglie"
          : "è una curva con le maniglie sulla linea: sembra dritta, ma ha due maniglie";
      if (rk === "line" && tk !== "line") {
        title = `${label}: un tratto è curvo qui e dritto in ${this.refName}`;
        detail = tHidden
          ? `Qui il tratto da ${xy(ts.on)} a ${xy(tEnd)} ${hiddenText(tHidden)}. In ${this.refName} è una linea. Seleziona le due maniglie e cancellale (il tratto diventa una linea), oppure tira fuori le maniglie anche negli altri master.`
          : `Qui il tratto da ${xy(ts.on)} a ${xy(tEnd)} è una curva, in ${this.refName} una linea. Serve lo stesso tipo di tratto in tutti i master: aggiungi le maniglie là o toglile qui.`;
      } else if (rk !== "line" && tk === "line") {
        title = `${label}: un tratto è dritto qui e curvo in ${this.refName}`;
        detail = rHidden
          ? `Qui il tratto da ${xy(ts.on)} a ${xy(tEnd)} è una linea. In ${this.refName} ${hiddenText(rHidden)}: toglile là, o aggiungi le maniglie qui.`
          : `Qui il tratto da ${xy(ts.on)} a ${xy(tEnd)} è una linea, in ${this.refName} una curva. Serve lo stesso tipo di tratto in tutti i master.`;
      } else if (rk === "cubic" && tk.startsWith("quad")) {
        title = `${label}: una curva è quadratica qui e cubica in ${this.refName}`;
        detail = `Qui il tratto da ${xy(ts.on)} a ${xy(tEnd)} è una curva quadratica (TrueType), in ${this.refName} una curva cubica (PostScript, due maniglie). Ridisegna la curva qui con due maniglie.`;
      } else if (rk.startsWith("quad") && tk === "cubic") {
        title = `${label}: una curva è cubica qui e quadratica in ${this.refName}`;
        detail = `Qui il tratto da ${xy(ts.on)} a ${xy(tEnd)} è una curva cubica (due maniglie), in ${this.refName} una curva quadratica (TrueType).`;
      } else {
        title = `${label}: un tratto ha ${plural(ts.offs.length, "maniglia", "maniglie")} qui e ${rs.offs.length} in ${this.refName}`;
        detail = `Il tratto da ${xy(ts.on)} a ${xy(tEnd)}.`;
      }
      const marksOf = (seg, end, kind) =>
        seg.offs.length ? seg.offs.map((h) => ({ x: h.x, y: h.y, kind })) : end ? [{ ...mid(seg.on, end), kind }] : [];
      this.add({
        key: `contour:${tj}:kind:${op.j}:${rk}>${tk}`,
        title,
        detail,
        marks: marksOf(ts, tEnd, "bad"),
        points: [ts.on.i, ...ts.offs.map((h) => h.i), ...(tEnd ? [tEnd.i] : [])],
        refMarks: marksOf(rs, rEnd, "ref"),
        refPoints: [rs.on.i, ...rs.offs.map((h) => h.i), ...(rEnd ? [rEnd.i] : [])],
      });
    }

    // Punto iniziale e direzione
    const firstMatch = ops.find((op) => op.type === "match");
    if (!firstMatch) return;
    const tFirstOn = toSegments(tc)?.[0]?.on;
    const rFirstOn = rSegs[0].on;
    const matchOfRefStart = ops.find((op) => op.type === "match" && op.i === 0);
    const shouldStart = matchOfRefStart ? tSegs[matchOfRefStart.j].on : null;
    const startDiffers = !!shouldStart && !!tFirstOn && shouldStart !== tFirstOn && closed;
    const significant =
      a.identityMean === null || a.identityMean - a.bestMean > 0.12 || (!sameSig && a.structureOK);
    const isError = !rawSame && !sameSig && a.structureOK; // la struttura torna solo con un altro punto iniziale/direzione
    const level = isError ? "error" : "warning";
    if (a.reversed && (isError || significant)) {
      const area = contourArea(tc.pts);
      this.add({
        key: `contour:${tj}:direction`,
        level,
        title: `${label}: gira al contrario rispetto a ${this.refName}`,
        detail:
          `Qui i punti vanno in senso ${area > 0 ? "antiorario" : "orario"}, in ${this.refName} in senso ${area > 0 ? "orario" : "antiorario"}. ` +
          (isError ? "Per questo i punti non corrispondono. " : "Si interpola lo stesso, ma la forma si attorciglia durante l'interpolazione. ") +
          "Tasto destro sul contorno → «Inverti direzione del contorno» (Reverse Contour Direction), poi controlla il punto iniziale.",
        marks: [{ ...tc.pts[0], kind: "start" }],
        points: tc.pts.map((p) => p.i),
        refMarks: [{ ...rc.pts[0], kind: "ref" }],
      });
    } else if (startDiffers && (isError || significant)) {
      this.add({
        key: `contour:${tj}:start`,
        level,
        title: `${label}: il punto iniziale è diverso`,
        detail:
          `Qui il contorno comincia da ${xy(tFirstOn)}; in ${this.refName} comincia dal punto che qui è in ${xy(shouldStart)} (selezionato). ` +
          (isError ? "Per questo i punti non corrispondono. " : "Si interpola lo stesso, ma la forma si deforma durante l'interpolazione. ") +
          "Tasto destro sul punto selezionato → «Imposta punto iniziale» (Set Start Point).",
        marks: [
          { ...tFirstOn, kind: "start" },
          { ...shouldStart, kind: "bad" },
        ],
        points: [shouldStart.i],
        refMarks: [{ ...rFirstOn, kind: "ref" }],
        refPoints: [rFirstOn.i],
      });
    }
  }

  // Dove dovrebbe stare qui il punto i del riferimento: nella stessa
  // posizione rispetto ai punti vicini che hanno un corrispondente
  estimatePosition(a, i) {
    const { rSegs, tSegs, ops } = a;
    const matchOf = new Map(ops.filter((op) => op.type === "match").map((op) => [op.i, op.j]));
    const n = rSegs.length;
    let before = null;
    let after = null;
    for (let d = 1; d < n && (!before || !after); d++) {
      if (!before && matchOf.has((i - d + n) % n)) before = (i - d + n) % n;
      if (!after && matchOf.has((i + d) % n)) after = (i + d) % n;
    }
    if (before === null || after === null) return null;
    const r0 = rSegs[before].on;
    const r1 = rSegs[after].on;
    const t0 = tSegs[matchOf.get(before)].on;
    const t1 = tSegs[matchOf.get(after)].on;
    const p = rSegs[i].on;
    const len = dist(r0, r1);
    const t = len > 1e-6 ? Math.max(0, Math.min(1, ((p.x - r0.x) * (r1.x - r0.x) + (p.y - r0.y) * (r1.y - r0.y)) / (len * len))) : 0.5;
    // spostamento laterale proporzionale
    const base = { x: r0.x + t * (r1.x - r0.x), y: r0.y + t * (r1.y - r0.y) };
    const off = { x: p.x - base.x, y: p.y - base.y };
    const scale = len > 1e-6 ? dist(t0, t1) / len : 1;
    return { x: t0.x + t * (t1.x - t0.x) + off.x * scale, y: t0.y + t * (t1.y - t0.y) + off.y * scale };
  }
}

// ---------------------------------------------------------------------------
// Il controllo di un glifo
// ---------------------------------------------------------------------------

async function fontSources(fc) {
  try {
    return (await fc.getSources?.()) || fc.sources || {};
  } catch (error) {
    return fc.sources || {};
  }
}

function shortName(name, used) {
  let short =
    String(name)
      .split(/[\s_\-]+/)
      .filter(Boolean)
      .map((w) => w[0].toUpperCase())
      .join("") || String(name);
  if (used.has(short)) short = name;
  used.add(short);
  return short;
}

// I master attivi del glifo, raggruppati come fa Fontra (per posizione sugli
// assi discreti, se ce ne sono)
function glyphMasterGroups(varGlyph, sources) {
  const groups = [];
  let split = null;
  try {
    split = varGlyph._splitSourcesByDiscreteLocation?.();
  } catch (error) {
    split = null;
  }
  if (!split?.length) {
    split = [{ sources: varGlyph.sources.map((source, sourceIndex) => ({ source, sourceIndex })), defaultSourceIndex: null }];
  }
  for (const group of split) {
    const masters = [];
    const seen = new Set();
    const missingLayers = [];
    for (const { source, sourceIndex } of group.sources) {
      if (source.inactive) continue;
      const layer = varGlyph.glyph.layers[source.layerName];
      if (!layer) {
        missingLayers.push({ sourceIndex, name: source.name || source.layerName });
        continue;
      }
      if (seen.has(source.layerName)) continue;
      seen.add(source.layerName);
      let location = null;
      try {
        location = varGlyph.getDenseSourceLocationForSource(source);
      } catch (error) {
        location = source.location || {};
      }
      masters.push({
        sourceIndex,
        layerName: source.layerName,
        name: sources[source.locationBase]?.name || source.name || sources[source.layerName]?.name || source.layerName,
        location,
        glyph: layer.glyph,
        contours: readContours(layer.glyph.path),
        isDefault: sourceIndex === group.defaultSourceIndex,
      });
    }
    groups.push({ masters, missingLayers });
  }
  return groups;
}

function structureKey(master) {
  const g = master.glyph;
  return JSON.stringify([
    pathSignature(master.contours),
    (g.components || []).map((c) => c.name),
    (g.anchors || []).map((a) => a.name).sort(),
    [g.xAdvance, g.yAdvance, g.verticalOrigin].map((v) => v === undefined || v === null),
  ]);
}

function mergeProblems(list) {
  const merged = new Map();
  for (const { master, problem } of list) {
    const key = `${problem.level}|${problem.key}|${problem.title}`;
    if (!merged.has(key)) {
      merged.set(key, { ...problem, masters: [], perMaster: {} });
    }
    const m = merged.get(key);
    m.masters.push(master);
    m.perMaster[master.sourceIndex] = {
      marks: problem.marks,
      points: problem.points,
      selection: problem.selection,
      detail: problem.detail,
    };
  }
  return [...merged.values()];
}

// Risultato: { name, masters, reference, problems, errors, warnings, ok,
// single, statusBySource }
async function analyzeGlyph(fc, name, { sources = null, componentCache = null, depth = 0 } = {}) {
  sources = sources || (await fontSources(fc));
  const varGlyph = await fc.getGlyph(name);
  if (!varGlyph) return null;
  const result = { name, masters: [], problems: [], reference: null, statusBySource: {} };
  const groups = glyphMasterGroups(varGlyph, sources);
  const collected = [];
  const glyphProblems = [];

  // Fontra: stato di ogni master e problemi del modello
  let status = [];
  try {
    status = varGlyph.sourceInterpolationStatus || [];
  } catch (error) {
    status = [];
  }
  status.forEach((s, i) => {
    if (s?.error) result.statusBySource[i] = s.error;
  });
  let modelErrors = [];
  try {
    modelErrors = varGlyph.model?.getModelErrors?.() || [];
  } catch (error) {
    modelErrors = [{ message: error?.message || String(error) }];
  }

  for (const group of groups) {
    const masters = group.masters;
    for (const missing of group.missingLayers) {
      glyphProblems.push({
        key: `layer:${missing.sourceIndex}`,
        level: "error",
        title: `Il master «${missing.name}» non ha un livello nel glifo`,
        detail: "La sorgente del glifo punta a un livello (layer) che non esiste.",
      });
    }
    if (!masters.length) continue;
    result.masters.push(...masters);

    // Master nella stessa posizione
    const byLocation = new Map();
    for (const m of masters) {
      const key = JSON.stringify(Object.entries(m.location || {}).sort());
      if (!byLocation.has(key)) byLocation.set(key, []);
      byLocation.get(key).push(m);
    }
    for (const list of byLocation.values()) {
      if (list.length < 2) continue;
      glyphProblems.push({
        key: `location:${list.map((m) => m.sourceIndex).join(",")}`,
        level: "error",
        title: `Due master nella stessa posizione: ${list.map((m) => m.name).join(" e ")}`,
        detail: "Fontra non sa quale usare. Spostane uno o disattivalo.",
      });
    }
    if (masters.length < 2) continue;

    // Il riferimento: il gruppo di master con la stessa struttura più grande
    // (a parità, quello con il master predefinito)
    const clusters = new Map();
    for (const m of masters) {
      const key = structureKey(m);
      if (!clusters.has(key)) clusters.set(key, []);
      clusters.get(key).push(m);
    }
    const ranked = [...clusters.values()].sort(
      (a, b) => b.length - a.length || Number(b.some((m) => m.isDefault)) - Number(a.some((m) => m.isDefault))
    );
    const refCluster = ranked[0];
    const ref = refCluster.find((m) => m.isDefault) || refCluster[0];
    for (const m of masters) m.cluster = ranked.indexOf(clusters.get(structureKey(m)));
    result.reference = result.reference || ref;
    result.clusters = ranked.map((c) => c.map((m) => m.name));
    for (const m of masters) {
      if (m === ref) continue;
      const problems = new Diagnosis(ref, m, ref.name, refCluster.length).run();
      for (const problem of problems) collected.push({ master: m, problem });
    }
  }

  // Componenti che a loro volta non si interpolano
  const componentNames = new Set();
  for (const m of result.masters) for (const c of m.glyph.components || []) componentNames.add(c.name);
  if (componentNames.size && depth < 4) {
    const cache = componentCache || new Map();
    for (const cname of componentNames) {
      if (!(cname in (fc.glyphMap || {}))) {
        glyphProblems.push({
          key: `component-missing:${cname}`,
          level: "error",
          title: `Il componente «${cname}» non esiste`,
          detail: "Il glifo usa come componente un glifo che non c'è (rinominato o cancellato?).",
        });
        continue;
      }
      if (cname === name) continue;
      if (!cache.has(cname)) {
        cache.set(cname, null); // contro i giri infiniti
        try {
          cache.set(cname, await analyzeGlyph(fc, cname, { sources, componentCache: cache, depth: depth + 1 }));
        } catch (error) {
          cache.set(cname, null);
        }
      }
      const sub = cache.get(cname);
      if (sub && sub.errors) {
        // i master in cui il componente non va (stessi nomi dei master del font)
        const badNames = new Set(sub.problems.filter((p) => p.level === "error").flatMap((p) => p.masters.map((m) => m.name)));
        const detail = `Il problema è nel glifo «${cname}»: ${sub.problems.find((p) => p.level === "error")?.title || "aprilo per vederlo"}.`;
        const masters = result.masters.filter((m) => badNames.has(m.name));
        const perMaster = {};
        for (const m of masters) {
          const comps = (m.glyph.components || []).map((c, i) => ({ c, i })).filter(({ c }) => c.name === cname);
          perMaster[m.sourceIndex] = {
            marks: comps.map(({ c }) => ({ x: c.transformation?.translateX || 0, y: c.transformation?.translateY || 0, kind: "bad" })),
            points: [],
            selection: comps.map(({ i }) => `component/${i}`),
            detail,
          };
        }
        glyphProblems.push({
          key: `component-broken:${cname}`,
          level: "error",
          title: `Il componente «${cname}» non si interpola`,
          detail,
          openGlyph: cname,
          masters,
          perMaster,
        });
      }
    }
  }

  result.problems = mergeProblems(collected);

  // Quello che Fontra segnala e il confronto non ha spiegato
  const explained = new Set();
  for (const p of result.problems) if (p.level === "error") for (const m of p.masters) explained.add(m.sourceIndex);
  for (const p of glyphProblems) if (p.level === "error") explained.add("glyph");
  for (const [sourceIndex, message] of Object.entries(result.statusBySource)) {
    const m = result.masters.find((x) => x.sourceIndex === Number(sourceIndex));
    if (explained.has(Number(sourceIndex)) || explained.has("glyph")) continue;
    // Fontra usa come riferimento il master predefinito: se il diverso è lui,
    // gli errori di Fontra sono sugli altri master
    if (result.problems.some((p) => p.level === "error")) continue;
    glyphProblems.push({
      key: `fontra:${sourceIndex}`,
      level: "error",
      title: `Fontra segnala un problema in ${m ? m.name : `master ${sourceIndex}`}`,
      detail: `Messaggio di Fontra: «${message}». Il confronto punto per punto non ha trovato differenze: prova a ricaricare il glifo.`,
      masterIndex: Number(sourceIndex),
    });
  }
  const anyError = result.problems.some((p) => p.level === "error") || glyphProblems.some((p) => p.level === "error");
  for (const e of modelErrors) {
    // gli errori d'interpolazione Fontra li ripete qui: sono già spiegati sopra
    if (e.type === "interpolation-error") {
      if (anyError || glyphProblems.some((p) => p.key.startsWith("fontra:"))) continue;
      glyphProblems.push({
        key: `fontra:model:${e.message}`,
        level: "error",
        title: "Fontra segnala un problema di interpolazione",
        detail: `Messaggio di Fontra: «${e.message}». Il confronto punto per punto non ha trovato differenze: prova a ricaricare il glifo.`,
      });
      continue;
    }
    glyphProblems.push({
      key: `model:${e.message}`,
      level: e.type === "model-warning" ? "warning" : "error",
      title: "Problema con le posizioni dei master",
      detail: `Messaggio di Fontra: «${e.message}».`,
    });
  }
  for (const p of glyphProblems) {
    result.problems.push({ marks: [], points: [], refMarks: [], refPoints: [], selection: [], masters: [], perMaster: {}, ...p });
  }

  // Prima gli errori, poi gli avvisi; prima i contorni
  result.problems.sort((a, b) => (a.level === b.level ? 0 : a.level === "error" ? -1 : 1));
  result.errors = result.problems.filter((p) => p.level === "error").length;
  result.warnings = result.problems.filter((p) => p.level === "warning").length;
  result.ok = !result.errors;
  result.single = result.masters.length < 2;
  // stato di ogni master: "ref", "ok", "warning", "error"
  result.masterState = {};
  for (const m of result.masters) {
    const own = result.problems.filter((p) => p.masters.includes(m));
    result.masterState[m.sourceIndex] =
      m === result.reference ? "ref" : own.some((p) => p.level === "error") ? "error" : own.length ? "warning" : "ok";
  }
  return result;
}

// ---------------------------------------------------------------------------
// Pannello (editor)
// ---------------------------------------------------------------------------

const PANEL_CSS = `
  :host { all: initial; }
  .panel {
    position: fixed; z-index: 30; width: 360px;
    font-family: fontra-ui-regular, -apple-system, system-ui, sans-serif; font-size: 12px;
    color: var(--ui-element-foreground-color, #222);
    background: var(--ui-element-background-color, #fff);
    border-radius: 10px; box-shadow: 0 4px 18px #0003, 0 0 0 0.5px #0003;
    display: flex; flex-direction: column; max-height: calc(100vh - 120px);
  }
  .header { display: flex; align-items: center; gap: 6px; padding: 7px 8px 4px; cursor: grab; user-select: none; }
  .header:active { cursor: grabbing; }
  .header .title { flex: 1; font-weight: bold; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .header button { border: none; background: transparent; color: inherit; cursor: pointer; font-size: 14px; opacity: 0.6; padding: 0 4px; }
  .header button:hover { opacity: 1; }
  .body { display: flex; flex-direction: column; gap: 7px; padding: 0 9px 9px; min-height: 0; }
  .summary { line-height: 1.45; }
  .summary b.ok { color: #15803d; }
  .summary b.bad { color: #c92a2a; }
  .summary b.warn { color: #b45309; }
  .muted { opacity: 0.6; }
  .grid { border-collapse: separate; border-spacing: 3px; font-size: 11px; }
  .grid th { font-weight: normal; opacity: 0.55; padding: 0 3px; text-align: right; }
  .cell {
    min-width: 34px; text-align: center; padding: 3px 4px; border-radius: 5px; cursor: pointer;
    background: #8881; border: 1.5px solid transparent;
  }
  .cell.ok { background: #16a34a22; color: #15803d; }
  .cell.ref { background: #3b82f622; color: #1d4ed8; }
  .cell.warning { background: #f59f0026; color: #b45309; }
  .cell.error { background: #e0313126; color: #c92a2a; font-weight: bold; }
  .cell.current { border-color: currentColor; }
  .cell:hover { filter: brightness(0.95); }
  .chips { display: flex; flex-wrap: wrap; gap: 3px; }
  .list { overflow: auto; min-height: 40px; max-height: 46vh; display: flex; flex-direction: column; gap: 4px; }
  .problem { border-radius: 7px; padding: 6px 8px; background: #8881; cursor: pointer; line-height: 1.4; border: 1.5px solid transparent; }
  .problem:hover { background: #8882; }
  .problem.active { border-color: #3b82f6; background: #3b82f614; }
  .problem .t { display: flex; gap: 6px; align-items: baseline; }
  .problem .n {
    flex: none; width: 17px; height: 17px; border-radius: 9px; color: #fff; font-size: 10.5px; line-height: 17px;
    text-align: center; background: #e03131; font-weight: bold;
  }
  .problem.warning .n { background: #f08c00; }
  .problem .d { margin: 3px 0 0 23px; opacity: 0.8; display: none; }
  .problem.active .d { display: block; }
  .problem .ms { margin: 3px 0 0 23px; display: flex; flex-wrap: wrap; gap: 3px; }
  .m { color: #2563eb; padding: 0 5px; border-radius: 4px; background: #3b82f614; cursor: pointer; }
  .m:hover { text-decoration: underline; }
  .m.here { font-weight: bold; }
  .glyphlink { color: #2563eb; cursor: pointer; text-decoration: underline; }
  .foot { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .foot label { display: flex; gap: 4px; align-items: center; cursor: pointer; }
  .foot .sp { flex: 1; }
  button.b {
    font: inherit; color: inherit; border-radius: 5px; border: 1px solid #8884;
    background: transparent; padding: 2px 8px; cursor: pointer;
  }
  button.b:hover { background: #8882; }
  .note { border-radius: 6px; background: #f59f0018; padding: 5px 8px; line-height: 1.4; }
  [hidden] { display: none !important; }
`;

class PanelElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `
      <style>${PANEL_CSS}</style>
      <div class="panel">
        <div class="header"><span class="title" id="title">Interpolazione</span><button id="close" title="Chiudi">×</button></div>
        <div class="body">
          <div class="summary" id="summary"></div>
          <div id="grid"></div>
          <div class="note" id="note" hidden></div>
          <div class="list" id="list"></div>
          <div class="foot">
            <label title="Mostra sul disegno i numeri dei contorni e dei punti, il punto iniziale e la direzione"><input type="checkbox" id="numbers"> Numeri dei punti</label>
            <span class="sp"></span>
            <button class="b" id="recheck" title="Rifai il controllo di questo glifo">Ricontrolla</button>
            <button class="b" id="font" title="Controlla tutti i glifi del font">Tutto il font…</button>
          </div>
        </div>
      </div>`;
    this.$ = (sel) => this.shadowRoot.querySelector(sel);
  }
}
if (!customElements.get(PANEL_TAG)) customElements.define(PANEL_TAG, PanelElement);

const BADGE_CSS = `
  :host { all: initial; }
  .badge {
    position: fixed; z-index: 29; display: flex; align-items: center; gap: 5px;
    font-family: fontra-ui-regular, -apple-system, system-ui, sans-serif; font-size: 11.5px;
    padding: 3px 9px 3px 7px; border-radius: 12px; cursor: pointer; user-select: none;
    background: var(--ui-element-background-color, #fff); color: var(--ui-element-foreground-color, #222);
    box-shadow: 0 1px 6px #0002, 0 0 0 0.5px #0003;
  }
  .badge:hover { filter: brightness(0.97); }
  .dot { width: 8px; height: 8px; border-radius: 4px; background: #adb5bd; }
  .ok .dot { background: #2f9e44; }
  .warning .dot { background: #f08c00; }
  .error .dot { background: #e03131; }
  .error { color: #c92a2a; font-weight: bold; }
  [hidden] { display: none !important; }
`;

class BadgeElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `<style>${BADGE_CSS}</style><div class="badge" id="badge" title="Controlla interpolazione: clicca per i dettagli"><span class="dot"></span><span id="text"></span></div>`;
    this.$ = (sel) => this.shadowRoot.querySelector(sel);
  }
}
if (!customElements.get(BADGE_TAG)) customElements.define(BADGE_TAG, BadgeElement);

// ---------------------------------------------------------------------------
// Plugin nell'editor
// ---------------------------------------------------------------------------

class InterpolationCheckEditor {
  constructor(editor) {
    this.editor = editor;
    this.fc = editor.fontController;
    this.sc = editor.sceneController;
    this.settings = { open: false, x: null, y: null, numbers: false, ...loadJSON(SETTINGS_KEY, {}) };
    this.result = null;
    this.active = null; // indice del problema scelto

    this.badge = document.createElement(BADGE_TAG);
    this.badge.hidden = true;
    document.body.appendChild(this.badge);
    this.badge.$("#badge").addEventListener("click", () => this.toggle());

    this.panel = document.createElement(PANEL_TAG);
    this.panel.hidden = true;
    document.body.appendChild(this.panel);
    this.setupPanel();

    this.installLayer();
    this.installMenus();
    this.linkOverviewWindows();

    const settingsController = editor.sceneSettingsController;
    settingsController?.addKeyListener?.(["selectedGlyphName", "selectedGlyph"], () => this.schedule(50));
    settingsController?.addKeyListener?.(["fontLocationSourceMapped", "fontLocationSource", "glyphLocation"], () => this.locationChanged());
    this.fc.addChangeListener({ glyphs: null }, () => this.schedule(300), false);
    this.fc.addChangeListener({ sources: null }, () => this.schedule(300), false);
    window.addEventListener("resize", () => this.placeBadge());
    setInterval(() => this.placeBadge(), 1000);
    this.schedule(500);
  }

  // --- disegno sul canvas ---------------------------------------------------------

  installLayer() {
    const layers = this.editor.visualizationLayers;
    if (!layers?.definitions) {
      console.warn("[Controlla interpolazione] Livelli di disegno di Fontra non trovati: niente segni sul disegno.");
      return;
    }
    if (layers.definitions.some((d) => d.identifier === LAYER_ID)) return;
    layers.definitions.push({
      identifier: LAYER_ID,
      name: "Controlla interpolazione",
      selectionFunc: (e) => e.glyphsBySelectionMode?.editing || [],
      userSwitchable: false,
      zIndex: 700,
      screenParameters: { radius: 9, strokeWidth: 2, fontSize: 11, small: 9.5 },
      draw: (args) => {
        try {
          this.drawOverlay(args);
        } catch (error) {
          console.warn("[Controlla interpolazione]", error);
        }
      },
    });
    layers.visibleLayerIds = new Set([...layers.visibleLayerIds, LAYER_ID]);
  }

  requestDraw() {
    try {
      this.editor.visualizationLayers?.requestUpdate?.();
      this.editor.canvasController?.requestUpdate?.();
    } catch (error) {
      // ignora
    }
  }

  currentSourceIndex(positionedGlyph = null) {
    const pg = positionedGlyph || this.sc.sceneModel?.getSelectedPositionedGlyph?.();
    const glyph = pg?.glyph;
    if (!glyph || glyph.layerName === undefined || glyph.layerName === null) return null;
    return glyph.sourceIndex ?? null;
  }

  drawOverlay({ context, positionedGlyph, parameters }) {
    const glyph = positionedGlyph?.glyph;
    if (!glyph) return;
    const sourceIndex = this.currentSourceIndex(positionedGlyph);
    const showNumbers = this.settings.numbers && !this.panel.hidden;
    if (showNumbers) this.drawNumbers(context, glyph, parameters);
    const result = this.result;
    if (!result || result.name !== glyph.name || this.panel.hidden || sourceIndex === null) return;
    const isRef = result.reference?.sourceIndex === sourceIndex;
    result.problems.forEach((problem, index) => {
      const own = problem.perMaster?.[sourceIndex];
      const marks = own ? own.marks : isRef ? problem.refMarks : [];
      if (!marks?.length) return;
      const active = this.active === index;
      for (const mark of marks) this.drawMark(context, mark, index + 1, active, problem.level, parameters);
    });
  }

  drawMark(context, mark, number, active, level, parameters) {
    const radius = Math.max(parameters.radius * (active ? 1.5 : 1), mark.r ? mark.r + parameters.radius * 0.6 : 0);
    const color =
      mark.kind === "ref" ? "#2563eb" : mark.kind === "start" ? "#7048e8" : level === "warning" ? "#f08c00" : "#e03131";
    context.save();
    context.lineWidth = parameters.strokeWidth * (active ? 1.4 : 1);
    context.strokeStyle = color;
    context.fillStyle = color + (active ? "2e" : "1a");
    if (mark.kind === "missing") context.setLineDash([parameters.strokeWidth * 2.5, parameters.strokeWidth * 2]);
    context.beginPath();
    context.arc(mark.x, mark.y, radius, 0, 2 * Math.PI);
    context.fill();
    context.stroke();
    context.setLineDash([]);
    // il numero del problema, come nel pannello
    const label = mark.kind === "start" ? "inizio" : mark.label ? `${number} #${mark.label}` : String(number);
    context.translate(mark.x + radius * 0.75, mark.y + radius * 0.75);
    context.scale(1, -1);
    context.font = `bold ${parameters.fontSize}px fontra-ui-regular, -apple-system, sans-serif`;
    const width = context.measureText(label).width;
    const h = parameters.fontSize * 1.35;
    context.fillStyle = color;
    context.beginPath();
    context.roundRect?.(-1, -h, width + parameters.fontSize * 0.8, h, h / 2);
    if (!context.roundRect) context.rect(-1, -h, width + parameters.fontSize * 0.8, h);
    context.fill();
    context.fillStyle = "#fff";
    context.textBaseline = "middle";
    context.fillText(label, parameters.fontSize * 0.4 - 1, -h / 2);
    context.restore();
  }

  // Numero del contorno al punto iniziale, freccia della direzione, numero
  // di ogni punto sul contorno
  drawNumbers(context, glyph, parameters) {
    const contours = readContours(glyph.instance?.path);
    const dark = !!this.editor.visualizationLayers?.darkTheme;
    context.save();
    context.font = `${parameters.small}px fontra-ui-regular, -apple-system, sans-serif`;
    contours.forEach((contour, ci) => {
      let onIndex = 0;
      contour.pts.forEach((p, k) => {
        if (p.t !== 0) return;
        const text = String(++onIndex);
        context.save();
        context.translate(p.x, p.y);
        context.scale(1, -1);
        context.fillStyle = dark ? "#ffffffb0" : "#00000090";
        context.fillText(text, parameters.radius * 0.5, -parameters.radius * 0.4);
        context.restore();
      });
      const first = contour.pts[0];
      if (!first) return;
      // freccia nella direzione del contorno
      const next = contour.pts[1] || first;
      const angle = Math.atan2(next.y - first.y, next.x - first.x);
      const len = parameters.radius * 2.2;
      context.save();
      context.strokeStyle = "#7048e8";
      context.fillStyle = "#7048e8";
      context.lineWidth = parameters.strokeWidth;
      context.beginPath();
      context.arc(first.x, first.y, parameters.radius * 0.8, 0, 2 * Math.PI);
      context.stroke();
      const tip = { x: first.x + Math.cos(angle) * len, y: first.y + Math.sin(angle) * len };
      context.beginPath();
      context.moveTo(first.x, first.y);
      context.lineTo(tip.x, tip.y);
      context.stroke();
      context.beginPath();
      context.moveTo(tip.x, tip.y);
      context.lineTo(tip.x - Math.cos(angle - 0.5) * len * 0.4, tip.y - Math.sin(angle - 0.5) * len * 0.4);
      context.lineTo(tip.x - Math.cos(angle + 0.5) * len * 0.4, tip.y - Math.sin(angle + 0.5) * len * 0.4);
      context.closePath();
      context.fill();
      context.translate(first.x, first.y);
      context.scale(1, -1);
      context.font = `bold ${parameters.fontSize}px fontra-ui-regular, -apple-system, sans-serif`;
      context.fillText(`c${ci + 1}`, -parameters.radius * 2.6, parameters.radius * 1.6);
      context.restore();
    });
    context.restore();
  }

  // --- etichetta e pannello -------------------------------------------------------

  placeBadge() {
    const canvas = this.editor.canvasController?.canvas;
    const box = this.badge.$("#badge");
    if (!canvas || !box) return;
    const rect = canvas.getBoundingClientRect();
    box.style.left = `${Math.round(rect.left + 52)}px`;
    box.style.top = `${Math.round(rect.top + 12)}px`;
  }

  updateBadge() {
    const box = this.badge.$("#badge");
    const text = this.badge.$("#text");
    const r = this.result;
    const name = this.sc.sceneSettings?.selectedGlyphName;
    if (!name || !r || r.name !== name) {
      this.badge.hidden = !name;
      box.className = "badge";
      text.textContent = "Interpolazione…";
      this.placeBadge();
      return;
    }
    this.badge.hidden = false;
    if (r.single) {
      box.className = "badge";
      text.textContent = "Un solo master";
    } else if (r.errors) {
      box.className = "badge error";
      text.textContent = `Non si interpola · ${plural(r.errors, "problema", "problemi")}`;
    } else if (r.warnings) {
      box.className = "badge warning";
      text.textContent = `Si interpola · ${plural(r.warnings, "avviso", "avvisi")}`;
    } else {
      box.className = "badge ok";
      text.textContent = "Si interpola";
    }
    this.placeBadge();
  }

  toggle() {
    if (this.panel.hidden) this.open();
    else this.close();
  }

  open() {
    this.panel.hidden = false;
    this.settings.open = true;
    saveJSON(SETTINGS_KEY, this.settings);
    this.placePanel();
    this.render();
    this.requestDraw();
  }

  close() {
    this.panel.hidden = true;
    this.settings.open = false;
    saveJSON(SETTINGS_KEY, this.settings);
    this.requestDraw();
  }

  placePanel() {
    const box = this.panel.$(".panel");
    const canvas = this.editor.canvasController?.canvas?.getBoundingClientRect();
    const x = this.settings.x ?? (canvas ? canvas.left + 52 : 80);
    const y = this.settings.y ?? (canvas ? canvas.top + 44 : 96);
    box.style.left = `${Math.max(0, Math.min(x, window.innerWidth - 120))}px`;
    box.style.top = `${Math.max(30, Math.min(y, window.innerHeight - 80))}px`;
  }

  setupPanel() {
    const $ = this.panel.$;
    const header = $(".header");
    let start = null;
    header.addEventListener("pointerdown", (event) => {
      if (event.target.closest("button")) return;
      const box = $(".panel").getBoundingClientRect();
      start = { x: event.clientX, y: event.clientY, left: box.left, top: box.top };
      header.setPointerCapture(event.pointerId);
    });
    header.addEventListener("pointermove", (event) => {
      if (!start) return;
      this.settings.x = start.left + event.clientX - start.x;
      this.settings.y = start.top + event.clientY - start.y;
      this.placePanel();
    });
    const end = () => {
      if (!start) return;
      start = null;
      saveJSON(SETTINGS_KEY, this.settings);
    };
    header.addEventListener("pointerup", end);
    header.addEventListener("pointercancel", end);
    $("#close").addEventListener("click", () => this.close());
    $("#numbers").checked = !!this.settings.numbers;
    $("#numbers").addEventListener("change", () => {
      this.settings.numbers = $("#numbers").checked;
      saveJSON(SETTINGS_KEY, this.settings);
      this.requestDraw();
    });
    $("#recheck").addEventListener("click", () => this.check());
    $("#font").addEventListener("click", () => this.openFontDialog());
    this.panel.shadowRoot.addEventListener("click", (event) => {
      const glyphLink = event.target.closest("[data-open-glyph]");
      if (glyphLink) {
        event.stopPropagation();
        this.openGlyph(glyphLink.dataset.openGlyph, null);
        return;
      }
      const master = event.target.closest("[data-source]");
      const problem = event.target.closest("[data-problem]");
      if (master) {
        event.stopPropagation();
        const index = problem ? Number(problem.dataset.problem) : null;
        if (index !== null) this.active = index;
        this.goTo(Number(master.dataset.source), index);
        return;
      }
      if (problem) {
        const index = Number(problem.dataset.problem);
        const p = this.result?.problems[index];
        if (!p) return;
        this.active = index;
        // il master del problema (quello in cui sei, se è tra quelli)
        const here = this.currentSourceIndex();
        const sourceIndex = p.masters.some((m) => m.sourceIndex === here)
          ? here
          : p.masters[0]?.sourceIndex ?? (p.refMarks?.length ? this.result.reference?.sourceIndex : p.masterIndex ?? null);
        if (sourceIndex !== null && sourceIndex !== undefined) this.goTo(sourceIndex, index);
        else this.render();
      }
    });
    for (const input of this.panel.shadowRoot.querySelectorAll("input")) {
      input.addEventListener("keydown", (event) => event.stopPropagation());
    }
  }

  installMenus() {
    const original = this.editor.getViewMenuItems;
    if (typeof original === "function") {
      const plugin = this;
      this.editor.getViewMenuItems = (...args) => [
        ...(original.apply(this.editor, args) || []),
        { title: "-" },
        {
          title: VIEW_MENU_TITLE,
          get checked() {
            return !plugin.panel.hidden;
          },
          enabled: () => true,
          callback: () => plugin.toggle(),
        },
      ];
    }
    addToFileMenu([{ title: MENU_TITLE, callback: () => this.openFontDialog() }]);
  }

  // --- controllo ---------------------------------------------------------------------

  schedule(ms = 200) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.check(), ms);
  }

  async check() {
    const name = this.sc.sceneSettings?.selectedGlyphName;
    const token = (this.token = (this.token || 0) + 1);
    if (!name || !(name in (this.fc.glyphMap || {}))) {
      this.result = null;
      this.active = null;
      this.updateBadge();
      this.render();
      this.requestDraw();
      return;
    }
    let result = null;
    try {
      result = await analyzeGlyph(this.fc, name);
    } catch (error) {
      console.error("[Controlla interpolazione]", error);
    }
    if (token !== this.token) return;
    if (this.result?.name !== name) this.active = null;
    else if (this.active !== null && this.result?.problems[this.active]) {
      // stesso problema dopo una modifica, se c'è ancora
      const key = this.result.problems[this.active].key;
      const index = result?.problems.findIndex((p) => p.key === key) ?? -1;
      this.active = index >= 0 ? index : null;
    }
    this.result = result;
    this.updateBadge();
    if (this.settings.open && this.panel.hidden && result) this.open();
    else this.render();
    this.requestDraw();
  }

  locationChanged() {
    clearTimeout(this.locationTimer);
    this.locationTimer = setTimeout(() => {
      this.render();
      this.requestDraw();
    }, 60);
  }

  // --- pannello: contenuto ----------------------------------------------------------

  masterGridHTML(result) {
    const here = this.currentSourceIndex();
    const axes = (this.fc.fontAxesSourceSpace || []).filter((a) => a.minValue !== a.maxValue);
    const used = new Set();
    const cell = (m) => {
      if (!m) return "<td></td>";
      const state = result.masterState[m.sourceIndex] || "ok";
      const short = shortName(m.name, used);
      const tip = { ref: "riferimento", ok: "uguale al riferimento", warning: "si interpola, con avvisi", error: "non si interpola" }[state];
      return `<td><div class="cell ${state} ${m.sourceIndex === here ? "current" : ""}" data-source="${m.sourceIndex}" title="${escapeHTML(`${m.name}: ${tip}`)}">${escapeHTML(short)}${state === "ref" ? " ●" : ""}</div></td>`;
    };
    const masters = result.masters;
    if (axes.length === 2 && masters.length > 1) {
      const [a, b] = axes;
      const rows = [...new Set(masters.map((m) => m.location?.[a.name]))].sort((x, y) => x - y);
      const cols = [...new Set(masters.map((m) => m.location?.[b.name]))].sort((x, y) => x - y);
      const fits = rows.length * cols.length <= 36 && masters.every((m) => masters.filter((o) => o.location?.[a.name] === m.location?.[a.name] && o.location?.[b.name] === m.location?.[b.name]).length === 1);
      if (fits) {
        let html = `<table class="grid"><tr><th></th>${cols.map((c) => `<th style="text-align:center">${escapeHTML(c)}</th>`).join("")}</tr>`;
        for (const r of rows) {
          html += `<tr><th>${escapeHTML(r)}</th>`;
          for (const c of cols) html += cell(masters.find((m) => m.location?.[a.name] === r && m.location?.[b.name] === c));
          html += "</tr>";
        }
        return html + "</table>";
      }
    }
    return `<div class="chips">${masters.map((m) => cell(m).replace(/^<td>|<\/td>$/g, "")).join("")}</div>`;
  }

  render() {
    if (this.panel.hidden) return;
    const $ = this.panel.$;
    const r = this.result;
    const name = this.sc.sceneSettings?.selectedGlyphName;
    $("#title").textContent = name ? `Interpolazione · ${name}` : "Interpolazione";
    $("#note").hidden = true;
    if (!name) {
      $("#summary").innerHTML = `<span class="muted">Seleziona un glifo.</span>`;
      $("#grid").innerHTML = "";
      $("#list").innerHTML = "";
      return;
    }
    if (!r || r.name !== name) {
      $("#summary").innerHTML = `<span class="muted">Controllo…</span>`;
      $("#grid").innerHTML = "";
      $("#list").innerHTML = "";
      return;
    }
    const total = r.masters.length;
    if (r.single) {
      $("#summary").innerHTML = `Il glifo ha un solo master: non c'è niente da interpolare.`;
      $("#grid").innerHTML = "";
      $("#list").innerHTML = "";
      return;
    }
    const ref = r.reference;
    const same = r.clusters?.[0]?.length || 1;
    let summary;
    if (r.errors) {
      summary = `<b class="bad">Non si interpola.</b> ${plural(r.errors, "problema", "problemi")}${r.warnings ? ` e ${plural(r.warnings, "avviso", "avvisi")}` : ""}.`;
    } else if (r.warnings) {
      summary = `<b class="warn">Si interpola</b>, ma con ${plural(r.warnings, "avviso", "avvisi")}: la forma può deformarsi tra un master e l'altro.`;
    } else {
      summary = `<b class="ok">Si interpola.</b> I ${total} master corrispondono punto per punto.`;
    }
    if (ref && (r.errors || r.warnings)) {
      summary += ` <span class="muted">Ogni master è confrontato con <b>${escapeHTML(ref.name)}</b> (●)${same > 1 ? `: ${same} master su ${total} hanno la sua stessa struttura` : ""}.</span>`;
    }
    $("#summary").innerHTML = summary;
    $("#grid").innerHTML = this.masterGridHTML(r);

    const here = this.currentSourceIndex();
    if (here === null && r.problems.length) {
      $("#note").hidden = false;
      $("#note").textContent = "Sei in una posizione intermedia: scegli un master (qui sopra o in un problema) per vedere i segni sul disegno.";
    }
    const html = r.problems
      .map((p, index) => {
        const masters = p.masters
          .map((m) => {
            const own = p.perMaster?.[m.sourceIndex];
            const where = own?.marks?.[0] && own.marks[0].kind !== "missing" ? ` <span class="muted">${xy(own.marks[0])}</span>` : "";
            return `<span class="m ${m.sourceIndex === here ? "here" : ""}" data-source="${m.sourceIndex}" title="Vai a ${escapeHTML(m.name)}">${escapeHTML(m.name)}${where}</span>`;
          })
          .join("");
        const refLink =
          p.refMarks?.length && ref
            ? `<span class="m ${ref.sourceIndex === here ? "here" : ""}" data-source="${ref.sourceIndex}" title="Vai al riferimento">in ${escapeHTML(ref.name)} ●</span>`
            : "";
        const own = p.perMaster?.[here] || p.perMaster?.[p.masters[0]?.sourceIndex];
        const detail = own?.detail || p.detail || "";
        const open = p.openGlyph ? ` <span class="glyphlink" data-open-glyph="${escapeHTML(p.openGlyph)}">Apri «${escapeHTML(p.openGlyph)}»</span>` : "";
        return (
          `<div class="problem ${p.level} ${this.active === index ? "active" : ""}" data-problem="${index}">` +
          `<div class="t"><span class="n">${index + 1}</span><span>${escapeHTML(p.title)}</span></div>` +
          `<div class="d">${escapeHTML(detail)}${open}</div>` +
          (masters || refLink ? `<div class="ms">${masters}${refLink}</div>` : "") +
          `</div>`
        );
      })
      .join("");
    $("#list").innerHTML = html || "";
    $("#list").hidden = !html;
    const active = $("#list").querySelector(".problem.active");
    active?.scrollIntoView({ block: "nearest" });
  }

  // --- vai al problema -----------------------------------------------------------

  async goTo(sourceIndex, problemIndex) {
    const r = this.result;
    if (!r) return;
    try {
      if (this.currentSourceIndex() !== sourceIndex) await this.sc.setLocationFromSourceIndex(sourceIndex);
    } catch (error) {
      console.warn("[Controlla interpolazione]", error);
    }
    await sleep(60);
    const problem = problemIndex !== null && problemIndex !== undefined ? r.problems[problemIndex] : null;
    this.render();
    this.requestDraw();
    if (!problem) return;
    const isRef = r.reference?.sourceIndex === sourceIndex && !problem.perMaster?.[sourceIndex];
    const own = problem.perMaster?.[sourceIndex];
    const marks = own ? own.marks : isRef ? problem.refMarks : [];
    const points = own ? own.points : isRef ? problem.refPoints : [];
    const selection = new Set([...(points || []).map((i) => `point/${i}`), ...((own?.selection) || [])]);
    try {
      const pg = this.sc.sceneModel.getSelectedPositionedGlyph();
      if (pg && !this.sc.sceneSettings.selectedGlyph?.isEditing) {
        this.sc.sceneSettings.selectedGlyph = { ...this.sc.sceneSettings.selectedGlyph, isEditing: true };
        await sleep(30);
      }
      this.sc.selection = selection;
    } catch (error) {
      console.warn("[Controlla interpolazione]", error);
    }
    if (marks?.length) this.zoomTo(marks);
    this.requestDraw();
  }

  // Porta i segni in vista: nella parte del canvas non coperta dal pannello,
  // senza cambiare lo zoom se non serve
  zoomTo(marks) {
    try {
      const pg = this.sc.sceneModel.getSelectedPositionedGlyph();
      const canvas = this.editor.canvasController?.canvas;
      const view = this.sc.sceneSettings.viewBox;
      if (!pg || !canvas || !view) return;
      const pts = marks.flatMap((m) => (m.r ? [{ x: m.x - m.r, y: m.y - m.r }, { x: m.x + m.r, y: m.y + m.r }] : [m]));
      const box = boxOf(pts.map((p) => ({ x: p.x + pg.x, y: p.y + pg.y })));
      const rect = canvas.getBoundingClientRect();
      const cw = rect.width;
      const ch = rect.height;
      if (!cw || !ch) return;
      // la parte libera del canvas (in pixel, dal bordo sinistro del canvas)
      let freeLeft = 60;
      let freeRight = cw - 60;
      if (!this.panel.hidden) {
        const pr = this.panel.$(".panel").getBoundingClientRect();
        if (pr.right > rect.left && pr.left < rect.right) {
          if (pr.left + pr.width / 2 < rect.left + cw / 2) freeLeft = Math.max(freeLeft, pr.right - rect.left + 20);
          else freeRight = Math.min(freeRight, pr.left - rect.left - 20);
        }
      }
      if (freeRight - freeLeft < 200) {
        freeLeft = 60;
        freeRight = cw - 60;
      }
      const upm = this.fc.unitsPerEm || 1000;
      // unità per pixel adesso (Fontra adatta la vista al canvas)
      let scale = Math.max((view.xMax - view.xMin) / cw, (view.yMax - view.yMin) / ch);
      const cx = (view.xMin + view.xMax) / 2;
      const cy = (view.yMin + view.yMax) / 2;
      const toScreen = (x, y) => ({ x: (x - (cx - (cw * scale) / 2)) / scale, y: (cy + (ch * scale) / 2 - y) / scale });
      const a = toScreen(box.xMin, box.yMax);
      const b = toScreen(box.xMax, box.yMin);
      const margin = 40;
      const visible = a.x > freeLeft + margin && b.x < freeRight - margin && a.y > margin && b.y < ch - margin;
      const tooFar = ch * scale > 2.5 * upm;
      if (visible && !tooFar) return;
      if (tooFar) scale = (1.4 * upm) / ch;
      // i segni devono stare nella parte libera
      const needed = Math.max((box.xMax - box.xMin) / ((freeRight - freeLeft) * 0.8), (box.yMax - box.yMin) / (ch * 0.8));
      if (needed > scale) scale = needed;
      const mx = (box.xMin + box.xMax) / 2;
      const my = (box.yMin + box.yMax) / 2;
      const fx = (freeLeft + freeRight) / 2;
      const xMin = mx - fx * scale;
      const yMax = my + (ch / 2) * scale;
      this.sc.autoViewBox = false;
      this.sc.sceneSettings.viewBox = { xMin, yMin: yMax - ch * scale, xMax: xMin + cw * scale, yMax };
    } catch (error) {
      console.warn("[Controlla interpolazione]", error);
    }
  }

  async openGlyph(name, sourceIndex) {
    const cp = this.fc.glyphMap[name]?.[0];
    const info = cp !== undefined ? { glyphName: name, character: String.fromCodePoint(cp) } : { glyphName: name };
    const settings = this.sc.sceneSettings;
    settings.characterLines = [[info]];
    await sleep(150);
    settings.selectedGlyph = { lineIndex: 0, glyphIndex: 0, isEditing: true };
    this.sc.autoViewBox = true;
    if (sourceIndex !== null && sourceIndex !== undefined) {
      await sleep(100);
      try {
        await this.sc.setLocationFromSourceIndex(sourceIndex);
      } catch (error) {
        console.warn("[Controlla interpolazione]", error);
      }
    }
    if (this.panel.hidden) this.open();
    this.schedule(50);
  }

  openFontDialog() {
    new FontCheckDialog({
      fc: this.fc,
      minimizeOnOpen: true,
      openGlyph: (name, sourceIndex) => this.openGlyph(name, sourceIndex),
    }).open();
  }

  // Fontra carica i plugin solo nell'editor: il modulo si installa anche nella
  // panoramica che ha aperto l'editor (o che si apre dal menu Font).
  linkOverviewWindows() {
    this.overviewWindows = new Set();
    try {
      if (window.opener) this.overviewWindows.add(window.opener);
    } catch (error) {
      // finestra di un altro sito: ignorata
    }
    const originalOpen = window.open;
    const windows = this.overviewWindows;
    const plugin = this;
    window.open = function (...args) {
      const opened = originalOpen.apply(this, args);
      if (opened && /fontoverview/.test(`${args[0] ?? ""} ${args[1] ?? ""}`)) {
        windows.add(opened);
        setTimeout(() => plugin.installInOverviews(), 500);
      }
      return opened;
    };
    this.installInOverviews();
    setInterval(() => this.installInOverviews(), OVERVIEW_POLL_MS);
  }

  installInOverviews() {
    const project = new URL(window.location.href).searchParams.get("project");
    for (const win of this.overviewWindows) {
      try {
        if (!win || win.closed) {
          this.overviewWindows.delete(win);
          continue;
        }
        if (win[OVERVIEW_KEY] || !win.fontOverviewController) continue;
        if (new URL(win.location.href).searchParams.get("project") !== project) continue;
        win[OVERVIEW_KEY] = "loading";
        const script = win.document.createElement("script");
        script.type = "module";
        script.textContent =
          `import(${JSON.stringify(import.meta.url)})` +
          `.then((m) => m.startOverview(window.fontOverviewController))` +
          `.catch((e) => console.error("[Controlla interpolazione]", e));`;
        win.document.head.appendChild(script);
      } catch (error) {
        // finestra non raggiungibile
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Controllo di tutto il font
// ---------------------------------------------------------------------------

const DIALOG_CSS = `
  :host { all: initial; }
  .overlay {
    position: fixed; inset: 0; z-index: 1000; background: #0006;
    display: flex; align-items: center; justify-content: center;
    font-family: fontra-ui-regular, -apple-system, system-ui, sans-serif; font-size: 12px;
  }
  .box {
    background: var(--ui-element-background-color, #fff); color: var(--ui-element-foreground-color, #222);
    border-radius: 10px; box-shadow: 0 10px 40px #0006; width: min(900px, 95vw); max-height: 90vh;
    display: flex; flex-direction: column;
  }
  .head { display: flex; align-items: center; gap: 8px; padding: 12px 16px 4px; }
  .head b { font-size: 14px; }
  .head .x { margin-left: auto; border: none; font-size: 18px; opacity: 0.6; padding: 0 6px; }
  .content { overflow: auto; padding: 0 16px 10px; }
  .foot { display: flex; gap: 8px; align-items: center; padding: 10px 16px; border-top: 1px solid #8883; }
  .foot .msg { flex: 1; opacity: 0.85; }
  h3 { font-size: 12.5px; margin: 16px 0 4px; }
  p { margin: 3px 0 6px; line-height: 1.45; opacity: 0.85; }
  .progress { height: 6px; border-radius: 3px; background: #8883; overflow: hidden; margin: 8px 0; }
  .progress div { height: 100%; background: #3b82f6; width: 0; transition: width 0.15s; }
  .summary { display: flex; gap: 8px; flex-wrap: wrap; margin: 8px 0; }
  .chip { padding: 3px 9px; border-radius: 10px; background: #8882; }
  .chip.ok { background: #16a34a22; color: #15803d; }
  .chip.warn { background: #f59f0022; color: #b45309; }
  .chip.bad { background: #e0313122; color: #c92a2a; }
  table { border-collapse: collapse; margin: 4px 0 8px; width: 100%; }
  td { padding: 4px 8px 4px 0; vertical-align: top; border-bottom: 1px solid #8882; line-height: 1.45; }
  td.g { white-space: nowrap; width: 1%; }
  .glyph {
    display: inline-block; padding: 0 5px; margin: 0 2px 2px 0; border-radius: 4px; background: #8881; cursor: pointer; white-space: nowrap;
  }
  .glyph:hover { background: #3b82f633; }
  .glyph .ch { opacity: 0.6; margin-left: 3px; }
  .master { color: #2563eb; cursor: pointer; }
  .master:hover { text-decoration: underline; }
  .muted { opacity: 0.6; }
  .warn-t { color: #b45309; }
  .bad-t { color: #c92a2a; }
  details summary { cursor: pointer; margin: 10px 0 4px; font-weight: bold; }
  button {
    font: inherit; color: inherit; border-radius: 5px; border: 1px solid #8884;
    background: transparent; padding: 3px 9px; cursor: pointer;
  }
  button:disabled { opacity: 0.4; cursor: default; }
`;

class FontDialogElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `
      <style>${DIALOG_CSS}</style>
      <div class="overlay">
        <div class="box">
          <div class="head"><b>Controlla l'interpolazione del font</b><button class="x" id="close" title="Chiudi (Esc)">×</button></div>
          <div class="content" id="content"></div>
          <div class="foot">
            <span class="msg" id="msg"></span>
            <button id="copy" title="Copia il resoconto come testo">Copia resoconto</button>
            <button id="recheck">Ricontrolla</button>
            <button id="cancel">Chiudi</button>
          </div>
        </div>
      </div>`;
    this.$ = (sel) => this.shadowRoot.querySelector(sel);
  }
}
if (!customElements.get(DIALOG_TAG)) customElements.define(DIALOG_TAG, FontDialogElement);

// host: { fc, openGlyph(name, sourceIndex), minimizeOnOpen }
class FontCheckDialog {
  constructor(host) {
    this.host = host;
    this.fc = host.fc;
  }

  async open() {
    this.element = document.createElement(DIALOG_TAG);
    document.body.appendChild(this.element);
    const $ = this.element.$;
    const close = () => this.close();
    $("#close").addEventListener("click", close);
    $("#cancel").addEventListener("click", close);
    $(".overlay").addEventListener("pointerdown", (event) => {
      if (event.target === $(".overlay")) close();
    });
    this.element.addEventListener("keydown", (event) => event.stopPropagation());
    this.onKey = (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close();
    };
    window.addEventListener("keydown", this.onKey, true);
    $("#recheck").addEventListener("click", () => this.run());
    $("#copy").addEventListener("click", () => this.copy());
    $("#content").addEventListener("click", (event) => {
      const master = event.target.closest(".master");
      const chip = event.target.closest(".glyph");
      if (!master && !chip) return;
      const el = master || chip;
      this.host.openGlyph(el.dataset.glyph, el.dataset.source !== undefined ? Number(el.dataset.source) : null);
      if (this.host.minimizeOnOpen) this.minimize();
    });
    await this.run();
  }

  close() {
    this.cancelled = true;
    window.removeEventListener("keydown", this.onKey, true);
    this.element?.remove();
    this.element = null;
    this.restoreButton?.remove();
    this.restoreButton = null;
  }

  minimize() {
    if (!this.element) return;
    this.element.hidden = true;
    window.removeEventListener("keydown", this.onKey, true);
    if (!this.restoreButton) {
      const button = document.createElement("button");
      button.textContent = "↩ Resoconto interpolazione";
      button.style.cssText =
        "position:fixed;right:16px;bottom:16px;z-index:1000;font:12px fontra-ui-regular,-apple-system,system-ui,sans-serif;" +
        "padding:6px 12px;border-radius:8px;border:none;background:#3b82f6;color:#fff;cursor:pointer;box-shadow:0 3px 12px #0004";
      button.addEventListener("click", () => this.restore());
      document.body.appendChild(button);
      this.restoreButton = button;
    }
    this.restoreButton.hidden = false;
  }

  restore() {
    if (!this.element) return;
    this.element.hidden = false;
    this.restoreButton.hidden = true;
    window.addEventListener("keydown", this.onKey, true);
  }

  async run() {
    if (!this.element) return;
    const $ = this.element.$;
    this.cancelled = false;
    this.results = null;
    $("#recheck").disabled = true;
    $("#copy").disabled = true;
    $("#msg").textContent = "";
    $("#content").innerHTML =
      `<p>Confronto i master di ogni glifo punto per punto. Non cambia niente.</p>` +
      `<div class="progress"><div id="bar"></div></div><p class="muted" id="count"></p>`;
    const started = Date.now();
    const names = Object.keys(this.fc.glyphMap || {});
    const sources = await fontSources(this.fc);
    const cache = new Map();
    const results = [];
    const failed = [];
    for (let i = 0; i < names.length; i++) {
      if (this.cancelled || !this.element) return;
      const name = names[i];
      try {
        const r = cache.get(name) || (await analyzeGlyph(this.fc, name, { sources, componentCache: cache }));
        if (r) {
          cache.set(name, r);
          results.push(r);
        }
      } catch (error) {
        console.error("[Controlla interpolazione]", name, error);
        failed.push({ name, message: error?.message || String(error) });
      }
      if (i % 8 === 7 || i === names.length - 1) {
        $("#bar").style.width = `${Math.round((100 * (i + 1)) / names.length)}%`;
        $("#count").textContent = `${i + 1} / ${names.length} glifi`;
        await sleep(0);
      }
    }
    this.results = results;
    this.failed = failed;
    this.seconds = Math.round((Date.now() - started) / 100) / 10;
    this.render();
    $("#recheck").disabled = false;
    $("#copy").disabled = false;
  }

  chip(name) {
    const cp = this.fc.glyphMap[name]?.[0];
    const ch = cp !== undefined && name.length > 1 ? `<span class="ch">${escapeHTML(String.fromCodePoint(cp))}</span>` : "";
    return `<span class="glyph" data-glyph="${escapeHTML(name)}" title="Apri ${escapeHTML(name)}">${escapeHTML(name)}${ch}</span>`;
  }

  problemLine(r, p) {
    const masters = p.masters.length
      ? p.masters
          .map((m) => `<span class="master" data-glyph="${escapeHTML(r.name)}" data-source="${m.sourceIndex}" title="Apri ${escapeHTML(r.name)} in ${escapeHTML(m.name)}">${escapeHTML(m.name)}</span>`)
          .join(", ") + ": "
      : "";
    return `<span class="${p.level === "error" ? "bad-t" : "warn-t"}">●</span> ${masters}${escapeHTML(p.title)}`;
  }

  render() {
    const $ = this.element.$;
    const results = this.results;
    const broken = results.filter((r) => r.errors);
    const own = broken.filter((r) => r.problems.some((p) => p.level === "error" && !p.openGlyph));
    const viaComponent = broken.filter((r) => !own.includes(r));
    const warned = results.filter((r) => !r.errors && r.warnings);
    let html =
      `<div class="summary">` +
      `<span class="chip">${plural(results.length, "glifo controllato", "glifi controllati")} in ${this.seconds} s</span>` +
      `<span class="chip ${own.length ? "bad" : "ok"}">${own.length ? plural(own.length, "glifo non si interpola", "glifi non si interpolano") : "tutti i glifi si interpolano"}</span>` +
      (viaComponent.length ? `<span class="chip bad">${plural(viaComponent.length, "glifo", "glifi")} per colpa di un componente</span>` : "") +
      `<span class="chip ${warned.length ? "warn" : "ok"}">${plural(warned.length, "glifo", "glifi")} con avvisi</span>` +
      `</div>`;
    html += `<p>Clicca un glifo per aprirlo, o il nome di un master per aprirlo proprio lì: nell'editor il pannello <b>Interpolazione</b> mostra i punti sul disegno.</p>`;
    const table = (list, filter) =>
      `<table>${list
        .map(
          (r) =>
            `<tr><td class="g">${this.chip(r.name)}</td><td>${r.problems
              .filter(filter)
              .slice(0, 6)
              .map((p) => this.problemLine(r, p))
              .join("<br>")}${r.problems.filter(filter).length > 6 ? `<br><span class="muted">… e altri ${r.problems.filter(filter).length - 6}</span>` : ""}</td></tr>`
        )
        .join("")}</table>`;
    html += `<h3>Glifi che non si interpolano (${own.length})</h3>`;
    html += own.length ? table(own, (p) => p.level === "error") : `<p class="muted">Nessuno ✓</p>`;
    if (viaComponent.length) {
      // raggruppati per componente: sistemato quello, si sistemano tutti
      const byComponent = new Map();
      for (const r of viaComponent) {
        for (const p of r.problems) {
          if (!p.openGlyph) continue;
          if (!byComponent.has(p.openGlyph)) byComponent.set(p.openGlyph, []);
          byComponent.get(p.openGlyph).push(r.name);
        }
      }
      html +=
        `<h3>Glifi che non si interpolano per colpa di un componente (${viaComponent.length})</h3>` +
        `<p>Usano come componente un glifo che non si interpola: sistemato quello, si sistemano anche loro.</p><table>` +
        [...byComponent.entries()]
          .sort((a, b) => b[1].length - a[1].length)
          .map(([component, users]) => `<tr><td class="g">${this.chip(component)}</td><td>usato da ${plural(users.length, "glifo", "glifi")}: ${users.map((n) => this.chip(n)).join(" ")}</td></tr>`)
          .join("") +
        `</table>`;
    }
    html +=
      `<details ${own.length ? "" : "open"}><summary>Si interpolano, ma con avvisi (${warned.length})</summary>` +
      `<p>Punto iniziale, direzione o ordine dei contorni diversi: il font funziona, ma tra un master e l'altro la forma si deforma.</p>` +
      (warned.length ? table(warned, (p) => p.level === "warning") : `<p class="muted">Nessuno ✓</p>`) +
      `</details>`;
    if (this.failed.length) {
      html += `<h3>Glifi che non si sono potuti controllare (${this.failed.length})</h3><table>${this.failed
        .map((f) => `<tr><td class="g">${this.chip(f.name)}</td><td>${escapeHTML(f.message)}</td></tr>`)
        .join("")}</table>`;
    }
    $("#content").innerHTML = html;
  }

  reportText() {
    if (!this.results) return "";
    const lines = [`Controlla interpolazione — ${this.results.length} glifi`];
    const add = (title, list, level) => {
      lines.push("", `${title} (${list.length})`);
      for (const r of list) {
        for (const p of r.problems.filter((x) => x.level === level)) {
          lines.push(`  ${r.name}: ${p.masters.map((m) => m.name).join(", ")}${p.masters.length ? " → " : ""}${p.title}`);
        }
      }
    };
    add("Non si interpolano", this.results.filter((r) => r.errors && r.problems.some((p) => p.level === "error" && !p.openGlyph)), "error");
    add("Non si interpolano per colpa di un componente", this.results.filter((r) => r.errors && !r.problems.some((p) => p.level === "error" && !p.openGlyph)), "error");
    add("Avvisi", this.results.filter((r) => !r.errors && r.warnings), "warning");
    return lines.join("\n");
  }

  async copy() {
    const text = this.reportText();
    const $ = this.element.$;
    try {
      await navigator.clipboard.writeText(text);
      $("#msg").textContent = "Resoconto copiato.";
    } catch (error) {
      $("#content").insertAdjacentHTML("afterbegin", `<textarea style="width:100%;height:160px;font:11px monospace">${escapeHTML(text)}</textarea>`);
      $("#msg").textContent = "Copia il testo qui sopra.";
    }
  }
}

// ---------------------------------------------------------------------------
// Menu File (editor e panoramica)
// ---------------------------------------------------------------------------

async function addToFileMenu(entries) {
  for (let i = 0; i < 100; i++) {
    const menuBar = document.querySelector(".top-bar-container menu-bar") || document.querySelector("menu-bar");
    const items = menuBar?.items;
    if (items?.length > 1) {
      // il primo menu è "Fontra", il secondo "File"
      const fileMenu = items[1];
      if (fileMenu.__interpolationCheck) return;
      fileMenu.__interpolationCheck = true;
      const original = fileMenu.getItems;
      fileMenu.getItems = () => [
        ...(original?.() || []),
        { title: "-" },
        ...entries.map(({ title, callback }) => ({ title, enabled: () => true, callback })),
      ];
      return;
    }
    await sleep(200);
  }
  console.warn("[Controlla interpolazione] Menu File non trovato.");
}

// URL dell'editor con il glifo aperto in un certo punto dello spazio di design
async function editorURL(name, codePoints, userLocation) {
  const url = new URL(window.location.href);
  url.pathname = url.pathname.replace("/fontoverview.html", "/editor.html");
  const text = codePoints?.length ? (codePoints[0] === 0x2f ? "//" : String.fromCodePoint(codePoints[0])) : `/${name}`;
  const viewInfo = { location: userLocation || {}, text, selectedGlyph: { lineIndex: 0, glyphIndex: 0, isEditing: true } };
  const json = new TextEncoder().encode(JSON.stringify(viewInfo));
  const stream = new Blob([json]).stream().pipeThrough(new CompressionStream("deflate"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  url.hash = "#" + btoa(binary);
  return url.toString();
}

async function userLocationOfSource(fc, glyphName, sourceIndex) {
  if (sourceIndex === null || sourceIndex === undefined) return null;
  try {
    const varGlyph = await fc.getGlyph(glyphName);
    const location = varGlyph.getDenseSourceLocationForSource(varGlyph.sources[sourceIndex]);
    const fontAxisNames = new Set((fc.fontAxes || []).map((a) => a.name));
    const fontLocation = Object.fromEntries(Object.entries(location).filter(([k]) => fontAxisNames.has(k)));
    return fc.mapSourceLocationToUserLocation ? fc.mapSourceLocationToUserLocation(fontLocation) : fontLocation;
  } catch (error) {
    return null;
  }
}

class InterpolationCheckOverview {
  constructor(controller) {
    this.controller = controller;
    this.fc = controller.fontController;
    addToFileMenu([{ title: MENU_TITLE, callback: () => this.openDialog() }]);
  }

  openDialog() {
    new FontCheckDialog({ fc: this.fc, openGlyph: (name, sourceIndex) => this.openGlyph(name, sourceIndex) }).open();
  }

  async openGlyph(name, sourceIndex) {
    const location =
      (await userLocationOfSource(this.fc, name, sourceIndex)) || this.controller.fontOverviewSettings?.fontLocationUser || {};
    try {
      window.open(await editorURL(name, this.fc.glyphMap[name] || [], location));
    } catch (error) {
      console.warn("[Controlla interpolazione]", error);
    }
  }
}

// ---------------------------------------------------------------------------
// Avvio
// ---------------------------------------------------------------------------

export function start(editor, pluginPath) {
  if (editor[EDITOR_KEY]) return;
  editor[EDITOR_KEY] = new InterpolationCheckEditor(editor);
}

export function startOverview(controller) {
  if (!controller || window[OVERVIEW_KEY] === true) return;
  window[OVERVIEW_KEY] = true;
  controller[OVERVIEW_KEY] = new InterpolationCheckOverview(controller);
}

// Per i test
export { analyzeGlyph, readContours, alignContours, matchContours, Diagnosis, FontCheckDialog };
