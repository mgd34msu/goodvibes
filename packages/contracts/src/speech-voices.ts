/** The voices of a speech service, to choose one from. */

export interface SpeechVoice {
  /** As the service calls it, which `voice.synthesize` wants to hear. */
  readonly voice: string;
  readonly name: string;
  /** The languages it was made for: "de-DE". */
  readonly languages: readonly string[];
  /** It reads the other languages of its service as well. */
  readonly isForAll?: boolean | undefined;
  /** "female, British" */
  readonly about?: string | undefined;
}

/** What `voice.voices` answers. */
export interface SpeechVoices {
  readonly voices: readonly SpeechVoice[];
  /** Otherwise it may have others that it doesn't tell of. */
  readonly areAll: boolean;
}
