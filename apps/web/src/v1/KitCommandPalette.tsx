// Design system v1: the command palette (the mock's, behind "Search or ask"
// and ⌘K). Where to go, what to ask the guide, and the other communities;
// typing narrows them and Enter on the last row asks the guide as typed.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { paletteItems, paletteSections, type PaletteCommunity, type PaletteItem, type PalettePlace } from "../../../../shared/commandPalette";
import { navigateInternalPolynetPath, resolveInternalPolynetPath } from "../../../../shared/internalPolynetLink";
import { askGuide, registerCommandPalette } from "../components/guideSearch";
import { usePaletteKnowledge, type KnowledgeSearch } from "./usePaletteKnowledge";
import { cx, Icon, KitApp } from "./kit";

export type PaletteActions = {
  openPlace: (id: string) => void;
  openCommunity: (id: string) => void;
};

export function KitCommandPalette(props: {
  places: PalettePlace[];
  suggestions: string[];
  communities: PaletteCommunity[];
  actions: PaletteActions;
  // The community the palette's questions belong to.
  communityId: string | null;
  // Without the agent the palette only searches.
  agentOn?: boolean;
  knowledgeSearch?: KnowledgeSearch;
}) {
  const placeholder = props.agentOn === false ? "Search" : "Search or ask your guide";
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, select] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => registerCommandPalette(() => setOpen((current) => !current)), []);
  useEffect(() => {
    if (!open) return;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery("");
    select(null);
    window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => returnFocusRef.current?.focus?.();
  }, [open]);

  const knowledge = usePaletteKnowledge(props.knowledgeSearch, props.communityId, open && Boolean(query.trim()) && !query.trim().startsWith("#"));
  const sections = useMemo(
    () => paletteSections({ query, knowledge: knowledge.entries, places: props.places, suggestions: props.suggestions, communities: props.communities, ask: props.agentOn !== false }),
    [query, knowledge.entries, props.places, props.suggestions, props.communities, props.agentOn],
  );
  const items = useMemo(() => paletteItems(sections), [sections]);
  // Preserve an explicit keyboard selection when live results arrive. Never
  // submit to the Guide by default if Knowledge is pending or unavailable.
  const chosen = items.findIndex((item) => item.id === selected);
  const hot = chosen >= 0 ? chosen : knowledge.message && items[0]?.kind === "ask" ? -1 : 0;
  const move = (step: number) => {
    if (!items.length) return;
    const index = hot < 0 ? (step < 0 ? items.length - 1 : 0) : (hot + step + items.length) % items.length;
    const next = items[index];
    select(next.id);
    document.getElementById("kit-palette-" + next.id)?.scrollIntoView({ block: "nearest" });
  };

  if (!open) return null;

  const close = () => setOpen(false);
  const run = (item: PaletteItem | undefined) => {
    if (!item) return;
    close();
    if (item.kind === "place") props.actions.openPlace(item.id);
    else if (item.kind === "community") props.actions.openCommunity(item.id);
    else if (item.kind === "knowledge") {
      const path = resolveInternalPolynetPath(item.path);
      if (path) void navigateInternalPolynetPath(path);
    } else askGuide(item.question, props.communityId);
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") { event.preventDefault(); move(1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); move(-1); }
    else if (event.key === "Enter") { event.preventDefault(); run(items[hot]); }
    else if (event.key === "Escape") { event.preventDefault(); close(); }
  };

  let index = -1;
  return createPortal(
    <KitApp view="home" part="palette">
      <div className={cx("veil")} onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
        <div className={cx("pal")} role="dialog" aria-modal="true" aria-label={placeholder} onKeyDown={onKeyDown}>
          <div className={cx("q")}>
            <Icon name="search" />
            <input ref={inputRef} value={query} onChange={(event) => { select(null); setQuery(event.target.value); document.getElementById("kit-palette-list")?.scrollTo(0, 0); }}
              placeholder={placeholder} aria-label={placeholder}
              role="combobox" aria-expanded="true" aria-controls="kit-palette-list"
              aria-activedescendant={items[hot] ? `kit-palette-${items[hot].id}` : undefined} />
            <button type="button" className={cx("pal-cancel")} onClick={close}>Cancel</button>
          </div>
          {knowledge.message ? <div className={cx("pal-status")} role="status">{knowledge.message}</div> : null}
          {!knowledge.message && query.trim() && !items.length ? <div className={cx("pal-status")} role="status">No matches found.</div> : null}
          <div className={cx("res")} id="kit-palette-list" role="listbox">
            {sections.map((section) => (
              <div key={section.key} className={cx("g")} role="group" aria-label={section.label}>
                <span className={cx("lab")}>{section.label}</span>
                {section.items.map((item) => {
                  index += 1;
                  const position = index;
                  return (
                    <button key={item.id} type="button" id={`kit-palette-${item.id}`} role="option" aria-selected={position === hot}
                      className={cx("opt", item.kind === "ask" && "askg", position === hot && "hot")}
                      onMouseMove={() => select(item.id)} onClick={() => run(item)}>
                      {item.kind === "place" || item.kind === "knowledge" ? <Icon name={item.icon} /> : null}
                      {item.kind === "ask" ? <Icon name="spark" /> : null}
                      {item.kind === "community" ? <span className={cx("mark", "pal-mark")}>{item.initials}</span> : null}
                      <span className={cx("opt-label")}>{item.kind === "ask" && section.items.length === 1 && query.trim() ? <>Ask: <b>{item.label}</b></> : item.label}{item.kind === "knowledge" && item.snippet ? <small>{item.snippet}</small> : null}</span>
                      {item.kind !== "ask" && item.hint ? <em>{item.hint}</em> : null}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
          <div className={cx("foot")}><span><kbd>↵</kbd>open</span><span><kbd>↑↓</kbd>move</span><span><kbd>esc</kbd>close</span></div>
        </div>
      </div>
    </KitApp>,
    document.body,
  );
}
