import assert from "node:assert/strict";
import test from "node:test";
import { advancePreparation, appointmentFarewellText, beginPreparation, buildPreparationQuestions, createPreparationState, createPreparationStateForCall } from "./preparation-controller.js";
import type { ConversationTurn } from "./pkv-conversation-controller.js";

const policy = {
  topic: "private Krankenversicherung",
  preparationQuestions: [
    "Sind Sie aktuell privat oder gesetzlich krankenversichert?",
    "Bei welchem Krankenversicherer sind Sie derzeit versichert?",
    "Darf ich bitte Ihr Geburtsdatum aufnehmen?",
    "Wie groß sind Sie?",
    "Wie viel wiegen Sie derzeit?",
    "Sind Sie derzeit in Behandlung?",
    "Bestehen bekannte Diagnosen?",
  ].join("\n"),
};
const knownStatusTurns: ConversationTurn[] = [{ role: "user", text: "Ich bin privat versichert." }];

test("booking confirmation asks for the email without promising a delivery time", () => {
  for (const questions of ["", "Welche Themen sind Ihnen wichtig?"]) {
    const state = createPreparationState({ topic: "Test", preparationQuestions: questions });
    const personal = beginPreparation(state, "Montag um zehn Uhr", [], "Beim Kunden vor Ort");
    const digital = beginPreparation(state, "Montag um zehn Uhr", [], "Microsoft Teams");
    const unchanged = beginPreparation(state, "Montag um zehn Uhr", []);
    assert.equal(personal.speechText, unchanged.speechText);
    assert.equal(personal.state.appointmentMode, "Beim Kunden vor Ort");
    assert.equal(digital.state.appointmentMode, "Microsoft Teams");
    assert.equal(digital.state.stage, personal.state.stage);
    assert.equal(digital.speechText, personal.speechText);
    assert.doesNotMatch(digital.speechText || "", /einen Tag vor dem Termin|in Kürze|heute noch/i);
  }
  const state = createPreparationState({
    topic: "Test", preparationQuestions: "Sind Sie aktuell privat oder gesetzlich krankenversichert?",
  });
  const digital = beginPreparation(state, "Montag um zehn Uhr", knownStatusTurns, "Microsoft Teams");
  assert.equal(digital.state.stage, "awaiting_email");
  assert.match(digital.speechText || "", /Damit Sie die Terminbestätigung per E-Mail erhalten, brauche ich noch Ihre E-Mail-Adresse\./);
});

test("announces the mailed confirmation for personal and digital appointments, with the Teams link only for digital", () => {
  const owner = { ownerRealName: "Frau Erika Mustermann" };
  const state = createPreparationState({ topic: "Test" });

  const personal = advancePreparation(beginPreparation(state, "Montag um zehn Uhr", [], "Beim Kunden vor Ort").state, "kunde@example.org", [], owner);
  assert.equal(personal.state.stage, "completed");
  assert.equal(
    personal.speechText,
    "Vielen Dank für das Gespräch. Der Termin ist eingetragen. Sie erhalten die Terminbestätigung von Frau Mustermann per E-Mail. Auf Wiederhören.",
  );

  const digital = advancePreparation(beginPreparation(state, "Montag um zehn Uhr", [], "Microsoft Teams").state, "kunde@example.org", [], owner);
  assert.equal(
    digital.speechText,
    "Vielen Dank für das Gespräch. Der Termin ist eingetragen. Sie erhalten die Terminbestätigung von Frau Mustermann per E-Mail. Darin ist auch der Link zum Teams-Meeting enthalten. Auf Wiederhören.",
  );

  for (const speech of [personal.speechText, digital.speechText]) {
    assert.doesNotMatch(speech || "", /versendet|zugestellt|ich lasse Ihnen|ich sende|ich schicke|Herr Duic/i);
  }
  assert.equal(
    appointmentFarewellText({ appointmentMode: "Microsoft Teams" }),
    "Vielen Dank für das Gespräch. Der Termin ist eingetragen. Sie erhalten die Terminbestätigung per E-Mail. Darin ist auch der Link zum Teams-Meeting enthalten. Auf Wiederhören.",
  );

  const questions = createPreparationState({ topic: "Test", preparationQuestions: "Welche Fragen sind Ihnen wichtig?" });
  const consent = beginPreparation(questions, "Montag um zehn Uhr", [], "Beim Kunden vor Ort");
  const declined = advancePreparation(consent.state, "Nein.", [], owner);
  assert.equal(declined.speechText?.startsWith("Frau Mustermann klärt die offenen Punkte dann gern persönlich mit Ihnen im Termin."), true);
  assert.doesNotMatch(declined.speechText || "", /Herr Duic|In Ordnung/);
  assert.equal(
    appointmentFarewellText({ ownerRealName: "Matthias Duic" }),
    "Vielen Dank für das Gespräch. Der Termin ist eingetragen. Sie erhalten die Terminbestätigung von Herrn Duic per E-Mail. Auf Wiederhören.",
  );
});

