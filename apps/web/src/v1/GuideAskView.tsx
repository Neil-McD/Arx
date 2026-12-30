import { useState } from "react";
import { Bot, Sparkles, X } from "lucide-react";
import type { GuideAnswerResult, GuideQuestionAnswer, GuideQuestionView } from "../../../../shared/guideQuestions";
import { Btn, cx } from "./kit";

// How many posts a question about removing lists before "and N more".
export const GUIDE_ASK_ITEMS_SHOWN = 6;

// The pictures a post's question shows, and a line for any the person has
// since deleted from their talk (a yes is then refused, so they are told).
export function guideAskPictures(question: Pick<GuideQuestionView, "pictures">): {
  shown: Array<{ id: string; name: string; url: string }>;
  goneLine: string | null;
} {
  const pictures = question.pictures ?? [];
  const shown = pictures.flatMap((picture) =>
    picture.url ? [{ id: picture.id, name: picture.name, url: picture.url }] : [],
  );
  const gone = pictures.length - shown.length;
  return {
    shown,
    goneLine:
      gone === 0
        ? null
        : `${gone === 1 ? "1 picture is" : `${gone} pictures are`} no longer in your talk, so this can't be posted. Say No and ask again.`,
  };
}

export function alwaysLabel(question: Pick<GuideQuestionView, "kind">): string {
  return question.kind === "post"
    ? "Always allow posts"
    : question.kind === "message"
      ? "Always allow replies"
      : "Always allow";
}

export function GuideAsks(props: {
  submit: (id: string, choice: GuideQuestionAnswer) => GuideAnswerResult | Promise<GuideAnswerResult>;
  questions: GuideQuestionView[];
  onAnswered?: (info: {
    question: GuideQuestionView;
    answer: GuideQuestionAnswer;
    result: GuideAnswerResult;
  }) => void;
}) {
  const [busy, setBusy] = useState<GuideQuestionAnswer | null>(null);
  const [result, setResult] = useState<GuideAnswerResult | null>(null);
  const [allShown, setAllShown] = useState(false);
  const question = props.questions[0] ?? null;
  const answer = async (choice: GuideQuestionAnswer) => {
    if (!question || busy) return;
    setBusy(choice);
    try {
      const answered = await props.submit(question.id, choice);
      setResult(answered);
      props.onAnswered?.({ question, answer: choice, result: answered });
    } catch {
      setResult({ status: "failed", line: "That didn't go through. Try again.", path: null });
    }
    setBusy(null);
    setAllShown(false);
  };
  if (!question && !result) return null;
  const items = question ? (allShown ? question.items : question.items.slice(0, GUIDE_ASK_ITEMS_SHOWN)) : [];
  const hidden = question ? question.items.length - items.length : 0;
  const pictures = guideAskPictures(question ?? {});
  return (
    <div className={cx("gask")}>
      {/* What the last answer did, until the guide asks again. */}
      {result && !question ? (
        <div className={cx("gdid", result.status === "failed" && "bad")} role="status">
          <span>{result.line}</span>
          {result.path && result.status === "done" ? (
            <a className={cx("gopen")} href={result.path}>
              Open
            </a>
          ) : null}
          <button type="button" className={cx("gx")} aria-label="Dismiss" onClick={() => setResult(null)}>
            <X size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {question ? (
        <section
          className={cx("gbox")}
          aria-label={question.askedBy ? `${question.askedBy} asks` : "Your guide asks"}
        >
          {/* The person's own AI app asked (through the MCP), not the guide: named, and without the guide's mark. */}
          <h3>
            {question.askedBy ? (
              <>
                <Bot size={15} strokeWidth={1.8} aria-hidden="true" />
                {`${question.askedBy} asks: ${question.question}`}
              </>
            ) : (
              <>
                <Sparkles size={15} strokeWidth={1.8} aria-hidden="true" />
                {question.question}
              </>
            )}
          </h3>
          {question.text ? <p className={cx("gwhat")}>{question.text}</p> : null}
          {/* The talk's own picture tiles (WebCommunityAgentDock.css), without the remove button. */}
          {pictures.shown.length > 0 ? (
            <div className="community-agent-dock-composer-attachments" style={{ marginTop: 10, padding: 0 }}>
              {pictures.shown.map((picture) => (
                <div className="community-agent-dock-composer-image" key={picture.id}>
                  <img src={picture.url} alt={picture.name} />
                </div>
              ))}
            </div>
          ) : null}
          {pictures.goneLine ? <p className={cx("gwhat")}>{pictures.goneLine}</p> : null}
          {items.length > 0 ? (
            <ul className={cx("gwhat", "list")}>
              {items.map((item, index) => (
                <li key={index}>
                  <b>{item.who}</b>
                  <span>{item.text}</span>
                </li>
              ))}
              {hidden > 0 ? (
                <li>
                  <button type="button" className={cx("gopen")} onClick={() => setAllShown(true)}>
                    and {hidden} more
                  </button>
                </li>
              ) : null}
            </ul>
          ) : null}
          <div className={cx("gacts")}>
            <Btn small go disabled={busy !== null} onClick={() => void answer("yes")}>
              {busy === "yes" ? "…" : "Yes"}
            </Btn>
            <Btn small disabled={busy !== null} onClick={() => void answer("no")}>
              No
            </Btn>
            {question.canAlways ? (
              <Btn small disabled={busy !== null} onClick={() => void answer("always")}>
                {busy === "always" ? "…" : alwaysLabel(question)}
              </Btn>
            ) : null}
            {props.questions.length > 1 ? <small>{props.questions.length - 1} more after this</small> : null}
          </div>
        </section>
      ) : null}
    </div>
  );
}
