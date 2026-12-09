(() => {
  "use strict";

  const CURVES = {
    linear: t => t,
    bezier: t => t * t * (3 - 2 * t),
    "ease-in": t => t * t,
    "ease-out": t => 1 - (1 - t) * (1 - t),
    "ease-in-out": t => t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
  };
  const clamp01 = value => Math.min(Math.max(value, 0), 1);
  const asLength = value => typeof value === "number" ? `${value}px` : value;
  const asTime = value => typeof value === "number" ? `${value}s` : value;

  function findScroller(root, explicit) {
    if (explicit) {
      if (typeof explicit === "string") return document.querySelector(explicit);
      return "current" in explicit ? explicit.current : explicit;
    }
    const parent = root.parentElement;
    if (!parent) return null;
    const scrolls = node => /(auto|scroll|overlay)/.test(getComputedStyle(node).overflowY);
    return Array.from(parent.children).find(child => child !== root && scrolls(child)) ||
      (scrolls(parent) ? parent : null);
  }

  function GradualBlur({
    root,
    position = "bottom",
    height = "6rem",
    strength = 2,
    layers = 8,
    curve = "linear",
    exponential = true,
    opacity = 1,
    saturation = 1,
    tint = "transparent",
    autoHide = false,
    container,
    duration = 0.3,
    easing = "ease-out"
  } = {}) {
    if (!root || !["top", "bottom"].includes(position)) return () => {};

    root.classList.add("gradual-blur");
    root.dataset.position = position;
    root.setAttribute("aria-hidden", "true");
    root.style.setProperty("--gradual-blur-height", asLength(height));
    root.style.setProperty("--gradual-blur-duration", asTime(duration));
    root.style.setProperty("--gradual-blur-easing", easing);
    root.style.setProperty("--gradual-blur-opacity", String(clamp01(opacity)));
    root.style.setProperty("--gradual-blur-tint", tint);
    root.replaceChildren();

    const count = Math.min(Math.max(Math.round(layers) || 1, 1), 16);
    const shape = CURVES[curve] || CURVES.linear;
    const maxBlur = Math.max(Number(strength) || 0, 0) * 12;
    const level = u => {
      const t = shape(clamp01(u));
      return maxBlur * (exponential ? (Math.pow(2, 4 * t) - 1) / 15 : t);
    };
    const saturationStep = Math.pow(Math.max(Number(saturation) || 0, 0), 1 / count);

    for (let i = 0; i < count; i++) {
      const from = level(i / count);
      const to = level((i + 1) / count);
      const radius = Math.sqrt(Math.max(to * to - from * from, 0));
      const layer = document.createElement("span");
      layer.className = "gradual-blur__layer";
      layer.style.setProperty("--blur-from", `${(i / count * 100).toFixed(2)}%`);
      layer.style.setProperty("--blur-to", `${((i + 1) / count * 100).toFixed(2)}%`);
      layer.style.setProperty("--gradual-blur-radius", `calc(${radius.toFixed(3)}px * var(--gradual-blur-hover, 1))`);
      if (saturationStep !== 1) {
        layer.style.setProperty("-webkit-backdrop-filter", `blur(var(--gradual-blur-radius)) saturate(${saturationStep.toFixed(4)})`);
        layer.style.setProperty("backdrop-filter", `blur(var(--gradual-blur-radius)) saturate(${saturationStep.toFixed(4)})`);
      }
      root.appendChild(layer);
    }
    if (tint && tint !== "transparent") {
      const wash = document.createElement("span");
      wash.className = "gradual-blur__wash";
      root.appendChild(wash);
    }

    const scroller = autoHide ? findScroller(root, container) : null;
    if (!scroller) {
      root.style.removeProperty("--gradual-blur-reveal");
      return () => {};
    }
    const update = () => {
      const box = root.getBoundingClientRect();
      const reach = Math.max(box.height || parseFloat(asLength(height)) || 1, 1);
      const max = Math.max(scroller.scrollHeight - scroller.clientHeight, 0);
      const room = position === "top" ? scroller.scrollTop : max - scroller.scrollTop;
      root.style.setProperty("--gradual-blur-reveal", clamp01(room / reach).toFixed(3));
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(scroller);
    if (scroller.firstElementChild) observer?.observe(scroller.firstElementChild);

    return () => {
      scroller.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      observer?.disconnect();
      root.replaceChildren();
      root.style.removeProperty("--gradual-blur-reveal");
    };
  }

  window.GradualBlur = GradualBlur;
  document.querySelectorAll("[data-gradual-blur]").forEach(root => {
    GradualBlur({
      root,
      position: root.dataset.gradualBlur,
      height: "40px",
      strength: 0.25,
      layers: 3,
      curve: "ease-in-out",
      exponential: true,
      tint: "transparent",
      duration: 0.2,
      autoHide: true,
      container: document.getElementById("chat-scroll")
    });
  });
})();
