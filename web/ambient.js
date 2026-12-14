// AmbientBackground: wave terrain (recipe 2) adapted to payments.
// Far layer: a canvas mesh of payment "rows" rolling toward the horizon.
// Near layer: CSS 3D coins, vouchers and a padlock floating in front of it.
// Mounted once, fixed behind everything, never takes pointer events.
// Rules: transform/opacity only, rAF paused when the tab is hidden, DPR capped at 2,
// half the elements on phones, still scene with prefers-reduced-motion.
(function () {
  const root = document.getElementById("amb");
  if (!root) return;
  const canvas = root.querySelector("canvas");
  const near = root.querySelector(".amb-near");
  const ctx = canvas.getContext("2d");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const small = () => innerWidth < 768;

  // Colors come from the design tokens so light and dark mode just work.
  let col = {};
  const readTokens = () => {
    const cs = getComputedStyle(document.documentElement);
    col = { a: cs.getPropertyValue("--amb-line").trim(), b: cs.getPropertyValue("--amb-line-2").trim(), alpha: parseFloat(cs.getPropertyValue("--amb-alpha")) || 0.5 };
  };
  readTokens();
  new MutationObserver(() => { readTokens(); if (reduce) draw(0); }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  let w = 0, h = 0;
  const resize = () => {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    w = innerWidth; h = innerHeight;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    near.querySelectorAll(".amb-obj").forEach((o, i) => { o.hidden = small() && i % 2 === 1; });
    if (reduce) draw(0);
  };

  // Parallax inputs: pointer (desktop) and scroll (everywhere), eased toward their targets.
  let px = 0, py = 0, tx = 0, ty = 0, sy = 0;
  if (!reduce) {
    addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") { tx = e.clientX / w - 0.5; ty = e.clientY / h - 0.5; } }, { passive: true });
  }

  function draw(t) {
    const COLS = small() ? 24 : 44, ROWS = small() ? 14 : 24, FOV = 520;
    ctx.clearRect(0, 0, w, h);
    ctx.lineWidth = small() ? 1.25 : 1.6;
    const tilt = px * 0.18;
    const lift = -sy * 0.12; // the far layer drifts slowly with scroll
    for (let r = 0; r < ROWS; r++) {
      ctx.beginPath();
      for (let c = 0; c <= COLS; c++) {
        const x = (c / COLS - 0.5) * w * 2.3;
        const z = r * 58 + 40;
        const y = Math.sin(c * 0.33 + t * 0.7) * 22 + Math.cos(r * 0.42 + t * 0.5) * 16 + 150 + py * 30;
        const xr = x * Math.cos(tilt) - z * Math.sin(tilt), zr = x * Math.sin(tilt) + z * Math.cos(tilt);
        const k = FOV / (FOV + zr);
        const sx = w / 2 + xr * k, syy = h * 0.3 + y * k + lift;
        c ? ctx.lineTo(sx, syy) : ctx.moveTo(sx, syy);
      }
      // Every fourth row is a "settled" row in the second color.
      ctx.strokeStyle = r % 4 === 0 ? col.b : col.a;
      ctx.globalAlpha = col.alpha * (1 - r / ROWS);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    // Near layer moves more than the far one: real depth.
    near.style.transform = `translate3d(${(-px * 36).toFixed(1)}px, ${(-py * 24 - sy * 0.35).toFixed(1)}px, 0)`;
  }

  let raf = 0, t0 = performance.now();
  const loop = (now) => {
    px += (tx - px) * 0.06; py += (ty - py) * 0.06;
    draw((now - t0) / 1000);
    raf = requestAnimationFrame(loop);
  };
  const start = () => { if (!reduce && !raf && !document.hidden) raf = requestAnimationFrame(loop); };
  const stop = () => { cancelAnimationFrame(raf); raf = 0; };
  document.addEventListener("visibilitychange", () => (document.hidden ? stop() : start()));

  // Full scene over the hero, calm once you are down in the working blocks.
  const calm = () => {
    sy = scrollY;
    const k = Math.min(1, scrollY / Math.max(1, innerHeight * 0.9));
    root.style.opacity = String(1 - k * 0.6);
    if (reduce) draw(0);
  };
  if (window.Motion && !reduce) Motion.scroll((p, info) => { sy = info.y.current; root.style.opacity = String(1 - Math.min(1, sy / (innerHeight * 0.9)) * 0.6); });
  else addEventListener("scroll", calm, { passive: true });

  addEventListener("resize", resize);
  resize(); calm(); start();
})();
