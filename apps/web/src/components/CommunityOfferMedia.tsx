import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CommunityLandingPage } from "../../../../shared/cloudCommunityLandingGateway";
import { StableFramedMedia } from "../../../../shared/StableFramedMedia";
import type { CoverFrame } from "../../../../shared/coverFrameUi";
import { Icon } from "../v1/kit";

type Community = CommunityLandingPage["community"];
type Slide = { src: string; label: string; frame?: CoverFrame; video?: string; duration?: string; course?: boolean };
type EditorialMedia = { intro?: Slide; image?: Slide; appHost?: string };

// Bundled media is attached to the immutable community ID, never a reusable slug.
const media: Record<string, EditorialMedia> = {
  jh7ayd0xt55nens0nhegyz6phx852shk: {
    intro: { label: "Meet Polynet", duration: "0:15", src: "/community-media/polynet-intro.jpg", video: "/community-media/polynet-intro.mp4" },
  },
  jh7403h0712df8vxp3s841z8v98m0gcd: {
    appHost: "eoncity.io", image: { label: "Eon City", src: "/community-media/eon-city.jpg" },
  },
};

export function offerSlides(c: Community, appHost?: string): Slide[] {
  const entry = c.id ? media[c.id] : undefined;
  const slides: Slide[] = [];
  if (c.banner_url) slides.push({ src: c.banner_url, label: c.name, frame: {
    focusX: c.banner_focus_x, focusY: c.banner_focus_y, zoom: c.banner_zoom,
  } });
  if (entry?.intro) slides.push(entry.intro);
  if (entry?.image && entry.appHost === appHost) slides.push(entry.image);
  for (const course of c.courses) {
    if (course.banner_url && !slides.some(slide => slide.src === course.banner_url)) {
      slides.push({ src: course.banner_url, label: course.title, course: true });
    }
  }
  return slides;
}

export function OfferDialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return <dialog className="offer-dialog" aria-label={title} ref={ref} onCancel={close}>
    <header><strong>{title}</strong><button type="button" aria-label="Close" onClick={close}><Icon name="close" /></button></header>
    {children}
  </dialog>;
}

export function OfferGallery({ slides }: { slides: Slide[] }) {
  const [choice, setChoice] = useState<string>();
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const start = useRef<{ x: number; y: number } | null>(null);
  const ref = useRef<HTMLElement>(null);
  const [small, setSmall] = useState(() => window.innerWidth <= 620);
  useEffect(() => {
    const parent = ref.current?.parentElement;
    if (!parent || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setSmall(entry.contentRect.width <= 620));
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  const intro = slides.find(s => s.video);
  const list = small && intro ? [intro, ...slides.filter(s => s !== intro)] : slides;
  const index = Math.max(0, list.findIndex(s => s.src === choice));
  const item = list[index];
  useEffect(() => {
    const strip = ref.current?.querySelector<HTMLElement>(".offer-slides");
    const active = strip?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (small && strip && active) strip.scrollLeft = active.offsetLeft - (strip.clientWidth - active.offsetWidth) / 2;
  }, [index, small]);
  const move = (step: number) => setChoice(list[(index + list.length + step) % list.length].src);
  return <section ref={ref} className="offer-gallery" aria-label="Community gallery"
    onKeyDown={e => {
      if (playing || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
      e.preventDefault();
      move(e.key === "ArrowRight" ? 1 : -1);
    }}>
    <div className="offer-stage" onTouchStart={e => {
      const t = e.touches[0];
      start.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
    }} onTouchEnd={e => {
      if (!start.current) return;
      const t = e.changedTouches[0], dx = t.clientX - start.current.x;
      if (Math.abs(dx) > Math.max(45, Math.abs(t.clientY - start.current.y))) move(dx < 0 ? 1 : -1);
      start.current = null;
    }}>
      {item.video ? <button className="offer-poster" type="button" aria-label={"Play " + item.label} onClick={() => setPlaying(true)}>
        {slides[0].src !== item.src && <StableFramedMedia className="offer-backdrop" alt="" imageUrl={slides[0].src} />}
        <StableFramedMedia className="offer-presenter" alt="" imageUrl={item.src} frame={{ focusX: 0.4, focusY: 0.36 }} />
        <strong><small>Before you join</small>{item.label}</strong>
        <span><Icon name="play" /></span>
        {item.duration && <time>{item.duration}</time>}
      </button> : item.course ? <StableFramedMedia className="offer-slide-cover" imageUrl={item.src} alt={item.label} /> :
        <StableFramedMedia className="offer-banner" imageUrl={item.src} frame={item.frame} alt={item.label} />}
      {intro && index === 0 && !item.video && <button className="offer-watch" type="button" onClick={() => setPlaying(true)}><Icon name="play" />Watch intro</button>}
      {list.length > 1 && [-1, 1].map(step => <button type="button" key={step} className="offer-skip" aria-label={step < 0 ? "Previous slide" : "Next slide"} onClick={() => move(step)}><Icon name="arrow" /></button>)}
    </div>
    {list.length > 1 && <div className="offer-slides">{list.map((s, i) =>
      <button type="button" key={s.src} aria-label={s.label} aria-pressed={i === index} onClick={() => setChoice(s.src)}>
        <StableFramedMedia className="offer-thumb" imageUrl={s.src} alt="" />{s.video && <Icon name="play" />}
      </button>)}</div>}
    {playing && intro && <OfferDialog title={intro.label} close={() => setPlaying(false)}>
      {failed ? <p>Video unavailable. <a href={intro.video}>Open video</a></p> :
        <video src={intro.video} controls autoPlay playsInline onError={() => setFailed(true)} />}
    </OfferDialog>}
  </section>;
}
