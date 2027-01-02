/** Chat formats of the models that run on this device. */

export interface LocalTemplate {
  /** Goes before everything else. */
  start: string;
  message: (role: string, content: string) => string;
  /** Background information in the middle of a chat. */
  note: (content: string) => string;
  /** The user's turn plus the opening of the answer, with thinking turned off. */
  ask: (content: string) => string;
}

const chatml = (role: string, content: string) => `<|im_start|>${role}\n${content}<|im_end|>\n`;
const chatmlNote = (content: string) => chatml("system", content);

const QWEN3: LocalTemplate = {
  start: "",
  message: chatml,
  note: chatmlNote,
  ask: (content) => `${chatml("user", `${content} /no_think`)}<|im_start|>assistant\n`,
};

// Qwen4 ignores /no_think. Thinking is set once at the start, and every answer,
// past ones included, opens with an empty think block.
const NO_THINKING = "<think></think>";
const QWEN4: LocalTemplate = {
  start: chatml("system", "Reasoning effort is set to off."),
  message: (role, content) =>
    chatml(role, role === "assistant" ? NO_THINKING + content : content),
  note: chatmlNote,
  ask: (content) => `${chatml("user", content)}<|im_start|>assistant\n${NO_THINKING}`,
};

// LFM2.5 always thinks unless its answer opens with a finished thought. With an empty
// one it still thinks about half the time.
const LFM_THOUGHT = "<think>\nI can answer this directly.\n</think>\n\n";
const LFM: LocalTemplate = {
  start: "",
  message: chatml,
  note: chatmlNote,
  ask: (content) => `${chatml("user", content)}<|im_start|>assistant\n${LFM_THOUGHT}`,
};

// Gemma has no system role and calls the assistant "model".
const gemma = (role: string, content: string) =>
  `<start_of_turn>${role === "assistant" ? "model" : "user"}\n${content}<end_of_turn>\n`;
const GEMMA: LocalTemplate = {
  start: "",
  message: gemma,
  note: (content) => gemma("user", content) + gemma("assistant", "Understood."),
  ask: (content) => `${gemma("user", content)}<start_of_turn>model\n`,
};

/** `modelId` is a built-in id or a user-added one such as "custom-owner-Qwen4-35B". */
export function localTemplate(modelId: string): LocalTemplate {
  if (/gemma/i.test(modelId)) return GEMMA;
  if (/lfm[-_]?2\.5/i.test(modelId)) return LFM;
  if (/qwen[-_]?4([-_.]|$)/i.test(modelId)) return QWEN4;
  return QWEN3;
}
