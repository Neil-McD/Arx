#!/usr/bin/env python3
"""Turn the hi-fi mock's stylesheet into the v1 kit's CSS Module.

The visual rules stay exactly the mock's. Only three mechanical changes:
  1. The mock switches state with hidden radio buttons (`:has(.v-home:checked)`).
     Each of those becomes a plain class on the kit's root that React sets
     (`.on-v-home`); the mock's default view (no radio checked) is `.on-v-home`.
  2. Rules that would reach outside the kit (`*`, `body`, bare element
     selectors such as `kbd`) are scoped under `.app`, the kit's root.
  3. The mock loads Geist and Newsreader from Google Fonts; the app ships the
     same faces as "Geist Variable" and "Newsreader Variable".
  4. The kit renders real buttons and inputs where the mock used labels and
     spans, so a reset with zero specificity (`:where()`) strips the browser's
     button styles. It can never outrank a rule from the mock.
  5. Rules for screens the app does not have are left out: a mock rule whose
     every selector needs a class no app source names (see drop_unused).

Run: python3 scripts/design/build_v1_kit_css.py  (--stdout prints instead of writing)
Source: docs/design/hifi-mock/style.css  Output: apps/web/src/v1/kit.module.css
"""
import re, pathlib, sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
src = (ROOT / "docs/design/hifi-mock/style.css").read_text()

def convert_selector(sel: str) -> str | None:
    s = sel.strip()
    if s == "body":
        return None
    if s == "*":
        return ".app, .app *"
    s = s.replace(":not(:has(input[name=v]:checked))", ".on-v-home")
    s = re.sub(r":has\(\.([\w-]+):checked\)", r".on-\1", s)
    s = re.sub(r":has\(input\[[^\]]*\]:checked\)", ".on-any", s)
    if ".app" not in s and not s.startswith(":root"):
        s = ".app " + s
    return s

def convert_block(text: str) -> str:
    out = []
    i = 0
    while i < len(text):
        brace = text.find("{", i)
        if brace == -1:
            out.append(text[i:]); break
        head = text[i:brace]
        # find matching close
        depth, j = 0, brace
        while True:
            if text[j] == "{": depth += 1
            elif text[j] == "}":
                depth -= 1
                if depth == 0: break
            j += 1
        body = text[brace + 1:j]
        h = head.strip()
        if h.startswith("@keyframes") or h.startswith("@font-face"):
            out.append(head + "{" + body + "}")
        elif h.startswith("@media") or h.startswith("@supports"):
            out.append(head + "{" + convert_block(body) + "}")
        else:
            sels = [convert_selector(x) for x in split_top(h)]
            sels = [x for x in sels if x]
            if sels:
                lead = head[: len(head) - len(head.lstrip())]
                out.append(lead + ",".join(sels) + "{" + body + "}")
        i = j + 1
    return "".join(out)

def split_top(s: str) -> list[str]:
    parts, depth, cur = [], 0, ""
    for ch in s:
        if ch == "(": depth += 1
        elif ch == ")": depth -= 1
        if ch == "," and depth == 0:
            parts.append(cur); cur = ""
        else:
            cur += ch
    parts.append(cur)
    return parts

# The block marked "frame" draws the mock's own window; the app draws its
# frame in design-v1.css, so the kit leaves it out.
src = re.sub(r"/\* frame:.*?/\* /frame \*/", "", src, flags=re.S)
# Comments go first: left in, they glue onto the next selector.
css = convert_block(re.sub(r"/\*.*?\*/", "", src, flags=re.S))
css = css.replace("--sans:'Geist','Inter',system-ui,sans-serif", "--sans:'Geist Variable','Geist','Inter',system-ui,sans-serif")
css = css.replace("--serif:'Newsreader',Georgia,serif", "--serif:'Newsreader Variable','Newsreader',Georgia,serif")
css = css.replace("font-family:'Geist','Inter',sans-serif", "font-family:'Geist Variable','Geist','Inter',sans-serif")
# The mock's sample course cover is a file beside the mock; the app has it in public/.
css = css.replace("url(./polynet-earth.webp)", "url(/design-lab/polynet-earth.webp)")

# 5. The mock draws screens the app does not have. A rule from the mock is
#    left out when every one of its selectors needs a class that no app source
#    names (apps/web/src and shared/, tests aside); a selector list keeps only
#    the selectors the app can match. A class counts as named when its exact
#    word appears anywhere in that source, or the source builds it from a
#    prefix (`on-v-${view}`, `v${props.index}`). Classes inside :not(),
#    :is(), :where() and :has() never count against a selector. When the app
#    starts using one of the mock's classes, run this script again: the rule
#    comes back.
def app_words() -> tuple[set[str], tuple[str, ...]]:
    words: set[str] = set()
    prefixes: set[str] = set()
    files = [ROOT / "apps/web/index.html", ROOT / "apps/web/publicPages.ts"]
    for base in (ROOT / "apps/web/src", ROOT / "shared"):
        files += sorted(
            p for p in base.rglob("*")
            if p.is_file() and p.suffix in {".ts", ".tsx", ".js", ".jsx", ".mjs", ".json", ".html"}
            and ".test." not in p.name and "node_modules" not in p.parts
        )
    for p in files:
        text = p.read_text(errors="ignore")
        for w in re.findall(r"[A-Za-z_][\w-]*", text):
            words.add(w)
            if w.endswith("-") and len(w) > 1:
                prefixes.add(w)
        prefixes.update(re.findall(r"([\w-]+)\$\{", text))
    return words, tuple(sorted(prefixes))

APP_WORDS, APP_PREFIXES = app_words()

def built_by_app(c: str) -> bool:
    # `on-v-${view}` builds any on-v-*; `v${props.index}` builds v0, v1 or rT.
    return any(
        c.startswith(p) and (p.endswith("-") or (len(c) > len(p) and (c[len(p)].isdigit() or c[len(p)].isupper())))
        for p in APP_PREFIXES
    )

def selector_needs_unused_class(sel: str) -> bool:
    s = re.sub(r"\"[^\"]*\"|'[^']*'|\[[^\]]*\]", "", sel)
    while True:
        m = re.search(r":(?:not|is|where|has)\(", s)
        if not m:
            break
        depth, j = 0, m.end() - 1
        while j < len(s):
            depth += s[j] == "("
            depth -= s[j] == ")"
            if depth == 0:
                break
            j += 1
        s = s[: m.start()] + s[j + 1 :]
    return any(
        c not in APP_WORDS and not built_by_app(c)
        for c in re.findall(r"\.(-?[A-Za-z_][\w-]*)", s)
    )

def drop_unused(text: str) -> str:
    out, i = [], 0
    while i < len(text):
        brace = text.find("{", i)
        if brace == -1:
            out.append(text[i:]); break
        head = text[i:brace]
        depth, j = 0, brace
        while True:
            if text[j] == "{": depth += 1
            elif text[j] == "}":
                depth -= 1
                if depth == 0: break
            j += 1
        body = text[brace + 1:j]
        h = head.strip()
        if h.startswith("@media") or h.startswith("@supports"):
            inner = drop_unused(body)
            if inner.strip():
                out.append(head + "{" + inner + "}")
        elif h.startswith("@"):
            out.append(head + "{" + body + "}")
        else:
            parts = split_top(h)
            sels = [x.strip() for x in parts if not selector_needs_unused_class(x)]
            if len(sels) == len(parts):
                out.append(head + "{" + body + "}")
            elif sels:
                lead = head[: len(head) - len(head.lstrip())]
                out.append(lead + ",".join(sels) + "{" + body + "}")
        i = j + 1
    return "".join(out)

