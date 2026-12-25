// The background: the logo, drawn in 3D. The headline is the planet, the bright ring is the leash and the small moon
// is Pepe, which leaves one dot per payment. Now and then it pulls outward, and the leash brings it back.
// One canvas behind the page. It only decorates: without this file, or without JavaScript, the page is complete.
(() => {
  const canvas = document.getElementById("orbit");
  const ctx = canvas && canvas.getContext("2d");
  if (!ctx) return;

  const root = document.documentElement, planet = document.querySelector(".hero h1");
  const hero = root.dataset.mode === "static" && planet ? document.querySelector(".hero") : null;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const TAU = Math.PI * 2, TURN = -0.055; // the ring leans to the right, like the one in the logo
  let W = 0, H = 0, dpr = 1, narrow = false, ink = "", brand = "", bg = "", dark = false;
  let raf = 0, last = 0, t = 0, scroll = 0, end = 1, box = null;
  const eye = { x: 0, y: 0, tx: 0, ty: 0 }; // where the pointer looks from, -1 to 1
  const pull = { x: 0, v: 0, to: 0, until: 0, next: 5 }; // how far the moon is outside its ring, as a spring

  // Fixed seed: the same sky on every visit, so a capture can be compared with the next one.
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const STARS = Array.from({ length: 64 }, () => ({ x: rnd(), y: rnd(), far: rnd() < 0.6, r: 0.7 + rnd() * 0.9 }));

  // A point on a ring: a circle in the plane x-z, tipped toward the eye, then turned on the page like the logo.
  function project(c, radius, angle, tip, turn) {
    const x0 = Math.cos(angle) * radius, z0 = Math.sin(angle) * radius;
    const y1 = z0 * Math.sin(tip), z1 = z0 * Math.cos(tip);
    const x2 = x0 * Math.cos(turn) - y1 * Math.sin(turn), y2 = x0 * Math.sin(turn) + y1 * Math.cos(turn);
    const k = 3.2 / (3.2 - z1 / c.r); // the eye is 3.2 radii away, so a phone and a desk see the same shape
    return { x: c.x + x2 * k, y: c.y + y2 * k, z: z1 / radius, k };
  }

  // Mixed with the page colour instead of transparent: the pieces of a ring overlap, and transparent ones would show as beads.
  const mixed = new Map(); // emptied when the theme changes
  const blend = (hex, part) => `rgb(${[1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * part + parseInt(bg.slice(i, i + 2), 16) * (1 - part))).join()})`;
  function mix(hex, part) {
    const step = Math.round(part * 40) / 40, key = hex + step;
    let color = mixed.get(key); if (!color) mixed.set(key, color = blend(hex, step));
    return color;
  }

  function ring(c, radius, tip, turn, color, alpha, width) {
    const n = 96, run = 4; // four pieces share one shade and one stroke
    let a = project(c, radius, 0, tip, turn);
    ctx.lineCap = "round"; ctx.globalAlpha = 1;
    for (let i = 0; i < n; i += run) {
      let near = 0;
      ctx.beginPath(); ctx.moveTo(a.x, a.y);
      for (let j = 1; j <= run; j++) { a = project(c, radius, ((i + j) / n) * TAU, tip, turn); near += (a.z / 2 + 0.5) / run; ctx.lineTo(a.x, a.y); } // near: 0 far, 1 close
      ctx.strokeStyle = mix(color, alpha * (0.28 + 0.72 * near)); ctx.lineWidth = width * (0.55 + 0.65 * near); ctx.stroke();
    }
  }

  function dot(x, y, r, color, alpha) { ctx.globalAlpha = alpha; ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill(); }

  function moon(p, r, k) {
    dot(p.x, p.y, r * k + (narrow ? 2 : 3), dark ? bg : brand, 1);
    dot(p.x, p.y, r * k, dark ? brand : ink, 1);
    dot(p.x - r * k * 0.32, p.y - r * k * 0.34, r * k * 0.24, dark ? "#141416" : brand, 0.9);
  }

  // The hero: stars at two depths, two thin rings, the leash and the moon.
  function drawHero() {
    const c = { x: box.x - eye.x * 10, y: box.y - eye.y * 6, r: box.r };
    const count = narrow ? 22 : STARS.length, height = box.bottom;
    for (let i = 0; i < count; i++) {
      const s = STARS[i], depth = s.far ? 0.25 : 1, x = s.x * W - eye.x * depth * 16, y0 = s.y * height;
      const y = y0 + (reduce.matches ? 0 : scroll * (s.far ? 0.35 : 0.12)) - eye.y * depth * 10; // the far ones leave slower
      if (y < 84 || y > box.text) continue; // never behind the header, the paragraph or the buttons
      dot(x, y, s.r * (s.far ? 0.9 : 1.4), ink, s.far ? 0.2 : 0.34);
    }
    const tip = box.tip + eye.y * 0.012, turn = TURN + eye.x * 0.008, slow = t * 0.12;
    ring(c, c.r * 1.05, tip * 0.8 + Math.sin(slow) * 0.02, turn - 0.035, ink, 0.2, 1);
    ring(c, c.r * 1.1, tip * 0.62 + Math.cos(slow * 1.3) * 0.02, turn + 0.035, ink, 0.16, 1);
    ring(c, c.r, tip, turn, brand, 1, narrow ? 2.4 : 3.4);

    const angle = t * 0.22 + 0.9, step = 0.075, first = Math.floor(angle / step);
    // One dot per payment, left on the ring behind the moon. The oldest fade.
    for (let i = 1; i <= 16; i++) {
      const p = project(c, c.r, (first - i) * step, tip, turn);
      dot(p.x, p.y, (narrow ? 1.6 : 2.5) * p.k * (0.7 + 0.3 * p.z), ink, (1 - i / 17) * 0.8);
    }
    const at = project(c, c.r, angle, tip, turn), m = project(c, c.r + pull.x, angle, tip, turn);
    if (Math.abs(pull.x) > 0.5) { ctx.globalAlpha = 1; ctx.strokeStyle = brand; ctx.lineWidth = narrow ? 2 : 3; ctx.beginPath(); ctx.moveTo(at.x, at.y); ctx.lineTo(m.x, m.y); ctx.stroke(); }
    moon(m, (narrow ? 5 : 9) * (0.82 + 0.18 * m.z), m.k);
  }

  // The rest of the page stays quiet: one arc in the right margin (only where the margin has room for it), and the moon travels it as the reader goes down.
  function drawMargin(alpha) {
    const poke = Math.min(120, (W - 1136) / 2 - 24), r = H * 0.85, cx = W + r - poke, cy = H / 2;
    const open = Math.asin(Math.min(1, (H / 2 + 40) / r)), seen = Math.min(open, Math.asin(Math.min(1, (H / 2 - 24) / r)), Math.acos(1 - (poke - 12) / r)); // the moon travels only where it can be seen
    const at = Math.PI + seen - 2 * seen * Math.min(1, scroll / end);
    ctx.lineCap = "round"; ctx.strokeStyle = ink; ctx.lineWidth = 1.2; ctx.globalAlpha = 0.18 * alpha; ctx.beginPath(); ctx.arc(cx, cy, r, Math.PI - open, Math.PI + open); ctx.stroke();
    ctx.strokeStyle = brand; ctx.lineWidth = 2.6; ctx.globalAlpha = alpha; ctx.beginPath(); ctx.arc(cx, cy, r, at, Math.PI + open); ctx.stroke();
    ctx.globalAlpha = 1;
    if (alpha > 0.5) moon({ x: cx + Math.cos(at) * r, y: cy + Math.sin(at) * r }, 6, 1);
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    // Over the hero the canvas belongs to the page and scrolls with it, so the leash cannot shake against the headline.
    // Once the leash is gone it stays fixed to the window, for the margin.
    const stage = onStage(), place = stage ? "absolute" : "fixed";
    if (canvas.style.position !== place) canvas.style.position = place;
    if (stage) drawHero();
    else if (end > 1 && W >= 1240) drawMargin(box ? Math.min(1, (scroll - box.text) / 240) : 1);
    ctx.globalAlpha = 1;
  }

  const onStage = () => !!hero && !!box && scroll < box.text;
  // The loop runs only while the hero is on screen. Further down, the stars move with the scroll and nothing else does.
  function tick(now) {
    raf = 0;
    if (narrow && last && now - last < 30) { raf = requestAnimationFrame(tick); return; } // 30 frames a second are enough on a phone, and cost half
    const dt = Math.min(0.05, last ? (now - last) / 1000 : 0.016); last = now; t += dt;
    if (t > pull.next) { strain(); pull.next = t + 9; }
    pull.to = t < pull.until ? (narrow ? 12 : 30) : 0;
    for (let rest = dt; rest > 0; rest -= 0.004) { const h = Math.min(rest, 0.004); pull.v += ((pull.to - pull.x) * 190 - pull.v * 11) * h; pull.x += pull.v * h; }
    eye.x += (eye.tx - eye.x) * Math.min(1, dt * 4); eye.y += (eye.ty - eye.y) * Math.min(1, dt * 4);
    draw(); wake();
  }
  const moving = () => !reduce.matches && !document.hidden && onStage();
  function wake() { if (!raf && moving()) raf = requestAnimationFrame(tick); else if (!raf) last = 0; }
  function strain() { pull.until = t + 0.55; }

  function measure() {
    scroll = window.scrollY; end = Math.max(1, root.scrollHeight - innerHeight);
    if (!hero) return;
    const p = planet.getBoundingClientRect(), h = hero.getBoundingClientRect(), text = hero.querySelector(".sub").getBoundingClientRect();
    const words = Math.max(...[...planet.children].map((l) => l.firstElementChild ? l.firstElementChild.offsetWidth : 0), p.height * 3.4) / 2;
    box = { x: p.left + p.width / 2, y: p.top + scroll + p.height / 2, r: Math.min(W * (narrow ? 0.46 : 0.4), 540), bottom: h.bottom + scroll, text: text.top + scroll - 16, tip: 0.1 };
    // Tip the ring until its near side passes under the headline instead of across it.
    const c = { x: 0, y: 0, r: box.r }, mark = planet.querySelector(".hl").getBoundingClientRect(), clear = Math.max(p.bottom, mark.bottom) - p.top - p.height / 2 + (narrow ? 10 : 16); // the moon passes there too, with its rim
    for (; box.tip < 0.6; box.tip += 0.004) {
      let ok = true;
      for (let a = 0.2; a < 2.9 && ok; a += 0.04) { const q = project(c, c.r, a, box.tip, TURN); if (Math.abs(q.x) < words && q.y < clear) ok = false; }
      if (ok) break;
    }
  }
  function resize() {
    // A phone's address bar changes the height while scrolling: keep the canvas unless the change is real.
    if (W === innerWidth && Math.abs(innerHeight - H) < 140 && H) { measure(); draw(); return; }
    W = innerWidth; H = innerHeight; narrow = W <= 620; dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); canvas.style.height = H + "px";
    measure(); draw(); wake();
  }
  function paint() {
    const s = getComputedStyle(root); dark = root.dataset.theme === "dark";
    ink = s.getPropertyValue("--ink").trim(); brand = s.getPropertyValue("--brand").trim(); bg = s.getPropertyValue("--bg").trim(); mixed.clear(); draw();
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
  reduce.addEventListener("change", () => { cancelAnimationFrame(raf); raf = 0; last = 0; pull.x = pull.v = eye.x = eye.y = eye.tx = eye.ty = 0; draw(); wake(); });
  new MutationObserver(paint).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  // "Try to break it": reaching for the button makes Pepe pull, and the leash holds.
  const cta = hero && hero.querySelector(".btn.primary");
  if (cta) for (const type of ["pointerenter", "focus"]) cta.addEventListener(type, () => { strain(); pull.next = t + 9; wake(); });
  new ResizeObserver(() => { end = Math.max(1, root.scrollHeight - innerHeight); if (!raf) draw(); }).observe(document.body);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { measure(); draw(); });
  paint(); resize();
})();
