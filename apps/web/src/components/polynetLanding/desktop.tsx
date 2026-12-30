import { useState, useRef, useLayoutEffect } from "react";
import { createPortal } from "react-dom";
import { Expand, X, Minus, Plus } from "lucide-react";

export const WIDTH = 1280,
  HEIGHT = 820;

// One mounted product, viewed at different magnifications. Even the smallest
// device has a desktop-width layout. Enlarging and closing keep the same state.
export function Desktop({ children }: React.PropsWithChildren) {
  const origin = useRef<HTMLButtonElement | null>(null);
  const inline = useRef<HTMLDivElement>(null),
    stage = useRef<HTMLDivElement>(null),
    dialog = useRef<HTMLDialogElement>(null);
  const [pane] = useState(() => {
    if (typeof document === "undefined" || !document.createElement) return null;
    const mount = document.createElement("div");
    mount.className = "product-mount";
    return mount;
  });
  const [open, expand] = useState(false),
    [zoom, scale] = useState(1),
    [fit, setFit] = useState(1);
  const real = zoom === 0 ? fit : Math.max(fit, zoom);
  useLayoutEffect(() => {
    if (!pane) return;
    const host = open ? stage.current! : inline.current!;
    const root = document.documentElement;
    const d = dialog.current!;
    host.appendChild(pane);
    const overflow = root.style.overflow;
    if (open) {
      d.showModal();
      root.style.overflow = "hidden";
    }
    const resize = () => {
      const width = host.clientWidth;
      if (!open) {
        pane.style.setProperty("--ratio", String(width / WIDTH));
        return;
      }
      const fit = Math.min(1, width / WIDTH, host.clientHeight / HEIGHT);
      setFit(fit);
      if (!pane.dataset.scale) {
        const factor = Math.min(1, Math.max(0.66, width / 980), host.clientHeight / HEIGHT);
        scale(Math.max(fit, factor));
      }
    };
    // Avoid changing a descendant's transform inside WebKit's measurement pass.
    let next: number;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(next);
      next = requestAnimationFrame(resize);
    });
    observer.observe(host);
    resize();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(next);
      if (open) {
        delete pane.dataset.scale;
        d.close();
        root.style.overflow = overflow;
        origin.current?.focus({ preventScroll: true });
      }
    };
  }, [open, pane]);
  useLayoutEffect(() => {
    if (!open || !pane) return;
    const q = stage.current!;
    const previous = Number(pane.dataset.scale);
    const center = (axis: number, room: number, extent: number) =>
      (axis + room / 2 - Math.max(0, (room - extent * previous) / 2)) / previous;
    const x = previous ? center(q.scrollLeft, q.clientWidth, WIDTH) : 0;
    const y = previous ? center(q.scrollTop, q.clientHeight, HEIGHT) : 0;
    pane.style.setProperty("--ratio", String(real));
    pane.dataset.scale = String(real);
    if (previous) {
      q.scrollLeft = x * real - q.clientWidth / 2;
      q.scrollTop = y * real - q.clientHeight / 2;
      return;
    }
    q.scrollLeft = 0;
    q.scrollTop = 0;
  }, [open, real, pane]);
  function close() {
    expand(false);
  }
  return (
    <figure className="desktop" id="how" aria-label="The Build Club desktop preview">
      <h2 className="sr">Explore Polynet</h2>
      <div className="desk-wrap" ref={inline} />
      <figcaption>
        <span>
          <span className="desk-secondary">The Build Club · Sample · </span>
          <a href="/c/polynet">See a live community ↗</a>
        </span>
        <button
          type="button"
          onClick={(e) => {
            origin.current = e.currentTarget;
            expand(true);
          }}
        >
          <Expand size={14} /> Expand demo
        </button>
      </figcaption>
      <dialog
        ref={dialog}
        className="reader"
        aria-label="Explore the desktop app"
        onCancel={(e) => {
          e.preventDefault();
          close();
        }}
      >
        <div className="reader-bar">
          <span>The Build Club</span>
          <div className="reader-actions">
            <button
              aria-label="Zoom out"
              disabled={real <= fit + 0.001}
              onClick={() => scale(Math.max(fit, real - 0.2))}
            >
              <Minus size={17} />
            </button>
            <button
              className="ratio"
              disabled={real === 1 && fit === 1}
              aria-label={real === fit ? "Actual size" : "Fit desktop to window"}
              onClick={() => scale(real === fit ? 1 : 0)}
            >
              {real === fit ? "100%" : "Fit"}
            </button>
            <button aria-label="Zoom in" disabled={real >= 1.6} onClick={() => scale(Math.min(1.6, real + 0.2))}>
              <Plus size={17} />
            </button>
            <button className="reader-close" aria-label="Close desktop preview" onClick={close}>
              <X size={20} />
            </button>
          </div>
        </div>
        <div className="reader-stage" tabIndex={0} aria-label="Scrollable desktop" ref={stage} />
      </dialog>
      {pane && createPortal(<div className="product-pixels">{children}</div>, pane)}
    </figure>
  );
}