css = drop_unused(css)
css += """
/* Kit addition (see the script): browser defaults off, at zero specificity. */
:where(.app) :where(button){margin:0;padding:0;border:0;background:none;color:inherit;font:inherit;line-height:inherit;letter-spacing:inherit;text-align:inherit;cursor:pointer}
:where(.app) :where(input,textarea){margin:0;font:inherit;color:inherit}
/* A button never stretches like the mock's block labels did; these do. */
:where(.app) :where(button.cover,button.row,button.item,button.me){width:-webkit-fill-available;width:stretch}

/* Kit addition: a part of the app (a page's middle, or its right column)
   inside the app's own frame, instead of the mock's whole 900px window. */
.app.part{min-width:0;width:100%;height:100%;background:transparent}
.app.part.rail-part{height:auto;min-height:100%;overflow:visible}
.app.part>.rail{width:auto;flex:1;border-left:0}
.app.part .scroll{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain}
.app.part .scroll>.home{padding-bottom:56px}
.app.part.on-v-home .eyebrow{margin-top:20px}
.app.part.on-v-home .dock{position:relative;padding-top:4px;background:var(--surface-raised,var(--panel,var(--bg)))}
.app.part.on-v-home .dock::before{content:"";position:absolute;left:0;right:0;top:-20px;height:20px;pointer-events:none;background:linear-gradient(180deg,transparent 0%,var(--surface-raised,var(--panel,var(--bg))) 100%)}
.app.part.on-v-home .link{color:var(--ink2);font-weight:500}
.app.part.on-v-home .link:hover{color:var(--ink)}
.app.part.on-v-home.on-t-on .v0{position:relative}
.app.part.on-v-home.on-t-on .eyebrow,.app.part.on-v-home.on-t-on .hello{display:none}
.app.part.on-v-home.on-t-on .scroll>.home{padding-bottom:calc(var(--kit-home-dock-height,148px) + 16px)}
.app.part.on-v-home.on-t-on .talk{margin-top:20px;gap:22px}
.app.part.on-v-home.on-t-on .talk .mine:not(.re){max-width:min(76%,520px);padding:10px 14px;font-size:14.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere}
.app.part.on-v-home.on-t-on .talk .theirs{gap:12px}
.app.part.on-v-home.on-t-on .talk .theirs>div{flex:1;min-width:0;font-size:14.5px;line-height:1.6;color:var(--ink1)}
.app.part.on-v-home.on-t-on .talk .theirs>div p{font-size:14.5px;line-height:1.6;color:var(--ink1);margin:0 0 10px}
.app.part.on-v-home.on-t-on .talk .theirs>div p:last-of-type{margin-bottom:0}
.app.part.on-v-home.on-t-on .talk .theirs>div :is(ul,ol){margin:8px 0 10px;padding-left:20px;display:grid;gap:5px}
.app.part.on-v-home.on-t-on .talk .theirs>div :is(h1,h2,h3,h4){margin:14px 0 6px;font-size:14.5px;font-weight:600;color:var(--ink)}
.app.part.on-v-home.on-t-on .talk .theirs>div :is(h1,h2,h3,h4):first-child{margin-top:0}
.app.part.on-v-home.on-t-on .talk-acts{display:flex;align-items:center;gap:6px;margin-top:6px;opacity:0;transition:opacity .15s var(--ease)}
.app.part.on-v-home.on-t-on .talk .theirs:hover .talk-acts,.app.part.on-v-home.on-t-on .talk .theirs:focus-within .talk-acts,.app.part.on-v-home.on-t-on .talk-acts:has(.is-copied){opacity:1}
@media (hover:none){.app.part.on-v-home.on-t-on .talk-acts{opacity:.72}}
.app.part.on-v-home.on-t-on .talk-copy{display:inline-flex;align-items:center;gap:5px;padding:3px 7px;margin-left:-7px;border-radius:6px;font-size:12px;font-weight:500;color:var(--ink3);transition:color .14s var(--ease),background .14s var(--ease)}
.app.part.on-v-home.on-t-on .talk-copy:hover{color:var(--ink);background:var(--s2)}
.app.part.on-v-home.on-t-on .talk-copy.is-copied{color:var(--ink1)}
.app.part.on-v-home.on-t-on .dock{position:absolute;left:0;right:0;bottom:0;z-index:2;padding-top:34px;pointer-events:none;background:linear-gradient(180deg,transparent 0%,color-mix(in srgb,var(--surface-raised,var(--panel,var(--bg))) 70%,transparent) 38%,var(--surface-raised,var(--panel,var(--bg))) 66%,var(--surface-raised,var(--panel,var(--bg))) 100%)}
.app.part.on-v-home.on-t-on .dock::before{content:none}
.app.part.on-v-home.on-t-on .dock>*{pointer-events:auto}
.app .day::before{background:linear-gradient(90deg,transparent 0%,transparent 8%,var(--line2) 100%)}
.app .day::after{background:linear-gradient(90deg,var(--line2) 0%,transparent 92%,transparent 100%)}
/* A part that flows inside the app's own scrolling box (a channel's feed):
   it sits at the bottom of the box, as the newest message should. */
.app.part.flow-part{height:auto;margin-top:auto;overflow:visible;display:block;flex:none}
.app.part.flow-part .feed{padding:0}
/* The banner card on its own in the app's left column; its menu may overflow. */
.app.part.cover-part{height:auto;display:block;overflow:visible;flex:none}
.app .cover .cover-bg{position:absolute;inset:0;width:100%;height:100%;z-index:0;pointer-events:none;background:var(--s2)}
.app .cover::before{z-index:1;pointer-events:none;border-radius:inherit;box-shadow:inset 0 0 0 1px rgba(var(--w),.10);transition:box-shadow .18s var(--ease)}
.app .cover:hover::before{box-shadow:inset 0 0 0 1px rgba(255,255,255,.22)}
.app .cover>:not(.cover-bg){position:relative;z-index:2}
/* The reply box with a growing textarea where the mock has a one-line input. */
.app .ask textarea{flex:1;min-width:0;align-self:center;padding:12px 0;max-height:148px;resize:none;background:transparent;border:0;outline:0;color:var(--ink);font:inherit;font-size:15px;line-height:22px}
.app .ask textarea::placeholder{color:var(--ink3)}
.app .ask .send:not(:disabled){cursor:pointer}
.app .ask:focus-within .send:disabled{background:var(--s2);color:var(--ink3);box-shadow:none}

/* Kit addition: the live Members table (the mock draws it still). */
.app button.trow{width:100%;text-align:left;cursor:pointer}
.app button.trow:disabled{cursor:default}
.app .find input{flex:1;min-width:0;background:transparent;border:0;outline:0;color:var(--ink);font:inherit;font-size:13px}
.app .find input::placeholder{color:var(--ink3)}
.app .note-add{display:flex;flex-direction:column;gap:8px;align-items:flex-start}
.app .note-add textarea{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:9px;border:1px solid var(--line);background:var(--field);color:var(--ink);font:inherit;font-size:13px;line-height:1.45;resize:vertical;outline:0}
.app .note-add textarea:focus{border-color:var(--line2)}
.app .note-add textarea::placeholder{color:var(--ink3)}
.app .note-del{margin-left:8px;color:var(--ink3);font-size:12px;text-decoration:underline}
.app .lab .priv{float:right;font-style:normal;font-weight:400}
.app button.p{width:100%;text-align:left}
/* Knowledge in the app (the classroom): the mock's cards and rows as real
   buttons, the ask field as a button that opens the guide, the done circle's
   on state, and the note forms in the right column. */
.app button.kcourse,.app button.kl,.app button.src{width:100%;text-align:left}
.app button.src{width:calc(100% + 20px)}
.app .kask-btn{width:100%;cursor:pointer;color:var(--ink3);font-size:14px}
.app .kask-btn span{flex:1;text-align:left}
.app .kl.d .ic{color:var(--ink2)}
.app .kcover{background-color:var(--s2)}
.app .kn-note-title{margin:2px 0 0;font-size:20px;font-weight:600;letter-spacing:-.015em}
.app .kn-body p{margin:0 0 10px;font-size:15px;line-height:1.55;color:var(--ink2)}
.app .kn-form{display:flex;flex-direction:column;gap:10px}
.app .kn-form input,.app .kn-form textarea{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:9px;border:1px solid var(--line);background:var(--field);color:var(--ink);font:inherit;font-size:14px;line-height:1.5;outline:0;resize:vertical}
.app .kn-form input:focus,.app .kn-form textarea:focus{border-color:var(--line2)}
.app .kn-form input::placeholder,.app .kn-form textarea::placeholder{color:var(--ink3)}
.app .r2 .kick{display:flex}
/* Editing a lesson where it is read: the outline's move buttons, the title
   as the lesson's own serif heading, the video slot above the text, and the
   bar with Cancel and Save. */
.app .kl-row{display:flex;align-items:center;gap:4px}
.app .kl-row>.kl{flex:1;min-width:0}
.app .kedit-title{display:block;width:100%;box-sizing:border-box;margin:6px 0 0;padding:0;border:0;outline:0;background:transparent;color:var(--ink);font-family:var(--serif);font-weight:var(--serif-w);font-size:30px;letter-spacing:-.018em;line-height:1.15}
.app .kedit-title::placeholder{color:var(--ink3)}
.app .kedit-video{display:flex;align-items:center;gap:12px;width:100%;max-width:100%;min-width:0;box-sizing:border-box;margin-top:18px;padding:12px;border-radius:14px;border:1px dashed var(--line2);background:var(--s1)}
.app .kedit-video.has{border-style:solid}
.app .kedit-video>div{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.app .kedit-video input{width:100%;padding:0;border:0;outline:0;background:transparent;color:var(--ink);font:inherit;font-size:14px}
.app .kedit-video input::placeholder{color:var(--ink3)}

/* The command palette in the app: the mock's veil and card over the whole
   window, a real input in its query row, results that scroll, and rows that
   are buttons. */
.app.part.palette-part{position:fixed;inset:0;z-index:1000;width:auto;height:auto;display:block;overflow:visible;pointer-events:none}
.app.palette-part .veil{display:block;position:fixed;pointer-events:auto}
.app.palette-part .pal{position:fixed;top:min(136px,12vh);width:min(580px,calc(100vw - 32px));margin-left:calc(min(580px,calc(100vw - 32px)) / -2)}
.app .pal .q input{flex:1;min-width:0;padding:0;border:0;outline:0;background:transparent;color:var(--ink);font:inherit;font-size:16px}
.app .pal .q input::placeholder{color:var(--ink3)}
.app .pal-cancel{display:none;flex:none;padding:0 4px;border:0;background:none;color:var(--accent,var(--blue-ink));font:inherit;font-size:14px;font-weight:500;cursor:pointer}
.app .pal .res{max-height:min(480px,62vh);overflow-y:auto;padding-bottom:6px}
.app .pal button.opt{width:100%;text-align:left;cursor:pointer}
.app .pal .opt-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .pal .opt-label b{font-weight:500;color:var(--ink)}
.app .pal .pal-status{padding:10px 18px;font-size:13px;color:var(--ink2)}
.app .pal .opt:has(small){height:56px}
.app .pal .opt-label small{display:block;overflow:hidden;text-overflow:ellipsis;font-size:12px;color:var(--ink2);margin-top:3px}
.app .pal .opt em{max-width:38%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--ink2)}
@media (max-width:520px){.app .pal .opt:has(small){position:relative;padding-bottom:18px;height:62px}.app .pal .opt-label small{position:absolute;left:38px;right:10px;bottom:8px}}
.app .pal .pal-mark{width:20px;height:20px;border-radius:6px;font-size:9px}
@media (max-width:760px){.app.palette-part .veil{background:var(--bg);-webkit-backdrop-filter:none;backdrop-filter:none}.app.palette-part .pal{left:0;right:0;top:0;bottom:0;width:100%;height:100dvh;margin-left:0;border:0;border-radius:0;box-shadow:none;display:flex;flex-direction:column}.app .pal .q{height:auto;min-height:54px;padding:calc(8px + env(safe-area-inset-top,0px)) 14px 8px}.app .pal-cancel{display:inline-flex;align-items:center;min-height:36px}.app .pal .res{flex:1;max-height:none;padding-bottom:calc(16px + env(safe-area-inset-bottom,0px))}.app .pal .foot{display:none}}

/* Home's right column. */
/* The guide's brief, the first part of a right panel (mock: Pods3Inside,
   Home3): a quiet aurora card, its label and age, a short summary, and the
   channels it came from. */
.app .brief{border:1px solid rgba(var(--au),.26);background:linear-gradient(180deg,rgba(var(--au),.09),rgba(var(--au),.03));border-radius:10px;padding:12px 14px 13px;display:flex;flex-direction:column;gap:8px}
.app .brief .gl{display:flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600;letter-spacing:.02em;color:var(--aurora-ink)}
.app .brief .gl .ic{width:13px;height:13px}
.app .brief .gl em{margin-left:auto;font-style:normal;font-weight:400;color:rgba(196,178,252,.6)}
.app .brief p{margin:0;font-size:13.5px;line-height:1.55;color:var(--ink)}
.app .brief-from{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:12px;color:var(--ink3)}
.app .brief-from button{color:inherit;cursor:pointer}.app .brief-from button:hover{color:var(--ink)}
.app .brief p.fold{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
.app button.brief-more{align-self:flex-start;margin-top:-2px;font-size:12.5px;font-weight:500;color:var(--aurora-ink);cursor:pointer}
/* A right panel's parts (mock: "Right panels, second pass"). No dividers:
   parts are set apart by space (the rail's own gap) and type. Each is a
   small label, with a fact after it and an action on its right, then rows
   of one line that never wrap. */
.app .rz{display:flex;flex-direction:column;gap:6px;min-width:0}
.app .rz>.lab{display:flex;align-items:center;gap:8px;min-height:22px;margin-bottom:2px;font-size:11.5px;font-weight:500;letter-spacing:.01em;color:var(--ink3)}
.app .rz>.lab{white-space:nowrap}
.app .rz>.lab em{font-style:normal;font-weight:400;opacity:.8;min-width:0;overflow:hidden;text-overflow:ellipsis}
.app .rz>.lab em::before{content:"·";margin-right:8px}
.app .rz>.lab .la{margin-left:auto}
.app .rz>.lab .la-group{margin-left:auto;display:inline-flex;align-items:center;gap:6px;flex:none}
.app .rz>.lab .la-group .la{margin-left:0}
/* A panel's small action ("Open", "All events", "Show") is text in the accent colour, not a boxed button. */
.app button.la,.app a.la{height:24px;padding:0 2px;border-radius:4px;border:0;background:none;font-size:12.5px;font-weight:500;letter-spacing:0;color:var(--accent,var(--blue-ink));cursor:pointer;display:inline-flex;align-items:center;gap:5px;text-decoration:none;transition:color .14s var(--ease),background .14s var(--ease)}
.app button.la:hover:not(:disabled),.app a.la:hover{color:var(--ink);background:none}
.app button.la:focus-visible,.app a.la:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.app button.la[aria-expanded="true"]{color:var(--ink);background:none}
/* The same in every right-hand column and the brain's side panel: a small
   secondary button (Edit, Copy link, See it as members do, Leave pod) is
   accent text. The main action (go) keeps its button; Cancel stays quiet text. */
.app .rail .btn.sm:not(.go),.app .brainside .btn.sm:not(.go){height:24px;padding:0 2px;border:0;border-radius:4px;background:none;box-shadow:none;font-size:12.5px;font-weight:500}
.app .rail .btn.sm:not(.go):not(.txt),.app .brainside .btn.sm:not(.go):not(.txt){color:var(--accent,var(--blue-ink));background:none}
.app .rail .btn.sm:not(.go):not(.txt):hover:not(:disabled),.app .brainside .btn.sm:not(.go):not(.txt):hover:not(:disabled){color:var(--ink);background:none}
.app .rail .btn.sm:not(.go):hover:not(:disabled),.app .brainside .btn.sm:not(.go):hover:not(:disabled){color:var(--ink);background:none}
.app .rail .btn.sm:not(.go):focus-visible,.app .brainside .btn.sm:not(.go):focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.app .rail .acts:has(>.btn.sm:not(.go)),.app .brainside .acts:has(>.btn.sm:not(.go)){gap:4px 16px}
.app button.la:disabled{opacity:.45;cursor:not-allowed}
.app button.la.ico{width:24px;height:24px;padding:0;justify-content:center;border-radius:6px;border:0;background:none;color:var(--ink3)}
.app button.la.ico:hover:not(:disabled){background:var(--s2);color:var(--ink)}
.app button.la.ico .ic{width:13px;height:13px}
.app .ln{display:flex;align-items:center;gap:9px;min-height:28px;min-width:0;font-size:13.5px;color:var(--ink);white-space:nowrap}
.app .ln>.t{min-width:0;overflow:hidden;text-overflow:ellipsis}
.app .ln>.t.dim{color:var(--ink3)}
.app .ln>em{margin-left:auto;padding-left:8px;font-style:normal;font-size:12.5px;color:var(--ink3);flex:none}
.app .ln>.la{margin-left:auto;flex:none;padding:0 2px}
.app .ln>i.dot{width:6px;height:6px;border-radius:50%;background:rgb(var(--au));flex:none}
.app .ln>i.dot.amber{background:#e0a84f}
.app button.ln{width:100%;text-align:left;cursor:pointer}.app button.ln:hover>.t{text-decoration:underline;text-decoration-color:var(--line2);text-underline-offset:3px}
.app .ln .stack .av{box-shadow:0 0 0 2px var(--panel,var(--bg))}
.app .av.s .community-dm-kit-avatar{font-size:11px}
/* The next thing to do: what, a small line under it, the way in on the right. */
.app .nx{display:flex;align-items:center;gap:12px;min-width:0}
.app .nx>div,.app .nx .nx-go{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.app .nx .nx-go{padding:6px 8px;margin:-6px -8px;border-radius:8px;text-align:left;cursor:pointer;transition:background .14s var(--ease)}
.app .nx .nx-go:hover{background:var(--s1)}
.app .nx .nx-go:hover b{text-decoration:underline;text-decoration-color:var(--line2);text-underline-offset:3px}
.app .nx .nx-go:focus-visible{outline:2px solid var(--line2);outline-offset:1px}
.app .nx b{font-size:15px;font-weight:600;color:var(--ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.app .nx small{font-size:12.5px;color:var(--ink3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.app .nx .btn{margin-left:auto;height:30px;padding:0 14px;border-radius:8px;flex:none;text-decoration:none}
/* What needs the host, first in the panel: one row and its two answers. */
.app .need{display:flex;align-items:center;gap:8px;font-size:13.5px;color:var(--ink2)}
.app .need>.t{margin-right:auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .need>.t b{font-weight:600;color:var(--ink)}
.app .need .btn{height:26px;padding:0 10px;font-size:12px}
.app .needs{display:flex;flex-direction:column;gap:6px}
/* What a panel keeps at its foot: things looked at rarely, opened in place. */
.app .railfoot{margin-top:auto;padding-top:12px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:4px 16px}
.app .railfoot button{height:24px;padding:0 2px;border-radius:4px;border:0;background:none;font-size:12.5px;font-weight:500;color:var(--accent,var(--blue-ink));cursor:pointer;display:inline-flex;align-items:center;transition:color .14s var(--ease)}
.app .railfoot button:hover{color:var(--ink);background:none}
.app .railfoot button[aria-expanded="true"]{color:var(--ink);background:none}
.app .rail .acts{flex-wrap:wrap}
.app .rail .btn:not(.go):not(.txt){background:var(--s1)}
.app .rail .btn:not(.go):not(.txt):hover:not(:disabled){background:var(--s2);border-color:rgba(var(--w),.22)}
/* A pod's landing page, the Pods page's right panel. */
.app .land{display:flex;flex-direction:column;gap:26px;flex:1;min-width:0;max-width:100%}
.app .land>*{min-width:0;max-width:100%}
.app .land header{overflow-wrap:anywhere}
/* A panel that keeps something at its foot fills the column's height. */
.app.part.rail-part:has(>.rail>.land),.app.part.rail-part:has(>.rail>.railfoot){display:flex;flex-direction:column}
.app.part.rail-part>.rail:has(>.land),.app.part.rail-part>.rail:has(>.railfoot){flex:1}
.app .land h2{margin:0;font-size:20px;font-weight:600;letter-spacing:-.01em;color:var(--ink)}
.app .land-p{margin:6px 0 0;font-size:14px;line-height:1.5;color:var(--ink2)}
.app .land .podget{margin:14px 0 0}
.app .joinbar{margin-top:auto;display:flex;flex-direction:column;gap:7px}
.app .joinbar .btn{height:40px;font-size:14px;border-radius:10px;justify-content:center}
.app .joinbar small{font-size:12px;color:var(--ink3);text-align:center}
/* The community brain (KitBrainMap): neurons and synapses. */
.app svg.brain{display:block;width:100%;height:auto;overflow:visible}
.app svg.brain-page{height:100%}
/* A panel's map is drawn in pixels: one loud thing (what is new), the rest quiet. */
.app svg.brain-panel .brain-fibre{stroke-width:1;stroke:rgba(var(--w),.26)}
.app svg.brain-panel .brain-spoke{stroke-width:.7;stroke:rgba(var(--w),.1)}
.app svg.brain-panel .brain-branch{stroke:rgba(var(--w),.13)}
.app svg.brain-panel .brain-arc{stroke-width:.6;stroke:rgba(var(--au),.18)}
.app svg.brain-panel .brain-lesson{stroke:none;fill:rgba(var(--w),.42)}
.app svg.brain-panel .brain-lesson.done{fill:var(--ink)}
.app svg.brain-panel .brain-cell{stroke-width:.9;stroke:rgba(var(--w),.4)}
.app svg.brain-panel .brain-nucleus{fill:rgba(var(--w),.4)}
.app svg.brain-panel .brain-dot.taught{stroke-width:1}
.app svg.brain-panel .brain-core-ring{stroke-width:.8}
.app .brainmini{display:block;width:100%;padding:6px 0;margin:0 0 4px;border-radius:10px;text-align:center}
.app button.brainmini{cursor:pointer;transition:background .12s}
.app button.brainmini:hover{background:rgba(var(--w),.035)}
.app .brainmini svg.brain-panel{max-height:230px;margin:0 auto}
.app .braincap{display:block;margin:-2px 0 6px;text-align:center;font-size:11.5px;color:var(--ink3)}
.app .brain-glow-in{stop-color:rgb(var(--au));stop-opacity:.55}
.app .brain-mine-in{stop-color:#8a91e3;stop-opacity:.55}
.app .brain-glow-out{stop-color:rgb(var(--au));stop-opacity:0}
.app .brain-fibre{fill:none;stroke:rgba(var(--w),.36);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.app .brain-spoke{fill:none;stroke:rgba(var(--w),.2);stroke-width:1.2;stroke-linecap:round}
.app .brain-spoke.gap{stroke:rgba(224,168,79,.5)}
.app .brain-branch{fill:none;stroke:rgba(var(--w),.2);stroke-linecap:round}
.app .brain-arc{fill:none;stroke:rgba(var(--au),.28);stroke-width:.9;stroke-linecap:round}
.app .brain-arc.hot{stroke:rgba(var(--au),.75);stroke-width:1.3}
/* A course: a line in from the centre (trunk) and a faint line to each lesson (spoke). */
.app .brain-fibre.trunk{stroke-width:1.2;stroke:rgba(var(--w),.2)}
.app .brain-fibre.spoke{stroke-width:1;stroke:rgba(var(--w),.22)}
.app .brain-course{fill:#d3d6dc}
.app .brain-course.dim{fill:rgba(var(--w),.2)}
.app svg.brain-panel .brain-fibre.trunk{stroke-width:.8;stroke:rgba(var(--w),.16)}
.app svg.brain-panel .brain-fibre.spoke{stroke-width:.7;stroke:rgba(var(--w),.24)}
.app .brain-fibre.dim,.app .brain-spoke.dim{stroke:rgba(var(--w),.1)}
.app .brain-branch.dim,.app .brain-arc.dim{stroke:rgba(var(--w),.05)}
.app .brain-dot{fill:#8b8f98}
.app .brain-dot.fresh{fill:#c4b2fc}
.app .brain-dot.taught{fill:var(--bg);stroke:#aeb2ba;stroke-width:1.5}
.app .brain-dot.mine{fill:#8a91e3}
.app .brain-dot.dim{fill:#34363c;stroke:none}
/* A lesson is a solid dot: grey until this reader has finished it, then bright. */
.app .brain-lesson{fill:#7c818b;stroke:none}
.app .brain-lesson.done{fill:var(--ink);stroke:none}
.app .brain-lesson.mine{fill:#8a91e3;stroke:none}
.app .brain-lesson.dim{fill:#34363c;stroke:none}
.app .brain-cell{fill:var(--bg);stroke:var(--ink);stroke-width:1.6}
.app .brain-cell.other{stroke-dasharray:2.4 2.2;stroke:#aeb2ba}
.app .brain-cell.closed{stroke:#6b6e76;stroke-width:1.3}
.app .brain-cell.dim{stroke:#34363c}
.app .brain-cell.gap{stroke:#e0a84f}
.app .brain-nucleus{fill:var(--ink)}.app .brain-nucleus.dim{fill:#34363c}.app .brain-nucleus.gap{fill:#e0a84f}
.app .brain-membrane{fill:rgba(var(--w),.012);stroke:rgba(var(--w),.16);stroke-dasharray:1.5 4}
.app .brain-ring{fill:none;stroke:#fff;stroke-width:1.3}
.app .brain-core{fill:#fff}
.app .brain-core-ring{fill:none;stroke:rgba(var(--au),.5)}
.app .brain-hit{fill:transparent}
.app .brain-node.pickable{cursor:pointer;outline:none}
.app .brain-node.pickable:focus-visible .brain-hit{stroke:rgba(var(--w),.6);stroke-width:1}
.app svg.brain text{font-family:inherit}
.app .brain-center{font-size:14px;font-weight:600;fill:var(--ink);paint-order:stroke;stroke:var(--bg);stroke-width:4px;stroke-linejoin:round}
.app .brain-hub{font-size:14px;font-weight:600;fill:var(--ink);paint-order:stroke;stroke:var(--bg);stroke-width:4px;stroke-linejoin:round}
.app .brain-hub.dim{fill:rgba(var(--w),.4)}.app .brain-hub.gap{fill:#e0a84f}.app .brain-hub.closed{font-weight:400;fill:var(--ink3)}
.app .brain-gapnote{font-size:11.5px;fill:#e0a84f}
.app .brain-name{font-size:12.5px;fill:rgba(var(--w),.78)}
.app .brain-name.dim{fill:rgba(var(--w),.28)}.app .brain-name.on{fill:#fff;font-weight:600}
/* The brain as a page in Knowledge: its counts and readings, then the map filling the rest. */
.app .brainpage{position:relative;height:100%;min-height:420px;overflow:hidden}
.app .brainstage{position:absolute;inset:0;display:flex}
.app .brainbar{position:absolute;left:0;right:0;top:0;display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:18px 56px 0;pointer-events:none}
.app .brainbar>*{pointer-events:auto}
.app .brainbar .sub{margin:0}
.app .seg{margin-left:auto;display:flex;background:var(--bg);padding:2px;border-radius:8px;border:1px solid var(--line2)}
.app .seg button{height:26px;padding:0 12px;border-radius:6px;font-size:12.5px;color:var(--ink2);cursor:pointer}
.app .seg button.on{background:rgba(var(--w),.09);color:var(--ink)}
.app .brainside{position:absolute;top:0;right:0;bottom:0;width:380px;max-width:100%;box-sizing:border-box;overflow-y:auto;overflow-x:hidden;padding:20px 24px 24px;background:var(--bg);border-left:1px solid var(--line2);display:flex;flex-direction:column;gap:14px;animation:brainside .18s ease-out}
@keyframes brainside{from{transform:translateX(24px)}to{transform:none}}
/* The side panel's course: its cover, and how far you are. */
.app .brain-cover{display:block;width:100%;aspect-ratio:16/7;overflow:hidden;border-radius:10px;margin:0 0 14px;background:var(--s2)}
.app .brain-progress{display:flex;flex-direction:column;gap:6px;margin:4px 0 14px;font-size:12.5px;color:var(--ink3)}
.app .brain-progress-bar{display:block;height:3px;border-radius:2px;background:rgba(var(--w),.1);overflow:hidden}
.app .brain-progress-bar>span{display:block;height:100%;border-radius:2px;background:var(--ink)}
/* The pod editor's cover: a small preview beside its buttons. */
.app .podform-cover{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.app .podform-cover img{width:96px;aspect-ratio:16/7;object-fit:cover;border-radius:6px}
/* A pod card with its Settings action in the top right corner. */
.app .podcard-wrap{position:relative;display:flex;flex-direction:column;min-width:0}
.app .podcard-wrap>.podcard{flex:1;width:100%}
.app .podcard-wrap>.podcard-set{position:absolute;top:12px;right:12px}
.app .podcard-wrap:has(>.podcard-set)>.podcard .podname{padding-right:60px}
/* A pod's settings: one window over the whole app (the palette's veil). */
.app.part.podsettings-part{position:fixed;inset:0;z-index:1000;width:auto;height:auto;display:block;overflow:visible;pointer-events:none}
.app.podsettings-part .veil{display:flex;align-items:flex-start;justify-content:center;position:fixed;pointer-events:auto;padding:min(72px,8vh) 16px 24px;overflow-y:auto}
.app .podset{position:relative;width:min(880px,100%);max-height:calc(100vh - 2 * min(72px,8vh));display:flex;flex-direction:column;border-radius:14px;border:1px solid var(--line2);background:var(--pop,var(--bg));box-shadow:var(--pop-shadow);overflow:hidden;outline:0;animation:pop .24s var(--ease) both}
.app .podset-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:18px 22px 10px}
.app .podset-head h2{margin:4px 0 0;font-size:19px;font-weight:600;color:var(--ink)}
.app .podset-x{width:30px;height:30px;display:grid;place-items:center;border:0;border-radius:8px;background:none;color:var(--ink3);cursor:pointer}
.app .podset-x:hover{background:var(--s2);color:var(--ink)}.app .podset-x .ic{width:15px;height:15px}
.app .podset-tabs{display:flex;gap:4px;padding:0 18px;border-bottom:1px solid var(--line)}
.app .podset-tabs button{height:36px;padding:0 10px;border:0;border-bottom:2px solid transparent;background:none;color:var(--ink3);font-size:13px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.app .podset-tabs button:hover{color:var(--ink)}
.app .podset-tabs button.on{color:var(--ink);border-bottom-color:var(--accent,var(--ink))}
.app .podset-tabs em{font-style:normal;min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:var(--accent);color:#fff;font-size:10.5px;display:inline-grid;place-items:center}
.app .podset-body{flex:1;overflow-y:auto;padding:20px 22px 24px}
.app .podset-split{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,300px);gap:28px}
@media (max-width:760px){.app .podset-split{grid-template-columns:minmax(0,1fr)}}
.app .podset-form{display:flex;flex-direction:column;gap:16px;min-width:0}
.app .podset-field{display:flex;flex-direction:column;gap:6px}
.app .podset-label{font-size:12px;font-weight:600;color:var(--ink2)}
.app .podset-field textarea,.app .podset-field input,.app .podset-search{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid var(--line2);background:var(--field,var(--s1));color:var(--ink);font:inherit;font-size:13.5px;line-height:1.5;resize:vertical;outline:0}
.app .podset-field textarea:focus,.app .podset-field input:focus,.app .podset-search:focus{border-color:var(--accent)}
.app .podset-inline{display:flex;gap:8px;align-items:center}.app .podset-inline input{flex:1;min-width:0}
.app .podset-price{display:flex;align-items:center;gap:6px;color:var(--ink3)}.app .podset-price input{width:120px}
.app .podset-preview{display:flex;flex-direction:column;gap:10px;padding:14px;border-radius:12px;border:1px solid var(--line);background:var(--bg);align-self:start}
.app .podset-preview .land{padding:0}
.app .podset-cover{display:block;width:100%;aspect-ratio:16/7;overflow:hidden;border-radius:9px;margin:0 0 12px;background:var(--s2)}
.app .podset-people{display:flex;flex-direction:column;gap:22px}
.app .podset-people section{display:flex;flex-direction:column;gap:2px}
.app .podset-people .lab em{font-style:normal;margin-left:6px;color:var(--ink3)}
.app .podset-row{display:flex;align-items:center;gap:10px;min-height:40px;padding:4px 0;border-bottom:1px solid var(--line)}
.app .podset-row .t{flex:1;min-width:0;font-size:13.5px;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .podset-row>em{font-style:normal;font-size:12px;color:var(--ink3);white-space:nowrap}
.app .podset-host{margin-left:8px;padding:1px 6px;border-radius:5px;background:var(--s2);font-size:11px;color:var(--ink2)}
.app .podset-search{margin:6px 0 4px}
.app .podset-danger{margin-top:12px;padding-top:16px;border-top:1px solid var(--line);display:flex;flex-direction:column;align-items:flex-start;gap:8px}
@media (max-width:760px){.app.podsettings-part .veil{padding:0;align-items:stretch}.app .podset{width:100%;height:100dvh;max-height:100dvh;border-radius:0;border:0;box-shadow:none}.app .podset-head{padding:calc(14px + env(safe-area-inset-top,0px)) 16px 10px}.app .podset-x{width:38px;height:38px}.app .podset-tabs{padding:0 12px;gap:2px;overflow-x:auto;-webkit-overflow-scrolling:touch}.app .podset-tabs button{height:42px;padding:0 12px;flex:none;white-space:nowrap}.app .podset-body{padding:16px 16px calc(24px + env(safe-area-inset-bottom,0px))}.app .podset-field textarea,.app .podset-field input,.app .podset-search{font-size:16px}.app .podset-row{flex-wrap:wrap;gap:6px 10px;padding:10px 0}.app .podset-row .t{flex:1 1 calc(100% - 48px)}.app .podset-row>em{margin-left:38px}.app .podset-inline{flex-wrap:wrap}}
@media (prefers-reduced-motion:reduce){.app .brainside{animation:none}}
.app .brainside .sub2{white-space:normal;line-height:1.45}
.app .brainside .acts{margin-top:2px;flex-wrap:wrap}
.app .brainside .podform select{width:100%}
.app .brainside .bad{margin:0;font-size:13px}
.app .brainside-x{align-self:flex-end;min-width:28px;height:28px;padding:0 8px;border-radius:8px;color:var(--ink3);font-size:15px;line-height:1;cursor:pointer}
.app .brainside-x:hover{color:var(--ink);background:rgba(var(--w),.07)}
@media (max-width:1023px){.app .brainside{width:100%;border-left:0}.app .brainside-x{align-self:flex-start;font-size:13px;padding:0}.app .brainbar{padding:12px 16px 0;gap:8px 12px}.app .brainbar .sub{font-size:12.5px}.app .brainzoom{left:16px;bottom:16px}.app .brainzoom button{min-width:34px;height:34px}}
.app .brainwrap{position:relative;flex:1;min-width:0;min-height:0;overflow:hidden}
.app .brainwrap svg.brain-page{position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:grab;user-select:none;overflow:hidden}
.app .brainwrap svg.brain-page:active{cursor:grabbing}
.app .brainzoom{position:absolute;left:56px;bottom:20px;display:flex;gap:4px}
.app .brainzoom button{min-width:30px;height:30px;padding:0 9px;border-radius:8px;border:1px solid var(--line2);background:var(--bg);color:var(--ink2);font-size:13px;cursor:pointer}
.app .brainzoom button:hover{color:var(--ink)}
.app .brainzoom button:disabled{opacity:.4;cursor:default}

/* Pods (docs/specs/pods-v0.md): one page of pod cards, and the new-pod form. */
.app .podgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px;margin-top:20px}
.app button.podcard{display:flex;flex-direction:column;align-items:flex-start;gap:6px;min-height:120px;padding:16px;border-radius:10px;border:1px solid var(--line2);background:var(--panel2,var(--s1));text-align:left;cursor:pointer;transition:border-color .15s var(--ease),background .15s var(--ease)}
.app button.podcard:hover{border-color:rgba(var(--w),.18);background:var(--s2)}
.app .podname{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:600;color:var(--ink)}
.app .podname .ic{width:15px;height:15px;color:var(--ink3)}
.app .podpurpose{font-size:13px;line-height:1.5;color:var(--ink2)}
.app .podmeta{margin-top:auto;font-size:12px;color:var(--ink3)}
.app button.podnew{align-items:center;justify-content:center;flex-direction:row;gap:8px;border-style:dashed;color:var(--ink3);font-size:13px}
.app .podform{display:flex;flex-direction:column;gap:10px;margin-top:16px;max-width:560px}
.app .podform input,.app .podform textarea{width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid var(--line2);background:var(--field);color:var(--ink);font:inherit;font-size:14px;outline:0;resize:vertical}
.app .podform input:focus,.app .podform textarea:focus{border-color:rgba(var(--w),.2)}
.app .podask{font-size:12px;color:var(--accent,var(--blue))}
.app .podout{display:flex;flex-direction:column;align-items:flex-start;gap:6px;min-height:120px;padding:16px;border-radius:10px;border:1px solid var(--line2);background:var(--panel2,var(--s1))}
.app button.podout{text-align:left;cursor:pointer;transition:border-color .15s var(--ease),background .15s var(--ease)}
.app button.podout:hover{border-color:rgba(var(--w),.18);background:var(--s2)}
/* The pod picked: its pitch is in the right column. */
.app .podsel{border-color:var(--accent,var(--line2));box-shadow:inset 0 0 0 1px var(--accent,var(--line2))}
.app .podpage .acts{display:flex;flex-wrap:wrap;gap:8px}
/* The pitch in the right column: its width, smaller type, long words wrap. */
.app .podform-row{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.app .podform-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--ink2);cursor:pointer}
.app .podform-check input{width:auto}
.app .podform-seats{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--ink2)}
.app .podform-seats input{width:96px}
.app .podprice{font-size:13px;color:var(--ink);font-weight:500}
.app .podpage{display:flex;flex-direction:column;gap:14px;max-width:620px;margin-top:20px}
.app .podpage .podname{font-size:20px}
.app .podget{margin:4px 0 0;padding-left:18px;display:flex;flex-direction:column;gap:6px;font-size:14px;color:var(--ink)}
.app .podleave{display:flex;flex-direction:column;gap:8px;margin-top:8px}
.app .podnote-body{margin:8px 0 6px;font-size:13px;line-height:1.55;color:var(--ink2)}
.app .podnote-body p{margin:0 0 8px}
.app .podform select{padding:7px 10px;border-radius:8px;border:1px solid var(--line2);background:var(--field);color:var(--ink);font:inherit;font-size:13px}

/* Links drawn as the mock's buttons (Join, Add to calendar). */
.app a.btn{text-decoration:none}
.app .btn.sm.on .ic{width:13px;height:13px}

/* Kit addition: Knowledge's one list of notes, files and links, and the
   row that adds to it in place (Nov 14 mock). */
.app .krows{margin-top:8px}
.app .krow{display:grid;grid-template-columns:18px minmax(0,1fr) auto;gap:0 12px;align-items:center;min-height:48px;width:100%;text-align:left;border-top:1px solid var(--line);color:inherit}
.app .krows>.krow:first-child{border-top:0}
.app button.krow:hover .t b{text-decoration:underline;text-decoration-color:var(--line2)}
.app .krow .ic{width:16px;height:16px;color:var(--ink3)}
.app .krow .t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--ink3);font-size:13px}
.app .krow .t b{font-size:13.5px;font-weight:550;color:var(--ink);margin-right:8px}
.app .krow .from{display:inline-flex;align-items:center;gap:8px;font-size:12px;color:var(--ink3);white-space:nowrap}
.app .krow.add .t{color:var(--ink2)}
.app .khint{margin-top:8px;font-size:12.5px;color:var(--ink2)}
.app .kwait{display:flex;flex-direction:column;align-items:flex-start;gap:6px;padding:12px;border-radius:8px;border:1px solid rgba(var(--au),.22);background:rgba(var(--au),.05)}
.app .kwait p{margin:0;font-size:13.5px;font-weight:500;line-height:1.4;color:var(--ink)}

/* Kit addition: Events (Nov 14 mock). The row that adds an event, the box it
   opens into, the question Cancel asks in the row, and the public switch. */
.app .evparts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 12px;margin-top:12px;padding-right:4px}
.app .evparts label{display:flex;flex-direction:column;gap:4px;min-width:0}
.app .evparts label.wide{grid-column:1/-1}
.app .evparts label>span{font-size:12px;color:var(--ink3)}
.app .evparts input:not([type=checkbox]),.app .evparts select,.app .evparts textarea{width:100%;box-sizing:border-box;min-height:34px;padding:6px 10px;border-radius:8px;border:1px solid var(--line);background:var(--field);color:var(--ink);font:inherit;font-size:13.5px;line-height:1.5;outline:0;resize:vertical}
.app .evparts input:focus,.app .evparts select:focus,.app .evparts textarea:focus{border-color:var(--line2)}
.app .evparts input::placeholder{color:var(--ink3)}
.app .evswitch small{display:block;margin-top:2px;font-size:12px;color:var(--ink3)}
.app .everr{margin-top:10px;font-size:13px;color:var(--bad)}
.app .evdim{opacity:.5}
/* Events, Nov 16: what's next as a card, later and past as rows, and the
   panel that opens on a pick or holds the form. */
.app .evtop{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}
.app .evtop .btn{flex:none}
.app .evlead{margin:0;font-size:20px;font-weight:600;letter-spacing:-.01em;color:var(--ink)}
.app .evday{display:flex;flex-direction:column;align-items:center;justify-content:center;flex:none;width:84px;height:84px;border-radius:10px;border:1px solid var(--line2);background:var(--s1)}
.app .evday b{font-size:30px;font-weight:600;line-height:1;letter-spacing:-.02em;color:var(--ink)}
.app .evday span{margin-top:5px;font-size:12px;color:var(--ink3)}
.app .evday.sm{width:48px;height:48px;border-radius:8px}.app .evday.sm b{font-size:17px}.app .evday.sm span{margin-top:2px;font-size:11px}
.app .evday.past{opacity:.55}
.app .evnext{display:grid;grid-template-columns:84px minmax(0,1fr);gap:0 22px;margin-top:10px;padding:22px 24px;border-radius:12px;border:1px solid var(--line2);background:var(--panel2,var(--s1))}
.app .evnext.on{border-color:rgba(var(--w),.28)}
.app .evnext-cancelled{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px 8px;margin-top:8px;padding:0;border:0;background:none;font:inherit;font-size:13px;line-height:1.4;color:var(--ink2);text-align:left;cursor:pointer;transition:color .14s var(--ease)}
.app .evnext-cancelled>span:last-child{min-width:0;overflow-wrap:anywhere}
.app .evnext-cancelled:hover{color:var(--ink)}
.app .nx-cancel{display:inline-flex;align-items:center;gap:7px;max-width:100%;margin:7px 0 0;padding:0;border:0;background:none;font:inherit;font-size:12.5px;line-height:1.4;color:var(--ink2);text-align:left;cursor:pointer;transition:color .14s var(--ease)}
.app .nx-cancel>span:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .nx-cancel:hover{color:var(--ink)}
.app .evnext h2{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;margin:6px 0 0;font-size:22px;font-weight:600;letter-spacing:-.012em;color:var(--ink)}
.app .evsoon{display:inline-flex;align-items:center;gap:8px;font-size:12px;font-weight:500;color:var(--aurora-ink)}
.app .evsoon i{width:6px;height:6px;border-radius:50%;background:var(--aurora-ink);box-shadow:0 0 0 4px rgba(var(--au),.18)}
.app .evnext-when{margin:6px 0 0;font-size:14.5px;color:var(--ink)}
.app .evnext-where{display:flex;align-items:center;gap:7px;margin:3px 0 0;font-size:13.5px;color:var(--ink3)}
.app .evnext-say{margin:12px 0 0;max-width:620px;font-size:14px;line-height:1.55;color:var(--ink2);white-space:pre-wrap;overflow-wrap:anywhere}
.app .evnext-acts{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:16px}
.app .evnext-acts .btn{gap:6px}
.app .evtag{display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;border-radius:5px;border:1px solid var(--line2);font-size:11.5px;font-weight:500;letter-spacing:0;color:var(--ink2);white-space:nowrap}
.app .evtag.pod{border-color:rgba(var(--au),.4);color:var(--aurora-ink)}
.app .evtag.pub{border-color:rgba(95,211,141,.38);color:#7fdca4}
.app .evtag.bad{border-color:var(--bad-line,rgba(240,104,104,.4));color:var(--bad,#f38b8b)}
.app .evrow.evcancelled .evrow-t b{color:var(--ink2)}
.app .evnote-input{width:100%;height:34px;padding:0 10px;border-radius:8px;border:1px solid var(--line2);background:var(--s1);color:var(--ink);font-size:13px}
.app .evnote-input::placeholder{color:var(--ink3)}
.app .evsect{display:flex;align-items:center;gap:8px;margin-top:30px}
.app .evsect em{font-style:normal;font-size:12px;color:var(--ink3);opacity:.8}
.app .evmore{display:inline-flex;align-items:center;gap:4px;margin-left:auto;font-size:12.5px;color:var(--ink2);cursor:pointer}
.app .evmore:hover{color:var(--ink)}
.app .evrows{margin-top:8px}
.app .evrow{display:grid;grid-template-columns:48px minmax(0,1fr) auto;gap:0 16px;align-items:center;width:calc(100% + 24px);min-height:68px;margin:0 -12px;padding:0 12px;border-radius:10px;text-align:left;cursor:pointer;position:relative}
.app .evrow+.evrow::before{content:"";position:absolute;left:12px;right:12px;top:0;height:1px;background:var(--line)}
.app .evrow:hover,.app .evrow.on{background:var(--s1)}.app .evrow.on{background:var(--s2)}
.app .evrow:hover::before,.app .evrow:hover+.evrow::before,.app .evrow.on::before,.app .evrow.on+.evrow::before{opacity:0}
.app .evrow-t{display:flex;flex-direction:column;min-width:0}
.app .evrow-t b{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;font-size:14.5px;font-weight:550;color:var(--ink)}
.app .evrow-t small{margin-top:2px;font-size:13px;color:var(--ink3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .evrow-go{color:var(--ink3)}
.app .evquiet{margin-top:26px;padding:24px;border-radius:12px;border:1px dashed var(--line2)}
.app .evquiet h3{margin:0;font-size:17px;font-weight:600;color:var(--ink)}
.app .evquiet p{margin:6px 0 0;font-size:14px;color:var(--ink2)}
.app .evp{display:flex;flex-direction:column;gap:26px;flex:1;min-width:0;position:relative}
.app .evp header{padding-right:30px;overflow-wrap:anywhere}
.app .evp header .lab{font-size:11.5px;font-weight:500;color:var(--ink3)}
.app .evp h2{margin:6px 0 0;font-size:21px;font-weight:600;letter-spacing:-.012em;color:var(--ink)}
.app .evp-when{margin:8px 0 0;font-size:14.5px;color:var(--ink)}
.app .evp-also{margin:2px 0 0;font-size:12.5px;color:var(--ink3)}
.app .evp-tags{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.app .evp-tags:empty{display:none}
.app .evp-say{margin:0;font-size:14px;line-height:1.55;color:var(--ink2);white-space:pre-wrap;overflow-wrap:anywhere}
.app .evp-x{position:absolute;top:-4px;right:-6px;display:flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:8px;color:var(--ink3);cursor:pointer}
.app .evp-x:hover{color:var(--ink);background:rgba(var(--w),.07)}
.app .evp .evswitch{margin-top:6px}
.app .evp-foot{display:flex;flex-direction:column;gap:8px;margin-top:auto;padding-top:8px}
.app .evp-foot .btn{height:36px;justify-content:center;gap:7px;font-size:13.5px}
.app .evp .two{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.app .evp-ask{display:flex;flex-direction:column;gap:8px;font-size:13.5px;color:var(--ink)}
.app .evp-note{font-size:12px;color:var(--ink3)}
.app .evparts.one{grid-template-columns:minmax(0,1fr);margin-top:0;padding:0;border:0}
.app .evfield{display:flex;flex-direction:column;gap:4px;min-width:0}
.app .evfield>span{font-size:12px;color:var(--ink3)}
.app .evseg{display:flex;padding:2px;border-radius:8px;border:1px solid var(--line2)}
.app .evseg button{flex:1;height:28px;padding:0 6px;text-align:center;border-radius:6px;font-size:12.5px;color:var(--ink2);cursor:pointer;white-space:nowrap}
.app .evseg button.on{background:rgba(var(--w),.09);color:var(--ink)}
.app.part.rail-part:has(>.rail>.evp){display:flex;flex-direction:column}
.app.part.rail-part>.rail:has(>.evp){flex:1}
/* Events right-panel 30-day rolling calendar: five compact Sun–Sat weeks,
   subtle dots for upcoming and cancelled dates, and the selected day below. */
.app .evcal{display:flex;flex-direction:column;gap:22px;min-width:0}
.app .evcal-grid-wrap{display:flex;flex-direction:column;gap:4px}
.app .evcal-dow{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:3px;text-align:center;font-size:11px;font-weight:500;color:var(--ink3);padding-bottom:2px}
.app .evcal-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:3px}
.app .evcal-day{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;height:42px;padding:3px 0;border-radius:8px;border:1px solid transparent;font-size:12.5px;font-weight:450;font-variant-numeric:tabular-nums;color:var(--ink1);cursor:pointer;transition:background .14s var(--ease),border-color .14s var(--ease),color .14s var(--ease)}
.app .evcal-day:hover{background:var(--s1);color:var(--ink)}
.app .evcal-day:focus-visible{outline:2px solid var(--blue);outline-offset:1px}
.app .evcal-day.past{color:var(--ink3);opacity:.52}
.app .evcal-day.past:hover{opacity:.85}
.app .evcal-day.has{color:var(--ink);font-weight:550}
.app .evcal-day.today{background:var(--s1);border-color:var(--line2);color:var(--ink);font-weight:600}
.app .evcal-day.on{background:var(--s2);border-color:rgba(var(--w),.26);color:var(--ink);font-weight:600;opacity:1}
.app:is(.light:not(.on-mode-dark),.on-mode-light) .evcal-day.on{border-color:rgba(13,17,23,.26)}
.app .evcal-day.mstart{padding-top:9px}
.app .evcal-mon{position:absolute;top:2px;left:0;right:0;text-align:center;font-size:8.5px;font-weight:600;letter-spacing:.02em;line-height:1;color:var(--ink3);pointer-events:none}
.app .evcal-num{line-height:1}
.app .evcal-dots{display:flex;align-items:center;justify-content:center;gap:3px;height:5px}
.app .evcal-dots i{width:4px;height:4px;border-radius:50%;background:var(--aurora-ink)}
.app .evcal-dots i.bad{background:var(--bad,#f38b8b)}
.app .evcal-summary{margin:0;font-size:12.5px;line-height:1.5;color:var(--ink3)}
.app .evcal-list{display:flex;flex-direction:column;gap:2px}
.app .evcal-item{display:flex;align-items:center;gap:10px;width:calc(100% + 16px);margin:0 -8px;padding:7px 8px;border-radius:8px;text-align:left;cursor:pointer;transition:background .14s var(--ease)}
.app .evcal-item:hover{background:var(--s1)}
.app .evcal-item-t{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.app .evcal-item-t b{display:flex;align-items:center;gap:6px;min-width:0;font-size:13.5px;font-weight:550;color:var(--ink)}
.app .evcal-item-t b>span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .evcal-item.cancelled .evcal-item-t b>span:first-child{color:var(--ink2)}
.app .evcal-item-t small{font-size:12px;color:var(--ink3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.app .evcal-item-go{flex:none;color:var(--ink3)}
.app .evcal-empty{margin:0;font-size:13px;line-height:1.45;color:var(--ink3)}
.app .evcal-add{align-self:flex-start;margin-top:2px}
@media (max-width:700px){.app .evnext{grid-template-columns:60px minmax(0,1fr);gap:0 14px;padding:16px}.app .evnext .evday{width:60px;height:60px}.app .evnext .evday b{font-size:22px}.app .evnext h2{font-size:18px}.app .evnext-acts{grid-column:1/-1}.app .evnext-acts .btn{flex:1;height:38px;justify-content:center}.app .evtop{flex-wrap:wrap}}
:where(:root[data-layout="phone"]) .app .evnext{grid-template-columns:60px minmax(0,1fr);gap:0 14px;padding:16px}
:where(:root[data-layout="phone"]) .app .evnext .evday{width:60px;height:60px}:where(:root[data-layout="phone"]) .app .evnext .evday b{font-size:22px}
:where(:root[data-layout="phone"]) .app .evnext h2{font-size:18px}
:where(:root[data-layout="phone"]) .app .evnext-acts{grid-column:1/-1}:where(:root[data-layout="phone"]) .app .evnext-acts .btn{flex:1;height:38px;justify-content:center}
.app .evswitch{display:flex;align-items:flex-start;gap:12px;font-size:13.5px}
.app .evswitch>span{flex:1;min-width:0}
.app .evsw{flex:none;position:relative;width:34px;height:20px;margin-top:1px;border-radius:10px;border:0;background:var(--s2);transition:background .16s var(--ease)}
.app .evsw i{position:absolute;top:3px;left:3px;width:14px;height:14px;border-radius:50%;background:var(--ink2);transition:left .16s var(--ease),background .16s var(--ease)}
.app .evsw.on{background:var(--go)}.app .evsw.on i{left:17px;background:#fff}
:where(:root[data-layout="phone"]) .app .evparts{grid-template-columns:minmax(0,1fr)}

/* The channel's panel (KitChannelRail): what it is for, and its pinned post as a card. */
.app .chabout{margin:0;font-size:14px;line-height:1.5;color:var(--ink2);overflow-wrap:anywhere}
.app .chpin{position:relative;display:flex;flex-direction:column;gap:6px;width:100%;padding:12px 14px;border-radius:10px;border:1px solid var(--line2);background:var(--s1);text-align:left;cursor:pointer;transition:border-color .12s}
.app .chpin:hover,.app .chpin:has(.chpin-hit:focus-visible){border-color:rgba(var(--w),.22)}
.app .chpin-hit{position:absolute;inset:0;width:100%;height:100%;border:0;border-radius:10px;background:transparent;cursor:pointer}
.app .chpin-hit:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.app .chpin-by{position:relative;pointer-events:none;display:flex;align-items:center;gap:7px;min-width:0;font-size:12.5px;color:var(--ink3)}
.app .chpin-by svg{flex:none}
.app .chpin-by b{font-weight:550;color:var(--ink2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .chpin-by em{margin-left:auto;font-style:normal;white-space:nowrap}
.app .chpin-title{position:relative;pointer-events:none;font-size:14px;font-weight:600;color:var(--ink);overflow-wrap:anywhere}
.app .chpin-body{position:relative;pointer-events:none;max-height:176px;overflow:hidden;font-size:13px;line-height:1.48;color:var(--ink2);overflow-wrap:anywhere}
.app .chpin-body.over{-webkit-mask-image:linear-gradient(180deg,#000 72%,transparent 100%);mask-image:linear-gradient(180deg,#000 72%,transparent 100%)}
.app .chpin-body strong{font-weight:600;color:var(--ink)}
.app .chpin-body :is(h2,h3,h4){margin:6px 0 3px;font-size:13.5px;font-weight:650;line-height:1.3;color:var(--ink)}
.app .chpin-body :is(h2,h3,h4):first-child{margin-top:0}
.app .chpin-body p{margin:0 0 5px}
.app .chpin-body p:last-child,.app .chpin-body ul:last-child,.app .chpin-body ol:last-child{margin-bottom:0}
.app .chpin-body :is(ul,ol){margin:3px 0 5px;padding-left:16px}
.app .chpin-body li{margin:2px 0}
.app .chpin-body code{font-family:var(--mono);font-size:12px;padding:1px 4px;border-radius:4px;background:var(--s2);color:var(--ink)}
.app .chpin-body pre{margin:4px 0;padding:6px 8px;border-radius:6px;background:var(--s2);overflow:hidden;font-size:12px}
.app .chpin-body pre code{padding:0;background:transparent}
.app .chpin-body a{color:var(--blue-ink);text-decoration:none}
/* The members' directory fits the room it has: a profile open beside it
   narrows it, so it shows fewer across, never cut names. */
.app .page:has(>.ppl){container-type:inline-size}
@container (max-width:760px){.app .ppl{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container (max-width:480px){.app .ppl{grid-template-columns:minmax(0,1fr)}}
/* Members for the host (KitMembersTable): a toolbar, a bordered table with a
   box to tick on each row, what can be done to everyone ticked, and the
   people waiting to join in a drawer. */
.app .mwait{display:flex;align-items:center;gap:10px;width:100%;margin-top:16px;padding:10px 14px;border-radius:10px;border:1px solid var(--line2);background:var(--s1);font-size:14px;color:var(--ink);text-align:left;cursor:pointer}
.app .mwait:hover{border-color:rgba(var(--w),.2)}
.app .mjoin{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:14px;font-size:13.5px;color:var(--ink2)}
.app .mjoin span{flex:1;min-width:220px}
.app .mjoin b{font-weight:550;color:var(--ink);margin-right:8px}
.app .mjoin i{font-style:normal;color:var(--bad)}
.app .mwait span{flex:1;min-width:0}
.app .mwait em{font-style:normal;font-size:13px;color:var(--aurora-ink)}
.app .mbar{display:flex;align-items:center;gap:8px;margin-top:18px}
.app .msearch{display:flex;align-items:center;gap:8px;flex:0 1 320px;min-width:0;height:34px;padding:0 10px;border-radius:8px;border:1px solid var(--line2);background:var(--field);color:var(--ink3)}
.app .msearch:focus-within{border-color:rgba(var(--w),.22)}
.app .msearch input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:var(--ink);font:inherit;font-size:14px}
.app .msearch input::placeholder{color:var(--ink3)}
.app .msearch button{display:flex;color:var(--ink3);cursor:pointer}
.app .mbtn{display:inline-flex;align-items:center;gap:6px;height:34px;padding:0 11px;border-radius:8px;border:1px solid var(--line2);font-size:13.5px;color:var(--ink2);cursor:pointer;white-space:nowrap}
.app .mbtn:hover{color:var(--ink);border-color:rgba(var(--w),.2)}
.app .mbtn.on{color:var(--ink);background:var(--s2)}
.app .mbtn:disabled{opacity:.5;cursor:default}
.app .mbtn.mclear{padding:0 8px;margin-left:-4px}
.app .mbtn.mexport{margin-left:auto}
.app .mfilter{position:relative;display:flex;align-items:center;gap:6px}
.app .mmenu{position:absolute;z-index:5;top:40px;left:0;min-width:220px;padding:5px;border-radius:10px;border:1px solid var(--line2);background:var(--panel2,var(--bg));box-shadow:0 12px 32px rgba(0,0,0,.35)}
.app .mmenu button{display:flex;align-items:center;justify-content:space-between;gap:16px;width:100%;height:32px;padding:0 10px;border-radius:7px;font-size:13.5px;color:var(--ink2);text-align:left;cursor:pointer}
.app .mmenu button:hover,.app .mmenu button[aria-selected="true"]{background:var(--s2);color:var(--ink)}
.app .mmenu em{font-style:normal;font-size:12.5px;color:var(--ink3)}
/* The bulk bar floats at the foot of the page, so ticking someone never moves the rows. */
.app .mbulk{position:sticky;z-index:4;bottom:16px;display:flex;align-items:center;flex-wrap:wrap;gap:8px;width:fit-content;max-width:100%;margin:14px auto 0;padding:8px 10px 8px 16px;border-radius:12px;border:1px solid rgba(var(--au),.45);background:var(--panel2,var(--bg));box-shadow:0 10px 30px rgba(0,0,0,.45)}
.app .mbulk b{margin-right:6px;font-size:13.5px;font-weight:550;color:var(--ink)}
.app .mtbl{margin-top:12px;border:1px solid var(--line2);border-radius:12px;overflow:hidden;container-type:inline-size}
.app .mrow2{display:grid;grid-template-columns:20px minmax(150px,1.7fr) 116px minmax(0,.9fr) 92px 108px 16px;gap:0 16px;align-items:center;min-height:58px;padding:0 16px;font-size:13.5px;color:var(--ink2);cursor:pointer;outline:0}
.app .mrow2+.mrow2{border-top:1px solid var(--line)}
.app .mrow2:not(.mhead):hover,.app .mrow2:focus-visible{background:var(--s1)}
.app .mrow2.sel,.app .mrow2.tick{background:var(--s2)}
.app .mrow2.mhead{min-height:40px;font-size:12.5px;font-weight:500;color:var(--ink3);background:var(--s1);cursor:default}
.app .mrow2>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .mth{display:inline-flex;align-items:center;gap:5px;font:inherit;color:inherit;text-align:left}
.app button.mth{cursor:pointer}.app button.mth:hover{color:var(--ink)}
.app .mth i{font-style:normal;font-size:11px}
.app .mwho{display:flex;align-items:center;gap:11px}
.app .mwho>span:last-child{display:flex;flex-direction:column;min-width:0}
.app .mwho b{display:flex;align-items:center;gap:7px;font-size:14px;font-weight:550;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .mwho small{font-size:12.5px;color:var(--ink3);overflow:hidden;text-overflow:ellipsis}
.app .mstat{display:inline-flex;align-items:center;gap:7px}
.app .mstat i{width:6px;height:6px;border-radius:50%;background:var(--ink3);flex:none}
.app .mstat.active{color:#5fd38d}.app .mstat.active i{background:#5fd38d}
.app .mstat.on_hold{color:#e0a84f}.app .mstat.on_hold i{background:#e0a84f}
.app .mstat.cancelling{color:var(--ink2)}
.app .mstat.comped{color:var(--aurora-ink)}.app .mstat.comped i{background:var(--aurora-ink)}
.app .mchev{color:var(--ink3)}
.app .mtick{display:flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:4px;border:1.5px solid rgba(var(--w),.3);color:#fff;cursor:pointer}
.app .mtick:hover{border-color:rgba(var(--w),.6)}
.app .mtick.on{background:#6e79d6;border-color:#6e79d6}
.app .mtick i{width:8px;height:2px;border-radius:1px;background:#fff}
.app .mnone{margin:0;padding:18px 16px;font-size:13.5px;color:var(--ink3)}
.app .tbl.mpast{margin:12px 0 0;border:1px solid var(--line2);border-radius:12px;overflow:hidden}
/* The drawer scrolls on its own: any number of people can be waiting. */
.app .mdrawer{display:flex;flex-direction:column;gap:18px;box-sizing:border-box;height:100%;max-height:100vh;padding:20px 24px 24px;min-width:0;overflow-y:auto}
.app .mdrawer>*{flex:none}
.app .mdrawer header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.app .mdrawer h2{margin:4px 0 0;font-size:20px;font-weight:600;color:var(--ink)}
.app .mdrawer .lab{font-size:11.5px;color:var(--ink3)}
.app .mx{display:flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:8px;color:var(--ink3);cursor:pointer}
.app .mx:hover{color:var(--ink);background:rgba(var(--w),.07)}
.app .mreq{display:flex;gap:12px;padding-top:16px;border-top:1px solid var(--line)}
.app .mreq>div{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.app .mreq b{font-size:14px;font-weight:550;color:var(--ink)}
.app .mreq small{font-size:12.5px;color:var(--ink3)}
.app .mreq p{margin:6px 0 0;font-size:13.5px;line-height:1.5;color:var(--ink2);overflow-wrap:anywhere}
.app .mreq-acts{display:flex;gap:6px;margin-top:10px}
/* The table fits the room it has (a record open beside it narrows it): it
   lets go of Joined, then Plan, then Last active, never the member. */
@container (max-width:760px){.app .mrow2{grid-template-columns:20px minmax(150px,1.7fr) 116px minmax(0,.9fr) 108px 16px}.app .mrow2>:nth-child(5){display:none}}
@container (max-width:620px){.app .mrow2{grid-template-columns:20px minmax(150px,1fr) 116px 108px 16px}.app .mrow2>:nth-child(4){display:none}}
@container (max-width:480px){.app .mrow2{grid-template-columns:20px minmax(0,1fr) max-content 16px;gap:0 12px;padding:0 12px}.app .mrow2>:nth-child(6){display:none}}
@media (max-width:820px){.app .mrow2{grid-template-columns:20px minmax(0,1fr) max-content 16px;gap:0 12px;padding:0 12px}.app .mrow2>:nth-child(4),.app .mrow2>:nth-child(5),.app .mrow2>:nth-child(6){display:none}.app .msearch{flex:1}}
:where(:root[data-layout="phone"]) .app .mrow2{grid-template-columns:20px minmax(0,1fr) max-content 16px;gap:0 12px;padding:0 12px}
:where(:root[data-layout="phone"]) .app .mrow2>:nth-child(4),:where(:root[data-layout="phone"]) .app .mrow2>:nth-child(5),:where(:root[data-layout="phone"]) .app .mrow2>:nth-child(6){display:none}
/* Knowledge: adding by buttons, and the short forms they open (a link, a course's name). */
.app .kbtns{margin-top:14px}
.app .kbtns-row{display:flex;flex-wrap:wrap;gap:8px}
.app .kbtns-link{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:10px}
.app .kbtns-link input{flex:1;min-width:200px;max-width:440px;height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--line2);background:var(--field);color:var(--ink);font:inherit;font-size:14px;outline:0}
.app .kbtns-link input:focus{border-color:rgba(var(--w),.2)}

/* A right column drawn as a part of a page takes the room the page gives it
   (the app's column narrows in a smaller window; the mock's fixed width ran
   past its edge), and its lines and buttons wrap. */
.app.part.rail-part .rail{width:100%;box-sizing:border-box;min-width:0}
.app.part.rail-part .rail .sub2{white-space:normal}
.app.part.rail-part .rail .acts{flex-wrap:wrap;row-gap:6px}

/* Kit addition: a lesson's resources (links members open), under the lesson
   and in its editor. */
.app .kres{display:flex;flex-direction:column;gap:2px;margin-top:26px}
.app .kres>.lab{margin-bottom:6px}
.app .kres>.sub{margin-top:8px;font-size:12.5px;color:var(--ink3)}
.app .kresrow{display:grid;grid-template-columns:18px minmax(0,1fr) auto;gap:0 12px;align-items:center;min-height:44px;border-top:1px solid var(--line);color:inherit;text-decoration:none}
.app .kres>.lab+.kresrow{border-top:0}
.app .kresrow .ic{width:16px;height:16px;color:var(--ink3)}
.app .kresrow span{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:13.5px}
.app .kresrow b{font-weight:550;margin-right:8px}
.app .kresrow em{font-style:normal;font-size:12px;color:var(--ink3)}
.app a.kresrow.klink:hover b,.app button.kresrow.klink:hover b{text-decoration:underline;text-decoration-color:var(--line2)}
/* A lesson's files sit in the same list: a row a member clicks to download,
   and the editor's two ways to add (a link, a file) side by side. */
.app button.kresrow{width:100%;text-align:left;cursor:pointer}
.app button.kresrow:disabled{cursor:default}
.app .kresrow.kfile-busy em{color:var(--ink2)}
.app .kresadds{display:flex;flex-wrap:wrap;gap:0 14px}
.app .krow .from .btn.sm{height:24px;padding:0 8px;font-size:12px}

/* Kit addition: Home's middle column. The guide's brief under the greeting
   (.hbrief), then one list of what needs this person (KitNeedsYou): a row
   each, the first three shown and the rest stacked behind "N more". */
.app .hbrief{margin-top:18px;max-width:640px}
.app .hbrief.hbrief-founder{max-width:none;width:100%}
.app .hbrief p{margin:0;font-size:15.5px;line-height:1.58;color:var(--ink)}
.app .hbrief-founder .hbrief-head{font-size:15.5px;font-weight:600;letter-spacing:-.012em;line-height:1.4;color:var(--ink)}
.app .hbrief-list,.app .hbrief-sec ul{margin:10px 0 0;padding-left:18px;display:grid;gap:6px;font-size:14.5px;line-height:1.55;color:var(--ink1)}
.app .hbrief-sections{margin-top:12px;display:grid;gap:12px}
.app .hbrief-sec h4{margin:0;font-size:12.5px;font-weight:600;color:var(--ink);letter-spacing:.01em}
.app .hbrief-sec ul{margin-top:4px}
.app .hbrief .hbrief-next{margin-top:12px;font-size:14.5px;line-height:1.55;color:var(--ink1)}
.app .hbrief .hbrief-next strong{font-weight:600;color:var(--ink)}
.app .hbrief>span{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;margin-top:10px;font-size:12.5px;color:var(--ink3)}
.app .hbrief em{font-style:normal}
.app .hbrief>span button{color:var(--ink2);font-weight:500;cursor:pointer}.app .hbrief>span button:hover{color:var(--ink)}
.app .hbrief-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;margin-top:10px;font-size:12.5px;color:var(--ink3)}
.app .hbrief-actions{display:flex;flex-wrap:wrap;align-items:center;gap:4px 14px}
.app .hbrief-actions button{color:var(--ink2);font-weight:500;padding:2px 0;border:0;background:none;cursor:pointer;transition:color .15s var(--ease)}
.app .hbrief-actions button:hover{color:var(--ink)}
.app .hbrief-actions button:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.app .hnone{margin:16px 0 0;font-size:15px;color:var(--ink2)}
.app.on-t-on .hbrief,.app.on-t-on .hnone{display:none}
.app .nyou{margin-top:28px;width:100%}
.app .nyou h3{display:flex;align-items:center;gap:8px;margin:0 0 10px;font-size:13px;font-weight:600;color:var(--ink)}
.app .nyou h3 i{font-style:normal;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--accent);color:#fff;font-size:11.5px;font-weight:600;display:inline-grid;place-items:center}
.app .nlist{border:1px solid var(--line2);border-radius:12px;background:var(--s1);overflow:hidden}
.app .nrow+.nrow{border-top:1px solid var(--line)}
.app .nhead{display:grid;grid-template-columns:28px minmax(0,1fr) auto;gap:12px;align-items:center;width:100%;padding:13px 14px;text-align:left}
.app button.nhead:hover{background:var(--s2)}
.app .nicon{width:28px;height:28px;border-radius:8px;background:var(--s2);display:grid;place-items:center;color:var(--ink2)}
.app .ntext{min-width:0;display:block}
.app .ntext b{display:block;font-size:14.5px;font-weight:550;line-height:1.3;color:var(--ink)}
.app .ntext>span{display:block;font-size:13px;color:var(--ink2);margin-top:1px;overflow-wrap:anywhere}
.app .ntext small{display:block;font-size:12px;color:var(--ink3);margin-top:4px}
.app .nchev{color:var(--ink3);transition:rotate .16s var(--ease)}.app .nchev.up{rotate:180deg}
.app .nside{display:flex;gap:6px;align-items:center}
.app .nstack{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;padding:9px 0;border-top:1px solid var(--line);font-size:12.5px;color:var(--ink3)}
.app .nstack:hover{color:var(--ink);background:var(--s2)}
.app .nopen{border-top:1px solid var(--line);background:var(--panel);padding:6px 14px 12px 54px}
.app .nperson{display:grid;grid-template-columns:28px minmax(0,1fr) auto;gap:12px;align-items:center;padding:9px 0}
.app .nperson+.nperson{border-top:1px solid var(--line)}
.app .nface{width:28px;height:28px;border-radius:50%;overflow:hidden;background:var(--s2);display:grid;place-items:center;font-size:12px;font-weight:600;color:var(--ink2)}
.app .nbtns{display:flex;gap:6px}
.app .nmore{margin-top:8px;font-size:12.5px;color:var(--ink3)}.app .nmore:hover{color:var(--ink)}
.app.on-t-on .nyou,.app.on-t-on .gprops{display:none}
/* "Your guide suggests" (KitGuideSuggests; .gprops, since .gsug is the
   guide's suggestion chip): the same rows, in the guide's
   colour, under the list. Opened, the exact words it would post. */
.app .gprops{margin-top:22px;width:100%}
.app .gprops h3{display:flex;align-items:center;gap:7px;margin:0 0 10px;font-size:13px;font-weight:600;color:var(--aurora-ink)}
.app .gprops h3 i{font-style:normal;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:rgba(var(--au),.2);color:var(--aurora-ink);font-size:11.5px;font-weight:600;display:inline-grid;place-items:center}
.app .gprops .nlist{border-color:rgba(var(--au),.26);background:linear-gradient(180deg,rgba(var(--au),.07),rgba(var(--au),.02))}
.app .gstack{position:relative}
.app .gstack .nlist{position:relative;z-index:3}
.app .gdeck{position:relative;display:flex;flex-direction:column;align-items:center;pointer-events:none}
.app .gdeck-card{display:block;box-sizing:border-box;margin-top:-1px;border-top:0;transition:opacity .16s var(--ease)}
.app .gdeck-card.one{width:calc(100% - 20px);height:7px;border:1px solid rgba(var(--au),.22);border-top:0;border-radius:0 0 12px 12px;background:rgba(var(--au),.045);z-index:2}
.app .gdeck-card.two{width:calc(100% - 40px);height:6px;border:1px solid rgba(var(--au),.14);border-top:0;border-radius:0 0 11px 11px;background:rgba(var(--au),.025);z-index:1}
.app .gmore{display:inline-flex;align-items:center;gap:5px;margin-top:9px;margin-left:-8px;padding:4px 8px;border:0;border-radius:7px;background:transparent;font:inherit;font-size:12.5px;font-weight:500;color:var(--aurora-ink);cursor:pointer;transition:background .15s var(--ease),color .15s var(--ease)}
.app .gmore:hover{background:rgba(var(--au),.1)}
.app .gmore:focus-visible{outline:2px solid rgba(var(--au),.5);outline-offset:1px}
.app .gmore-chev{transition:transform .16s var(--ease)}
.app .gmore-chev.up{transform:rotate(180deg)}
.app .nicon.guide{background:rgba(var(--au),.14);color:var(--aurora-ink)}
.app .gdraft{margin:8px 0 0;padding:11px 13px;border-radius:10px;border:1px solid rgba(var(--au),.26);background:rgba(var(--au),.05);font-size:14.5px;line-height:1.55;color:var(--ink);white-space:pre-wrap;overflow-wrap:anywhere}
.app textarea.gdraft{display:block;width:100%;box-sizing:border-box;border-color:var(--accent);background:var(--field);font:inherit;font-size:14.5px;line-height:1.55;resize:vertical;outline:0}
.app .gsrc{display:flex;align-items:center;gap:6px;margin-top:8px;font-size:12.5px;color:var(--ink3)}
.app .gerr{margin:8px 0 0;font-size:12.5px;color:var(--bad)}
.app .gacts{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:12px}
.app .gacts small{margin-left:auto;font-size:12px;color:var(--ink3)}
.app .gbatch-head{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:6px 0 10px;border-bottom:1px solid var(--line)}
.app .gbatch-head small{font-size:12px;color:var(--ink3)}
.app .gbatch-list{display:flex;flex-direction:column}
.app .gbatch-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 0}
.app .gbatch-row+.gbatch-row,.app .gbatch-coach+.gbatch-coach{border-top:1px solid var(--line)}
.app .gbatch-row-btn{width:100%;text-align:left;cursor:pointer}
.app .gbatch-row-text{min-width:0;display:block}
.app .gbatch-row-text b{display:block;font-size:13.5px;font-weight:550;color:var(--ink);line-height:1.3}
.app .gbatch-row-text span{display:block;font-size:12.5px;color:var(--ink2);margin-top:1px;overflow-wrap:anywhere}
.app .gbatch-row-acts{display:flex;gap:6px;flex:none}
.app .gbatch-coach-body{padding:0 0 10px}
:where(:root[data-layout="phone"]) .app .gacts small{margin-left:0;flex-basis:100%}
/* The guide's question (KitGuideAsks), above the box where you type: what it
   would do, in full, then Yes, No and for posts Always allow. After the
   click, one line saying what happened. */
.app .gask{display:flex;flex-direction:column;gap:8px;margin-bottom:10px}
.app .gbox{border:1px solid rgba(var(--au),.42);border-radius:14px;background:var(--panel);padding:13px 16px 14px;box-shadow:0 18px 40px -26px rgba(0,0,0,.7)}
.app .gbox h3{display:flex;align-items:center;gap:8px;margin:0;font-size:14.5px;font-weight:550;color:var(--ink)}
.app .gbox h3 svg{flex:none;color:var(--aurora-ink)}
.app .gwhat{margin:10px 0 0;padding:11px 13px;border-radius:10px;border:1px solid var(--line);background:var(--s1);font-size:14.5px;line-height:1.55;color:var(--ink);white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow-y:auto}
.app ul.gwhat{list-style:none;white-space:normal;display:flex;flex-direction:column;gap:8px;font-size:13.5px}
.app ul.gwhat li{display:grid;grid-template-columns:minmax(0,120px) minmax(0,1fr);gap:12px}
.app ul.gwhat li b{font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app ul.gwhat li span{color:var(--ink2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .gdid{display:flex;align-items:center;gap:10px;padding:8px 8px 8px 13px;border-radius:10px;border:1px solid var(--line2);background:var(--panel);font-size:13px;color:var(--ink)}
.app .gdid span{flex:1;min-width:0}
.app .gdid.bad{color:var(--bad)}
.app .gopen{font-size:12.5px;font-weight:500;color:var(--aurora-ink);cursor:pointer;text-decoration:none}
.app .gopen:hover{text-decoration:underline}
.app button.gx{display:grid;place-items:center;width:24px;height:24px;border-radius:6px;color:var(--ink3);cursor:pointer}
.app button.gx:hover{background:var(--s2);color:var(--ink)}
:where(:root[data-layout="phone"]) .app ul.gwhat li{grid-template-columns:minmax(0,1fr)}
:where(:root[data-layout="phone"]) .app ul.gwhat li{gap:1px}
:where(:root[data-layout="phone"]) .app .nyou{max-width:none}
:where(:root[data-layout="phone"]) .app .nperson{grid-template-columns:28px minmax(0,1fr)}
:where(:root[data-layout="phone"]) .app .nbtns{grid-column:2}
:where(:root[data-layout="phone"]) .app .nopen{padding-left:14px}
:where(:root[data-layout="phone"]) .app div.nhead{grid-template-columns:28px minmax(0,1fr)}
:where(:root[data-layout="phone"]) .app .nside{grid-column:2}
:where(:root[data-layout="phone"]) .app .hbrief{max-width:none}

/* Kit addition: holding a lesson or a course by its grip and dropping it
   where it should go (useDragOrder). The line is where it will land. */
.app .kgrip{display:grid;place-items:center;flex:none;width:16px;height:26px;border-radius:5px;color:var(--ink3);cursor:grab;touch-action:none}
.app .kgrip svg{width:10px;height:16px;fill:currentColor;stroke:none}
.app .kgrip:hover{color:var(--ink)}.app .kgrip:active{cursor:grabbing}
.app .kl-row.host{gap:2px}
.app .kl-row.gap>*,.app .kcard.gap>*{visibility:hidden}
.app .kcard.gap{border-radius:12px;outline:2px dashed var(--accent);outline-offset:-2px}
.app .klift{rotate:0deg;scale:1;transition:rotate .16s var(--ease),scale .16s var(--ease),box-shadow .16s var(--ease)}
.app .kl-row.klift{border-radius:9px;background:var(--pop);box-shadow:0 14px 30px -12px rgba(0,0,0,.7),inset 0 0 0 1px var(--line2);rotate:-1.2deg;scale:1.02}
.app .kcard{position:relative;display:flex;min-width:0}
.app .kcard>.kcourse{flex:1;min-width:0}
.app .kgrip.oncard{padding:0;position:absolute;right:12px;top:12px;z-index:1;width:26px;height:26px;border-radius:7px;background:rgba(12,13,16,.78);color:#fff}
.app .kgrip.oncard:hover{color:#fff;background:rgba(12,13,16,.92)}
.app .kgrip.oncard:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
@media (hover:none),(max-width:760px){.app .kgrip.oncard{width:34px;height:34px}}
@media (hover:none){.app .kcard>.kcourse{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}}
.app .kcourse.knew{display:grid;place-items:center;align-content:center;justify-items:center;gap:8px;min-height:180px;padding:14px;border-style:dashed;border-color:var(--line2);background:transparent;color:var(--ink2);font-size:14px;text-align:center}
.app .kcourse.knew:hover:not(:disabled){background:var(--s1);color:var(--ink)}
.app .kcourse.knew .ic{width:18px;height:18px}

/* Kit addition: the app's own "are you sure?" (KitConfirm), in the palette's
   layer: a light veil and one small card. Center with auto margins rather than
   transform so @keyframes pop (to { transform: none }) cannot shift it right. */
.app.palette-part .veil.askveil{-webkit-backdrop-filter:none;backdrop-filter:none;background:rgba(0,0,0,.32)}
.app .askcard{position:fixed;left:0;right:0;margin-inline:auto;top:min(180px,22vh);width:min(380px,calc(100vw - 32px));box-sizing:border-box;padding:18px 18px 14px;border-radius:12px;border:1px solid var(--line2);background:var(--pop);box-shadow:var(--pop-shadow);animation:pop .2s var(--ease) both}
.app .askcard p{margin:0;font-size:14.5px;line-height:1.5;color:var(--ink)}
.app .askacts{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:16px}
.app .askacts .btn.no{color:var(--bad);border-color:var(--bad-line)}
.app .askacts .btn:focus-visible{outline:0;border-color:rgba(var(--w),.34);background:var(--s2)}

/* Kit addition: an Inbox row is two lines (Nov 14 walk): who and where, then
   what was said. Each is cut at the end of its line, never wrapped. */
.app .mrow.one>div{min-width:0}
.app .mrow.one .h{flex-wrap:nowrap}
.app .mrow.one .h b{flex:0 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.app .mrow.one .h span{flex:0 9999 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.app .mrow.one .h time{flex:none;white-space:nowrap}
.app .mrow.one p{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* Kit addition: the shelf is two courses across at every width (Nov 14 walk:
   never one course stretched over the whole page), one only where two would
   each be under 150px. */
.app .kgrid{grid-template-columns:repeat(auto-fill,minmax(max(150px,calc((100% - 12px) / 2)),1fr))}

/* Kit addition: an event you picked, where there is no right column (below
   1024px): the column's parts, in the page. */
.app .evlayer{display:flex;flex-direction:column;gap:26px;margin-top:14px;max-width:560px}

/* Kit addition: states the mock doesn't draw, in its own terms. */
.app .msg.cont{padding-top:3px;padding-bottom:3px}
.app .msg.cont>.gap{width:36px;flex:none}
.app .msg.pending{opacity:.6}
.app .msg.mention{background:color-mix(in srgb,var(--accent) 7%,transparent)}
.app .tools:focus-within,.app .tools:has([aria-expanded="true"]){opacity:1;transform:none;pointer-events:auto}
.app .re.mine{border-color:color-mix(in srgb,var(--accent) 50%,transparent);background:color-mix(in srgb,var(--accent) 14%,transparent);color:var(--v1-accent-ink,var(--ink))}
.app .re.mine:hover{border-color:color-mix(in srgb,var(--accent) 70%,transparent);background:color-mix(in srgb,var(--accent) 20%,transparent)}
.app .th b{color:var(--v1-accent-ink,var(--accent));font-weight:500}
.app:is(.light:not(.on-mode-dark),.on-mode-light) .re.mine{background:color-mix(in srgb,var(--accent) 14%,transparent);color:var(--v1-accent-ink,var(--ink))}
.app:is(.light:not(.on-mode-dark),.on-mode-light) .re.mine:hover{background:color-mix(in srgb,var(--accent) 20%,transparent)}
.app .klesson p{color:var(--ink1)}
.app .kedit-title{font-family:inherit;font-weight:600;font-size:30px;line-height:1.15;letter-spacing:-.02em}
.app .kswitch{display:inline-flex;align-items:center;gap:9px;height:32px;padding:0 6px;border-radius:8px;border:0;font-size:13px;font-weight:500;cursor:pointer}
.app .kswitch,.app .kswitch.on{background:transparent}
.app .kswitch:hover:not(:disabled),.app .kswitch.on:hover:not(:disabled){background:var(--s2)}
.app .kswitch i{position:relative;flex:none;width:28px;height:16px;border-radius:8px;background:var(--line2)}
.app .kswitch i::after{content:"";position:absolute;left:2px;top:2px;width:12px;height:12px;border-radius:50%;background:var(--ink2);transition:left .16s var(--ease)}
.app .kswitch.on i{background:#3fb76b}.app .kswitch.on i::after{left:14px;background:#fff}
.app .kswitch:disabled{opacity:.5;cursor:default}
.app .kl-row{position:relative}
.app .kl-menu summary{display:grid;place-items:center;width:26px;height:26px;border-radius:6px;color:var(--ink3);cursor:pointer;list-style:none;opacity:.6;transition:opacity .15s var(--ease)}
.app .kl-menu summary::-webkit-details-marker{display:none}
.app .kl-menu summary .ic{width:15px;height:15px}
.app .kl-row:hover .kl-menu summary,.app .kl-menu[open] summary,.app .kl-menu summary:focus-visible{opacity:1}
.app .kl-menu summary:hover{background:var(--s2);color:var(--ink)}
.app .kl-menu>div{position:absolute;right:4px;top:calc(100% - 2px);z-index:30;min-width:220px;padding:6px;border-radius:10px;background:var(--pop);border:1px solid var(--line2);box-shadow:0 18px 40px -18px rgba(0,0,0,.6)}
.app .kl-menu>div button{display:block;width:100%;padding:8px 10px;border-radius:7px;font-size:13.5px;text-align:left;cursor:pointer}
.app .kl-menu>div button:hover:not(:disabled){background:var(--s2)}
.app .kl-menu>div button:disabled{opacity:.4;cursor:default}
.app .kl-menu>div button.no{color:var(--bad)}
.app .klist:has(.kl-menu[open]){overflow:visible}
.app .kinline{display:flex;flex-direction:column;align-items:flex-start;gap:1px;min-width:0}
.app .kinline-name,.app .kinline-about{max-width:100%;padding:1px 4px;margin:-1px -4px;border-radius:5px;text-align:left;cursor:text;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.app .kinline-name{font-size:14.5px;font-weight:600;line-height:1.25}
.app .kinline-about{font-size:12.5px;color:var(--ink2)}.app .kinline-about.empty{color:var(--ink3)}
.app .kinline-name:hover,.app .kinline-about:hover{background:var(--s2)}
.app .kinline em{font-style:normal;font-size:12px;color:var(--ink3)}
.app .kinline-meta{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.app .kinline-input{width:100%;padding:1px 4px;margin:-1px -4px;border:0;border-radius:5px;outline:0;box-shadow:inset 0 0 0 1.5px var(--accent);background:transparent;color:var(--ink);font:inherit;font-size:13.5px}
.app .kinline-cover{position:relative;overflow:hidden;padding:0;border:0;cursor:pointer;transition:filter .16s var(--ease)}.app .kinline-cover:hover{filter:brightness(1.2)}
.app .kinline-cover-media{position:absolute;inset:0;width:100%;height:100%}
.app .kedit-video.zone{flex-direction:column;justify-content:center;gap:12px;width:100%;max-width:100%;min-width:0;box-sizing:border-box;margin-top:0;aspect-ratio:16/5;min-height:150px;padding:20px;cursor:text;transition:border-color .16s var(--ease),background .16s var(--ease)}
.app .kedit-video.zone:hover,.app .kedit-video.zone:focus-within{border-color:var(--ink3)}
.app .kedit-video.zone input{flex:none;width:100%;max-width:460px;min-width:0;box-sizing:border-box;text-align:center;font-size:14.5px}
.app .kresname{min-width:0;width:100%;padding:2px 4px;margin:-2px -4px;border:0;border-radius:5px;outline:0;background:transparent;color:var(--ink);font:inherit;font-size:13.5px;font-weight:550;text-overflow:ellipsis}
.app .kresname:hover{background:var(--s2)}.app .kresname:focus{box-shadow:inset 0 0 0 1.5px var(--accent);background:transparent}
.app .kresrow.edit{grid-template-columns:18px minmax(0,1fr) minmax(0,auto) auto}
.app .kresrow.edit em{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .kaddres{display:inline-flex;align-items:center;gap:8px;align-self:flex-start;margin-top:10px;padding:4px 8px 4px 4px;margin-left:-4px;border-radius:7px;font-size:13.5px;color:var(--ink2);cursor:pointer}
.app .kaddres:hover{background:var(--s2);color:var(--ink)}.app .kaddres .ic{width:16px;height:16px}
.app .kaddline{display:flex;align-items:center;gap:10px;min-height:44px;border-top:1px solid var(--line)}
.app .kaddline .ic{width:16px;height:16px;color:var(--ink3);flex:none}
.app .kaddline input{flex:1;min-width:0;padding:0;border:0;outline:0;background:transparent;color:var(--ink);font:inherit;font-size:13.5px}
.app .kaddline input::placeholder{color:var(--ink3)}
.app .kunsaved{position:sticky;bottom:16px;z-index:5;align-self:center;display:flex;align-items:center;gap:10px;max-width:100%;box-sizing:border-box;margin-top:24px;padding:8px 8px 8px 16px;border-radius:14px;background:var(--pop);border:1px solid var(--line2);box-shadow:0 24px 50px -18px rgba(0,0,0,.7);font-size:13.5px}
.app .kunsaved i{width:7px;height:7px;border-radius:50%;background:var(--accent)}
.app .kunsaved span{margin-right:8px}
.app .kunsaved .btn:disabled{opacity:.4;cursor:default}
.app .btn.lg{height:40px;padding:0 16px;border-radius:10px;font-size:14px}
.app .tag.live::before{content:"";width:6px;height:6px;margin-right:6px;border-radius:50%;background:#3fb76b}
.app .khero-wrap{container-type:inline-size;width:100%}
.app .khero{display:grid;grid-template-columns:minmax(0,min(44%,440px)) minmax(0,1fr);gap:28px;align-items:center;width:100%;margin-top:18px;padding:20px;border-radius:14px;background:var(--panel2);border:1px solid var(--line);box-shadow:0 18px 40px -26px rgba(0,0,0,.5);text-align:left;cursor:pointer;overflow:hidden;transition:border-color .16s var(--ease)}
.app .khero:hover{border-color:var(--line2)}
.app .khero-cover{display:grid;place-items:center;width:100%;padding:0;aspect-ratio:16/9;height:auto;border-radius:10px;color:var(--ink3)}
.app .khero-cover .ic{width:28px;height:28px}
.app .khero-body{display:flex;flex-direction:column;min-width:0}
.app .khero-eye{font-size:12.5px;font-weight:500;color:var(--v1-accent-ink,var(--accent))}
.app .khero-body>b{margin-top:6px;font-size:30px;font-weight:600;letter-spacing:-.02em;line-height:1.12;overflow-wrap:anywhere}
.app .khero-body>.s{margin-top:8px;max-width:46ch;font-size:15px;line-height:1.5;color:var(--ink2)}
.app .khero-next{display:flex;align-items:center;gap:12px;min-width:0;margin-top:18px;padding:10px 12px;border-radius:10px;background:var(--panel);border:1px solid var(--line)}
.app .khero-next>span{min-width:0}
.app .khero-next i{flex:none;display:grid;place-items:center;width:28px;height:28px;border-radius:50%;border:1.5px solid var(--accent);font-style:normal;font-size:12.5px;font-weight:600}
.app .khero-next b{display:block;font-size:14.5px;font-weight:550}.app .khero-next em{font-style:normal;font-size:12.5px;color:var(--ink3)}
.app .khero-prog{display:flex;align-items:center;gap:10px;margin-top:14px;font-size:12.5px;color:var(--ink3)}
.app .khero-prog .kbar{flex:1;max-width:220px;margin-top:0}
.app .khero .acts{margin-top:18px}
.app .knum{margin-right:8px;font-style:normal;font-size:12.5px;font-weight:500;color:var(--ink3);font-variant-numeric:tabular-nums}
@container (max-width:680px){.app .khero{grid-template-columns:minmax(0,1fr);gap:16px;padding:16px}.app .khero-body>b{font-size:24px}}
@media (max-width:760px){.app .khero{grid-template-columns:minmax(0,1fr);gap:16px;padding:12px 12px 16px}.app .khero-body>b{font-size:24px}.app .kedit-video.zone{aspect-ratio:auto;min-height:132px;padding:16px}.app .kedit-video.zone input{font-size:13.5px}.app .kcols{gap:16px;margin-top:4px}.app .klist.solo{max-width:100%;box-sizing:border-box}.app .kresrow.edit em{max-width:110px}.app .kunsaved{flex-wrap:wrap;justify-content:flex-end}}
.app .kcols{display:flex;gap:40px;max-width:860px;margin:22px auto 0;align-items:flex-start}
.app .kcols.two{max-width:1216px}
.app .kcols .kmainc{flex:1;min-width:0}
.app .kcols .klesson{max-width:none;margin:0}
.app .klist{position:sticky;top:8px;flex:none;width:304px;max-height:calc(100vh - 150px);overflow-y:auto;border-radius:14px;background:var(--panel2);border:1px solid var(--line);box-shadow:0 18px 40px -26px rgba(0,0,0,.5)}
.app .klist.solo{position:static;width:auto;max-width:420px;max-height:none;margin-bottom:14px;box-shadow:none}
.app .klist-top{display:grid;grid-template-columns:72px minmax(0,1fr);gap:12px;align-items:center;padding:14px 14px 12px}
.app .klist-cover{display:grid;place-items:center;width:100%;padding:0;height:auto;aspect-ratio:16/9;border-radius:6px;color:var(--ink3)}
.app .klist-cover .ic{width:16px;height:16px}
.app .klist-top b{display:block;font-size:14.5px;font-weight:600;line-height:1.25}.app .klist-top em{font-style:normal;font-size:12.5px;color:var(--ink3)}
.app .klist>.kbar{margin:0 14px 10px}
.app .kbar{margin-top:8px}.app .kbar i{background:var(--accent)}
.app .klrows{padding:4px 6px 6px;border-top:1px solid var(--line)}
.app .kl{display:grid;grid-template-columns:20px minmax(0,1fr);gap:10px;align-items:center;height:auto;min-height:38px;margin:0;padding:8px;border-radius:9px;font-size:14px;line-height:1.3;color:var(--ink2);text-align:left;cursor:pointer}
.app .kl:hover{background:var(--s2);color:var(--ink)}
.app .kl.d{color:var(--ink2)}
.app .kl.on{background:color-mix(in srgb,var(--accent) 16%,transparent);color:var(--ink);font-weight:550}
.app .kdot{display:grid;place-items:center;width:18px;height:18px;border-radius:50%;border:1.5px solid var(--line2)}
.app .kdot.now{border-color:var(--accent)}.app .kdot.now::after{content:"";width:6px;height:6px;border-radius:50%;background:var(--accent)}
.app .kdot.done{border-color:transparent;background:color-mix(in srgb,var(--accent) 18%,transparent);color:var(--v1-accent-ink,var(--accent))}
.app .kl .kdot .ic{width:11px;height:11px;stroke-width:2.4;color:inherit}
.app .klist-foot{display:flex;align-items:center;gap:9px;width:100%;padding:12px 14px;border-top:1px solid var(--line);font-size:13.5px;color:var(--ink2);cursor:pointer}
.app .klist-foot:hover{background:var(--s2);color:var(--ink)}
.app .klist-foot .ic{width:15px;height:15px;color:var(--ink3)}.app .klist-foot.guide .ic{color:var(--aurora)}
.app .kfold{margin-bottom:12px;border-radius:12px;background:var(--panel2);border:1px solid var(--line)}
.app .kfold summary{display:flex;align-items:center;gap:10px;padding:12px 14px;font-weight:550;cursor:pointer;list-style:none}
.app .kfold summary::-webkit-details-marker{display:none}
.app .kfold summary em{margin-left:auto;font-style:normal;font-weight:400;font-size:12.5px;color:var(--ink3)}
.app .ktools{display:flex;flex-wrap:wrap;align-items:center;gap:8px;max-width:1216px;margin:14px auto 0}
.app .ktools.head{width:100%;max-width:1216px;margin:0 auto;justify-content:flex-end;flex-wrap:nowrap}
.app .ktools .btn .ic{width:14px;height:14px}
.app .kmore{position:relative}
.app .kmore summary{list-style:none;cursor:pointer;width:32px;padding:0;justify-content:center}
.app .kmore summary::-webkit-details-marker{display:none}
.app .kmore-menu{position:absolute;right:0;top:calc(100% + 6px);z-index:30;min-width:240px;padding:6px;border-radius:10px;background:var(--pop);border:1px solid var(--line2);box-shadow:0 18px 40px -18px rgba(0,0,0,.6)}
.app .kmore-menu button{display:block;width:100%;padding:8px 10px;border-radius:7px;font-size:13.5px;text-align:left;cursor:pointer}
.app .kmore-menu button:hover{background:var(--s2)}
.app .kmore-menu button.no{color:var(--bad)}
.app .kmore-menu small{display:block;margin-top:2px;font-size:12px;line-height:1.35;color:var(--ink3)}
.app .kfinish{display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;margin-top:34px;padding:16px 18px;border-radius:14px;background:var(--panel2);border:1px solid var(--line)}
.app .kfinish-next{flex:1;min-width:180px}
.app .kfinish.bare{padding:0;border:0;background:none}.app .kfinish.bare .kfinish-next{min-width:0}
.app .kfinish-next span{display:block;font-size:12.5px;color:var(--ink3)}
.app .kfinish-next b{display:block;margin-top:1px;font-size:15.5px;font-weight:600;line-height:1.3}
.app .kisdone{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 10px;border-radius:8px;font-size:13px;color:var(--v1-accent-ink,var(--accent));cursor:pointer}
.app .kisdone .ic{width:14px;height:14px}.app .kisdone:hover{background:var(--s2)}
.app .mine:not(.re){background:color-mix(in srgb,var(--accent) 26%,var(--panel2));font-size:14px;line-height:1.5;padding:9px 13px;max-width:min(300px,100%);border-radius:14px 14px 4px 14px}
.app .bub{font-size:14px;line-height:1.5;padding:9px 13px;max-width:min(300px,100%);border-radius:14px 14px 14px 4px}
.app:is(.light:not(.on-mode-dark),.on-mode-light) .mine:not(.re){background:color-mix(in srgb,var(--accent) 14%,#fff);color:var(--ink)}
.app .re.readd{padding:0 6px;color:var(--ink3);cursor:pointer}.app .re.readd:hover{color:var(--ink)}
.app .rx :global(.community-interaction-emoji-popover){right:auto;left:0}
/* Many reactions wrap onto more lines rather than run past the edge. */
.app .msg .rx{flex-wrap:wrap;row-gap:6px}
/* The app's own avatar (with its profile card) at the mock's 36px. */
.app .msg>:global(.community-interaction-avatar-hover),.app .msg>:global(.community-interaction-avatar-hover) :global(.community-interaction-avatar-trigger),.app .msg>:global(.community-interaction-avatar-hover) :global(.community-interaction-avatar){width:36px;height:36px;flex:none}

/* Decisions on top of the mock (Neil, Nov 10-11). The mock is drawn at 1440,
   where Home's text column is 736px. On wider windows that column stays 736px
   and centres in the middle, and the composer keeps the same edges. */
.app.part{--measure-gutter:max(56px,calc((100% - 736px) / 2))}
.app.part .home,.app.part .dock{padding-left:var(--measure-gutter);padding-right:var(--measure-gutter)}
/* Home's header bar names the page over the centred column. */
.app.part.on-v-home .top{padding-left:var(--measure-gutter);padding-right:var(--measure-gutter)}
/* In the app, pages and messages are just there, as a channel is: the mock's
   fade-and-rise belongs to its demo switching. Menus and the palette still pop. */
.app.part .view,.app.part .mine,.app.part .theirs,.app.part .c-done{animation:none}

/* On a phone (Neil, Nov 14 mock): the same pages on 16-20px gutters instead
   of the mock's 56px, every view shrinking to the screen, and rows of chips
   scrolling sideways rather than widening the page. */
:where(:root[data-layout="phone"]) .app .view,:where(:root[data-layout="phone"]) .app .scroll,:where(:root[data-layout="phone"]) .app .page,:where(:root[data-layout="phone"]) .app .home{min-width:0}
:where(:root[data-layout="phone"]) .app.part{--measure-gutter:20px}
:where(:root[data-layout="phone"]) .app .top,:where(:root[data-layout="phone"]) .app.part.on-v-home .top{padding-left:var(--kit-top-inset,16px);padding-right:16px}
:where(:root[data-layout="phone"]) .app .page{padding-left:16px;padding-right:16px}
:where(:root[data-layout="phone"]) .app .home,:where(:root[data-layout="phone"]) .app.part .home{padding-left:20px;padding-right:20px}
:where(:root[data-layout="phone"]) .app .dock,:where(:root[data-layout="phone"]) .app.part .dock{padding-left:12px;padding-right:12px;padding-bottom:12px}
:where(:root[data-layout="phone"]) .app .chips{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none}
:where(:root[data-layout="phone"]) .app .chips::-webkit-scrollbar{display:none}
:where(:root[data-layout="phone"]) .app .chips>*{flex:none}
:where(:root[data-layout="phone"]) .app .filters{flex-wrap:wrap}
.app .grp.has-act{display:flex;align-items:center;justify-content:space-between}
.app .grp-add{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;color:var(--ink3)}
.app .grp-add svg{width:15px;height:15px}
:where(:root[data-layout="phone"]) .app .mrow .h{flex-wrap:wrap;row-gap:0}
:where(:root[data-layout="phone"]) .app .mrow .h b{flex:none;white-space:nowrap}
:where(:root[data-layout="phone"]) .app .trow{grid-template-columns:28px minmax(0,1fr) auto auto;gap:0 12px}
:where(:root[data-layout="phone"]) .app .trow>:nth-child(3){display:none}
:where(:root[data-layout="phone"]) .app .kedit-video.zone{aspect-ratio:auto;min-height:132px;padding:16px}
:where(:root[data-layout="phone"]) .app .kedit-video.zone input{font-size:13.5px}
:where(:root[data-layout="phone"]) .app .kcols{gap:16px;margin-top:4px}
:where(:root[data-layout="phone"]) .app .klist.solo{max-width:100%;box-sizing:border-box}
:where(:root[data-layout="phone"]) .app .kresrow.edit em{max-width:110px}
:where(:root[data-layout="phone"]) .app .kunsaved{flex-wrap:wrap;justify-content:flex-end}
.app .disc{max-width:none}
.app .discgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:20px}
.app .disccard{display:flex;flex-direction:column;text-align:left;padding:0;overflow:hidden;border-radius:10px;border:1px solid var(--line2);background:var(--s1);color:var(--ink);text-decoration:none;cursor:pointer;transition:border-color .16s var(--ease),background .16s var(--ease)}
.app .disccard:hover{border-color:rgba(var(--w),.22);background:var(--s2)}
.app .discban{position:relative;display:block;width:100%;aspect-ratio:16/6.4;overflow:hidden;border-bottom:1px solid var(--line);background:var(--s2)}
.app .discban-media{position:absolute;inset:0;width:100%;height:100%;transition:transform .3s var(--ease)}
.app .disccard:hover .discban-media{transform:scale(1.03)}
.app .discbody{position:relative;display:flex;flex-direction:column;gap:6px;padding:30px 16px 16px;min-width:0}
.app .discmark{position:absolute;top:-20px;left:16px;width:40px;height:40px;border-radius:10px;overflow:hidden;border:2px solid var(--bg);box-shadow:0 0 0 1px var(--line2);background:var(--s3);display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;color:var(--ink)}
.app .discmark.discmark-fb{background:var(--s3);color:var(--ink);font-family:inherit;font-size:13px;font-weight:700;letter-spacing:normal}
.app .dischead{display:flex;align-items:center;gap:10px;min-width:0}
.app .dischead b{flex:1;min-width:0;font-size:15px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.app .dischead .tag{flex:none;transform:none;color:var(--ink2);white-space:nowrap}
.app .discline{font-size:13px;line-height:1.45;color:var(--ink2);min-height:38px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.app .discmeta{display:flex;align-items:center;gap:8px;margin-top:6px;font-size:12px;color:var(--ink3);white-space:nowrap;min-width:0}
.app .discmeta .discface{width:18px;height:18px;flex:none;border-radius:999px;overflow:hidden;background:var(--s3);border:1px solid var(--line2);display:flex;align-items:center;justify-content:center;font-size:8px;font-weight:700;color:var(--ink2)}
.app .discmeta .dischost{color:var(--ink2);min-width:0;overflow:hidden;text-overflow:ellipsis}
.app .discmeta .disclife{margin-left:auto;flex:none;display:flex;align-items:center;gap:6px}
.app .discmeta .disclife i{width:6px;height:6px;border-radius:999px;background:#3DAE8C}
.app .discskel{border-radius:10px;border:1px solid var(--line);background:var(--s1)}
.app .discskel::before{content:"";display:block;aspect-ratio:16/6.4}
.app .discskel::after{content:"";display:block;height:130px}
.app .discin{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.app .discin .chip{gap:8px;height:32px;cursor:pointer;background:none}
.app .discin .chip .discchip-mark{width:18px;height:18px;flex:none;border-radius:5px;overflow:hidden;background:var(--s3);display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;color:var(--ink2)}
.app .discin .chip .discchip-mark.discchip-mark-fb{background:var(--s3);color:var(--ink2);font-family:inherit;font-size:9px;font-weight:700;letter-spacing:normal}
.app .discfoot{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:36px;padding-top:20px;border-top:1px solid var(--line);font-size:13px;color:var(--ink2)}
.app .discfind{display:flex;margin:0;width:264px;height:32px}
@media (max-width:700px){.app .discgrid{grid-template-columns:1fr;gap:14px}}
:where(:root[data-layout="phone"]) .app .discgrid{grid-template-columns:1fr;gap:14px}
:where(:root[data-layout="phone"]) .app .discfind{width:100%;margin-bottom:14px}
.app .startc{display:grid;grid-template-columns:minmax(0,1fr) 320px;color:var(--ink)}
.app .startc-form{display:flex;flex-direction:column;gap:18px;padding:28px 28px 24px;min-width:0}
.app .startc-form h2{margin:0;font-size:20px;font-weight:600;letter-spacing:-.01em}
.app .startc-form .startc-sub{margin:6px 0 0;font-size:13px;color:var(--ink2)}
.app .startc-field{display:block}
.app .startc-field>span:first-child{display:block;margin-bottom:6px;font-size:12px;font-weight:500;color:var(--ink3)}
.app .startc-field>span:first-child em{font-style:normal;color:var(--ink4)}
.app .startc-field input[type=text]{width:100%;height:38px;padding:0 12px;border-radius:9px;border:1px solid var(--line2);background:var(--s1);color:var(--ink);font:inherit;font-size:14px;outline:0;transition:border-color .16s var(--ease)}
.app .startc-field input[type=text]:focus{border-color:rgba(var(--w),.3)}
.app .startc-field input[aria-invalid=true]{border-color:var(--bad-line)}
.app .startc-addr{display:block;margin-top:6px;font-size:12px;color:var(--ink3);overflow-wrap:anywhere}
.app .startc-addr b{font-weight:500;color:var(--ink2)}
.app .startc-addr button{padding:0;font-size:12px;color:var(--ink3);text-decoration:underline;cursor:pointer}
.app .startc-files{display:flex;flex-wrap:wrap;gap:8px}
.app .startc-files label{cursor:pointer}
.app .startc-files label[aria-disabled=true]{opacity:.5;pointer-events:none}
.app .startc-files input{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
.app .startc-err{margin:0;font-size:13px;color:var(--bad)}
.app .startc-field textarea{display:block;width:100%;min-height:92px;padding:10px 12px;border-radius:9px;border:1px solid var(--line2);background:var(--s1);color:var(--ink);font:inherit;font-size:14px;line-height:1.45;outline:0;resize:vertical;transition:border-color .16s var(--ease)}
.app .startc-field textarea:focus{border-color:rgba(var(--w),.3)}
.app .startc-pick{display:grid;border:1px solid var(--line2);border-radius:10px;overflow:hidden}
.app .startc-pick label{display:flex;align-items:center;gap:9px;min-height:38px;padding:6px 12px;font-size:13.5px;color:var(--ink2);cursor:pointer}
.app .startc-pick label+label{border-top:1px solid var(--line)}
.app .startc-pick label:has(:checked){background:var(--s2);color:var(--ink)}
.app .startc-pick label:has(:focus-visible){outline:2px solid var(--ink);outline-offset:-2px}
.app .startc-pick input[type=radio]{position:static;opacity:1;pointer-events:auto;width:15px;height:15px;margin:0;accent-color:var(--ink)}
.app .startc-price{display:flex;align-items:center;gap:6px;margin-top:10px;font-size:13.5px;color:var(--ink2)}
.app .startc-field .startc-price input[type=text]{width:84px;height:34px}
.app .startc-check{display:flex;align-items:center;gap:9px;font-size:13.5px;color:var(--ink1);cursor:pointer}
.app .startc-check input{width:15px;height:15px;accent-color:var(--ink)}
.app .startc-link{display:flex;align-items:center;gap:8px}
.app .startc-link input[type=text]{flex:1;min-width:0}
.app .startc-link .btn{height:38px;flex:none}
.app .startc-ai{display:flex;flex-direction:column;gap:12px;padding:14px 16px;border-radius:11px;border:1px solid var(--line2);background:var(--s1)}
.app .startc-ai-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.app .startc-ai-head strong{display:block;font-size:13.5px;font-weight:600;color:var(--ink)}
.app .startc-ai-head p{margin:4px 0 0;font-size:12.5px;line-height:1.45;color:var(--ink2)}
.app .startc-ai-head .btn{flex:none;white-space:nowrap}
.app .startc-app-wrap{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--line);padding-top:12px}
.app .startc-app-toggle{display:flex;align-items:center;gap:7px;width:100%;padding:2px 0;font:inherit;font-size:13px;font-weight:500;color:var(--ink2);text-align:left;cursor:pointer}
.app .startc-app-toggle:hover{color:var(--ink)}
.app .startc-app-toggle em{margin-left:auto;font-style:normal;font-size:11.5px;font-weight:400;color:var(--ink4)}
.app .startc-app-box{display:flex;flex-direction:column;gap:12px;padding:14px;border-radius:10px;border:1px solid var(--line);background:var(--s1)}
.app .startc-app-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.app .startc-app-copy{margin:0;font-size:12.5px;line-height:1.45;color:var(--ink2)}
.app .startc-app-acts{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.app .startc-app-acts>span{font-size:12px;color:var(--ink3)}
@media (max-width:600px){.app .startc-ai-head{flex-direction:column}.app .startc-app-fields{grid-template-columns:1fr}}
/* Every step is as tall as the tallest, so the window holds still between them. */
.app .startc-form{min-height:432px}
/* One bar under every step: back on the left, the dots in the middle, forward on the right. */
.app .startc-foot{position:sticky;bottom:0;z-index:2;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:12px;margin-top:auto;padding:18px 0 4px;border-top:1px solid var(--line);background:var(--bg-modal,var(--s0,#0d0e11))}
.app .startc-foot-go{display:flex;justify-content:flex-end}
.app .startc-foot .btn{height:38px;padding:0 16px;gap:7px;border-radius:9px;font-size:14px;font-weight:500}
.app .startc-foot .btn.go{padding:0 18px;box-shadow:0 1px 0 rgba(255,255,255,.14) inset,0 6px 18px -8px rgba(0,0,0,.6)}
.app .startc-foot .btn .ic{width:15px;height:15px;transition:transform .16s var(--ease)}
.app .startc-foot .btn.go:not(:disabled):hover .ic{transform:translateX(2px)}
.app .startc-foot-back .btn:not(:disabled):hover .ic{transform:translateX(-2px)}
.app .startc-foot .btn:disabled{opacity:.45;cursor:not-allowed}
.app .startc-dots{display:flex;justify-content:center;gap:7px}
.app .startc-dots i{width:6px;height:6px;border-radius:999px;background:var(--line2);transition:background .2s var(--ease),width .2s var(--ease)}
.app .startc-dots i.on{width:18px;background:var(--ink)}
.app .startc-side{display:flex;flex-direction:column;gap:12px;padding:28px 24px 24px;border-left:1px solid var(--line);background:var(--s1);min-width:0}
.app .startc-side p{margin:0;font-size:12px;line-height:1.5;color:var(--ink3)}
.app .startc-side .disccard{cursor:default;pointer-events:none}
.app .startc-tools:not([hidden]){display:grid;gap:12px}
.app .startc-form h2,.app .startc-visitor{overflow-wrap:anywhere}
.app .startc-visitor{justify-content:center;align-items:flex-start}
.app .startc-visitor .startc-mark{width:52px;height:52px;border-radius:14px}
.app .startc-visitor p{font-size:13px;color:var(--ink2)}
.app .startc-visitor .startc-about{white-space:pre-line;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:4;overflow:hidden}
.app .startc-action{width:100%;padding:10px;text-align:center;border-radius:9px;background:var(--s2);color:var(--ink);font-size:14px;font-weight:500}
.app .startc-solo{grid-template-columns:minmax(0,1fr)}
.app .startc-solo .startc-form{min-height:0}
@media (max-width:760px){
.app .startc-form{min-height:0;padding:20px;gap:14px}
.app .startc-visitor{order:-1;border-bottom:1px solid var(--line);padding:20px;gap:8px}
.app .startc-foot{gap:6px;grid-template-columns:auto 1fr auto}
.app .startc-foot .btn,.app .startc-foot .btn.go{padding:0 10px;font-size:13px}
.app .startc-dots{gap:4px}
}
@media (max-width:370px){.app .startc-foot .btn .ic{display:none}.app .startc-form{padding:16px}}
@media (max-width:760px){.app .startc{grid-template-columns:1fr}.app .startc-side{border-left:0;border-top:1px solid var(--line)}}
:where(:root[data-layout="phone"]) .app .startc{grid-template-columns:1fr}
:where(:root[data-layout="phone"]) .app .startc-side{border-left:0;border-top:1px solid var(--line)}

/* Kit addition: the shelf as the mock draws it (Nov 17), with a subtle
   card surface and soft bottom shadow so cards read cleanly on dark and light
   backgrounds (and on phones without hover). */
.app .kgrid{grid-template-columns:repeat(auto-fill,minmax(max(190px,min(calc((100% - 32px) / 3),280px)),1fr));gap:16px}
.app .kcourse{gap:10px;padding:8px 8px 12px;border-radius:12px;border:1px solid var(--line);background:var(--s1);box-shadow:0 8px 20px -12px rgba(0,0,0,.62),0 2px 5px -2px rgba(0,0,0,.42);overflow:visible;transition:background .14s var(--ease),border-color .14s var(--ease),box-shadow .14s var(--ease)}
.app .kcourse:hover{background:var(--s2);border-color:var(--line2);box-shadow:0 12px 26px -12px rgba(0,0,0,.72),0 3px 8px -2px rgba(0,0,0,.48)}
.app:is(.light:not(.on-mode-dark),.on-mode-light) .kcourse{background:#fff;border-color:rgba(13,17,23,.1);box-shadow:0 8px 20px -12px rgba(13,17,23,.22),0 2px 6px -2px rgba(13,17,23,.1)}
.app:is(.light:not(.on-mode-dark),.on-mode-light) .kcourse:hover{background:#fff;border-color:rgba(13,17,23,.18);box-shadow:0 12px 26px -12px rgba(13,17,23,.28),0 3px 8px -2px rgba(13,17,23,.12)}
.app .kcourse>.kcover{width:100%;height:auto;aspect-ratio:16/9;padding:0;border-radius:8px;align-items:center;justify-content:center}
.app .kcourse>b{display:flex;align-items:baseline;gap:8px;margin:0;padding:0 4px;font-size:14.5px;font-weight:550;line-height:1.3;letter-spacing:0;overflow:visible}
.app .kcourse>b>span{min-width:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.app .kcourse>b .knum{flex:none;margin:0}
.app .kmeta{display:flex;align-items:center;gap:8px;margin:0;padding:0 4px;font-size:12.5px;color:var(--ink3);white-space:nowrap}
.app .kmeta>span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis}
.app .kmeta .kbar{flex:none;width:54px}
.app .kmeta .right{margin-left:auto;flex:none}
.app .kdraft{position:absolute;left:21px;top:21px;z-index:1;height:22px;padding:0 8px;border-radius:6px;background:rgba(12,13,16,.78);color:#fff;font-size:12px;font-weight:500;line-height:22px;pointer-events:none}
.app .kgrip.oncard{right:21px;top:21px}
.app .kcard.gap{outline:0}
.app .kcard.gap::after{content:"";position:absolute;inset:0;border-radius:12px;border:2px dashed var(--accent);opacity:.7}
.app .kcard.klift{rotate:-1.6deg;scale:1.02}
.app .kcard.klift>.kcourse{background:var(--pop);border-color:var(--line2);box-shadow:0 30px 60px -22px rgba(0,0,0,.85)}
.app .kcourse.knew{display:flex;flex-direction:row;align-items:center;justify-content:center;gap:8px;min-height:150px;margin:0;border:1px dashed var(--line2);background:transparent;box-shadow:none}
.app:is(.light:not(.on-mode-dark),.on-mode-light) .kcourse.knew{background:transparent;border-color:var(--line2);box-shadow:none}
.app .kcourse.knew .ic{width:16px;height:16px}

/* Kit addition: the course page as the mock draws it (Nov 17). A lesson's
   row is one piece: grip, dot, title and menu inside one highlight. */
.app .kl-row.host{gap:6px;padding:0 4px 0 8px;border-radius:9px;transition:background .14s var(--ease)}
.app .kl-row.host:hover{background:var(--s2)}
.app .kl-row.host.on{background:color-mix(in srgb,var(--accent) 16%,transparent)}
.app .kl-row.host.gap,.app .kl-row.host.gap:hover{background:transparent}
.app .kl-row.host>.kl,.app .kl-row.host>.kl:hover,.app .kl-row.host>.kl.on{background:transparent;padding-left:2px;padding-right:2px}
.app .kl-row.host .kgrip{width:14px;padding:0}
.app .kl-row.host .kgrip:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.app .kl-row .kinline-input{margin:0;font-size:14px}
.app .kl-menu summary{width:24px;height:24px}
.app .kl-menu>div button{display:flex;align-items:center;gap:10px;min-height:34px;padding:0 10px;border-radius:8px}
.app .kl-menu>div button .ic{flex:none;width:16px;height:16px;color:var(--ink3)}
.app .kl-menu>div button.no .ic{color:inherit}
.app .kl-menu>div button span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.app .kl-menu>div{width:232px;min-width:0;border-radius:12px;box-shadow:0 24px 50px -18px rgba(0,0,0,.75)}
.app .kinline-name{white-space:normal;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.app .klist-cover.knocover{border:1px dashed var(--line2);background:transparent;color:var(--ink3)}
.app .kedit-played{position:relative}
.app .kedit-videotools{position:absolute;right:12px;top:12px;z-index:2;display:flex;gap:6px;opacity:0;transition:opacity .15s var(--ease)}
.app .kedit-played:hover .kedit-videotools,.app .kedit-videotools:focus-within{opacity:1}
.app .kedit-videotools button{height:28px;padding:0 10px;border-radius:7px;background:rgba(12,13,16,.78);color:#fff;font-size:12.5px;font-weight:500;cursor:pointer}
.app .kedit-videotools button:hover{background:rgba(12,13,16,.94)}
.app .ktools.head{width:auto;max-width:none;margin:0 0 0 auto}
.app .kresacts{display:flex;align-items:center;gap:2px}
.app .kresacts a,.app .kresacts button{display:grid;place-items:center;width:28px;height:28px;border-radius:7px;color:var(--ink3);cursor:pointer}
.app .kresacts a:hover,.app .kresacts button:hover{background:var(--s2);color:var(--ink)}
.app .kresacts .ic{width:15px;height:15px}
.app .kresacts button{opacity:0;transition:opacity .15s var(--ease)}
.app .kresrow:hover .kresacts button,.app .kresacts button:focus-visible{opacity:1}
@media (hover:none){.app .kedit-videotools,.app .kresacts button{opacity:1}}
/* A host opens who has started a course from its "started · finished" line;
   the people sit where the lessons were, in the same rows. */
.app .kinline-stats{padding:1px 4px;margin:-1px -4px;border-radius:5px;font:inherit;color:inherit;text-align:left;cursor:pointer}
.app .kinline-stats:hover,.app .kinline-stats[aria-expanded="true"]{background:var(--s2);color:var(--ink2)}
.app .kpeople-who{display:flex;flex-direction:column;min-width:0}
.app .kpeople-who>span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.app .kpeople-sub{margin-top:2px;font-size:12px;font-weight:400;color:var(--ink3)}
.app .kpeople-note{padding:10px 8px;font-size:12.5px;line-height:1.4;color:var(--ink3)}
.app .khost-sees{margin-top:8px}
/* Courses shelf pager: real, clearly visible buttons when a catalog spans pages. */
.app .kpager{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:20px;padding-top:14px;border-top:1px solid var(--line);font-size:13px;color:var(--ink2)}
.app .kpager-acts{display:flex;align-items:center;gap:8px}
.app .kpager .btn.kpager-btn{height:34px;padding:0 14px;border-radius:8px;border:1px solid rgba(var(--w),.18);background:var(--s2);color:var(--ink);font-size:13px;font-weight:550;gap:6px;cursor:pointer}
.app .kpager .btn.kpager-btn:hover:not(:disabled){background:var(--s3);border-color:rgba(var(--w),.28)}
.app .kpager .btn.kpager-btn:disabled{opacity:.38;cursor:not-allowed;background:var(--s1);border-color:var(--line)}
.app .kpager .btn.kpager-btn .ic{width:14px;height:14px}
/* Quiet host note under Member View when hidden pods exist. */
.app .podhidden-note{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:20px;padding:12px 14px;border-radius:10px;border:1px dashed var(--line2);background:var(--s1);font-size:13px;color:var(--ink2)}
.app .podhidden-note .acts{flex-wrap:wrap}
.app .podhidden-note .btn.sm{background:var(--s2)}
/* One person's profile (KitProfile): the same panel wherever a person is
   opened. The violet block is what the guide worked out; the dashed block is
   the host's alone. */
.app .pf{display:flex;flex-direction:column;gap:16px;min-width:0}
.app .pf-top{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.app .av.pf-face{position:relative;width:64px;height:64px;font-size:21px;overflow:visible}
.app .av.pf-face>div{display:grid;place-items:center;width:100%;height:100%;border-radius:50%;overflow:hidden;font-size:21px;font-weight:600;color:rgba(255,255,255,.86)}
.app .av.pf-face>div img{width:100%;height:100%;object-fit:cover}
.app .av.pf-face>i{position:absolute;right:1px;bottom:1px;width:13px;height:13px;border-radius:50%;background:#3fb76b;box-shadow:0 0 0 3px var(--panel,var(--bg))}
.app .pf-msg{display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:0 2px;border:0;border-radius:4px;background:none;font:inherit;font-size:13px;font-weight:500;color:var(--accent,var(--blue-ink));cursor:pointer}
.app .pf-msg:hover{color:var(--ink)}
.app .pf-msg:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.app .pf-id{display:flex;flex-direction:column;gap:3px;min-width:0}
.app .pf-name{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;min-width:0}
.app .pf-name>b{font-size:20px;font-weight:600;letter-spacing:-.015em;line-height:1.2;overflow-wrap:anywhere}
.app .pf-name .tag{transform:none}
.app .pf-bio{margin:0;font-size:13.5px;line-height:1.55;color:var(--ink2);white-space:pre-line;overflow-wrap:anywhere}
.app .pf-links{display:flex;flex-wrap:wrap;gap:6px 16px}
.app .pf-links a{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:500;color:var(--accent,var(--blue-ink));text-decoration:none}
.app .pf-links a:hover{color:var(--ink)}
.app .pf-links a>svg:last-child{opacity:.7}
.app .pf .lab{font-size:11.5px;font-weight:500;color:var(--ink3)}
.app .pfkv{display:grid;grid-template-columns:88px minmax(0,1fr);gap:10px 12px;font-size:13px;line-height:1.45}
.app .pfkv>span{color:var(--ink3);font-weight:500;font-size:12px;padding-top:1px}
.app .pfkv>p{margin:0;color:var(--ink);overflow-wrap:anywhere}
.app .pf-none{margin:0;font-size:13px;line-height:1.5;color:var(--ink3)}
.app .pfcommon{display:flex;flex-direction:column;gap:6px;padding:12px 14px;border-radius:10px;background:rgba(var(--au),.07);border:1px solid rgba(var(--au),.22)}
.app .pfcommon .lab{color:var(--aurora-ink)}
.app .pfcommon p{margin:0;font-size:13px;line-height:1.5;color:var(--ink)}
.app .pfc{display:flex;align-items:center;gap:10px;min-width:0;font-size:13px}
.app .pfc-i{width:26px;height:26px;flex:none;border-radius:7px;overflow:hidden;display:flex;align-items:center;justify-content:center;background:var(--s2);box-shadow:inset 0 0 0 1px var(--line);font-size:11.5px;font-weight:600;color:var(--ink2)}
.app .pfc-n{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink)}
.app .pfc em{flex:none;font-style:normal;color:var(--ink3)}
.app .pfc em::before{content:"·";margin-right:8px}
.app .pfhost{display:flex;flex-direction:column;gap:12px;padding:14px;border-radius:10px;border:1px dashed var(--line2);background:var(--s1)}
.app .pfhost-h{display:flex;align-items:center;gap:7px;font-size:11.5px;font-weight:500;color:var(--ink2)}
.app .pfnotes{display:flex;flex-direction:column;gap:8px;padding-top:12px;border-top:1px solid var(--line)}
.app .pfnote p{margin:0;font-size:13px;line-height:1.5;color:var(--ink);white-space:pre-line;overflow-wrap:anywhere}
.app .pfnote em{display:block;margin-top:2px;font-style:normal;font-size:12px;color:var(--ink3)}
.app .pfwrite{display:flex;flex-direction:column;gap:8px}
.app .pfwrite textarea{width:100%;box-sizing:border-box;resize:vertical;min-height:64px;padding:8px 10px;border-radius:8px;border:1px solid var(--line2);background:var(--bg);color:var(--ink);font:inherit;font-size:13px;line-height:1.45}
.app .pfwrite textarea:focus-visible{outline:2px solid var(--blue);outline-offset:1px}
.app .pfhost .acts,.app .pfwrite .acts{display:flex;flex-wrap:wrap;align-items:center;gap:4px 16px;margin-top:0}
"""
header = "/* Generated by scripts/design/build_v1_kit_css.py from docs/design/hifi-mock/style.css.\n   Do not edit by hand: change the mock, then run the script. */\n"
if "--stdout" in sys.argv:
    sys.stdout.write(header + css)
else:
    (ROOT / "apps/web/src/v1/kit.module.css").write_text(header + css)
    print("kit.module.css", len(css.splitlines()), "lines")
