import type { ConversationTurn } from "./pkv-conversation-controller.js";
import type { AppointmentMode } from "./appointment-controller.js";
import { detectGenderFromName } from "./name-salutation.js";
import { isAnnualReviewTopic } from "./topic-policy.js";
import { extractAppointmentEmail, isAppointmentEmailDeclined } from "./appointment-email.js";


export const FINAL_FAREWELL_TEXT = "Vielen Dank für das Gespräch. Auf Wiederhören.";

export type AppointmentConfirmationOwner = {
  ownerRealName?: string;
  appointmentMode?: AppointmentMode;
  topic?: string;
  policyTopic?: string;
  confirmedSlotPhrase?: string;
};

/** Spoken advisor reference like "Herr Duic" (nominative) / "Herrn Duic" (dative), consistent with Gloria's introduction. */
function advisorReference(owner: AppointmentConfirmationOwner, dative = false): string | undefined {
  const name = owner.ownerRealName?.replace(/\s+/g, " ").trim();
  if (!name) return undefined;
  const female = /^frau\s/i.test(name) || (!/^herrn?\s/i.test(name) && detectGenderFromName(name) === "female");
  const surname = name.replace(/^(?:herrn?|frau)\s+/i, "").split(" ").pop();
  if (!surname) return undefined;
  return `${female ? "Frau" : dative ? "Herrn" : "Herr"} ${surname}`;
}

function appointmentAdvisor(owner: AppointmentConfirmationOwner): string {
  return advisorReference(owner) || "Ihre Ansprechperson";
}

function appointmentEmailQuestion(complete = false, annualReview = false): string {
  if (annualReview) return `Möchten Sie für die Terminbestätigung eine ${complete ? "vollständige " : ""}E-Mail-Adresse angeben?`;
  return `Damit Sie die Terminbestätigung per E-Mail erhalten, brauche ich noch Ihre ${complete ? "vollständige " : ""}E-Mail-Adresse.`;
}

// Gloria versendet selbst nichts; der Benutzer schickt die Bestätigung (bei Teams mit Meeting-Link) manuell.
export function appointmentFarewellText(owner: AppointmentConfirmationOwner = {}): string {
  if (isAnnualReviewTopic(owner.policyTopic || owner.topic)) {
    const when = owner.confirmedSlotPhrase ? ` ${owner.confirmedSlotPhrase}` : "";
    const mode = owner.appointmentMode === "Microsoft Teams" ? " digital per Microsoft Teams" : owner.appointmentMode === "Beim Kunden vor Ort" ? " persönlich bei Ihnen" : "";
    return `Der Termin${when}${mode} ist eingetragen. Vielen Dank für das Gespräch. Auf Wiederhören.`;
  }
  const advisor = advisorReference(owner, true);
  const sender = advisor ? ` von ${advisor}` : "";
  const linkHint = owner.appointmentMode === "Microsoft Teams" ? " Darin ist auch der Link zum Teams-Meeting enthalten." : "";
  return `Vielen Dank für das Gespräch. Der Termin ist eingetragen. Sie erhalten die Terminbestätigung${sender} per E-Mail.${linkHint} Auf Wiederhören.`;
}

export function formatAmountForSpeech(amount: string | number): string {
  // Re-export for use in other modules (delegates to formatAmountGerman)
  const num = typeof amount === "string" ? Number.parseInt(amount.replace(/\D/g, ""), 10) : amount;
  if (Number.isNaN(num) || num < 0) return String(amount);
  if (num < 20) {
    const words = ["null", "eins", "zwei", "drei", "vier", "fünf", "sechs", "sieben", "acht", "neun", "zehn", "elf", "zwölf", "dreizehn", "vierzehn", "fünfzehn", "sechzehn", "siebzehn", "achtzehn", "neunzehn"];
    return words[num] || String(num);
  }
  if (num === 20) return "zwanzig";
  if (num < 100) {
    const tens = Math.floor(num / 10);
    const ones = num % 10;
    const tensWords = ["", "", "zwanzig", "dreißig", "vierzig", "fünfzig", "sechzig", "siebzig", "achtzig", "neunzig"];
    const onesWords = ["", "eins", "zwei", "drei", "vier", "fünf", "sechs", "sieben", "acht", "neun"];
    if (ones === 0) return tensWords[tens];
    return `${onesWords[ones]}und${tensWords[tens]}`;
  }
  if (num < 1000) {
    const hundreds = Math.floor(num / 100);
    const remainder = num % 100;
    const hundredsWords = ["", "einhundert", "zweihundert", "dreihundert", "vierhundert", "fünfhundert", "sechshundert", "siebenhundert", "achthundert", "neunhundert"];
    const hundredWord = hundredsWords[hundreds];
    if (remainder === 0) return hundredWord;
    const remainderWord = formatAmountForSpeech(remainder);
    return `${hundredWord}${remainderWord}`;
  }
  if (num < 1000000) {
    const thousands = Math.floor(num / 1000);
    const remainder = num % 1000;
    const thousandWord = thousands === 1 ? "eintausend" : `${formatAmountForSpeech(thousands)}tausend`;
    if (remainder === 0) return thousandWord;
    const remainderWord = formatAmountForSpeech(remainder);
    return `${thousandWord}${remainderWord}`;
  }
  return String(num);
}
export type PreparationPolicy = {
  topic?: string;
  preparationQuestions?: string;
  requiredQuestions?: string;
  requiredData?: string;
  pkvHealthQuestions?: string;
};