test("does not accept an invalid email as the address for an appointment confirmation", () => {
  const state = createPreparationState({ topic: "Test" });
  const started = beginPreparation(state, "Montag um zehn Uhr", [], "Microsoft Teams");
  const transition = advancePreparation(started.state, "kunde@beispiel.c", []);
  assert.equal(transition.state.stage, "awaiting_email");
  assert.match(transition.speechText || "", /nicht sicher verstanden.*buchstabieren/);
});

test("accepts internationalized domains and spoken email addresses without repeating the question", () => {
  const started = beginPreparation(createPreparationState({ topic: "Test" }), "Montag um zehn Uhr", []);
  for (const answer of ["info@beispiel-sprockhövel.de", "müller@beispiel.de", "info at beispiel bindestrich sprockhövel punkt de"]) {
    const transition = advancePreparation(started.state, answer, []);
    assert.equal(transition.state.stage, "completed", answer);
    assert.doesNotMatch(transition.speechText || "", /E-Mail-Adresse/);
  }
});

test("does not accept an invalid address by matching only part of it", () => {
  const started = beginPreparation(createPreparationState({ topic: "Test" }), "Montag um zehn Uhr", []);
  for (const answer of ["kunde@beispiel.de.x", "kontakt..name@beispiel.de"]) {
    const transition = advancePreparation(started.state, answer, []);
    assert.equal(transition.state.stage, "awaiting_email", answer);
  }
});

test("allows a final attempt after the skip prompt and ends without a false email promise", () => {
  const started = beginPreparation(createPreparationState({ topic: "Test" }), "Montag um zehn Uhr", []);
  let transition = advancePreparation(started.state, "unverständlich", []);
  transition = advancePreparation(transition.state, "weiterhin unverständlich", []);
  assert.match(transition.speechText || "", /überspringen/);
  const skipped = advancePreparation(transition.state, "Dann gerne überspringen.", []);
  assert.equal(skipped.state.stage, "completed");
  transition = advancePreparation(transition.state, "Ja, gerne.", []);
  assert.equal(transition.state.stage, "awaiting_email");
  assert.match(transition.speechText || "", /buchstabieren/);
  transition = advancePreparation(transition.state, "unverständlich", []);
  assert.equal(transition.state.stage, "completed");
  assert.match(transition.speechText || "", /nicht sicher verstehen/);
  assert.doesNotMatch(transition.speechText || "", /Sie erhalten die Terminbestätigung/);
});

test("does not infer sensitive preparation questions from a PKV campaign name alone", () => {
  assert.deepEqual(buildPreparationQuestions({ topic: "private Krankenversicherung" }), []);
  assert.deepEqual(buildPreparationQuestions({ topic: "Betriebliche Krankenversicherung" }), []);
  assert.deepEqual(buildPreparationQuestions({
    topic: "private Krankenversicherung",
    preparationQuestions: "Bestehen bekannte Diagnosen?",
  }), ["Bestehen bekannte Diagnosen?"]);
});

