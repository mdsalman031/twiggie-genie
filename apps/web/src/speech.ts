interface SpeechResultLike {
  transcript: string;
}

interface SpeechResultEventLike extends Event {
  results: ArrayLike<ArrayLike<SpeechResultLike>>;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  onresult: ((event: SpeechResultEventLike) => void) | null;
  onerror: ((event: Event) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

type SpeechWindow = Window & {
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
};

export function startVoiceTranscript(
  onTranscript: (transcript: string) => void,
  onEnd: () => void,
  onError: () => void,
): (() => void) | null {
  const speechWindow = window as SpeechWindow;
  const Recognition = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
  if (!Recognition) return null;

  const recognition = new Recognition();
  recognition.lang = "hi-IN";
  recognition.interimResults = false;
  recognition.onresult = (event) => {
    const transcript = Array.from(event.results)
      .map((result) => result[0]?.transcript ?? "")
      .join(" ")
      .trim();
    if (transcript) onTranscript(transcript);
  };
  recognition.onerror = onError;
  recognition.onend = onEnd;
  recognition.start();
  return () => recognition.stop();
}