export type PreparationStage = "inactive" | "awaiting_consent" | "asking" | "awaiting_email" | "completed" | "declined";

export type PreparationState = {
  stage: PreparationStage;
  questions: string[];
  currentQuestionIndex?: number;
  followUpQuestion?: string;
  consentRetryCount?: number;
  questionRetryCount?: number;
  emailRetryCount?: number;
  emailSkipOffered?: boolean;
  appointmentMode?: AppointmentMode;
  topic?: string;
  confirmedSlotPhrase?: string;
};

export type PreparationTransition = {
  state: PreparationState;
  instruction: string;
  speechText?: string;
};

const INSTRUCTION_LINE = /\b(?:klären|vermerk\w*|erfragen|nachfragen)\b|\bkeine\s+(?:erneute|wiederholung)|\bnur\s+(?:einmal|bei)\b|\b(?:sage|frage|stelle)\s+(?:nur|nicht|keine)\b/i;
const ON_SITE_QUESTION = /\b(?:adresse|parken|parkplatz|parkmöglichkeit\w*|anfahrt|vor\s+ort)\b/i;

export function buildPreparationQuestions(policy: PreparationPolicy | null): string[] {
  const source = policy?.preparationQuestions || policy?.pkvHealthQuestions
    || policy?.requiredQuestions || policy?.requiredData || "";
  const questions = source
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "").trim())
    .filter((line) => line.length > 3 && !/\b(?:e-?mail|terminbestätigung)\b/i.test(line) && !INSTRUCTION_LINE.test(line));
  return questions.slice(0, 20);
}

export function createPreparationState(policy: PreparationPolicy | null = null): PreparationState {
  return {
    stage: "inactive",
    questions: buildPreparationQuestions(policy),
    topic: policy?.topic,
    consentRetryCount: 0,
    questionRetryCount: 0,
  };
}

export function createPreparationStateForCall(
  topicKind: "pkv" | "other",
  topic?: string,
  policy?: PreparationPolicy | null,
): PreparationState {
  return createPreparationState({
    ...policy,
    topic: topic || (topicKind === "pkv" ? "private Krankenversicherung" : undefined),
  });
}

function asksSensitiveInformation(questions: string[]): boolean {
  return questions.some((question) => /\b(?:gesund\w*|diagnos\w*|behandl\w*|medikament\w*|krankenhaus\w*|psych\w*|zahn\w*|allerg\w*|geburtsdatum|gewicht\w*|körpergröße|koerpergroesse|versicherer\w*)/i.test(question));
}

function isPreparationRefusal(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  return /^(?:nein|nö|nee|ne)\b[.!?\s]*$/i.test(normalized)
    || /\b(?:möchte|will|wünsche)\s+(?:ich\s+)?(?:dazu\s+)?(?:keine\s+angabe|nicht\s+(?:antworten|angeben|beantworten)|am\s+telefon\s+nicht\s+beantworten)\b/i.test(normalized)
    || /\b(?:keine\s+(?:angaben?|daten?|auskünfte?)|keine\s+(?:persönlichen?|gesundheits?)fragen|nicht\s+sagen|nicht\s+nennen|nicht\s+beantworten|lieber\s+nicht|überspringen|ueberspringen)\b/i.test(normalized);
}

