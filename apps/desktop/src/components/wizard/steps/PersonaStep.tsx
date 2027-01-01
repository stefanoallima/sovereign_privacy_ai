import { useMemo } from "react";
import { usePersonasStore } from "@/stores";
import { useWizardStore } from "@/stores/wizard";
import { useWizardAI } from "../useWizardAI";
import { getEffectiveMode } from "@/services/chat-routing";
import { Check } from "lucide-react";
import { BRAND } from "@/config/branding";
import { filterVisiblePersonas } from "@/config/filters";

export function PersonaStep() {
  const { personas } = usePersonasStore();
  const { choices, updateChoices, nextStep } = useWizardStore();
  const { generateCommentary } = useWizardAI();
  const visiblePersonas = useMemo(() => filterVisiblePersonas(personas, BRAND), [personas]);

  const handleSelect = async (personaId: string) => {
    updateChoices({ defaultPersonaId: personaId });
    const persona = personas.find((p) => p.id === personaId);
    if (persona) {
      // Say where the conversation really goes: it depends on the mode picked
      // earlier and on the advisor, not on the topic.
      const mode = getEffectiveMode(
        ({ maximum: "local", balanced: "hybrid", performance: "cloud" } as const)[
          choices.privacyMode ?? "performance"
        ],
        persona
      );
      const where = {
        local: "These chats are answered on your device and are not sent anywhere.",
        hybrid:
          "Personal details are replaced on your device, and you can review each message before it goes to the cloud.",
        cloud: "These chats are sent to your cloud AI provider.",
      }[mode];
      const fallback = `${persona.name}: ${persona.description}. ${where} You can switch personas anytime.`;

      await generateCommentary(
        `The user chose the "${persona.name}" persona: ${persona.description}. Privacy fact you must not contradict or go beyond: "${where}" Give a brief encouraging comment about this choice that includes that fact.`,
        fallback
      );
    }
  };

  return (
    <div className="max-w-2xl mx-auto">
      <div className="text-center mb-8">
        <h2 className="text-2xl font-bold mb-2">Choose Your Default Persona</h2>
        <p className="text-[hsl(var(--muted-foreground))]">
          Pick who you'd like to chat with first. You can switch personas anytime.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3">
        {visiblePersonas.map((persona) => {
          const isSelected = choices.defaultPersonaId === persona.id;

          return (
            <button
              key={persona.id}
              onClick={() => handleSelect(persona.id)}
              className={`relative flex flex-col items-center text-center p-5 rounded-2xl border-2 transition-all hover:shadow-md ${
                isSelected
                  ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.05)] shadow-sm"
                  : "border-[hsl(var(--border)/0.5)] bg-[hsl(var(--card))] hover:border-[hsl(var(--border))]"
              }`}
            >
              {isSelected && (
                <div className="absolute top-3 right-3">
                  <Check className="h-5 w-5 text-[hsl(var(--primary))]" />
                </div>
              )}
              <span className="text-3xl mb-2">{persona.icon}</span>
              <h3 className="font-semibold text-sm">{persona.name}</h3>
              <p className="text-xs text-[hsl(var(--muted-foreground))] mt-1 line-clamp-2">
                {persona.description}
              </p>
            </button>
          );
        })}
      </div>

      <div className="flex justify-end mt-6">
        <button
          onClick={() => nextStep()}
          disabled={!choices.defaultPersonaId}
          className="px-8 py-3 rounded-xl bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] font-medium hover:opacity-90 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Continue
        </button>
      </div>
    </div>
  );
}