test("treats a qualified or reluctant yes as declined preparation consent", () => {
  for (const answer of ["Ja, aber keine Gesundheitsfragen.", "Ja, lieber nicht."]) {
    const started = beginPreparation(createPreparationState(policy), "Montag um zehn Uhr", []);
    const transition = advancePreparation(started.state, answer, []);
    assert.equal(transition.state.stage, "awaiting_email", answer);
    assert.doesNotMatch(transition.speechText || "", /Diagnosen|Gesundheitsfrage/i);
  }
});

test("explains why a preparation question is asked and skips a refused size or weight", () => {
  const consented = advancePreparation(beginPreparation(createPreparationState(policy), "Montag um zehn Uhr", []).state, "Ja", []);
  let transition = consented;
  while (transition.state.currentQuestionIndex !== 3) {
    transition = advancePreparation(transition.state, transition.state.currentQuestionIndex === 2 ? "2. Mai 1987" : "gesetzlich bei der AOK", []);
  }
  const reason = advancePreparation(transition.state, "Wofür brauchen Sie meine Größe?", []);
  assert.match(reason.speechText || "", /freiwillig/);
  assert.match(reason.speechText || "", /Wie groß sind Sie\?/);
  assert.equal(reason.state.questionRetryCount ?? 0, 0);
  const answered = advancePreparation(reason.state, "Ein Meter neunundachtzig.", []);
  const refused = advancePreparation(answered.state, "Nein.", []);
  assert.equal(refused.state.currentQuestionIndex, 5);
  assert.match(refused.speechText || "", /Behandlung/);
});

test("caps unclear consent retries and exits the preparation questions", () => {
  let transition = beginPreparation(createPreparationState(policy), "Montag um zehn Uhr", []);
  transition = advancePreparation(transition.state, "Vielleicht.", []);
  assert.equal(transition.state.stage, "awaiting_consent");
  transition = advancePreparation(transition.state, "Weiß ich nicht.", []);
  assert.equal(transition.state.stage, "awaiting_email");
  assert.doesNotMatch(transition.speechText || "", /ja oder nein/i);
});

test("accepts an email opt-out without claiming a confirmation email will be sent", () => {
  const started = beginPreparation(createPreparationState({ topic: "Test" }), "Montag um zehn Uhr", []);
  const transition = advancePreparation(started.state, "Ich möchte keine E-Mail-Adresse nennen.", []);
  assert.equal(transition.state.stage, "completed");
  assert.doesNotMatch(transition.speechText || "", /E-Mail|gesendet|erhalten/i);
  assert.match(transition.speechText || "", /Termin ist eingetragen/);
});

test("stops optional preparation immediately when the customer has to leave", () => {
  const started = beginPreparation(createPreparationState(policy), "Montag um zehn Uhr", []);
  const transition = advancePreparation(started.state, "Ich muss jetzt weg, rufen Sie mich morgen an.", []);
  assert.equal(transition.state.stage, "completed");
  assert.match(transition.speechText || "", /Termin bleibt bestehen/);
  assert.doesNotMatch(transition.speechText || "", /Gesundheits|E-Mail-Adresse/);
});

