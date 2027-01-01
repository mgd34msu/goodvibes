/**
 * What a part of a command asked for when it was gone through, and whether the answers are still the same. A command that is gone through
 * as a whole (`shell-expansion.ts`) is gone through again for as long as something new comes of it. By then that is new for a few of its parts,
 * and all the others would only come to the same once more. This is asked very often, so nothing is copied for it.
 */

/** The answer to one question: what a name means everywhere, say. For what is done once for everybody who comes to it, what comes of that. */
export class Answer {
  /** How often it became another one. */
  changes = 0;
  /** For what is done once for everybody: what that depends on itself, and what it does in each round. */
  heard: Heard | undefined;
  again: (() => void) | undefined;
  /** Somebody came to it in another way since it was gone through. */
  isOutdated = false;
  isOpen = false;
  /** Who asked or named it last, as each does that many times. */
  askedBy: Heard | undefined;
  namedBy: Heard | undefined;
}

/** What was asked for while something was gone through, and what else was done. */
export class Heard {
  /** The answers, and how often each had changed until then. */
  answers: Answer[] | undefined;
  changes: number[] | undefined;
  /** The variables that it had to do with, each by itself or several as one set. */
  variables: Answer[] | undefined;
  setsOfVariables: Array<ReadonlySet<string>> | undefined;
  /** What has to be done in each round, also when nobody asks again. */
  again: Array<() => void> | undefined;
  /** What was heard in the commands in it. */
  inside: Heard[] | undefined;
  heardBy: Heard | undefined;
  /** How many changes there had been when all of it was still the same. */
  checked = -1;
}

/** These count as variables as well. Nothing that a command sets has such a name. */
export const ARGUMENTS = '$@';
export const LEFT_FOR_THE_END = '$trap';

/** What names mean everywhere, and which of them mean nothing for certain. */
type Question = 'functions' | 'aliases' | 'files' | 'nothing';

export class Answers {
  private readonly variables = new Map<string, Answer>();
  private readonly others: Readonly<Record<Question, Map<string, Answer>>> = { functions: new Map(), aliases: new Map(), files: new Map(), nothing: new Map() };
  private changes = 0;
  private heard: Heard | undefined;
  /** Something was only taken for the same because it was being looked at already. */
  private isAssumed = false;

  to(question: Question, name: string): Answer {
    return inMap(this.others[question], name);
  }

  get saidToBeNothing(): Iterable<string> {
    return this.others.nothing.keys();
  }

  change(answer: Answer): void {
    answer.changes += 1;
    this.changes += 1;
  }

  ask(answer: Answer): void {
    const { heard } = this;
    if (!heard || answer.askedBy === heard) return;
    answer.askedBy = heard;
    (heard.answers ??= []).push(answer);
    (heard.changes ??= []).push(answer.changes);
    if (answer.again) (heard.again ??= []).push(answer.again);
  }

  changeVariable(name: string): void {
    this.change(inMap(this.variables, name));
  }

  askForVariable(name: string): void {
    if (this.heard) this.ask(inMap(this.variables, name));
  }

  noteVariable(name: string): void {
    const { heard } = this;
    if (!heard) return;
    const variable = inMap(this.variables, name);
    if (variable.namedBy === heard) return;
    variable.namedBy = heard;
    (heard.variables ??= []).push(variable);
  }

  noteVariables(names: ReadonlySet<string>): void {
    if (this.heard && names.size > 0) (this.heard.setsOfVariables ??= []).push(names);
  }

  noteDone(again: () => void): void {
    if (this.heard) (this.heard.again ??= []).push(again);
  }

  /** What is heard while it runs. Whoever listens around it hears that only with `hear`. */
  listening<T>(run: () => T): { readonly result: T; readonly heard: Heard } {
    const before = this.heard;
    const heard = new Heard();
    this.heard = heard;
    const result = run();
    this.heard = before;
    return { result, heard };
  }

  hear(heard: Heard): void {
    if (!this.heard || heard.heardBy === this.heard) return;
    heard.heardBy = this.heard;
    (this.heard.inside ??= []).push(heard);
  }

  /** Whether all the answers are the same as then. */
  isStill(heard: Heard): boolean {
    this.isAssumed = false;
    const isStill = this.isSame(heard);
    if (isStill) heard.checked = this.changes;
    return isStill;
  }

  private isSame(heard: Heard): boolean {
    if (heard.checked === this.changes) return true;
    const { answers = [], changes = [], inside = [] } = heard;
    for (let i = 0; i < answers.length; i += 1) if (answers[i]!.changes !== changes[i]) return false;
    for (const answer of answers) if (answer.heard && !this.isDoneTheSame(answer, answer.heard)) return false;
    for (const each of inside) if (!this.isSame(each)) return false;
    if (!this.isAssumed) heard.checked = this.changes;
    return true;
  }

  private isDoneTheSame(answer: Answer, heard: Heard): boolean {
    if (answer.isOutdated) return false;
    if (answer.isOpen) {
      // What comes back to itself depends on what else it asks for.
      this.isAssumed = true;
      return true;
    }
    answer.isOpen = true;
    const isSame = this.isSame(heard);
    answer.isOpen = false;
    return isSame;
  }

  /** Whether it had to do with one of these variables. */
  isAbout(heard: Heard, names: readonly string[]): boolean {
    const variables = new Set(names.map((name) => inMap(this.variables, name)));
    const isIn = ({ variables: own = [], setsOfVariables = [], inside = [] }: Heard): boolean =>
      own.some((variable) => variables.has(variable)) || setsOfVariables.some((set) => names.some((name) => set.has(name))) || inside.some(isIn);
    return isIn(heard);
  }

  /** Does once more what has to be done in each round. */
  again({ again = [], inside = [] }: Heard): void {
    for (const each of again) each();
    for (const each of inside) this.again(each);
  }
}

function inMap(answers: Map<string, Answer>, name: string): Answer {
  const known = answers.get(name);
  if (known) return known;
  const answer = new Answer();
  answers.set(name, answer);
  return answer;
}
