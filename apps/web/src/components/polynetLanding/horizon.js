/* One landscape, three hours of the day. Drawn here, no images.
   Adapted from 26-open-horizon: the valley, its sun and its lights.
   New: the sun sets and rises as the page scrolls, haze between the ranges,
   light on the plain, and stars that join up near the pointer. */
const { sin, cos, exp, abs, min, max, round, ceil, floor, PI, sqrt } = Math;
const clamp = (v) => min(1, max(0, v)),
  mix = (a, b, t) => a + (b - a) * t;
const ease = (v) => {
  v = clamp(v);
  return v * v * (3 - 2 * v);
};
const NIGHT = "#060714";
export const HOURS = {
  dusk: {
    sky: [
      [0, NIGHT],
      [0.4, "#0b0f2b"],
      [0.66, "#26205a"],
      [0.83, "#6a4fa6"],
      [0.93, "#c9829f"],
      [1, "#ffc9a6"],
    ],
    far: ["#9a6d9d", "#77558f", "#564179", "#393064", "#201f48"],
    haze: "#e79a9c",
    halo: "#ff9e82",
    sun: ["#fffdeb", "#ffaf9f"],
    grid: ["#d4b6ff", "#a988ff", "#6f63c4"],
    ground: "#0b0c24",
    near: "#2a1f4c",
    road: "#ffc3ae",
  },
  dawn: {
    sky: [
      [0, NIGHT],
      [0.2, "#0a1030"],
      [0.42, "#1d2660"],
      [0.6, "#43468f"],
      [0.76, "#8a6fb4"],
      [0.88, "#e0929c"],
      [0.96, "#ffbd92"],
      [1, "#ffe3b4"],
    ],
    far: ["#b98aa6", "#8f6f9f", "#645690", "#3f3c74", "#211f4b"],
    haze: "#ffb79a",
    halo: "#ffc08a",
    sun: ["#fffdf0", "#ffd29a"],
    grid: ["#ffd2bd", "#a99bff", "#5f61b4"],
    ground: "#0a0c24",
    near: "#352450",
    road: "#ffdcb0",
  },
};
function rng(seed) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}
function layer(w, h, d) {
  const el = document.createElement("canvas");
  el.width = ceil(w * d);
  el.height = ceil(h * d);
  const c = el.getContext("2d");
  c.setTransform(d, 0, 0, d, 0, 0);
  return c;
}
function dot(c, x, y, r, f) {
  c.fillStyle = f;
  c.beginPath();
  c.arc(x, y, r, 0, PI * 2);
  c.fill();
}
const hex = (c, a) =>
  c +
  round(clamp(a) * 255)
    .toString(16)
    .padStart(2, "0");
