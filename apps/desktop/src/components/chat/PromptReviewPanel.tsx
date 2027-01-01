import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import {
  AlertTriangle,
  BookOpen,
  Brain,
  ChevronDown,
  ChevronRight,
  Shield,
  X,
  Send,
  History,
  FileText,
  Eye,
  EyeOff,
  ScrollText,
  User,
} from "lucide-react";
import {
  OPTIONAL_SECTIONS,
  countPlaceholders,
  messageText,
  type CloudPayload,
  type PayloadSection,
  type SectionKind,
} from "@/services/cloud-payload";

export interface PromptReviewPanelProps {
  originalMessage: string;
  /** What will be sent. Everything in it is shown here. */
  payload: CloudPayload;
  contentMode: string;
  attributesCount?: number;
  privacyInfo?: string;
  onApprove: (editedPrompt: string, excluded: SectionKind[]) => void;
  onCancel: () => void;
}

const SECTION_INFO: Record<
  Exclude<SectionKind, "message">,
  { label: string; icon: React.ReactNode }
> = {
  history: { label: "Conversation history", icon: <History className="h-3.5 w-3.5" /> },
  canvas: { label: "Canvas documents", icon: <FileText className="h-3.5 w-3.5" /> },
  context: { label: "Personal context", icon: <User className="h-3.5 w-3.5" /> },
  memory: { label: "Memories", icon: <Brain className="h-3.5 w-3.5" /> },
  knowledge: { label: "Knowledge base", icon: <BookOpen className="h-3.5 w-3.5" /> },
  tax: { label: "Tax reference text", icon: <BookOpen className="h-3.5 w-3.5" /> },
  instructions: { label: "Advisor instructions", icon: <ScrollText className="h-3.5 w-3.5" /> },
};
const SECTION_ORDER = Object.keys(SECTION_INFO) as Array<keyof typeof SECTION_INFO>;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function PromptReviewPanel({
  originalMessage,
  payload,
  contentMode,
  attributesCount,
  privacyInfo,
  onApprove,
  onCancel,
}: PromptReviewPanelProps) {
  const processedPrompt = messageText(payload);
  const [editedPrompt, setEditedPrompt] = useState(processedPrompt);
  const [showOriginal, setShowOriginal] = useState(false);
  const [excluded, setExcluded] = useState<SectionKind[]>([]);
  const [previewing, setPreviewing] = useState<SectionKind | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 240)}px`;
    }
  }, [editedPrompt]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        onApprove(editedPrompt, excluded);
      }
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    },
    [editedPrompt, excluded, onApprove, onCancel]
  );

  const originalWords = originalMessage.trim().split(/\s+/).length;
  const processedWords = processedPrompt.trim().split(/\s+/).length;
  const reductionPercent =
    originalWords > 0
      ? Math.round(((originalWords - processedWords) / originalWords) * 100)
      : 0;
  const groups = useMemo(
    () =>
      SECTION_ORDER.map((kind) => ({
        kind,
        parts: payload.sections.filter((s) => s.kind === kind),
      })).filter((g) => g.parts.length > 0),
    [payload]
  );
  const included = payload.sections.filter((s) => !excluded.includes(s.kind));
  const totalRedactions = included.reduce((sum, s) => sum + s.redactions, 0);
  const categories = new Map<string, number>();
  for (const section of included) {
    for (const [token, n] of countPlaceholders(section.content, payload.mappings)) {
      const label = payload.labels.get(token) ?? "other";
      categories.set(label, (categories.get(label) ?? 0) + n);
    }
  }
  const { withheld } = payload;
  const withheldNotes = [
    withheld.historyTurns > 0 &&
      `${plural(withheld.historyTurns, "earlier message")} from local-only chat`,
    withheld.canvasDocs > 0 && `${plural(withheld.canvasDocs, "document")} made on this device`,
    withheld.unchecked > 0 &&
      `${plural(withheld.unchecked, "older item")} (too much text to check for personal data)`,
    withheld.cloudMemory && "a search of your mem0 cloud memories",
  ].filter(Boolean);

  const isEdited = editedPrompt !== processedPrompt;

  return (
    <div
      data-testid="prompt-review"
      role="dialog"
      aria-labelledby="prompt-review-title"
      className="rounded-2xl border border-[hsl(var(--border)/0.5)] bg-[hsl(var(--card))] shadow-xl overflow-hidden animate-slide-up"
    >
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-[hsl(var(--border)/0.3)] bg-[hsl(var(--secondary)/0.3)]">
        <div className="flex items-center gap-2">
          <Shield className="h-4 w-4 text-green-500" />
          <span
            id="prompt-review-title"
            className="text-sm font-semibold text-[hsl(var(--foreground))]"
          >
            Privacy Review
          </span>
          <span className="text-xs text-[hsl(var(--muted-foreground))]">
            — Review what will be sent to cloud
          </span>
        </div>
        <button
          onClick={onCancel}
          data-testid="review-close"
          className="flex items-center justify-center h-7 w-7 rounded-lg text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:bg-[hsl(var(--secondary))] transition-colors"
          title="Cancel (Esc)"
          aria-label="Cancel"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="p-4 space-y-3 max-h-[65vh] overflow-y-auto">
        {!payload.detectionRan && (
          <div
            role="alert"
            data-testid="review-detection-warning"
            className="flex items-start gap-2.5 rounded-lg border border-amber-500/50 bg-amber-500/10 p-3 text-xs text-[hsl(var(--foreground))]"
          >
            <AlertTriangle className="h-4 w-4 flex-shrink-0 text-amber-600" />
            <p>
              <strong>Names and other personal details were not checked.</strong> Only your saved
              terms and fixed formats such as emails and IBANs were removed. Read the text below
              before sending, or install a model in Settings → Privacy &amp; Local → Privacy Guard.
            </p>
          </div>
        )}

        {/* Original message (collapsible) */}
        <button
          onClick={() => setShowOriginal(!showOriginal)}
          aria-expanded={showOriginal}
          data-testid="review-original-toggle"
          className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors w-full text-left"
        >
          {showOriginal ? (
            <ChevronDown className="h-3 w-3 flex-shrink-0" />
          ) : (
            <ChevronRight className="h-3 w-3 flex-shrink-0" />
          )}
          <span className="font-medium">Your original message</span>
          {!showOriginal && (
            <span className="truncate opacity-60 flex-1">
              "{originalMessage.slice(0, 80)}
              {originalMessage.length > 80 ? "..." : ""}"
            </span>
          )}
        </button>
        {showOriginal && (
          <div
            data-testid="review-original-text"
            className="rounded-lg bg-[hsl(var(--secondary)/0.5)] p-3 text-sm text-[hsl(var(--muted-foreground))] border border-[hsl(var(--border)/0.3)]"
          >
            {originalMessage}
          </div>
        )}

        {/* Editable sanitized prompt */}
        <div>
          <label
            htmlFor="review-processed-prompt"
            className="text-xs font-medium text-[hsl(var(--muted-foreground))] mb-1.5 block"
          >
            Current message (cloud will see this){" "}
            {isEdited && <span className="text-amber-500">(edited)</span>}
          </label>
          <textarea
            ref={textareaRef}
            id="review-processed-prompt"
            data-testid="review-processed-prompt"
            value={editedPrompt}
            onChange={(e) => setEditedPrompt(e.target.value)}
            onKeyDown={handleKeyDown}
            className="w-full rounded-lg border border-[hsl(var(--border)/0.5)] bg-[hsl(var(--background))] px-3 py-2.5 text-sm text-[hsl(var(--foreground))] focus:outline-none focus:border-[hsl(var(--ring)/0.5)] focus:ring-1 focus:ring-[hsl(var(--ring)/0.3)] resize-none transition-colors"
            rows={3}
            style={{ minHeight: "72px", maxHeight: "240px" }}
          />
        </div>

        {/* Everything else in the request */}
        {groups.length > 0 && (
          <div className="rounded-xl border border-[hsl(var(--border)/0.4)] overflow-hidden divide-y divide-[hsl(var(--border)/0.3)]">
            {groups.map(({ kind, parts }) => (
              <SectionRow
                key={kind}
                kind={kind}
                parts={parts}
                included={!excluded.includes(kind)}
                onToggle={() =>
                  setExcluded((cur) =>
                    cur.includes(kind) ? cur.filter((k) => k !== kind) : [...cur, kind]
                  )
                }
                showPreview={previewing === kind}
                onTogglePreview={() => setPreviewing((cur) => (cur === kind ? null : kind))}
              />
            ))}
          </div>
        )}

        {withheldNotes.length > 0 && (
          <p
            data-testid="review-withheld"
            className="flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]"
          >
            <Shield className="h-3 w-3 flex-shrink-0 text-green-500" />
            Kept on this device: {withheldNotes.join("; ")}.
          </p>
        )}

        {/* PII Report */}
        {totalRedactions > 0 && (
          <div
            data-testid="pii-redaction-report"
            className="flex items-center gap-2 flex-wrap p-2 rounded-lg bg-red-500/5 border border-red-500/10"
          >
            <Shield className="h-3.5 w-3.5 text-red-400 flex-shrink-0" />
            <span
              data-testid="pii-redaction-count"
              data-redaction-count={totalRedactions}
              className="text-[11px] font-medium text-red-400"
            >
              {plural(totalRedactions, "redaction")}
            </span>
            {[...categories].map(([label, count]) => (
              <span
                key={label}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[hsl(var(--muted))] text-[10px] text-[hsl(var(--muted-foreground))] font-medium"
              >
                {label}
                <span className="opacity-60">{count}</span>
              </span>
            ))}
          </div>
        )}

        {/* Info badges */}
        <div
          data-testid="review-attribute-badges"
          className="flex items-center gap-3 flex-wrap"
        >
          {attributesCount != null && attributesCount > 0 && (
            <span
              data-testid="review-badge-attributes"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-green-500/10 text-green-500 text-[11px] font-medium"
            >
              {attributesCount} attribute{attributesCount !== 1 ? "s" : ""}{" "}
              extracted
            </span>
          )}
          {contentMode === "attributes_only" && (
            <span
              data-testid="review-badge-no-pii"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-green-500/10 text-green-500 text-[11px] font-medium"
            >
              No PII in prompt
            </span>
          )}
          {reductionPercent > 0 && (
            <span
              data-testid="review-badge-reduced"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))] text-[11px] font-medium"
            >
              {reductionPercent}% reduced
            </span>
          )}
          {privacyInfo && (
            <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
              {privacyInfo}
            </span>
          )}
        </div>

        {/* Actions */}
        <div className="flex items-center justify-between pt-1">
          <span className="text-[11px] text-[hsl(var(--muted-foreground)/0.5)]">
            Ctrl+Enter to approve · Esc to cancel
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={onCancel}
              data-testid="review-cancel"
              className="px-4 py-2 rounded-lg text-sm font-medium text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:bg-[hsl(var(--secondary))] transition-colors"
            >
              Cancel
            </button>
            <button
              onClick={() =>
                onApprove(editedPrompt, excluded)
              }
              data-testid="review-approve"
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-green-600 hover:bg-green-500 text-white shadow-md shadow-green-600/25 transition-colors active:scale-95"
            >
              <Send className="h-3.5 w-3.5" />
              Approve & Send
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Subcomponent ──────────────────────────────────────────────────────────────

function SectionRow({
  kind,
  parts,
  included,
  onToggle,
  showPreview,
  onTogglePreview,
}: {
  kind: keyof typeof SECTION_INFO;
  parts: PayloadSection[];
  included: boolean;
  onToggle: () => void;
  showPreview: boolean;
  onTogglePreview: () => void;
}) {
  const { label, icon } = SECTION_INFO[kind];
  return (
    <div data-testid={`review-section-${kind}`} className="bg-[hsl(var(--background)/0.4)]">
      <div className="flex items-center gap-2.5 px-3 py-2.5">
        <span className="text-[hsl(var(--muted-foreground))]">{icon}</span>
        <span className="flex-1 text-[12px] font-medium text-[hsl(var(--foreground-muted))]">
          {label}
          {kind === "history" && (
            <span className="ml-1.5 text-[hsl(var(--muted-foreground)/0.6)] font-normal">
              ({plural(parts.length, "message")})
            </span>
          )}
        </span>
        <button
          onClick={onTogglePreview}
          aria-expanded={showPreview}
          aria-label={`${showPreview ? "Hide" : "Show"} ${label.toLowerCase()}`}
          title={showPreview ? "Hide" : "Show what will be sent"}
          className="flex items-center justify-center h-6 w-6 rounded-md text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] hover:bg-[hsl(var(--secondary))] transition-colors"
        >
          {showPreview ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
        </button>
        {OPTIONAL_SECTIONS.has(kind) && (
          <button
            onClick={onToggle}
            role="switch"
            aria-checked={included}
            aria-label={`Include ${label.toLowerCase()}`}
            title={included ? "Exclude from cloud request" : "Include in cloud request"}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors cursor-pointer ${
              included ? "bg-green-500" : "bg-[hsl(var(--border))]"
            }`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 rounded-full bg-[hsl(var(--card))] shadow transition-transform ${
                included ? "translate-x-4" : "translate-x-0.5"
              }`}
            />
          </button>
        )}
      </div>
      {showPreview && (
        <div className="max-h-52 overflow-y-auto space-y-1.5 px-3 pb-2.5">
          {parts.map((p, i) => (
            <div
              key={i}
              className="text-[11px] rounded-lg px-2.5 py-1.5 whitespace-pre-wrap break-words bg-[hsl(var(--secondary)/0.5)] text-[hsl(var(--foreground-muted))]"
            >
              {kind === "history" && (
                <span className="font-semibold uppercase tracking-wider opacity-60 mr-1.5">
                  {p.role === "user" ? "You" : "AI"}
                </span>
              )}
              {p.content}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