function preparationConsentQuestion(state: PreparationState): string {
  return asksSensitiveInformation(state.questions)
    ? "Zur Vorbereitung frage ich noch ein paar kurze Basisdaten ab. Einzelne Fragen können Sie jederzeit überspringen. Passt das?"
    : "Für die freiwillige Vorbereitung würde ich Ihnen noch einige kurze Fragen stellen. Ist das für Sie in Ordnung?";
}

function preparationConsent(text: string): "granted" | "declined" | "unknown" {
  const normalized = text.trim().toLowerCase();
  if (/^(?:nein|nö|lieber nicht|keine zeit|nicht jetzt|später|möchte ich nicht|das möchte ich nicht|will ich nicht)\b/i.test(normalized)
    || /\b(?:lieber nicht|keine zeit|nicht jetzt|möchte ich nicht|will ich nicht|das möchte ich nicht)\b/i.test(normalized)
    || /\b(?:aber|jedoch|außer)\b[^.!?]{0,100}\b(?:keine?|nicht|lieber nicht|möchte ich nicht)\b/i.test(normalized)
    || /\b(?:keine?\s+(?:gesundheits|persönlichen?|vorbereitungs?)fragen|keine?\s+(?:gesundheits|persönlichen?)angaben)\b/i.test(normalized)) {
    return "declined";
  }
  if (/^(?:ja\b|gerne\b|klar\b|okay\b|ok\b|passt\b|in ordnung\b|machen wir\b)/i.test(normalized)) return "granted";
  if (/\bpasst\b/i.test(normalized) && !/\b(?:passt\s+nicht|nicht\s+passt)\b/i.test(normalized)) return "granted";
  return "unknown";
}

function isPreparationExitRequest(text: string): boolean {
  return /\b(?:keine\s+zeit|muss\s+(?:jetzt|gleich|sofort)\s+(?:weg|los)|ich\s+muss\s+jetzt\s+auflegen|rufen\s+sie\s+mich\s+(?:bitte\s+)?(?:morgen|später|spaeter|übermorgen|naechste\s+woche|nächste\s+woche)\s+(?:an|zurück|zurueck))\b/i.test(text);
}

function noEmailFarewell(): string {
  return "In Ordnung. Der Termin ist eingetragen. Vielen Dank für das Gespräch. Auf Wiederhören.";
}

function isQuestionAlreadyAnswered(question: string, turns: ConversationTurn[]): boolean {
  const userTurns = turns.filter((turn) => turn.role === "user");
  const userText = userTurns.map((turn) => turn.text).join(" ");
  if (/privat\s+oder\s+gesetzlich|versicherungsstatus/i.test(question)) return /\b(?:privat|gesetzlich|pkv|gkv)\b/i.test(userText);
  if (/krankenversicherer/i.test(question)) {
    return userTurns.some((turn) => {
      if (!/\bversichert\b/i.test(turn.text)) return false;
      const insurer = turn.text.match(/\bbei\s+(?:(?:der|dem)\s+)?([a-zäöüß][a-zäöüß0-9&.-]{2,})\b/i)?.[1];
      return Boolean(insurer && !/^(?:mir|uns|ihnen|euch|hause|ort)$/i.test(insurer));
    });
  }
  if (/monatsbeitrag|beitrag.*krankenversicherung/i.test(question)) {
    return /\b(?:\d{2,5}(?:[.,]\d{1,2})?\s*(?:euro|€)|(?:hundert|tausend|eintausend|zweitausend)[a-zäöüß-]*\s+euro)\b/i.test(userText);
  }
  return false;
}

function isPreparationReasonRequest(text: string): boolean {
  return /^(?:ist das wichtig|wofür|wozu|warum|wieso|weshalb|wieso brauchen|brauchen sie das)\b/i.test(text.trim());
}

function nextUnansweredQuestion(
  state: PreparationState,
  turns: ConversationTurn[],
  startIndex: number,
): { question: string; index: number } | undefined {
  for (let index = startIndex; index < state.questions.length; index += 1) {
    const question = state.questions[index];
    if (!isQuestionAlreadyAnswered(question, turns)) return { question, index };
  }
  return undefined;
}

