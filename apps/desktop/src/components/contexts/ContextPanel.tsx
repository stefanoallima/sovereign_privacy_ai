import { useState, useMemo } from "react";
import { usePersonasStore, useSettingsStore, useChatStore, useCanvasStore } from "@/stores";
import {
  CreatePersonaDialog,
  CreateContextDialog,
} from "@/components/dialogs";
import { PersonaConfigPage } from "@/components/personas";
import {
  ChevronRight,
  Users,
  FileText,
  Cpu,
  Plus,
  Zap,
  Clock,
  Coins,
  ChevronDown,
  LayoutGrid,
  Settings,
  Shield,
  Eye,
} from "lucide-react";
import { PIIProfileCard } from "@/components/profile/PIIProfileCard";
import type { Persona } from "@/types";

export function ContextPanel() {
  const [isOpen, setIsOpen] = useState(true);
  const [activeTab, setActiveTab] = useState<"general" | "advanced">("general");

  const [showPersonaDialog, setShowPersonaDialog] = useState(false);
  const [showContextDialog, setShowContextDialog] = useState(false);
  const [configPersonaId, setConfigPersonaId] = useState<string | null>(null);
  // contextId → canvasDocId so we re-open the same doc instead of creating duplicates
  const [contextDocMap, setContextDocMap] = useState<Record<string, string>>({});

  const createDocument = useCanvasStore((s) => s.createDocument);
  const openPanel = useCanvasStore((s) => s.openPanel);

  const handleViewContext = async (ctxId: string, name: string, content: string) => {
    if (contextDocMap[ctxId]) {
      openPanel(contextDocMap[ctxId]);
      return;
    }
    const docId = await createDocument({ title: name, content });
    setContextDocMap(prev => ({ ...prev, [ctxId]: docId }));
    openPanel(docId);
  };

  const personas = usePersonasStore((s) => s.personas);
  const selectedPersonaId = usePersonasStore((s) => s.selectedPersonaId);
  const selectPersona = usePersonasStore((s) => s.selectPersona);
  const getModelById = useSettingsStore((s) => s.getModelById);
  const getEnabledModels = useSettingsStore((s) => s.getEnabledModels);
  const settings = useSettingsStore((s) => s.settings);
  const contexts = useChatStore((s) => s.contexts);
  const conversation = useChatStore((s) =>
    s.conversations.find((c) => c.id === s.currentConversationId)
  );
  const updateConversationModel = useChatStore((s) => s.updateConversationModel);
  const toggleConversationContext = useChatStore((s) => s.toggleConversationContext);

  const enabledModels = useMemo(
    () => getEnabledModels(),
    [getEnabledModels, settings.enabledModelIds, settings.privacyMode]
  );
  const selectedModelId = conversation?.modelId || enabledModels[0]?.id;
  const selectedModel = selectedModelId ? getModelById(selectedModelId) : undefined;

  if (!isOpen) {
    return (
      <aside className="flex w-12 flex-shrink-0 flex-col items-center gap-1 py-3 bg-[hsl(var(--surface-1))] border-l border-[hsl(var(--border))] h-full">
        {/* Expand button */}
        <button
          onClick={() => setIsOpen(true)}
          title="Expand context panel"
          className="flex h-9 w-9 items-center justify-center rounded-xl hover:bg-[hsl(var(--accent))] text-[hsl(var(--primary))] transition-colors mb-1"
        >
          <LayoutGrid className="h-4 w-4" />
        </button>
        <div className="w-6 h-px bg-[hsl(var(--border)/0.5)] my-1" />
        {/* Icon shortcuts — clicking expands the panel */}
        <button onClick={() => { setIsOpen(true); setActiveTab('general'); }} title="Personas" className="flex h-9 w-9 items-center justify-center rounded-xl hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors">
          <Users className="h-4 w-4" />
        </button>
<button onClick={() => { setIsOpen(true); setActiveTab('advanced'); }} title="Model & Contexts" className="flex h-9 w-9 items-center justify-center rounded-xl hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors">
          <Cpu className="h-4 w-4" />
        </button>
        <button onClick={() => { setIsOpen(true); setActiveTab('general'); }} title="Privacy Shield" className="flex h-9 w-9 items-center justify-center rounded-xl hover:bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors">
          <Shield className="h-4 w-4" />
        </button>
      </aside>
    );
  }

  return (
    <aside className="relative flex w-80 flex-shrink-0 flex-col bg-[hsl(var(--surface-1))] border-l border-[hsl(var(--border))] h-full transition-all duration-300">
      {/* Header with Tabs */}
      <div className="flex flex-col border-b border-[hsl(var(--border)/0.5)]">
        <div className="flex items-center justify-between px-5 py-4">
          <h2 className="font-bold text-[15px] tracking-tight flex items-center gap-2">
            <LayoutGrid className="h-4 w-4 text-[hsl(var(--primary))]" />
            Context
          </h2>
          <button
            onClick={() => setIsOpen(false)}
            className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-[hsl(var(--secondary))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>

        <div className="flex px-4 gap-1 pb-2">
          <TabButton
            active={activeTab === "general"}
            onClick={() => setActiveTab("general")}
            label="General"
          />
          <TabButton
            active={activeTab === "advanced"}
            onClick={() => setActiveTab("advanced")}
            label="Advanced"
          />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5 scrollbar-thin">

        {activeTab === "general" ? (
          <>
            {/* Persona Selection - Collapsible */}
            <CollapsibleSection title="Persona" icon={<Users className="h-3.5 w-3.5" />} defaultOpen dataTour="persona-selector">
              <div className="space-y-4">
                {/* Group personas by category */}
                {groupPersonasByCategory(personas).map((group) => (
                  <div key={`${group.category}-${group.subcategory ?? ""}`} className="space-y-1.5">
                    {/* Group Header */}
                    <div className="px-3 py-1.5">
                      <h3 className="text-[11px] font-semibold uppercase tracking-widest text-[hsl(var(--foreground-subtle))]">
                        {group.category}
                      </h3>
                      {group.subcategory && (
                        <p className="text-[9px] text-[hsl(var(--muted-foreground)/0.7)] mt-0.5 italic">
                          {group.subcategory}
                        </p>
                      )}
                    </div>

                    {/* Personas in group */}
                    <div className="space-y-1">
                      {group.personas.map((persona) => (
                        <div
                          key={persona.id}
                          className={`group relative w-full text-left transition-all duration-200 ${persona.id === selectedPersonaId
                            ? "flex items-center gap-3 px-3 py-2.5 rounded-xl bg-[hsl(var(--primary)/0.1)] border border-[hsl(var(--primary)/0.25)] cursor-pointer transition-all"
                            : "flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-[hsl(var(--accent))] transition-colors cursor-pointer"
                            }`}
                        >
                          <button
                            onClick={() => selectPersona(persona.id)}
                            className="w-full text-left"
                          >
                            <div className="flex items-center gap-3">
                              <span className="text-xl group-hover:scale-110 transition-transform duration-200">{persona.icon}</span>
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className={`font-medium text-sm ${persona.id === selectedPersonaId ? "" : "text-[hsl(var(--foreground))]"}`}>
                                    {persona.name}
                                  </span>
                                  {/* Privacy badges for Batch 2 personas */}
                                  {persona.id === 'cybersecurity-advisor' && (
                                    <span className="text-xs px-1.5 py-0.5 rounded-md bg-green-500/10 text-green-600 font-medium shrink-0">
                                      🔐
                                    </span>
                                  )}
                                  {(persona.id === 'real-estate-advisor' || persona.id === 'immigration-visa-advisor') && (
                                    <span className="text-xs px-1.5 py-0.5 rounded-md bg-blue-500/10 text-blue-600 font-medium shrink-0">
                                      🛡️
                                    </span>
                                  )}
                                  {(persona.id === 'personal-branding-coach' || persona.id === 'social-media-strategist') && (
                                    <span className="text-xs px-1.5 py-0.5 rounded-md bg-amber-500/10 text-amber-600 font-medium shrink-0">
                                      ⚠️
                                    </span>
                                  )}
                                  {persona.requiresPIIVault && (
                                    <Shield size={12} className="text-green-600 shrink-0" />
                                  )}
                                </div>
                                <div className={`text-xs truncate mt-0.5 ${persona.id === selectedPersonaId ? "opacity-80" : "text-[hsl(var(--muted-foreground))]"}`}>
                                  {persona.description}
                                </div>
                              </div>
                            </div>
                          </button>
                          {/* Settings button - appears on hover */}
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setConfigPersonaId(persona.id);
                            }}
                            className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-lg opacity-0 group-hover:opacity-100 hover:bg-[hsl(var(--background)/0.5)] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-all"
                            title="Configure persona"
                          >
                            <Settings size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
              <button
                onClick={() => setShowPersonaDialog(true)}
                className="mt-3 w-full flex items-center justify-center gap-2 rounded-xl border border-dashed border-[hsl(var(--border))] px-3 py-2.5 text-xs font-medium text-[hsl(var(--muted-foreground))] hover:border-[hsl(var(--primary))] hover:text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary)/0.05)] transition-all"
              >
                <Plus className="h-3.5 w-3.5" />
                Create Persona
              </button>
            </CollapsibleSection>

{/* Privacy Shield - Moved from absolute/floating to context panel */}
            <CollapsibleSection title="Privacy Shield" icon={<Shield className="h-3.5 w-3.5" />} defaultOpen dataTour="privacy-shield">
              <PIIProfileCard />
            </CollapsibleSection>

          </>
        ) : (
          <>
            {/* Model Selection - Dropdown Style */}
            <CollapsibleSection title="Model Configuration" icon={<Cpu className="h-3.5 w-3.5" />} defaultOpen>
              {/* Local mode indicator */}
              {settings.privacyMode === 'local' && (
                <div className="mb-3">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-[hsl(var(--violet)/0.15)] text-[hsl(var(--violet))] border border-[hsl(var(--violet)/0.3)]">
                    <Shield size={12} />
                    Local Mode — On-device models only
                  </span>
                </div>
              )}
              {settings.privacyMode === 'cloud' && (
                <div className="mb-3">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-[hsl(var(--primary)/0.12)] text-[hsl(var(--primary))] border border-[hsl(var(--primary)/0.25)]">
                    <Shield size={12} />
                    Cloud Mode — Remote inference
                  </span>
                </div>
              )}
              <div className="relative">
                <select
                  value={selectedModelId}
                  onChange={(e) => conversation && updateConversationModel(conversation.id, e.target.value)}
                  disabled={!conversation}
                  className="w-full appearance-none rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-2.5 text-sm disabled:opacity-50 focus:outline-none focus:border-[hsl(var(--ring)/0.5)] focus:ring-2 focus:ring-[hsl(var(--ring)/0.1)] transition-all cursor-pointer shadow-sm hover:border-[hsl(var(--border)/0.8)]"
                >
                  {enabledModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.provider === 'ollama' ? '🖥️ ' : '☁️ '}{model.name}
                    </option>
                  ))}
                </select>
                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[hsl(var(--muted-foreground))] pointer-events-none" />
              </div>

              {/* Model Stats — inline, no card containers */}
              {selectedModel && (
                <div className="mt-3 flex items-center gap-4 text-xs text-[hsl(var(--muted-foreground))]">
                  <span className="flex items-center gap-1.5">
                    <Zap className="h-3 w-3 text-[hsl(var(--violet))]" />
                    {selectedModel.speedTier}
                  </span>
                  <span className="w-px h-3 bg-[hsl(var(--border))]" />
                  <span className="flex items-center gap-1.5">
                    <Coins className="h-3 w-3 text-[hsl(var(--primary))]" />
                    ${selectedModel.inputCostPer1M}/1M
                  </span>
                </div>
              )}
            </CollapsibleSection>

            {/* Contexts */}
            <CollapsibleSection title="Personal Contexts" icon={<FileText className="h-3.5 w-3.5" />} defaultOpen>
              {contexts.length === 0 ? (
                <div className="px-1 py-4 text-center">
                  <p className="text-xs text-[hsl(var(--muted-foreground))]">
                    Add context your advisors can reference — like your financial situation, health goals, or career plans.
                  </p>
                  <p className="text-[11px] text-[hsl(var(--foreground-subtle))] mt-1.5">
                    Context stays on your device.
                  </p>
                </div>
              ) : (
                <div className="space-y-1">
                  {contexts.map((ctx) => (
                    <label
                      key={ctx.id}
                      className="flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 hover:bg-[hsl(var(--secondary))] transition-colors group border border-transparent hover:border-[hsl(var(--border)/0.5)]"
                    >
                      <input
                        type="checkbox"
                        checked={conversation?.activeContextIds.includes(ctx.id) || false}
                        onChange={() =>
                          conversation &&
                          toggleConversationContext(conversation.id, ctx.id)
                        }
                        disabled={!conversation}
                        className="h-4 w-4 rounded-md border-2 border-[hsl(var(--border))] text-[hsl(var(--primary))] focus:ring-[hsl(var(--ring))]"
                      />
                      <span className="flex-1 text-sm font-medium group-hover:text-[hsl(var(--foreground))] transition-colors">{ctx.name}</span>
                      <span className="text-[11px] text-[hsl(var(--muted-foreground))] bg-[hsl(var(--muted))] px-2 py-0.5 rounded-full font-mono">
                        {ctx.tokenCount}
                      </span>
                      <button
                        onClick={(e) => {
                          e.preventDefault();
                          void handleViewContext(ctx.id, ctx.name, ctx.content);
                        }}
                        title="View in Canvas"
                        className="opacity-0 group-hover:opacity-100 flex items-center justify-center h-6 w-6 rounded-md text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary)/0.08)] transition-all"
                      >
                        <Eye className="h-3.5 w-3.5" />
                      </button>
                    </label>
                  ))}
                </div>
              )}
              <button
                onClick={() => setShowContextDialog(true)}
                className="mt-3 w-full flex items-center justify-center gap-2 rounded-xl border border-dashed border-[hsl(var(--border))] px-3 py-2.5 text-xs font-medium text-[hsl(var(--muted-foreground))] hover:border-[hsl(var(--primary))] hover:text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary)/0.05)] transition-all"
              >
                <Plus className="h-3.5 w-3.5" />
                Add Context
              </button>
            </CollapsibleSection>

            {/* Usage Stats */}
            <CollapsibleSection title="Session Usage" icon={<Clock className="h-3.5 w-3.5" />}>
              <div className="space-y-2.5 text-xs">
                <div className="flex justify-between items-center">
                  <span className="text-[hsl(var(--muted-foreground))]">Context tokens</span>
                  <span className="font-mono font-medium">~2,400</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-[hsl(var(--muted-foreground))]">Cost per message</span>
                  <span className="font-mono font-bold text-[hsl(var(--primary))]">
                    ~${selectedModel ? ((2400 / 1_000_000) * selectedModel.inputCostPer1M).toFixed(5) : "0.00000"}
                  </span>
                </div>
              </div>
            </CollapsibleSection>
          </>
        )}
      </div>

      {/* Privacy mode is now controlled via pills in the chat input */}

      {/* Dialogs */}
      <CreatePersonaDialog
        isOpen={showPersonaDialog}
        onClose={() => setShowPersonaDialog(false)}
      />
      <CreateContextDialog
        isOpen={showContextDialog}
        onClose={() => setShowContextDialog(false)}
      />
      {/* Persona Configuration Page */}
      {configPersonaId && (
        <PersonaConfigPage
          personaId={configPersonaId}
          onClose={() => setConfigPersonaId(null)}
        />
      )}
    </aside>
  );
}

// Subcomponents

function TabButton({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
  return (
    <button
      onClick={onClick}
      className={`flex-1 py-1.5 text-xs font-medium rounded-lg transition-all ${active
        ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))] shadow-sm ring-1 ring-black/5"
        : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--secondary)/0.5)] hover:text-[hsl(var(--foreground))]"
        }`}
    >
      {label}
    </button>
  )
}

function CollapsibleSection({
  title,
  icon,
  children,
  defaultOpen = false,
  dataTour,
}: {
  title: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
  defaultOpen?: boolean;
  dataTour?: string;
}) {
  const [isOpen, setIsOpen] = useState(defaultOpen);

  return (
    <div data-tour={dataTour}>
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="w-full flex items-center justify-between py-2 hover:text-[hsl(var(--foreground))] transition-colors"
      >
        <div className="flex items-center gap-2">
          {icon && <span className="text-[hsl(var(--muted-foreground))]">{icon}</span>}
          <span className="text-[11px] font-semibold tracking-widest uppercase text-[hsl(var(--foreground-subtle))]">{title}</span>
        </div>
        <ChevronDown className={`h-3.5 w-3.5 text-[hsl(var(--muted-foreground))] transition-transform duration-200 ${isOpen ? "rotate-180" : ""}`} />
      </button>

      {isOpen && (
        <div className="pt-2 pb-1 animate-fade-in">
          {children}
        </div>
      )}
    </div>
  );
}

// Helper function to group personas by category
function groupPersonasByCategory(personas: Persona[]) {
  interface PersonaGroup {
    category: string;
    subcategory?: string;
    personas: Persona[];
  }

  const groups: PersonaGroup[] = [];

  // Define built-in persona IDs by category
  const generalAdvisorIds = new Set(['psychologist', 'life-coach', 'career-coach']);
  const specialistBatch1Ids = new Set(['tax-accountant', 'tax-audit', 'health-coach', 'legal-advisor', 'financial-advisor', 'negotiation-coach']);
  const specialistBatch2Ids = new Set(['personal-branding-coach', 'social-media-strategist', 'real-estate-advisor', 'cybersecurity-advisor', 'immigration-visa-advisor']);

  // Separate personas into categories
  const generalAdvisors = personas.filter(p => generalAdvisorIds.has(p.id));
  const specialistBatch1 = personas.filter(p => specialistBatch1Ids.has(p.id));
  const specialistBatch2 = personas.filter(p => specialistBatch2Ids.has(p.id));
  const customPersonas = personas.filter(p => !p.isBuiltIn);

  // Add General Advisors group
  if (generalAdvisors.length > 0) {
    groups.push({
      category: 'General Advisors',
      personas: generalAdvisors,
    });
  }

  // Add Specialist Advisors - Batch 1
  if (specialistBatch1.length > 0) {
    groups.push({
      category: 'Specialist Advisors',
      subcategory: 'Batch 1',
      personas: specialistBatch1,
    });
  }

  // Add Specialist Advisors - Batch 2
  if (specialistBatch2.length > 0) {
    groups.push({
      category: 'Specialist Advisors',
      subcategory: 'Batch 2',
      personas: specialistBatch2,
    });
  }

  // Add Custom Personas group
  if (customPersonas.length > 0) {
    groups.push({
      category: 'Custom',
      personas: customPersonas,
    });
  }

  return groups;
}