function glow(c, x, y, r, color, a) {
  const g = c.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, hex(color, a));
  g.addColorStop(0.35, hex(color, a * 0.42));
  g.addColorStop(0.7, hex(color, a * 0.09));
  g.addColorStop(1, hex(color, 0));
  dot(c, x, y, r, g);
}
function noise(seed) {
  const r = rng(seed),
    v = Array.from({ length: 512 }, r);
  const n = (x) => {
    const i = floor(x),
      f = x - i;
    return mix(v[i & 511], v[(i + 1) & 511], f * f * (3 - 2 * f));
  };
  return (x) =>
    0.5 * n(x) + 0.26 * n(x * 2.1 + 9) + 0.13 * n(x * 4.3 + 31) + 0.07 * n(x * 8.9 + 5) + 0.04 * n(x * 19 + 77);
}
export function startHorizon(canvas, { hour = "dusk", mark, sun, soft = false, tall = 600 }) {
  const c = canvas.getContext("2d"),
    P = HOURS[hour],
    reduce = matchMedia("(prefers-reduced-motion: reduce)");
  let w = 0,
    h = 0,
    d = 1,
    Y = 0,
    S = 0,
    R = 0,
    X = 0,
    sky,
    hills,
    stars = [],
    time = 0,
    prev = 0,
    raf = 0,
    seen = false,
    top = 1e9;
  let px = 0,
    py = 0,
    tx = 0,
    ty = 0,
    near = 0,
    want = 0;
  function size() {
    const W = canvas.clientWidth,
      H = canvas.clientHeight,
      y = mark.offsetTop + mark.offsetHeight;
    if (!W || !H || (W === w && H === h && y === Y)) return;
    w = W;
    h = H;
    Y = y;
    X = w / 2;
    S = min(tall, max(330, w * 0.42));
    R = min(116, w * 0.17, w >= 951 ? mark.offsetHeight * 0.62 : 116);
    d = min(devicePixelRatio || 1, 2, 2300 / w, 2600 / h);
    canvas.width = ceil(w * d);
    canvas.height = ceil(h * d);
    c.setTransform(d, 0, 0, d, 0, 0);
    sky = layer(w, h, d);
    hills = layer(w, h, d);
    const g = sky.createLinearGradient(0, 0, 0, Y);
    P.sky.forEach(([s, v]) => g.addColorStop(s, v));
    sky.fillStyle = g;
    sky.fillRect(0, 0, w, h);
    let r = rng(71);
    stars = [];
    for (let i = 0; i < (w * Y) / 760; i++) {
      const x = r() * w,
        y = r() ** 1.25 * Y * 0.93,
        a = r(),
        m = abs(x - X) / w,
        low = clamp((Y - y) / (Y * 0.42));
      sky.globalAlpha = (0.12 + 0.8 * r()) * (m < 0.34 ? 0.45 : 1) * low;
      dot(sky, x, y, 0.22 + a ** 6 * 0.95, a > 0.7 ? "#ffe9f3" : "#dcdcff");
      if (a > 0.965) {
        glow(sky, x, y, 7, "#a996ff", 0.5);
      }
      if (a > 0.8 && low > 0.5) stars.push([x, y]);
    }
    sky.globalAlpha = 1;
    // A little grain, so the long gradient never bands.
    const n = layer(160, 160, 1),
      im = n.createImageData(160, 160);
    for (let i = 0; i < im.data.length; i += 4) {
      im.data[i] = im.data[i + 1] = im.data[i + 2] = r() < 0.5 ? 0 : 255;
      im.data[i + 3] = r() * 7;
    }
    n.putImageData(im, 0, 0);
    sky.fillStyle = sky.createPattern(n.canvas, "repeat");
    sky.fillRect(0, 0, w, h);
    if (soft) {
      const f = sky.createLinearGradient(0, 0, 0, 220);
      f.addColorStop(0, NIGHT);
      f.addColorStop(1, NIGHT + "00");
      sky.fillStyle = f;
      sky.fillRect(0, 0, w, 220);
    }
    // Ranges, far to near, each sitting in the haze of the one behind it.
    P.far.forEach((color, j) => {
      const f = noise(300 + j * 97),
        k = j / (P.far.length - 1);
      hills.beginPath();
      hills.moveTo(-2, h);
      for (let x = -2; x < w + 4; x += 1.5) {
        const u = (x - X) / w,
          l = abs(u),
          open = 0.018 + 0.2 * ease((l - 0.03) * 1.9);
        hills.lineTo(
          x,
          Y - S * (open * (0.35 + 1.05 * f(u * (9 + j * 3.2) + j * 13 + 40)) * (1 - 0.13 * j) + 0.012 - 0.003 * j),
        );
      }
      hills.lineTo(w + 4, h);
      hills.closePath();
      const m = hills.createLinearGradient(0, Y - S * 0.2, 0, Y + 4);
      m.addColorStop(0, color);
      m.addColorStop(0.55, color);
      m.addColorStop(1, j < 4 ? mixHex(color, P.haze, 0.5 - 0.1 * j) : color);
      hills.fillStyle = m;
      hills.globalAlpha = 0.62 + 0.38 * k;
      hills.fill();
      hills.globalAlpha = 1;
    });
    px = tx = X;
    py = ty = Y * 0.4;
    paint();
  }
  function paint() {
    if (!sky || !w) return;
    const box = canvas.getBoundingClientRect(),
      view = innerHeight;
    const s = sun({ top: box.top, horizon: (box.top + Y) / view, view, still: reduce.matches }); // up: -1 hidden, 1 a full half-disc above; dim: 0..1
    const lift = s.up * R;
    c.globalAlpha = 1;
    c.drawImage(sky.canvas, 0, 0, w, h);
    if (s.dim) {
      c.globalAlpha = s.dim;
      c.fillStyle = NIGHT;
      c.fillRect(0, 0, w, Y);
      c.globalAlpha = 1;
    }
    // sun
    const warm = 0.45 + 0.55 * clamp(s.up);
    c.save();
    c.beginPath();
    c.rect(0, 0, w, Y + 2);
    c.clip();
    c.save();
    c.translate(X, Y);
    c.scale(1, 0.56);
    glow(c, 0, 0, min(w * 0.62, R * 6.4), P.halo, 0.6 * warm);
    c.restore();
    glow(c, X, Y + R - lift, R * 2.7, P.halo, 0.55 * warm);
    glow(c, X, Y + R - lift, R * 1.6, P.sun[0], 0.4 * warm);
    const cy = Y + R - lift - R * (s.up > 0 ? 0 : 0),
      disc = c.createLinearGradient(0, cy - R, 0, cy + R * 0.25);
    disc.addColorStop(0, P.sun[0]);
    disc.addColorStop(1, P.sun[1]);
    dot(c, X, cy, R, disc);
    for (let i = 1; i <= 3; i++) {
      c.beginPath();
      c.arc(X, cy, R * (1 + i * 0.2), 0, PI * 2);
      c.strokeStyle = hex("#fff1ea", (0.3 - 0.065 * i) * warm);
      c.lineWidth = 0.8;
      c.stroke();
    }
    c.restore();
    // stars join up near the pointer
    if (near > 0.02 && py < Y - S * 0.12) {
      const reach = min(210, w * 0.3),
        set = [];
      for (const p of stars) {
        const q = (p[0] - px) ** 2 + (p[1] - py) ** 2;
        if (q < reach * reach) set.push([p[0], p[1], 1 - sqrt(q) / reach]);
      }
      for (let i = 0; i < set.length; i++) {
        const A = set[i];
        let links = 0;
        for (let j = i + 1; j < set.length && links < 3; j++) {
          const B = set[j],
            L = sqrt((A[0] - B[0]) ** 2 + (A[1] - B[1]) ** 2);
          if (L < 105) {
            links++;
            c.strokeStyle = hex("#c4b5fd", near * min(A[2], B[2]) * (1 - L / 105) * 1.5);
            c.lineWidth = 0.9;
            c.beginPath();
            c.moveTo(A[0], A[1]);
            c.lineTo(B[0], B[1]);
            c.stroke();
          }
        }
        dot(c, A[0], A[1], 1.6 * A[2] + 0.4, hex("#efeaff", near * A[2]));
      }
    }
    c.drawImage(hills.canvas, 0, 0, w, h);
    if (s.dim) {
      c.globalAlpha = s.dim * 0.8;
      const f = c.createLinearGradient(0, Y - S * 0.26, 0, Y);
      f.addColorStop(0, "#0c0b2600");
      f.addColorStop(1, "#0c0b26");
      c.fillStyle = f;
      c.fillRect(0, Y - S * 0.26, w, S * 0.26);
      c.globalAlpha = 1;
    }
    valley(warm * (1 - s.dim));
  }
  function valley(light) {
    const N = round(min(168, max(68, w / 7)) / 2) * 2,
      M = 61,
      shift = (px / w - 0.5) * near * 0.02,
      wave = time * 0.37,
      reach = min(154, w * 0.21);
    const down = max(1, (h - Y) / (S * 0.94));
    const ink = c.createLinearGradient(0, Y - S * 0.27, 0, Y + S * 0.9);
    ink.addColorStop(0, P.grid[0]);
    ink.addColorStop(0.42, P.grid[1]);
    ink.addColorStop(1, P.grid[2]);
    const fill = c.createLinearGradient(0, Y - S * 0.2, 0, Y + S * 0.4);
    fill.addColorStop(0, P.near);
    fill.addColorStop(0.45, "#120f2e");
    fill.addColorStop(1, P.ground);
    let old = null;
    const lights = [],
      road = [];
    for (let j = 0; j <= M; j++) {
      const t = j / M,
        z = t * t,
        persp = 0.33 + 6.6 * z,
        mid = w * (0.5 + shift * (0.4 - t)),
        step = (w * persp) / N,
        span = min(280, ceil((w * 0.54) / step) + 1),
        pts = [];
      for (let i = -span; i <= span; i++) {
        let x = mid + i * step;
        const u = (x - X) / w,
          v = u + 0.04 * sin(t * 8) - 0.015;
        let m =
          0.4 * exp(-((v + 0.44) ** 2 * 46 + (t - 0.39) ** 2 * 34)) +
          0.47 * exp(-((v - 0.465) ** 2 * 40 + (t - 0.48) ** 2 * 29)) +
          0.31 * exp(-((v + 0.6) ** 2 * 20 + (t - 0.66) ** 2 * 35));
        m *=
          0.86 +
          0.12 * sin(u * 24 + 4 * t + 0.15 * sin(wave)) +
          0.062 * cos(48 * u + 19 * t) +
          0.019 * sin(91 * u - 23 * t);
        const lift = m + (0.003 + 0.014 * min(1, abs(u) * 5)) * sin(27 * u + 15 * t - wave) * sin(PI * t);
        let y = Y + S * (z * 0.94 * mix(1, down, t) - lift);
        const a =
          near < 0.002 || py < Y - S * 0.3
            ? 0
            : near * min(1, t * 2.6) * exp(-((x - px) ** 2 + (y - py) ** 2) / (reach * reach));
        y -= a * S * 0.052;
        x += a * (x - px) * 0.09;
        pts.push([x, y]);
        if (a > 0.4 && (i + j) % 4 === 0) lights.push([x, y, (a - 0.4) * 1.5]);
      }
      c.beginPath();
      c.moveTo(-w, h * 2);
      for (const p of pts) c.lineTo(p[0], p[1]);
      c.lineTo(2 * w, h * 2);
      c.fillStyle = fill;
      c.fill();
      c.beginPath();
      for (const p of pts) c.lineTo(p[0], p[1]);
      if (old) {
        const k = (old.length - pts.length) / 2;
        for (let i = 0; i < pts.length; i++) {
          c.moveTo(old[i + k][0], old[i + k][1]);
          c.lineTo(pts[i][0], pts[i][1]);
        }
      }
      c.globalAlpha = 0.2 + 0.52 * t;
      c.lineWidth = 0.54 + 0.5 * t;
      c.strokeStyle = ink;
      c.stroke();
      c.globalAlpha = 1;
      if (j > 0 && j < 34) road.push([Y + S * z * 0.94 * mix(1, down, t), t, j]);
      if ([22, 30, 41].includes(j)) {
        const p = pts[round(span * [0.3, 1.66, 0.75][[22, 30, 41].indexOf(j)])];
        if (p) lights.push([p[0], p[1], 1, true]);
      }
      old = pts;
    }
    // The sun's road across the plain.
    c.save();
    c.globalCompositeOperation = "lighter";
    c.save();
    c.translate(X, Y + S * 0.02);
    c.scale(w * 0.42, S * 0.12);
    glow(c, 0, 0, 1, P.road, 0.5 * light);
    c.restore();
    for (const [y, t, j] of road) {
      const half = R * (0.95 - 0.75 * t) * (1 + 0.12 * sin(j * 1.7 + time * 0.9)),
        a = (1 - t / 0.56) * 0.5 * light;
      c.strokeStyle = hex(P.road, a);
      c.lineWidth = 1 + t * 1.6;
      c.beginPath();
      c.moveTo(X - half + sin(j * 2.3 + time * 0.6) * 7, y);
      c.lineTo(X + half + sin(j * 1.9 - time * 0.5) * 7, y);
      c.stroke();
    }
    c.restore();
    for (let [x, y, a, home] of lights) {
      if (home) {
        c.beginPath();
        c.moveTo(x, y);
        y -= 18;
        c.lineTo(x, y);
        c.lineWidth = 0.8;
        c.strokeStyle = "#ffe0c4";
        c.stroke();
        glow(c, x, y, 17 + sin(time * 1.1 + x) * 2, "#ffbd8c", 0.75);
        dot(c, x, y, 2.4, "#fff3e2");
      } else dot(c, x, y, 1.25, hex("#ffe6d4", a * 0.9));
    }
    const g = c.createLinearGradient(0, h - S * 0.5, 0, h);
    g.addColorStop(0, NIGHT + "00");
    g.addColorStop(1, NIGHT);
    c.fillStyle = g;
    c.fillRect(0, h - S * 0.5, w, S * 0.5 + 1);
  }
  function tick(now) {
    raf = 0;
    if (!seen || document.hidden) return;
    const y = canvas.getBoundingClientRect().top,
      moved = abs(y - top) > 0.5;
    if (moved || now - prev > (near > 0.01 ? 32 : 62)) {
      time += min(80, now - prev) / 1000;
      prev = now;
      top = y;
      px += (tx - px) * 0.17;
      py += (ty - py) * 0.17;
      near += (want - near) * 0.1;
      paint();
    }
    if (!reduce.matches) raf = requestAnimationFrame(tick);
  }
  const go = () => {
    if (!raf && seen && !document.hidden) {
      if (reduce.matches) paint();
      else raf = requestAnimationFrame(tick);
    }
  };
  const host = canvas.parentElement;
  const move = (e) => {
    if (e.pointerType === "touch" || reduce.matches) return;
    const b = canvas.getBoundingClientRect();
    tx = e.clientX - b.left;
    ty = e.clientY - b.top;
    want = ty < h ? 1 : 0;
  };
  const leave = () => {
    want = 0;
  };
  const io = new IntersectionObserver(
    ([e]) => {
      seen = e.isIntersecting;
      go();
    },
    { rootMargin: "80px" },
  );
  io.observe(canvas);
  // Measure the settled layout after responsive and font changes. Updating
  // the canvas bitmap from a WebKit resize observer can retrigger layout.
  let sizing = 0,
    disposed = false;
  const queueSize = () => {
    if (!disposed && !sizing)
      sizing = requestAnimationFrame(() => {
        sizing = 0;
        size();
      });
  };
  window.addEventListener("resize", queueSize);
  document.fonts.ready.then(queueSize);
  host.addEventListener("pointermove", move);
  host.addEventListener("pointerleave", leave);
  document.addEventListener("visibilitychange", go);
  reduce.addEventListener("change", go);
  size();
  return () => {
    cancelAnimationFrame(raf);
    io.disconnect();
    disposed = true;
    cancelAnimationFrame(sizing);
    window.removeEventListener("resize", queueSize);
    host.removeEventListener("pointermove", move);
    host.removeEventListener("pointerleave", leave);
    document.removeEventListener("visibilitychange", go);
    reduce.removeEventListener("change", go);
  };
}
function mixHex(a, b, t) {
  const n = (s) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16)),
    p = n(a),
    q = n(b);
  return (
    "#" +
    p
      .map((v, i) =>
        round(mix(v, q[i], t))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
