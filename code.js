// HTML to Figma — main thread (runs inside Figma's plugin sandbox).
// The UI renders the uploaded HTML, measures every element, and sends a
// serialisable layout tree here. This file turns that tree into real,
// editable Figma layers: frames, text, images and vectors.

figma.showUI(__html__, { width: 380, height: 600, themeColors: true });

figma.ui.onmessage = async function (msg) {
  if (msg.type === 'build') {
    try {
      const root = await buildDocument(msg.tree, msg.images || [], msg.name || 'HTML import');
      figma.ui.postMessage({ type: 'done', count: progress.done });
      figma.notify('Imported "' + root.name + '" (' + progress.done + ' layers)');
    } catch (e) {
      figma.ui.postMessage({ type: 'error', message: String((e && e.message) || e) });
    }
  } else if (msg.type === 'close') {
    figma.closePlugin();
  }
};

// ---------------------------------------------------------------- progress

const progress = { done: 0, total: 0, last: 0 };

async function tick() {
  progress.done++;
  if (progress.done - progress.last >= 150) {
    progress.last = progress.done;
    figma.ui.postMessage({ type: 'progress', done: progress.done, total: progress.total });
    await new Promise(function (r) { setTimeout(r, 0); });
  }
}

function countNodes(d) {
  let n = 1;
  if (d.children) for (const c of d.children) n += countNodes(c);
  return n;
}

// ------------------------------------------------------------------- fonts

const GENERIC_FAMILIES = {
  'sans-serif': ['Inter', 'Roboto', 'Arial', 'Helvetica'],
  'system-ui': ['Inter', 'SF Pro Text', 'Segoe UI', 'Roboto'],
  '-apple-system': ['Inter', 'SF Pro Text', 'Segoe UI', 'Roboto'],
  'blinkmacsystemfont': ['Inter', 'SF Pro Text', 'Segoe UI', 'Roboto'],
  'ui-sans-serif': ['Inter', 'Roboto', 'Arial'],
  'serif': ['Georgia', 'Times New Roman', 'Noto Serif', 'Merriweather', 'Playfair Display'],
  'ui-serif': ['Georgia', 'Times New Roman', 'Noto Serif'],
  'monospace': ['Roboto Mono', 'JetBrains Mono', 'Source Code Pro', 'Courier New', 'Menlo'],
  'ui-monospace': ['Roboto Mono', 'JetBrains Mono', 'Source Code Pro', 'Courier New'],
  'cursive': ['Comic Sans MS', 'Caveat', 'Pacifico'],
  'fantasy': ['Impact', 'Bebas Neue'],
};

const WEIGHT_WORDS = [
  ['extralight', 200], ['ultralight', 200], ['semibold', 600], ['demibold', 600],
  ['extrabold', 800], ['ultrabold', 800], ['hairline', 100], ['thin', 100],
  ['light', 300], ['medium', 500], ['bold', 700], ['black', 900], ['heavy', 900],
];

function parseStyleName(style) {
  const s = style.toLowerCase().replace(/[\s_-]/g, '');
  let weight = 400;
  for (const pair of WEIGHT_WORDS) {
    if (s.indexOf(pair[0]) !== -1) { weight = pair[1]; break; }
  }
  return {
    weight: weight,
    italic: /italic|oblique/.test(s),
    odd: /condensed|narrow|expanded|wide|display|compressed|caption|text$/.test(s),
  };
}

let fontIndex = null; // lowercased family -> { family, styles: [{ style, weight, italic, odd }] }
const fontCache = new Map();
const FALLBACK_FONT = { family: 'Inter', style: 'Regular' };

async function loadFontIndex() {
  if (fontIndex) return;
  fontIndex = new Map();
  const list = await figma.listAvailableFontsAsync();
  for (const f of list) {
    const key = f.fontName.family.toLowerCase();
    let entry = fontIndex.get(key);
    if (!entry) { entry = { family: f.fontName.family, styles: [] }; fontIndex.set(key, entry); }
    const info = parseStyleName(f.fontName.style);
    entry.styles.push({ style: f.fontName.style, weight: info.weight, italic: info.italic, odd: info.odd });
  }
}