function isAnswerPlausible(question: string, text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (!normalized || /^(?:hallo|okay|ok|mhm|äh+|hm+|keine ahnung)[.!?]*$/i.test(normalized)) return false;
  if (/privat\s+oder\s+gesetzlich/i.test(question)) return /\b(?:privat|gesetzlich|pkv|gkv)\b/i.test(normalized);
  if (/krankenversicherer/i.test(question)) return normalized.length >= 3 && !/^(?:ja|nein|nö|keine?|nicht)[.!?\s]*$/i.test(normalized);
  if (/monatsbeitrag/i.test(question)) return /\b(?:\d{2,5}(?:[.,]\d{1,2})?\s*(?:euro|€)|(?:hundert|tausend|eintausend|zweitausend)[a-zäöüß-]*\s+euro)\b/i.test(normalized);
  if (/geburtsdatum/i.test(question)) {
    const day = "(?:\\d{1,2}\\.?|[a-zäöüß-]+(?:te|ter|ten|tes|ste|ster|sten|stes))";
    const month = "(?:januar|februar|märz|april|mai|juni|juli|august|september|oktober|november|dezember|\\d{1,2}|[a-zäöüß-]+)";
    const year = "(?:(?:19|20)?\\d{2}|(?:neunzehn|zwanzig)hundert[a-zäöüß-]*|zweitausend[a-zäöüß-]*)";
    return new RegExp(`\\b${day}[.\\s/-]+${month}[.\\s,/-]+${year}\\b`, "i").test(normalized);
  }
  if (/groß|gross|groess/i.test(question)) {
    return /\b(?:\d{2,3}(?:[.,]\d)?\s*(?:cm|zentimeter)?|1[.,]\d{1,2}\s*(?:m|meter)|(?:ein|eins|eine)\s+meter(?:\s+[a-zäöüß-]+)?)\b/i.test(normalized);
  }
  if (/gewicht/i.test(question)) {
    return /\b(?:\d{2,3}(?:[.,]\d)?\s*(?:kg|kilo(?:gramm)?s?)?|[a-zäöüß-]+\s+(?:kg|kilo(?:gramm)?s?))\b/i.test(normalized);
  }
  if (/behandlung|diagnos/i.test(question)) return /\b(?:ja|nein|nö|keine?|nicht)\b/i.test(normalized);
  return normalized.length >= 3;
}

function healthDetailFollowUp(question: string, answer: string): string | undefined {
  if (!/^(?:ja|j[aä]|genau|stimmt)[.!?]*$/i.test(answer.trim())) return undefined;
  if (/behandlung/i.test(question)) return "Um welche Behandlung geht es?";
  if (/diagnos/i.test(question)) return "Welche Diagnose wurde gestellt?";
  return undefined;
}

export function beginPreparation(
  initialState: PreparationState,
  confirmedSlotPhrase: string,
  turns: ConversationTurn[],
  appointmentMode?: AppointmentMode,
): PreparationTransition {
  const mode = appointmentMode ?? initialState.appointmentMode;
  const state: PreparationState = {
    ...initialState,
    questions: mode === "Microsoft Teams"
      ? initialState.questions.filter((question) => !ON_SITE_QUESTION.test(question))
      : initialState.questions,
    appointmentMode: mode,
    confirmedSlotPhrase,
  };
  const confirmation = `Der Termin ${confirmedSlotPhrase} ist bestätigt.`;
  const emailQuestion = appointmentEmailQuestion(false, isAnnualReviewTopic(state.topic));
  if (state.questions.length === 0) {
    return {
      state: { ...state, stage: "awaiting_email" },
      instruction: `Sage exakt: "${confirmation} ${emailQuestion}"`,
      speechText: `${confirmation} ${emailQuestion}`,
    };
  }
  const firstQuestion = nextUnansweredQuestion(state, turns, 0);
  if (!firstQuestion) {
    return {
      state: { ...state, stage: "awaiting_email" },
      instruction: `Sage exakt: "${confirmation} Die bereits geklärten Angaben reichen für die Vorbereitung. ${emailQuestion}"`,
      speechText: `${confirmation} Die bereits geklärten Angaben reichen für die Vorbereitung. ${emailQuestion}`,
    };
  }
  return {
    state: {
      ...state,
      stage: "awaiting_consent",
      currentQuestionIndex: undefined,
      consentRetryCount: 0,
      questionRetryCount: 0,
    },
    instruction: `Sage exakt: "${confirmation} ${preparationConsentQuestion(state)}"`,
    speechText: `${confirmation} ${preparationConsentQuestion(state)}`,
  };
}

