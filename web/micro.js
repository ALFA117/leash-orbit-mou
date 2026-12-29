// Small motions, added on top of a page that already works without them. Nothing here decides anything: the page's own
// scripts keep the state (aria-pressed, aria-busy, the theme), and this file moves things to match it.
// Every one follows "reduce motion" live, uses transform, opacity or clip-path only, and stops its loop when it is still.
(() => {
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  /* ---------- 1. Theme switch: the knob's two edges are two springs, so it stretches toward where it goes ---------- */
  function elasticSwitch(btn, onChange) {
    const LEAD = { k: 260, c: 28 }, TRAIL = { k: 65, c: 12.5 }, PRESS = 0.22, SLOP = 4, SQUASH = 0.9;
    const knob = btn.querySelector(".es-knob"), wrap = btn.querySelector(".es-wrap"), fill = btn.querySelector(".es-fill");
    let on = btn.getAttribute("aria-checked") === "true", W = 0, S = 0, raf = 0, last = 0;
    let pressed = false, dragging = false, id = null, x0 = 0, l0 = 0, pos = 0, lx = 0, lt = 0, vx = 0, skip = false;
    const L = { x: 0, v: 0, t: 0, p: TRAIL }, R = { x: 0, v: 0, t: 0, p: LEAD };
    const rest = (v) => (v ? W - S : 0);
    const render = () => {
      knob.style.clipPath = `inset(0 ${(W - R.x).toFixed(2)}px 0 ${L.x.toFixed(2)}px round ${S / 2}px)`;
      if (!calm.matches) fill.style.opacity = clamp(((L.x + R.x) / 2 - S / 2) / (W - S), 0, 1).toFixed(3);
    };
    const jump = () => { L.x = L.t; R.x = R.t; L.v = R.v = 0; if (calm.matches) fill.style.opacity = ""; render(); };
    const step = (e, h) => { e.v += (-e.p.k * (e.x - e.t) - e.p.c * e.v) * h; e.x += e.v * h; };
    const tick = (now) => {
      let dt = Math.min(now - last, 34) / 1000; last = now;
      while (dt > 0) {
        const h = Math.min(dt, 0.004); dt -= h; step(L, h); step(R, h);
        if (L.x < 0) { L.x = 0; L.v = Math.max(0, L.v); }
        if (R.x > W) { R.x = W; R.v = Math.min(0, R.v); }
        if (R.x - L.x < S * SQUASH) { const mid = (L.x + R.x) / 2; L.x = mid - (S * SQUASH) / 2; R.x = mid + (S * SQUASH) / 2; }
      }
      render();
      if (!dragging && [L, R].every((e) => Math.abs(e.v) < 1 && Math.abs(e.x - e.t) < 0.05)) { jump(); raf = 0; return; }
      raf = requestAnimationFrame(tick);
    };
    const aim = (l, r, dir) => {
      L.t = clamp(l, 0, W - S); R.t = clamp(r, S, W); L.p = dir > 0 ? TRAIL : LEAD; R.p = dir > 0 ? LEAD : TRAIL;
      if (calm.matches) { cancelAnimationFrame(raf); raf = 0; jump(); return; }
      if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); }
    };
    const settle = (dir = on ? 1 : -1) => aim(rest(on), rest(on) + S, dir);
    const press = () => { if (pressed) return; pressed = true; if (calm.matches) return; const l = rest(on), e = S * PRESS; if (on) aim(l - e, l + S, -1); else aim(l, l + S + e, 1); };
    const unpress = () => { if (pressed) { pressed = false; if (!dragging) settle(); } };
    const set = (v) => { const changed = v !== on; on = v; btn.setAttribute("aria-checked", String(v)); settle(); if (changed) onChange(v); };
    const move = (e) => {
      if (e.pointerId !== id) return;
      const dx = e.clientX - x0;
      if (!dragging && Math.abs(dx) > SLOP) { dragging = true; try { btn.setPointerCapture(id); } catch {} }
      if (!dragging) return;
      vx = 0.7 * vx + 0.3 * ((e.clientX - lx) / Math.max(1, e.timeStamp - lt)); lx = e.clientX; lt = e.timeStamp;
      pos = clamp(l0 + dx, 0, W - S);
      const ext = calm.matches ? 0 : S * PRESS * 0.6;
      if (vx >= 0) aim(pos, pos + S + ext, 1); else aim(pos - ext, pos + S, -1);
    };
    const up = (e) => {
      if (e.pointerId !== id) return;
      id = null; for (const t of ["pointermove", "pointerup", "pointercancel"]) removeEventListener(t, t === "pointermove" ? move : up);
      if (dragging) {
        dragging = pressed = false; skip = true; setTimeout(() => { skip = false; }, 0); // the click that follows a drag must not toggle again
        if (e.type === "pointercancel") { settle(); return; }
        set(e.timeStamp - lt < 80 && Math.abs(vx) > 0.35 ? vx > 0 : pos / (W - S) > 0.5);
      } else setTimeout(unpress, 0);
    };
    btn.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      dragging = false; id = e.pointerId; x0 = lx = e.clientX; lt = e.timeStamp; vx = 0; l0 = pos = rest(on);
      addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up); press();
    });
    btn.addEventListener("click", () => { if (skip) { skip = false; return; } pressed = false; set(!on); });
    btn.addEventListener("keydown", (e) => { if (e.key === " " && !e.repeat) press(); });
    btn.addEventListener("blur", unpress);
    const measure = () => { W = wrap.clientWidth; S = wrap.clientHeight; L.t = rest(on); R.t = L.t + S; cancelAnimationFrame(raf); raf = 0; jump(); };
    calm.addEventListener("change", measure); new ResizeObserver(() => { if (wrap.clientWidth !== W) measure(); }).observe(wrap);
    measure();
  }

  /* ---------- 2. Main button: it leans toward a mouse that comes near. Never on touch ---------- */
  function magnetic(wrap) {
    const o = { radius: 56, x: 14, y: 9, lx: 8, ly: 5, k: 170, c: 14, press: 0.96 };
    const btn = wrap.querySelector(".mag-btn"), fine = matchMedia("(hover: hover) and (pointer: fine)");
    const names = ["--mag-x", "--mag-y", "--mag-lx", "--mag-ly", "--mag-s"], pos = [0, 0, 0, 0, 1], vel = [0, 0, 0, 0, 0], to = [0, 0, 0, 0, 1];
    let raf = 0, last = 0, active = false, down = false;
    const live = () => fine.matches && !calm.matches;
    const write = () => names.forEach((n, i) => btn.style.setProperty(n, i === 4 ? pos[i].toFixed(4) : pos[i].toFixed(2) + "px"));
    const step = (now) => {
      const dt = Math.min(0.064, last ? (now - last) / 1000 : 1 / 60), n = Math.max(1, Math.ceil(dt * 240)), h = dt / n; last = now;
      let moving = false;
      for (let j = 0; j < n; j++) for (let i = 0; i < 5; i++) { vel[i] += (-o.k * (pos[i] - to[i]) - o.c * vel[i]) * h; pos[i] += vel[i] * h; }
      for (let i = 0; i < 5; i++) { const eps = i === 4 ? 0.0005 : 0.01; if (Math.abs(pos[i] - to[i]) > eps || Math.abs(vel[i]) > eps) moving = true; else { pos[i] = to[i]; vel[i] = 0; } }
      write(); raf = moving ? requestAnimationFrame(step) : 0; if (!raf) last = 0;
    };
    const kick = () => { if (!raf) raf = requestAnimationFrame(step); };
    const release = () => { if (!active) return; active = false; to[0] = to[1] = to[2] = to[3] = 0; kick(); };
    addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch" || !live()) return;
      const r = wrap.getBoundingClientRect(), hw = r.width / 2 + o.radius, hh = r.height / 2 + o.radius, dx = e.clientX - r.left - r.width / 2, dy = e.clientY - r.top - r.height / 2;
      // Over the button next to it, let go: it must not lean on its neighbour.
      const other = e.target.closest?.(".btn");
      if (Math.abs(dx) > hw || Math.abs(dy) > hh || (other && other !== btn)) { release(); return; }
      active = true; to[0] = (dx / hw) * o.x; to[1] = (dy / hh) * o.y; to[2] = (dx / hw) * o.lx; to[3] = (dy / hh) * o.ly; kick();
    }, { passive: true });
    const press = (v) => { if (v === down) return; down = v; to[4] = v && !calm.matches ? o.press : 1; kick(); };
    btn.addEventListener("pointerdown", (e) => { if (e.button === 0) press(true); });
    for (const t of ["pointerup", "pointercancel"]) addEventListener(t, () => press(false));
    btn.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.repeat) press(true); }); // a link: Space scrolls the page, so it does not press
    btn.addEventListener("keyup", () => press(false)); btn.addEventListener("blur", () => press(false));
    document.addEventListener("pointerout", (e) => { if (!e.relatedTarget) release(); }); addEventListener("blur", release);
    calm.addEventListener("change", () => { active = false; for (let i = 0; i < 5; i++) { pos[i] = to[i] = i === 4 ? 1 : 0; vel[i] = 0; } write(); });
  }

  /* ---------- 3. Choices: the pill's front edge leaves first and the back edge catches up ---------- */
  // It follows aria-pressed, whoever changes it: a tap, a one-tap case, or a pasted address that clears the choice.
  function slidingPill(root) {
    const LEAD = { k: 900, c: 66 }, TRAIL = { k: 260, c: 32 }, DELAY = 0.08;
    const opts = [...root.querySelectorAll("button")], pill = document.createElement("span"), edge = document.createElement("span"), shade = document.createElement("span");
    shade.className = "seg-shade"; pill.className = "seg-pill"; edge.className = "seg-pill seg-edge"; shade.setAttribute("aria-hidden", "true"); shade.append(edge, pill); // the outline is the same pill, 1.5 px larger
    root.prepend(shade); root.classList.add("seg-on"); for (const b of opts) b.dataset.label = b.textContent.trim();
    const A = { x: 0, v: 0, to: 0, p: LEAD, wait: 0 }, B = { x: 0, v: 0, to: 0, p: LEAD, wait: 0 };
    let at = -1, tall = false, size = 0, raf = 0, last = 0, shape = "";
    const edges = (i) => { const b = opts[i], pad = tall ? shade.offsetTop : shade.offsetLeft, s = (tall ? b.offsetTop : b.offsetLeft) - pad; return [s, s + (tall ? b.offsetHeight : b.offsetWidth)]; };
    const cut = (el, p, round) => { const a = (A.x + p).toFixed(2), b = Math.max(0, size - B.x + p).toFixed(2); el.style.clipPath = tall ? `inset(${a}px ${p}px ${b}px ${p}px round ${round})` : `inset(${p}px ${b}px ${p}px ${a}px round ${round})`; };
    const render = () => { cut(edge, 0, "var(--r-in)"); cut(pill, 1.5, "calc(var(--r-in) - 1.5px)"); };
    const chosen = () => opts.findIndex((b) => b.getAttribute("aria-pressed") === "true");
    const snap = () => {
      cancelAnimationFrame(raf); raf = 0; tall = opts.length > 1 && opts[0].offsetTop !== opts[1].offsetTop; size = tall ? shade.offsetHeight : shade.offsetWidth;
      at = chosen(); shade.style.opacity = at < 0 ? 0 : 1; if (at < 0 || !size) return;
      [A.x, B.x] = edges(at); A.to = A.x; B.to = B.x; A.v = B.v = A.wait = B.wait = 0; render();
    };
    const step = (now) => {
      const dt = Math.min(0.25, (now - last) / 1000); last = now; let moving = false;
      for (const e of [A, B]) {
        let t = dt; if (e.wait > 0) { const w = Math.min(e.wait, t); e.wait -= w; t -= w; }
        while (t > 0) { const h = Math.min(t, 0.001); e.v += (e.p.k * (e.to - e.x) - e.p.c * e.v) * h; e.x += e.v * h; t -= h; }
        if (Math.abs(e.to - e.x) < 0.1 && Math.abs(e.v) < 1 && e.wait <= 0) { e.x = e.to; e.v = 0; } else moving = true;
      }
      render(); raf = moving ? requestAnimationFrame(step) : 0;
    };
    const follow = () => {
      const i = chosen(); if (i === at) return;
      if (i < 0 || at < 0 || !size) { snap(); return; }
      at = i; const [a, b] = edges(i);
      if (calm.matches) { A.x = A.to = a; B.x = B.to = b; A.v = B.v = 0; render(); pill.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 160, easing: "ease-out" }); return; }
      const front = a + b > A.x + B.x ? B : A, back = front === A ? B : A;
      front.p = LEAD; front.wait = 0; back.p = TRAIL; back.wait = Math.abs(back.v) > 5 ? 0 : DELAY; A.to = a; B.to = b;
      if (!raf) { last = performance.now(); raf = requestAnimationFrame(step); }
    };
    new MutationObserver(follow).observe(root, { subtree: true, attributes: true, attributeFilter: ["aria-pressed"] });
    new ResizeObserver(() => { const s = root.offsetWidth + "x" + root.offsetHeight; if (s !== shape) { shape = s; snap(); } }).observe(root);
    calm.addEventListener("change", snap); document.fonts?.ready.then(snap); snap();
  }

  /* ---------- 4. An answer on its way: its outline, then one pass of light that uncovers it ---------- */
  const SKEW = 14;
  function wait(out) {
    for (const old of out.querySelectorAll(".try-r")) old.style.minHeight = ""; // they held the height of their outline
    const box = document.createElement("div"), began = performance.now();
    box.className = "try-wait"; box.setAttribute("aria-hidden", "true"); // the button and the status line already say "Asking testnet…"
    box.innerHTML = '<div class="sk-cover"><i class="sk-b" style="width:87px;height:32px"></i><div><i class="sk-b" style="width:82%"></i><i class="sk-b" style="width:46%"></i><i class="sk-b" style="width:64%"></i><i class="sk-b" style="width:34%"></i></div><span class="sk-shine"></span></div>';
    out.prepend(box);
    const cover = box.firstChild, shine = cover.lastChild, at = (x) => `translateX(${x}%) skewX(-${SKEW}deg)`;
    let loop = null;
    const play = () => {
      loop?.cancel();
      loop = calm.matches ? cover.animate([{ opacity: 1 }, { opacity: 0.55 }, { opacity: 1 }], { duration: 1800, iterations: Infinity, easing: "ease-in-out" })
        : shine.animate([{ transform: at(-120), offset: 0, easing: "cubic-bezier(.4,0,.2,1)" }, { transform: at(280), offset: 0.62 }, { transform: at(280), offset: 1 }], { duration: 1150, iterations: Infinity });
    };
    play(); calm.addEventListener("change", play);
    const stop = () => { loop?.cancel(); calm.removeEventListener("change", play); };
    return {
      box,
      drop() { stop(); box.remove(); },
      // The answer is already in the page, readable and announced. The outline moves on top of it and is wiped away.
      show(card) {
        const tall = box.offsetHeight; stop(); box.remove(); card.style.minHeight = tall + "px";
        if (performance.now() - began < 120) return;
        const sweep = document.createElement("span"); sweep.className = "sk-sweep"; sweep.setAttribute("aria-hidden", "true"); cover.setAttribute("aria-hidden", "true");
        card.append(cover, sweep);
        const done = () => { cover.remove(); sweep.remove(); };
        if (calm.matches) { sweep.remove(); cover.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, fill: "forwards" }).finished.then(done, done); return; }
        const w = cover.offsetWidth, h = cover.offsetHeight, band = sweep.offsetWidth, slant = (h / 2) * Math.tan((SKEW * Math.PI) / 180), from = -(band / 2 + slant), end = w + band / 2 + slant;
        const poly = (x) => `polygon(${x + slant}px -1px, ${w + 1}px -1px, ${w + 1}px ${h + 1}px, ${x - slant}px ${h + 1}px)`, beam = (x) => `translateX(${x - band / 2}px) skewX(-${SKEW}deg)`;
        const how = { duration: 620, easing: "cubic-bezier(.35,.1,.65,.9)", fill: "both" };
        cover.animate([{ clipPath: poly(from) }, { clipPath: poly(end) }], how); sweep.animate([{ transform: beam(from) }, { transform: beam(end) }], how).finished.then(done, done);
      },
    };
  }

  /* ---------- 5. Sections menu on phones: it grows out of its button ---------- */
  function originMenu(root) {
    const btn = root.querySelector(".omenu-btn"), panel = root.querySelector('[role="menu"]'), items = [...panel.querySelectorAll('[role="menuitem"]')];
    const K = 520, C = 32, FROM = 0.5, FADE = 90, CLOSE = 140, SOFT = 120;
    let open = false, raf = 0, last = 0, mode = "", t0 = 0, s0 = 1, o0 = 0, s = FROM, v = 0, o = 0;
    const apply = () => { panel.style.transform = `scale(${s.toFixed(4)})`; panel.style.opacity = o.toFixed(3); };
    const tick = (now) => {
      let dt = Math.min((now - last) / 1000, 0.25), done = false; last = now; const ms = now - t0;
      if (mode === "open") {
        if (calm.matches) { s = 1; v = 0; o = Math.min(1, o0 + (1 - o0) * (ms / SOFT)); done = o >= 1; }
        else { while (dt > 0) { const h = Math.min(dt, 0.004); v += (-K * (s - 1) - C * v) * h; s += v * h; dt -= h; } o = Math.min(1, o0 + (1 - o0) * (ms / FADE)); done = Math.abs(s - 1) < 0.0005 && Math.abs(v) < 0.01 && o >= 1; if (done) s = 1; }
      } else { const p = Math.min(1, ms / (calm.matches ? SOFT : CLOSE)), e = p * p; s = calm.matches ? 1 : s0 + (FROM - s0) * e; o = o0 * (1 - e); done = p >= 1; }
      apply(); if (done) { raf = 0; if (mode === "close") panel.hidden = true; return; }
      raf = requestAnimationFrame(tick);
    };
    const run = (m) => { mode = m; t0 = performance.now(); s0 = s; o0 = o; if (m === "close") v = 0; if (!raf) { last = t0; raf = requestAnimationFrame(tick); } };
    const focus = (i) => items[(i + items.length) % items.length].focus(); // may scroll the panel on a short screen
    const outside = (e) => { if (!root.contains(e.target)) close(false); };
    const away = () => close(panel.contains(document.activeElement)); // a turned phone must not lose the focus
    function show(i) {
      if (open) return; open = true; const fresh = panel.hidden; panel.hidden = false; btn.setAttribute("aria-expanded", "true");
      if (fresh) { s = calm.matches ? 1 : FROM; v = o = 0; apply(); }
      // offset* ignores the scale, so the origin is the real centre of the button
      panel.style.transformOrigin = `${btn.offsetLeft + btn.offsetWidth / 2 - panel.offsetLeft}px ${btn.offsetTop + btn.offsetHeight / 2 - panel.offsetTop}px`;
      if (fresh && !calm.matches) items.forEach((el, n) => el.animate([{ opacity: 0, transform: "translateY(-4px)" }, { opacity: 1, transform: "none" }], { duration: 180, delay: 20 + n * 25, easing: "cubic-bezier(.2,.8,.2,1)", fill: "backwards" }));
      run("open"); if (i === undefined) panel.focus({ preventScroll: true }); else focus(i);
      document.addEventListener("pointerdown", outside, true); addEventListener("resize", away);
    }
    function close(back) {
      if (!open) return; open = false; btn.setAttribute("aria-expanded", "false");
      document.removeEventListener("pointerdown", outside, true); removeEventListener("resize", away);
      if (back) btn.focus({ preventScroll: true }); run("close");
    }
    btn.addEventListener("click", (e) => (open ? close(true) : show(e.detail === 0 ? 0 : undefined)));
    btn.addEventListener("keydown", (e) => { if (e.key === "ArrowDown") { e.preventDefault(); show(0); } else if (e.key === "ArrowUp") { e.preventDefault(); show(-1); } });
    panel.addEventListener("keydown", (e) => {
      const i = items.indexOf(document.activeElement), k = e.key;
      if (k === "ArrowDown") { e.preventDefault(); focus(i + 1); } else if (k === "ArrowUp") { e.preventDefault(); focus(i < 0 ? -1 : i - 1); }
      else if (k === "Home") { e.preventDefault(); focus(0); } else if (k === "End") { e.preventDefault(); focus(-1); }
      else if (k === "Escape") { e.preventDefault(); close(true); } else if (k === "Tab") close(false);
      else if (k === " " && i >= 0) { e.preventDefault(); items[i].click(); }
      else if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { const n = [...items.slice(i + 1), ...items.slice(0, i + 1)].find((el) => el.textContent.trim().toLowerCase().startsWith(k.toLowerCase())); n?.focus(); }
    });
    panel.addEventListener("click", (e) => {
      const a = e.target.closest("a"); if (!a) return;
      // A section link: the keyboard focus goes to that section, so Tab continues from there and not from the header.
      const goal = a.hash && a.getAttribute("href").startsWith("#") ? document.getElementById(a.hash.slice(1)) : null;
      close(!goal); if (goal) { if (!goal.hasAttribute("tabindex")) goal.tabIndex = -1; goal.focus({ preventScroll: true }); }
    });
  }

  /* ---------- 6. "Run all attacks": the button becomes the progress of the run, then a button again ---------- */
  // The page sends "run-start", "run-step" (0 to 1) and "run-end" on the button. One step per attack tried; the page's own text says how each one ended.
  function progressButton(btn) {
    const wrap = document.createElement("span"), part = (c) => { const n = document.createElement("span"); n.className = c; n.setAttribute("aria-hidden", "true"); return n; };
    const shape = part("pb-shape"), track = part("pb-track"), fill = part("pb-fill"), bar = document.createElement("span"), pct = part("pb-pct");
    wrap.className = "pb"; bar.className = "pb-bar"; bar.tabIndex = -1; bar.inert = true; bar.append(pct);
    for (const [k, v] of Object.entries({ role: "progressbar", "aria-label": "Attacks run", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": "0" })) bar.setAttribute(k, v);
    btn.before(wrap); wrap.append(track, fill, shape, btn, bar);
    let busy = false, goal = 0, seen = 0, raf = 0, last = 0, ending = false;
    const spring = (k, c) => { const xs = [0]; let x = 0, v = 0; for (let i = 1; i < 720; i++) { v += (-k * (x - 1) - c * v) / 240; x += v / 240; if (i % 4 === 0) xs.push(x); if (Math.abs(1 - x) < 0.0008 && Math.abs(v) < 0.02) break; } xs.push(1); return xs; };
    const TO_BAR = spring(380, 36), TO_BTN = spring(420, 24), T = 6;
    const size = () => [wrap.clientWidth, wrap.clientHeight, btn.offsetWidth];
    const pill = () => { const [w, h, b] = size(); return [0, Math.max(0, w - b), 0, 0, Math.min(8, h / 2)]; };
    const line = (p) => { const [w, h] = size(), y = (h - T) / 2; return [y, w * (1 - p), y, 0, T / 2]; };
    const css = (g) => `inset(${g[0].toFixed(2)}px ${g[1].toFixed(2)}px ${g[2].toFixed(2)}px ${g[3].toFixed(2)}px round ${g[4].toFixed(2)}px)`;
    const morph = (el, a, b, xs, op) => {
      el.getAnimations().forEach((x) => x.cancel()); el.style.clipPath = css(b); el.style.opacity = op[1]; if (calm.matches) return;
      el.animate(xs.map((x, i) => ({ clipPath: css(a.map((f, j) => Math.max(0, f + (b[j] - f) * x))), opacity: op[0] + (op[1] - op[0]) * Math.min(1, i / (xs.length * 0.6)) })), { duration: ((xs.length - 1) * 1000) / 60, easing: "linear" });
    };
    const label = (show) => { for (const n of [...btn.children]) { n.style.opacity = show ? 1 : 0; n.animate(calm.matches ? [{ opacity: show ? 0 : 1 }, { opacity: show ? 1 : 0 }] : show ? [{ opacity: 0, filter: "blur(3px)" }, { opacity: 1, filter: "blur(0)" }] : [{ opacity: 1, filter: "blur(0)" }, { opacity: 0, filter: "blur(3px)" }], show ? { duration: 220, delay: calm.matches ? 0 : 110, easing: "ease-out", fill: "backwards" } : { duration: 120, easing: "ease-out" }); } };
    const paint = () => { fill.style.clipPath = css(line(seen)); pct.textContent = Math.round(seen * 100) + "%"; };
    const finish = () => {
      busy = ending = false; const held = document.activeElement === bar;
      morph(shape, line(seen), pill(), TO_BTN, [1, 1]); track.style.opacity = fill.style.opacity = pct.style.opacity = 0; track.getAnimations().forEach((x) => x.cancel());
      wrap.classList.remove("pb-on"); btn.inert = false; bar.inert = true; label(true); if (held) btn.focus({ preventScroll: true });
    };
    const tick = (now) => {
      const dt = Math.min(0.05, last ? (now - last) / 1000 : 0.016); last = now;
      seen = calm.matches ? goal : seen + (goal - seen) * (1 - Math.exp(-dt / (ending ? 0.045 : 0.09))); if (Math.abs(goal - seen) < 0.003) seen = goal;
      paint(); if (seen !== goal) raf = requestAnimationFrame(tick); else { raf = last = 0; if (ending) finish(); }
    };
    const kick = () => { if (!raf) raf = requestAnimationFrame(tick); };
    btn.addEventListener("run-start", () => {
      if (busy) return; busy = true; goal = seen = 0; ending = false; const held = document.activeElement === btn, from = pill(); wrap.classList.add("pb-on");
      bar.inert = false; if (held) bar.focus({ preventScroll: true }); btn.inert = true; bar.setAttribute("aria-valuenow", "0"); label(false);
      paint(); fill.style.opacity = pct.style.opacity = 1; morph(shape, from, line(1), TO_BAR, [1, 0]); morph(track, from, line(1), TO_BAR, [0, 1]);
    });
    btn.addEventListener("run-step", (e) => { if (!busy) return; goal = Math.max(goal, Math.min(1, e.detail)); bar.setAttribute("aria-valuenow", String(Math.round(goal * 100))); kick(); });
    btn.addEventListener("run-end", () => { if (!busy) return; if (goal < 1) { cancelAnimationFrame(raf); raf = last = 0; finish(); return; } ending = true; kick(); if (seen >= 1) finish(); }); // stopped early: back from where it was, never a false 100 %
    bar.addEventListener("keydown", (e) => { if (e.key === "Escape") btn.dispatchEvent(new Event("run-stop")); });
    const fit = () => { if (!busy) { shape.style.clipPath = css(pill()); shape.style.opacity = 1; } else { shape.style.clipPath = track.style.clipPath = css(line(1)); paint(); } };
    new ResizeObserver(fit).observe(wrap); new ResizeObserver(fit).observe(btn); fit();
  }

  /* ---------- 7. The arrows of "one answer, start to end" are drawn as the reader reaches them, once ---------- */
  function drawLanes(list) {
    const seen = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { e.target.classList.replace("hold", "draw"); seen.unobserve(e.target); } }, { rootMargin: "0px 0px -12% 0px" });
    for (const li of list) if (li.getBoundingClientRect().top > innerHeight) { li.classList.add("hold"); seen.observe(li); } // held at zero while still below the screen, so no arrow is seen to vanish
  }

  /* ---------- 8. The header: a line under it once the page moves, and one under the section being read ---------- */
  function headerLine(bar) {
    const edge = document.createElement("i"); edge.setAttribute("aria-hidden", "true"); edge.style.cssText = "position:absolute;top:0;left:0;width:1px;height:8px;pointer-events:none";
    document.body.prepend(edge); new IntersectionObserver(([e]) => bar.classList.toggle("stuck", !e.isIntersecting)).observe(edge);
    const nav = bar.querySelector(".nav"), links = [...nav.querySelectorAll(":scope > a[href^='#']")], on = document.createElement("span");
    on.className = "nav-on"; on.setAttribute("aria-hidden", "true"); nav.append(on);
    let now = null;
    const place = () => {
      const show = now && now.offsetWidth; on.style.opacity = show ? 1 : 0;
      if (show) on.style.transform = `translateX(${now.offsetLeft + 12}px) scaleX(${(now.offsetWidth - 24) / 100})`;
    };
    const inside = new Set(), goals = new Map(links.map((a) => [document.querySelector(a.hash), a]));
    const seen = new IntersectionObserver((es) => {
      for (const e of es) if (e.isIntersecting) inside.add(e.target); else inside.delete(e.target);
      const next = goals.get([...inside].pop()) || null; if (next === now) return;
      if (now) now.removeAttribute("aria-current"); now = next; if (now) now.setAttribute("aria-current", "true"); place();
    }, { rootMargin: "-40% 0px -55% 0px" });
    for (const goal of goals.keys()) if (goal) seen.observe(goal);
    addEventListener("resize", place); if (document.fonts) document.fonts.ready.then(place);
  }

  /* ---------- 9. Cards and lists settle into place as the reader reaches them, once. They only move: never invisible, so nothing is lost if this stops ---------- */
  function settle(groups) {
    if (calm.matches) return;
    const seen = new IntersectionObserver((es) => {
      for (const e of es) if (e.isIntersecting) {
        seen.unobserve(e.target); if (calm.matches) continue;
        [...e.target.children].slice(0, 12).forEach((el, i) => el.animate([{ transform: "translateY(26px)" }, { transform: "none" }], { duration: 560, delay: i * 45, easing: "cubic-bezier(.16,1,.3,1)", fill: "backwards" }));
      }
    }, { rootMargin: "0px 0px -6% 0px" });
    for (const g of groups) if (g.getBoundingClientRect().top > innerHeight) seen.observe(g);
  }

  // The file may arrive before the page's own script has run. It waits for the page, never the other way round.
  const start = () => {
    const theme = document.getElementById("theme"), stat = document.documentElement.dataset.mode === "static";
    if (theme && globalThis.setTheme) { elasticSwitch(theme, (dark) => globalThis.setTheme(dark)); theme.dataset.elastic = ""; }
    document.querySelectorAll(".mag").forEach(magnetic);
    document.querySelectorAll(".seg").forEach(slidingPill);
    drawLanes(document.querySelectorAll(".lanes > li"));
    document.querySelectorAll(".omenu").forEach(originMenu);
    if (stat) headerLine(document.querySelector(".bar"));
    settle(document.querySelectorAll(".same, .gap3, #words dl, .cards3, .rules, .costs, .works, .ids, .cases, #attacks, .tools"));
    if (!stat && document.getElementById("run-all")) progressButton(document.getElementById("run-all"));
    globalThis.leashUi = { wait };
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