function parseFamilyList(css) {
  return String(css || '')
    .split(',')
    .map(function (s) { return s.trim().replace(/^["']|["']$/g, ''); })
    .filter(Boolean);
}

function resolveFont(familyCss, weight, italic) {
  const key = familyCss + '|' + weight + '|' + italic;
  if (fontCache.has(key)) return fontCache.get(key);

  const candidates = [];
  for (const fam of parseFamilyList(familyCss)) {
    const generic = GENERIC_FAMILIES[fam.toLowerCase()];
    if (generic) candidates.push.apply(candidates, generic);
    else candidates.push(fam);
  }
  candidates.push('Inter');

  let result = FALLBACK_FONT;
  for (const fam of candidates) {
    const entry = fontIndex.get(fam.toLowerCase());
    if (!entry) continue;
    let best = null;
    let bestScore = Infinity;
    for (const s of entry.styles) {
      const score = Math.abs(s.weight - weight) + (s.italic === italic ? 0 : 1000) + (s.odd ? 50 : 0);
      if (score < bestScore) { bestScore = score; best = s; }
    }
    if (best) { result = { family: entry.family, style: best.style }; break; }
  }
  fontCache.set(key, result);
  return result;
}

function collectFonts(d, out) {
  if (d.type === 'text') {
    for (const s of d.segments) {
      s._font = resolveFont(s.family, s.weight, s.italic);
      out.set(s._font.family + '::' + s._font.style, s._font);
    }
  }
  if (d.children) for (const c of d.children) collectFonts(c, out);
}

async function loadFonts(tree) {
  await loadFontIndex();
  const needed = new Map();
  needed.set('Inter::Regular', FALLBACK_FONT);
  collectFonts(tree, needed);
  const failed = new Set();
  await Promise.all(Array.from(needed.entries()).map(async function (pair) {
    try { await figma.loadFontAsync(pair[1]); } catch (e) { failed.add(pair[0]); }
  }));
  return failed;
}

// ------------------------------------------------------------------ paints

let imageInputs = [];
const imageHashes = new Map();

function imageHash(idx) {
  if (imageHashes.has(idx)) return imageHashes.get(idx);
  let hash = null;
  const bytes = imageInputs[idx];
  if (bytes) {
    try { hash = figma.createImage(bytes).hash; } catch (e) { hash = null; }
  }
  imageHashes.set(idx, hash);
  return hash;
}

function rgb(c) {
  return { r: clamp01(c.r), g: clamp01(c.g), b: clamp01(c.b) };
}

function clamp01(v) { return Math.max(0, Math.min(1, v)); }

function toPaints(fills) {
  const out = [];
  for (const f of fills || []) {
    if (f.type === 'SOLID') {
      out.push({ type: 'SOLID', color: rgb(f.color), opacity: clamp01(f.color.a) });
    } else if (f.type === 'GRADIENT_LINEAR' || f.type === 'GRADIENT_RADIAL') {
      out.push({
        type: f.type,
        gradientTransform: f.transform,
        gradientStops: f.stops.map(function (s) {
          return { position: clamp01(s.position), color: { r: clamp01(s.color.r), g: clamp01(s.color.g), b: clamp01(s.color.b), a: clamp01(s.color.a) } };
        }),
      });
    } else if (f.type === 'IMAGE') {
      const hash = imageHash(f.img);
      if (hash) out.push({ type: 'IMAGE', imageHash: hash, scaleMode: f.scaleMode || 'FILL' });
      else out.push({ type: 'SOLID', color: { r: 0.85, g: 0.86, b: 0.88 } }); // image could not be loaded
    }
  }
  return out;
}

// ---------------------------------------------------------------- builders

function place(node, d, px, py) {
  node.x = d.x - px;
  node.y = d.y - py;
}

function applyBox(node, d) {
  node.fills = toPaints(d.fills);

  const b = d.border;
  if (b) {
    const sides = [b.top, b.right, b.bottom, b.left];
    const widest = sides.reduce(function (a, s) { return s.w > a.w ? s : a; });
    if (widest.w > 0) {
      node.strokes = [{ type: 'SOLID', color: rgb(widest.color), opacity: clamp01(widest.color.a) }];
      node.strokeAlign = 'INSIDE';
      const uniform = sides.every(function (s) { return s.w === widest.w; });
      if (uniform) {
        node.strokeWeight = widest.w;
      } else {
        node.strokeTopWeight = b.top.w;
        node.strokeRightWeight = b.right.w;
        node.strokeBottomWeight = b.bottom.w;
        node.strokeLeftWeight = b.left.w;
      }
      if (widest.style === 'dashed') node.dashPattern = [widest.w * 3, widest.w * 2];
      else if (widest.style === 'dotted') node.dashPattern = [widest.w, widest.w];
    }
  }

  const r = d.radius;
  if (r && (r[0] || r[1] || r[2] || r[3])) {
    node.topLeftRadius = r[0];
    node.topRightRadius = r[1];
    node.bottomRightRadius = r[2];
    node.bottomLeftRadius = r[3];
  }

  if (d.effects && d.effects.length) {
    node.effects = d.effects.map(function (e) {
      if (e.type === 'BACKGROUND_BLUR') return { type: 'BACKGROUND_BLUR', radius: e.radius, visible: true };
      return {
        type: e.type,
        color: { r: clamp01(e.color.r), g: clamp01(e.color.g), b: clamp01(e.color.b), a: clamp01(e.color.a) },
        offset: { x: e.x, y: e.y },
        radius: Math.max(0, e.blur),
        spread: e.spread || 0,
        visible: true,
        blendMode: 'NORMAL',
      };
    });
  }

  if (typeof d.opacity === 'number' && d.opacity < 1) node.opacity = clamp01(d.opacity);
}

async function buildNode(d, parent, px, py) {
  try {
    if (d.type === 'frame') await buildFrame(d, parent, px, py);
    else if (d.type === 'text') buildText(d, parent, px, py);
    else if (d.type === 'svg') buildSvg(d, parent, px, py);
  } catch (e) {
    console.warn('Skipped layer', d.name || d.type, e);
  }
  await tick();
}

async function buildFrame(d, parent, px, py) {
  const f = figma.createFrame();
  f.name = d.name || 'div';
  f.resize(Math.max(0.01, d.w), Math.max(0.01, d.h));
  f.clipsContent = !!d.clip;
  applyBox(f, d);
  parent.appendChild(f);
  place(f, d, px, py);
  for (const c of d.children || []) await buildNode(c, f, d.x, d.y);
}

let failedFonts = new Set();

function fontFor(seg) {
  const f = seg._font || FALLBACK_FONT;
  return failedFonts.has(f.family + '::' + f.style) ? FALLBACK_FONT : f;
}

function buildText(d, parent, px, py) {
  if (!d.characters || !d.segments.length) return;
  const t = figma.createText();
  t.fontName = fontFor(d.segments[0]);
  t.characters = d.characters;

  for (const s of d.segments) {
    const a = s.start;
    const b = Math.min(s.end, d.characters.length);
    if (b <= a) continue;
    t.setRangeFontName(a, b, fontFor(s));
    t.setRangeFontSize(a, b, Math.max(1, s.size));
    t.setRangeFills(a, b, [{ type: 'SOLID', color: rgb(s.color), opacity: clamp01(s.color.a) }]);
    if (s.decoration !== 'NONE') t.setRangeTextDecoration(a, b, s.decoration);
    if (s.textCase !== 'ORIGINAL') t.setRangeTextCase(a, b, s.textCase);
    if (s.letterSpacing) t.setRangeLetterSpacing(a, b, { unit: 'PIXELS', value: s.letterSpacing });
    t.setRangeLineHeight(a, b, s.lineHeight ? { unit: 'PIXELS', value: s.lineHeight } : { unit: 'AUTO' });
  }

  if (typeof d.opacity === 'number' && d.opacity < 1) t.opacity = clamp01(d.opacity);
  parent.appendChild(t);

  let x = d.x;
  if (d.singleLine) {
    // Figma's font may be slightly wider than the browser's; give single
    // lines room to grow without wrapping while keeping their anchor point.
    if (d.align === 'CENTER' || d.align === 'RIGHT') {
      const extra = Math.max(12, d.w * 0.3);
      t.textAlignHorizontal = d.align;
      t.resize(Math.max(1, d.w + extra), Math.max(1, d.h));
      t.textAutoResize = 'HEIGHT';
      x = d.align === 'CENTER' ? d.x - extra / 2 : d.x - extra;
    } else {
      t.textAlignHorizontal = 'LEFT';
      t.textAutoResize = 'WIDTH_AND_HEIGHT';
    }
  } else {
    t.textAlignHorizontal = d.align;
    t.resize(Math.max(1, d.w), Math.max(1, d.h));
    t.textAutoResize = 'HEIGHT';
  }
  t.x = x - px;
  t.y = d.y - py;
}

function buildSvg(d, parent, px, py) {
  let node;
  try {
    node = figma.createNodeFromSvg(d.svg);
    node.name = d.name || 'svg';
  } catch (e) {
    node = figma.createRectangle();
    node.name = (d.name || 'svg') + ' (unsupported SVG)';
    node.fills = [{ type: 'SOLID', color: { r: 0.85, g: 0.86, b: 0.88 } }];
  }
  parent.appendChild(node);
  if (Math.abs(node.width - d.w) > 0.5 || Math.abs(node.height - d.h) > 0.5) {
    node.resize(Math.max(0.01, d.w), Math.max(0.01, d.h));
  }
  if (typeof d.opacity === 'number' && d.opacity < 1) node.opacity = clamp01(d.opacity);
  place(node, d, px, py);
}

// ------------------------------------------------------------------- entry

async function buildDocument(tree, images, name) {
  imageInputs = images;
  imageHashes.clear();
  progress.done = 0;
  progress.last = 0;
  progress.total = countNodes(tree);
  figma.ui.postMessage({ type: 'progress', done: 0, total: progress.total, phase: 'Loading fonts…' });

  failedFonts = await loadFonts(tree);

  const root = figma.createFrame();
  root.name = name;
  root.resize(Math.max(1, tree.w), Math.max(1, tree.h));
  root.clipsContent = true;
  applyBox(root, tree);
  const center = figma.viewport.center;
  root.x = Math.round(center.x - tree.w / 2);
  root.y = Math.round(center.y - Math.min(tree.h, 800) / 2);
  figma.currentPage.appendChild(root);

  for (const c of tree.children || []) await buildNode(c, root, tree.x, tree.y);

  figma.currentPage.selection = [root];
  figma.viewport.scrollAndZoomIntoView([root]);
  return root;
}