test("completes configured closing questions after booking without reasking the known 480 Euro contribution", () => {
  const turns: ConversationTurn[] = [
    { role: "assistant", text: "Welchen monatlichen Beitrag wenden Sie aktuell auf?" },
    { role: "user", text: "480 Euro." },
  ];
  const state = createPreparationStateForCall("pkv", "private Krankenversicherung", {
    preparationQuestions: [
      "Sind Sie aktuell privat oder gesetzlich krankenversichert?",
      "Bei welchem Krankenversicherer sind Sie derzeit versichert?",
      "Wie hoch ist Ihr aktueller Monatsbeitrag?",
      "Darf ich Ihr Geburtsdatum aufnehmen?",
      "Gibt es aktuell laufende Behandlungen?",
      "Gibt es bestehende Diagnosen, die wir berücksichtigen sollten?",
    ].join("\n"),
  });
  let transition = beginPreparation(state, "Donnerstag um elf Uhr", turns);
  assert.equal(transition.state.stage, "awaiting_consent");
  assert.match(transition.speechText || "", /kurze Basisdaten/);
  const answers = ["Ja.", "Privat.", "Bei der Allianz versichert.", "12. Juli 1974", "Nein.", "Nein."];
  const questions: string[] = [];
  for (const answer of answers) {
    turns.push({ role: "user", text: answer });
    transition = advancePreparation(transition.state, answer, turns);
    if (transition.speechText) questions.push(transition.speechText);
  }
  assert.equal(transition.state.stage, "awaiting_email");
  assert.match(questions.join("\n"), /Geburtsdatum/);
  assert.match(questions.join("\n"), /Behandlungen/);
  assert.match(questions.join("\n"), /Diagnosen/);
  assert.doesNotMatch(questions.join("\n"), /Monatsbeitrag/);
  transition = advancePreparation(transition.state, "neumann@example.org", turns, { ownerRealName: "Matthias Duic" });
  assert.equal(transition.state.stage, "completed");
  assert.equal(transition.speechText, appointmentFarewellText({ ownerRealName: "Matthias Duic" }));
});

test("uses campaign-specific questions in their configured order", () => {
  assert.deepEqual(buildPreparationQuestions({
    topic: "private Krankenversicherung",
    preparationQuestions: "1. Wie hoch ist Ihr Monatsbeitrag?\n2. Gibt es bekannte Diagnosen?\n- Nehmen Sie Medikamente?",
  }), [
    "Wie hoch ist Ihr Monatsbeitrag?",
    "Gibt es bekannte Diagnosen?",
    "Nehmen Sie Medikamente?",
  ]);
});

test("uses generic required questions as preparation questions when no override exists", () => {
  assert.deepEqual(buildPreparationQuestions({
    topic: "Betriebliche Krankenversicherung",
    requiredQuestions: "Wie viele Mitarbeitende beschäftigen Sie?\nWelche E-Mail-Adresse sollen wir für die Terminbestätigung nutzen?",
  }), ["Wie viele Mitarbeitende beschäftigen Sie?"]);
});

test("asks for consent and skips facts already answered in the call", () => {
  const turns: ConversationTurn[] = [{ role: "user", text: "Ich bin privat versichert und zahle 1000 Euro im Monat." }];
  let transition = beginPreparation(createPreparationState(policy), "Mittwoch um 11 Uhr", turns);
  assert.equal(transition.state.stage, "awaiting_consent");
  assert.match(transition.speechText || "", /Termin Mittwoch um 11 Uhr ist bestätigt/);

  transition = advancePreparation(transition.state, "Ja, gerne.", turns);
  assert.equal(transition.state.stage, "asking");
  assert.equal(transition.state.currentQuestionIndex, 1);
  assert.match(transition.instruction, /Krankenversicherer/);
  assert.match(transition.instruction, /Sage keine Einleitung/);
  assert.equal(transition.speechText, "Bei welchem Krankenversicherer sind Sie derzeit versichert?");
});

test("does not mistake appointment location for a known health insurer", () => {
  const turns: ConversationTurn[] = [
    { role: "user", text: "Ich bin gesetzlich versichert." },
    { role: "user", text: "Der Termin kann bei mir vor Ort stattfinden." },
  ];
  let transition = beginPreparation(createPreparationState(policy), "Montag um 10 Uhr", turns);
  transition = advancePreparation(transition.state, "Ja, gerne.", turns);
  assert.equal(transition.state.currentQuestionIndex, 1);
  assert.match(transition.instruction, /Krankenversicherer/);
});