export function advancePreparation(
  state: PreparationState,
  userText: string,
  turns: ConversationTurn[],
  owner: AppointmentConfirmationOwner = {},
): PreparationTransition {
  const annualReview = isAnnualReviewTopic(state.topic);
  const emailQuestion = appointmentEmailQuestion(false, annualReview);
  const advisor = appointmentAdvisor(owner);
  const openPoints = annualReview
    ? `${advisor} bespricht offene Punkte gern mit Ihnen im Termin.`
    : `${advisor} klärt die offenen Punkte dann gern persönlich mit Ihnen im Termin.`;
  if (state.stage !== "inactive" && state.stage !== "completed" && state.stage !== "declined"
    && isPreparationExitRequest(userText)) {
    const farewell = "In Ordnung. Die Vorbereitung beenden wir hier. Der bereits bestätigte Termin bleibt bestehen. Vielen Dank für das Gespräch. Auf Wiederhören.";
    return {
      state: { ...state, stage: "completed", currentQuestionIndex: undefined },
      instruction: `Beende die freiwillige Vorbereitung sofort. Der bereits bestätigte Termin bleibt bestehen. Sage exakt: '${farewell}'`,
      speechText: farewell,
    };
  }
  if (state.stage === "awaiting_consent") {
    const consent = preparationConsent(userText);
    if (consent === "declined") {
      return {
        state: { ...state, stage: "awaiting_email", currentQuestionIndex: undefined },
        instruction: `Akzeptiere die Absage an die Vorbereitungsfragen ohne Nachfassen. Sage exakt: '${openPoints} ${emailQuestion}'`,
        speechText: `${openPoints} ${emailQuestion}`,
      };
    }
    if (consent === "unknown") {
      const retries = (state.consentRetryCount || 0) + 1;
      if (retries >= 2) {
        const skip = `${openPoints} ${emailQuestion}`;
        return {
          state: { ...state, consentRetryCount: retries, stage: "awaiting_email", currentQuestionIndex: undefined },
          instruction: `Die Zustimmung blieb unklar. Beginne keine Vorbereitungsfragen. Sage exakt: '${skip}'`,
          speechText: skip,
        };
      }
      return {
        state: { ...state, consentRetryCount: retries },
        instruction: "Die Antwort war unklar. Sage nur noch einmal: 'Sind zwei Minuten für kurze Vorbereitungsfragen in Ordnung?' Stelle keine andere Frage.",
        speechText: "Sind zwei Minuten für kurze Vorbereitungsfragen in Ordnung?",
      };
    }
    const next = nextUnansweredQuestion(state, turns, 0);
    if (!next) {
      return {
        state: { ...state, stage: "awaiting_email", currentQuestionIndex: undefined },
        instruction: `Die bereits geklärten Angaben reichen für die Vorbereitung. Sage exakt: '${emailQuestion}'`,
        speechText: `Die bereits geklärten Angaben reichen für die Vorbereitung. ${emailQuestion}`,
      };
    }
    return {
      state: {
        ...state,
        stage: "asking",
        currentQuestionIndex: next.index,
        consentRetryCount: 0,
        questionRetryCount: 0,
      },
      instruction: `Sage keine Einleitung und stelle ausschließlich diese eine Vorbereitungsfrage: "${next.question}". Warte danach vollständig auf die Antwort.`,
      speechText: next.question,
    };
  }

  if (state.stage === "asking") {
    const askedQuestion = state.questions[state.currentQuestionIndex ?? -1];
    const declinesOptionalValue = Boolean(askedQuestion)
      && /groß|gross|groess|gewicht|wieg/i.test(askedQuestion)
      && /^(?:nein|nö|nee|ne)\b[.!?\s]*$/i.test(userText.trim());
    if (askedQuestion && !state.followUpQuestion && isPreparationReasonRequest(userText)) {
      const reason = `Das dient nur der Vorbereitung des Beratungstermins und ist freiwillig. ${askedQuestion}`;
      return {
        state,
        instruction: `Beantworte die Rückfrage kurz und ehrlich. Sage exakt: '${reason}'`,
        speechText: reason,
      };
    }
    if (declinesOptionalValue || isPreparationRefusal(userText)) {
      const next = nextUnansweredQuestion(state, turns, (state.currentQuestionIndex ?? -1) + 1);
      if (next) {
        return {
          state: { ...state, currentQuestionIndex: next.index, followUpQuestion: undefined, questionRetryCount: 0 },
          instruction: `Akzeptiere die Absage freundlich in höchstens einem kurzen Satz. Stelle danach ausschließlich diese eine nächste Frage: "${next.question}".`,
          speechText: `In Ordnung. ${next.question}`,
        };
      }
      return {
        state: { ...state, stage: "awaiting_email", currentQuestionIndex: undefined, followUpQuestion: undefined },
        instruction: `Akzeptiere das Nein ohne Nachfassen. Sage exakt: '${openPoints} ${emailQuestion}'`,
        speechText: `${openPoints} ${emailQuestion}`,
      };
    }
    if (state.followUpQuestion) {
      if (/^Welche (?:weitere )?Diagnose wurde gestellt\?$/i.test(state.followUpQuestion)) {
        return {
          state: { ...state, followUpQuestion: "Gibt es weitere Diagnosen?", questionRetryCount: 0 },
          instruction: 'Bestätige die genannte Diagnose knapp und frage, ob es weitere Diagnosen gibt: "Notiert. Gibt es weitere Diagnosen?"',
          speechText: "Notiert. Gibt es weitere Diagnosen?",
        };
      }
      if (/^Gibt es weitere Diagnosen\?$/i.test(state.followUpQuestion)) {
        if (/^(?:ja|j[aä]|genau|stimmt)\b/i.test(userText.trim())) {
          return {
            state: { ...state, followUpQuestion: "Welche weitere Diagnose wurde gestellt?", questionRetryCount: 0 },
            instruction: 'Frage ausschließlich nach der weiteren Diagnose: "Welche weitere Diagnose wurde gestellt?"',
            speechText: "Welche weitere Diagnose wurde gestellt?",
          };
        }
        if (!/^(?:nein|ne|nö|no)\b/i.test(userText.trim())) {
          return {
            state,
            instruction: 'Die Antwort war unklar. Frage noch einmal: "Gibt es weitere Diagnosen?"',
            speechText: "Gibt es weitere Diagnosen?",
          };
        }
      }
      const next = nextUnansweredQuestion(state, turns, (state.currentQuestionIndex ?? -1) + 1);
      if (next) {
        return {
          state: { ...state, currentQuestionIndex: next.index, followUpQuestion: undefined, questionRetryCount: 0 },
          instruction: `Stelle ausschließlich diese eine Vorbereitungsfrage: "${next.question}". Warte danach vollständig auf die Antwort.`,
          speechText: next.question,
        };
      }
      return {
        state: { ...state, stage: "awaiting_email", currentQuestionIndex: undefined, followUpQuestion: undefined },
        instruction: `Die Vorbereitungsfragen sind vollständig. Sage danach exakt: '${emailQuestion}' Stelle keine weitere Frage.`,
        speechText: emailQuestion,
      };
    }
    const currentQuestion = state.questions[state.currentQuestionIndex ?? -1];
    if (currentQuestion && !isAnswerPlausible(currentQuestion, userText)) {
      const retries = (state.questionRetryCount || 0) + 1;
      if (retries >= 3) {
        const next = nextUnansweredQuestion(state, turns, (state.currentQuestionIndex ?? -1) + 1);
        if (next) {
          return {
            state: { ...state, currentQuestionIndex: next.index, questionRetryCount: 0 },
            instruction: `Die Angabe blieb unklar. Überspringe diese Frage ohne weiteres Nachhaken und stelle ausschließlich die nächste Frage: "${next.question}".`,
            speechText: `Das überspringen wir. ${next.question}`,
          };
        }
        return {
          state: { ...state, stage: "awaiting_email", currentQuestionIndex: undefined, questionRetryCount: 0 },
          instruction: "Die letzte Angabe blieb unklar. Frage jetzt nach der E-Mail-Adresse für die Terminbestätigung.",
          speechText: emailQuestion,
        };
      }
      if (retries >= 2) {
        return {
          state: { ...state, questionRetryCount: retries },
          instruction: `Die Antwort bleibt unklar. Stelle dieselbe Frage noch einmal, aber mit Antwortformat-Hinweis: "${currentQuestion}" und ergänze kurz "Bitte kurz mit Ja oder Nein oder mit einem konkreten Wert antworten."`,
          speechText: `${currentQuestion} Bitte kurz mit Ja oder Nein oder mit einem konkreten Wert antworten.`,
        };
      }
      return {
        state: { ...state, questionRetryCount: retries },
        instruction: `Die Antwort passt noch nicht eindeutig zur Frage. Stelle ausschließlich dieselbe Vorbereitungsfrage noch einmal, ohne dich zu bedanken: "${currentQuestion}"`,
        speechText: currentQuestion,
      };
    }
    const followUpQuestion = currentQuestion ? healthDetailFollowUp(currentQuestion, userText) : undefined;
    if (followUpQuestion) {
      return {
        state: { ...state, followUpQuestion, questionRetryCount: 0 },
        instruction: `Frage bei der bestätigten Angabe kurz nach dem konkreten Detail: "${followUpQuestion}".`,
        speechText: followUpQuestion,
      };
    }
    const next = nextUnansweredQuestion(state, turns, (state.currentQuestionIndex ?? -1) + 1);
    if (next) {
      return {
        state: { ...state, currentQuestionIndex: next.index, questionRetryCount: 0 },
        instruction: `Stelle ausschließlich diese eine Vorbereitungsfrage: "${next.question}". Warte danach vollständig auf die Antwort.`,
        speechText: next.question,
      };
    }
    return {
      state: { ...state, stage: "awaiting_email", currentQuestionIndex: undefined },
      instruction: `Die Vorbereitungsfragen sind vollständig. Sage danach exakt: '${emailQuestion}' Stelle keine weitere Frage.`,
      speechText: emailQuestion,
    };
  }


  if (state.stage === "awaiting_email") {
    if (!extractAppointmentEmail(userText)) {
      if (isAppointmentEmailDeclined(userText)) {
        const farewell = annualReview
          ? appointmentFarewellText({ ...owner, topic: state.topic, appointmentMode: state.appointmentMode, confirmedSlotPhrase: state.confirmedSlotPhrase })
          : noEmailFarewell();
        return {
          state: { ...state, stage: "completed", currentQuestionIndex: undefined },
          instruction: `Akzeptiere, dass keine E-Mail-Adresse genannt wird. Sage exakt: '${farewell}' Behaupte nicht, eine E-Mail zu senden.`,
          speechText: farewell,
        };
      }
      if (state.emailSkipOffered && /^(?:ja|gerne|klar|okay|ok)\b/i.test(userText.trim())) {
        const retry = "Gerne. Bitte nennen oder buchstabieren Sie Ihre E-Mail-Adresse langsam.";
        return {
          state: { ...state, emailSkipOffered: false },
          instruction: `Sage ausschließlich: '${retry}'`,
          speechText: retry,
        };
      }
      const retries = (state.emailRetryCount || 0) + 1;
      if (retries >= 3) {
        const farewell = `Ich konnte die E-Mail-Adresse leider nicht sicher verstehen. ${annualReview
          ? appointmentFarewellText({ ...owner, topic: state.topic, appointmentMode: state.appointmentMode, confirmedSlotPhrase: state.confirmedSlotPhrase })
          : noEmailFarewell()}`;
        return {
          state: { ...state, stage: "completed", emailRetryCount: retries },
          instruction: `Sage exakt: '${farewell}' Behaupte nicht, eine E-Mail zu senden.`,
          speechText: farewell,
        };
      }
      const completeEmailQuestion = retries >= 2
        ? "Die E-Mail-Adresse ist freiwillig. Möchten Sie sie nennen oder die Angabe überspringen?"
        : "Ich habe die E-Mail-Adresse nicht sicher verstanden. Könnten Sie sie bitte langsam buchstabieren?";
      return {
        state: { ...state, emailRetryCount: retries, emailSkipOffered: retries >= 2 },
        instruction: `Sage ausschließlich: '${completeEmailQuestion}'`,
        speechText: completeEmailQuestion,
      };
    }
    const farewell = appointmentFarewellText({ ...owner, topic: state.topic || owner.topic, confirmedSlotPhrase: state.confirmedSlotPhrase, appointmentMode: state.appointmentMode ?? owner.appointmentMode });
    return {
      state: { ...state, stage: "completed", currentQuestionIndex: undefined, emailRetryCount: 0 },
      instruction: `Nimm die E-Mail-Adresse an. Sage exakt: '${farewell}' Danach rufe end_call auf. Stelle keine weitere Frage.`,
      speechText: farewell,
    };
  }

  if (state.stage === "completed" || state.stage === "declined") {
    return {
      state: { ...state, stage: "completed", currentQuestionIndex: undefined },
      instruction: "Keine weitere Antwort erforderlich. Warte auf das Gesprächsende.",
    };
  }

  return {
    state,
    instruction: "Antworte kurz und situativ.",
  };
}