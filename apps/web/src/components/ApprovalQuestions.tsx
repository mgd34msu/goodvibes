/** The questions of a card an external program asks with: its options, a text field, Send and Decline. */
import { useState } from 'react';
import { answerLimitText, answerProblem, type ApprovalAnswer, type ApprovalQuestion } from '@goodvibes/contracts';
import { SecretInput } from './SecretInput.tsx';

const MOST_ROWS = 8;

function AnswerField({ question, text, onText }: {
  readonly question: ApprovalQuestion;
  readonly text: string;
  readonly onText: (text: string) => void;
}) {
  const looks = { className: 'gv-input', style: { width: '100%', marginTop: 6 }, 'aria-label': question.question, placeholder: 'Enter response…' };
  return question.secret
    ? <SecretInput {...looks} autoComplete="off" value={text} onText={onText} />
    : <textarea {...looks} rows={Math.min(MOST_ROWS, text.split('\n').length)} value={text} onChange={(e) => onText(e.target.value)} />;
}

const hintOf = (question: ApprovalQuestion): string =>
  [answerLimitText(question), question.required === false ? 'You can leave this out.' : undefined].filter(Boolean).join(' ');

export function ApprovalQuestions(props: {
  readonly questions: readonly ApprovalQuestion[];
  readonly onSend: (answers: readonly ApprovalAnswer[]) => void;
  readonly onDecline: () => void;
}) {
  const [chosen, setChosen] = useState<Readonly<Record<number, readonly number[]>>>({});
  const [typed, setTyped] = useState<Readonly<Record<number, string>>>({});
  /** What was typed goes out as it is. Only a visible answer of nothing but spaces is none. */
  const answers: ApprovalAnswer[] = props.questions.map((question, i) => {
    const text = typed[i] ?? '';
    const isGiven = question.secret ? text !== '' : text.trim() !== '';
    return { options: [...(chosen[i] ?? [])], ...(isGiven ? { text } : {}) };
  });
  const complete = props.questions.every((question, i) => !answerProblem(question, answers[i]!));

  const choose = (index: number, option: number, several: boolean): void => {
    const current = chosen[index] ?? [];
    const next = !several ? [option] : current.includes(option) ? current.filter((o) => o !== option) : [...current, option];
    setChosen({ ...chosen, [index]: next });
    // One answer only: a picked option replaces what was typed.
    if (!several) setTyped({ ...typed, [index]: '' });
  };

  return (
    <div>
      {props.questions.map((question, index) => (
        <div key={index} style={{ marginBottom: 10 }}>
          {question.header && <div className="gv-muted" style={{ fontSize: 12 }}>{question.header}</div>}
          <div style={{ marginBottom: 6 }}>{question.question}</div>
          {hintOf(question) && (
            <div className="gv-muted" style={{ fontSize: 12, marginBottom: 6 }}>{hintOf(question)}</div>
          )}
          <div className="gv-dest-stack" style={{ gap: 6 }}>
            {question.options.map((option, i) => {
              const selected = (chosen[index] ?? []).includes(i);
              const label = (
                <span>
                  {option.label}
                  {option.description && option.description !== option.label && (
                    <span className="gv-muted" style={{ fontSize: 12 }}> · {option.description}</span>
                  )}
                </span>
              );
              return question.multiSelect ? (
                <label key={i} className="gv-row" style={{ gap: 6 }}>
                  <input type="checkbox" checked={selected} onChange={() => choose(index, i, true)} />
                  {label}
                </label>
              ) : (
                <button
                  key={i}
                  type="button"
                  className={`gv-btn ${selected ? 'gv-btn-accent' : ''}`}
                  style={{ justifyContent: 'flex-start', textAlign: 'left' }}
                  aria-pressed={selected}
                  onClick={() => choose(index, i, false)}
                >
                  {label}
                </button>
              );
            })}
          </div>
          {(question.allowText || question.options.length === 0) && (
            <AnswerField question={question} text={typed[index] ?? ''} onText={(text) => {
              setTyped({ ...typed, [index]: text });
              if (!question.multiSelect) setChosen({ ...chosen, [index]: [] });
            }} />
          )}
        </div>
      ))}
      <div className="gv-row-wrap">
        <button type="button" className="gv-btn gv-btn-accent" disabled={!complete} onClick={() => props.onSend(answers)}>
          Send
        </button>
        <button type="button" className="gv-btn gv-btn-danger" onClick={props.onDecline}>
          Decline
        </button>
      </div>
    </div>
  );
}
