// The background, in 3D: the logo floating over the ledger. The planet is the owner's account, the bright ring is the
// leash, the small moon is Pepe and the wire terrain is Stellar. Pepe leaves one dot per payment on its ring, off the
// ledger. Only opening and closing a channel touch the terrain: a drop falls and the ledger ripples.
// On the landing it plays by itself. On the live demo it is calm, and only a real payment or transaction moves it.
// One canvas behind the page. It only decorates: without this file, or without JavaScript, a still drawing stays.
(() => {
  const canvas = document.getElementById("orbit");
  const ctx = canvas && canvas.getContext("2d");
  if (!ctx) return;

  const root = document.documentElement, landing = root.dataset.mode === "static";
  const stage = document.querySelector(landing ? ".hero" : ".desk-top"), still = stage && stage.querySelector(".scene");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const TAU = Math.PI * 2, TURN = 0.3, TIP = 0.4; // the ring rises to the right, like the one in the logo
  const LEVELS = 10; // the terrain is drawn in this many shades, one stroke each, whatever its number of lines
  let W = 0, H = 0, dpr = 1, narrow = false, ink = "", brand = "", bg = "", dark = false;
  let raf = 0, last = 0, t = 0, scroll = 0, end = 1, box = null, moon = 0.35, speed = 0;
  const eye = { x: 0, y: 0, tx: 0, ty: 0 }; // where the pointer looks from, -1 to 1
  const pull = { x: 0, v: 0, to: 0, until: 0, next: 5 }; // how far the moon is outside its ring, as a spring
  let trail = [], drops = [], ripples = []; // payments on the ring, transactions on their way, and where they landed

  // Fixed seed: the same sky on every visit, so a capture can be compared with the next one.
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const STARS = Array.from({ length: 56 }, () => ({ x: rnd(), y: rnd(), far: rnd() < 0.6, r: 0.7 + rnd() * 0.9 }));
  const smooth = (a, b, v) => { const u = Math.min(1, Math.max(0, (v - a) / (b - a))); return u * u * (3 - 2 * u); };

  // The world is measured in ring radii. The planet is at (0, 0, DEPTH), and one unit there is box.r pixels.
  const DEPTH = 4.2, EYE = -0.12, FLOOR = -1.12, SPREAD = 1.1; // the eye looks from a little under the planet's middle, over the terrain
  function project(x, y, z) {
    const k = DEPTH / Math.max(0.4, z), ex = eye.x * 0.16, ey = EYE + eye.y * -0.1 + (reduce.matches ? 0 : scroll * 0.0004);
    // The eye moves and keeps looking at the planet: near things slide more than far ones.
    return { x: box.x + ((x - ex) * k + ex) * box.r, y: box.y - ((y - ey) * k + ey) * box.r, k };
  }
  const onRing = (angle, radius, tip, turn) => {
    const a = Math.cos(angle) * radius, b = Math.sin(angle) * radius;
    return [a * Math.cos(turn) - b * Math.sin(tip) * Math.sin(turn), a * Math.sin(turn) + b * Math.sin(tip) * Math.cos(turn), DEPTH + b * Math.cos(tip)];
  };
  const dot = (x, y, r, color, alpha) => { ctx.globalAlpha = alpha; ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill(); };

  // The height of the ledger: slow waves, a dip under the planet, and a ring around each transaction.
  function height(x, z) {
    const s = t * (landing ? 1 : 0.5), dx = x, dz = z - DEPTH;
    let y = FLOOR + (Math.sin(x * 1.25 + s * 0.55) + Math.cos(z * 1.05 - s * 0.45) + Math.sin((x - z) * 0.7 + s * 0.3)) * 0.062 - 0.3 * Math.exp(-(dx * dx + dz * dz) / 2.2);
    for (const r of ripples) { const d = Math.hypot(x - r.x, z - r.z) - r.age * SPREAD; y += Math.exp(-(d * d) / 0.3) * Math.exp(-r.age * 0.75) * 0.12; }
    return y;
  }

  // Text keeps its own clear ground: a line gets fainter as it nears a paragraph or a button, and is gone under it.
  function clear(x, y) {
    let c = 1;
    for (const r of box.text) {
      const dx = Math.max(r.l - x, 0, x - r.r), dy = Math.max(r.t - y, 0, y - r.b);
      c = Math.min(c, smooth(6, narrow ? 40 : 110, Math.hypot(dx, dy)));
      if (!c) return 0;
    }
    return c * (1 - smooth(box.bottom - 170, box.bottom - 10, y));
  }

  function terrain() {
    const step = narrow ? 0.62 : 0.4, half = Math.ceil(6 / step), rows = Math.ceil(9.4 / step), paths = [];
    let before = null;
    const line = (a, b) => {
      const i = Math.round(Math.min(a.c, b.c) * LEVELS);
      if (!i) return;
      const p = paths[i] || (paths[i] = new Path2D());
      p.moveTo(a.x, a.y); p.lineTo(b.x, b.y);
    };
    for (let r = 0; r < rows; r++) {
      const z = 1.9 + r * step, row = [];
      for (let c = -half; c <= half; c++) {
        const x = c * step, p = project(x, height(x, z), z);
        const away = Math.hypot(x * 0.8, z > DEPTH ? (z - DEPTH) * 0.62 : (DEPTH - z) * 1.9);
        row.push({ x: p.x, y: p.y, c: (1 - smooth(1.6, 4.6, away)) * clear(p.x, p.y) });
        const i = row.length - 1;
        if (i) line(row[i - 1], row[i]);
        if (before) line(before[i], row[i]);
      }
      before = row;
    }
    ctx.strokeStyle = ink; ctx.lineWidth = 1;
    paths.forEach((p, i) => { ctx.globalAlpha = (i / LEVELS) * (dark ? 0.3 : 0.26) * (landing ? 1 : 0.8); ctx.stroke(p); });
    // Where a transaction touched it: two rings that open over the waves, in the color of the leash.
    ctx.strokeStyle = brand;
    for (const r of ripples) for (const lag of [0, 0.4]) {
      const age = r.age - lag; if (age <= 0) continue;
      const n = narrow ? 40 : 72; let a = null;
      for (let i = 0; i <= n; i++) {
        const x = r.x + Math.cos((i / n) * TAU) * age * SPREAD, z = Math.max(1.3, r.z + Math.sin((i / n) * TAU) * age * SPREAD), b = project(x, height(x, z), z);
        b.c = clear(b.x, b.y);
        const alpha = a ? Math.min(a.c, b.c) * Math.exp(-age * 0.8) * (lag ? 0.5 : 1) : 0;
        if (alpha > 0.02) { ctx.globalAlpha = alpha; ctx.lineWidth = 1 + 1.4 * b.k; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); }
        a = b;
      }
    }
  }

  // Half a ring at a time: the far half is drawn before the planet and the near half after it.
  function ring(radius, tip, turn, color, alpha, width, near) {
    const n = 48;
    ctx.lineCap = "butt"; ctx.strokeStyle = color;
    for (let i = 0; i < n; i += 4) {
      const from = (near ? Math.PI : 0) + (i / n) * Math.PI;
      let k = 0;
      ctx.beginPath();
      for (let j = 0; j <= 4; j++) { const p = project(...onRing(from + ((j + (j === 4 ? 0.12 : 0)) / n) * Math.PI, radius, tip, turn)); k = p.k; if (j) ctx.lineTo(p.x, p.y); else ctx.moveTo(p.x, p.y); }
      ctx.globalAlpha = alpha; ctx.lineWidth = width * (0.35 + 0.65 * k); ctx.stroke();
    }
  }

  function planet() {
    const p = project(0, 0, DEPTH), r = box.r * 0.5;
    const g = ctx.createRadialGradient(p.x - r * 0.42, p.y - r * 0.5, r * 0.05, p.x, p.y, r);
    g.addColorStop(0, dark ? "#4A4A52" : "#4B4B53"); g.addColorStop(0.55, dark ? "#26262B" : "#1D1D21"); g.addColorStop(1, dark ? "#17171A" : "#0F0F11");
    ctx.globalAlpha = 1; ctx.fillStyle = g; ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, TAU); ctx.fill();
    // Its wires, turning slowly: only the side that faces the eye.
    const spin = t * 0.12, lean = 0.38, at = (lat, lon) => {
      const x = Math.cos(lat) * Math.sin(lon), y0 = Math.sin(lat), z0 = -Math.cos(lat) * Math.cos(lon), y = y0 * Math.cos(lean) - z0 * Math.sin(lean), z = y0 * Math.sin(lean) + z0 * Math.cos(lean);
      return { x: p.x + (x * Math.cos(TURN) - y * Math.sin(TURN)) * r, y: p.y - (x * Math.sin(TURN) + y * Math.cos(TURN)) * r, z };
    };
    const wire = new Path2D(), M = narrow ? 8 : 12;
    const stroke = (f, n) => { let on = false; for (let i = 0; i <= n; i++) { const q = f(i / n); if (q.z < 0.04) { if (on) wire.lineTo(q.x, q.y); else wire.moveTo(q.x, q.y); on = true; } else on = false; } };
    for (let m = 0; m < M; m++) stroke((u) => at((u - 0.5) * Math.PI, (m / M) * TAU + spin), 18);
    for (const lat of [-0.9, -0.45, 0, 0.45, 0.9]) stroke((u) => at(lat, u * TAU), 44);
    ctx.globalAlpha = dark ? 0.26 : 0.24; ctx.strokeStyle = "#F2F2F4"; ctx.lineWidth = 1; ctx.stroke(wire);
    ctx.globalAlpha = 1;
  }

  function pepe(p, r) {
    dot(p.x, p.y, r + (narrow ? 2 : 3), dark ? bg : brand, 1);
    dot(p.x, p.y, r, dark ? brand : ink, 1);
    dot(p.x - r * 0.32, p.y - r * 0.34, r * 0.24, dark ? "#141416" : brand, 0.9);
  }

  function drawStage() {
    // Stars at two depths: the far ones leave slower.
    const wide = narrow ? 18 : STARS.length;
    for (let i = 0; i < wide; i++) {
      const s = STARS[i], depth = s.far ? 0.25 : 1, x = s.x * W - eye.x * depth * 16;
      const y = box.top + s.y * (box.y + box.r * 0.5 - box.top) + (reduce.matches ? 0 : scroll * (s.far ? 0.35 : 0.12)) - eye.y * depth * 10;
      const a = y > box.top && y < box.bottom ? clear(x, y) : 0;
      if (a) dot(x, y, s.r * (s.far ? 0.9 : 1.4), ink, a * (s.far ? 0.2 : 0.34));
    }
    terrain();
    const slow = t * 0.12, tip = TIP + eye.y * 0.03, thin = narrow ? 2.6 : 4;
    const rings = (near) => {
      ring(1.12, tip * 0.8 + Math.sin(slow) * 0.04, TURN - 0.08, ink, 0.18, 1, near);
      ring(1.2, tip * 0.6 + Math.cos(slow * 1.3) * 0.04, TURN + 0.09, ink, 0.13, 1, near);
      ring(1, tip, TURN, brand, 1, thin, near);
      for (const d of trail) if (Math.sin(d.angle) < 0 === near) { const p = project(...onRing(d.angle, 1, tip, TURN)); dot(p.x, p.y, (narrow ? 1.7 : 2.7) * p.k, ink, Math.max(0, 1 - d.age / 9) * 0.85); }
      if (Math.sin(moon) < 0 !== near) return;
      const at = project(...onRing(moon, 1, tip, TURN)), m = project(...onRing(moon, 1 + pull.x, tip, TURN));
      if (Math.abs(pull.x) > 0.004) { ctx.globalAlpha = 1; ctx.strokeStyle = brand; ctx.lineWidth = thin * 0.8; ctx.beginPath(); ctx.moveTo(at.x, at.y); ctx.lineTo(m.x, m.y); ctx.stroke(); }
      pepe(m, box.r * 0.052 * m.k);
    };
    rings(false); planet(); rings(true);
    // A transaction on its way down to the ledger, with the line it leaves.
    for (const d of drops) {
      const a = project(d.x, d.from, d.z), b = project(d.x, d.y, d.z);
      if (!clear(b.x, b.y)) continue;
      ctx.globalAlpha = 0.55; ctx.strokeStyle = brand; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      dot(b.x, b.y, box.r * 0.022 * b.k, brand, 1);
    }
  }

  // The rest of the page stays quiet: one arc in the right margin (only where the margin has room for it), and the moon travels it as the reader goes down.
  function drawMargin(alpha) {
    const poke = Math.min(120, (W - 1136) / 2 - 24), r = H * 0.85, cx = W + r - poke, cy = H / 2;
    const open = Math.asin(Math.min(1, (H / 2 + 40) / r)), seen = Math.min(open, Math.asin(Math.min(1, (H / 2 - 100) / r)), Math.acos(1 - (poke - 12) / r)); // the moon travels only where it can be seen, under the header
    const at = Math.PI + seen - 2 * seen * Math.min(1, scroll / end);
    ctx.lineCap = "round"; ctx.strokeStyle = ink; ctx.lineWidth = 1.2; ctx.globalAlpha = 0.18 * alpha; ctx.beginPath(); ctx.arc(cx, cy, r, Math.PI - open, Math.PI + open); ctx.stroke();
    ctx.strokeStyle = brand; ctx.lineWidth = 2.6; ctx.globalAlpha = alpha; ctx.beginPath(); ctx.arc(cx, cy, r, at, Math.PI + open); ctx.stroke();
    ctx.globalAlpha = 1;
    if (alpha > 0.5) pepe({ x: cx + Math.cos(at) * r, y: cy + Math.sin(at) * r }, 6);
  }

  const onStage = () => !!box && scroll < box.bottom;
  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, canvas.height / dpr);
    // Over the stage the canvas belongs to the page and scrolls with it, so nothing can shake against the headline.
    // After it, the canvas stays fixed to the window, for the margin.
    const on = onStage(), place = on ? "absolute" : "fixed";
    if (canvas.style.position !== place) canvas.style.position = place;
    if (on) drawStage();
    else if (end > 1 && W >= 1240) drawMargin(box ? Math.min(1, (scroll - box.bottom) / 200) : 1);
    ctx.globalAlpha = 1;
  }

  // Pepe signs a payment: a dot stays on the ring. The owner's account opens or closes a channel: a drop falls.
  const pay = () => { trail.push({ angle: moon, age: 0 }); if (trail.length > 60) trail.shift(); };
  const touch = () => { const [x, y, z] = onRing(moon, 1, TIP, TURN); drops.push({ x, y, z, from: y, v: 0 }); };

  let paid = 0, touched = 0; // the landing's own clock: a payment every 0.34 s, the ledger twice per turn
  function step(dt) {
    t += dt;
    const cruise = landing ? 0.24 : 0;
    speed += (cruise - speed) * Math.min(1, dt * 1.5); moon = (moon + speed * dt) % TAU;
    if (landing) {
      if ((paid += dt) > 0.34) { paid = 0; pay(); }
      if ((touched -= dt) < 0) { touched = TAU / 0.24 / 2; touch(); }
      if (t > pull.next) { strain(); pull.next = t + 9; }
    }
    for (const d of trail) d.age += dt * (landing ? 1 : 0.5);
    trail = trail.filter((d) => d.age < 9);
    for (const d of drops) { d.v += 2.6 * dt; d.y -= d.v * dt; if (d.y <= height(d.x, d.z)) { d.done = true; ripples.push({ x: d.x, z: d.z, age: 0 }); } }
    drops = drops.filter((d) => !d.done);
    for (const r of ripples) r.age += dt;
    ripples = ripples.filter((r) => r.age < 5);
    pull.to = t < pull.until ? 0.13 : 0;
    for (let rest = dt; rest > 0; rest -= 0.004) { const h = Math.min(rest, 0.004); pull.v += ((pull.to - pull.x) * 190 - pull.v * 11) * h; pull.x += pull.v * h; }
    eye.x += (eye.tx - eye.x) * Math.min(1, dt * 4); eye.y += (eye.ty - eye.y) * Math.min(1, dt * 4);
  }
  // The loop runs only while the stage is on screen. Further down, the margin moves with the scroll and nothing else does.
  function tick(now) {
    raf = 0;
    if ((narrow || !landing) && last && now - last < 30) { raf = requestAnimationFrame(tick); return; } // 30 frames a second are enough on a phone and on the calm scene, and cost half
    const dt = Math.min(0.05, last ? (now - last) / 1000 : 0.016); last = now;
    step(dt); draw(); wake();
  }
  const moving = () => !reduce.matches && !document.hidden && onStage();
  function wake() { if (!raf && moving()) raf = requestAnimationFrame(tick); else if (!raf) last = 0; }
  function strain() { pull.until = t + 0.55; }
  // One still picture that says the same: payments on the ring, one transaction rippling.
  function pose() { t = 2; moon = 5.5; trail = Array.from({ length: 18 }, (_, i) => ({ angle: 5.42 - i * 0.075, age: i * 0.45 })); drops = []; ripples = landing ? [{ x: 0.9, z: DEPTH - 0.7, age: 0.7 }] : []; pull.x = pull.v = eye.x = eye.y = eye.tx = eye.ty = 0; }

  function measure() {
    scroll = window.scrollY; end = Math.max(1, root.scrollHeight - innerHeight);
    if (!still) return;
    const s = still.getBoundingClientRect(), a = stage.getBoundingClientRect(), video = landing && document.getElementById("video");
    const lines = [...stage.querySelectorAll("h1 .l > *, h1 .l:not(:has(*)), h1:not(:has(*)), p, .btn")].map((e) => e.getBoundingClientRect()).filter((r) => r.width);
    const seen = video ? video.getBoundingClientRect().top + 190 : a.bottom + 210; // it goes on behind the video, or behind the demo's cards
    box = { x: s.left + s.width / 2, y: s.top + scroll + s.height * 0.44, r: Math.min(s.width * 0.4, s.height * 0.42), top: a.top + scroll, bottom: seen + scroll, text: lines.map((r) => ({ l: r.left, r: r.right, t: r.top + scroll, b: r.bottom + scroll })) };
  }
  function resize() {
    // A phone's address bar changes the height while scrolling: keep the canvas unless the change is real.
    const same = W === innerWidth && Math.abs(innerHeight - H) < 140 && H;
    if (!same) { W = innerWidth; H = innerHeight; narrow = W <= 620; dpr = Math.min(2, devicePixelRatio || 1); }
    measure();
    const tall = Math.ceil(Math.max(H, box ? box.bottom : 0));
    if (!same || canvas.style.height !== tall + "px") { canvas.width = Math.round(W * dpr); canvas.height = Math.round(tall * dpr); canvas.style.height = tall + "px"; }
    draw(); wake();
  }
  function paint() {
    const s = getComputedStyle(root); dark = root.dataset.theme === "dark";
    ink = s.getPropertyValue("--ink").trim(); brand = s.getPropertyValue("--brand").trim(); bg = s.getPropertyValue("--bg").trim(); draw();
  }

  addEventListener("resize", resize);
  let queued = false; // one redraw per frame, however many scroll events arrive
  addEventListener("scroll", () => {
    if (queued) return; queued = true;
    requestAnimationFrame(() => { queued = false; scroll = window.scrollY; if (!raf) draw(); wake(); });
  }, { passive: true });
  if (matchMedia("(hover: hover) and (pointer: fine)").matches) addEventListener("pointermove", (e) => {
    if (reduce.matches) return;
    eye.tx = (e.clientX / W) * 2 - 1; eye.ty = (e.clientY / H) * 2 - 1; wake();
  }, { passive: true });
  document.addEventListener("visibilitychange", () => { last = 0; wake(); });
  reduce.addEventListener("change", () => { cancelAnimationFrame(raf); raf = 0; last = 0; if (reduce.matches) pose(); draw(); wake(); });
  new MutationObserver(paint).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  // "Try to break it": reaching for the button makes Pepe pull, and the leash holds.
  const cta = stage && landing && stage.querySelector(".btn.primary");
  if (cta) for (const type of ["pointerenter", "focus"]) cta.addEventListener(type, () => { strain(); pull.next = t + 9; wake(); });
  // The live demo says when money really moves (web/index.html): "leash-pay" per voucher, "leash-tx" per transaction.
  addEventListener("leash-pay", () => { speed = Math.min(1.1, speed + 0.22); pay(); wake(); });
  addEventListener("leash-tx", () => { touch(); wake(); });
  new ResizeObserver(() => { resize(); }).observe(document.body);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(resize);
  pose(); if (!reduce.matches) { ripples = []; if (!landing) trail = []; touched = 1.2; }
  paint(); resize(); root.classList.add("orbit-on"); // the still drawing steps aside
})();