test("uses only explicitly configured sensitive preparation questions", () => {
  assert.deepEqual(buildPreparationQuestions(policy), policy.preparationQuestions.split("\n"));
});

test("repeats only the consent request when the answer is unclear", () => {
  const started = beginPreparation(createPreparationState(policy), "Mittwoch um 11 Uhr", []);
  const transition = advancePreparation(started.state, "Vielleicht.", []);
  assert.equal(transition.state.stage, "awaiting_consent");
  assert.match(transition.instruction, /noch einmal/);
});

test("accepts natural consent phrasing without asking for another confirmation", () => {
  const started = beginPreparation(createPreparationState(policy), "Mittwoch um 11 Uhr", []);
  const transition = advancePreparation(started.state, "Wie gesagt, es passt, wenn es schnell geht.", []);
  assert.equal(transition.state.stage, "asking");
  assert.match(transition.speechText || "", /privat oder gesetzlich/);
});

test("stops immediately when the customer declines during the questions", () => {
  let transition = beginPreparation(createPreparationState(policy), "Mittwoch um 11 Uhr", []);
  transition = advancePreparation(transition.state, "Ja.", []);
  transition = advancePreparation(transition.state, "Das möchte ich nicht beantworten.", []);
  assert.equal(transition.state.stage, "asking");
  assert.match(transition.instruction, /nächste Frage/);
});

test("accepts natural refusals at every sensitive preparation question", () => {
  for (const refusal of [
    "Das möchte ich am Telefon nicht beantworten.",
    "Auch dazu möchte ich keine Angabe machen.",
    "Auch hier möchte ich keine Angabe machen.",
  ]) {
    let transition = beginPreparation(createPreparationState(policy), "Mittwoch um 11 Uhr", []);
    transition = advancePreparation(transition.state, "Ja.", []);
    transition = advancePreparation(transition.state, "Ich bin gesetzlich versichert.", []);
    transition = advancePreparation(transition.state, "Bei der SBK.", []);
    transition = advancePreparation(transition.state, "2. Mai 1987.", []);
    transition = advancePreparation(transition.state, refusal, []);
    assert.equal(transition.state.stage, "asking");
    assert.match(transition.instruction, /nächste Frage|Gewicht|Behandlung|Diagnose/i);
  }
});

test("repeats the current question when the answer does not fit", () => {
  let transition = beginPreparation(createPreparationState(policy), "Mittwoch um 11 Uhr", []);
  transition = advancePreparation(transition.state, "Ja.", []);
  transition = advancePreparation(transition.state, "Hallo.", []);
  assert.equal(transition.state.stage, "asking");
  assert.match(transition.instruction, /dieselbe Vorbereitungsfrage noch einmal/);
});

test("requires a complete birth date before continuing", () => {
  const knownInsurance: ConversationTurn[] = [{ role: "user", text: "Ich bin privat versichert und bei der Debeka." }];
  let transition = beginPreparation(createPreparationState(policy), "Donnerstag um 15 Uhr", knownInsurance);
  transition = advancePreparation(transition.state, "Ja.", knownInsurance);
  transition = advancePreparation(transition.state, "Mai 1987.", []);
  assert.match(transition.instruction, /dieselbe Vorbereitungsfrage/);

  transition = advancePreparation(transition.state, "2. Mai 1987.", []);
  assert.match(transition.instruction, /Wie groß sind Sie/);
  transition = advancePreparation(transition.state, "Ja.", knownInsurance);
  assert.match(transition.instruction, /dieselbe Vorbereitungsfrage/);
  transition = advancePreparation(transition.state, "1,75 Meter.", []);
  assert.match(transition.instruction, /Wie viel wiegen Sie/);
  transition = advancePreparation(transition.state, "75 Kilogramm.", []);
  assert.match(transition.instruction, /Sind Sie derzeit in Behandlung/);
  transition = advancePreparation(transition.state, "Nein.", []);
  assert.match(transition.instruction, /Bestehen bekannte Diagnosen/);
});

