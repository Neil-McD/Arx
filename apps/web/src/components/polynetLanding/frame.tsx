import { useRef, useLayoutEffect } from "react";
import { ArrowRight } from "lucide-react";
import { Desktop } from "./desktop";
import { startHorizon } from "./horizon";

export function Hero({
  join,
  setup,
  marks,
  children,
}: React.PropsWithChildren<{ join: () => void; setup: React.ReactNode; marks: React.ReactNode }>) {
  const canvas = useRef<HTMLCanvasElement>(null),
    mark = useRef<HTMLDivElement>(null);
  useLayoutEffect(
    () =>
      startHorizon(canvas.current!, {
        hour: "dusk",
        mark: mark.current!,
        soft: false,
        sun: ({ top, view, still }) => {
          const p = still ? 0 : Math.min(1, Math.max(0, -top / (view * 0.72)));
          return { up: 1 - 1.15 * p, dim: 0.62 * p };
        },
      }),
    [],
  );
  return (
    <section className="hero39" id="top" aria-labelledby="hero-title">
      <canvas className="land-hero" aria-hidden="true" ref={canvas} />
      <div className="intro38">
        <h1 id="hero-title">
          Own your community.
          <br />
          Run it with <em>your AI.</em>
        </h1>
        <p>
          Sell memberships, teach courses and build a community that remembers what it learns. Bring your own AI and
          stay in control.
        </p>
        <div className="actions38">
          <button type="button" className="cta start38" onClick={join}>
            Start a community
          </button>
          {setup}
        </div>
        <div className="integrations38">
          {marks}
          <span>
            Free for unlimited members <span aria-hidden="true">·</span>{" "}
            <a href="https://github.com/Neil-McD/Arx" target="_blank" rel="noopener">
              Open source
            </a>
          </span>
        </div>
        <a className="program48" href="/developers">
          <span className="by48">
            <em>Programmable</em> by design
          </span>
          <ArrowRight size={15} />
        </a>
      </div>
      <div className="mark-hero" ref={mark} />
      <Desktop>{children}</Desktop>
    </section>
  );
}

export function Closing({ join }: { join: () => void }) {
  return (
    <>
      <section className="end36" aria-labelledby="closing-title">
        <div className="arc36" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </div>
        <h2 id="closing-title" className="title38">
          Your community is
          <br />
          <em>one name away.</em>
        </h2>
        <button type="button" className="cta" onClick={() => join()}>
          Start a community
        </button>
      </section>
    </>
  );
}
