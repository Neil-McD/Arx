import { useState, useEffect, useRef } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  PanelsTopLeft,
  Users,
  Wallet,
  BookOpen,
  Sunrise,
  Plug,
  Menu,
  X,
  Maximize2,
} from "lucide-react";

type NavProps = { Brand: React.ComponentType; groups: string[][][]; current: string; join: () => void };
import { captureProductAnalyticsEvent } from "../../posthogAnalytics";
const pages = [
  ["Pricing", "/pricing"],
  ["Ownership", "/ownership"],
  ["Developers", "/developers"],
];
const icons = [PanelsTopLeft, Wallet, Users, BookOpen, Sunrise, Plug];

function Links({ current }: Pick<NavProps, "current">) {
  return pages.map(([label, href]) => (
    <a key={href} href={href} aria-current={current === href ? "page" : undefined}>
      {label}
    </a>
  ));
}

function Products({ groups }: Pick<NavProps, "groups">) {
  return (
    <>
      <div className="nav-groups">
        {groups.map((group, i) => (
          <div key={i}>
            <h3>{i ? "Put AI to work" : "Run your community"}</h3>
            {group.map(([label, note, href], j) => {
              const Icon = icons[i * 3 + j];
              return (
                <a key={href} href={href}>
                  <Icon size={18} strokeWidth={1.6} />
                  <span>
                    {label}
                    {href === "/#members-board" && <Maximize2 size={11} />}
                    <small>{note}</small>
                  </span>
                </a>
              );
            })}
          </div>
        ))}
      </div>
      <div className="nav-tail">
        <a
          href="/discover"
          onClick={() =>
            captureProductAnalyticsEvent("find_community_clicked", {
              placement: matchMedia("(max-width:714px)").matches ? "phone_menu" : "header",
            })
          }
        >
          Explore communities <ArrowUpRight size={14} />
        </a>
        <a href="/c/polynet">
          See a live community <ArrowUpRight size={14} />
        </a>
      </div>
    </>
  );
}

function Dropdown({ groups }: Pick<NavProps, "groups">) {
  const [open, set] = useState(false);
  const box = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null),
    timer = useRef<number | undefined>(undefined);
  function cancel() {
    clearTimeout(timer.current);
  }
  function close() {
    cancel();
    set(false);
  }
  useEffect(() => {
    function outside(e: PointerEvent) {
      if (!box.current?.contains(e.target as Node)) close();
    }
    function escape(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (box.current?.contains(document.activeElement)) trigger.current?.focus();
      close();
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      cancel();
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, []);
  return (
    <div
      className="drop46"
      ref={box}
      onMouseEnter={() => {
        cancel();
        if (matchMedia("(hover:hover)").matches) timer.current = window.setTimeout(() => set(true), 170);
      }}
      onMouseLeave={() => {
        cancel();
        if (!box.current?.querySelector("a:focus")) timer.current = window.setTimeout(close, 200);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) close();
      }}
    >
      <button
        ref={trigger}
        className="menu-button"
        aria-expanded={open}
        aria-controls="product-menu"
        onClick={() => {
          cancel();
          set(!open);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            cancel();
            set(true);
            requestAnimationFrame(() => box.current?.querySelector("a")?.focus());
          }
        }}
      >
        Product <ChevronDown size={14} />
      </button>
      {open && (
        <div
          className="panel46"
          id="product-menu"
          onClick={(e) => {
            if (e.target instanceof Element && e.target.closest("a")) close();
          }}
        >
          <Products groups={groups} />
        </div>
      )}
    </div>
  );
}

function Mobile({ Brand, groups, current, join }: NavProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const node = ref.current!;
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = "hidden";
    node.showModal();
    node.querySelector("button")?.focus();
    const wide = matchMedia("(min-width:715px)");
    const close = () => node.close();
    wide.addEventListener("change", close);
    return () => {
      if (node.open) node.close();
      wide.removeEventListener("change", close);
      root.style.overflow = overflow;
    };
  }, [open]);
  return (
    <div className="phone-menu">
      <button
        className="phone-menu-button"
        aria-label="Open menu"
        aria-expanded={open}
        aria-controls="phone-menu"
        onClick={() => setOpen(true)}
      >
        <Menu size={20} />
      </button>
      {open && (
        <dialog
          className="phone-menu-panel"
          id="phone-menu"
          ref={ref}
          aria-label="Site menu"
          onClose={(e) => {
            if (!e.currentTarget.open) setOpen(false);
          }}
          onClick={(e) => {
            if (e.target instanceof Element && e.target.closest("a")) ref.current?.close();
          }}
        >
          <div className="nav-head">
            <Brand />
            <button className="phone-menu-button" aria-label="Close menu" onClick={() => ref.current?.close()}>
              <X size={21} />
            </button>
          </div>
          <div className="nav-scroll">
            <div className="nav-main">
              <Links current={current} />
            </div>
            <Products groups={groups} />
          </div>
          <div className="nav-actions">
            <a href="/login">Sign in</a>
            <button
              className="cta"
              onClick={() => {
                ref.current?.close();
                join();
              }}
            >
              Start a community
            </button>
          </div>
        </dialog>
      )}
    </div>
  );
}

export function Header({ Brand, groups, join }: Omit<NavProps, "current">) {
  const current = (globalThis.location?.pathname ?? "/").replace(/\/$/, "");
  return (
    <header className="topbar">
      <Brand />
      <nav className="topbar-links" aria-label="Site">
        <Dropdown groups={groups} />
        <Links current={current} />
      </nav>
      <nav aria-label="Account">
        <a href="/login">Sign in</a>
        <button className="cta cta-small" aria-label="Start a community" onClick={() => join()}>
          <span className="long">Start a community</span>
          <span className="short">Start free</span>
        </button>
        <Mobile {...{ Brand, groups, current, join }} />
      </nav>
    </header>
  );
}