test("accepts naturally spoken German birth dates", () => {
  const knownInsurance: ConversationTurn[] = [{ role: "user", text: "Ich bin privat versichert und bei der Debeka." }];
  for (const birthDate of [
    "Zwölfter Siebter neunzehnhundertvierundsiebzig.",
    "Zwölfter Juli neunzehnhundertvierundsiebzig.",
  ]) {
    let transition = beginPreparation(createPreparationState(policy), "Donnerstag um 15 Uhr", knownInsurance);
    transition = advancePreparation(transition.state, "Ja.", knownInsurance);
    transition = advancePreparation(transition.state, birthDate, []);
    assert.match(transition.speechText || "", /Wie groß sind Sie/);
  }
});

test("asks for explicit consent when configured preparation questions include health data", () => {
  const transition = beginPreparation(createPreparationState({
    topic: "Krankenversicherung",
    preparationQuestions: "Gibt es bekannte Diagnosen?",
  }), "Montag um 10 Uhr", []);

  assert.match(transition.speechText || "", /kurze Basisdaten/);
  assert.match(transition.speechText || "", /Passt das\?/);
});

test("asks for treatment and diagnosis details after a bare yes", () => {
  const state = createPreparationState({
    topic: "Krankenversicherung",
    preparationQuestions: "Gibt es aktuell laufende Behandlungen?\nGibt es bestehende Diagnosen?",
  });
  let transition = beginPreparation(state, "Montag um 10 Uhr", []);
  transition = advancePreparation(transition.state, "Ja.", []);
  assert.equal(transition.speechText, "Gibt es aktuell laufende Behandlungen?");

  transition = advancePreparation(transition.state, "Ja.", []);
  assert.equal(transition.speechText, "Um welche Behandlung geht es?");
  transition = advancePreparation(transition.state, "Physiotherapie.", []);
  assert.equal(transition.speechText, "Gibt es bestehende Diagnosen?");

  transition = advancePreparation(transition.state, "Ja.", []);
  assert.equal(transition.speechText, "Welche Diagnose wurde gestellt?");
  transition = advancePreparation(transition.state, "Bluthochdruck.", []);
  assert.equal(transition.speechText, "Notiert. Gibt es weitere Diagnosen?");
  transition = advancePreparation(transition.state, "Nein.", []);
  assert.equal(transition.state.stage, "awaiting_email");
  assert.match(transition.speechText || "", /E-Mail-Adresse/);
});

test("asks for each additional diagnosis before continuing preparation", () => {
  const state = createPreparationState({
    topic: "Krankenversicherung",
    preparationQuestions: "Gibt es bestehende Diagnosen?\nWie groß sind Sie?",
  });
  let transition = beginPreparation(state, "Montag um 10 Uhr", []);
  transition = advancePreparation(transition.state, "Ja.", []);
  transition = advancePreparation(transition.state, "Ja.", []);
  assert.equal(transition.speechText, "Welche Diagnose wurde gestellt?");

  transition = advancePreparation(transition.state, "Tierhaarallergie.", []);
  assert.equal(transition.speechText, "Notiert. Gibt es weitere Diagnosen?");
  transition = advancePreparation(transition.state, "Ja.", []);
  assert.equal(transition.speechText, "Welche weitere Diagnose wurde gestellt?");
  transition = advancePreparation(transition.state, "Heuschnupfen.", []);
  assert.equal(transition.speechText, "Notiert. Gibt es weitere Diagnosen?");
  transition = advancePreparation(transition.state, "Nein.", []);
  assert.equal(transition.speechText, "Wie groß sind Sie?");
});

