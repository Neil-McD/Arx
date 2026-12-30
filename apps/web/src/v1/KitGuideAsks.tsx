// Design system v1: the guide's question, above the box where you type. When
// you tell your guide to post for you, reply in your direct messages, remove
// posts, or change, remove or ban members, it shows exactly what it would do
// (the words, the posts, or the people) and waits here: Yes, No, and for
// posts only "Always allow" (shared/guideQuestions.ts). A message's question
// names who it goes to; a post with pictures shows them, as small as the
// pictures waiting in the box below. Nothing is done before the click. After it, one line
// says what happened, with the way to see it.
import { answerGuideQuestion } from "../../../../shared/cloudGuideQuestionsGateway";
import type { GuideAnswerResult, GuideQuestionAnswer, GuideQuestionView } from "../../../../shared/guideQuestions";
import { resolveAuthSubject, type AuthSessionLike } from "../../../../shared/authSession";
import { useLiveQuery } from "../../../../shared/liveQuery";
import { GuideAsks as GuideAskView } from "./GuideAskView";
export { alwaysLabel, guideAskPictures, GUIDE_ASK_ITEMS_SHOWN } from "./GuideAskView";

// The questions waiting on this person in this community, live. Oldest first.
export function useGuideQuestions(session: unknown, communityId: string | null, enabled = true): GuideQuestionView[] {
  const subject = session ? resolveAuthSubject(session as AuthSessionLike) : null;
  const { data } = useLiveQuery<GuideQuestionView[]>(session, "communityGuideQuestions:listGuideQuestions",
    subject && communityId && enabled ? { authSubject: subject, communityId } : null);
  return enabled ? data ?? [] : [];
}

export function GuideAsks(props: {
  session: unknown;
  communityId: string;
  questions: GuideQuestionView[];
  onAnswered?: (info: {
    question: GuideQuestionView;
    answer: GuideQuestionAnswer;
    result: GuideAnswerResult;
  }) => void;
}) {
  return <GuideAskView questions={props.questions} onAnswered={props.onAnswered}
    submit={(questionId, answer) => answerGuideQuestion({ session: props.session, communityId: props.communityId, questionId, answer })} />;
}
