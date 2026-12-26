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

export function isSpeechOutputSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";
}

function cleanTextForSpeech(text: string): string {
  return text
    .replace(/`{1,3}[^`]*`{1,3}/g, " ")
    .replace(/[*_#>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function detectSpeechLang(text: string): string {
  return /[\u0900-\u097f]/.test(text) ? "hi-IN" : "en-IN";
}

export function stopSpeaking(): void {
  if (!isSpeechOutputSupported()) return;
  window.speechSynthesis.cancel();
}

export function speakText(
  text: string,
  onEnd?: () => void,
): boolean {
  if (!isSpeechOutputSupported()) return false;
  const cleaned = cleanTextForSpeech(text);
  if (!cleaned) return false;
  stopSpeaking();

  const utterance = new SpeechSynthesisUtterance(cleaned);
  utterance.lang = detectSpeechLang(cleaned);
  const voices = window.speechSynthesis.getVoices();
  const preferredVoice = voices.find((voice) =>
    voice.lang.toLowerCase().startsWith(utterance.lang.toLowerCase()),
  ) ?? voices.find((voice) =>
    voice.lang.toLowerCase().startsWith(utterance.lang.slice(0, 2).toLowerCase()),
  );
  if (preferredVoice) utterance.voice = preferredVoice;
  if (onEnd) {
    utterance.onend = onEnd;
    utterance.onerror = onEnd;
  }
  window.speechSynthesis.speak(utterance);
  return true;
}