test("skips an invalid preparation answer after three attempts", () => {
  const knownInsurance: ConversationTurn[] = [{ role: "user", text: "Ich bin privat versichert und bei der Debeka." }];
  let transition = beginPreparation(createPreparationState(policy), "Donnerstag um 15 Uhr", knownInsurance);
  transition = advancePreparation(transition.state, "Ja.", knownInsurance);
  transition = advancePreparation(transition.state, "Zwölf.", []);
  assert.equal(transition.state.questionRetryCount, 1);
  transition = advancePreparation(transition.state, "Ja.", []);
  assert.equal(transition.state.questionRetryCount, 2);
  transition = advancePreparation(transition.state, "Nein.", []);
  assert.equal(transition.state.questionRetryCount, 0);
  assert.match(transition.speechText || "", /Das überspringen wir.*Wie groß sind Sie/);
});

test("accepts naturally spoken height and weight values", () => {
  const knownInsurance: ConversationTurn[] = [
    { role: "user", text: "Ich bin privat versichert." },
    { role: "user", text: "Ich bin bei der Debeka versichert." },
  ];
  let transition = beginPreparation(createPreparationState(policy), "Donnerstag um 15 Uhr", knownInsurance);
  transition = advancePreparation(transition.state, "Ja.", knownInsurance);
  transition = advancePreparation(transition.state, "2. Mai 1987.", []);
  transition = advancePreparation(transition.state, "Ein Meter achtundachtzig.", []);
  assert.match(transition.instruction, /Wie viel wiegen Sie/);
  transition = advancePreparation(transition.state, "Fünfundachtzig Kilo.", []);
  assert.match(transition.instruction, /Sind Sie derzeit in Behandlung/);
});

test("completes all required PKV preparation questions before email", () => {
  let transition = beginPreparation(createPreparationState(policy), "Donnerstag um 15 Uhr", []);
  transition = advancePreparation(transition.state, "Ja.", []);
  for (const answer of ["privat", "Debeka", "2. Mai 1987", "175 cm", "75 kg", "Nein", "Nein"]) {
    transition = advancePreparation(transition.state, answer, []);
  }
  assert.equal(transition.state.stage, "awaiting_email");
  assert.match(transition.instruction, /E-Mail-Adresse/);

  transition = advancePreparation(transition.state, "kunde@example.de", [], { ownerRealName: "Matthias Duic" });
  assert.equal(transition.state.stage, "completed");
  assert.match(transition.instruction, /Sie erhalten die Terminbestätigung von Herrn Duic per E-Mail/);
  assert.equal(
    transition.speechText,
    "Vielen Dank für das Gespräch. Der Termin ist eingetragen. Sie erhalten die Terminbestätigung von Herrn Duic per E-Mail. Auf Wiederhören.",
  );
  assert.doesNotMatch(transition.instruction, /Haben Sie noch eine Frage zum Ablauf oder zum Termin/);
});

test("initializes PKV completion questions synchronously from the call topic", () => {
  const state = createPreparationStateForCall("pkv", "Beitragsentwicklung in der Gesundheitsversorgung");
  assert.equal(state.stage, "inactive");
  assert.equal(state.questions.length, 0);
});
test("never speaks instruction lines and skips on-site questions for digital appointments", () => {
  const questions = buildPreparationQuestions({
    preparationQuestions: "Terminart/Ort einmal klären: beim Kunden\nKeine erneute Terminwahl\nWie lautet die genaue Adresse, an der Herr Königsmann Sie besucht?\nWer ist vor Ort der Ansprechpartner?\nUnter welcher Rufnummer sind Sie am besten erreichbar?",
  });
  assert.equal(questions.length, 3);
  const state = createPreparationState({ preparationQuestions: questions.join("\n") });
  assert.deepEqual(beginPreparation(state, "Montag um zehn Uhr", [], "Microsoft Teams").state.questions, ["Unter welcher Rufnummer sind Sie am besten erreichbar?"]);
  assert.equal(beginPreparation(state, "Montag um zehn Uhr", [], "Beim Kunden vor Ort").state.questions.length, 3);
});
